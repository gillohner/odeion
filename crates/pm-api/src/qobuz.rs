//! Qobuz (owner, 2026-10-22: "add qobuz same way as tidal"; STEWARD-DUAL-MODE.md). Qobuz has no
//! open API, so the source is unofficial-only: it uses the private API Qobuz's own players use,
//! opt-in behind a warning, and can stop working at any time.
//!
//! - **App:** the current web player's app ID, signing secret and OAuth `privateKey`, discovered
//!   automatically and cached for the whole node. `[qobuz] app_id` / `app_secret` and
//!   `PM_QOBUZ_APP_ID` / `_SECRET` (with optional `private_key`) are silent admin overrides and
//!   suppress discovery.
//! - **Sign-in:** Qobuz's own browser sign-in (`/signin/oauth`) returning to the node with a
//!   one-time random path value (`/qobuz/callback/{nonce}?code_autorisation=…`), or pasted back via
//!   `/v1/sources/qobuz/unofficial/browser/finish`; the node keeps only the session token Qobuz
//!   answers with (a sign-in: a backup carries it only under the passphrase). Accounts without a
//!   streaming plan are refused there.
//! - **Streams:** `track/getFileUrl` (signed with the app secret) answers a plain FLAC URL, up to
//!   24-bit/192 kHz, read straight into the decoder. A sample (30 s) answer is refused, not played.
//! - **Health:** a failure of the mode itself (refused app) switches it off and the page says why,
//!   with Retry; an ended session (401) clears the session while keeping quality and asks the
//!   person to sign in again. Qobuz links still open on qobuz.com and match through Pinakes.

use crate::accounts::Who;
use crate::state::NodeState;
use crate::streaming::StreamingService;
use crate::types::*;
use crate::{ApiError, ApiResult};
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

// The app values, sign-in, catalogue and stream URLs are shared with the phone (pm-sources).
pub use pm_sources::qobuz::*;

fn now() -> i64 {
    pm_library::db::now_unix()
}

// ---- state ---------------------------------------------------------------------------------------

/// This person's Qobuz: their own sign-in, switch, quality and health.
pub fn load(lib: &pm_library::Library, who: &Who) -> ModeState {
    who.get(lib, STATE_KEY)
        .and_then(|v| serde_json::from_str(&v).ok())
        .unwrap_or_default()
}

/// Stable short tag identifying `who`'s active Qobuz session (for cache isolation).
pub(crate) fn account_tag(lib: &pm_library::Library, who: &Who) -> Option<String> {
    let st = load(lib, who);
    let sess = st.session.filter(|_| st.enabled)?;
    let mut h = blake3::Hasher::new();
    h.update(sess.user_id.as_deref().unwrap_or_default().as_bytes());
    h.update(b"|");
    h.update(sess.token.as_bytes());
    Some(h.finalize().to_hex()[..16].to_string())
}

fn save(lib: &pm_library::Library, who: &Who, st: &ModeState) {
    let _ = who.put(
        lib,
        STATE_KEY,
        Some(&serde_json::to_string(st).expect("state serializes")),
    );
}

pub(crate) fn update(s: &NodeState, who: &Who, f: impl FnOnce(&mut ModeState)) {
    let lib = s.library.lock().expect("library poisoned");
    let mut st = load(&lib, who);
    f(&mut st);
    save(&lib, who, &st);
}

/// [`update`] for an interactive sign-in: the state and the vault's "new sign-in" mark (the
/// owner's only: the vault is theirs) are written under one library guard, so no vault pass sees
/// one without the other. Only while `ex` still stands, looked at under the same guard: a sign-out
/// clears it before it writes, so it is never undone by an exchange that was under way.
fn try_update_signed_in(
    s: &NodeState,
    who: &Who,
    service: &str,
    ex: &Exchange,
    f: impl FnOnce(&mut ModeState),
) -> Result<(), ApiError> {
    let lib = s.library.lock().expect("library poisoned");
    if !ex.stands() {
        return Err(ApiError::new(StatusCode::CONFLICT, SIGN_IN_TAKEN_BACK));
    }
    if !who.is_owner() && crate::accounts::source_policy(&lib) == crate::accounts::SourcePolicy::Node {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            crate::accounts::NODE_SOURCES_ONLY,
        ));
    }
    let mut st = load(&lib, who);
    f(&mut st);
    who.put(
        &lib,
        STATE_KEY,
        Some(&serde_json::to_string(&st).expect("state serializes")),
    )?;
    if who.is_owner() {
        crate::vault_cache::new_sign_in(&lib, service);
    }
    Ok(())
}

fn cached_app(lib: &pm_library::Library) -> Option<App> {
    lib.get_setting(APP_KEY)
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_str(&v).ok())
        .filter(|a: &App| !a.id.is_empty() && !a.secret.is_empty())
}

fn cache_app(lib: &pm_library::Library, app: &App) -> Result<(), ApiError> {
    lib.set_setting(APP_KEY, &serde_json::to_string(app).expect("app serializes"))?;
    Ok(())
}

/// The node's [`AppCache`]: its settings, one set of app values for everyone on it.
pub(crate) struct NodeApps<'a>(pub &'a pm_library::LibraryLock);

impl AppCache for NodeApps<'_> {
    fn cached(&self) -> Option<App> {
        cached_app(&self.0.lock().unwrap_or_else(|e| e.into_inner()))
    }

    fn keep(&self, app: &App) -> Result<(), pm_sources::SourceError> {
        cache_app(&self.0.lock().unwrap_or_else(|e| e.into_inner()), app)
            .map_err(|e| pm_sources::SourceError::new(e.status, e.message))
    }
}

/// The app id the node's Qobuz sign-in is made with (`vault_cache`).
pub(crate) fn app_id(s: &NodeState) -> Option<String> {
    app_of(&s.library.lock().expect("library poisoned")).map(|a| a.id)
}

/// The admin override wins; otherwise the last web-player app is reused.
pub fn app_of(lib: &pm_library::Library) -> Option<App> {
    pm_sources::qobuz::configured_app().or_else(|| cached_app(lib))
}

/// On, signed in and with an app: Qobuz searches and plays for this person.
pub fn streams(s: &NodeState, who: &Who) -> bool {
    let lib = s.library.lock().expect("library poisoned");
    let st = load(&lib, who);
    st.enabled && st.session.is_some() && app_of(&lib).is_some()
}

/// The app and this person's session token, when the source can answer for them.
pub(crate) fn ready(s: &NodeState, who: &Who) -> Result<(App, Session), ApiError> {
    let lib = s.library.lock().expect("library poisoned");
    let st = load(&lib, who);
    let app = app_of(&lib).ok_or_else(|| {
        ApiError::new(
            StatusCode::PRECONDITION_FAILED,
            "Sign in to Qobuz again to refresh automatic setup",
        )
    })?;
    if !st.enabled {
        return Err(ApiError::new(
            StatusCode::PRECONDITION_FAILED,
            "Qobuz is off: switch it on under Settings › Music services",
        ));
    }
    let sess = st
        .session
        .ok_or_else(|| ApiError::new(StatusCode::PRECONDITION_FAILED, not_connected(who)))?;
    Ok((app, sess))
}

/// Why Qobuz can't answer for this person: no sign-in of their own.
pub(crate) fn not_connected(who: &Who) -> String {
    match who {
        Who::Owner => "Sign in to Qobuz first (Settings › Music services)".into(),
        Who::Listener(_) => "Connect Qobuz (Settings › Music services) to play this".into(),
        Who::ListenerOnNode(_) => "This node has no Qobuz sign-in: ask its owner to sign in".into(),
        Who::Nobody => "Qobuz plays with the account of whoever queued it, and this has none".into(),
    }
}

// ---- API -----------------------------------------------------------------------------------------

/// What a failed catalogue call answers: an ended session clears the session and switches the mode off.
pub(crate) fn failed(s: &NodeState, e: CallError) -> ApiError {
    match e {
        CallError::Ended(e) => {
            update(s, &crate::accounts::asking(), |st| end(st, &e));
            ApiError::new(StatusCode::BAD_GATEWAY, e.to_string())
        }
        CallError::Other(e) => e.into(),
    }
}

/// An ended session: clear only that session, switch the mode off, keep quality and bookmarks.
fn end(st: &mut ModeState, ended: &EndedSession) {
    if st.end(ended) {
        tracing::warn!("Qobuz ended the session");
    }
}

pub struct Qobuz;

#[async_trait::async_trait]
impl StreamingService for Qobuz {
    fn id(&self) -> &'static str {
        SOURCE_ID
    }

    fn unified(&self, s: &NodeState) -> bool {
        streams(s, &crate::accounts::asking())
    }

    fn features(&self) -> &'static [&'static str] {
        &["search", "play", "artists"]
    }

    fn stage(&self) -> &'static str {
        "unofficial"
    }

    fn info(&self, s: &NodeState) -> SourceInfo {
        let lib = s.library.lock().expect("library poisoned");
        let st = load(&lib, &crate::accounts::asking());
        let status = if let Some(h) = st.health.as_ref().filter(|h| !h.ok && !st.enabled) {
            format!("error: {}", h.detail)
        } else if st.session.is_none() {
            "needs sign-in".to_string()
        } else if !st.enabled {
            "off: switch Qobuz (unofficial) on under Settings › Music services".to_string()
        } else {
            "signed in".to_string()
        };
        SourceInfo {
            id: SOURCE_ID.into(),
            name: "Qobuz".into(),
            description: "Unofficial: search, albums and full tracks in FLAC up to 24-bit/192 kHz with your Qobuz plan, through Qobuz's private API".into(),
            status,
        }
    }

    async fn search(&self, s: &NodeState, term: &str, limit: u32) -> Result<Vec<SourceHit>, ApiError> {
        let (app, sess) = ready(s, &crate::accounts::asking())?;
        pm_sources::qobuz::search(&s.http_client(), &app, &sess.token, term, limit)
            .await
            .map_err(|e| failed(s, e))
    }

    async fn item(&self, s: &NodeState, id: &str) -> Result<SourceItem, ApiError> {
        // A bad id is said before anything about the sign-in (as before the move)
        if let Some(aid) = id.strip_prefix("album:") {
            album_id(aid)?;
        } else if let Some(tid) = id.strip_prefix("track:") {
            numeric(tid)?;
        } else if let Some(pid) = id.strip_prefix("playlist:") {
            numeric(pid)?;
            // Playlists are always personal: never read the owner's under SourcePolicy::Node.
            let who = crate::accounts::asking().own();
            return crate::accounts::ASKING
                .scope(who.clone(), async move {
                    let (app, sess) = ready(s, &who)?;
                    pm_sources::qobuz::item(&s.http_client(), &app, &sess.token, id)
                        .await
                        .map_err(|e| failed(s, e))
                })
                .await;
        } else {
            return Err(ApiError::bad_request(
                "a Qobuz item is album:<id>, track:<id> or playlist:<id>",
            ));
        }
        let (app, sess) = ready(s, &crate::accounts::asking())?;
        pm_sources::qobuz::item(&s.http_client(), &app, &sess.token, id)
            .await
            .map_err(|e| failed(s, e))
    }

    async fn artist(&self, s: &NodeState, id: &str) -> Result<SourceArtist, ApiError> {
        numeric(id.strip_prefix("artist:").unwrap_or(id))?;
        let (app, sess) = ready(s, &crate::accounts::asking())?;
        pm_sources::qobuz::artist(&s.http_client(), &app, &sess.token, id)
            .await
            .map_err(|e| failed(s, e))
    }
}

/// What an album is on Qobuz, with the asking person's own sign-in. A refusal here never signs anyone
/// out, and missing sign-in or transient errors do not write a global negative cache entry.
pub(crate) async fn facts_of_album(s: &NodeState, id: &str) -> crate::one_page::FactsAnswer {
    use crate::one_page::FactsAnswer;
    let Ok((app, sess)) = ready(s, &crate::accounts::asking()) else {
        return FactsAnswer::Unavailable;
    };
    let http = s.http_client();
    let asked = pm_sources::qobuz::album_facts(&http, &app, &sess.token, id);
    match tokio::time::timeout(NAME_FOR, asked).await {
        Ok(Ok(f)) => FactsAnswer::Found(crate::one_page::AlbumFacts {
            title: f.title,
            upc: f.upc,
            quality: f.quality,
            artist: f.artist,
        }),
        Ok(Err(pm_sources::qobuz::CallError::Other(e))) if e.status == StatusCode::NOT_FOUND => {
            FactsAnswer::Missing
        }
        _ => FactsAnswer::Unavailable,
    }
}

/// How long an item is waited for when only its name and cover are wanted.
const NAME_FOR: Duration = Duration::from_secs(5);
/// How long an item Qobuz gave no answer about isn't asked for again, and all of them after Qobuz
/// did not answer in time.
const MISSED_FOR: Duration = Duration::from_secs(600);
const DOWN_FOR: Duration = Duration::from_secs(60);

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct MissedKey {
    db: std::path::PathBuf,
    who: String,
    account: String,
    what: String,
}

/// What Qobuz had no answer for, per node, person and account, and until when.
fn missed() -> &'static std::sync::Mutex<std::collections::HashMap<MissedKey, std::time::Instant>> {
    static M: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<MissedKey, std::time::Instant>>,
    > = std::sync::OnceLock::new();
    M.get_or_init(Default::default)
}

/// An item (or `artist:<id>`) for its name and cover, with the asking person's own sign-in. Unlike `item` a refusal
/// signs nobody out, a slow answer is given up, and one without an answer isn't asked again for a
/// while.
pub(crate) async fn item_quietly(s: &NodeState, id: &str) -> Result<SourceItem, ApiError> {
    if let Some(track) = id.strip_prefix("track:") {
        return Ok(track_quietly(s, track).await?.0);
    }
    let who = if id.starts_with("playlist:") {
        crate::accounts::asking().own()
    } else {
        crate::accounts::asking()
    };
    let (app, sess) = ready(s, &who)?;
    let http = s.http_client();
    let asked = async {
        let Some(artist) = id.strip_prefix("artist:") else {
            return pm_sources::qobuz::item(&http, &app, &sess.token, id).await;
        };
        let a = pm_sources::qobuz::describe_item(&http, &app, &sess.token, "artist", artist).await?;
        Ok(SourceItem {
            source: SOURCE_ID.into(),
            id: id.into(),
            title: a.title,
            creator: None,
            year: None,
            description: None,
            licence: None,
            image: a.image,
            url: format!("https://open.qobuz.com/artist/{artist}"),
            tracks: Vec::new(),
            library_album_id: None,
            ..Default::default()
        })
    };
    quietly(s, &who, &sess, id, asked).await
}

/// A song and its ISRC in one request, asked for like [`item_quietly`].
pub(crate) async fn track_quietly(s: &NodeState, id: &str) -> Result<(SourceItem, Option<String>), ApiError> {
    numeric(id)?;
    let who = crate::accounts::asking();
    let (app, sess) = ready(s, &who)?;
    let http = s.http_client();
    let asked = pm_sources::qobuz::track_detail(&http, &app, &sess.token, id);
    quietly(s, &who, &sess, &format!("track:{id}"), asked).await
}

/// Waits for `asked` (about the item `id`) as [`item_quietly`] says.
async fn quietly<T>(
    s: &NodeState,
    who: &Who,
    sess: &Session,
    id: &str,
    asked: impl std::future::Future<Output = Result<T, CallError>>,
) -> Result<T, ApiError> {
    let account = sess
        .user_id
        .as_deref()
        .filter(|x| !x.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| blake3::hash(sess.token.as_bytes()).to_hex()[..16].to_string());
    let key = |what: &str| MissedKey {
        db: s.db_path.clone(),
        who: who.tag(),
        account: account.clone(),
        what: what.to_string(),
    };
    let give_up = |m: &str| ApiError::new(StatusCode::BAD_GATEWAY, m);
    {
        let mut m = missed().lock().expect("qobuz misses");
        m.retain(|_, until| *until > std::time::Instant::now());
        if m.contains_key(&key(id)) || m.contains_key(&key("*")) {
            return Err(give_up("Qobuz had no answer a moment ago"));
        }
    }
    let (what, wait, e) = match tokio::time::timeout(NAME_FOR, asked).await {
        Ok(Ok(it)) => return Ok(it),
        Ok(Err(CallError::Ended(e))) => (id, MISSED_FOR, give_up(&e.to_string())),
        Ok(Err(CallError::Other(e))) => (id, MISSED_FOR, e.into()),
        Err(_) => ("*", DOWN_FOR, give_up("Qobuz did not answer in time")),
    };
    missed()
        .lock()
        .expect("qobuz misses")
        .insert(key(what), std::time::Instant::now() + wait);
    Err(e)
}

/// A Qobuz track's ISRC (needs Qobuz on & signed in).
pub(crate) async fn node_track_isrc(s: &NodeState, id: &str) -> Option<String> {
    node_track_detail(s, id).await.and_then(|(_, isrc)| isrc)
}

/// Full detail + ISRC for a single Qobuz track (needs Qobuz on & signed in). Only names and ids:
/// a refusal signs nobody out.
pub(crate) async fn node_track_detail(s: &NodeState, id: &str) -> Option<(SourceItem, Option<String>)> {
    track_quietly(s, id).await.ok()
}

/// How long a song is looked for by its ISRC.
const ISRC_FOR: Duration = Duration::from_secs(5);
/// How long what was found is kept, as TIDAL's.
const ISRC_KEPT: i64 = 7 * 24 * 3600;

/// Where an ISRC's songs are kept: per person and per account that answered (never its token), so
/// a switch between the node's sign-in and one's own, or to another account, asks again.
fn isrc_key(who: &Who, sess: &Session, isrc: &str) -> String {
    let account = sess.user_id.as_deref().unwrap_or_default();
    let country = sess.country.as_deref().unwrap_or_default();
    format!("qobuz.version.isrc.{}.{account}.{country}.{isrc}", who.tag())
}

fn isrc_kept(s: &NodeState, who: &Who, sess: &Session, isrc: &str) -> Option<Vec<Version>> {
    let kept = who.get(
        &s.library.lock().expect("library poisoned"),
        &isrc_key(who, sess, isrc),
    )?;
    let (at, v) = serde_json::from_str::<(i64, Vec<Version>)>(&kept).ok()?;
    (now() - at < ISRC_KEPT).then_some(v)
}

/// What [`isrc_versions`] kept for the asking person, asking nobody. `None`: never looked up, or the
/// person has no Qobuz and nothing would come of asking (then it is an empty answer).
pub(crate) fn isrc_kept_versions(s: &NodeState, isrc: &str) -> Option<Vec<Version>> {
    let who = crate::accounts::asking();
    match ready(s, &who) {
        Ok((_, sess)) => isrc_kept(s, &who, &sess, isrc),
        Err(_) => Some(Vec::new()),
    }
}

/// How many songs one opening of a collection looks up on Qobuz, and for how long from the first
/// one on. What is found is kept, so the next opening goes on where this one stopped; until then a
/// song plays from the next service that has it.
const LOOKUPS: usize = 40;
const LOOKUPS_FOR: Duration = Duration::from_secs(6);

/// What one opening of a collection may still ask of Qobuz.
#[derive(Default)]
pub(crate) struct Lookups(std::sync::Mutex<(usize, Option<std::time::Instant>)>);

impl Lookups {
    /// Starts the clock; `false` once no lookup is left.
    pub(crate) fn begin(&self) -> bool {
        let mut l = self.0.lock().expect("lookups");
        let since = *l.1.get_or_insert_with(std::time::Instant::now);
        l.0 < LOOKUPS && since.elapsed() < LOOKUPS_FOR
    }

    fn take(&self) -> bool {
        let left = self.begin();
        if left {
            self.0.lock().expect("lookups").0 += 1;
        }
        left
    }

    /// Qobuz does not answer: the rest of this opening does without it.
    fn stop(&self) {
        self.0.lock().expect("lookups").0 = LOOKUPS;
    }
}

/// [`isrc_versions`] while `lookups` has one left; what is kept already counts for nothing. `None`:
/// not asked this time.
pub(crate) async fn isrc_versions_within(
    s: &NodeState,
    isrc: &str,
    lookups: Option<&Lookups>,
) -> Option<Result<Vec<Version>, ApiError>> {
    let who = crate::accounts::asking();
    let kept = ready(s, &who).is_ok_and(|(_, sess)| isrc_kept(s, &who, &sess, isrc).is_some());
    let lookups = lookups.filter(|_| !kept);
    if lookups.is_some_and(|l| !l.take()) {
        return None;
    }
    let found = isrc_versions(s, isrc).await;
    if let (Some(l), Err(e)) = (lookups, &found) {
        if e.status == StatusCode::GATEWAY_TIMEOUT {
            l.stop();
        }
    }
    Some(found)
}

/// Qobuz's songs with exactly this ISRC, looked up with the asking person's own sign-in and kept per
/// person: what an account can play depends on its country. A refusal here never signs anyone out.
pub(crate) async fn isrc_versions(s: &NodeState, isrc: &str) -> Result<Vec<Version>, ApiError> {
    let who = crate::accounts::asking();
    let (app, sess) = ready(s, &who)?;
    if let Some(v) = isrc_kept(s, &who, &sess, isrc) {
        return Ok(v);
    }
    let key = isrc_key(&who, &sess, isrc);
    let http = s.http_client();
    let asked = pm_sources::qobuz::tracks_by_isrc(&http, &app, &sess.token, isrc);
    let hits = match tokio::time::timeout(ISRC_FOR, asked).await {
        Ok(hits) => hits.map_err(|e| match e {
            CallError::Ended(e) => ApiError::new(StatusCode::BAD_GATEWAY, e.to_string()),
            CallError::Other(e) => e.into(),
        })?,
        Err(_) => {
            return Err(ApiError::new(
                StatusCode::GATEWAY_TIMEOUT,
                "Qobuz did not answer in time",
            ))
        }
    };
    let out: Vec<Version> = hits
        .into_iter()
        .map(|h| Version {
            page: None,
            source: SOURCE_ID.into(),
            id: h.id,
            label: "Qobuz".into(),
            url: h.url,
            uri: h.uri,
            ..Default::default()
        })
        .collect();
    let j = serde_json::to_string(&(now(), &out)).expect("serializes");
    let _ = who.put(&s.library.lock().expect("library poisoned"), &key, Some(&j));
    Ok(out)
}

/// How long an artist's top songs are waited for: a Play then still has time for an album instead.
const TOP_SONGS_FOR: Duration = Duration::from_secs(5);

/// An artist's most played songs on Qobuz, as hits with queue URIs.
pub(crate) async fn artist_top_songs(
    s: &NodeState,
    id: &str,
    limit: usize,
) -> Result<Vec<SourceHit>, ApiError> {
    numeric(id)?;
    let (app, sess) = ready(s, &crate::accounts::asking())?;
    let http = s.http_client();
    let songs = pm_sources::qobuz::artist_top_tracks(&http, &app, &sess.token, id, limit);
    match tokio::time::timeout(TOP_SONGS_FOR, songs).await {
        Ok(songs) => Ok(songs?),
        Err(_) => Err(ApiError::new(
            StatusCode::GATEWAY_TIMEOUT,
            "Qobuz did not answer in time",
        )),
    }
}

// ---- status, settings, sign-in ---------------------------------------------------------------------

const MAX_PENDING: usize = 256;

#[derive(Clone)]
struct Pending {
    who: Who,
    binding: Option<String>,
    /// The app's tunnel it comes back through, when it was started through one.
    app_end: Option<crate::peer::AppEnd>,
    in_app: bool,
    android: bool,
    /// Its one-time value is used up and the code is being exchanged ([`Exchange`]).
    exchanging: bool,
    started: Instant,
    #[cfg(any(test, feature = "test-hooks"))]
    aged: Duration,
}

impl Pending {
    fn waits(&self) -> bool {
        self.exchanging || self.elapsed() < SIGN_IN_FOR
    }

    fn elapsed(&self) -> Duration {
        #[cfg(any(test, feature = "test-hooks"))]
        {
            self.started.elapsed().saturating_add(self.aged)
        }
        #[cfg(not(any(test, feature = "test-hooks")))]
        {
            self.started.elapsed()
        }
    }
}

fn pending() -> &'static Mutex<HashMap<String, Pending>> {
    static P: OnceLock<Mutex<HashMap<String, Pending>>> = OnceLock::new();
    P.get_or_init(|| Mutex::new(HashMap::new()))
}

/// A sign-in whose code is being exchanged. It stays in [`pending`] so that a sign-out, a newer
/// start or the listener's removal takes it out: its session is then not kept. Gone with its end.
struct Exchange(String);

impl Exchange {
    /// Takes `key`'s sign-in for its one exchange.
    fn start(map: &mut HashMap<String, Pending>, key: String) -> Option<(Pending, Self)> {
        let p = map.get_mut(&key)?;
        p.exchanging = true;
        Some((p.clone(), Self(key)))
    }

    /// Whether nothing took it back meanwhile.
    fn stands(&self) -> bool {
        pending().lock().expect("qobuz pending").contains_key(&self.0)
    }
}

impl Drop for Exchange {
    fn drop(&mut self) {
        pending()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.0);
    }
}

#[cfg(any(test, feature = "test-hooks"))]
pub fn age_pending(by: Duration) {
    let mut map = pending().lock().expect("qobuz pending");
    for p in map.values_mut() {
        p.aged = p.aged.saturating_add(by);
    }
}

fn has_pending(who: &Who) -> bool {
    let mut map = pending().lock().expect("qobuz pending");
    map.retain(|_, p| p.waits());
    map.values().any(|p| p.who == *who)
}

pub(crate) fn clear_pending_for(who: &Who) {
    let mut map = pending().lock().expect("qobuz pending");
    map.retain(|_, p| p.who != *who);
}

fn insert_pending(nonce: String, entry: Pending) {
    let mut map = pending().lock().expect("qobuz pending");
    map.retain(|_, p| p.who != entry.who && p.waits());
    while map.len() >= MAX_PENDING {
        let Some(oldest) = map.iter().min_by_key(|(_, p)| p.started).map(|(k, _)| k.clone()) else {
            break;
        };
        map.remove(&oldest);
    }
    map.insert(nonce, entry);
}

enum TakeCallback {
    Ready(Pending, Exchange),
    /// Not this browser's to finish: it keeps waiting, for its own browser or for the pasted address.
    Paste {
        in_app: bool,
        android: bool,
    },
    Missing,
}

fn take_pending_for_callback(
    nonce: &str,
    headers: &HeaderMap,
    from: Option<&crate::peer::AppEnd>,
) -> TakeCallback {
    let mut map = pending().lock().expect("qobuz pending");
    map.retain(|_, p| p.waits());
    let Some(key) = map
        .iter()
        .find(|(k, p)| !p.exchanging && crate::state::same_secret(k, nonce))
        .map(|(k, _)| k.clone())
    else {
        return TakeCallback::Missing;
    };
    let p = map.get(&key).expect("checked present");
    // The app's page and the device's browser share no cookie. Back through the very tunnel it was
    // started through, it is on the device that started it: someone else who was sent the link
    // comes back to their own device, where that tunnel isn't.
    let same_app = p.app_end.as_ref().zip(from).is_some_and(|(a, b)| a.is(b));
    if !same_app
        && crate::accounts::check_login(
            "qobuz",
            &p.who,
            p.binding.as_deref(),
            &crate::accounts::LoginFinish::Browser(headers.clone()),
        )
        .is_err()
    {
        return TakeCallback::Paste {
            in_app: p.in_app,
            android: p.android,
        };
    }
    match Exchange::start(&mut map, key) {
        Some((p, ex)) => TakeCallback::Ready(p, ex),
        None => TakeCallback::Missing,
    }
}

fn take_pending_for(who: &Who, nonce: &str) -> Result<(Pending, Exchange), ApiError> {
    let none = || {
        ApiError::new(
            StatusCode::CONFLICT,
            "No Qobuz sign-in is waiting here. Press Sign in at Qobuz, sign in, then paste the address.",
        )
    };
    let mut map = pending().lock().expect("qobuz pending");
    let key = map
        .iter()
        .find(|(_, p)| p.who == *who && !p.exchanging)
        .map(|(k, _)| k.clone())
        .ok_or_else(none)?;
    if map.get(&key).is_some_and(|p| p.elapsed() >= SIGN_IN_FOR) {
        map.remove(&key);
        return Err(ApiError::new(
            StatusCode::GONE,
            "That sign-in waited too long and expired. Press Sign in at Qobuz to start again.",
        ));
    }
    if !crate::state::same_secret(&key, nonce) {
        return Err(ApiError::bad_request(
            "That address does not match the sign-in waiting here. Press Sign in at Qobuz to start again.",
        ));
    }
    Exchange::start(&mut map, key).ok_or_else(none)
}

pub(crate) fn view(s: &NodeState, who: &Who) -> QobuzStatus {
    let mut st = status(&load(&s.library.lock().expect("library poisoned"), who));
    st.browser_pending = has_pending(who);
    st
}

/// `GET /v1/sources/qobuz/unofficial`.
pub(crate) async fn get_status(
    State(s): State<Arc<NodeState>>,
    axum::Extension(caller): axum::Extension<crate::accounts::Caller>,
) -> ApiResult<QobuzStatus> {
    Ok(Json(view(&s, &Who::of(&caller))))
}

#[derive(Debug, Deserialize)]
pub struct QobuzUpdate {
    pub enabled: Option<bool>,
    pub quality: Option<String>,
}

/// `PUT /v1/sources/qobuz/unofficial {enabled?, quality?}`.
pub(crate) async fn put(
    State(s): State<Arc<NodeState>>,
    axum::Extension(caller): axum::Extension<crate::accounts::Caller>,
    Json(u): Json<QobuzUpdate>,
) -> ApiResult<QobuzStatus> {
    let who = Who::of(&caller);
    if let Some(q) = &u.quality {
        if q != "max" && q != "cd" && q != "mp3" {
            return Err(ApiError::bad_request("quality is max, cd or mp3"));
        }
    }
    update(&s, &who, |st| {
        if let Some(e) = u.enabled {
            st.enabled = e;
            if e {
                // Switching it on again is the Retry
                st.health = None;
            }
        }
        if let Some(q) = u.quality {
            st.quality = q;
        }
    });
    crate::search::forget_answers(&s);
    Ok(Json(view(&s, &who)))
}

/// `POST /v1/sources/qobuz/unofficial/login`: retired route kept for older pages; answers
/// plainly without sending anything to Qobuz.
pub(crate) async fn login(
    axum::Extension(caller): axum::Extension<crate::accounts::Caller>,
    _body: Option<Json<serde_json::Value>>,
) -> ApiResult<QobuzStatus> {
    if Who::of(&caller) == Who::Nobody {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "sign in to the node first"));
    }
    Err(retired_login_error().into())
}

#[derive(Debug, Default, Deserialize)]
pub(crate) struct BrowserStartReq {
    #[serde(default)]
    in_app: bool,
    #[serde(default)]
    android: bool,
}

#[derive(Debug, Serialize)]
pub(crate) struct BrowserStart {
    url: String,
    expires_at: i64,
}

/// `POST /v1/sources/qobuz/unofficial/browser`: starts this person's Qobuz browser sign-in (one
/// waiting sign-in per person; a new start replaces any older one) and returns Qobuz's address.
pub(crate) async fn start_browser(
    State(s): State<Arc<NodeState>>,
    axum::Extension(caller): axum::Extension<crate::accounts::Caller>,
    crate::peer::ThroughApp(app_end): crate::peer::ThroughApp,
    headers: HeaderMap,
    body: Option<Json<BrowserStartReq>>,
) -> Result<Response, ApiError> {
    let who = Who::of(&caller);
    if who == Who::Nobody {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "sign in to the node first"));
    }
    let app = tokio::time::timeout(DEADLINE, prepare_browser_app(&NodeApps(&s.library)))
        .await
        .map_err(|_| ApiError::from(pm_sources::SourceError::from(auto::Fail::Unreachable)))??;
    let nonce = crate::tidal::random_urlsafe(24);
    let (in_app, android) = body.map(|b| (b.0.in_app, b.0.android)).unwrap_or((false, false));
    // Away from home the node's own address doesn't answer the browser: back through the app's tunnel
    let app_end = app_end.filter(|_| in_app);
    let base = match &app_end {
        Some(a) => a.base.clone(),
        None => crate::tidal::external_base(&s, &headers),
    };
    let redirect_url = format!("{base}/qobuz/callback/{nonce}");
    let url = authorize_url(&app.id, &redirect_url);
    let expires_at = now() + SIGN_IN_FOR.as_secs() as i64;
    let binding = crate::accounts::login_binding("qobuz", &who);
    insert_pending(
        nonce,
        Pending {
            who,
            binding: binding.as_ref().map(|(v, _)| v.clone()),
            app_end,
            in_app,
            android,
            exchanging: false,
            started: Instant::now(),
            #[cfg(any(test, feature = "test-hooks"))]
            aged: Duration::ZERO,
        },
    );
    let mut resp = Json(BrowserStart { url, expires_at }).into_response();
    if let Some((_, cookie)) = binding {
        if let Ok(v) = HeaderValue::from_str(&cookie) {
            resp.headers_mut().append(header::SET_COOKIE, v);
        }
    }
    Ok(resp)
}

#[derive(Debug, Deserialize)]
pub(crate) struct BrowserFinish {
    #[serde(alias = "url")]
    text: String,
}

#[derive(Debug, Deserialize, Default)]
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

async fn finish_browser_login(s: &NodeState, who: &Who, code: &str, ex: Exchange) -> Result<(), ApiError> {
    let sess = tokio::time::timeout(DEADLINE, sign_in_with_code(&NodeApps(&s.library), code))
        .await
        .map_err(|_| ApiError::from(pm_sources::SourceError::from(auto::Fail::Unreachable)))??;
    try_update_signed_in(s, who, "qobuz", &ex, |st| {
        st.session = Some(sess);
        st.enabled = true;
        st.health = None;
    })?;
    crate::search::forget_answers(s);
    tracing::info!("Qobuz sign-in stored");
    Ok(())
}

/// `POST /v1/sources/qobuz/unofficial/browser/finish {text}`: fallback when Qobuz's redirect
/// could not reach the node. Checks the caller's waiting one-time value and exchanges the code.
pub(crate) async fn finish_browser(
    State(s): State<Arc<NodeState>>,
    axum::Extension(caller): axum::Extension<crate::accounts::Caller>,
    Json(b): Json<BrowserFinish>,
) -> ApiResult<QobuzStatus> {
    let who = Who::of(&caller);
    if who == Who::Nobody {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "sign in to the node first"));
    }
    let (nonce, code) = parse_pasted_callback(&b.text)?;
    let (p, ex) = take_pending_for(&who, &nonce)?;
    crate::accounts::check_login(
        "qobuz",
        &p.who,
        p.binding.as_deref(),
        &crate::accounts::LoginFinish::Pasted(who.clone()),
    )?;
    finish_browser_login(&s, &p.who, &code, ex).await?;
    Ok(Json(view(&s, &who)))
}

fn html_page(status: StatusCode, ok: bool, return_link: bool, msg: &str) -> Response {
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
        callback_html(ok, return_link, msg),
    )
        .into_response()
}

/// `GET /qobuz/callback/{nonce}?code_autorisation=…`: Qobuz's OAuth return target.
pub(crate) async fn callback(
    State(s): State<Arc<NodeState>>,
    Path(nonce): Path<String>,
    Query(q): Query<CallbackQuery>,
    crate::peer::ThroughApp(from): crate::peer::ThroughApp,
    headers: HeaderMap,
) -> Response {
    let (p, ex) = match take_pending_for_callback(&nonce, &headers, from.as_ref()) {
        TakeCallback::Ready(p, ex) => (p, ex),
        TakeCallback::Paste { in_app, android } => {
            let began = if in_app {
                "Sign-in was started inside Odeion."
            } else {
                "Sign-in was started in another browser, or at another address of your node."
            };
            return html_page(
                StatusCode::FORBIDDEN,
                false,
                android,
                &format!("{began} Copy this page’s address from your browser, go back to Odeion, and paste it under “Landed on a page that didn’t load?”."),
            );
        }
        TakeCallback::Missing => {
            return Redirect::to(
                "/?qobuz=error&detail=That%20sign-in%20expired%20or%20was%20already%20used.%20Try%20again.",
            )
            .into_response();
        }
    };
    let finish = async {
        if !p.who.is_owner()
            && crate::accounts::source_policy(&s.library.lock().expect("library poisoned"))
                == crate::accounts::SourcePolicy::Node
        {
            return Err(ApiError::new(
                StatusCode::FORBIDDEN,
                crate::accounts::NODE_SOURCES_ONLY,
            ));
        }
        if let Some(err) = q.error.filter(|s| !s.trim().is_empty()) {
            let why = q
                .error_description
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(err);
            let safe: String = why.chars().filter(|c| !c.is_control()).take(120).collect();
            return Err(ApiError::bad_request(format!(
                "Qobuz refused the sign-in: {safe}"
            )));
        }
        let code = q
            .code_autorisation
            .map(|c| c.trim().to_string())
            .filter(|c| !c.is_empty())
            .or_else(|| q.code.map(|c| c.trim().to_string()).filter(|c| !c.is_empty()))
            .ok_or_else(|| ApiError::bad_request("Qobuz sent no sign-in code"))?;
        finish_browser_login(&s, &p.who, &code, ex).await
    };
    match finish.await {
        Ok(()) if p.in_app => html_page(StatusCode::OK, true, p.android, ""),
        Ok(()) => Redirect::to("/?qobuz=signed_in").into_response(),
        Err(e) if p.in_app => html_page(e.status, false, p.android, &e.message),
        Err(e) => {
            tracing::warn!("Qobuz sign-in failed: {}", e.message);
            let msg: String = url::form_urlencoded::byte_serialize(e.message.as_bytes()).collect();
            Redirect::to(&format!("/?qobuz=error&detail={msg}")).into_response()
        }
    }
}

// ---- one Sign in, the ways side by side (STEWARD-CREDENTIALS-REUSE.md step 3) ----

pub(crate) const WAY_OWN: &str = "own";

/// Qobuz's ways, for `crate::signin`.
pub(crate) struct QobuzSignIn;

impl QobuzSignIn {
    fn in_use(st: &ModeState) -> Option<crate::signin::InUse> {
        let sess = st.session.as_ref()?;
        Some(crate::signin::InUse {
            way: WAY_OWN.into(),
            label: "Your Qobuz account".into(),
            user: sess.name.clone().or_else(|| sess.user_id.clone()),
            expires_at: None,
            gives: Some(if sess.hires { "hi-res" } else { "CD quality" }.into()),
        })
    }
}

#[async_trait::async_trait]
impl crate::signin::SignInSource for QobuzSignIn {
    fn describe(
        &self,
        s: &NodeState,
        who: &Who,
        headers: Option<&axum::http::HeaderMap>,
    ) -> crate::signin::SignIn {
        use crate::signin::{SignIn, Way, NOT_SIGNED_IN};
        let (st, chosen) = {
            let lib = s.library.lock().expect("library poisoned");
            (load(&lib, who), crate::signin::chosen(&lib, who, SOURCE_ID))
        };
        let ways = vec![Way {
            id: WAY_OWN.into(),
            label: "Sign in at Qobuz".into(),
            note: "Opens Qobuz’s sign-in in your browser; only the session is kept.".into(),
            action: "browser".into(),
            recommended: true,
            advanced: false,
            available: true,
            reason: None,
        }];
        let in_use = Self::in_use(&st);
        let line = match &in_use {
            None => NOT_SIGNED_IN.to_string(),
            Some(u) => format!("{} · {}", u.label, u.gives.clone().unwrap_or_default()),
        };
        SignIn {
            source: SOURCE_ID.into(),
            ways,
            chosen,
            in_use,
            line,
            imports: Vec::new(),
            places: Vec::new(),
            details: if headers.is_some() {
                serde_json::json!({ "unofficial": view(s, who) })
            } else {
                serde_json::Value::Null
            },
        }
    }

    fn sign_out_of(&self, s: &NodeState, who: &Who, _way: &str) -> Result<(), ApiError> {
        clear_pending_for(who);
        update(s, who, |st| {
            st.session = None;
            st.health = None;
        });
        crate::service_library::clear_saved_tracks_for(s, who, "qobuz");
        crate::search::forget_answers(s);
        Ok(())
    }

    async fn import(
        &self,
        _s: &Arc<NodeState>,
        _who: &Who,
        _body: crate::signin::ImportBody,
    ) -> Result<&'static str, ApiError> {
        Err(ApiError::not_found(
            "Qobuz signs in at Qobuz in your browser only",
        ))
    }
}

/// `DELETE /v1/sources/qobuz/unofficial/login`: forget the session (the mode stays as set).
pub(crate) async fn logout(
    State(s): State<Arc<NodeState>>,
    axum::Extension(caller): axum::Extension<crate::accounts::Caller>,
) -> ApiResult<QobuzStatus> {
    let who = Who::of(&caller);
    clear_pending_for(&who);
    update(&s, &who, |st| {
        st.session = None;
        st.health = None;
    });
    crate::service_library::clear_saved_tracks_for(&s, &who, "qobuz");
    crate::search::forget_answers(&s);
    Ok(Json(view(&s, &who)))
}

// ---- playback -------------------------------------------------------------------------------------

/// The stream URL of a track (the audio thread).
pub fn file_url_blocking(
    library: &pm_library::LibraryLock,
    id: &str,
    who: &Who,
) -> Result<String, StreamError> {
    file_url_in_blocking(library, id, who, None)
}

/// [`file_url_blocking`] in the quality `format` when given (the one read when the play was
/// asked for), else the one set now.
fn file_url_in_blocking(
    library: &pm_library::LibraryLock,
    id: &str,
    who: &Who,
    format: Option<u32>,
) -> Result<String, StreamError> {
    let (app, st) = {
        let lib = library.lock().map_err(|_| StreamError::Track("library".into()))?;
        (app_of(&lib), load(&lib, who))
    };
    let app = app.ok_or_else(|| StreamError::Track("no Qobuz app on this node".into()))?;
    let sess = st
        .session
        .clone()
        .filter(|_| st.enabled)
        .ok_or_else(|| StreamError::Track(not_connected(who)))?;
    pm_sources::qobuz::file_url_blocking(
        &NodeApps(library),
        crate::sources::http_client(),
        app,
        &sess.token,
        id,
        format.unwrap_or_else(|| format_id(&st)),
    )
}

/// Record how the source did: a failure of the mode itself switches it off.
pub fn record(library: &pm_library::LibraryLock, who: &Who, r: &Result<String, StreamError>) {
    let Ok(lib) = library.lock() else { return };
    let mut st = load(&lib, who);
    match r {
        Ok(_) => {
            st.health = Some(Health {
                ok: true,
                detail: "full tracks are playing".into(),
                at: now(),
            });
        }
        Err(StreamError::Mode(e)) => {
            tracing::warn!("Qobuz (unofficial) switched off: {e}");
            st.enabled = false;
            st.health = Some(Health {
                ok: false,
                detail: e.clone(),
                at: now(),
            });
        }
        Err(StreamError::Ended(e)) => end(&mut st, e),
        Err(StreamError::Track(_) | StreamError::Unavailable(_) | StreamError::PlayingElsewhere(_)) => return,
    }
    save(&lib, who, &st);
}

/// A `qobuz:track:<id>` for a zone.
pub(crate) fn open_track_blocking(
    library: &pm_library::LibraryLock,
    id: &str,
    who: &Who,
) -> Result<Box<dyn pm_zones::FrameSource>, pm_zones::SourceError> {
    let fail = |reason: String| pm_zones::SourceError::Open {
        uri: track_uri(id),
        reason,
    };
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Err(fail("bad Qobuz track id".into()));
    }
    // This account's turn first: the next song asks Qobuz for its file only once the one before
    // it is wholly downloaded (pm_sources::readahead), so Qobuz never sees two plays at once
    let (format, hold) = {
        let lib = library.lock().map_err(|_| fail("library".into()))?;
        let st = load(&lib, who);
        let sess = st.session.clone().filter(|_| st.enabled);
        (format_id(&st), sess.map(|s| pm_sources::qobuz::gate_account(&s)))
    };
    let hold = match hold {
        Some(account) => pm_sources::readahead::acquire(&account).map_err(|e| fail(e.to_string()))?,
        None => return Err(fail(not_connected(who))),
    };
    let r = file_url_blocking(library, id, who);
    record(library, who, &r);
    let url = r.map_err(|e| match e {
        StreamError::PlayingElsewhere(reason) => pm_zones::SourceError::Stopped {
            uri: track_uri(id),
            reason,
        },
        StreamError::Ended(e) => fail(e.to_string()),
        StreamError::Mode(m) | StreamError::Track(m) | StreamError::Unavailable(m) => fail(m),
    })?;
    let reader =
        pm_sources::qobuz::open_file_blocking(crate::sources::http_client(), &url, hold).map_err(|m| {
            if pm_sources::readahead::is_elsewhere_text(&m) {
                pm_zones::SourceError::Stopped {
                    uri: track_uri(id),
                    reason: "Qobuz is playing on another device with this account".into(),
                }
            } else {
                fail(m)
            }
        })?;
    let ext = if content_type_for(format) == "audio/mpeg" {
        "mp3"
    } else {
        "flac"
    };
    crate::sources::frame_source_from_read_ahead(Box::new(reader), Some(ext), &track_uri(id))
}

/// The biggest track the node's Qobuz route fetches for a browser or the app (it is held in memory
/// while it is sent: about 25 minutes of 24-bit/192 kHz, 45 of 24/96).
const STREAM_MAX_BYTES: usize = 1 << 30;

/// `GET /v1/sources/qobuz/stream/{id}`: the track for browsers and the app's player, fetched by the
/// node so the session and the app never reach the page.
///
/// The fetch runs on its own at full speed, one per track, person and quality however many asks
/// join it (`crate::growing`): it takes the account's turn to download, and lets it go as soon as
/// the file is in, so the next song's early ask (`x-pm-ahead`, the app's gapless next song) gets
/// its turn long before the current song ends. An ask is answered as the track comes (after a
/// moment), or whole with byte ranges when it is in by then.
pub(crate) async fn stream_route(
    State(s): State<Arc<NodeState>>,
    axum::Extension(caller): axum::Extension<crate::accounts::Caller>,
    Path(id): Path<String>,
    axum::extract::RawQuery(raw_query): axum::extract::RawQuery,
    headers: axum::http::HeaderMap,
) -> Result<axum::response::Response, ApiError> {
    stream_with_query(s, caller, id, raw_query.as_deref(), headers).await
}

async fn stream_with_query(
    s: Arc<NodeState>,
    caller: crate::accounts::Caller,
    id: String,
    raw_query: Option<&str>,
    headers: axum::http::HeaderMap,
) -> Result<axum::response::Response, ApiError> {
    // The app's player asking for the next song while one plays: an early open (it waits for the
    // account's download under way, however long, never going on beside it; it ends once nobody
    // waits for it)
    let ahead = headers.get("x-pm-ahead").is_some_and(|v| v.as_bytes() == b"1");
    let id = numeric(&id)?.to_string();
    // With the account the caller plays with (their own, or the node's under its source policy)
    let who = Who::of(&caller).resolved(&s.library.lock().expect("library poisoned"));
    // Use one snapshot for the request and its response type, even if quality changes in flight.
    let format = format_id(&load(&s.library.lock().expect("library poisoned"), &who));
    let mime = content_type_for(format);
    let (person, tag) = (who.own().tag(), who.tag());
    let key = format!("qobuz/{tag}/{id}/{format}");
    let (s2, id2, who2, key2) = (s.clone(), id.clone(), who.clone(), key.clone());
    let (player, seq) = crate::tidal::stream_player(&headers, raw_query);
    if !ahead {
        if let Some(msg) = crate::tidal::check_stream_refusal(&key, player.as_deref(), seq) {
            return Err(ApiError::new(StatusCode::CONFLICT, msg));
        }
    }
    let player2 = player.clone();
    let ask = crate::growing::Ask {
        key: &key,
        who: &person,
        owner: who == Who::Owner,
        track: &key,
        mime,
        ahead,
        player: player.as_deref(),
        seq,
    };
    let started = s.streams.join_or_start(
        ask,
        move |f| {
            use std::io::Read;
            // (the status to answer, then the words)
            let fail = |code: u16, m: String| format!("{code} {m}");
            let (account, on) = {
                let lib = s2.library.lock().map_err(|_| fail(502, "library".into()))?;
                let st = load(&lib, &who2);
                (
                    st.session.as_ref().map(pm_sources::qobuz::gate_account),
                    st.enabled,
                )
            };
            if !on {
                return Err(fail(
                    404,
                    "Qobuz is off: switch it on under Settings › Music services".into(),
                ));
            }
            let Some(account) = account else {
                return Err(fail(404, not_connected(&who2)));
            };
            // The account's turn first (another download of it goes first)
            let hold = pm_sources::readahead::acquire(&account).map_err(|e| fail(502, e.to_string()))?;
            // (in the quality the answer names, however long the turn took)
            let r = file_url_in_blocking(&s2.library, &id2, &who2, Some(format));
            record(&s2.library, &who2, &r);
            let url = r.map_err(|e| match e {
                StreamError::Mode(m) => fail(502, m),
                StreamError::Ended(e) => fail(502, e.to_string()),
                StreamError::PlayingElsewhere(m) => {
                    if !ahead {
                        crate::tidal::record_stream_refusal(&key2, player2.as_deref(), seq, &m);
                    }
                    fail(409, m)
                }
                StreamError::Track(m) => fail(404, m),
                StreamError::Unavailable(m) => fail(503, m),
            })?;
            let (mut reader, len) =
                pm_sources::qobuz::open_file_sized_blocking(crate::sources::http_client(), &url, hold)
                    .map_err(|e| {
                        if pm_sources::readahead::is_elsewhere_text(&e) {
                            let msg = "Qobuz is playing on another device with this account";
                            if !ahead {
                                crate::tidal::record_stream_refusal(&key2, player2.as_deref(), seq, msg);
                            }
                            fail(409, msg.into())
                        } else {
                            fail(502, e)
                        }
                    })?;
            // (one too big to hold is refused before it is downloaded)
            if len.is_some_and(|n| n > STREAM_MAX_BYTES as u64) {
                return Err(fail(502, "track larger than the node relays".into()));
            }
            f.set_total(len);
            let mut buf = vec![0u8; 256 << 10];
            let mut n = 0usize;
            loop {
                let k = match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(k) => k,
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(e) => {
                        let s = e.to_string();
                        if pm_sources::readahead::is_elsewhere_text(&s) {
                            let msg = "Qobuz is playing on another device with this account";
                            if !ahead {
                                crate::tidal::record_stream_refusal(&key2, player2.as_deref(), seq, msg);
                            }
                            return Err(fail(409, msg.into()));
                        }
                        return Err(fail(502, s));
                    }
                };
                n += k;
                if n > STREAM_MAX_BYTES {
                    return Err(fail(502, "track larger than the node relays".into()));
                }
                // Nobody has waited for it for a few seconds (the player went away): stop
                if !f.push(&buf[..k]) {
                    return Err(fail(502, "nobody plays it any more".into()));
                }
            }
            tracing::info!(track = %id2, bytes = n, "Qobuz track fetched for a browser or the app");
            Ok(())
        },
        // (not kept after it is sent: each play asks Qobuz for its file again, as before)
        |_, _| {},
    );
    let (fetch, rx) = match started.await {
        Ok(v) => v,
        Err(crate::growing::StartErr::Overtaken) => return Ok(crate::growing::overtaken()),
        Err(crate::growing::StartErr::Full) => return Ok(crate::growing::come_back_later()),
    };
    match crate::growing::answer(fetch, rx, &headers).await {
        crate::growing::Answer::Whole(b, mime) => {
            let mut resp = crate::ranged_response(&headers, b, &mime);
            resp.headers_mut().insert(
                axum::http::header::CACHE_CONTROL,
                axum::http::HeaderValue::from_static("private, max-age=600"),
            );
            Ok(resp)
        }
        crate::growing::Answer::Now(resp) => Ok(resp),
        crate::growing::Answer::Failed(e) => {
            // (the fetch's own failures carry no status: 502)
            let (code, words) = match e.split_once(' ') {
                Some((c, w)) if c.len() == 3 && c.bytes().all(|b| b.is_ascii_digit()) => (c, w),
                _ => ("502", e.as_str()),
            };
            Err(match code {
                "404" => ApiError::not_found(words),
                "409" => ApiError::new(StatusCode::CONFLICT, words),
                "503" => ApiError::new(StatusCode::SERVICE_UNAVAILABLE, words),
                _ => ApiError::new(StatusCode::BAD_GATEWAY, words),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn item_quietly_playlist_never_uses_owner_token_for_listener_on_node() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        {
            let lib = s.library.lock().unwrap();
            lib.set_setting(
                APP_KEY,
                &serde_json::json!({"id": "100000000", "secret": "s3cret"}).to_string(),
            )
            .unwrap();
            Who::Owner
                .put(
                    &lib,
                    STATE_KEY,
                    Some(
                        &serde_json::json!({
                            "enabled": true,
                            "session": {"token": "owner-qobuz-tok", "user_id": "1", "hires": true}
                        })
                        .to_string(),
                    ),
                )
                .unwrap();
        }
        let err = crate::accounts::ASKING
            .scope(
                Who::ListenerOnNode("bo-key".into()),
                item_quietly(&s, "playlist:123"),
            )
            .await
            .unwrap_err();
        assert_eq!(err.status, StatusCode::PRECONDITION_FAILED);
    }
}
