//! Qobuz in phone mode: browser OAuth sign-in on Qobuz's own page returning to 127.0.0.1 with
//! a one-time random value (only the session is kept), the web player's app values found and kept
//! the way the node does it, and the node's Qobuz routes in its shapes.

use super::{err, source_err, Phone};
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_sources::qobuz::{self, App, Health, ModeState, Session};
use pm_sources::{SessionStore, SourceError};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub(crate) struct PhonePending {
    nonce: String,
    /// Its one-time value is used up and the code is being exchanged ([`Exchange`]).
    exchanging: bool,
    started: Instant,
    aged: Duration,
}

impl PhonePending {
    fn elapsed(&self) -> Duration {
        self.started.elapsed().saturating_add(self.aged)
    }
}

/// The sign-in whose code is being exchanged. It stays in `qobuz_pending` so that a sign-out, a newer
/// start or leaving phone mode takes it out: its session is then not kept. Gone with its end.
struct Exchange<'a>(&'a Phone, String);

impl Exchange<'_> {
    /// Whether nothing took it back meanwhile.
    fn stands(&self) -> bool {
        let guard = self.0.qobuz_pending.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().is_some_and(|x| x.nonce == self.1)
    }
}

impl Drop for Exchange<'_> {
    fn drop(&mut self) {
        let mut guard = self.0.qobuz_pending.lock().unwrap_or_else(|e| e.into_inner());
        if guard.as_ref().is_some_and(|x| x.nonce == self.1) {
            *guard = None;
        }
    }
}

pub(crate) fn age_pending(p: &Phone, by: Duration) {
    if let Some(pending) = p.qobuz_pending.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        pending.aged = pending.aged.saturating_add(by);
    }
}

fn new_nonce() -> String {
    let mut b = [0u8; 24];
    getrandom::fill(&mut b).expect("system random source");
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn has_pending(p: &Phone) -> bool {
    let mut guard = p.qobuz_pending.lock().unwrap_or_else(|e| e.into_inner());
    if guard
        .as_ref()
        .is_some_and(|x| !x.exchanging && x.elapsed() >= qobuz::SIGN_IN_FOR)
    {
        *guard = None;
    }
    guard.is_some()
}

fn take_pending_matching<'a>(p: &'a Phone, nonce: &str) -> Result<Exchange<'a>, (StatusCode, &'static str)> {
    let mut guard = p.qobuz_pending.lock().unwrap_or_else(|e| e.into_inner());
    let Some(pending) = guard.as_mut().filter(|x| !x.exchanging) else {
        return Err((
            StatusCode::BAD_REQUEST,
            "That sign-in expired or was already used. Go back to Odeion and try again.",
        ));
    };
    if pending.elapsed() >= qobuz::SIGN_IN_FOR {
        *guard = None;
        return Err((
            StatusCode::GONE,
            "That sign-in waited too long and expired. Go back to Odeion and start again.",
        ));
    }
    if !crate::server::same(&pending.nonce, nonce) {
        return Err((
            StatusCode::BAD_REQUEST,
            "That address does not match the sign-in waiting here. Go back to Odeion and try again.",
        ));
    }
    pending.exchanging = true;
    Ok(Exchange(p, pending.nonce.clone()))
}

pub(crate) fn state(p: &Phone) -> ModeState {
    p.store
        .get(qobuz::STATE_KEY)
        .and_then(|v| serde_json::from_str(&v).ok())
        .unwrap_or_default()
}

pub(crate) fn update(p: &Phone, f: impl FnOnce(&mut ModeState)) {
    update_in(p.store.as_ref(), f)
}

/// [`update`], saved before anything sees it: an error, and nothing changed, when it can't be
/// saved (what the page asked for).
fn change(p: &Phone, f: impl FnOnce(&mut ModeState)) -> Result<(), SourceError> {
    p.store
        .change_if(|d| {
            update_in(d, f);
            Ok(true)
        })
        .map(|_| ())
        .map_err(super::store::not_saved)
}

/// [`update`] on `store` (the phone's, or a draft of it).
pub(crate) fn update_in(store: &dyn pm_sources::SessionStore, f: impl FnOnce(&mut ModeState)) {
    let mut f = Some(f);
    store.update(qobuz::STATE_KEY, &mut |now| {
        let mut st: ModeState = now
            .and_then(|v| serde_json::from_str(&v).ok())
            .unwrap_or_default();
        (f.take()?)(&mut st);
        Some(serde_json::to_string(&st).expect("state serializes"))
    });
}

/// On, signed in and with an app: Qobuz searches and plays.
pub(crate) fn streams(p: &Phone) -> bool {
    let st = state(p);
    st.enabled && st.session.is_some() && qobuz::app_of(p.store.as_ref()).is_some()
}

/// The app and the person's session, when Qobuz can answer for them.
pub(crate) fn ready(p: &Phone) -> Result<(App, Session), SourceError> {
    let st = state(p);
    let app = qobuz::app_of(p.store.as_ref()).ok_or_else(|| {
        SourceError::new(
            StatusCode::PRECONDITION_FAILED,
            "Sign in to Qobuz again to refresh automatic setup",
        )
    })?;
    if !st.enabled {
        return Err(SourceError::new(
            StatusCode::PRECONDITION_FAILED,
            "Qobuz is off: switch it on in Settings › Music services",
        ));
    }
    let sess = st.session.ok_or_else(|| {
        SourceError::new(
            StatusCode::PRECONDITION_FAILED,
            "Sign in to Qobuz first (Settings › Music services)",
        )
    })?;
    Ok((app, sess))
}

/// A failure of the mode itself: switch it off and say why (as the node does).
pub(crate) fn mark_down(p: &Phone, why: &str) {
    tracing::warn!("phone mode: Qobuz switched off: {why}");
    update(p, |st| {
        st.enabled = false;
        st.health = Some(Health {
            ok: false,
            detail: why.into(),
            at: pm_sources::now_unix(),
        });
    });
}

/// An ended session: clear only that session, switch the mode off, keep quality and bookmarks.
pub(crate) fn mark_ended(p: &Phone, ended: &qobuz::EndedSession) {
    update(p, |st| {
        if st.end(ended) {
            tracing::warn!("phone mode: Qobuz ended the session");
        }
    });
}

/// What a failed catalogue call answers.
pub(crate) fn failed(p: &Phone, e: qobuz::CallError) -> SourceError {
    match e {
        qobuz::CallError::Ended(e) => {
            mark_ended(p, &e);
            SourceError::new(StatusCode::BAD_GATEWAY, e.to_string())
        }
        qobuz::CallError::Other(e) => e,
    }
}

fn view(p: &Phone) -> Value {
    let mut v = qobuz::status(&state(p));
    v.browser_pending = has_pending(p);
    serde_json::to_value(v).unwrap_or(Value::Null)
}

/// The Sources page's row.
pub(crate) fn source_row(p: &Phone) -> Value {
    let enabled = p.source_enabled(qobuz::SOURCE_ID);
    let st = state(p);
    let status = if let Some(h) = st.health.as_ref().filter(|h| !h.ok && !st.enabled) {
        format!("error: {}", h.detail)
    } else if st.session.is_none() {
        "needs sign-in".to_string()
    } else if !st.enabled {
        "off: switch Qobuz on in Settings › Music services".to_string()
    } else {
        "signed in".to_string()
    };
    json!({
        "id": qobuz::SOURCE_ID,
        "name": "Qobuz",
        "description": "Unofficial: search, albums and full tracks in FLAC up to 24-bit/192 kHz with your Qobuz plan",
        "status": status,
        "enabled": enabled,
        "features": ["search", "play", "artists"],
        "stage": "unofficial",
        "downloadable": false,
        "sign_in": line(&st),
        "healthy": enabled && streams(p),
    })
}

fn in_use(st: &ModeState) -> Option<Value> {
    let s = st.session.as_ref()?;
    Some(json!({
        "way": "own",
        "label": "Your Qobuz account",
        "user": s.name.clone().or_else(|| s.user_id.clone()),
        "gives": if s.hires { "hi-res" } else { "CD quality" },
    }))
}

fn line(st: &ModeState) -> String {
    match in_use(st) {
        Some(u) => format!(
            "{} · {}",
            u["label"].as_str().unwrap_or_default(),
            u["gives"].as_str().unwrap_or_default()
        ),
        None => "Not signed in".into(),
    }
}

/// The one way to sign in (the node's shape).
pub(crate) fn sign_in(p: &Phone) -> Value {
    let st = state(p);
    json!({
        "source": "qobuz",
        "ways": [{
            "id": "own",
            "label": "Sign in at Qobuz",
            "note": "Opens Qobuz’s sign-in in your browser; only the session is kept.",
            "action": "browser",
            "recommended": true,
            "available": true,
        }],
        "in_use": in_use(&st),
        "line": line(&st),
        "details": { "unofficial": view(p) },
    })
}

pub(crate) fn sign_out(p: &Phone) -> Result<(), SourceError> {
    *p.qobuz_pending.lock().unwrap_or_else(|e| e.into_inner()) = None;
    change(p, |st| {
        st.session = None;
        st.health = None;
    })
}

/// `GET /v1/sources/qobuz/unofficial`.
pub(crate) async fn status(State(p): State<Arc<Phone>>) -> Json<Value> {
    Json(view(&p))
}

#[derive(Deserialize)]
pub(crate) struct Update {
    enabled: Option<bool>,
    quality: Option<String>,
}

/// `PUT /v1/sources/qobuz/unofficial {enabled?, quality?}`.
pub(crate) async fn put(State(p): State<Arc<Phone>>, Json(u): Json<Update>) -> Response {
    if let Some(q) = &u.quality {
        if q != "max" && q != "cd" && q != "mp3" {
            return err(StatusCode::BAD_REQUEST, "quality is max, cd or mp3");
        }
    }
    // The quality and its write for the person's other devices, as one step against a sync
    let one = p.quality_lock.lock().unwrap_or_else(|e| e.into_inner());
    let changed = change(&p, |st| {
        if let Some(e) = u.enabled {
            st.enabled = e;
            if e {
                st.health = None;
            }
        }
        if let Some(q) = u.quality.clone() {
            st.quality = q;
        }
    });
    if let Err(e) = changed {
        return source_err(e);
    }
    if u.quality.is_some() {
        if let Err(e) = super::data::prefs_changed(&p, "qobuz") {
            return super::data::not_shared(e);
        }
    }
    drop(one);
    Json(view(&p)).into_response()
}

/// `POST /v1/sources/qobuz/unofficial/login`: retired route kept for older pages; answers
/// plainly without sending anything to Qobuz.
pub(crate) async fn login(_body: Option<Json<Value>>) -> Response {
    source_err(qobuz::retired_login_error())
}

fn port_of(p: &Phone, headers: &HeaderMap) -> Option<u16> {
    let port = p.port();
    if port != 0 {
        return Some(port);
    }
    headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .and_then(|h| h.rsplit_once(':'))
        .and_then(|(_, p)| p.parse::<u16>().ok())
}

/// `POST /v1/sources/qobuz/unofficial/browser`: starts a Qobuz browser sign-in (one waiting
/// sign-in at a time; a new start replaces any older one) and returns Qobuz's address.
pub(crate) async fn start_browser(State(p): State<Arc<Phone>>, headers: HeaderMap) -> Response {
    let Some(port) = port_of(&p, &headers) else {
        return err(StatusCode::INTERNAL_SERVER_ERROR, "phone mode has no listen port");
    };
    let app = match tokio::time::timeout(qobuz::DEADLINE, qobuz::prepare_browser_app(p.store.as_ref())).await
    {
        Err(_) => return source_err(qobuz::auto::Fail::Unreachable.into()),
        Ok(Err(e)) => return source_err(e),
        Ok(Ok(a)) => a,
    };
    let nonce = new_nonce();
    let redirect_url = format!("http://127.0.0.1:{port}/qobuz/callback/{nonce}");
    let url = qobuz::authorize_url(&app.id, &redirect_url);
    *p.qobuz_pending.lock().unwrap_or_else(|e| e.into_inner()) = Some(PhonePending {
        nonce,
        exchanging: false,
        started: Instant::now(),
        aged: Duration::ZERO,
    });
    Json(json!({
        "url": url,
        "expires_at": pm_sources::now_unix() + qobuz::SIGN_IN_FOR.as_secs() as i64,
    }))
    .into_response()
}

#[derive(Deserialize)]
pub(crate) struct Finish {
    #[serde(alias = "url")]
    text: String,
}

#[derive(Deserialize, Default)]
pub(crate) struct CallbackQuery {
    #[serde(default)]
    code_autorisation: Option<String>,
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    error_description: Option<String>,
}

async fn finish_code(p: &Phone, code: &str, ex: Exchange<'_>) -> Result<(), SourceError> {
    let sess = tokio::time::timeout(qobuz::DEADLINE, qobuz::sign_in_with_code(p.store.as_ref(), code))
        .await
        .map_err(|_| SourceError::from(qobuz::auto::Fail::Unreachable))??;
    // The sign-in and its new id in one step, and only while nothing took it back
    let kept = super::vault::sign_in_here(p, pm_sources::vault_form::QOBUZ.service, |store| {
        if !ex.stands() {
            return false;
        }
        update_in(store, |st| {
            st.session = Some(sess);
            st.enabled = true;
            st.health = None;
        });
        true
    });
    if !kept.map_err(super::store::not_saved)? {
        return Err(SourceError::new(StatusCode::CONFLICT, qobuz::SIGN_IN_TAKEN_BACK));
    }
    tracing::info!("phone mode: signed in to Qobuz");
    Ok(())
}

/// `POST /v1/sources/qobuz/unofficial/browser/finish {text}`: fallback paste path.
pub(crate) async fn finish_browser(State(p): State<Arc<Phone>>, Json(b): Json<Finish>) -> Response {
    let (nonce, code) = match qobuz::parse_pasted_callback(&b.text) {
        Ok(v) => v,
        Err(e) => return source_err(e),
    };
    let ex = match take_pending_matching(&p, &nonce) {
        Ok(ex) => ex,
        Err((st, msg)) => return err(st, msg),
    };
    match finish_code(&p, &code, ex).await {
        Ok(()) => Json(view(&p)).into_response(),
        Err(e) => source_err(e),
    }
}

fn html_page(status: StatusCode, ok: bool, msg: &str) -> Response {
    (
        status,
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
            (header::REFERRER_POLICY, "no-referrer"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::X_FRAME_OPTIONS, "DENY"),
            (
                header::CONTENT_SECURITY_POLICY,
                "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
            ),
        ],
        qobuz::callback_html(ok, true, msg),
    )
        .into_response()
}

/// `GET /qobuz/callback/{nonce}?code_autorisation=…`: on 127.0.0.1 without the page's key,
/// accepting only the waiting sign-in's one-time random value.
pub(crate) async fn callback(
    State(p): State<Arc<Phone>>,
    Path(nonce): Path<String>,
    Query(q): Query<CallbackQuery>,
) -> Response {
    let ex = match take_pending_matching(&p, &nonce) {
        Ok(ex) => ex,
        Err((st, msg)) => return html_page(st, false, msg),
    };
    if let Some(e) = q.error.filter(|s| !s.trim().is_empty()) {
        let why = q.error_description.filter(|s| !s.trim().is_empty()).unwrap_or(e);
        let safe: String = why.chars().filter(|c| !c.is_control()).take(120).collect();
        return html_page(
            StatusCode::BAD_REQUEST,
            false,
            &format!("Qobuz refused the sign-in: {safe}"),
        );
    }
    let Some(code) = q
        .code_autorisation
        .map(|c| c.trim().to_string())
        .filter(|c| !c.is_empty())
        .or_else(|| q.code.map(|c| c.trim().to_string()).filter(|c| !c.is_empty()))
    else {
        return html_page(StatusCode::BAD_REQUEST, false, "Qobuz sent no sign-in code.");
    };
    match finish_code(&p, &code, ex).await {
        Ok(()) => html_page(StatusCode::OK, true, ""),
        Err(e) => html_page(e.status, false, &e.message),
    }
}

/// `DELETE /v1/sources/qobuz/unofficial/login`: forget the session.
pub(crate) async fn logout(State(p): State<Arc<Phone>>) -> Response {
    match sign_out(&p) {
        Ok(()) => Json(view(&p)).into_response(),
        Err(e) => source_err(e),
    }
}
