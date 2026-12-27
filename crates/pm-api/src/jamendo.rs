//! Jamendo (STEWARD-PLAN step 5.4): Creative Commons music with an official API and full-length
//! streams, FLAC included. Catalogue and endpoints live in `pm_sources::jamendo`; node-only OAuth
//! sign-in and streaming stay here.

use crate::state::NodeState;
use crate::streaming::StreamingService;
use crate::types::*;
use crate::ApiError;
use axum::http::StatusCode;
use serde_json::Value;
use std::sync::Arc;

pub use pm_sources::jamendo::{
    hit, id_of, numeric as shared_numeric, page_url, track_item, track_uri, JamendoCredentials,
    JamendoEndpoints, SharedEndpoints, SOURCE_ID, TRACK_URI_PREFIX,
};

pub(crate) fn configured(s: &NodeState) -> bool {
    s.jamendo.read().expect("jamendo").creds.configured()
}

fn upstream(e: impl std::fmt::Display) -> ApiError {
    ApiError::new(StatusCode::BAD_GATEWAY, format!("jamendo: {e}"))
}

fn numeric(id: &str) -> Result<&str, ApiError> {
    Ok(shared_numeric(id)?)
}

/// The client id the node's Jamendo sign-in is made with (`vault_cache`).
pub(crate) fn app_id(s: &NodeState) -> Option<String> {
    Some(s.jamendo.read().expect("jamendo").creds.client_id.clone()).filter(|c| !c.trim().is_empty())
}

fn endpoints(s: &NodeState) -> Result<JamendoEndpoints, ApiError> {
    let e = s.jamendo.read().expect("jamendo").clone();
    pm_sources::jamendo::check_configured(&e)?;
    Ok(e)
}

/// One API call; Jamendo answers 200 with `headers.status` = `failed` on errors.
pub(crate) async fn get_json(s: &NodeState, path: &str, query: &[(&str, String)]) -> Result<Value, ApiError> {
    let e = endpoints(s)?;
    Ok(pm_sources::jamendo::get_json(&s.http_client(), &e, path, query).await?)
}

pub struct Jamendo;

#[async_trait::async_trait]
impl StreamingService for Jamendo {
    fn id(&self) -> &'static str {
        SOURCE_ID
    }

    fn features(&self) -> &'static [&'static str] {
        &["search", "play", "library"]
    }

    fn info(&self, s: &NodeState) -> SourceInfo {
        SourceInfo {
            id: SOURCE_ID.into(),
            name: "Jamendo".into(),
            description: if configured(s) {
                "Independent Creative Commons music, full length and lossless; no account needed"
            } else {
                "Independent Creative Commons music, full length and lossless. No account needed, but whoever runs this node has to add a free Jamendo app key first"
            }
            .into(),
            status: if configured(s) { "ready" } else { "needs_config" }.into(),
        }
    }

    fn unified(&self, s: &NodeState) -> bool {
        configured(s)
    }

    async fn search(&self, s: &NodeState, term: &str, limit: u32) -> Result<Vec<SourceHit>, ApiError> {
        let e = endpoints(s)?;
        Ok(pm_sources::jamendo::search(&s.http_client(), &e, term, limit).await?)
    }

    async fn item(&self, s: &NodeState, id: &str) -> Result<SourceItem, ApiError> {
        let e = endpoints(s)?;
        Ok(pm_sources::jamendo::item(&s.http_client(), &e, id).await?)
    }
}

/// Open `jamendo:track:<id>` for a zone: FLAC first, MP3 when FLAC does not open.
pub(crate) fn open_track_blocking(
    shared: &SharedEndpoints,
    id: &str,
) -> Result<Box<dyn pm_zones::FrameSource>, pm_zones::SourceError> {
    let fail = |reason: String| pm_zones::SourceError::Open {
        uri: track_uri(id),
        reason,
    };
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Err(fail("bad Jamendo track id".into()));
    }
    let e = shared
        .read()
        .map_err(|_| fail("jamendo endpoints".into()))?
        .clone();
    let http = crate::sources::http_client();
    let flac = pm_sources::jamendo::audio_url_blocking(http, &e, id, "flac").map_err(fail)?;
    match crate::sources::open_http_stream(&flac) {
        Ok(src) => Ok(src),
        Err(_) => {
            let mp3 = pm_sources::jamendo::audio_url_blocking(http, &e, id, "mp32").map_err(fail)?;
            crate::sources::open_http_stream(&mp3).map_err(|_| fail("the stream did not open".into()))
        }
    }
}

/// `GET /v1/sources/jamendo/stream/{id}`: the track for browsers, relayed by the node so the
/// app's `client_id` never reaches the page (MP3: every browser plays it).
pub(crate) async fn stream(
    axum::extract::State(s): axum::extract::State<Arc<NodeState>>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<axum::response::Response, ApiError> {
    let id = numeric(&id)?.to_string();
    let e = endpoints(&s)?;
    let url = pm_sources::jamendo::audio_url(&s.http_client(), &e, &id, "mp32").await?;
    let resp = s
        .http_client()
        .get(&url)
        .send()
        .await
        .map_err(|e| upstream(e.without_url()))?;
    if !resp.status().is_success() {
        return Err(upstream(format!("stream answered {}", resp.status())));
    }
    let len = resp.content_length();
    let mut out = axum::response::Response::builder()
        .header(axum::http::header::CONTENT_TYPE, "audio/mpeg")
        .header(axum::http::header::CACHE_CONTROL, "private, max-age=3600");
    if let Some(n) = len {
        out = out.header(axum::http::header::CONTENT_LENGTH, n);
    }
    out.body(axum::body::Body::from_stream(resp.bytes_stream()))
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}

// ---- sign-in (OAuth 2, scope `music`): the user's likes and favourites ----

const USER_KEY: &str = "jamendo.user";

/// The signed-in Jamendo account. Access tokens last two hours; the refresh token renews them.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub(crate) struct UserSession {
    access_token: String,
    refresh_token: String,
    expires_at: i64,
    #[serde(default)]
    name: Option<String>,
}

fn now_unix() -> i64 {
    pm_library::db::now_unix()
}

fn pending() -> &'static std::sync::Mutex<std::collections::HashMap<String, (String, i64)>> {
    static P: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, (String, i64)>>> =
        std::sync::OnceLock::new();
    P.get_or_init(Default::default)
}

pub(crate) fn redirect_uri(s: &NodeState, headers: &axum::http::HeaderMap) -> String {
    format!("{}/jamendo/callback", crate::tidal::external_base(s, headers))
}

fn load_user(s: &NodeState) -> Option<UserSession> {
    s.library
        .lock()
        .expect("library poisoned")
        .get_setting(USER_KEY)
        .ok()
        .flatten()
        .and_then(|j| serde_json::from_str(&j).ok())
}

fn store_user(s: &NodeState, u: Option<&UserSession>) -> Result<(), ApiError> {
    let lib = s.library.lock().expect("library poisoned");
    match u {
        Some(u) => lib.set_setting(USER_KEY, &serde_json::to_string(u).expect("serializes"))?,
        None => {
            lib.delete_setting(USER_KEY)?;
        }
    }
    Ok(())
}

async fn grant(s: &NodeState, form: &[(&str, &str)]) -> Result<UserSession, ApiError> {
    let e = endpoints(s)?;
    let mut body: Vec<(&str, &str)> = vec![
        ("client_id", e.creds.client_id.as_str()),
        ("client_secret", e.creds.client_secret.as_str()),
    ];
    body.extend_from_slice(form);
    let body: String = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(body.iter())
        .finish();
    let resp = s
        .http_client()
        .post(format!("{}/oauth/grant", e.base.trim_end_matches('/')))
        .header(reqwest::header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .await
        .map_err(|err| upstream(err.without_url()))?;
    let status = resp.status();
    let v: Value = resp.json().await.map_err(|err| upstream(err.without_url()))?;
    let token = v["access_token"].as_str().filter(|t| !t.is_empty());
    match (status.is_success(), token) {
        (true, Some(t)) => Ok(UserSession {
            access_token: t.to_string(),
            refresh_token: v["refresh_token"].as_str().unwrap_or("").to_string(),
            expires_at: now_unix() + v["expires_in"].as_i64().unwrap_or(7200),
            name: None,
        }),
        _ => Err(upstream(format!(
            "sign-in refused: {}",
            v["error_description"]
                .as_str()
                .or(v["error"].as_str())
                .or(v["headers"]["error_message"].as_str())
                .unwrap_or("no access token")
        ))),
    }
}

/// The user's access token, renewed when it is about to expire.
async fn user_token(s: &NodeState) -> Result<String, ApiError> {
    let u = load_user(s).ok_or_else(|| {
        ApiError::new(
            StatusCode::PRECONDITION_FAILED,
            "sign in to Jamendo first (Settings › Music services)",
        )
    })?;
    if u.expires_at - now_unix() > 60 {
        return Ok(u.access_token);
    }
    let was = u.access_token.clone();
    let mut fresh = grant(
        s,
        &[
            ("grant_type", "refresh_token"),
            ("refresh_token", &u.refresh_token),
        ],
    )
    .await?;
    fresh.name = u.name;
    let lib = s.library.lock().expect("library poisoned");
    keep_refreshed(&lib, &was, &fresh).ok_or_else(|| {
        ApiError::new(
            StatusCode::PRECONDITION_FAILED,
            "sign in to Jamendo first (Settings › Music services)",
        )
    })
}

fn keep_refreshed(lib: &pm_library::Library, was: &str, fresh: &UserSession) -> Option<String> {
    let still = |cur: &str| serde_json::from_str::<UserSession>(cur).is_ok_and(|c| c.access_token == was);
    let raw = serde_json::to_string(fresh).expect("serializes");
    if crate::vault_cache::store_refreshed(lib, USER_KEY, still, &raw) {
        return Some(fresh.access_token.clone());
    }
    lib.get_setting(USER_KEY)
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_str::<UserSession>(&v).ok())
        .map(|c| c.access_token)
}

/// `POST /v1/sources/jamendo/login`: the Jamendo page where the user approves the node.
pub(crate) async fn login(
    axum::extract::State(s): axum::extract::State<Arc<NodeState>>,
    headers: axum::http::HeaderMap,
) -> crate::ApiResult<crate::tidal::LoginUrl> {
    let e = endpoints(&s)?;
    if e.creds.client_secret.trim().is_empty() {
        return Err(ApiError::new(
            StatusCode::PRECONDITION_FAILED,
            "Signing in to Jamendo needs an app with its secret: add one in Settings › Music services › Advanced",
        ));
    }
    let state = crate::tidal::random_urlsafe(24);
    let redirect = redirect_uri(&s, &headers);
    {
        let mut p = pending().lock().expect("pending");
        p.retain(|_, (_, at)| now_unix() - *at < 600);
        p.insert(state.clone(), (redirect.clone(), now_unix()));
    }
    let mut url =
        url::Url::parse(&format!("{}/oauth/authorize", e.base.trim_end_matches('/'))).map_err(upstream)?;
    url.query_pairs_mut()
        .append_pair("client_id", &e.creds.client_id)
        .append_pair("redirect_uri", &redirect)
        .append_pair("scope", "music")
        .append_pair("response_type", "code")
        .append_pair("state", &state);
    Ok(axum::Json(crate::tidal::LoginUrl { url: url.to_string() }))
}

#[derive(Debug, serde::Deserialize, Default)]
pub(crate) struct CallbackQuery {
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

/// `GET /jamendo/callback`: finishes the sign-in and sends the browser back to Sources › Jamendo.
pub(crate) async fn callback(
    axum::extract::State(s): axum::extract::State<Arc<NodeState>>,
    axum::extract::Query(q): axum::extract::Query<CallbackQuery>,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    match finish_login(&s, q).await {
        Ok(()) => axum::response::Redirect::to("/source/jamendo?jamendo=signed_in").into_response(),
        Err(e) => {
            let msg: String = url::form_urlencoded::byte_serialize(e.message.as_bytes()).collect();
            axum::response::Redirect::to(&format!("/source/jamendo?jamendo=error&message={msg}"))
                .into_response()
        }
    }
}

async fn finish_login(s: &NodeState, q: CallbackQuery) -> Result<(), ApiError> {
    if let Some(err) = q.error {
        return Err(ApiError::bad_request(format!(
            "Jamendo refused the sign-in: {err}"
        )));
    }
    let (Some(code), Some(state)) = (q.code, q.state) else {
        return Err(ApiError::bad_request("missing code or state"));
    };
    let (redirect, _) = pending()
        .lock()
        .expect("pending")
        .remove(&state)
        .ok_or_else(|| ApiError::bad_request("unknown or expired sign-in; start again"))?;
    let mut session = grant(
        s,
        &[
            ("grant_type", "authorization_code"),
            ("code", &code),
            ("redirect_uri", &redirect),
        ],
    )
    .await?;
    if let Ok(v) = get_json(s, "/users/", &[("access_token", session.access_token.clone())]).await {
        session.name = v["results"][0]["dispname"]
            .as_str()
            .or(v["results"][0]["name"].as_str())
            .map(str::to_string);
    }
    {
        let lib = s.library.lock().expect("library poisoned");
        lib.set_setting(USER_KEY, &serde_json::to_string(&session).expect("serializes"))?;
        crate::vault_cache::new_sign_in(&lib, "jamendo");
    }
    tracing::info!("Jamendo sign-in stored");
    Ok(())
}

#[derive(serde::Serialize)]
pub(crate) struct JamendoStatus {
    configured: bool,
    signed_in: bool,
    name: Option<String>,
    redirect_uri: String,
    can_sign_in: bool,
}

fn status_view(s: &NodeState, headers: &axum::http::HeaderMap) -> JamendoStatus {
    let u = load_user(s);
    JamendoStatus {
        configured: configured(s),
        signed_in: u.is_some(),
        name: u.and_then(|u| u.name),
        redirect_uri: redirect_uri(s, headers),
        can_sign_in: !s
            .jamendo
            .read()
            .expect("jamendo")
            .creds
            .client_secret
            .trim()
            .is_empty(),
    }
}

/// `GET /v1/sources/jamendo/status`.
pub(crate) async fn status(
    axum::extract::State(s): axum::extract::State<Arc<NodeState>>,
    headers: axum::http::HeaderMap,
) -> crate::ApiResult<JamendoStatus> {
    Ok(axum::Json(status_view(&s, &headers)))
}

/// `POST /v1/sources/jamendo/logout`: forgets the tokens.
pub(crate) async fn logout(
    axum::extract::State(s): axum::extract::State<Arc<NodeState>>,
    headers: axum::http::HeaderMap,
) -> crate::ApiResult<JamendoStatus> {
    store_user(&s, None)?;
    Ok(axum::Json(status_view(&s, &headers)))
}

/// The node's Jamendo app changed (Settings › Service apps): the sign-in belonged to the old one.
pub(crate) fn app_changed(s: &NodeState) -> Result<(), ApiError> {
    store_user(s, None)
}

/// `POST /v1/sources/jamendo/collection/import`: the tracks the user liked or added to favourites
/// on Jamendo, as bookmarks on this node (by their Jamendo link).
pub(crate) async fn import_collection(
    axum::extract::State(s): axum::extract::State<Arc<NodeState>>,
) -> crate::ApiResult<crate::tidal::ImportReport> {
    let token = user_token(&s).await?;
    let mut report = crate::tidal::ImportReport::default();
    let mut ids: Vec<String> = Vec::new();
    for offset in (0..2000).step_by(200) {
        let v = get_json(
            &s,
            "/users/tracks/",
            &[
                ("access_token", token.clone()),
                ("relation", "like favorite".into()),
                ("track_type", "single albumtrack".into()),
                ("limit", "200".into()),
                ("offset", offset.to_string()),
            ],
        )
        .await?;
        let page: Vec<String> = v["results"][0]["tracks"]
            .as_array()
            .map(|a| a.iter().filter_map(id_of).collect())
            .unwrap_or_default();
        let n = page.len();
        for id in page {
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        if n < 200 {
            break;
        }
    }
    let lib = s.library.lock().expect("library poisoned");
    for id in ids {
        match pm_model::MusicUri::parse(&page_url("track", &id)) {
            Ok(uri) => {
                crate::bookmarks::add(&lib, uri)?;
                report.imported += 1;
            }
            Err(_) => report.skipped += 1,
        }
    }
    drop(lib);
    s.notify_library();
    Ok(axum::Json(report))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_refresh_is_kept_only_over_the_session_it_came_from() {
        let lib = pm_library::Library::open_in_memory().unwrap();
        let session = |at: &str| UserSession {
            access_token: at.into(),
            refresh_token: "r".into(),
            expires_at: 0,
            name: None,
        };
        let put = |u: &UserSession| {
            lib.set_setting(USER_KEY, &serde_json::to_string(u).unwrap())
                .unwrap()
        };
        let stored = || {
            lib.get_setting(USER_KEY)
                .unwrap()
                .map(|v| serde_json::from_str::<UserSession>(&v).unwrap().access_token)
        };
        put(&session("a1"));
        assert_eq!(keep_refreshed(&lib, "a1", &session("a2")).as_deref(), Some("a2"));
        assert_eq!(stored().as_deref(), Some("a2"));
        put(&session("other"));
        assert_eq!(
            keep_refreshed(&lib, "a2", &session("a3")).as_deref(),
            Some("other")
        );
        assert_eq!(stored().as_deref(), Some("other"));
        lib.delete_setting(USER_KEY).unwrap();
        assert_eq!(keep_refreshed(&lib, "other", &session("o2")), None);
        assert_eq!(stored(), None);
    }
}
