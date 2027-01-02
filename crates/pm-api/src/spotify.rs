//! Spotify through the official Web API: catalogue search (ISRC/UPC on every
//! hit, so the same recording merges with TIDAL and Deezer), the user's
//! saved tracks, albums and playlists imported by ISRC, Versions of library
//! items, and Spotify Connect devices as play targets. Spotify hands out no
//! raw audio (DRM), so nothing here streams into node zones: playback is
//! "play on a Spotify device", driven over the API.
//!
//! Sign-in is OAuth 2 Authorization Code with PKCE; the app must list
//! `<public_url>/spotify/callback` (the public URL plus `/spotify/callback`) as a redirect URI and, in development
//! mode, the owner's Spotify account under its user management.

use crate::accounts::Who;
use crate::state::NodeState;
use crate::streaming::StreamingService;
use crate::tidal::{random_urlsafe, ImportReport};
use crate::types::*;
use crate::{ApiError, ApiResult};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Redirect, Response};
use axum::Json;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, RwLock};

pub const SOURCE_ID: &str = "spotify";
const USER_KEY: &str = "spotify.user";
/// The client id of the owner's own Spotify app, entered in Sources › Spotify (guided setup). No
/// secret: its sign-in is PKCE through the return page (STEWARD-SHARED-APPS.md).
pub const APP_KEY: &str = "spotify.app";
/// What a sign-in asks Spotify for. Whose account it is (`/me`'s `id` and `display_name`) comes
/// without a scope of its own; only `/me`'s `country` and `product` (`user-read-private`) and
/// `email` (`user-read-email`) need one, and the node asks for neither.
pub const DEFAULT_SCOPES: &str =
    "user-library-read playlist-read-private playlist-read-collaborative user-read-playback-state user-modify-playback-state";

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct SpotifyCredentials {
    pub client_id: String,
    pub client_secret: String,
}

impl SpotifyCredentials {
    /// An app to sign in with (the client id is enough: PKCE).
    pub fn configured(&self) -> bool {
        !self.client_id.trim().is_empty()
    }

    /// The app's secret is on this node (`[spotify]`): catalogue reads without a signed-in user
    /// (client credentials) need it, and its sign-in comes straight back to the node.
    pub fn has_secret(&self) -> bool {
        !self.client_secret.trim().is_empty()
    }
}

/// Origins, replaceable in tests.
#[derive(Debug, Clone)]
pub struct SpotifyEndpoints {
    pub creds: SpotifyCredentials,
    pub api_base: String,
    pub accounts_base: String,
}

impl Default for SpotifyEndpoints {
    fn default() -> Self {
        Self {
            creds: SpotifyCredentials::default(),
            api_base: "https://api.spotify.com/v1".into(),
            accounts_base: "https://accounts.spotify.com".into(),
        }
    }
}

pub type SharedEndpoints = Arc<RwLock<SpotifyEndpoints>>;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserSession {
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    pub expires_at: i64,
    #[serde(default)]
    pub user_id: Option<String>,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub country: Option<String>,
    #[serde(default)]
    pub product: Option<String>,
    #[serde(default)]
    pub scope: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpotifyStatus {
    pub configured: bool,
    pub signed_in: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub country: Option<String>,
    /// `premium`, `free`, … Connect playback needs Premium.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub product: Option<String>,
    pub redirect_uri: String,
    pub requested_scopes: String,
    /// Where the app comes from: `config` (node.toml, with its secret) or `settings` (the guided
    /// setup: a client id only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpotifyDevice {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub is_active: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub volume_percent: Option<u8>,
}

/// `POST /v1/sources/spotify/play {uris, device_id?}`.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PlayOnSpotify {
    /// `spotify:track:<id>` URIs or `track:<id>` / `album:<id>` source ids.
    pub uris: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpotifyPlaylist {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub items: u64,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
}

fn upstream(e: impl std::fmt::Display) -> ApiError {
    ApiError::new(StatusCode::BAD_GATEWAY, format!("spotify: {e}"))
}

fn now_unix() -> i64 {
    pm_library::db::now_unix()
}

fn endpoints(s: &NodeState) -> SpotifyEndpoints {
    s.spotify.read().expect("spotify endpoints").clone()
}

/// The app from the node config, else the client id entered in Sources › Spotify.
fn creds(s: &NodeState) -> SpotifyCredentials {
    let c = endpoints(s).creds;
    if c.configured() {
        return c;
    }
    SpotifyCredentials {
        client_id: settings_app(s).unwrap_or_default(),
        client_secret: String::new(),
    }
}

/// The public client id of the app the node's Spotify sign-ins are made with (`vault_cache`
/// pulls only sign-ins made with it).
pub(crate) fn app_id(s: &NodeState) -> Option<String> {
    Some(creds(s).client_id).filter(|c| !c.trim().is_empty())
}

fn settings_app(s: &NodeState) -> Option<String> {
    let lib = s.library.lock().expect("library poisoned");
    lib.get_setting(APP_KEY)
        .ok()
        .flatten()
        .filter(|v| !v.trim().is_empty())
}

/// [`app_from`], for the node's list of apps.
pub(crate) fn app_origin(s: &NodeState) -> Option<&'static str> {
    app_from(s)
}

/// Where the app comes from: `config`, `settings` or nowhere yet.
fn app_from(s: &NodeState) -> Option<&'static str> {
    if endpoints(s).creds.configured() {
        Some("config")
    } else {
        settings_app(s).map(|_| "settings")
    }
}

fn api_base(s: &NodeState) -> String {
    endpoints(s).api_base.trim_end_matches('/').to_string()
}

fn accounts_base(s: &NodeState) -> String {
    endpoints(s).accounts_base.trim_end_matches('/').to_string()
}

/// Whether the sign-in returns through the return page (no secret here for the app).
pub(crate) fn through_return_page(s: &NodeState) -> bool {
    !creds(s).has_secret()
}

/// The node's own callback.
fn callback_uri(s: &NodeState, headers: &axum::http::HeaderMap) -> String {
    format!("{}/spotify/callback", crate::tidal::external_base(s, headers))
}

/// The redirect URI the app must list: the node's callback for an app with its secret in the
/// config, else the return page, which forwards to the node named in `state` (one fixed URI for
/// any node address, a LAN one included, and Spotify takes only https or a loopback address).
pub(crate) fn redirect_uri(s: &NodeState, headers: &axum::http::HeaderMap) -> String {
    if creds(s).has_secret() {
        callback_uri(s, headers)
    } else {
        s.return_page()
    }
}

/// Pending sign-ins: state → (PKCE verifier, redirect URI used).
/// A sign-in in progress, under its PKCE state's nonce.
pub(crate) struct Pending {
    verifier: String,
    redirect: String,
    /// Who started it: the sign-in is kept for them.
    pub(crate) who: Who,
    /// A listener's: the browser cookie it must come back with (`accounts::login_binding`).
    binding: Option<String>,
    /// When it started: it waits [`crate::tidal::SIGN_IN_FOR`] at most.
    started: std::time::Instant,
}

pub(crate) fn pending() -> &'static Mutex<HashMap<String, Pending>> {
    static P: std::sync::OnceLock<Mutex<HashMap<String, Pending>>> = std::sync::OnceLock::new();
    P.get_or_init(|| Mutex::new(HashMap::new()))
}

fn app_token_cache() -> &'static Mutex<Option<(String, i64)>> {
    static C: std::sync::OnceLock<Mutex<Option<(String, i64)>>> = std::sync::OnceLock::new();
    C.get_or_init(|| Mutex::new(None))
}

async fn token_request(s: &NodeState, form: &[(&str, &str)]) -> Result<Value, ApiError> {
    let c = creds(s);
    if !c.configured() {
        return Err(ApiError::new(
            StatusCode::PRECONDITION_FAILED,
            "Spotify is not set up on this node: Settings › Music services",
        ));
    }
    let body = {
        let mut ser = url::form_urlencoded::Serializer::new(String::new());
        for (k, v) in form {
            ser.append_pair(k, v);
        }
        // A public client names itself in the form
        if !c.has_secret() && !form.iter().any(|(k, _)| *k == "client_id") {
            ser.append_pair("client_id", &c.client_id);
        }
        ser.finish()
    };
    let mut req = s
        .http_client()
        .post(format!("{}/api/token", accounts_base(s)))
        .header(reqwest::header::CONTENT_TYPE, "application/x-www-form-urlencoded");
    if c.has_secret() {
        req = req.basic_auth(&c.client_id, Some(&c.client_secret));
    }
    let resp = req.body(body).send().await.map_err(upstream)?;
    let status = resp.status();
    let v: Value = crate::capped::json(resp, crate::capped::SMALL_JSON_MAX)
        .await
        .map_err(upstream)?;
    if !status.is_success() {
        return Err(upstream(token_refusal(status, &v)));
    }
    Ok(v)
}

/// What Spotify's token endpoint said when it refused: its status, its error code
/// (`invalid_grant`, `invalid_client`, …) and its words.
fn token_refusal(status: reqwest::StatusCode, v: &Value) -> String {
    let said: Vec<&str> = [v["error"].as_str(), v["error_description"].as_str()]
        .into_iter()
        .flatten()
        .filter(|x| !x.is_empty())
        .collect();
    format!("token endpoint {status}: {}", said.join(": "))
}

/// Spotify refused a renewal for good: the sign-in itself was revoked (`invalid_grant`). A wrong
/// app (`invalid_client`), a rate limit or anything else may pass.
fn refused_for_good(e: &ApiError) -> bool {
    e.message.contains("token endpoint ") && e.message.contains("invalid_grant")
}

/// Client-credentials token for catalogue search without a user.
async fn app_token(s: &NodeState) -> Result<String, ApiError> {
    if let Some((t, exp)) = app_token_cache().lock().expect("app token").clone() {
        if exp - now_unix() > 60 {
            return Ok(t);
        }
    }
    if !creds(s).has_secret() {
        // Client credentials need the secret, and an app set up here has none
        return Err(ApiError::new(
            StatusCode::PRECONDITION_FAILED,
            "Sign in to Spotify on this node to search it (Settings › Music services)",
        ));
    }
    let v = token_request(s, &[("grant_type", "client_credentials")]).await?;
    let token = v["access_token"]
        .as_str()
        .ok_or_else(|| upstream("no access_token"))?
        .to_string();
    let expires_at = now_unix() + v["expires_in"].as_i64().unwrap_or(3600);
    *app_token_cache().lock().expect("app token") = Some((token.clone(), expires_at));
    Ok(token)
}

/// This person's Spotify sign-in.
pub(crate) fn load_user(s: &NodeState, who: &Who) -> Option<UserSession> {
    let lib = s.library.lock().expect("library poisoned");
    who.get(&lib, USER_KEY)
        .and_then(|j| serde_json::from_str(&j).ok())
}

/// Stable short tag identifying `who`'s active Spotify session (for cache isolation).
pub(crate) fn account_tag(lib: &pm_library::Library, who: &Who) -> Option<String> {
    let u: UserSession = who
        .get(lib, USER_KEY)
        .and_then(|j| serde_json::from_str(&j).ok())?;
    let mut h = blake3::Hasher::new();
    h.update(u.user_id.as_deref().unwrap_or_default().as_bytes());
    h.update(b"|");
    h.update(u.access_token.as_bytes());
    Some(h.finalize().to_hex()[..16].to_string())
}

fn store_user(s: &NodeState, who: &Who, u: Option<&UserSession>) -> Result<(), ApiError> {
    let raw = u.map(|u| serde_json::to_string(u).expect("serializes"));
    who.put(
        &s.library.lock().expect("library poisoned"),
        USER_KEY,
        raw.as_deref(),
    )
}

/// Whether a kept sign-in names its account.
fn names_account(u: &UserSession) -> bool {
    u.user_id.as_deref().is_some_and(|id| !id.trim().is_empty())
}

/// Whose account a token is for, as Spotify says (`/me`); `None` when it does not answer.
async fn account_of_token(s: &NodeState, access_token: &str) -> Option<String> {
    let r = s
        .http_client()
        .get(format!("{}/me", api_base(s)))
        .bearer_auth(access_token)
        .send()
        .await
        .ok()?;
    if !r.status().is_success() {
        return None;
    }
    crate::capped::json::<Value>(r, crate::capped::SMALL_JSON_MAX)
        .await
        .ok()?["id"]
        .as_str()
        .filter(|id| !id.trim().is_empty())
        .map(str::to_string)
}

/// What is known of the account of a kept sign-in ([`account_known`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kept {
    /// Its account is known, or nothing is kept.
    Known,
    /// It can't be renewed any more (no renewal kept, or Spotify refused it): it plays nothing,
    /// so it holds no account.
    Dead,
    /// It could not be asked about now.
    NotNow,
}

/// The account of `holder`'s kept sign-in: one kept without it (Spotify did not answer when it
/// was made) asks Spotify now and keeps the answer.
async fn account_known(s: &NodeState, holder: &Who) -> Kept {
    let Some(kept) = load_user(s, holder) else {
        return Kept::Known;
    };
    if names_account(&kept) {
        return Kept::Known;
    }
    // (a renewal on the way asks too)
    let token = match user_token(s, holder).await {
        Ok(Some(token)) => token,
        Ok(None) => return Kept::Dead,
        // Spotify revoked the sign-in; anything else, a wrong app or a rate limit, is asked again.
        // (A renewal refused because another one renewed it meanwhile, its refresh token changed
        // since: that sign-in lives on, and is asked about again)
        Err(e) if refused_for_good(&e) => {
            let renewed_meanwhile =
                load_user(s, holder).is_none_or(|now| now.refresh_token != kept.refresh_token);
            return if renewed_meanwhile {
                Kept::NotNow
            } else {
                Kept::Dead
            };
        }
        Err(_) => return Kept::NotNow,
    };
    let Some(mut u) = load_user(s, holder) else {
        return Kept::Known;
    };
    if names_account(&u) {
        return Kept::Known;
    }
    let Some(account) = account_of_token(s, &token).await else {
        return Kept::NotNow;
    };
    u.user_id = Some(account);
    let Some(key) = holder.setting(USER_KEY) else {
        return Kept::NotNow;
    };
    // Only over the sign-in that was asked about
    let lib = s.library.lock().expect("library poisoned");
    let still = |cur: &str| serde_json::from_str::<UserSession>(cur).is_ok_and(|c| c.access_token == token);
    // (not stored: changed meanwhile, or the write failed; it is asked again next time)
    if crate::vault_cache::store_refreshed(&lib, &key, still, &serde_json::to_string(&u).expect("serializes"))
    {
        Kept::Known
    } else {
        Kept::NotNow
    }
}

/// Before someone other than the owner keeps a sign-in: every Spotify sign-in already kept on
/// this node has to name its account, or the new one can't be held to "one account is one
/// person's" (accounts.rs). One that can't be renewed any more plays nothing and holds no
/// account; one that can't be asked about now stops the sign-in, saying whose it is and what to do.
async fn others_accounts_known(s: &NodeState, who: &Who) -> Result<(), ApiError> {
    let listed = crate::people::listed_keys(&s.library.lock().expect("library poisoned"))?;
    let holders = std::iter::once(Who::Owner).chain(listed.into_iter().map(Who::Listener));
    for holder in holders.filter(|h| h != who) {
        if account_known(s, &holder).await != Kept::NotNow {
            continue;
        }
        let (whose, fix) = match &holder {
            // (the one asking is someone the owner added: no other person is named to them)
            Who::Listener(_) => (
                "another person's".to_string(),
                "that person signs out of Spotify and in again in their Settings, or the node's owner \
                 removes their music access"
                    .to_string(),
            ),
            _ => (
                "the owner's".to_string(),
                "the node's owner signs out of Spotify and in again".to_string(),
            ),
        };
        return Err(ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            format!(
                "A Spotify sign-in kept on this node ({whose}) could not be checked (Spotify did not say \
                 whose account it is), so yours was not kept. Try again later; if it stays, {fix}."
            ),
        ));
    }
    Ok(())
}

/// This person's access token, refreshed when within a minute of expiry.
pub(crate) async fn user_token(s: &NodeState, who: &Who) -> Result<Option<String>, ApiError> {
    let Some(mut u) = load_user(s, who) else {
        return Ok(None);
    };
    let key = who.setting(USER_KEY).expect("a person with a sign-in");
    if u.expires_at - now_unix() > 60 {
        return Ok(Some(u.access_token));
    }
    let Some(refresh) = u.refresh_token.clone() else {
        return Ok(None);
    };
    let v = token_request(s, &[("grant_type", "refresh_token"), ("refresh_token", &refresh)]).await?;
    let was = u.access_token.clone();
    u.access_token = v["access_token"]
        .as_str()
        .ok_or_else(|| upstream("no access_token"))?
        .to_string();
    u.expires_at = now_unix() + v["expires_in"].as_i64().unwrap_or(3600);
    if let Some(r) = v["refresh_token"].as_str() {
        u.refresh_token = Some(r.to_string());
    }
    // A sign-in kept without Spotify having said whose account it is: asked now, so that the
    // account is known to be somebody's here (accounts.rs). Best effort, as at sign-in
    if !names_account(&u) {
        u.user_id = account_of_token(s, &u.access_token).await;
    }
    // Only over the session this refresh started from (the vault may have changed it meanwhile)
    let lib = s.library.lock().expect("library poisoned");
    let still = |cur: &str| serde_json::from_str::<UserSession>(cur).is_ok_and(|c| c.access_token == was);
    let raw = serde_json::to_string(&u).expect("serializes");
    if !crate::vault_cache::store_refreshed(&lib, &key, still, &raw) {
        return Ok(lib
            .get_setting(&key)?
            .and_then(|v| serde_json::from_str::<UserSession>(&v).ok())
            .map(|c| c.access_token));
    }
    Ok(Some(u.access_token))
}

/// The asking person's token when they are signed in, else the app's (catalogue only; never
/// someone else's).
async fn bearer(s: &NodeState) -> Result<String, ApiError> {
    match user_token(s, &crate::accounts::asking()).await? {
        Some(t) => Ok(t),
        None => app_token(s).await,
    }
}

fn need_user(s: &NodeState) -> Result<UserSession, ApiError> {
    load_user(s, &crate::accounts::asking()).ok_or_else(|| {
        ApiError::new(
            StatusCode::PRECONDITION_FAILED,
            "not signed in to Spotify: Settings › Music services",
        )
    })
}

/// The album of a Spotify track: (title, link, cover, year).
pub(crate) async fn track_album(
    s: &NodeState,
    id: &str,
) -> Option<(String, String, Option<String>, Option<i32>)> {
    let t = valid_id(id).ok()?;
    let v = get_json(s, &format!("/tracks/{t}"), &[]).await.ok()?;
    let a = &v["album"];
    let aid = a["id"].as_str()?;
    Some((
        a["name"].as_str()?.to_string(),
        spotify_url("album", aid),
        image_of(a),
        year_of(a),
    ))
}

/// A Spotify track's ISRC (needs the node's Spotify app).
pub(crate) async fn track_isrc(s: &NodeState, id: &str) -> Option<String> {
    let t = valid_id(id).ok()?;
    let v = get_json(s, &format!("/tracks/{t}"), &[]).await.ok()?;
    v["external_ids"]["isrc"].as_str().map(str::to_string)
}

/// GET an API path, or a whole URL (a page's `next`) only on the API's own origin: the token
/// goes with it.
async fn get_json(s: &NodeState, path: &str, query: &[(&str, String)]) -> Result<Value, ApiError> {
    let url = crate::sources::api_url(&api_base(s), path).map_err(upstream)?;
    let token = bearer(s).await?;
    for attempt in 0..3 {
        let resp = s
            .http_client()
            .get(&url)
            .query(query)
            .bearer_auth(&token)
            .send()
            .await
            .map_err(upstream)?;
        let status = resp.status();
        if status == StatusCode::TOO_MANY_REQUESTS && attempt < 2 {
            let wait = resp
                .headers()
                .get(reqwest::header::RETRY_AFTER)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(1)
                .min(10);
            tokio::time::sleep(std::time::Duration::from_secs(wait)).await;
            continue;
        }
        if status == StatusCode::NOT_FOUND {
            return Err(ApiError::not_found(format!("Spotify has no {path}")));
        }
        let text = crate::capped::text(resp, crate::capped::SERVICE_JSON_MAX)
            .await
            .map_err(upstream)?;
        if !status.is_success() {
            let msg = serde_json::from_str::<Value>(&text)
                .ok()
                .and_then(|v| v["error"]["message"].as_str().map(str::to_string))
                .unwrap_or_else(|| text.chars().take(200).collect());
            return Err(upstream(format!("{path} answered {status}: {msg}")));
        }
        if text.trim().is_empty() {
            return Ok(Value::Null);
        }
        return serde_json::from_str(&text).map_err(|e| upstream(format!("{path}: {e}")));
    }
    Err(upstream("rate limited"))
}

// ---- hits ----

fn spotify_url(kind: &str, id: &str) -> String {
    format!("https://open.spotify.com/{kind}/{id}")
}

fn image_of(v: &Value) -> Option<String> {
    v["images"]
        .as_array()
        .and_then(|a| a.first())
        .and_then(|i| i["url"].as_str())
        .map(str::to_string)
}

fn artists_of(v: &Value) -> Option<String> {
    let names: Vec<&str> = v["artists"]
        .as_array()
        .map(|a| a.iter().filter_map(|x| x["name"].as_str()).collect())
        .unwrap_or_default();
    (!names.is_empty()).then(|| names.join(", "))
}

fn year_of(v: &Value) -> Option<i32> {
    v["release_date"]
        .as_str()
        .and_then(|d| d.get(..4))
        .and_then(|y| y.parse().ok())
}

fn track_hit(t: &Value) -> Option<SourceHit> {
    let id = t["id"].as_str()?.to_string();
    Some(SourceHit {
        id: format!("track:{id}"),
        title: t["name"].as_str()?.to_string(),
        creator: artists_of(t),
        year: year_of(&t["album"]),
        downloads: t["popularity"].as_u64(),
        image: image_of(&t["album"]),
        kind: "track".into(),
        duration_ms: t["duration_ms"].as_u64(),
        library_artist_id: None,
        isrc: t["external_ids"]["isrc"].as_str().map(str::to_string),
        upc: None,
        library_track_id: None,
        library_album_id: None,
        // No queue URI: Spotify audio never enters a node zone; "Play on Spotify" uses the id.
        uri: None,
        album: t["album"]["name"].as_str().map(str::to_string),
        album_url: t["album"]["id"].as_str().map(|aid| spotify_url("album", aid)),
        url: spotify_url("track", &id),
    })
}

fn album_hit(a: &Value) -> Option<SourceHit> {
    let id = a["id"].as_str()?.to_string();
    Some(SourceHit {
        id: format!("album:{id}"),
        title: a["name"].as_str()?.to_string(),
        creator: artists_of(a),
        year: year_of(a),
        downloads: None,
        image: image_of(a),
        kind: "album".into(),
        duration_ms: None,
        library_artist_id: None,
        isrc: None,
        upc: a["external_ids"]["upc"].as_str().map(str::to_string),
        library_track_id: None,
        library_album_id: None,
        uri: None,
        album: None,
        album_url: None,
        url: spotify_url("album", &id),
    })
}

fn artist_hit(a: &Value) -> Option<SourceHit> {
    let id = a["id"].as_str()?.to_string();
    Some(SourceHit {
        id: format!("artist:{id}"),
        title: a["name"].as_str()?.to_string(),
        creator: None,
        year: None,
        downloads: a["followers"]["total"].as_u64(),
        image: image_of(a),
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
        url: spotify_url("artist", &id),
    })
}

fn source_track(t: &Value, n: u32) -> Option<SourceTrack> {
    Some(SourceTrack {
        title: t["name"].as_str()?.to_string(),
        track_no: t["track_number"].as_u64().map(|x| x as u32).or(Some(n)),
        disc_no: None,
        duration_ms: t["duration_ms"].as_u64(),
        format: "Spotify (plays on a Spotify device)".into(),
        url: format!("spotify:track:{}", t["id"].as_str().unwrap_or("")),
        artist: artists_of(t),
        image: image_of(&t["album"]),
        album: t["album"]["name"].as_str().map(str::to_string),
        album_url: t["album"]["id"].as_str().map(|aid| spotify_url("album", aid)),
    })
}

/// The canonical URI of a track: ISRC first, else its Spotify link.
pub(crate) fn canonical_track(t: &Value) -> Option<pm_model::MusicUri> {
    if let Some(isrc) = t["external_ids"]["isrc"].as_str() {
        if let Ok(i) = pm_model::Isrc::parse(isrc) {
            return Some(pm_model::MusicUri::Isrc { isrc: i });
        }
    }
    let id = t["id"].as_str()?;
    pm_model::MusicUri::parse(&spotify_url("track", id)).ok()
}

fn valid_id(id: &str) -> Result<&str, ApiError> {
    if id.is_empty() || id.len() > 64 || !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(ApiError::bad_request("bad Spotify id"));
    }
    Ok(id)
}

pub struct Spotify;

#[async_trait::async_trait]
impl StreamingService for Spotify {
    fn id(&self) -> &'static str {
        SOURCE_ID
    }

    fn unified(&self, s: &NodeState) -> bool {
        // Without the app's secret, the catalogue answers a signed-in user only
        let c = creds(s);
        c.configured() && (c.has_secret() || load_user(s, &crate::accounts::asking()).is_some())
    }

    fn features(&self) -> &'static [&'static str] {
        &["search", "connect", "artists", "library", "playlists"]
    }

    fn info(&self, s: &NodeState) -> SourceInfo {
        let app = creds(s);
        let c = app.configured();
        let who = crate::accounts::asking();
        let u = load_user(s, &who);
        SourceInfo {
            id: SOURCE_ID.into(),
            name: "Spotify".into(),
            description: "Catalogue with ISRC/UPC, your library and playlists imported by ISRC, playback on your Spotify Connect devices (no audio enters the node: DRM)".into(),
            status: {
                let soloist = who.is_owner() && crate::soloist::running();
                if !c {
                    if soloist {
                        "ready: Soloist plays on this machine; set up your Spotify app for search and import".into()
                    } else {
                        "not configured: set up your Spotify app under Settings › Music services".into()
                    }
                } else if u.is_some() {
                    if soloist {
                        "signed in · Soloist plays on this machine".into()
                    } else {
                        "signed in".into()
                    }
                } else if !app.has_secret() {
                    "needs sign-in".into()
                } else {
                    "ready (sign in for your library and devices)".into()
                }
            },
        }
    }

    async fn search(&self, s: &NodeState, term: &str, limit: u32) -> Result<Vec<SourceHit>, ApiError> {
        let v = get_json(
            s,
            "/search",
            &[
                ("q", term.to_string()),
                ("type", "track,album,artist".into()),
                ("limit", limit.clamp(1, 50).to_string()),
            ],
        )
        .await?;
        let mut out = Vec::new();
        let needle = term.trim().to_lowercase();
        let mut artists: Vec<SourceHit> = v["artists"]["items"]
            .as_array()
            .map(|a| a.iter().filter_map(artist_hit).collect())
            .unwrap_or_default();
        artists.sort_by_key(|h| {
            let n = h.title.to_lowercase();
            if n == needle {
                0
            } else if n.starts_with(&needle) {
                1
            } else {
                2
            }
        });
        artists.truncate(3);
        out.extend(artists);
        out.extend(
            v["albums"]["items"]
                .as_array()
                .map(|a| a.iter().filter_map(album_hit).take(20).collect::<Vec<_>>())
                .unwrap_or_default(),
        );
        out.extend(
            v["tracks"]["items"]
                .as_array()
                .map(|a| a.iter().filter_map(track_hit).collect::<Vec<_>>())
                .unwrap_or_default(),
        );
        Ok(out)
    }

    async fn item(&self, s: &NodeState, id: &str) -> Result<SourceItem, ApiError> {
        if let Some(a) = id.strip_prefix("album:") {
            let a = valid_id(a)?;
            let v = get_json(s, &format!("/albums/{a}"), &[]).await?;
            let mut tracks = Vec::new();
            let mut page = v["tracks"].clone();
            for _ in 0..20 {
                for (i, t) in page["items"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default()
                    .iter()
                    .enumerate()
                {
                    if let Some(st) = source_track(t, i as u32 + 1) {
                        tracks.push(st);
                    }
                }
                let Some(next) = page["next"].as_str().map(str::to_string) else {
                    break;
                };
                page = get_json(s, &next, &[]).await?;
            }
            return Ok(SourceItem {
                source: SOURCE_ID.into(),
                id: format!("album:{a}"),
                title: v["name"].as_str().unwrap_or("").to_string(),
                creator: artists_of(&v),
                year: year_of(&v),
                description: v["label"].as_str().map(|l| format!("Label: {l}")),
                licence: None,
                image: image_of(&v),
                url: spotify_url("album", a),
                tracks,
                library_album_id: None,
                ..Default::default()
            });
        }
        let t = valid_id(id.strip_prefix("track:").unwrap_or(id))?;
        let v = get_json(s, &format!("/tracks/{t}"), &[]).await?;
        Ok(SourceItem {
            source: SOURCE_ID.into(),
            id: format!("track:{t}"),
            title: v["name"].as_str().unwrap_or("").to_string(),
            creator: artists_of(&v),
            year: year_of(&v["album"]),
            description: v["album"]["name"].as_str().map(|a| format!("From {a}")),
            licence: None,
            image: image_of(&v["album"]),
            url: spotify_url("track", t),
            tracks: source_track(&v, 1).into_iter().collect(),
            library_album_id: None,
            ..Default::default()
        })
    }

    async fn artist(&self, s: &NodeState, id: &str) -> Result<SourceArtist, ApiError> {
        let a = valid_id(id.strip_prefix("artist:").unwrap_or(id))?;
        let ar = get_json(s, &format!("/artists/{a}"), &[]).await?;
        let name = ar["name"].as_str().unwrap_or("").to_string();
        let (albums, catalogue) = artist_catalogue(s, a).await;
        Ok(SourceArtist {
            source: SOURCE_ID.into(),
            id: format!("artist:{a}"),
            name,
            image: image_of(&ar),
            url: spotify_url("artist", a),
            albums,
            library_artist_id: None,
            catalogue: Some(catalogue),
        })
    }
}

/// An artist's albums and singles on Spotify (up to [`crate::releases::MAX_RELEASES`]): pages
/// of 10 (Get Artist's Albums allows `limit` 1–10) followed by `next` until Spotify's `total`,
/// each with its `album_type`. Only the groups asked for: `include_groups=album,single` (the
/// artist's compilations and appearances are not fetched, and Spotify's `total` counts only
/// these). Complete only when the last page was reached with every row of Spotify's `total`. A
/// page that fails, one with nothing new while there is more, a `next` link off this artist's
/// list or a list ending short of its `total` ends the fetch with what arrived and says why.
async fn artist_catalogue(s: &NodeState, a: &str) -> (Vec<ArtistRelease>, Catalogue) {
    let max = crate::releases::MAX_RELEASES;
    let mut cat = Catalogue {
        source: SOURCE_ID.into(),
        ..Default::default()
    };
    let list = format!("/artists/{a}/albums");
    let mut out: Vec<ArtistRelease> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut rows = 0u64;
    let mut next: Option<String> = None;
    let mut reached_end = false;
    for page_no in 0..crate::releases::max_pages(10) {
        let page = if page_no == 0 {
            get_json(
                s,
                &list,
                &[
                    ("include_groups", "album,single".to_string()),
                    ("limit", "10".to_string()),
                ],
            )
            .await
        } else {
            // Checked before the token is attached
            match crate::releases::checked_next(&api_base(s), &next.take().unwrap_or_default(), &list) {
                Ok(u) => get_json(s, &u, &[]).await,
                Err(e) => {
                    cat.error = Some(format!("Spotify: {e}"));
                    break;
                }
            }
        };
        let page = match page {
            Ok(p) => p,
            Err(e) => {
                cat.error = Some(e.message);
                break;
            }
        };
        if let Some(t) = page["total"].as_u64() {
            cat.total = Some(t);
        }
        let items = page["items"].as_array().cloned().unwrap_or_default();
        rows += items.len() as u64;
        let mut fresh = 0;
        for x in &items {
            // Spotify sends a null for an album the account can no longer see
            let Some(hit) = album_hit(x) else { continue };
            if !seen.insert(hit.id.clone()) {
                continue;
            }
            fresh += 1;
            if out.len() == max {
                cat.truncated = true;
                break;
            }
            out.push(ArtistRelease {
                hit,
                release: crate::releases::spotify(x),
            });
        }
        next = page["next"].as_str().map(str::to_string);
        if cat.truncated {
            break;
        }
        if next.is_none() {
            reached_end = true;
            break;
        }
        if fresh == 0 {
            cat.error = Some(format!(
                "Spotify's page {} brought nothing new but said there was more",
                page_no + 1
            ));
            break;
        }
        if out.len() == max {
            cat.truncated = true;
            break;
        }
    }
    if !reached_end && cat.error.is_none() {
        cat.truncated = true;
    }
    if reached_end && cat.error.is_none() {
        if let Some(t) = cat.total.filter(|t| rows < *t) {
            cat.error = Some(format!("Spotify listed {rows} of its {t} releases"));
        }
    }
    cat.complete = cat.error.is_none() && !cat.truncated && reached_end;
    crate::releases::sort_releases(&mut out);
    (out, cat)
}

// ---- sign-in ----

pub(crate) async fn login(
    State(s): State<Arc<NodeState>>,
    axum::Extension(caller): axum::Extension<crate::accounts::Caller>,
    headers: axum::http::HeaderMap,
) -> Result<Response, ApiError> {
    let who = Who::of(&caller);
    if who == Who::Nobody {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "sign in to the node first"));
    }
    let c = creds(&s);
    if !c.configured() {
        return Err(ApiError::new(
            StatusCode::PRECONDITION_FAILED,
            "Spotify is not set up on this node: Settings › Music services",
        ));
    }
    if !c.has_secret() {
        crate::project_apps::check_return_page(
            &s,
            &callback_uri(&s, &headers),
            "Use your own app with its secret in node.toml ([spotify] client_secret).",
        )?;
    }
    use sha2::Digest;
    let verifier = random_urlsafe(48);
    let challenge =
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(sha2::Sha256::digest(verifier.as_bytes()));
    let nonce = random_urlsafe(24);
    let redirect = redirect_uri(&s, &headers);
    // Without the secret the sign-in returns through the static page, which forwards to the
    // callback named in `state`; the verifier never leaves the node.
    let state = if c.has_secret() {
        nonce.clone()
    } else {
        crate::project_apps::return_state(&nonce, &callback_uri(&s, &headers))
    };
    let binding = crate::accounts::login_binding("spotify", &who);
    {
        let now = std::time::Instant::now();
        let mut pending = pending().lock().expect("pending");
        crate::tidal::make_room_of(&mut pending, |p| p.started, |p| p.who == who);
        crate::tidal::make_room(&mut pending, |p| p.started, now);
        pending.insert(
            nonce,
            Pending {
                verifier,
                redirect: redirect.clone(),
                who,
                binding: binding.as_ref().map(|(v, _)| v.clone()),
                started: now,
            },
        );
    }
    let mut url = url::Url::parse(&format!("{}/authorize", accounts_base(&s))).map_err(upstream)?;
    url.query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", &c.client_id)
        .append_pair("redirect_uri", &redirect)
        .append_pair("scope", DEFAULT_SCOPES)
        .append_pair("code_challenge_method", "S256")
        .append_pair("code_challenge", &challenge)
        .append_pair("state", &state);
    let mut resp = Json(crate::tidal::LoginUrl { url: url.to_string() }).into_response();
    if let Some((_, cookie)) = binding {
        if let Ok(v) = axum::http::HeaderValue::from_str(&cookie) {
            resp.headers_mut().append(axum::http::header::SET_COOKIE, v);
        }
    }
    Ok(resp)
}

#[derive(Debug, Deserialize, Default)]
pub(crate) struct CallbackQuery {
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct PastedCallback {
    /// The address the browser landed on after the service's sign-in page.
    pub url: String,
}

/// The callback's parameters out of a pasted address (`?code=…&state=…`, or the service's error).
pub(crate) fn callback_from_url(url: &str) -> Result<CallbackQuery, ApiError> {
    let parsed = url::Url::parse(url.trim())
        .map_err(|_| ApiError::bad_request("Paste the whole address, starting with http:// or https://"))?;
    let q: std::collections::HashMap<String, String> = parsed.query_pairs().into_owned().collect();
    if !q.contains_key("code") && !q.contains_key("error") {
        return Err(ApiError::bad_request(
            "That address carries no sign-in code; paste the one the sign-in page sent you to",
        ));
    }
    Ok(serde_json::from_value(serde_json::to_value(q).expect("map")).expect("string fields"))
}

/// `POST /v1/sources/spotify/callback {url}`: the pasted-address fallback, as TIDAL's.
pub(crate) async fn pasted_callback(
    State(s): State<Arc<NodeState>>,
    axum::Extension(caller): axum::Extension<crate::accounts::Caller>,
    headers: axum::http::HeaderMap,
    Json(body): Json<PastedCallback>,
) -> ApiResult<SpotifyStatus> {
    let q = callback_from_url(&body.url)?;
    let finish = crate::accounts::LoginFinish::Pasted(Who::of(&caller));
    finish_login(&s, q, finish).await?;
    Ok(Json(status_view(&s, &Who::of(&caller), &headers)))
}

/// `GET /spotify/callback`: finishes the sign-in and sends the browser back to the UI.
pub(crate) async fn callback(
    State(s): State<Arc<NodeState>>,
    Query(q): Query<CallbackQuery>,
    headers: axum::http::HeaderMap,
) -> Response {
    match finish_login(&s, q, crate::accounts::LoginFinish::Browser(headers)).await {
        Ok(()) => Redirect::to("/?spotify=ok").into_response(),
        Err(e) => {
            Redirect::to(&format!("/?spotify=error&message={}", urlencoding(&e.message))).into_response()
        }
    }
}

fn urlencoding(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

async fn finish_login(
    s: &NodeState,
    q: CallbackQuery,
    finish: crate::accounts::LoginFinish,
) -> Result<(), ApiError> {
    if let Some(err) = q.error {
        return Err(ApiError::bad_request(format!(
            "Spotify refused the sign-in: {err}"
        )));
    }
    let (Some(code), Some(state)) = (q.code, q.state) else {
        return Err(ApiError::bad_request("missing code or state"));
    };
    // Kept for whoever started this sign-in (the callback itself comes without a node token),
    // and only where they started it
    let Pending {
        verifier,
        redirect,
        who,
        binding,
        ..
    } = pending()
        .lock()
        .expect("pending")
        .remove(crate::project_apps::state_nonce(&state))
        .filter(|p| p.started.elapsed() < crate::tidal::SIGN_IN_FOR)
        .ok_or_else(|| ApiError::bad_request("unknown or expired sign-in state; start again"))?;
    crate::accounts::check_login("spotify", &who, binding.as_deref(), &finish)?;
    let c = creds(s);
    let v = token_request(
        s,
        &[
            ("grant_type", "authorization_code"),
            ("code", &code),
            ("redirect_uri", &redirect),
            ("client_id", &c.client_id),
            ("code_verifier", &verifier),
        ],
    )
    .await?;
    let mut session = UserSession {
        access_token: v["access_token"]
            .as_str()
            .ok_or_else(|| upstream("no access_token"))?
            .to_string(),
        refresh_token: v["refresh_token"].as_str().map(str::to_string),
        expires_at: now_unix() + v["expires_in"].as_i64().unwrap_or(3600),
        user_id: None,
        display_name: None,
        country: None,
        product: None,
        scope: v["scope"].as_str().unwrap_or("").to_string(),
    };
    // Who this account is, asked with its own new token (nobody else's)
    let me = s
        .http_client()
        .get(format!("{}/me", api_base(s)))
        .bearer_auth(&session.access_token)
        .send()
        .await;
    let me = match me {
        Ok(r) if r.status().is_success() => crate::capped::json::<Value>(r, crate::capped::SMALL_JSON_MAX)
            .await
            .ok(),
        _ => None,
    };
    if let Some(me) = me {
        session.user_id = me["id"]
            .as_str()
            .filter(|id| !id.trim().is_empty())
            .map(str::to_string);
        session.display_name = me["display_name"].as_str().map(str::to_string);
        session.country = me["country"].as_str().map(str::to_string);
        session.product = me["product"].as_str().map(str::to_string);
    }
    // The owner's sign-in is kept even when Spotify did not say whose it is. Someone else's is
    // kept only for an account that is nobody else's on this node (accounts.rs), so it has to
    // be known first
    if !who.is_owner() {
        if session.user_id.is_none() {
            return Err(crate::accounts::account_unknown("Spotify"));
        }
        others_accounts_known(s, &who).await?;
    }
    {
        // Stored and marked new under one guard: no vault pass sees one without the other (the
        // vault is the owner's)
        let lib = s.library.lock().expect("library poisoned");
        who.put(
            &lib,
            USER_KEY,
            Some(&serde_json::to_string(&session).expect("serializes")),
        )?;
        if who.is_owner() {
            crate::vault_cache::new_sign_in(&lib, "spotify");
        }
    }
    tracing::info!(user = ?session.user_id, "Spotify sign-in stored");
    Ok(())
}

pub(crate) fn status_view(s: &NodeState, who: &Who, headers: &axum::http::HeaderMap) -> SpotifyStatus {
    let u = load_user(s, who);
    SpotifyStatus {
        configured: creds(s).configured(),
        signed_in: u.is_some(),
        user_id: u.as_ref().and_then(|u| u.user_id.clone()),
        display_name: u.as_ref().and_then(|u| u.display_name.clone()),
        country: u.as_ref().and_then(|u| u.country.clone()),
        product: u.as_ref().and_then(|u| u.product.clone()),
        redirect_uri: redirect_uri(s, headers),
        requested_scopes: DEFAULT_SCOPES.into(),
        app_from: app_from(s).map(str::to_string),
        client_id: Some(creds(s).client_id).filter(|c| !c.is_empty()),
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct AppUpdate {
    /// The app's client id (32 hex characters); empty forgets it.
    pub client_id: String,
}

/// `PUT /v1/sources/spotify/app {client_id}`: the guided setup's one value. A new app signs the
/// node out of Spotify (a session belongs to the app it was made with).
pub(crate) async fn set_app(
    State(s): State<Arc<NodeState>>,
    headers: axum::http::HeaderMap,
    Json(u): Json<AppUpdate>,
) -> ApiResult<SpotifyStatus> {
    if endpoints(&s).creds.configured() {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "This node's Spotify app is set in its config ([spotify]); change it there",
        ));
    }
    let id = u.client_id.trim();
    if !id.is_empty() && !(id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())) {
        return Err(ApiError::bad_request(
            "A Spotify client ID is 32 letters and digits (0-9, a-f): copy it from your app's Settings",
        ));
    }
    if settings_app(&s).as_deref() != Some(id) {
        // Everyone's sign-in belonged to the old app
        crate::accounts::forget_everyones(&s.library.lock().expect("library poisoned"), USER_KEY)?;
        *app_token_cache().lock().expect("app token") = None;
    }
    {
        let lib = s.library.lock().expect("library poisoned");
        if id.is_empty() {
            lib.delete_setting(APP_KEY)?;
        } else {
            lib.set_setting(APP_KEY, &id.to_ascii_lowercase())?;
        }
    }
    crate::search::forget_answers(&s);
    Ok(Json(status_view(&s, &Who::Owner, &headers)))
}

pub(crate) async fn status(
    State(s): State<Arc<NodeState>>,
    axum::Extension(caller): axum::Extension<crate::accounts::Caller>,
    headers: axum::http::HeaderMap,
) -> ApiResult<SpotifyStatus> {
    Ok(Json(status_view(&s, &Who::of(&caller), &headers)))
}

pub(crate) async fn logout(
    State(s): State<Arc<NodeState>>,
    axum::Extension(caller): axum::Extension<crate::accounts::Caller>,
    headers: axum::http::HeaderMap,
) -> ApiResult<SpotifyStatus> {
    let who = Who::of(&caller);
    store_user(&s, &who, None)?;
    Ok(Json(status_view(&s, &who, &headers)))
}

// ---- library ----

async fn paged_items(s: &NodeState, first: &str, query: &[(&str, String)]) -> Result<Vec<Value>, ApiError> {
    let mut out = Vec::new();
    let mut page = get_json(s, first, query).await?;
    for _ in 0..200 {
        out.extend(page["items"].as_array().cloned().unwrap_or_default());
        let Some(next) = page["next"].as_str().map(str::to_string) else {
            break;
        };
        page = get_json(s, &next, &[]).await?;
    }
    Ok(out)
}

/// `GET /v1/sources/spotify/collection`: saved tracks and albums as hits.
pub(crate) async fn collection(State(s): State<Arc<NodeState>>) -> ApiResult<SourceResults> {
    need_user(&s)?;
    let limit = [("limit", "50".to_string())];
    let (tracks, albums) = tokio::join!(
        paged_items(&s, "/me/tracks", &limit),
        paged_items(&s, "/me/albums", &limit)
    );
    let mut items: Vec<SourceHit> = albums?.iter().filter_map(|a| album_hit(&a["album"])).collect();
    items.extend(tracks?.iter().filter_map(|t| track_hit(&t["track"])));
    let lib = s.library.lock().expect("library poisoned");
    for h in &mut items {
        crate::streaming::mark_library(&lib, h);
    }
    Ok(Json(SourceResults {
        source: SOURCE_ID.into(),
        items,
    }))
}

/// `POST /v1/sources/spotify/collection/import`: saved tracks (by ISRC) and albums as bookmarks.
pub(crate) async fn import_collection(State(s): State<Arc<NodeState>>) -> ApiResult<ImportReport> {
    need_user(&s)?;
    let tracks = paged_items(&s, "/me/tracks", &[("limit", "50".into())]).await?;
    let albums = paged_items(&s, "/me/albums", &[("limit", "50".into())]).await?;
    let mut report = ImportReport::default();
    let lib = s.library.lock().expect("library poisoned");
    for t in &tracks {
        match canonical_track(&t["track"]) {
            Some(uri) => {
                crate::bookmarks::add(&lib, uri)?;
                report.imported += 1;
            }
            None => report.skipped += 1,
        }
    }
    for a in &albums {
        match a["album"]["id"]
            .as_str()
            .and_then(|id| pm_model::MusicUri::parse(&spotify_url("album", id)).ok())
        {
            Some(uri) => {
                crate::bookmarks::add(&lib, uri)?;
                report.imported += 1;
            }
            None => report.skipped += 1,
        }
    }
    drop(lib);
    s.notify_library();
    Ok(Json(report))
}

/// `GET /v1/sources/spotify/playlists`: the user's playlists.
pub(crate) async fn playlists(State(s): State<Arc<NodeState>>) -> ApiResult<Vec<SpotifyPlaylist>> {
    need_user(&s)?;
    let items = paged_items(&s, "/me/playlists", &[("limit", "50".into())]).await?;
    Ok(Json(
        items
            .iter()
            .filter_map(|p| {
                Some(SpotifyPlaylist {
                    id: p["id"].as_str()?.to_string(),
                    name: p["name"].as_str().unwrap_or("Playlist").to_string(),
                    description: p["description"]
                        .as_str()
                        .filter(|d| !d.is_empty())
                        .map(str::to_string),
                    items: p["tracks"]["total"].as_u64().unwrap_or(0),
                    url: spotify_url("playlist", p["id"].as_str()?),
                    image: image_of(p),
                })
            })
            .collect(),
    ))
}

/// `POST /v1/sources/spotify/playlists/{id}/import`: a Pubky playlist by ISRC.
pub(crate) async fn import_playlist(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
    axum::extract::Query(opt): axum::extract::Query<ImportOptions>,
) -> ApiResult<ImportReport> {
    let keep = opt.keep_source.unwrap_or(false);
    need_user(&s)?;
    let id = valid_id(&id)?.to_string();
    let head = get_json(
        &s,
        &format!("/playlists/{id}"),
        &[("fields", "name,description".into())],
    )
    .await?;
    let name = head["name"].as_str().unwrap_or("Spotify playlist").to_string();
    let description = head["description"]
        .as_str()
        .filter(|d| !d.is_empty())
        .map(str::to_string);
    let items = paged_items(&s, &format!("/playlists/{id}/tracks"), &[("limit", "100".into())]).await?;
    let mut uris = Vec::new();
    let mut sources = Vec::new();
    let mut skipped = 0usize;
    let mut kept = 0usize;
    for it in &items {
        match canonical_track(&it["track"]) {
            Some(u) => {
                uris.push(u.to_url());
                sources.push(Some(
                    keep.then(|| it["track"]["id"].as_str())
                        .flatten()
                        .map(|tid| pm_pubky::ItemSource {
                            service: SOURCE_ID.into(),
                            uri: Some(format!("https://open.spotify.com/track/{tid}")),
                        })
                        .unwrap_or_else(|| pm_pubky::ItemSource {
                            service: "auto".into(),
                            uri: None,
                        }),
                ));
            }
            // A local file in the playlist (no Spotify id): kept as a search for its words. An
            // episode or anything else unnamed is left out (it isn't a recording to search for)
            None if it["track"]["is_local"].as_bool() != Some(true) => skipped += 1,
            None => match crate::activity::search_link(
                it["track"]["artists"][0]["name"].as_str(),
                it["track"]["name"].as_str(),
            ) {
                Some(link) => {
                    uris.push(link);
                    sources.push(None);
                    kept += 1;
                }
                None => skipped += 1,
            },
        }
    }
    if uris.is_empty() {
        return Err(ApiError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "none of the playlist's items could be identified",
        ));
    }
    let imported = uris.len() - kept;
    let Json(detail) = crate::playlists::create(
        State(s.clone()),
        Json(CreatePlaylist {
            name,
            description,
            image: None,
            uris,
            track_ids: Vec::new(),
            sources,
            ..Default::default()
        }),
    )
    .await?;
    Ok(Json(ImportReport {
        imported,
        skipped,
        kept,
        omitted: 0,
        playlist: Some(detail),
        ..Default::default()
    }))
}

// ---- versions ----

fn version(kind: &str, v: &Value) -> Option<Version> {
    let id = v["id"].as_str()?;
    Some(Version {
        page: None,
        source: SOURCE_ID.into(),
        id: format!("{kind}:{id}"),
        label: format!("Spotify · {}", v["name"].as_str().unwrap_or("")),
        url: spotify_url(kind, id),
        uri: None,
        ..Default::default()
    })
}

pub(crate) async fn album_versions(s: &NodeState, album: &pm_model::Album) -> Result<Vec<Version>, ApiError> {
    if !creds(s).configured() {
        return Ok(Vec::new());
    }
    let Some(upc) = album.upc.as_ref() else {
        return Ok(Vec::new());
    };
    let key = format!("spotify.version.album.{}", album.id.unwrap_or(0));
    if let Some(v) = crate::tidal::cache_get(s, &key) {
        return Ok(v);
    }
    let v = get_json(
        s,
        "/search",
        &[
            ("q", format!("upc:{upc}")),
            ("type", "album".into()),
            ("limit", "5".into()),
        ],
    )
    .await?;
    let out: Vec<Version> = v["albums"]["items"]
        .as_array()
        .map(|a| a.iter().filter_map(|x| version("album", x)).collect())
        .unwrap_or_default();
    crate::tidal::cache_put(s, &key, &out);
    Ok(out)
}

pub(crate) async fn track_versions(s: &NodeState, track: &pm_model::Track) -> Result<Vec<Version>, ApiError> {
    if !creds(s).configured() {
        return Ok(Vec::new());
    }
    let Some(isrc) = track.isrc.as_ref() else {
        return Ok(Vec::new());
    };
    isrc_versions(s, &isrc.to_string()).await
}

/// Spotify tracks with this ISRC (cached per ISRC and person: what is listed depends on the account).
pub(crate) async fn isrc_versions(s: &NodeState, isrc: &str) -> Result<Vec<Version>, ApiError> {
    if !creds(s).configured() {
        return Ok(Vec::new());
    }
    let key = format!("spotify.version.isrc.{}.{isrc}", crate::accounts::asking().tag());
    if let Some(v) = crate::tidal::cache_get(s, &key) {
        return Ok(v);
    }
    let v = get_json(
        s,
        "/search",
        &[
            ("q", format!("isrc:{isrc}")),
            ("type", "track".into()),
            ("limit", "5".into()),
        ],
    )
    .await?;
    let out: Vec<Version> = v["tracks"]["items"]
        .as_array()
        .map(|a| a.iter().filter_map(|x| version("track", x)).collect())
        .unwrap_or_default();
    crate::tidal::cache_put(s, &key, &out);
    Ok(out)
}

// ---- Spotify Connect ----

/// `GET /v1/sources/spotify/devices`: the caller's own Spotify Connect devices. Always their own
/// account, also when they play through the node's sign-ins (accounts::SourcePolicy): devices are
/// personal, and the node's owner's phone is never listed or started for a listener.
pub(crate) async fn devices(s: State<Arc<NodeState>>) -> ApiResult<Vec<SpotifyDevice>> {
    let own = crate::accounts::asking().own();
    crate::accounts::ASKING.scope(own, devices_for(s)).await
}

async fn devices_for(State(s): State<Arc<NodeState>>) -> ApiResult<Vec<SpotifyDevice>> {
    need_user(&s)?;
    let v = get_json(&s, "/me/player/devices", &[]).await?;
    let d: Vec<SpotifyDevice> = serde_json::from_value(v["devices"].clone()).unwrap_or_default();
    Ok(Json(d))
}

/// `POST /v1/sources/spotify/play {uris, device_id?}`: start playback on a
/// device (the active one when none is given). Premium only, per Spotify. With the caller's own
/// account, as [`devices`].
pub(crate) async fn play(s: State<Arc<NodeState>>, req: Json<PlayOnSpotify>) -> ApiResult<serde_json::Value> {
    let own = crate::accounts::asking().own();
    crate::accounts::ASKING.scope(own, play_for(s, req)).await
}

async fn play_for(
    State(s): State<Arc<NodeState>>,
    Json(req): Json<PlayOnSpotify>,
) -> ApiResult<serde_json::Value> {
    need_user(&s)?;
    let token = user_token(&s, &crate::accounts::asking()).await?.ok_or_else(|| {
        ApiError::new(
            StatusCode::PRECONDITION_FAILED,
            "Spotify session expired; sign in again",
        )
    })?;
    let mut uris = Vec::new();
    let mut context: Option<String> = None;
    for u in &req.uris {
        if let Some(id) = u.strip_prefix("spotify:track:") {
            uris.push(format!("spotify:track:{}", valid_id(id)?));
        } else if let Some(id) = u.strip_prefix("track:") {
            uris.push(format!("spotify:track:{}", valid_id(id)?));
        } else if let Some(id) = u
            .strip_prefix("album:")
            .or_else(|| u.strip_prefix("spotify:album:"))
        {
            context = Some(format!("spotify:album:{}", valid_id(id)?));
        } else {
            return Err(ApiError::bad_request(format!(
                "{u} is not a Spotify track or album"
            )));
        }
    }
    if uris.is_empty() && context.is_none() {
        return Err(ApiError::bad_request("uris is required"));
    }
    let body = match context {
        Some(c) => serde_json::json!({ "context_uri": c }),
        None => serde_json::json!({ "uris": uris }),
    };
    let mut url = format!("{}/me/player/play", api_base(&s));
    if let Some(d) = req.device_id.as_deref().filter(|d| !d.is_empty()) {
        url = format!("{url}?device_id={}", urlencoding(d));
    }
    let resp = s
        .http_client()
        .put(&url)
        .bearer_auth(&token)
        .json(&body)
        .send()
        .await
        .map_err(upstream)?;
    let status = resp.status();
    if !status.is_success() {
        let hint = if status == StatusCode::NOT_FOUND {
            " (no active Spotify device: open Spotify on a device first, or pass device_id)"
        } else if status == StatusCode::FORBIDDEN {
            " (Spotify Connect playback needs Premium)"
        } else {
            ""
        };
        let text = crate::capped::lossy_text(resp, crate::capped::SMALL_JSON_MAX, false)
            .await
            .map_err(|e| upstream(format!("play answered {status}: {e}{hint}")))?;
        let msg = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|v| v["error"]["message"].as_str().map(str::to_string))
            .unwrap_or(text);
        return Err(upstream(format!("play answered {status}: {msg}{hint}")));
    }
    Ok(Json(serde_json::json!({ "ok": true })))
}

// ---- one Sign in, the ways side by side (STEWARD-CREDENTIALS-REUSE.md step 3) ----

pub(crate) const WAY_APP: &str = "app";
pub(crate) const WAY_LIBRESPOT: &str = "librespot";
pub(crate) const WAY_LIBRESPOT_FILE: &str = "librespot-file";

/// Spotify's ways, for `crate::signin`: the official app (Connect control, library), and
/// librespot (playback into a zone), signed in from a Spotify app on the network or with a
/// credentials.json the person picks. Both can be in use at once.
pub(crate) struct SpotifySignIn;

#[async_trait::async_trait]
impl crate::signin::SignInSource for SpotifySignIn {
    fn describe(
        &self,
        s: &NodeState,
        who: &Who,
        headers: Option<&axum::http::HeaderMap>,
    ) -> crate::signin::SignIn {
        use crate::signin::{InUse, SignIn, Way, NOT_SIGNED_IN};
        let u = load_user(s, who);
        let (ls, chosen) = {
            let lib = s.library.lock().expect("library poisoned");
            (
                crate::librespot::load(&lib),
                crate::signin::chosen(&lib, who, SOURCE_ID),
            )
        };
        let configured = creds(s).configured();
        // librespot is one process with one account, the owner's
        let supported = cfg!(unix) && crate::librespot::binary().is_some() && who.is_owner();
        let ls_reason = (!supported).then(|| {
            if !who.is_owner() {
                "librespot on this node is the owner's.".to_string()
            } else if cfg!(unix) {
                "Install librespot first (the Spotify tab says how).".to_string()
            } else {
                "The node runs librespot on Linux and macOS only.".to_string()
            }
        });
        let ways = vec![
            Way {
                id: WAY_APP.into(),
                label: "Your own Spotify app".into(),
                note: format!(
                    "Official API: Connect control of your Spotify devices, your library and playlists{}. Spotify hands out no audio to other apps.",
                    if configured { "" } else { ". Set up a free developer app first (two minutes, below)" }
                ),
                action: if configured { "browser" } else { "setup" }.into(),
                recommended: true,
                advanced: false,
                // The app is the node's: a listener signs in once the owner has set one up
                available: configured || who.is_owner(),
                reason: (!configured && !who.is_owner())
                    .then(|| "The node's owner hasn't set up a Spotify app yet.".to_string()),
            },
            Way {
                id: WAY_LIBRESPOT.into(),
                label: "librespot, picked in a Spotify app on this network".into(),
                note: "Unofficial: librespot appears as a speaker in your Spotify apps; playing to it signs it in, and it plays into one of the node's zones. Spotify has not approved this and can stop it at any time.".into(),
                action: "setup".into(),
                recommended: false,
                advanced: false,
                available: supported,
                reason: ls_reason.clone(),
            },
            Way {
                id: WAY_LIBRESPOT_FILE.into(),
                label: "librespot with a credentials.json you pick".into(),
                note: "The credentials.json another librespot (spotifyd, raspotify, go-librespot) saved after its sign-in; the node never looks for it, you pick the file or paste it. Kept readable by the node only.".into(),
                action: "import".into(),
                recommended: false,
                advanced: false,
                available: supported,
                reason: ls_reason,
            },
        ];
        let creds_user = who
            .is_owner()
            .then(|| crate::librespot::credentials_user(s))
            .flatten();
        let app_in_use = || {
            u.as_ref().map(|u| InUse {
                way: WAY_APP.into(),
                label: "Your own Spotify app".into(),
                user: u.display_name.clone().or_else(|| u.user_id.clone()),
                expires_at: Some(u.expires_at),
                gives: Some(
                    match u.product.as_deref() {
                        Some("premium") => "Connect playback on your devices, your library",
                        Some(_) => "your library; Connect playback needs Premium",
                        None => "Connect control and your library",
                    }
                    .into(),
                ),
            })
        };
        let librespot_in_use = || {
            let user = creds_user.clone()?;
            let (way, label) = match ls.credentials_from.as_deref() {
                Some(_) => (WAY_LIBRESPOT_FILE, "librespot, from a credentials file"),
                None => (WAY_LIBRESPOT, "librespot, picked in a Spotify app"),
            };
            Some(InUse {
                way: way.into(),
                label: label.into(),
                user,
                expires_at: None,
                gives: Some(
                    if ls.enabled {
                        "playback into a zone"
                    } else {
                        "playback into a zone (librespot is off)"
                    }
                    .into(),
                ),
            })
        };
        let in_use = match chosen.as_deref() {
            Some(WAY_LIBRESPOT) | Some(WAY_LIBRESPOT_FILE) => librespot_in_use().or_else(app_in_use),
            _ => app_in_use().or_else(librespot_in_use),
        };
        let line = match &in_use {
            None => NOT_SIGNED_IN.to_string(),
            Some(x) => {
                let both = u.is_some() && creds_user.is_some();
                format!(
                    "{}{}{}",
                    x.label,
                    x.user.as_ref().map(|n| format!(" · {n}")).unwrap_or_default(),
                    if !both {
                        ""
                    } else if x.way == WAY_APP {
                        "; librespot signed in too"
                    } else {
                        "; the app signed in too"
                    }
                )
            }
        };
        SignIn {
            source: SOURCE_ID.into(),
            ways,
            chosen,
            in_use,
            line,
            imports: Vec::new(),
            places: if headers.is_some() && who.is_owner() {
                crate::imports::librespot_places_text()
            } else {
                Vec::new()
            },
            details: match headers {
                Some(h) => {
                    serde_json::json!({ "status": status_view(s, who, h), "librespot": { "enabled": ls.enabled, "supported": supported, "credentials_from": ls.credentials_from, "signed_in": creds_user.is_some(), "user": creds_user.clone().flatten() } })
                }
                None => serde_json::Value::Null,
            },
        }
    }

    fn way_chosen(&self, s: &Arc<NodeState>, who: &Who, way: &str) {
        if way == WAY_LIBRESPOT && who.is_owner() {
            crate::librespot::set_enabled_bg(s, true);
        }
    }

    fn sign_out_of(&self, s: &NodeState, who: &Who, way: &str) -> Result<(), ApiError> {
        match way {
            WAY_APP => store_user(s, who, None),
            _ if !who.is_owner() => Err(ApiError::new(
                StatusCode::FORBIDDEN,
                "librespot on this node is the owner's",
            )),
            _ => {
                let lib = s.library.lock().expect("library poisoned");
                let mut st = crate::librespot::load(&lib);
                st.credentials_from = None;
                st.enabled = false;
                crate::librespot::save(&lib, &st);
                drop(lib);
                #[cfg(not(test))]
                crate::librespot::stop();
                crate::imports::remove_private(&crate::librespot::credentials_path(s)).map_err(|_| {
                    ApiError::new(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "Could not remove the copied librespot credentials. Try signing out again",
                    )
                })?;
                Ok(())
            }
        }
    }

    async fn import(
        &self,
        s: &Arc<NodeState>,
        who: &Who,
        body: crate::signin::ImportBody,
    ) -> Result<&'static str, ApiError> {
        // A pasted credentials.json signs in the node's librespot, the owner's
        if !who.is_owner() {
            return Err(ApiError::new(
                StatusCode::FORBIDDEN,
                "librespot on this node is the owner's",
            ));
        }
        let Some(text) = body.text.as_deref().map(str::trim).filter(|t| !t.is_empty()) else {
            return Err(ApiError::bad_request(
                "Pick the credentials.json or paste it; the node does not look for it",
            ));
        };
        let c = crate::imports::parse_librespot_credentials(text)
            .map_err(|e| ApiError::bad_request(format!("Not usable: {e}")))?;
        #[cfg(not(test))]
        tokio::task::spawn_blocking(crate::librespot::stop)
            .await
            .map_err(|_| {
                ApiError::new(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Could not stop librespot to replace its sign-in",
                )
            })?;
        crate::imports::ensure_private_dir(&crate::librespot::dir_of(s))
            .and_then(|()| {
                crate::imports::write_private(&crate::librespot::credentials_path(s), c.json.as_bytes())
            })
            .map_err(|e| {
                ApiError::new(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("keeping the credentials: {e}"),
                )
            })?;
        {
            let lib = s.library.lock().expect("library poisoned");
            let mut st = crate::librespot::load(&lib);
            st.credentials_from = Some("file".into());
            crate::librespot::save(&lib, &st);
        }
        crate::librespot::set_enabled_bg(s, true);
        Ok(WAY_LIBRESPOT_FILE)
    }
}

#[cfg(test)]
mod refusal_tests {
    use super::*;

    /// Only a revoked sign-in counts as refused for good: a wrong app or a rate limit doesn't.
    #[test]
    fn only_a_revoked_renewal_is_refused_for_good() {
        let said = |status: u16, v: serde_json::Value| {
            upstream(token_refusal(reqwest::StatusCode::from_u16(status).unwrap(), &v))
        };
        let revoked = said(
            400,
            serde_json::json!({"error": "invalid_grant", "error_description": "Refresh token revoked"}),
        );
        assert!(
            revoked.message.contains("Refresh token revoked"),
            "{}",
            revoked.message
        );
        assert!(refused_for_good(&revoked));
        for (status, v) in [
            (
                400,
                serde_json::json!({"error": "invalid_client", "error_description": "Invalid client"}),
            ),
            (401, serde_json::json!({"error": "invalid_client"})),
            (429, serde_json::json!({})),
            (503, serde_json::json!({"error": "server_error"})),
        ] {
            assert!(!refused_for_good(&said(status, v.clone())), "{status} {v}");
        }
        assert!(!refused_for_good(&upstream("connection refused")));
    }

    async fn spotify_oversized_state(stated: bool) -> (tempfile::TempDir, Arc<NodeState>) {
        let base = crate::capped::test_http::serve(move |line| {
            let path = line.split_whitespace().nth(1).unwrap_or("");
            if path.starts_with("/api/token") {
                crate::capped::test_http::MockReply::Oversized {
                    status: "200 OK",
                    content_type: "application/json",
                    stated_len: stated,
                    prefix: br#"{"access_token":"a","expires_in":3600"#,
                    suffix: b"}",
                    total_len: crate::capped::SMALL_JSON_MAX + 1,
                }
            } else if path == "/me" {
                crate::capped::test_http::MockReply::Oversized {
                    status: "200 OK",
                    content_type: "application/json",
                    stated_len: stated,
                    prefix: br#"{"id":"u1""#,
                    suffix: b"}",
                    total_len: crate::capped::SMALL_JSON_MAX + 1,
                }
            } else if path.starts_with("/me/player/play") {
                crate::capped::test_http::MockReply::Oversized {
                    status: "503 Service Unavailable",
                    content_type: "application/json",
                    stated_len: stated,
                    prefix: br#"{"error":{"message":"huge"}"#,
                    suffix: b"}",
                    total_len: crate::capped::SMALL_JSON_MAX + 1,
                }
            } else {
                crate::capped::test_http::MockReply::Oversized {
                    status: "200 OK",
                    content_type: "application/json",
                    stated_len: stated,
                    prefix: br#"{"id":"1""#,
                    suffix: b"}",
                    total_len: crate::capped::SERVICE_JSON_MAX + 1,
                }
            }
        });
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        {
            let mut ep = s.spotify.write().unwrap();
            ep.api_base = base.clone();
            ep.accounts_base = base;
            ep.creds = SpotifyCredentials {
                client_id: "cid".into(),
                client_secret: "sec".into(),
            };
        }
        store_user(
            &s,
            &Who::Owner,
            Some(&UserSession {
                access_token: "tok".into(),
                refresh_token: None,
                expires_at: now_unix() + 3600,
                user_id: Some("u1".into()),
                display_name: None,
                country: None,
                product: None,
                scope: String::new(),
            }),
        )
        .unwrap();
        (dir, s)
    }

    async fn check_finish_me_oversized(stated: bool) {
        let base = crate::capped::test_http::serve(move |line| {
            let path = line.split_whitespace().nth(1).unwrap_or("");
            if path.starts_with("/api/token") {
                crate::capped::test_http::MockReply::Small(
                    "200 OK",
                    "application/json",
                    br#"{"access_token":"tok","expires_in":3600}"#.to_vec(),
                )
            } else {
                crate::capped::test_http::MockReply::Oversized {
                    status: "200 OK",
                    content_type: "application/json",
                    stated_len: stated,
                    prefix: br#"{"id":"u1""#,
                    suffix: b"}",
                    total_len: crate::capped::SMALL_JSON_MAX + 1,
                }
            }
        });
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        {
            let mut ep = s.spotify.write().unwrap();
            ep.api_base = base.clone();
            ep.accounts_base = base;
            ep.creds = SpotifyCredentials {
                client_id: "cid".into(),
                client_secret: "sec".into(),
            };
        }
        let nonce = format!("fin-{stated}");
        pending().lock().unwrap().insert(
            nonce.clone(),
            Pending {
                verifier: "v".into(),
                redirect: "http://127.0.0.1/cb".into(),
                who: Who::Owner,
                binding: None,
                started: std::time::Instant::now(),
            },
        );
        finish_login(
            &s,
            CallbackQuery {
                code: Some("c".into()),
                state: Some(nonce),
                error: None,
            },
            crate::accounts::LoginFinish::Pasted(Who::Owner),
        )
        .await
        .unwrap();
        assert_eq!(load_user(&s, &Who::Owner).unwrap().user_id, None);
    }

    #[tokio::test]
    async fn token_request_stated_oversized_is_refused() {
        let (_dir, s) = spotify_oversized_state(true).await;
        let e = token_request(&s, &[("grant_type", "client_credentials")])
            .await
            .unwrap_err();
        assert!(e.message.contains(&format!(
            "longer than {} KiB",
            crate::capped::SMALL_JSON_MAX >> 10
        )));
    }

    #[tokio::test]
    async fn token_request_unstated_oversized_is_refused() {
        let (_dir, s) = spotify_oversized_state(false).await;
        let e = token_request(&s, &[("grant_type", "client_credentials")])
            .await
            .unwrap_err();
        assert!(e.message.contains(&format!(
            "longer than {} KiB",
            crate::capped::SMALL_JSON_MAX >> 10
        )));
    }

    #[tokio::test]
    async fn account_of_token_stated_oversized_is_ignored() {
        let (_dir, s) = spotify_oversized_state(true).await;
        assert_eq!(account_of_token(&s, "tok").await, None);
    }

    #[tokio::test]
    async fn account_of_token_unstated_oversized_is_ignored() {
        let (_dir, s) = spotify_oversized_state(false).await;
        assert_eq!(account_of_token(&s, "tok").await, None);
    }

    #[tokio::test]
    async fn get_json_stated_oversized_is_refused() {
        let (_dir, s) = spotify_oversized_state(true).await;
        let e = crate::accounts::as_owner(get_json(&s, "/tracks/1", &[]))
            .await
            .unwrap_err();
        assert!(e.message.contains(&format!(
            "longer than {} KiB",
            crate::capped::SERVICE_JSON_MAX >> 10
        )));
    }

    #[tokio::test]
    async fn get_json_unstated_oversized_is_refused() {
        let (_dir, s) = spotify_oversized_state(false).await;
        let e = crate::accounts::as_owner(get_json(&s, "/tracks/1", &[]))
            .await
            .unwrap_err();
        assert!(e.message.contains(&format!(
            "longer than {} KiB",
            crate::capped::SERVICE_JSON_MAX >> 10
        )));
    }

    #[tokio::test]
    async fn finish_login_me_stated_oversized_is_ignored() {
        check_finish_me_oversized(true).await;
    }

    #[tokio::test]
    async fn finish_login_me_unstated_oversized_is_ignored() {
        check_finish_me_oversized(false).await;
    }

    #[tokio::test]
    async fn play_error_stated_oversized_is_refused() {
        let (_dir, s) = spotify_oversized_state(true).await;
        let e = crate::accounts::as_owner(play(
            State(s),
            Json(PlayOnSpotify {
                uris: vec!["spotify:track:track1".into()],
                device_id: None,
            }),
        ))
        .await
        .unwrap_err();
        assert!(e.message.contains(&format!(
            "longer than {} KiB",
            crate::capped::SMALL_JSON_MAX >> 10
        )));
    }

    #[tokio::test]
    async fn play_error_unstated_oversized_is_refused() {
        let (_dir, s) = spotify_oversized_state(false).await;
        let e = crate::accounts::as_owner(play(
            State(s),
            Json(PlayOnSpotify {
                uris: vec!["spotify:track:track1".into()],
                device_id: None,
            }),
        ))
        .await
        .unwrap_err();
        assert!(e.message.contains(&format!(
            "longer than {} KiB",
            crate::capped::SMALL_JSON_MAX >> 10
        )));
    }

    #[tokio::test]
    async fn normal_and_status_errors_stay_the_same() {
        use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
        let mode = Arc::new(AtomicUsize::new(0));
        let attempts = Arc::new(AtomicU32::new(0));
        let m = mode.clone();
        let a = attempts.clone();
        let base = crate::capped::test_http::serve(move |line| {
            let path = line.split_whitespace().nth(1).unwrap_or("");
            let cur = m.load(Ordering::SeqCst);
            if path == "/me" {
                return match cur {
                    0 => crate::capped::test_http::MockReply::Small(
                        "401 Unauthorized",
                        "text/plain",
                        Vec::new(),
                    ),
                    _ => crate::capped::test_http::MockReply::Small(
                        "200 OK",
                        "application/json",
                        br#"{"id":"u1"}"#.to_vec(),
                    ),
                };
            }
            if path.starts_with("/me/player/play") {
                return match cur {
                    0 => crate::capped::test_http::MockReply::Small(
                        "404 Not Found",
                        "application/json",
                        br#"{"error":{"message":"no device"}}"#.to_vec(),
                    ),
                    1 => crate::capped::test_http::MockReply::Small(
                        "403 Forbidden",
                        "application/json",
                        br#"{"error":{"message":"free"}}"#.to_vec(),
                    ),
                    _ => {
                        crate::capped::test_http::MockReply::Small("204 No Content", "text/plain", Vec::new())
                    }
                };
            }
            match cur {
                0 => crate::capped::test_http::MockReply::Small(
                    "401 Unauthorized",
                    "application/json",
                    br#"{"error":{"message":"bad tok"}}"#.to_vec(),
                ),
                1 => crate::capped::test_http::MockReply::Small("404 Not Found", "text/plain", Vec::new()),
                2 => {
                    if a.fetch_add(1, Ordering::SeqCst) == 0 {
                        crate::capped::test_http::MockReply::Raw(
                            "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 0\r\nContent-Length: 2\r\nConnection: close\r\n\r\n"
                                .into(),
                            b"{}".to_vec(),
                        )
                    } else {
                        crate::capped::test_http::MockReply::Small(
                            "200 OK",
                            "application/json",
                            br#"{"id":"1"}"#.to_vec(),
                        )
                    }
                }
                3 => crate::capped::test_http::MockReply::Raw(
                    "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 0\r\nContent-Length: 2\r\nConnection: close\r\n\r\n"
                        .into(),
                    b"{}".to_vec(),
                ),
                _ => crate::capped::test_http::MockReply::Small(
                    "503 Service Unavailable",
                    "text/plain",
                    b"down".to_vec(),
                ),
            }
        });
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        {
            let mut ep = s.spotify.write().unwrap();
            ep.api_base = base.clone();
            ep.accounts_base = base;
            ep.creds = SpotifyCredentials {
                client_id: "cid".into(),
                client_secret: "sec".into(),
            };
        }
        store_user(
            &s,
            &Who::Owner,
            Some(&UserSession {
                access_token: "tok".into(),
                refresh_token: None,
                expires_at: now_unix() + 3600,
                user_id: Some("u1".into()),
                display_name: None,
                country: None,
                product: None,
                scope: String::new(),
            }),
        )
        .unwrap();

        mode.store(0, Ordering::SeqCst);
        assert_eq!(account_of_token(&s, "tok").await, None);
        let e = crate::accounts::as_owner(get_json(&s, "/tracks/1", &[]))
            .await
            .unwrap_err();
        assert!(
            e.message.contains("401") && e.message.contains("bad tok"),
            "{}",
            e.message
        );
        let e = crate::accounts::as_owner(play(
            State(s.clone()),
            Json(PlayOnSpotify {
                uris: vec!["spotify:track:track1".into()],
                device_id: None,
            }),
        ))
        .await
        .unwrap_err();
        assert!(e.message.contains("no active Spotify device"), "{}", e.message);

        mode.store(1, Ordering::SeqCst);
        assert_eq!(account_of_token(&s, "tok").await.as_deref(), Some("u1"));
        let e = crate::accounts::as_owner(get_json(&s, "/tracks/1", &[]))
            .await
            .unwrap_err();
        assert_eq!(e.status, StatusCode::NOT_FOUND);
        let e = crate::accounts::as_owner(play(
            State(s.clone()),
            Json(PlayOnSpotify {
                uris: vec!["spotify:track:track1".into()],
                device_id: None,
            }),
        ))
        .await
        .unwrap_err();
        assert!(e.message.contains("needs Premium"), "{}", e.message);

        mode.store(2, Ordering::SeqCst);
        assert_eq!(
            crate::accounts::as_owner(get_json(&s, "/tracks/1", &[]))
                .await
                .unwrap()["id"],
            "1"
        );
        assert!(crate::accounts::as_owner(play(
            State(s.clone()),
            Json(PlayOnSpotify {
                uris: vec!["spotify:track:track1".into()],
                device_id: None,
            }),
        ))
        .await
        .is_ok());

        mode.store(3, Ordering::SeqCst);
        let e = crate::accounts::as_owner(get_json(&s, "/tracks/1", &[]))
            .await
            .unwrap_err();
        assert!(e.message.contains("429"), "{}", e.message);

        mode.store(4, Ordering::SeqCst);
        let e = crate::accounts::as_owner(get_json(&s, "/tracks/1", &[]))
            .await
            .unwrap_err();
        assert!(e.message.contains("503"), "{}", e.message);
    }
}
