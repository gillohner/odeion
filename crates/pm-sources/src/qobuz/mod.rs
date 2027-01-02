//! Qobuz (owner, 2026-10-22: "add qobuz same way as tidal"; STEWARD-DUAL-MODE.md). Qobuz has no
//! open API, so the source is unofficial-only: it uses the private API Qobuz's own players use,
//! opt-in behind a warning, and can stop working at any time.
//!
//! - **App:** the current web player's app ID, signing secret and OAuth `privateKey`, discovered
//!   automatically and cached for the whole node. `[qobuz] app_id` / `app_secret` and
//!   `PM_QOBUZ_APP_ID` / `_SECRET` (with optional `private_key`) are silent admin overrides and
//!   suppress discovery.
//! - **Sign-in:** Qobuz's own browser sign-in (`/signin/oauth`) returning to the node or phone
//!   with `?code_autorisation=<code>`, exchanged once via `oauth/callback` + `private_key`, then
//!   `POST user/login` (`extra=partner`) for profile and plan; only the session token is kept.
//!   Accounts without a streaming plan are refused there.
//! - **Streams:** `track/getFileUrl` (signed with the app secret) answers a plain FLAC URL, up to
//!   24-bit/192 kHz, read straight into the decoder. A sample (30 s) answer is refused, not played.
//! - **Health:** a failure of the mode itself (refused app) switches it off and the page says why,
//!   with Retry; an ended session (401) clears the session while keeping quality and asks the
//!   person to sign in again. Qobuz links still open on qobuz.com and match through Pinakes.
//!
//! This module is the part the node and the phone share: the app values, sign-in, catalogue calls
//! and stream URLs. Where the app values are kept ([`AppCache`]) and a person's state is the
//! caller's.

use crate::types::*;
use crate::{now_unix as now, SourceError, StatusCode};
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::{Duration, Instant};

pub mod auto;
pub mod library;

#[cfg(any(test, feature = "test-hooks"))]
pub use auto::set_signin_origin;

/// Points discovery at a mock web player and forgets what the last discovery found.
#[cfg(any(test, feature = "test-hooks"))]
pub fn set_player(url: &str) {
    auto::set_player(url);
    forget_discovery();
}

#[cfg(any(test, feature = "test-hooks"))]
pub fn forget_discovery() {
    *DISCOVERY.lock().expect("Qobuz discovery") = Discovery::NONE;
}

/// Moves the discovery clock on by `by`, so the last discovery looks that much older.
#[cfg(any(test, feature = "test-hooks"))]
pub fn age_discovery(by: Duration) {
    *CLOCK_SKEW.lock().expect("Qobuz clock") += by;
}

#[cfg(any(test, feature = "test-hooks"))]
static CLOCK_SKEW: std::sync::Mutex<Duration> = std::sync::Mutex::new(Duration::ZERO);

pub const SOURCE_ID: &str = "qobuz";

pub const TRACK_URI_PREFIX: &str = "qobuz:track:";

pub const STATE_KEY: &str = "qobuz.unofficial";

pub const APP_KEY: &str = "qobuz.app";

const API_BASE: &str = "https://www.qobuz.com/api.json/0.2";

/// What the page says before the mode is switched on.
pub const WARNING: &str = "This uses Qobuz's private API, which Qobuz has not approved for other apps. It can stop working at any time, and Qobuz could act on the account. It needs a paid Qobuz plan.";

pub fn track_uri(id: &str) -> String {
    format!("{TRACK_URI_PREFIX}{id}")
}

/// `https://open.qobuz.com/{kind}/{id}`: the service's own page.
pub fn page_url(kind: &str, id: &str) -> String {
    format!("https://open.qobuz.com/{kind}/{id}")
}

#[cfg(any(test, feature = "test-hooks"))]
fn base_override() -> &'static std::sync::RwLock<Option<String>> {
    static B: std::sync::OnceLock<std::sync::RwLock<Option<String>>> = std::sync::OnceLock::new();
    B.get_or_init(|| std::sync::RwLock::new(None))
}

#[cfg(any(test, feature = "test-hooks"))]
pub fn set_api_base(url: &str) {
    *base_override().write().expect("qobuz base") = Some(url.trim_end_matches('/').to_string());
}

#[cfg(any(test, feature = "test-hooks"))]
pub static API_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub fn api_base() -> String {
    #[cfg(any(test, feature = "test-hooks"))]
    if let Some(b) = base_override().read().expect("qobuz base").clone() {
        return b;
    }
    API_BASE.into()
}

pub fn numeric(id: &str) -> Result<&str, SourceError> {
    if id.is_empty() || id.len() > 20 || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Err(SourceError::bad_request("bad Qobuz id"));
    }
    Ok(id)
}

/// Album ids are letters and digits (`0060253780968`, `xu5ypgnw3ugzb`).
pub fn album_id(id: &str) -> Result<&str, SourceError> {
    if id.is_empty() || id.len() > 40 || !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(SourceError::bad_request("bad Qobuz album id"));
    }
    Ok(id)
}

#[derive(Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Session {
    pub token: String,
    #[serde(default)]
    pub user_id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    /// The plan's name as Qobuz labels it (`Studio`, `Sublime`, …).
    #[serde(default)]
    pub plan: Option<String>,
    #[serde(default)]
    pub country: Option<String>,
    /// The plan streams hi-res (else 16-bit/44.1 kHz at most).
    #[serde(default)]
    pub hires: bool,
    /// Kept only so sessions stored by older versions still load; sign-ins made now leave it empty.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
}

/// The session Qobuz ended (a 401), known by the token that was sent: only that one is forgotten. An
/// answer can come after the person has signed in again.
#[derive(Clone, PartialEq)]
pub struct EndedSession(String);

impl EndedSession {
    pub fn of(token: &str) -> Self {
        Self(token.into())
    }
}

impl std::fmt::Debug for EndedSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("EndedSession")
    }
}

/// What the person reads ([`SESSION_ENDED`]).
impl std::fmt::Display for EndedSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(SESSION_ENDED)
    }
}

impl std::fmt::Debug for Session {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Session")
            .field("token", &if self.token.is_empty() { "" } else { "<set>" })
            .field("user_id", &self.user_id)
            .field("name", &self.name)
            .field("plan", &self.plan)
            .field("country", &self.country)
            .field("hires", &self.hires)
            .field("from", &self.from)
            .finish()
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Health {
    pub ok: bool,
    pub detail: String,
    pub at: i64,
}

/// What the node keeps for this source.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct ModeState {
    #[serde(default)]
    pub enabled: bool,
    /// `max` (up to 24-bit/192 kHz) or `cd` (16-bit/44.1 kHz).
    #[serde(default)]
    pub quality: String,
    #[serde(default)]
    pub session: Option<Session>,
    #[serde(default)]
    pub health: Option<Health>,
}

impl ModeState {
    /// Forgets the session Qobuz ended and switches the mode off; quality stays. `false`, and
    /// nothing changed, when it isn't the one kept now (signed out or in again meanwhile).
    pub fn end(&mut self, ended: &EndedSession) -> bool {
        if self.session.as_ref().is_none_or(|s| s.token != ended.0) {
            return false;
        }
        self.session = None;
        self.enabled = false;
        self.health = Some(Health {
            ok: false,
            detail: ended.to_string(),
            at: now(),
        });
        true
    }
}

#[derive(Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct App {
    pub id: String,
    pub secret: String,
    #[serde(default)]
    pub from: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundle_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub private_key: Option<String>,
}

impl std::fmt::Debug for App {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("App")
            .field("id", &self.id)
            .field("secret", &if self.secret.is_empty() { "" } else { "<set>" })
            .field("from", &self.from)
            .field("bundle_url", &self.bundle_url)
            .field(
                "private_key",
                &if self.private_key.as_deref().is_some_and(|k| !k.is_empty()) {
                    "<set>"
                } else {
                    ""
                },
            )
            .finish()
    }
}

fn config_app() -> &'static std::sync::OnceLock<App> {
    static C: std::sync::OnceLock<App> = std::sync::OnceLock::new();
    &C
}

#[cfg(any(test, feature = "test-hooks"))]
static TEST_CONFIG_APP: std::sync::RwLock<Option<App>> = std::sync::RwLock::new(None);

#[cfg(any(test, feature = "test-hooks"))]
pub fn set_test_config_app(app: Option<App>) {
    *TEST_CONFIG_APP.write().expect("Qobuz test config") = app;
}

/// An admin override counts only with both values; one alone is ignored with a warning.
pub fn override_app_with_key(id: &str, secret: &str, private_key: Option<&str>) -> Option<App> {
    let (id, secret) = (id.trim(), secret.trim());
    if id.is_empty() || secret.is_empty() {
        if !id.is_empty() || !secret.is_empty() {
            tracing::warn!("Qobuz: the app ID override needs both app_id and app_secret; ignored");
        }
        return None;
    }
    let private_key = private_key
        .map(str::trim)
        .filter(|k| !k.is_empty())
        .map(str::to_string);
    Some(App {
        id: id.into(),
        secret: secret.into(),
        from: "config".into(),
        bundle_url: None,
        private_key,
    })
}

pub fn override_app(id: &str, secret: &str) -> Option<App> {
    override_app_with_key(id, secret, None)
}

/// The silent admin override from node.toml (`[qobuz] app_id` / `app_secret` / `private_key`).
pub fn set_config_app_with_key(id: &str, secret: &str, private_key: &str) {
    if let Some(app) = override_app_with_key(id, secret, Some(private_key)) {
        let _ = config_app().set(app);
    }
}

pub fn set_config_app(id: &str, secret: &str) {
    set_config_app_with_key(id, secret, "");
}

/// `PM_QOBUZ_APP_ID` / `PM_QOBUZ_APP_SECRET` (+ optional `PM_QOBUZ_PRIVATE_KEY`), read once.
fn env_app() -> Option<App> {
    static E: std::sync::OnceLock<Option<App>> = std::sync::OnceLock::new();
    E.get_or_init(|| {
        let pk = std::env::var("PM_QOBUZ_PRIVATE_KEY").unwrap_or_default();
        override_app_with_key(
            &std::env::var("PM_QOBUZ_APP_ID").unwrap_or_default(),
            &std::env::var("PM_QOBUZ_APP_SECRET").unwrap_or_default(),
            Some(&pk),
        )
    })
    .clone()
}

pub fn configured_app() -> Option<App> {
    #[cfg(any(test, feature = "test-hooks"))]
    if let Some(a) = TEST_CONFIG_APP.read().expect("Qobuz test config").clone() {
        return Some(a);
    }
    config_app().get().cloned().or_else(env_app)
}

fn message(v: &Value) -> String {
    v["message"]
        .as_str()
        .or(v["error"].as_str())
        .unwrap_or("")
        .to_string()
}

fn image_of(v: &Value) -> Option<String> {
    v["image"]["large"]
        .as_str()
        .or(v["image"]["small"].as_str())
        .or(v["image"]["thumbnail"].as_str())
        .map(str::to_string)
}

fn year_of(v: &Value) -> Option<i32> {
    v["release_date_original"]
        .as_str()
        .and_then(|d| d.get(..4))
        .and_then(|y| y.parse().ok())
        .or_else(|| {
            v["released_at"].as_i64().map(|t| {
                // Unix seconds to a year, near enough for a label
                (1970 + t / 31_556_952) as i32
            })
        })
}

fn artist_of(v: &Value) -> Option<String> {
    v["performer"]["name"]
        .as_str()
        .or(v["artist"]["name"].as_str())
        .or(v["album"]["artist"]["name"].as_str())
        .map(str::to_string)
}

fn format_of(v: &Value) -> String {
    let bits = v["maximum_bit_depth"].as_u64().unwrap_or(16);
    let rate = v["maximum_sampling_rate"].as_f64().unwrap_or(44.1);
    if bits > 16 {
        format!("FLAC {bits}-bit/{rate} kHz (Qobuz)")
    } else {
        "FLAC (Qobuz)".into()
    }
}

/// A song's or album's title with its version, which Qobuz keeps apart ("Prayer in C" and "Robin
/// Schulz Remix"): without it a remix looks like the song.
pub(crate) fn title_of(v: &Value) -> Option<String> {
    let title = v["title"].as_str()?.trim();
    let version = v["version"].as_str().map(str::trim).unwrap_or_default();
    if version.is_empty() || title.to_lowercase().contains(&version.to_lowercase()) {
        return Some(title.to_string());
    }
    Some(format!("{title} ({version})"))
}

pub(crate) fn track_hit(t: &Value) -> Option<SourceHit> {
    let id = t["id"].as_u64()?.to_string();
    let aid = t["album"]["id"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| t["album"]["id"].as_u64().map(|n| n.to_string()));
    Some(SourceHit {
        id: format!("track:{id}"),
        title: title_of(t)?,
        creator: artist_of(t),
        year: year_of(&t["album"]),
        downloads: None,
        image: image_of(&t["album"]),
        kind: "track".into(),
        duration_ms: t["duration"].as_u64().map(|d| d * 1000),
        library_artist_id: None,
        isrc: t["isrc"].as_str().map(str::to_string),
        upc: None,
        library_track_id: None,
        library_album_id: None,
        uri: Some(track_uri(&id)),
        album: t["album"]["title"].as_str().map(str::to_string),
        album_url: aid.map(|a| page_url("album", &a)),
        url: page_url("track", &id),
    })
}

pub(crate) fn album_hit(a: &Value) -> Option<SourceHit> {
    let id = a["id"]
        .as_str()
        .map(str::to_string)
        .or_else(|| a["id"].as_u64().map(|n| n.to_string()))?;
    Some(SourceHit {
        id: format!("album:{id}"),
        title: title_of(a)?,
        creator: artist_of(a),
        year: year_of(a),
        downloads: None,
        image: image_of(a),
        kind: "item".into(),
        duration_ms: None,
        library_artist_id: None,
        isrc: None,
        upc: a["upc"].as_str().map(str::to_string),
        library_track_id: None,
        library_album_id: None,
        uri: None,
        album: None,
        album_url: None,
        url: page_url("album", &id),
    })
}

pub(crate) fn artist_hit(a: &Value) -> Option<SourceHit> {
    let id = a["id"].as_u64()?.to_string();
    Some(SourceHit {
        id: format!("artist:{id}"),
        title: a["name"].as_str()?.to_string(),
        creator: None,
        year: None,
        downloads: None,
        image: image_of(a).or_else(|| a["picture"].as_str().map(str::to_string)),
        kind: "artist".into(),
        duration_ms: None,
        library_artist_id: None,
        isrc: None,
        upc: None,
        library_track_id: None,
        library_album_id: None,
        uri: None,
        album: None,
        album_url: None,
        url: page_url("artist", &id),
    })
}

pub(crate) fn source_track(t: &Value, album: &Value) -> Option<SourceTrack> {
    let id = t["id"].as_u64()?.to_string();
    let aid = album["id"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| album["id"].as_u64().map(|n| n.to_string()));
    Some(SourceTrack {
        title: title_of(t)?,
        track_no: t["track_number"].as_u64().map(|n| n as u32),
        disc_no: t["media_number"].as_u64().map(|n| n as u32),
        duration_ms: t["duration"].as_u64().map(|d| d * 1000),
        format: format_of(if t["maximum_bit_depth"].is_null() {
            album
        } else {
            t
        }),
        url: track_uri(&id),
        artist: artist_of(t),
        image: image_of(album),
        album: album["title"].as_str().map(str::to_string),
        album_url: aid.map(|a| page_url("album", &a)),
    })
}

/// How many songs of an artist's own list are looked at (Qobuz decides how many it sends).
const TOP_TRACKS: usize = 100;

/// One of the `top_tracks` of an `artist/page` answer as a song hit, when Qobuz streams it. Its shape
/// is read from the web player's code (8.4.1-b002): the song's artist is `{id, name: {display}}` and
/// what it allows is under `rights`. An entry in the shape of `track/get` (`performer`, `streamable`)
/// is read too.
fn top_track(t: &Value) -> Option<SourceHit> {
    let streams = t["rights"]["streamable"]
        .as_bool()
        .or(t["streamable"].as_bool())
        .unwrap_or(true);
    if !streams {
        return None;
    }
    let mut t = t.clone();
    if let Some(id) = t["id"].as_str().and_then(|i| i.parse::<u64>().ok()) {
        t["id"] = id.into();
    }
    if artist_of(&t).is_none() {
        if let Some(name) = t["artist"]["name"]["display"].as_str().map(str::to_string) {
            t["performer"] = serde_json::json!({ "name": name });
        }
    }
    track_hit(&t)
}

/// The songs in one `artist/page` answer, the most played first, at most `limit`, each once.
pub fn top_tracks(page: &Value, limit: usize) -> Vec<SourceHit> {
    let list = &page["top_tracks"];
    let mut seen = std::collections::HashSet::new();
    list.as_array()
        .or_else(|| list["items"].as_array())
        .into_iter()
        .flatten()
        .take(TOP_TRACKS)
        .filter_map(top_track)
        .filter(|h| seen.insert(h.id.clone()))
        .take(limit)
        .collect()
}

/// An artist's releases from one `artist/get` answer (one page of 50: the unofficial API's paging
/// here is not documented, so no more is asked). Honest about what the page holds against Qobuz's
/// own count: more listed than arrived is `truncated`; no count, or rows the node can't use
/// (no id or title), make the list incomplete with the reason; nothing is counted after filtering.
pub fn artist_releases(a: &Value) -> (Vec<ArtistRelease>, Catalogue) {
    let items = a["albums"]["items"].as_array().cloned().unwrap_or_default();
    let mut albums: Vec<ArtistRelease> = items
        .iter()
        .filter_map(|x| {
            Some(ArtistRelease {
                hit: album_hit(x)?,
                release: crate::releases::qobuz(x),
            })
        })
        .collect();
    let unusable = items.len() - albums.len();
    crate::releases::dedupe(&mut albums);
    crate::releases::sort_releases(&mut albums);
    let total = a["albums"]["total"].as_u64();
    let truncated = total.is_some_and(|t| t > items.len() as u64);
    let error = if unusable > 0 {
        Some(format!(
            "Qobuz sent {} without an id or title",
            crate::plural(unusable as u64, "release")
        ))
    } else if total.is_none() {
        Some("Qobuz didn't say how many releases the artist has".to_string())
    } else {
        None
    };
    let catalogue = Catalogue {
        source: SOURCE_ID.into(),
        complete: error.is_none() && !truncated,
        truncated,
        total,
        error,
    };
    (albums, catalogue)
}

/// A track Qobuz has everywhere, for selecting the web player's signing secret.
pub const CHECK_TRACK: &str = "5966783";

/// Single flight for discovery and for the secret selection with its cache write.
static APP_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// How a look at the web player ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Outcome {
    /// It found candidates.
    Found,
    /// It reached the web player, which is not what discovery expects.
    Changed,
    /// It could not reach the web player.
    Unreachable,
    /// It has not ended: it is running, or it was cut off.
    CutOff,
}

impl Outcome {
    /// How long after its start the next look waits.
    fn wait(self) -> Duration {
        match self {
            Self::Found | Self::Changed => DISCOVERY_EVERY,
            Self::Unreachable | Self::CutOff => RETRY_AFTER,
        }
    }

    /// What a caller is told inside the wait, when no candidates are offered.
    fn fail(self) -> auto::Fail {
        match self {
            Self::Found | Self::Changed => auto::Fail::Changed,
            Self::Unreachable => auto::Fail::Unreachable,
            Self::CutOff => auto::Fail::Interrupted,
        }
    }
}

/// A look at the web player: when it started ([`clock`]) and how it ended.
#[derive(Clone, Copy)]
struct Look {
    at: Duration,
    outcome: Outcome,
}

/// The candidates of the last look that found some.
struct Found {
    /// When that look started ([`clock`]).
    at: Duration,
    apps: Vec<App>,
    /// Qobuz refused them (their app ID, or every secret).
    refused: bool,
}

/// What the web player gave, in memory only; the rules are on [`known_candidates`].
struct Discovery {
    last: Option<Look>,
    found: Option<Found>,
}

impl Discovery {
    const NONE: Self = Self {
        last: None,
        found: None,
    };
}

static DISCOVERY: std::sync::Mutex<Discovery> = std::sync::Mutex::new(Discovery::NONE);

/// After a look that found candidates or saw a changed web player, the next waits this long.
pub const DISCOVERY_EVERY: Duration = Duration::from_secs(5 * 60);

/// After a look that could not reach Qobuz, or was cut off, the next waits only this long.
pub const RETRY_AFTER: Duration = Duration::from_secs(60);

/// Found candidates are offered this long after their look started, never longer.
pub const CANDIDATES_FOR: Duration = Duration::from_secs(10 * 60);

/// A sign-in, and a stream's app refresh, end within this.
pub const DEADLINE: Duration = Duration::from_secs(60);

/// How long a browser sign-in waits before its one-time value expires.
pub const SIGN_IN_FOR: Duration = Duration::from_secs(10 * 60);

/// What Qobuz ended-session health and errors say.
pub const SESSION_ENDED: &str = "Qobuz ended the session. Sign in again.";

/// What a browser sign-in answers whose session is not kept: a sign-out or a newer start came first.
pub const SIGN_IN_TAKEN_BACK: &str =
    "That Qobuz sign-in was cancelled, or a newer one was started. Press Sign in at Qobuz to start again.";

/// What the retired email/password route answers without contacting Qobuz.
pub fn retired_login_error() -> SourceError {
    SourceError::new(
        StatusCode::GONE,
        "Qobuz no longer lets other apps sign in with an email and password. Update Odeion.",
    )
}

fn html_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Self-contained browser callback page for phone mode (and app-launched node sign-ins).
pub fn callback_html(ok: bool, return_link: bool, message: &str) -> String {
    let (title, body, btn) = if ok {
        (
            "Signed in, go back to Odeion",
            if return_link {
                "Your Qobuz account is ready in Odeion."
            } else {
                "Your Qobuz account is ready. You can close this tab and return to Odeion."
            },
            "Open Odeion",
        )
    } else {
        ("Could not sign in to Qobuz", message, "Go back to Odeion")
    };
    let title = html_escape(title);
    let body = html_escape(body);
    let link = if return_link {
        format!("<a class=\"btn\" href=\"odeion://qobuz/done\">{btn}</a>")
    } else {
        String::new()
    };
    format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">\
         <meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\
         <meta name=\"color-scheme\" content=\"dark light\">\
         <title>{title}</title>\
         <style>\
         body{{font-family:system-ui,-apple-system,sans-serif;margin:0;min-height:100vh;\
         display:grid;place-items:center;padding:24px;background:#f5f5f8;color:#14151a}}\
         @media(prefers-color-scheme:dark){{body{{background:#0f1014;color:#eef0f6}}}}\
         main{{max-width:420px;width:100%;padding:24px;border-radius:14px;\
         background:rgba(128,128,140,.12)}}\
         h1{{font-size:20px;margin:0 0 10px}}p{{margin:0 0 20px;line-height:1.45;opacity:.88}}\
         a.btn{{display:inline-flex;align-items:center;justify-content:center;min-height:44px;\
         padding:0 18px;border-radius:10px;background:#3a7afe;color:#fff;text-decoration:none;\
         font-weight:600}}\
         </style></head><body><main><h1>{title}</h1><p>{body}</p>{link}</main></body></html>"
    )
}

/// Time since the first discovery-clock read, for the discovery limits (tests move it on).
fn clock() -> Duration {
    static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    let elapsed = START.get_or_init(Instant::now).elapsed();
    #[cfg(any(test, feature = "test-hooks"))]
    let elapsed = elapsed + *CLOCK_SKEW.lock().expect("Qobuz clock");
    elapsed
}

/// The web player's candidates: remembered ones, or a new look ([`known_candidates`] has the
/// rules). Call with `APP_LOCK` held, which makes a look single-flight.
async fn candidates(client: &reqwest::Client, fresh: bool) -> Result<Vec<App>, auto::Fail> {
    if let Some(known) = known_candidates(fresh) {
        return known;
    }
    let at = clock();
    let look = |outcome| Some(Look { at, outcome });
    // Until the look ends it counts as cut off: a dropped caller leaves exactly that behind
    DISCOVERY.lock().expect("Qobuz discovery").last = look(Outcome::CutOff);
    let found = auto::discover(client).await;
    let mut d = DISCOVERY.lock().expect("Qobuz discovery");
    d.last = look(match &found {
        Ok(_) => Outcome::Found,
        Err(auto::Fail::Changed) => Outcome::Changed,
        Err(_) => Outcome::Unreachable,
    });
    if let Ok(apps) = &found {
        d.found = Some(Found {
            at,
            apps: apps.clone(),
            refused: false,
        });
    }
    found
}

/// What [`candidates`] answers without a look; `None` when a new look is due.
///
/// - State: the last look (its start and how it ended: found, changed, unreachable, or cut off,
///   which is also how a running look counts), and the last candidates found (when, and whether
///   Qobuz refused them). A look stores how it ended only when it ends.
/// - A new look is due when there was none, or [`DISCOVERY_EVERY`] after the start of one that
///   found candidates or saw a changed web player, or [`RETRY_AFTER`] after one that could not
///   reach Qobuz or was cut off.
/// - Candidates are usable when Qobuz did not refuse them and are younger than [`CANDIDATES_FOR`].
///   A caller that is not `fresh` gets usable candidates whenever there are some, a due look or not.
/// - `fresh` means the known values were refused. Such a caller gets a new look when one is due,
///   and inside the wait only the candidates of the last look, and only when it found them and
///   they are usable.
/// - Otherwise, inside the wait, the last look's own error: could not reach Qobuz, interrupted
///   (cut off), or changed (it saw a changed player, or Qobuz refused what it found). Only that
///   last one, from a look that reached the web player, can switch a person's source off.
fn known_candidates(fresh: bool) -> Option<Result<Vec<App>, auto::Fail>> {
    let d = DISCOVERY.lock().expect("Qobuz discovery");
    let now = clock();
    let usable = d
        .found
        .as_ref()
        .filter(|f| !f.refused && now.saturating_sub(f.at) < CANDIDATES_FOR)
        .map(|f| f.apps.clone());
    if !fresh {
        if let Some(apps) = usable {
            return Some(Ok(apps));
        }
    }
    let last = d.last?;
    if now.saturating_sub(last.at) >= last.outcome.wait() {
        return None;
    }
    Some(match (last.outcome, usable) {
        (Outcome::Found, Some(apps)) => Ok(apps),
        (outcome, _) => Err(outcome.fail()),
    })
}

/// Qobuz refused `apps` (their app ID, or every secret): they are not offered again, and until
/// the next look is due [`candidates`] says so at once instead of probing them again.
fn refuse(apps: &[App]) {
    let mut d = DISCOVERY.lock().expect("Qobuz discovery");
    if let Some(found) = d.found.as_mut().filter(|f| f.apps == apps) {
        found.refused = true;
    }
}

/// [`auto::select_secret`]; candidates whose every secret Qobuz refuses with a 400 about the
/// signature or the app ID are [`refuse`]d. Any other 400 fails only this caller.
async fn select(client: &reqwest::Client, found: &[App], token: &str) -> Result<App, auto::Fail> {
    let chosen = auto::select_secret(client, found, token).await;
    if chosen == Err(auto::Fail::Changed) {
        refuse(found);
    }
    chosen
}

/// Qobuz's message is about the `private_key` or `app_id`.
fn about_app_or_key(v: &Value) -> bool {
    let m = message(v).to_lowercase();
    m.contains("app_id") || m.contains("app id") || m.contains("private_key") || m.contains("private key")
}

/// Qobuz's sign-in URL for the person's browser (`ext_app_id` and `redirect_url`).
pub fn authorize_url(app_id: &str, redirect_url: &str) -> String {
    let mut url = url::Url::parse(&format!("{}/signin/oauth", auto::signin_origin()))
        .expect("valid Qobuz signin origin");
    url.query_pairs_mut()
        .append_pair("ext_app_id", app_id)
        .append_pair("redirect_url", redirect_url);
    url.to_string()
}

/// Extract `(nonce, code)` from a pasted Qobuz callback URL (`/qobuz/callback/<nonce>?code_autorisation=…`).
/// Rejects addresses without a valid `/qobuz/callback/<nonce>` path or without a code.
pub fn parse_pasted_callback(text: &str) -> Result<(String, String), SourceError> {
    let t = text.trim();
    if t.is_empty() {
        return Err(SourceError::bad_request(
            "Paste the whole address of the page you ended on after signing in at Qobuz.",
        ));
    }
    let parsed = url::Url::parse(t).map_err(|_| {
        SourceError::bad_request("Paste the whole address, starting with http:// or https://")
    })?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(SourceError::bad_request(
            "Paste the whole address, starting with http:// or https://",
        ));
    }
    let nonce = parsed
        .path()
        .strip_prefix("/qobuz/callback/")
        .filter(|n| {
            !n.is_empty()
                && !n.contains('/')
                && n.len() <= 128
                && n.chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        })
        .map(str::to_string)
        .ok_or_else(|| {
            SourceError::bad_request(
                "That address does not match a Qobuz sign-in here; paste the one Qobuz sent you to",
            )
        })?;
    let q = |k: &str| {
        parsed
            .query_pairs()
            .find(|(n, _)| n == k)
            .map(|(_, v)| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };
    if let Some(err) = q("error") {
        let why = q("error_description").unwrap_or(err);
        let safe: String = why.chars().filter(|c| !c.is_control()).take(120).collect();
        return Err(SourceError::bad_request(format!(
            "Qobuz didn't sign you in: {safe}. Press Sign in at Qobuz to try again."
        )));
    }
    let code = q("code_autorisation")
        .or_else(|| q("code"))
        .filter(|c| c.len() <= 4096)
        .ok_or_else(|| {
            SourceError::bad_request("That address carries no sign-in code; paste the one Qobuz sent you to")
        })?;
    Ok((nonce, code))
}

enum OAuthFailure {
    /// Qobuz refused the callback request (400/401/403/404).
    Refused {
        about_app_or_key: bool,
    },
    Failed(SourceError),
}

async fn oauth_token(client: &reqwest::Client, app: &App, code: &str) -> Result<String, OAuthFailure> {
    let Some(private_key) = app.private_key.as_deref().filter(|k| !k.is_empty()) else {
        return Err(OAuthFailure::Refused {
            about_app_or_key: true,
        });
    };
    let response = client
        .get(format!("{}/oauth/callback", api_base()))
        .header("X-App-Id", &app.id)
        .query(&[("code", code), ("private_key", private_key)])
        .send()
        .await
        .map_err(|_| OAuthFailure::Failed(auto::Fail::Unreachable.into()))?;
    let status = response.status();
    if status.is_server_error()
        || status == StatusCode::TOO_MANY_REQUESTS
        || status == StatusCode::REQUEST_TIMEOUT
    {
        return Err(OAuthFailure::Failed(auto::Fail::Unreachable.into()));
    }
    if matches!(
        status,
        StatusCode::BAD_REQUEST | StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::NOT_FOUND
    ) {
        let v = auto::json_of(response).await;
        return Err(OAuthFailure::Refused {
            about_app_or_key: about_app_or_key(&v),
        });
    }
    if !status.is_success() {
        return Err(OAuthFailure::Failed(upstream(
            "Qobuz could not sign you in right now. Try again later",
        )));
    }
    let bytes = auto::bounded(response, 64 * 1024).await.map_err(|f| {
        OAuthFailure::Failed(match f {
            auto::Fail::Changed => upstream("Qobuz returned an unreadable sign-in response"),
            auto::Fail::Unreachable
            | auto::Fail::Interrupted
            | auto::Fail::Declined
            | auto::Fail::NoStream => f.into(),
        })
    })?;
    let value: Value = serde_json::from_slice(&bytes)
        .map_err(|_| OAuthFailure::Failed(upstream("Qobuz returned an unreadable sign-in response")))?;
    value["token"]
        .as_str()
        .filter(|t| !t.is_empty() && t.len() <= 4096)
        .map(str::to_string)
        .ok_or_else(|| OAuthFailure::Failed(upstream("Qobuz returned no session")))
}

async fn fetch_user(client: &reqwest::Client, app: &App, token: &str) -> Result<Session, SourceError> {
    let response = client
        .post(format!("{}/user/login", api_base()))
        .header("X-App-Id", &app.id)
        .header("X-User-Auth-Token", token)
        .header(reqwest::header::CONTENT_TYPE, "text/plain;charset=UTF-8")
        .body("extra=partner")
        .send()
        .await
        .map_err(|_| SourceError::from(auto::Fail::Unreachable))?;
    let status = response.status();
    if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
        return Err(SourceError::new(
            StatusCode::BAD_GATEWAY,
            "Qobuz refused the new session. Try signing in again.",
        ));
    }
    if status == StatusCode::BAD_REQUEST {
        let v = auto::json_of(response).await;
        return Err(if about_app_id(&v) {
            auto::discovery_failed()
        } else {
            auto::Fail::Declined.into()
        });
    }
    if status.is_server_error()
        || status == StatusCode::TOO_MANY_REQUESTS
        || status == StatusCode::REQUEST_TIMEOUT
    {
        return Err(auto::Fail::Unreachable.into());
    }
    if !status.is_success() {
        return Err(upstream(
            "Qobuz could not finish signing you in right now. Try again later",
        ));
    }
    let bytes = auto::bounded(response, 64 * 1024).await.map_err(|f| match f {
        auto::Fail::Changed => upstream("Qobuz returned an unreadable sign-in response"),
        other => other.into(),
    })?;
    let value: Value = serde_json::from_slice(&bytes)
        .map_err(|_| upstream("Qobuz returned an unreadable sign-in response"))?;
    let user = if value["user"].is_object() {
        &value["user"]
    } else {
        &value
    };
    let final_token = value["user_auth_token"]
        .as_str()
        .filter(|t| !t.is_empty() && t.len() <= 4096)
        .unwrap_or(token);
    session_from_user(final_token, user)
}

pub fn session_from_user(token: &str, user: &Value) -> Result<Session, SourceError> {
    let params = &user["credential"]["parameters"];
    if params.is_null() || params.as_object().is_some_and(|o| o.is_empty()) {
        return Err(SourceError::new(
            StatusCode::FORBIDDEN,
            "This Qobuz account is free; full tracks need a paid Qobuz plan",
        ));
    }
    Ok(Session {
        token: token.to_string(),
        user_id: user["id"].as_u64().map(|n| n.to_string()),
        name: user["display_name"]
            .as_str()
            .or(user["login"].as_str())
            .map(str::to_string),
        plan: user["credential"]["label"]
            .as_str()
            .or(user["credential"]["description"].as_str())
            .map(str::to_string),
        country: user["country_code"].as_str().map(str::to_string),
        hires: params["hires_streaming"].as_bool().unwrap_or(false),
        from: None,
    })
}

/// The account gate's name for `sess`'s Qobuz account (crate::readahead): its user id, or a
/// hash of its sign-in, never the token itself.
pub fn gate_account(sess: &Session) -> String {
    let id = match &sess.user_id {
        Some(u) if !u.is_empty() => u.clone(),
        _ => blake3::hash(sess.token.as_bytes()).to_hex()[..16].to_string(),
    };
    crate::readahead::account(SOURCE_ID, &id)
}

/// The track at a signed file URL, read ahead of playback holding `hold` (the account's turn)
/// until it is all in. The error never carries the URL.
pub fn open_file_blocking(
    client: &reqwest::blocking::Client,
    url: &str,
    hold: crate::readahead::Hold,
) -> Result<crate::readahead::ReadAhead, String> {
    open_file_sized_blocking(client, url, hold).map(|(r, _)| r)
}

/// [`open_file_blocking`], with the file's length when Qobuz says it.
pub fn open_file_sized_blocking(
    client: &reqwest::blocking::Client,
    url: &str,
    hold: crate::readahead::Hold,
) -> Result<(crate::readahead::ReadAhead, Option<u64>), String> {
    let (reader, len) =
        crate::readahead::open_stream_cancellable(client, url, "the Qobuz stream did not open")?;
    Ok((crate::readahead::ReadAhead::new(reader, Some(hold)), len))
}

pub fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Whether a failure is the mode's (switch it off), an ended session (clear session, keep quality),
/// only this track's, a Qobuz that could not be reached or is busy (neither: try again soon), or the
/// account playing on another device.
#[derive(Debug)]
pub enum StreamError {
    Mode(String),
    Ended(EndedSession),
    Track(String),
    Unavailable(String),
    PlayingElsewhere(String),
}

/// The signed `track/getFileUrl` request: Qobuz checks
/// `md5("trackgetFileUrlformat_id{f}intentstreamtrack_id{id}{ts}{secret}")`.
pub fn file_url_query(app: &App, id: &str, format_id: u32, ts: i64) -> Vec<(&'static str, String)> {
    let sig = hex(&Md5::digest(
        format!(
            "trackgetFileUrlformat_id{format_id}intentstreamtrack_id{id}{ts}{}",
            app.secret
        )
        .as_bytes(),
    ));
    vec![
        ("request_ts", ts.to_string()),
        ("request_sig", sig),
        ("track_id", id.to_string()),
        ("format_id", format_id.to_string()),
        ("intent", "stream".into()),
    ]
}

/// FLAC 24-bit up to 192 kHz (27), 16-bit/44.1 kHz (6), or MP3 320 kbps (5).
pub fn format_id(st: &ModeState) -> u32 {
    if st.quality == "mp3" {
        5
    } else if st.quality == "cd" || st.session.as_ref().is_some_and(|x| !x.hires) {
        6
    } else {
        27
    }
}

pub fn content_type_for(format: u32) -> &'static str {
    if format == 5 {
        "audio/mpeg"
    } else {
        "audio/flac"
    }
}

/// Qobuz's message is about the app ID.
fn about_app_id(v: &Value) -> bool {
    let m = message(v).to_lowercase();
    m.contains("app_id") || m.contains("app id")
}

/// A 400 about the signature or the app ID: the app values are refused, not the track or the
/// person.
pub fn app_refused(status: u16, v: &Value) -> bool {
    status == 400 && (about_app_id(v) || message(v).to_lowercase().contains("signature"))
}

/// What `track/getFileUrl` answered to `token`, judged: the stream URL, or why not.
pub fn judge_file_url(status: u16, v: &Value, token: &str) -> Result<String, StreamError> {
    if crate::readahead::is_elsewhere_http_status(status) && crate::readahead::is_elsewhere_text(&message(v))
    {
        return Err(StreamError::PlayingElsewhere(
            "Qobuz is playing on another device with this account".into(),
        ));
    }
    match status {
        200..=299 => {}
        400 if app_refused(status, v) => {
            return Err(StreamError::Mode(format!(
                "Qobuz refused the app secret: {}",
                message(v)
            )))
        }
        401 => {
            return Err(StreamError::Ended(EndedSession::of(token)));
        }
        403 => {
            return Err(StreamError::Track(format!(
                "Qobuz won't stream this track: {}",
                message(v)
            )))
        }
        404 => return Err(StreamError::Track("Qobuz has no stream for this track".into())),
        408 | 429 | 500..=599 => {
            return Err(StreamError::Unavailable(format!(
                "Qobuz answered {status}: {}",
                message(v)
            )))
        }
        _ => {
            return Err(StreamError::Track(format!(
                "Qobuz answered {status}: {}",
                message(v)
            )))
        }
    }
    if v["sample"].as_bool() == Some(true) {
        return Err(StreamError::Track(
            "Qobuz sent a 30-second sample: the plan may not include this track".into(),
        ));
    }
    if v.get("key")
        .is_some_and(|k| !k.is_null() && k.as_str() != Some("") && k.as_bool() != Some(false))
    {
        return Err(StreamError::Track(
            "Qobuz did not give a plain audio file for this track".into(),
        ));
    }
    v["url"]
        .as_str()
        .filter(|u| u.starts_with("https://") || u.starts_with("http://"))
        .map(str::to_string)
        .ok_or_else(|| StreamError::Track("Qobuz did not give a plain audio file for this track".into()))
}

/// A refresh's failure: only a web player that no longer works is the mode's; a network problem,
/// a timeout or a busy Qobuz is only for now, and a probe 400 that is not about the app values
/// fails only this track.
fn refresh_failed(f: auto::Fail) -> StreamError {
    match f {
        auto::Fail::Changed => StreamError::Mode(f.message().into()),
        auto::Fail::Unreachable | auto::Fail::Interrupted => StreamError::Unavailable(f.message().into()),
        auto::Fail::Declined | auto::Fail::NoStream => {
            StreamError::Track("Qobuz refused this request".into())
        }
    }
}

/// `track/getFileUrl` for the audio thread: its status and JSON.
pub fn ask_file_url_blocking(
    client: &reqwest::blocking::Client,
    app: &App,
    token: &str,
    id: &str,
    format: u32,
) -> Result<(u16, Value), StreamError> {
    if crate::readahead::is_cancelled() {
        return Err(StreamError::Unavailable("the play was given up".into()));
    }
    let query = file_url_query(app, id, format, now());
    let (status, bytes) = crate::readahead::get_cancellable(
        client,
        &format!("{}/track/getFileUrl", api_base()),
        &[
            ("user-agent", auto::USER_AGENT),
            ("x-app-id", &app.id),
            ("x-user-auth-token", token),
        ],
        None,
        &query,
    )
    .map_err(|e| StreamError::Unavailable(format!("Qobuz: {e}")))?;
    Ok((status, serde_json::from_slice(&bytes).unwrap_or(Value::Null)))
}

// ---- what the caller keeps -------------------------------------------------------------------

pub fn upstream(e: impl std::fmt::Display) -> SourceError {
    SourceError::new(StatusCode::BAD_GATEWAY, format!("Qobuz: {e}"))
}

/// Where the web player's app values are kept once they worked (the node: its settings, for
/// everyone on it; the phone: its own file).
pub trait AppCache: Send + Sync {
    /// The values kept, if any (with an id and a secret).
    fn cached(&self) -> Option<App>;
    /// Keep these values.
    fn keep(&self, app: &App) -> Result<(), SourceError>;
}

/// The admin override wins; otherwise the last web-player app is reused.
pub fn app_of(cache: &dyn AppCache) -> Option<App> {
    configured_app().or_else(|| cache.cached())
}

// ---- catalogue -------------------------------------------------------------------------------

/// How a catalogue call failed.
#[derive(Debug)]
pub enum CallError {
    /// Qobuz ended the session (401): a failure of the mode itself; the caller switches it off.
    Ended(EndedSession),
    Other(SourceError),
}

impl From<SourceError> for CallError {
    fn from(e: SourceError) -> Self {
        Self::Other(e)
    }
}

/// A catalogue call with one person's session (never someone else's).
pub async fn get_json(
    http: &reqwest::Client,
    app: &App,
    token: &str,
    path: &str,
    query: &[(&str, String)],
) -> Result<Value, CallError> {
    let resp = http
        .get(format!("{}/{path}", api_base()))
        .header(reqwest::header::USER_AGENT, auto::USER_AGENT)
        .header("X-App-Id", &app.id)
        .header("X-User-Auth-Token", token)
        .query(query)
        .send()
        .await
        .map_err(|e| upstream(e.without_url()))?;
    let status = resp.status();
    let v = crate::capped::lossy_json(resp, crate::capped::MAX_JSON_BYTES, status.is_success())
        .await
        .map_err(|e| upstream(format!("{path}: {e}")))?;
    match status.as_u16() {
        200..=299 => Ok(v),
        401 => Err(CallError::Ended(EndedSession::of(token))),
        404 => Err(SourceError::not_found("not on Qobuz").into()),
        429 => Err(SourceError::new(
            StatusCode::TOO_MANY_REQUESTS,
            format!("Qobuz answered 429: {}", message(&v)),
        )
        .into()),
        _ => Err(upstream(format!("{path} answered {status}: {}", message(&v))).into()),
    }
}

/// Lightweight metadata (title, artist, cover/portrait) for one Qobuz track, album, or artist,
/// fetched in a single API call without loading discographies.
pub async fn describe_item(
    http: &reqwest::Client,
    app: &App,
    token: &str,
    kind: &str,
    id: &str,
) -> Result<DescribeMeta, CallError> {
    match kind {
        "track" => {
            let t = get_json(
                http,
                app,
                token,
                "track/get",
                &[("track_id", numeric(id)?.to_string())],
            )
            .await?;
            Ok(DescribeMeta {
                title: title_of(&t).unwrap_or_default(),
                artist: artist_of(&t),
                image: image_of(&t["album"]),
            })
        }
        "album" => {
            let a = get_json(
                http,
                app,
                token,
                "album/get",
                &[("album_id", album_id(id)?.to_string())],
            )
            .await?;
            Ok(DescribeMeta {
                title: title_of(&a).unwrap_or_default(),
                artist: artist_of(&a),
                image: image_of(&a),
            })
        }
        "artist" => {
            let a = get_json(
                http,
                app,
                token,
                "artist/get",
                &[("artist_id", numeric(id)?.to_string())],
            )
            .await?;
            Ok(DescribeMeta {
                title: a["name"].as_str().unwrap_or_default().to_string(),
                artist: None,
                image: image_of(&a),
            })
        }
        _ => Err(SourceError::bad_request("kind is track, album or artist").into()),
    }
}

/// Search: an artist of exactly that name (at most one), then albums, then tracks.
pub async fn search(
    http: &reqwest::Client,
    app: &App,
    token: &str,
    term: &str,
    limit: u32,
) -> Result<Vec<SourceHit>, CallError> {
    let limit = limit.clamp(1, 50);
    let v = get_json(
        http,
        app,
        token,
        "catalog/search",
        &[("query", term.to_string()), ("limit", limit.to_string())],
    )
    .await?;
    let needle = term.trim().to_lowercase();
    let mut out: Vec<SourceHit> = v["artists"]["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(artist_hit)
        .filter(|a| a.title.to_lowercase() == needle)
        .take(1)
        .collect();
    out.extend(
        v["albums"]["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(album_hit),
    );
    out.extend(
        v["tracks"]["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(track_hit),
    );
    out.truncate(limit as usize * 2);
    Ok(out)
}

/// The songs with exactly this ISRC that can be streamed, as Qobuz lists them. Its search takes an
/// ISRC as words, so what it answers is compared.
pub async fn tracks_by_isrc(
    http: &reqwest::Client,
    app: &App,
    token: &str,
    isrc: &str,
) -> Result<Vec<SourceHit>, CallError> {
    let query = [("query", isrc.to_string()), ("limit", "10".to_string())];
    let v = get_json(http, app, token, "track/search", &query).await?;
    Ok(v["tracks"]["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|t| t["streamable"].as_bool() != Some(false))
        .filter_map(track_hit)
        .filter(|h| h.isrc.as_deref().is_some_and(|i| i.eq_ignore_ascii_case(isrc)))
        .collect())
}

/// A song's ISRC, when Qobuz has one.
pub async fn track_isrc(
    http: &reqwest::Client,
    app: &App,
    token: &str,
    id: &str,
) -> Result<Option<String>, CallError> {
    let query = [("track_id", numeric(id)?.to_string())];
    let t = get_json(http, app, token, "track/get", &query).await?;
    Ok(t["isrc"].as_str().map(str::to_string))
}

/// One `track:<id>` read returning its item metadata and optional ISRC in a single Qobuz request.
pub async fn track_detail(
    http: &reqwest::Client,
    app: &App,
    token: &str,
    id: &str,
) -> Result<(SourceItem, Option<String>), CallError> {
    let tid = numeric(id.strip_prefix("track:").unwrap_or(id))?;
    let t = get_json(http, app, token, "track/get", &[("track_id", tid.to_string())]).await?;
    let isrc = t["isrc"].as_str().map(str::to_string);
    let album = t["album"].clone();
    let item = SourceItem {
        source: SOURCE_ID.into(),
        id: format!("track:{tid}"),
        title: title_of(&t).unwrap_or_default(),
        creator: artist_of(&t),
        year: year_of(&album),
        description: album["title"].as_str().map(|a| format!("From {a}")),
        licence: None,
        image: image_of(&album),
        url: page_url("track", tid),
        tracks: source_track(&t, &album).into_iter().collect(),
        library_album_id: None,
        ..Default::default()
    };
    Ok((item, isrc))
}

/// An album (`album:<id>`, its streamable tracks) or a track (`track:<id>`).
pub async fn item(http: &reqwest::Client, app: &App, token: &str, id: &str) -> Result<SourceItem, CallError> {
    if let Some(pid) = id.strip_prefix("playlist:") {
        return library::playlist(http, app, token, pid).await;
    }
    if let Some(aid) = id.strip_prefix("album:") {
        let a = get_json(
            http,
            app,
            token,
            "album/get",
            &[("album_id", album_id(aid)?.to_string())],
        )
        .await?;
        let tracks = a["tracks"]["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|t| t["streamable"].as_bool() != Some(false))
            .filter_map(|t| source_track(t, &a))
            .collect();
        return Ok(SourceItem {
            source: SOURCE_ID.into(),
            id: id.into(),
            title: title_of(&a).unwrap_or_default(),
            creator: artist_of(&a),
            year: year_of(&a),
            description: a["label"]["name"].as_str().map(|l| format!("Label: {l}")),
            licence: None,
            image: image_of(&a),
            url: page_url("album", aid),
            tracks,
            library_album_id: None,
            ..Default::default()
        });
    }
    if let Some(tid) = id.strip_prefix("track:") {
        let t = get_json(
            http,
            app,
            token,
            "track/get",
            &[("track_id", numeric(tid)?.to_string())],
        )
        .await?;
        let album = t["album"].clone();
        return Ok(SourceItem {
            source: SOURCE_ID.into(),
            id: id.into(),
            title: title_of(&t).unwrap_or_default(),
            creator: artist_of(&t),
            year: year_of(&album),
            description: album["title"].as_str().map(|a| format!("From {a}")),
            licence: None,
            image: image_of(&album),
            url: page_url("track", tid),
            tracks: source_track(&t, &album).into_iter().collect(),
            library_album_id: None,
            ..Default::default()
        });
    }
    Err(SourceError::bad_request("a Qobuz item is album:<id>, track:<id> or playlist:<id>").into())
}

/// An artist (`artist:<id>` or the bare id) with their releases.
pub async fn artist(
    http: &reqwest::Client,
    app: &App,
    token: &str,
    id: &str,
) -> Result<SourceArtist, CallError> {
    let aid = numeric(id.strip_prefix("artist:").unwrap_or(id))?.to_string();
    let a = get_json(
        http,
        app,
        token,
        "artist/get",
        &[
            ("artist_id", aid.clone()),
            ("extra", "albums".into()),
            ("limit", "50".into()),
        ],
    )
    .await?;
    let (albums, catalogue) = artist_releases(&a);
    Ok(SourceArtist {
        source: SOURCE_ID.into(),
        id: format!("artist:{aid}"),
        name: a["name"].as_str().unwrap_or_default().to_string(),
        image: image_of(&a),
        url: page_url("artist", &aid),
        albums,
        library_artist_id: None,
        catalogue: Some(catalogue),
    })
}

/// What tells an album apart: its title, barcode, best quality, and its artist's name and page.
#[derive(Debug, Clone, Default)]
pub struct AlbumFacts {
    pub title: String,
    pub upc: Option<String>,
    pub quality: Option<String>,
    pub artist: Option<(String, String)>,
}

pub async fn album_facts(
    http: &reqwest::Client,
    app: &App,
    token: &str,
    id: &str,
) -> Result<AlbumFacts, CallError> {
    let query = [("album_id", album_id(id)?.to_string())];
    let a = get_json(http, app, token, "album/get", &query).await?;
    let title = title_of(&a)
        .filter(|t| !t.is_empty())
        .ok_or_else(|| SourceError::new(StatusCode::BAD_GATEWAY, "Qobuz album had no title"))?;
    let quality = a["maximum_bit_depth"]
        .as_u64()
        .zip(a["maximum_sampling_rate"].as_f64())
        .map(|(bits, khz)| format!("FLAC {bits}/{khz}"));
    let by = &a["artist"];
    Ok(AlbumFacts {
        title,
        upc: a["upc"].as_str().map(str::to_string),
        quality,
        artist: by["name"]
            .as_str()
            .zip(by["id"].as_u64())
            .map(|(name, aid)| (name.to_string(), page_url("artist", &aid.to_string()))),
    })
}

/// An artist's most played songs (`artist:<id>` or the bare id), as the web player's artist page
/// lists them: one call. It was never tried with a real account, so a 401 from it is only a failed
/// read, never the end of the session: the calls beside it (`artist/get`, a song's file) say that.
pub async fn artist_top_tracks(
    http: &reqwest::Client,
    app: &App,
    token: &str,
    id: &str,
    limit: usize,
) -> Result<Vec<SourceHit>, SourceError> {
    let aid = numeric(id.strip_prefix("artist:").unwrap_or(id))?.to_string();
    let page = get_json(
        http,
        app,
        token,
        "artist/page",
        &[("artist_id", aid), ("sort", "relevant".into())],
    )
    .await
    .map_err(|e| match e {
        CallError::Ended(_) => upstream("artist/page answered 401"),
        CallError::Other(e) => e,
    })?;
    // (an answer cut off on its way, not an artist without songs)
    if page.is_null() {
        return Err(upstream("the artist's top songs did not arrive whole"));
    }
    Ok(top_tracks(&page, limit))
}

// ---- sign-in ---------------------------------------------------------------------------------

/// App ID and `privateKey` to build Qobuz's browser sign-in URL. Discovers from the web player if
/// not cached yet (or if an older cached app has no `privateKey`).
pub async fn prepare_browser_app(cache: &dyn AppCache) -> Result<App, SourceError> {
    if let Some(app) = configured_app() {
        if app.private_key.as_deref().is_none_or(|k| k.is_empty()) {
            return Err(SourceError::new(
                StatusCode::PRECONDITION_FAILED,
                "Qobuz: configured app needs private_key for browser sign-in",
            ));
        }
        return Ok(app);
    }
    if let Some(app) = cache
        .cached()
        .filter(|a| a.private_key.as_deref().is_some_and(|k| !k.is_empty()))
    {
        return Ok(app);
    }
    let client = auto::client()?;
    let _guard = APP_LOCK.lock().await;
    let found = candidates(&client, false).await?;
    found
        .into_iter()
        .find(|a| a.private_key.as_deref().is_some_and(|k| !k.is_empty()))
        .ok_or_else(auto::discovery_failed)
}

fn code_refused() -> SourceError {
    SourceError::new(
        StatusCode::BAD_GATEWAY,
        "Qobuz refused the sign-in code. Try signing in again.",
    )
}

/// Exchange an OAuth `code_autorisation` for a user session, refreshing `privateKey` and signing
/// `secret` from the web player when cached values are missing or refused, and verifying the plan
/// is paid before keeping the app values.
pub async fn sign_in_with_code(cache: &dyn AppCache, code: &str) -> Result<Session, SourceError> {
    let code = code.trim();
    if code.is_empty() || code.len() > 4096 {
        return Err(SourceError::bad_request("missing Qobuz sign-in code"));
    }
    let client = auto::client()?;
    if let Some(app) = configured_app() {
        if app.private_key.as_deref().is_none_or(|k| k.is_empty()) {
            return Err(SourceError::new(
                StatusCode::PRECONDITION_FAILED,
                "Qobuz: configured app needs private_key for browser sign-in",
            ));
        }
        let token = oauth_token(&client, &app, code).await.map_err(|e| match e {
            OAuthFailure::Failed(err) => err,
            OAuthFailure::Refused {
                about_app_or_key: true,
            } => upstream("Qobuz refused the configured app_id or private_key"),
            OAuthFailure::Refused { .. } => code_refused(),
        })?;
        return fetch_user(&client, &app, &token).await;
    }

    let cached = cache
        .cached()
        .filter(|a| a.private_key.as_deref().is_some_and(|k| !k.is_empty()));
    let mut fresh = false;
    let (found, app_used, token) = if let Some(app) = cached {
        match oauth_token(&client, &app, code).await {
            Ok(token) => (None, app, token),
            Err(OAuthFailure::Failed(e)) => return Err(e),
            Err(OAuthFailure::Refused { about_app_or_key }) => {
                fresh = true;
                let looked = {
                    let _guard = APP_LOCK.lock().await;
                    candidates(&client, true).await
                };
                match looked {
                    Ok(found) => {
                        let Some(new_app) = found
                            .iter()
                            .find(|a| a.private_key.as_deref().is_some_and(|k| !k.is_empty()))
                            .cloned()
                        else {
                            return Err(auto::discovery_failed());
                        };
                        if new_app.id != app.id || new_app.private_key != app.private_key {
                            let token = oauth_token(&client, &new_app, code).await.map_err(|e| match e {
                                OAuthFailure::Failed(err) => err,
                                OAuthFailure::Refused {
                                    about_app_or_key: true,
                                } => {
                                    refuse(&found);
                                    auto::discovery_failed()
                                }
                                OAuthFailure::Refused { .. } => code_refused(),
                            })?;
                            (Some(found), new_app, token)
                        } else if about_app_or_key {
                            refuse(&found);
                            return Err(auto::discovery_failed());
                        } else {
                            return Err(code_refused());
                        }
                    }
                    Err(fail) => {
                        return Err(if about_app_or_key {
                            fail.into()
                        } else {
                            code_refused()
                        });
                    }
                }
            }
        }
    } else {
        let found = {
            let _guard = APP_LOCK.lock().await;
            candidates(&client, false).await?
        };
        let Some(first) = found
            .iter()
            .find(|a| a.private_key.as_deref().is_some_and(|k| !k.is_empty()))
            .cloned()
        else {
            return Err(auto::discovery_failed());
        };
        let token = oauth_token(&client, &first, code).await.map_err(|e| match e {
            OAuthFailure::Failed(err) => err,
            OAuthFailure::Refused {
                about_app_or_key: true,
            } => {
                refuse(&found);
                auto::discovery_failed()
            }
            OAuthFailure::Refused { .. } => code_refused(),
        })?;
        (Some(found), first, token)
    };

    let sess = fetch_user(&client, &app_used, &token).await?;
    if found.is_none() {
        match auto::secret_works(&client, &app_used, &sess.token).await {
            Ok(true) => return Ok(sess),
            Ok(false) => {
                fresh = true;
            }
            Err(auto::Fail::NoStream) => {
                let _guard = APP_LOCK.lock().await;
                let candidates_list = match candidates(&client, false).await {
                    Ok(c) => c,
                    Err(f @ (auto::Fail::Unreachable | auto::Fail::Interrupted)) => {
                        return Err(f.into());
                    }
                    Err(_) => return Err(auto::Fail::NoStream.into()),
                };
                let others: Vec<App> = candidates_list
                    .into_iter()
                    .filter(|a| a.id != app_used.id || a.secret != app_used.secret)
                    .collect();
                if !others.is_empty() {
                    match auto::select_secret(&client, &others, &sess.token).await {
                        Ok(chosen) => {
                            if cache.cached().as_ref() != Some(&chosen) {
                                cache.keep(&chosen)?;
                            }
                            return Ok(sess);
                        }
                        Err(f @ (auto::Fail::Unreachable | auto::Fail::Interrupted)) => {
                            return Err(f.into());
                        }
                        Err(_) => {}
                    }
                }
                return Err(auto::Fail::NoStream.into());
            }
            Err(f) => return Err(f.into()),
        }
    }
    let _guard = APP_LOCK.lock().await;
    let found = match found {
        Some(f) => f,
        None => candidates(&client, fresh).await?,
    };
    let chosen = select(&client, &found, &sess.token).await?;
    if cache.cached().as_ref() != Some(&chosen) {
        cache.keep(&chosen)?;
    }
    Ok(sess)
}

// ---- stream URLs -----------------------------------------------------------------------------

/// New app values after Qobuz refused `old`'s: another refresh's if one came first, else the web
/// player's candidates (at most one look per [`DISCOVERY_EVERY`]) and the first secret that works.
/// Ends within [`DEADLINE`], waiting for the lock included.
pub async fn refresh_app(cache: &dyn AppCache, old: &App, token: &str) -> Result<App, StreamError> {
    let refresh = async {
        let _guard = APP_LOCK.lock().await;
        if let Some(current) = app_of(cache).filter(|app| app != old) {
            return Ok(current);
        }
        let client = auto::client().map_err(refresh_failed)?;
        let found = candidates(&client, true).await.map_err(refresh_failed)?;
        let app = select(&client, &found, token).await.map_err(refresh_failed)?;
        cache.keep(&app).map_err(|e| StreamError::Track(e.message))?;
        Ok(app)
    };
    tokio::time::timeout(DEADLINE, refresh)
        .await
        .unwrap_or_else(|_| Err(refresh_failed(auto::Fail::Unreachable)))
}

/// The stream URL of a track for the audio thread; app values Qobuz refuses are refreshed once
/// (unless an admin set them).
pub fn file_url_blocking(
    cache: &dyn AppCache,
    client: &reqwest::blocking::Client,
    app: App,
    token: &str,
    id: &str,
    format: u32,
) -> Result<String, StreamError> {
    let (status, v) = ask_file_url_blocking(client, &app, token, id, format)?;
    if crate::readahead::is_cancelled() {
        return Err(StreamError::Unavailable("the play was given up".into()));
    }
    if !app_refused(status, &v) || configured_app().is_some() {
        return judge_file_url(status, &v, token);
    }
    let app = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| StreamError::Track("Qobuz refresh runtime".into()))?
        .block_on(refresh_app(cache, &app, token))?;
    let (status, v) = ask_file_url_blocking(client, &app, token, id, format)?;
    judge_file_url(status, &v, token)
}

/// `track/getFileUrl`: its status and JSON.
pub async fn ask_file_url(
    http: &reqwest::Client,
    app: &App,
    token: &str,
    id: &str,
    format: u32,
) -> Result<(u16, Value), StreamError> {
    let resp = http
        .get(format!("{}/track/getFileUrl", api_base()))
        .header(reqwest::header::USER_AGENT, auto::USER_AGENT)
        .header("X-App-Id", &app.id)
        .header("X-User-Auth-Token", token)
        .query(&file_url_query(app, id, format, now()))
        .send()
        .await
        .map_err(|e| StreamError::Unavailable(format!("Qobuz: {}", e.without_url())))?;
    let status = resp.status().as_u16();
    let v = crate::capped::lossy_json(
        resp,
        crate::capped::MAX_SMALL_JSON_BYTES,
        (200..300).contains(&status),
    )
    .await
    .map_err(|e| StreamError::Unavailable(format!("Qobuz: {e}")))?;
    Ok((status, v))
}

/// The stream URL of a track; app values Qobuz refuses are refreshed once (unless an admin set
/// them).
pub async fn file_url(
    http: &reqwest::Client,
    cache: &dyn AppCache,
    app: App,
    token: &str,
    id: &str,
    format: u32,
) -> Result<String, StreamError> {
    let (status, v) = ask_file_url(http, &app, token, id, format).await?;
    if !app_refused(status, &v) || configured_app().is_some() {
        return judge_file_url(status, &v, token);
    }
    let app = refresh_app(cache, &app, token).await?;
    let (status, v) = ask_file_url(http, &app, token, id, format).await?;
    judge_file_url(status, &v, token)
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QobuzStatus {
    pub enabled: bool,
    pub signed_in: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
    pub hires: bool,
    pub quality: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health: Option<Health>,
    pub warning: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub browser_pending: bool,
}

/// What the Qobuz page shows for this state.
pub fn status(st: &ModeState) -> QobuzStatus {
    QobuzStatus {
        enabled: st.enabled,
        signed_in: st.session.is_some(),
        user: st
            .session
            .as_ref()
            .and_then(|x| x.name.clone().or(x.user_id.clone())),
        plan: st.session.as_ref().and_then(|x| x.plan.clone()),
        hires: st.session.as_ref().is_some_and(|x| x.hires),
        quality: if st.quality.is_empty() {
            "max".into()
        } else {
            st.quality.clone()
        },
        health: st.health.clone(),
        warning: WARNING.into(),
        browser_pending: false,
    }
}

/// App values for a session that came without them (taken from the vault on a device that never
/// signed in to Qobuz itself): the kept ones, else the web player's candidates and the first secret
/// that works with this session, kept in `cache`.
pub async fn app_for_session(cache: &dyn AppCache, token: &str) -> Result<App, SourceError> {
    if let Some(app) = app_of(cache) {
        return Ok(app);
    }
    let client = auto::client()?;
    let _guard = APP_LOCK.lock().await;
    let found = candidates(&client, false).await?;
    let app = select(&client, &found, token).await?;
    cache.keep(&app)?;
    Ok(app)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relay_content_type_matches_the_requested_format() {
        assert_eq!(content_type_for(5), "audio/mpeg");
        assert_eq!(content_type_for(6), "audio/flac");
        assert_eq!(content_type_for(27), "audio/flac");
    }

    #[test]
    fn the_file_url_request_is_signed_with_the_app_secret() {
        let app = App {
            id: "100000000".into(),
            secret: "abc123".into(),
            from: "settings".into(),
            bundle_url: None,
            private_key: Some("priv-secret-val".into()),
        };
        let q = file_url_query(&app, "5966783", 27, 1_700_000_000);
        let sig = &q.iter().find(|(k, _)| *k == "request_sig").unwrap().1;
        let want = hex(&Md5::digest(
            b"trackgetFileUrlformat_id27intentstreamtrack_id59667831700000000abc123",
        ));
        assert_eq!(sig, &want);
        let dbg = format!("{app:?}");
        assert!(dbg.contains("<set>") && !dbg.contains("abc123") && !dbg.contains("priv-secret-val"));
    }

    #[test]
    fn top_songs_are_read_in_the_web_players_shape_and_the_older_one() {
        let page = serde_json::json!({
            "id": 99, "name": {"display": "Band"},
            "top_tracks": [
                // As the web player reads them
                {"id": 1, "title": "New Shape", "duration": 200, "isrc": "QZFIX2600001",
                 "artist": {"id": 99, "name": {"display": "Band"}},
                 "audio_info": {"maximum_bit_depth": 24, "maximum_sampling_rate": 96},
                 "rights": {"streamable": true}, "physical_support": {"media_number": 1, "track_number": 3},
                 "album": {"id": "abc1", "title": "First", "image": {"large": "https://img/a.jpg"}}},
                // As track/get answers
                {"id": 2, "title": "Old Shape", "duration": 100, "performer": {"name": "Band"},
                 "streamable": true, "album": {"id": 77, "title": "Second"}},
                {"id": 3, "title": "Not streamed", "rights": {"streamable": false}},
                {"id": 4, "title": "Not streamed either", "streamable": false},
                {"id": 1, "title": "Listed twice"},
                {"title": "No id"},
                {"id": "5", "title": "Bare"}
            ]
        });
        let songs = top_tracks(&page, 20);
        let uris: Vec<_> = songs.iter().map(|s| s.uri.as_deref().unwrap()).collect();
        assert_eq!(uris, ["qobuz:track:1", "qobuz:track:2", "qobuz:track:5"]);
        assert_eq!(songs[0].creator.as_deref(), Some("Band"));
        assert_eq!(songs[0].duration_ms, Some(200_000));
        assert_eq!(songs[0].album.as_deref(), Some("First"));
        assert_eq!(
            songs[0].album_url.as_deref(),
            Some("https://open.qobuz.com/album/abc1")
        );
        assert_eq!(songs[0].image.as_deref(), Some("https://img/a.jpg"));
        assert_eq!(songs[1].creator.as_deref(), Some("Band"));
        assert_eq!(
            songs[1].album_url.as_deref(),
            Some("https://open.qobuz.com/album/77")
        );
        assert_eq!(songs[2].creator, None);
        assert_eq!(top_tracks(&page, 1).len(), 1);
        let paged = serde_json::json!({"top_tracks": {"items": [{"id": 6, "title": "Paged"}]}});
        assert_eq!(top_tracks(&paged, 20).len(), 1);
        for none in [
            serde_json::json!({}),
            serde_json::json!({"top_tracks": null}),
            serde_json::json!({"top_tracks": []}),
        ] {
            assert!(top_tracks(&none, 20).is_empty());
        }
    }

    #[test]
    fn session_debug_redacts_the_user_token() {
        let session = Session {
            token: "private-user-token".into(),
            name: Some("Listener".into()),
            ..Default::default()
        };
        let shown = format!("{session:?}");
        assert!(shown.contains("<set>") && !shown.contains("private-user-token"));
    }

    #[test]
    fn a_sample_is_refused_and_a_bad_signature_turns_the_mode_off() {
        let ok = judge_file_url(
            200,
            &serde_json::json!({"url": "https://x/a.flac", "format_id": 27}),
            "t",
        );
        assert_eq!(ok.unwrap(), "https://x/a.flac");
        assert!(matches!(
            judge_file_url(
                200,
                &serde_json::json!({"url": "https://x/a.mp3", "sample": true}),
                "t"
            ),
            Err(StreamError::Track(_))
        ));
        assert!(matches!(
            judge_file_url(
                400,
                &serde_json::json!({"message": "Invalid Request Signature parameter (request_sig)"}),
                "t"
            ),
            Err(StreamError::Mode(_))
        ));
        assert!(matches!(
            judge_file_url(404, &Value::Null, "t"),
            Err(StreamError::Track(_))
        ));
    }

    #[test]
    fn a_late_401_ends_only_the_session_it_was_sent_with() {
        let signed_in = |token: &str| ModeState {
            enabled: true,
            quality: "cd".into(),
            session: Some(Session {
                token: token.into(),
                ..Default::default()
            }),
            health: None,
        };
        let Err(StreamError::Ended(old)) = judge_file_url(401, &Value::Null, "old-token") else {
            panic!("a 401 ends the session");
        };
        assert!(!format!("{old:?} {old}").contains("old-token"));
        let mut newer = signed_in("new-token");
        assert!(!newer.end(&old));
        assert_eq!(newer, signed_in("new-token"));
        let mut out = ModeState::default();
        assert!(!out.end(&old));
        assert_eq!(
            out,
            ModeState::default(),
            "signed out meanwhile: no note about it"
        );
        let mut same = signed_in("old-token");
        assert!(same.end(&old));
        assert_eq!(
            (same.session, same.enabled, same.quality.as_str()),
            (None, false, "cd")
        );
        assert_eq!(same.health.unwrap().detail, SESSION_ENDED);
    }

    #[tokio::test]
    async fn oversized_json_answer_is_refused() {
        use axum::body::Body;
        let _guard = API_TEST_LOCK.lock().await;
        let max = crate::capped::MAX_JSON_BYTES;
        let chunk = vec![b' '; 64 * 1024];
        let count = max / chunk.len() + 1;
        let mut sized = b"{}".to_vec();
        sized.resize(max + 1, b' ');
        let app = axum::Router::new()
            .route(
                "/sized/track/get",
                axum::routing::get(move || async move { sized }),
            )
            .route(
                "/streamed/track/get",
                axum::routing::get(move || {
                    let chunk = chunk.clone();
                    async move {
                        let first = std::iter::once(Ok::<_, std::io::Error>(b"{}".to_vec()));
                        let rest = (0..count).map(move |_| Ok::<_, std::io::Error>(chunk.clone()));
                        Body::from_stream(futures_util::stream::iter(first.chain(rest)))
                    }
                }),
            );
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        let app_creds = App {
            id: "100".into(),
            secret: "sec".into(),
            from: "test".into(),
            bundle_url: None,
            private_key: None,
        };
        let needle = format!("longer than {} KiB", max >> 10);
        for prefix in ["sized", "streamed"] {
            set_api_base(&format!("http://{addr}/{prefix}"));
            let err = get_json(&reqwest::Client::new(), &app_creds, "tok", "track/get", &[])
                .await
                .unwrap_err();
            let CallError::Other(src) = err else {
                panic!("{prefix}: expected Other error, got {err:?}");
            };
            assert!(src.to_string().contains(&needle), "{prefix}: {src}");
        }
    }

    /// Qobuz keeps a remix's name apart from the title: it is part of the name, said once.
    #[test]
    fn a_title_has_its_version() {
        let title = |v: Value| title_of(&v).unwrap();
        let remix = serde_json::json!({"title": "Prayer in C ", "version": "Robin Schulz Remix"});
        assert_eq!(title(remix), "Prayer in C (Robin Schulz Remix)");
        let said = serde_json::json!({"title": "Time (Live)", "version": "live"});
        assert_eq!(title(said), "Time (Live)");
        for none in [serde_json::json!(null), serde_json::json!(" ")] {
            assert_eq!(
                title(serde_json::json!({"title": "Time", "version": none})),
                "Time"
            );
        }
    }

    #[test]
    fn playing_on_another_device_is_reported_without_ending_or_refreshing() {
        for (status, msg) in [
            (400, "Your account is playing on another device"),
            (401, "Playback stopped because another device is streaming"),
            (403, "Concurrent streaming limit reached"),
            (409, "Simultaneous playback on another device"),
        ] {
            let err =
                judge_file_url(status, &serde_json::json!({"message": msg}), "tok").expect_err("must fail");
            match err {
                StreamError::PlayingElsewhere(m) => {
                    assert_eq!(m, "Qobuz is playing on another device with this account");
                }
                other => panic!("status {status} ({msg:?}) classified as {other:?}"),
            }
        }
        // Regular 401/403/400 still behave as before
        assert!(matches!(
            judge_file_url(401, &serde_json::json!({"message": "Invalid token"}), "tok"),
            Err(StreamError::Ended(_))
        ));
        assert!(matches!(
            judge_file_url(403, &serde_json::json!({"message": "Format restricted"}), "tok"),
            Err(StreamError::Track(_))
        ));
        // 429 and 5xx never classify as PlayingElsewhere even with loose words in body
        for (status, msg) in [
            (429, "Concurrent streaming limit reached"),
            (502, "Simultaneous gateway error on another device"),
            (503, "Too many streams right now"),
        ] {
            assert!(
                matches!(
                    judge_file_url(status, &serde_json::json!({"message": msg}), "tok"),
                    Err(StreamError::Unavailable(_))
                ),
                "status {status} ({msg:?}) must stay Unavailable"
            );
        }
    }

    #[tokio::test]
    async fn album_facts_keeps_version_with_title() {
        let _guard = API_TEST_LOCK.lock().await;
        let app = axum::Router::new().route(
            "/album/get",
            axum::routing::get(|| async {
                axum::Json(serde_json::json!({
                    "id": "99",
                    "title": "A Night at the Opera",
                    "version": "Deluxe Edition",
                    "upc": "00602547288264",
                    "maximum_bit_depth": 24,
                    "maximum_sampling_rate": 96.0,
                    "artist": { "id": 10, "name": "Queen" }
                }))
            }),
        );
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        set_api_base(&format!("http://{addr}"));
        let app_creds = App {
            id: "100".into(),
            secret: "sec".into(),
            from: "test".into(),
            bundle_url: None,
            private_key: None,
        };
        let facts = album_facts(&reqwest::Client::new(), &app_creds, "tok", "99")
            .await
            .unwrap();
        assert_eq!(facts.title, "A Night at the Opera (Deluxe Edition)");
        assert_eq!(facts.upc.as_deref(), Some("00602547288264"));
        assert_eq!(facts.quality.as_deref(), Some("FLAC 24/96"));
        assert_eq!(
            facts.artist,
            Some(("Queen".into(), "https://open.qobuz.com/artist/10".into()))
        );
    }
}
