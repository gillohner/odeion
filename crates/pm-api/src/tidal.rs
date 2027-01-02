//! TIDAL through the official TIDAL API (openapi.tidal.com/v2, JSON:API).
//! The developer app's client credentials search the catalogue; each person on
//! the node may sign in with OAuth 2 + PKCE (scopes incl. `playback`) so the node
//! can fetch stream manifests and their collection. Per-person tokens live in the
//! settings table of the node's own database.

use crate::accounts::Who;
use crate::state::NodeState;
use crate::streaming::StreamingService;
use crate::types::*;
use crate::{ApiError, ApiResult};
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Redirect, Response};
use axum::Json;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

pub const SOURCE_ID: &str = "tidal";
const USER_KEY: &str = "tidal.user";
const PLAYBACK_LIMIT_KEY: &str = "tidal.playback_limit";
/// Scopes requested at sign-in when the config names none. The app must have
/// every requested scope enabled in the TIDAL developer dashboard, or the
/// login page fails before showing anything.
pub const DEFAULT_SCOPES: &str =
    "user.read collection.read collection.write playlists.read playlists.write playback entitlements.read search.read";
const ACCEPT: &str = "application/vnd.api+json";

/// Developer app credentials from the node config.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TidalCredentials {
    pub client_id: String,
    pub client_secret: String,
    /// Space-separated OAuth scopes to request; empty = [`DEFAULT_SCOPES`].
    pub scopes: String,
}

impl TidalCredentials {
    /// An app to sign in with: the node's own, or the project's built-in one (no secret needed:
    /// PKCE).
    pub fn configured(&self) -> bool {
        !self.client_id.trim().is_empty()
    }

    /// The app's secret is on this node (the owner's own app): catalogue reads without a signed-in
    /// user (client credentials) need it.
    pub fn has_secret(&self) -> bool {
        !self.client_secret.trim().is_empty()
    }

    pub fn scopes(&self) -> String {
        let s = self.scopes.split_whitespace().collect::<Vec<_>>().join(" ");
        if s.is_empty() {
            DEFAULT_SCOPES.to_string()
        } else {
            s
        }
    }
}

/// Credentials plus the three origins TIDAL is reached at (tests point them
/// at a mock). Shared by the API handlers and the audio thread's resolver.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TidalEndpoints {
    pub creds: TidalCredentials,
    pub api_base: String,
    pub auth_base: String,
    pub login_base: String,
    /// TIDAL's private v1 API (full tracks, unofficial).
    pub v1_base: String,
    /// The browser sign-in's client for full tracks ("Sign in with TIDAL"): this build's, if it
    /// carries one (tests set their own).
    pub browser_client: Option<crate::tidal_unofficial::BrowserClient>,
}

impl Default for TidalEndpoints {
    fn default() -> Self {
        Self {
            creds: TidalCredentials::default(),
            api_base: "https://openapi.tidal.com/v2".into(),
            auth_base: "https://auth.tidal.com".into(),
            login_base: "https://login.tidal.com".into(),
            v1_base: "https://api.tidal.com/v1".into(),
            browser_client: crate::tidal_unofficial::BrowserClient::built_in(),
        }
    }
}

pub type SharedEndpoints = Arc<std::sync::RwLock<TidalEndpoints>>;

/// The signed-in user's tokens, stored as JSON under `tidal.user`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserSession {
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    /// Unix seconds.
    pub expires_at: i64,
    #[serde(default)]
    pub user_id: Option<String>,
    #[serde(default)]
    pub country: Option<String>,
    #[serde(default)]
    pub scope: String,
    /// Developer access tier TIDAL stamps into the token (`THIRD_PARTY`, `PARTNER`, …);
    /// the THIRD_PARTY tier gets 30 s previews instead of full tracks.
    #[serde(default)]
    pub access_tier: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TidalStatus {
    /// Client credentials are present in the node config.
    pub configured: bool,
    pub signed_in: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub country: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    /// Where TIDAL must be allowed to redirect to (register it on the developer app).
    pub redirect_uri: String,
    /// Scopes the sign-in asks for; every one must be enabled on the developer app.
    #[serde(default)]
    pub requested_scopes: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_tier: Option<String>,
    /// What the last stream manifest said when it was not a full track
    /// (e.g. `FULL_REQUIRES_HIGHER_ACCESS_TIER`): previews only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub playback_limit: Option<String>,
    /// The last sign-in's test of a code exchange without the client secret:
    /// `{outcome: accepted|refused, detail, at}`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_client: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoginUrl {
    pub url: String,
}

fn upstream(e: impl std::fmt::Display) -> ApiError {
    ApiError::new(StatusCode::BAD_GATEWAY, format!("tidal: {e}"))
}

fn now_unix() -> i64 {
    pm_library::db::now_unix()
}

pub(crate) fn endpoints(s: &NodeState) -> TidalEndpoints {
    s.tidal.read().expect("tidal endpoints").clone()
}

/// Whether the node can stream TIDAL now: credentials and a user session.
pub(crate) fn connected(s: &NodeState) -> bool {
    creds(s).configured() && load_user(s, &crate::accounts::asking()).is_some()
}

/// The public client id the node's TIDAL sign-in is made with (`vault_cache`).
pub(crate) fn app_id(s: &NodeState) -> Option<String> {
    Some(creds(s).client_id).filter(|c| !c.trim().is_empty())
}

fn creds(s: &NodeState) -> TidalCredentials {
    endpoints(s).creds
}

pub(crate) fn is_configured(s: &NodeState) -> bool {
    creds(s).configured()
}

fn can_use_v2(s: &NodeState) -> bool {
    let c = creds(s);
    c.configured() && (c.has_secret() || load_user(s, &crate::accounts::asking()).is_some())
}

async fn unofficial_v1(s: &NodeState) -> Option<(String, pm_sources::tidal::full::Session)> {
    if can_use_v2(s) {
        return None;
    }
    let sess = crate::tidal_unofficial::session_of(s, &crate::accounts::asking()).await?;
    Some((endpoints(s).v1_base, sess))
}

fn api_base(s: &NodeState) -> String {
    endpoints(s).api_base.trim_end_matches('/').to_string()
}

fn auth_base(s: &NodeState) -> String {
    endpoints(s).auth_base.trim_end_matches('/').to_string()
}

fn login_base(s: &NodeState) -> String {
    endpoints(s).login_base.trim_end_matches('/').to_string()
}

/// The node's address as the browser sees it: `public_url` when the owner set a real
/// address, else the origin of this request (reverse proxies set
/// `X-Forwarded-Proto` / `X-Forwarded-Host`; plain access has `Host`). A `public_url` the node
/// guessed for speakers (its LAN address) is not what a browser on `localhost`, behind a proxy
/// or a `.local` name used, and sign-in providers check the redirect exactly.
fn valid_authority(raw: &str) -> Option<&str> {
    if raw.is_empty() || raw.contains(['/', '?', '#', '@', '\\']) || raw.chars().any(char::is_whitespace) {
        return None;
    }
    let u = url::Url::parse(&format!("http://{raw}")).ok()?;
    (u.username().is_empty() && u.password().is_none() && u.path() == "/" && u.host_str().is_some())
        .then_some(raw)
}

pub(crate) fn external_base(s: &NodeState, headers: &axum::http::HeaderMap) -> String {
    let configured = s.public_url.trim_end_matches('/');
    let unusable = s.public_url_guessed()
        || configured.is_empty()
        || ["0.0.0.0", "127.0.0.1", "localhost", "[::]"]
            .iter()
            .any(|h| configured.contains(h));
    if !unusable {
        return configured.to_string();
    }
    let h = |n: &str| {
        headers
            .get(n)
            .and_then(|v| v.to_str().ok())
            .map(|v| v.split(',').next().unwrap_or("").trim().to_string())
            .filter(|v| !v.is_empty())
    };
    let host = h("x-forwarded-host")
        .filter(|v| valid_authority(v).is_some())
        .or_else(|| h("host").filter(|v| valid_authority(v).is_some()));
    match host {
        Some(host) => {
            let proto = match h("x-forwarded-proto").as_deref() {
                Some(p) if p.eq_ignore_ascii_case("https") => "https",
                _ => "http",
            };
            format!("{proto}://{host}")
        }
        None => configured.to_string(),
    }
}

/// Whether the sign-in returns through the return page (no secret here for the app).
pub(crate) fn through_return_page(s: &NodeState) -> bool {
    !creds(s).has_secret()
}

/// The node's own callback.
fn callback_uri(s: &NodeState, headers: &axum::http::HeaderMap) -> String {
    format!("{}/tidal/callback", external_base(s, headers))
}

/// The redirect URI the app lists: the node's callback for an app with its secret here, else
/// (the project's built-in app, or any app without its secret) the return page.
pub(crate) fn redirect_uri(s: &NodeState, headers: &axum::http::HeaderMap) -> String {
    if creds(s).has_secret() {
        callback_uri(s, headers)
    } else {
        s.return_page()
    }
}

// ---- tokens ----

/// Pending sign-ins: OAuth `state` → (PKCE verifier, redirect URI used).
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

/// The app's own token (client credentials), cached until shortly before it expires.
/// The app token, with the app (`auth_base client_id`) it belongs to: another app (or another
/// node in the same process, as in tests) never gets this one.
#[allow(clippy::type_complexity)]
fn app_token_cache() -> &'static Mutex<Option<(String, String, i64)>> {
    static T: std::sync::OnceLock<Mutex<Option<(String, String, i64)>>> = std::sync::OnceLock::new();
    T.get_or_init(|| Mutex::new(None))
}

fn app_of_token(s: &NodeState) -> String {
    format!("{} {}", auth_base(s), creds(s).client_id)
}

async fn token_request(s: &NodeState, form: &[(&str, &str)]) -> Result<Value, ApiError> {
    let c = creds(s);
    if !c.configured() {
        return Err(ApiError::new(
            StatusCode::PRECONDITION_FAILED,
            "TIDAL is not set up on this node",
        ));
    }
    // Built before any await: the serializer is not Send.
    let body: String = {
        let mut ser = url::form_urlencoded::Serializer::new(String::new());
        for (k, v) in form {
            ser.append_pair(k, v);
        }
        ser.finish()
    };
    let mut req = s
        .http_client()
        .post(format!("{}/v1/oauth2/token", auth_base(s)))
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
        return Err(upstream(format!(
            "token endpoint answered {status}: {}",
            v["error_description"]
                .as_str()
                .or(v["error"].as_str())
                .unwrap_or("")
        )));
    }
    Ok(v)
}

/// What TIDAL answered to a code exchange without the client secret (a public client with PKCE),
/// kept in the settings: the test that decides whether the project's app can be shared without
/// shipping its secret (STEWARD-SHARED-APPS.md).
pub const PUBLIC_CLIENT_KEY: &str = "tidal.public_client_probe";

/// The same token call as a public client: the client id in the form, no secret anywhere.
/// `Err((status, TIDAL's answer))` when refused.
async fn token_request_public(s: &NodeState, form: &[(&str, &str)]) -> Result<Value, (u16, String)> {
    let body: String = {
        let mut ser = url::form_urlencoded::Serializer::new(String::new());
        for (k, v) in form {
            ser.append_pair(k, v);
        }
        ser.finish()
    };
    let resp = s
        .http_client()
        .post(format!("{}/v1/oauth2/token", auth_base(s)))
        .header(reqwest::header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .await
        .map_err(|e| (0, e.to_string()))?;
    let status = resp.status();
    let text = match crate::capped::lossy_text(resp, crate::capped::SMALL_JSON_MAX, status.is_success()).await
    {
        Ok(t) => t,
        Err(e) => return Err((status.as_u16(), e.to_string())),
    };
    if status.is_success() {
        serde_json::from_str(&text).map_err(|e| (status.as_u16(), e.to_string()))
    } else {
        Err((status.as_u16(), text.chars().take(400).collect()))
    }
}

async fn app_token(s: &NodeState) -> Result<String, ApiError> {
    let app = app_of_token(s);
    if let Some((for_app, t, exp)) = app_token_cache().lock().expect("app token").clone() {
        if for_app == app && exp - now_unix() > 60 {
            return Ok(t);
        }
    }
    if !creds(s).has_secret() {
        // TIDAL refuses client credentials without the secret ("Invalid client credentials"),
        // and the project's secret never ships: the catalogue opens once you sign in
        return Err(ApiError::new(
            StatusCode::PRECONDITION_FAILED,
            "Sign in to TIDAL on this node to search and play it",
        ));
    }
    let v = token_request(s, &[("grant_type", "client_credentials")]).await?;
    let token = v["access_token"]
        .as_str()
        .ok_or_else(|| upstream("no access_token in the token reply"))?
        .to_string();
    let expires_at = now_unix() + v["expires_in"].as_i64().unwrap_or(3600);
    *app_token_cache().lock().expect("app token") = Some((app, token.clone(), expires_at));
    Ok(token)
}

/// This person's official sign-in.
fn load_user_from(lib: &pm_library::Library, who: &Who) -> Option<UserSession> {
    let mut u: UserSession = who
        .get(lib, USER_KEY)
        .and_then(|j| serde_json::from_str(&j).ok())?;
    // Sessions stored before these fields existed: fill them from the token's claims.
    if u.country.is_none() || u.access_tier.is_none() {
        let claims = jwt_claims(&u.access_token);
        if u.country.is_none() {
            u.country = claims["cc"].as_str().map(str::to_string);
        }
        if u.access_tier.is_none() {
            u.access_tier = claims["at"].as_str().map(str::to_string);
        }
    }
    Some(u)
}

pub(crate) fn load_user(s: &NodeState, who: &Who) -> Option<UserSession> {
    load_user_from(&s.library.lock().expect("library poisoned"), who)
}

/// Stable short tag identifying `who`'s active TIDAL session (for cache isolation).
pub(crate) fn account_tag(lib: &pm_library::Library, who: &Who) -> Option<String> {
    let mut h = blake3::Hasher::new();
    if let Some(u) = load_user_from(lib, who) {
        h.update(b"official|");
        h.update(u.user_id.as_deref().unwrap_or_default().as_bytes());
        h.update(b"|");
        h.update(u.access_token.as_bytes());
        return Some(h.finalize().to_hex()[..16].to_string());
    }
    let mode = crate::tidal_unofficial::load(lib, who);
    let sess = mode.session.filter(|s| mode.enabled && !s.unconfirmed)?;
    h.update(b"unofficial|");
    h.update(sess.user_id.as_deref().unwrap_or_default().as_bytes());
    h.update(b"|");
    h.update(sess.access_token.as_bytes());
    Some(h.finalize().to_hex()[..16].to_string())
}

fn store_user(s: &NodeState, who: &Who, u: Option<&UserSession>) -> Result<(), ApiError> {
    let raw = u.map(|u| serde_json::to_string(u).expect("session serializes"));
    who.put(
        &s.library.lock().expect("library poisoned"),
        USER_KEY,
        raw.as_deref(),
    )
}

/// The claims of the access token (a JWT): `uid`, `cc` (country), `at` (access tier).
pub(crate) fn jwt_claims(access_token: &str) -> Value {
    access_token
        .split('.')
        .nth(1)
        .and_then(|p| base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(p).ok())
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or(Value::Null)
}

/// The user's id from the token reply, or from the JWT's `uid` claim.
fn user_id_from(v: &Value, access_token: &str) -> Option<String> {
    if let Some(id) = v["user_id"].as_i64() {
        return Some(id.to_string());
    }
    if let Some(id) = v["user_id"].as_str() {
        return Some(id.to_string());
    }
    let claims = jwt_claims(access_token);
    claims["uid"]
        .as_i64()
        .map(|i| i.to_string())
        .or_else(|| claims["uid"].as_str().map(str::to_string))
}

fn session_from(v: &Value, previous: Option<&UserSession>) -> Result<UserSession, ApiError> {
    let access_token = v["access_token"]
        .as_str()
        .ok_or_else(|| upstream("no access_token in the token reply"))?
        .to_string();
    let claims = jwt_claims(&access_token);
    Ok(UserSession {
        access_tier: claims["at"]
            .as_str()
            .map(str::to_string)
            .or_else(|| previous.and_then(|p| p.access_tier.clone())),
        user_id: user_id_from(v, &access_token).or_else(|| previous.and_then(|p| p.user_id.clone())),
        refresh_token: v["refresh_token"]
            .as_str()
            .map(str::to_string)
            .or_else(|| previous.and_then(|p| p.refresh_token.clone())),
        expires_at: now_unix() + v["expires_in"].as_i64().unwrap_or(3600),
        country: claims["cc"]
            .as_str()
            .map(str::to_string)
            .or_else(|| previous.and_then(|p| p.country.clone())),
        scope: v["scope"]
            .as_str()
            .map(str::to_string)
            .unwrap_or_else(|| previous.map(|p| p.scope.clone()).unwrap_or_default()),
        access_token,
    })
}

/// This person's access token, refreshed when it is about to expire.
pub(crate) async fn user_token(s: &NodeState, who: &Who) -> Result<Option<String>, ApiError> {
    let Some(u) = load_user(s, who) else {
        return Ok(None);
    };
    if u.expires_at - now_unix() > 60 {
        return Ok(Some(u.access_token));
    }
    let Some(refresh) = u.refresh_token.clone() else {
        store_user(s, who, None)?;
        return Ok(None);
    };
    let key = who.setting(USER_KEY).expect("a person with a sign-in");
    let c = creds(s);
    let form = [
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh.as_str()),
        ("client_id", c.client_id.as_str()),
    ];
    // A public client first (what TIDAL answers is recorded), the secret only when refused
    let v = match token_request_public(s, &form).await {
        Ok(v) => {
            record_refresh_probe(s, "accepted", "a refresh worked without the client secret");
            v
        }
        Err((status, answer)) if c.has_secret() => {
            record_refresh_probe(s, "refused", &format!("{status}: {answer}"));
            token_request(s, &form).await?
        }
        Err((status, answer)) => {
            record_refresh_probe(s, "refused", &format!("{status}: {answer}"));
            return Err(upstream(format!(
                "TIDAL refused to renew the sign-in ({status}): {answer}"
            )));
        }
    };
    let fresh = session_from(&v, Some(&u))?;
    // Only over the session this refresh started from (the vault may have changed it meanwhile)
    let lib = s.library.lock().expect("library poisoned");
    let still =
        |cur: &str| serde_json::from_str::<UserSession>(cur).is_ok_and(|c| c.access_token == u.access_token);
    let raw = serde_json::to_string(&fresh).expect("session serializes");
    if !crate::vault_cache::store_refreshed(&lib, &key, still, &raw) {
        // Use what is there now, if anything
        return Ok(lib
            .get_setting(&key)?
            .and_then(|v| serde_json::from_str::<UserSession>(&v).ok())
            .map(|c| c.access_token));
    }
    Ok(Some(fresh.access_token))
}

/// The asking person's token when they are signed in, else the app's (never someone else's).
async fn bearer(s: &NodeState) -> Result<String, ApiError> {
    match user_token(s, &crate::accounts::asking()).await? {
        Some(t) => Ok(t),
        None => app_token(s).await,
    }
}

pub(crate) fn country(s: &NodeState) -> String {
    load_user(s, &crate::accounts::asking())
        .and_then(|u| u.country)
        .unwrap_or_else(|| "US".to_string())
}

/// GET a v2 path (or an absolute `links.next` URL) as JSON:API.
/// A whole URL is followed only on the API's own origin (the token goes with it).
pub(crate) async fn get_json(s: &NodeState, path: &str, query: &[(&str, String)]) -> Result<Value, ApiError> {
    let url = crate::sources::api_url(&api_base(s), path).map_err(upstream)?;
    let token = bearer(s).await?;
    let q: Vec<(&str, &str)> = query.iter().map(|(k, v)| (*k, v.as_str())).collect();
    for attempt in 0..3 {
        let mut req = s
            .http_client()
            .get(&url)
            .bearer_auth(&token)
            .header(reqwest::header::ACCEPT, ACCEPT);
        if !q.is_empty() {
            req = req.query(&q);
        }
        let resp = req.send().await.map_err(upstream)?;
        let status = resp.status();
        if status == StatusCode::NOT_FOUND {
            return Err(ApiError::not_found(format!("tidal: nothing at {path}")));
        }
        if status == StatusCode::TOO_MANY_REQUESTS && attempt < 2 {
            let wait = resp
                .headers()
                .get(reqwest::header::RETRY_AFTER)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(1 + attempt)
                // Never a long wait inside a request (an artist's catalogue makes dozens of calls)
                .min(5);
            tracing::info!(%url, wait, "TIDAL rate limit: waiting before the retry");
            tokio::time::sleep(std::time::Duration::from_secs(wait)).await;
            continue;
        }
        let text = crate::capped::text(resp, crate::capped::SERVICE_JSON_MAX)
            .await
            .map_err(upstream)?;
        let v: Value = match serde_json::from_str(&text) {
            Ok(v) => v,
            Err(e) => {
                return Err(upstream(format!(
                    "{path} answered {status} with a body that is not JSON ({e}): {}",
                    text.chars().take(160).collect::<String>()
                )))
            }
        };
        if !status.is_success() {
            let detail = v["errors"][0]["detail"]
                .as_str()
                .or(v["errors"][0]["code"].as_str())
                .unwrap_or("");
            return Err(upstream(format!("{path} answered {status}: {detail}")));
        }
        return Ok(v);
    }
    Err(upstream(format!("{path}: rate limited")))
}

// ---- JSON:API helpers ----

pub(crate) type Included<'a> = HashMap<(String, String), &'a Value>;

pub(crate) fn included(v: &Value) -> Included<'_> {
    v["included"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|i| {
                    Some((
                        (i["type"].as_str()?.to_string(), i["id"].as_str()?.to_string()),
                        i,
                    ))
                })
                .collect()
        })
        .unwrap_or_default()
}

fn rel_ids(res: &Value, name: &str) -> Vec<(String, Value)> {
    res["relationships"][name]["data"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|d| Some((d["id"].as_str()?.to_string(), d["meta"].clone())))
                .collect()
        })
        .unwrap_or_default()
}

fn names(inc: &Included<'_>, res: &Value, rel: &str, kind: &str) -> Vec<String> {
    rel_ids(res, rel)
        .into_iter()
        .filter_map(|(id, _)| inc.get(&(kind.to_string(), id)))
        .filter_map(|r| r["attributes"]["name"].as_str().map(str::to_string))
        .collect()
}

/// `PT4M32S` → milliseconds.
pub(crate) fn duration_ms(iso: &str) -> Option<u64> {
    let rest = iso.strip_prefix("PT")?;
    let mut ms = 0u64;
    let mut num = String::new();
    for ch in rest.chars() {
        if ch.is_ascii_digit() || ch == '.' {
            num.push(ch);
            continue;
        }
        let n: f64 = num.parse().ok()?;
        num.clear();
        ms += match ch {
            'H' => (n * 3_600_000.0) as u64,
            'M' => (n * 60_000.0) as u64,
            'S' => (n * 1000.0) as u64,
            _ => return None,
        };
    }
    Some(ms)
}

fn year_of(date: Option<&str>) -> Option<i32> {
    date.and_then(|d| d.get(..4)).and_then(|y| y.parse().ok())
}

/// The artwork file closest to 640 px wide.
pub(crate) fn artwork_url(inc: &Included<'_>, res: &Value) -> Option<String> {
    let (id, _) = rel_ids(res, "coverArt").into_iter().next()?;
    let art = inc.get(&("artworks".to_string(), id))?;
    let files = art["attributes"]["files"].as_array()?;
    files
        .iter()
        .filter_map(|f| {
            let w = f["meta"]["width"].as_i64().unwrap_or(0);
            Some((f["href"].as_str()?.to_string(), (w - 640).abs()))
        })
        .min_by_key(|(_, d)| *d)
        .map(|(href, _)| href)
}

fn format_label(res: &Value) -> String {
    let tags: Vec<&str> = res["attributes"]["mediaTags"]
        .as_array()
        .map(|a| a.iter().filter_map(|t| t.as_str()).collect())
        .unwrap_or_default();
    if tags.contains(&"HIRES_LOSSLESS") {
        "FLAC hi-res (TIDAL)".into()
    } else if tags.contains(&"LOSSLESS") {
        "FLAC 16/44.1 (TIDAL)".into()
    } else {
        "AAC (TIDAL)".into()
    }
}

pub(crate) fn track_uri(id: &str) -> String {
    format!("tidal:track:{id}")
}

fn tidal_url(kind: &str, id: &str) -> String {
    format!("https://tidal.com/browse/{kind}/{id}")
}

fn source_track(
    inc: &Included<'_>,
    t: &Value,
    track_no: Option<u32>,
    fallback_artist: Option<&str>,
) -> SourceTrack {
    let id = t["id"].as_str().unwrap_or("").to_string();
    let a = &t["attributes"];
    let artists = names(inc, t, "artists", "artists");
    let alb = rel_ids(t, "albums")
        .into_iter()
        .next()
        .and_then(|(aid, _)| inc.get(&("albums".to_string(), aid)).copied());
    SourceTrack {
        title: a["title"].as_str().unwrap_or("").to_string(),
        track_no,
        disc_no: None,
        duration_ms: a["duration"].as_str().and_then(duration_ms),
        format: format_label(t),
        url: track_uri(&id),
        artist: if artists.is_empty() {
            fallback_artist.map(str::to_string)
        } else {
            Some(artists.join(", "))
        },
        image: alb.and_then(|al| artwork_url(inc, al)),
        album: alb
            .and_then(|al| al["attributes"]["title"].as_str())
            .map(str::to_string),
        album_url: alb
            .and_then(|al| al["id"].as_str())
            .map(|aid| tidal_url("album", aid)),
    }
}

/// Tracks by id (≤ 20 per call) with their artists, albums, and album covers.
async fn tracks_by_ids(s: &NodeState, ids: &[String]) -> Result<Value, ApiError> {
    let mut q: Vec<(&str, String)> = vec![
        ("countryCode", country(s)),
        ("include", "artists".into()),
        ("include", "albums".into()),
        ("include", "albums.coverArt".into()),
    ];
    for id in ids.iter().take(20) {
        q.push(("filter[id]", id.clone()));
    }
    get_json(s, "/tracks", &q).await
}

pub struct Tidal;

#[async_trait::async_trait]
impl StreamingService for Tidal {
    fn id(&self) -> &'static str {
        SOURCE_ID
    }

    fn unified(&self, s: &NodeState) -> bool {
        // Without the app's secret, TIDAL's catalogue answers a signed-in user only
        can_use_v2(s)
    }

    fn features(&self) -> &'static [&'static str] {
        &["search", "play", "artists", "library", "playlists"]
    }

    fn info(&self, s: &NodeState) -> SourceInfo {
        // Either sign-in counts: the device way (or a sign-in imported from another app) plays
        // full tracks on its own, even on a build without the project's app
        let who = crate::accounts::asking();
        let status = if load_user(s, &who).is_some() || crate::tidal_unofficial::streams(s, &who) {
            "ready".to_string()
        } else if !creds(s).configured() {
            "not configured: this build has no built-in TIDAL app; add one in Settings › Music services › Advanced".to_string()
        } else {
            "needs sign-in".to_string()
        };
        SourceInfo {
            id: SOURCE_ID.into(),
            name: "TIDAL".into(),
            description:
                "Your TIDAL subscription through the official API: search, albums and your collection".into(),
            status,
        }
    }

    async fn search(&self, s: &NodeState, term: &str, limit: u32) -> Result<Vec<SourceHit>, ApiError> {
        let cc = country(s);
        let albums = get_json(
            s,
            "/searchResults",
            &[
                ("filter[query]", term.to_string()),
                ("countryCode", cc.clone()),
                ("include", "albums".into()),
            ],
        )
        .await?;
        let tracks = get_json(
            s,
            "/searchResults",
            &[
                ("filter[query]", term.to_string()),
                ("countryCode", cc),
                ("include", "tracks".into()),
            ],
        )
        .await?;
        let artists_page = get_json(
            s,
            "/searchResults",
            &[
                ("filter[query]", term.to_string()),
                ("countryCode", country(s)),
                ("include", "artists".into()),
            ],
        )
        .await?;
        let mut hits = Vec::new();
        let per_kind = (limit as usize).div_ceil(2).max(1);
        let artist_ids: Vec<String> = rel_ids(&artists_page["data"][0], "artists")
            .into_iter()
            .map(|(id, _)| id)
            .take(6)
            .collect();
        if !artist_ids.is_empty() {
            // TIDAL ranks related artists high; the one whose name matches the query goes first.
            let needle = term.trim().to_lowercase();
            let mut artists = artist_hits(s, &artist_ids).await?;
            artists.sort_by_key(|h| {
                let name = h.title.to_lowercase();
                if name == needle {
                    0
                } else if name.starts_with(&needle) || needle.starts_with(&name) {
                    1
                } else if name.contains(&needle) {
                    2
                } else {
                    3
                }
            });
            hits.extend(artists);
        }
        let album_ids: Vec<String> = rel_ids(&albums["data"][0], "albums")
            .into_iter()
            .map(|(id, _)| id)
            .take(per_kind.min(20))
            .collect();
        if !album_ids.is_empty() {
            // The search include carries bare albums; artists and art need one more call.
            let mut q: Vec<(&str, String)> = vec![
                ("countryCode", country(s)),
                ("include", "artists".into()),
                ("include", "coverArt".into()),
            ];
            for id in &album_ids {
                q.push(("filter[id]", id.clone()));
            }
            let detail = get_json(s, "/albums", &q).await?;
            let dinc = included(&detail);
            let by_id: HashMap<String, &Value> = detail["data"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|t| Some((t["id"].as_str()?.to_string(), t)))
                        .collect()
                })
                .unwrap_or_default();
            for id in album_ids {
                let Some(a) = by_id.get(&id) else {
                    continue;
                };
                let at = &a["attributes"];
                let artists = names(&dinc, a, "artists", "artists");
                hits.push(SourceHit {
                    id: format!("album:{id}"),
                    title: at["title"].as_str().unwrap_or("").to_string(),
                    creator: (!artists.is_empty()).then(|| artists.join(", ")),
                    year: year_of(at["releaseDate"].as_str()),
                    downloads: None,
                    image: artwork_url(&dinc, a),
                    kind: "album".into(),
                    duration_ms: None,
                    library_artist_id: None,
                    isrc: None,
                    upc: at["barcodeId"].as_str().map(str::to_string),
                    library_track_id: None,
                    library_album_id: None,
                    uri: None,
                    album: None,
                    album_url: None,
                    url: tidal_url("album", &id),
                });
            }
        }
        let track_ids: Vec<String> = rel_ids(&tracks["data"][0], "tracks")
            .into_iter()
            .map(|(id, _)| id)
            .take(per_kind.min(20))
            .collect();
        if !track_ids.is_empty() {
            let detail = tracks_by_ids(s, &track_ids).await?;
            let dinc = included(&detail);
            let by_id: HashMap<String, &Value> = detail["data"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|t| Some((t["id"].as_str()?.to_string(), t)))
                        .collect()
                })
                .unwrap_or_default();
            for id in track_ids {
                let Some(t) = by_id.get(&id) else { continue };
                let artists = names(&dinc, t, "artists", "artists");
                let album = rel_ids(t, "albums")
                    .into_iter()
                    .next()
                    .and_then(|(aid, _)| dinc.get(&("albums".to_string(), aid)).copied());
                hits.push(SourceHit {
                    id: format!("track:{id}"),
                    title: t["attributes"]["title"].as_str().unwrap_or("").to_string(),
                    creator: (!artists.is_empty()).then(|| artists.join(", ")),
                    year: album.and_then(|a| year_of(a["attributes"]["releaseDate"].as_str())),
                    downloads: None,
                    image: album.and_then(|a| artwork_url(&dinc, a)),
                    kind: "track".into(),
                    duration_ms: t["attributes"]["duration"].as_str().and_then(duration_ms),
                    library_artist_id: None,
                    isrc: t["attributes"]["isrc"].as_str().map(str::to_string),
                    upc: None,
                    library_track_id: None,
                    library_album_id: None,
                    uri: Some(track_uri(&id)),
                    album: album
                        .and_then(|a| a["attributes"]["title"].as_str())
                        .map(str::to_string),
                    album_url: album
                        .and_then(|a| a["id"].as_str())
                        .map(|aid| tidal_url("album", aid)),
                    url: tidal_url("track", &id),
                });
            }
        }
        Ok(hits)
    }

    async fn artist(&self, s: &NodeState, id: &str) -> Result<SourceArtist, ApiError> {
        if let Some((v1, sess)) = unofficial_v1(s).await {
            return pm_sources::tidal::catalog::artist(&s.http_client(), &v1, &sess, id)
                .await
                .map_err(Into::into);
        }
        let aid = id.strip_prefix("artist:").unwrap_or(id);
        if aid.is_empty() || !aid.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return Err(ApiError::bad_request("bad TIDAL artist id"));
        }
        let head = artist_hits(s, &[aid.to_string()]).await?;
        let Some(h) = head.into_iter().next() else {
            return Err(ApiError::not_found(format!("no TIDAL artist {aid}")));
        };
        let (albums, catalogue) = artist_catalogue(s, aid).await;
        Ok(SourceArtist {
            source: SOURCE_ID.into(),
            id: format!("artist:{aid}"),
            name: h.title,
            image: h.image,
            url: tidal_url("artist", aid),
            albums,
            catalogue: Some(catalogue),
            library_artist_id: None,
        })
    }

    async fn item(&self, s: &NodeState, id: &str) -> Result<SourceItem, ApiError> {
        if let Some(pid) = id.strip_prefix("playlist:") {
            return crate::service_library::tidal_playlist(s, pid).await;
        }
        if let Some((v1, sess)) = unofficial_v1(s).await {
            return pm_sources::tidal::catalog::item(&s.http_client(), &v1, &sess, id)
                .await
                .map_err(Into::into);
        }
        let cc = country(s);
        if let Some(tid) = id.strip_prefix("track:") {
            if tid.is_empty() || !tid.bytes().all(|b| b.is_ascii_alphanumeric()) {
                return Err(ApiError::bad_request("bad TIDAL track id"));
            }
            let v = get_json(
                s,
                &format!("/tracks/{tid}"),
                &[
                    ("countryCode", cc),
                    ("include", "artists".into()),
                    ("include", "albums".into()),
                    ("include", "albums.coverArt".into()),
                ],
            )
            .await?;
            let inc = included(&v);
            let t = &v["data"];
            let album = rel_ids(t, "albums")
                .into_iter()
                .next()
                .and_then(|(aid, _)| inc.get(&("albums".to_string(), aid)).copied());
            let track = source_track(&inc, t, Some(1), None);
            return Ok(SourceItem {
                source: SOURCE_ID.into(),
                id: id.to_string(),
                title: album
                    .and_then(|a| a["attributes"]["title"].as_str())
                    .unwrap_or(&track.title)
                    .to_string(),
                creator: track.artist.clone(),
                year: album.and_then(|a| year_of(a["attributes"]["releaseDate"].as_str())),
                // (the album it is from, as the full-tracks page says it: a download tags it so)
                description: album
                    .and_then(|a| a["attributes"]["title"].as_str())
                    .map(|t| format!("From {t}")),
                licence: None,
                image: album.and_then(|a| artwork_url(&inc, a)),
                url: tidal_url("track", tid),
                tracks: vec![track],
                library_album_id: None,
                ..Default::default()
            });
        }
        let Some(aid) = id.strip_prefix("album:") else {
            return Err(ApiError::bad_request(
                "TIDAL ids look like album:<id>, track:<id> or playlist:<id>",
            ));
        };
        if aid.is_empty() || !aid.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return Err(ApiError::bad_request("bad TIDAL album id"));
        }
        let v = get_json(
            s,
            &format!("/albums/{aid}"),
            &[
                ("countryCode", cc.clone()),
                ("include", "artists".into()),
                ("include", "coverArt".into()),
                ("include", "items".into()),
            ],
        )
        .await?;
        let inc = included(&v);
        let album = &v["data"];
        let artists = names(&inc, album, "artists", "artists");
        let creator = (!artists.is_empty()).then(|| artists.join(", "));
        let mut tracks = Vec::new();
        let mut items = rel_ids(album, "items");
        // Albums with more items than one page: follow the relationship's next link.
        let mut next = v["data"]["relationships"]["items"]["links"]["next"]
            .as_str()
            .map(str::to_string);
        let mut extra_inc = Vec::new();
        while let Some(n) = next.take() {
            let page = get_json(s, &n, &[("include", "items".into())]).await?;
            items.extend(
                page["data"]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(|d| Some((d["id"].as_str()?.to_string(), d["meta"].clone())))
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default(),
            );
            next = page["links"]["next"].as_str().map(str::to_string);
            extra_inc.push(page);
        }
        let mut all_inc: Included<'_> = inc.clone();
        for page in &extra_inc {
            all_inc.extend(included(page));
        }
        for (tid, meta) in items {
            let Some(t) = all_inc.get(&("tracks".to_string(), tid.clone())) else {
                continue;
            };
            let no = meta["trackNumber"].as_u64().map(|n| n as u32);
            let mut track = source_track(&all_inc, t, no, creator.as_deref());
            track.disc_no = meta["volumeNumber"].as_u64().map(|n| n as u32);
            tracks.push(track);
        }
        let library_album_id = album["attributes"]["barcodeId"]
            .as_str()
            .and_then(|u| pm_model::Upc::parse(u).ok())
            .and_then(|u| {
                s.library
                    .lock()
                    .expect("library poisoned")
                    .album_by_upc(&u)
                    .ok()
                    .flatten()
            })
            .and_then(|a| a.id);
        Ok(SourceItem {
            source: SOURCE_ID.into(),
            id: id.to_string(),
            title: album["attributes"]["title"].as_str().unwrap_or("").to_string(),
            creator,
            year: year_of(album["attributes"]["releaseDate"].as_str()),
            description: None,
            licence: album["attributes"]["copyright"]["text"]
                .as_str()
                .map(str::to_string),
            image: artwork_url(&inc, album),
            url: tidal_url("album", aid),
            tracks,
            library_album_id,
            ..Default::default()
        })
    }
}

// ---- sign-in ----

/// How long a started sign-in (TIDAL's, Spotify's) waits for its callback.
pub(crate) const SIGN_IN_FOR: std::time::Duration = std::time::Duration::from_secs(10 * 60);
/// The most sign-ins that wait at once, everyone's together.
pub(crate) const SIGN_IN_MAX: usize = 64;

/// Room for one more started sign-in in `pending`: those over [`SIGN_IN_FOR`] old go, then the
/// oldest while [`SIGN_IN_MAX`] wait.
pub(crate) fn make_room<T>(
    pending: &mut HashMap<String, T>,
    started: impl Fn(&T) -> std::time::Instant,
    now: std::time::Instant,
) {
    pending.retain(|_, p| now.saturating_duration_since(started(p)) < SIGN_IN_FOR);
    while pending.len() >= SIGN_IN_MAX {
        let Some(oldest) = pending
            .iter()
            .min_by_key(|(_, p)| started(p))
            .map(|(k, _)| k.clone())
        else {
            break;
        };
        pending.remove(&oldest);
    }
}

/// The most sign-ins one person has waiting at once.
pub(crate) const SIGN_IN_EACH: usize = 4;

/// Room for one more started sign-in of one person (`theirs`): while [`SIGN_IN_EACH`] of theirs
/// wait, their oldest goes. So the room [`make_room`] makes is never taken by one person alone.
pub(crate) fn make_room_of<T>(
    pending: &mut HashMap<String, T>,
    started: impl Fn(&T) -> std::time::Instant,
    theirs: impl Fn(&T) -> bool,
) {
    loop {
        let mine = pending.iter().filter(|(_, p)| theirs(p));
        if mine.clone().count() < SIGN_IN_EACH {
            break;
        }
        let Some(oldest) = mine.min_by_key(|(_, p)| started(p)).map(|(k, _)| k.clone()) else {
            break;
        };
        pending.remove(&oldest);
    }
}

pub(crate) fn random_urlsafe(bytes: usize) -> String {
    use rand::RngCore;
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(buf)
}

/// `GET /v1/sources/tidal/login`: the URL to open in a browser.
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
            "TIDAL is not set up on this node",
        ));
    }
    if !c.has_secret() {
        crate::project_apps::check_return_page(
            &s,
            &callback_uri(&s, &headers),
            "Use the code sign-in, or your own app with its secret.",
        )?;
    }
    use sha2::Digest;
    let verifier = random_urlsafe(48);
    let challenge =
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(sha2::Sha256::digest(verifier.as_bytes()));
    let nonce = random_urlsafe(24);
    // Without the secret (the project's app) the sign-in returns through the static page, which
    // forwards to the callback named in `state`; an app with its secret here comes straight back.
    // The verifier never leaves the node.
    let redirect = redirect_uri(&s, &headers);
    let state = if c.has_secret() {
        nonce.clone()
    } else {
        crate::project_apps::return_state(&nonce, &callback_uri(&s, &headers))
    };
    let binding = crate::accounts::login_binding("tidal", &who);
    {
        let now = std::time::Instant::now();
        let mut pending = pending().lock().expect("pending");
        make_room_of(&mut pending, |p| p.started, |p| p.who == who);
        make_room(&mut pending, |p| p.started, now);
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
    let mut url = url::Url::parse(&format!("{}/authorize", login_base(&s))).map_err(upstream)?;
    url.query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", &c.client_id)
        .append_pair("redirect_uri", &redirect)
        .append_pair("scope", &c.scopes())
        .append_pair("code_challenge_method", "S256")
        .append_pair("code_challenge", &challenge)
        .append_pair("state", &state);
    let mut resp = Json(LoginUrl { url: url.to_string() }).into_response();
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
    #[serde(default)]
    error_description: Option<String>,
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

/// `POST /v1/sources/tidal/callback {url}`: the fallback when the browser could not reach the
/// node's callback (a phone on another network, an app allowing only loopback redirects): the
/// user pastes the address the sign-in page sent them to, and the node finishes the sign-in from
/// its parameters as if the browser had arrived there.
pub(crate) async fn pasted_callback(
    State(s): State<Arc<NodeState>>,
    axum::Extension(caller): axum::Extension<crate::accounts::Caller>,
    headers: axum::http::HeaderMap,
    Json(body): Json<PastedCallback>,
) -> ApiResult<TidalStatus> {
    let q = callback_from_url(&body.url)?;
    let finish = crate::accounts::LoginFinish::Pasted(Who::of(&caller));
    finish_login(&s, q, finish).await?;
    Ok(Json(status_view(&s, &Who::of(&caller), &headers)))
}

/// `GET /tidal/callback?code&state`: finish the sign-in, then back to the web UI.
pub(crate) async fn callback(
    State(s): State<Arc<NodeState>>,
    Query(q): Query<CallbackQuery>,
    headers: axum::http::HeaderMap,
) -> Response {
    match finish_login(&s, q, crate::accounts::LoginFinish::Browser(headers)).await {
        Ok(()) => Redirect::to("/?tidal=signed_in").into_response(),
        Err(e) => {
            tracing::warn!("tidal sign-in failed: {}", e.message);
            let msg: String = url::form_urlencoded::byte_serialize(e.message.as_bytes()).collect();
            Redirect::to(&format!("/?tidal=error&detail={msg}")).into_response()
        }
    }
}

/// The same test for a refresh (a token renewal) without the secret.
pub const REFRESH_PROBE_KEY: &str = "tidal.public_refresh_probe";

fn record_refresh_probe(s: &NodeState, outcome: &str, detail: &str) {
    let v = serde_json::json!({ "outcome": outcome, "detail": detail, "at": now_unix() });
    let _ = s
        .library
        .lock()
        .expect("library poisoned")
        .set_setting(REFRESH_PROBE_KEY, &v.to_string());
    tracing::info!(outcome, detail, "TIDAL public-client refresh test");
}

fn record_public_probe(s: &NodeState, outcome: &str, detail: &str) {
    let v = serde_json::json!({ "outcome": outcome, "detail": detail, "at": now_unix() });
    let _ = s
        .library
        .lock()
        .expect("library poisoned")
        .set_setting(PUBLIC_CLIENT_KEY, &v.to_string());
    tracing::info!(outcome, detail, "TIDAL public-client test");
}

async fn finish_login(
    s: &NodeState,
    q: CallbackQuery,
    finish: crate::accounts::LoginFinish,
) -> Result<(), ApiError> {
    if let Some(err) = q.error {
        return Err(ApiError::bad_request(format!(
            "TIDAL refused the sign-in: {err} {}",
            q.error_description.unwrap_or_default()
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
        .filter(|p| p.started.elapsed() < SIGN_IN_FOR)
        .ok_or_else(|| ApiError::bad_request("unknown or expired sign-in state; start again"))?;
    crate::accounts::check_login("tidal", &who, binding.as_deref(), &finish)?;
    let c = creds(s);
    let form = [
        ("grant_type", "authorization_code"),
        ("code", code.as_str()),
        ("redirect_uri", redirect.as_str()),
        ("client_id", c.client_id.as_str()),
        ("code_verifier", verifier.as_str()),
    ];
    // First as a public client (PKCE, no secret); what TIDAL answers is recorded. Refused, the
    // same code goes again with the secret when this node has one.
    let v = match token_request_public(s, &form).await {
        Ok(v) => {
            record_public_probe(
                s,
                "accepted",
                "the code exchange worked without the client secret",
            );
            v
        }
        Err((status, answer)) => {
            tracing::warn!(status, %answer, "TIDAL refused the code exchange without the client secret");
            record_public_probe(s, "refused", &format!("{status}: {answer}"));
            if !c.has_secret() {
                return Err(upstream(format!(
                    "TIDAL refused the sign-in ({status}): {answer}"
                )));
            }
            token_request(s, &form).await?
        }
    };
    let mut session = session_from(&v, None)?;
    if let Some(uid) = session.user_id.clone() {
        // Country decides catalogue availability; best effort.
        let me = s
            .http_client()
            .get(format!("{}/users/{uid}", api_base(s)))
            .bearer_auth(&session.access_token)
            .header(reqwest::header::ACCEPT, ACCEPT)
            .send()
            .await;
        if let Ok(resp) = me {
            if let Ok(v) = crate::capped::json::<Value>(resp, crate::capped::SMALL_JSON_MAX).await {
                session.country = v["data"]["attributes"]["country"].as_str().map(str::to_string);
            }
        }
    }
    {
        // Stored and marked new under one guard: no vault pass sees one without the other (the
        // vault is the owner's)
        let lib = s.library.lock().expect("library poisoned");
        who.put(
            &lib,
            USER_KEY,
            Some(&serde_json::to_string(&session).expect("session serializes")),
        )?;
        if who.is_owner() {
            crate::vault_cache::new_sign_in(&lib, "tidal");
        }
    }
    tracing::info!(user = ?session.user_id, "TIDAL sign-in stored");
    Ok(())
}

pub(crate) fn status_view(s: &NodeState, who: &Who, headers: &axum::http::HeaderMap) -> TidalStatus {
    let u = load_user(s, who);
    // Read the settings first, one lock at a time (two locks in one expression deadlock)
    let (playback_limit, public_client) = {
        let lib = s.library.lock().expect("library poisoned");
        (
            who.get(&lib, PLAYBACK_LIMIT_KEY),
            lib.get_setting(PUBLIC_CLIENT_KEY)
                .ok()
                .flatten()
                .and_then(|v| serde_json::from_str(&v).ok()),
        )
    };
    TidalStatus {
        configured: creds(s).configured(),
        signed_in: u.is_some(),
        user_id: u.as_ref().and_then(|u| u.user_id.clone()),
        country: u.as_ref().and_then(|u| u.country.clone()),
        scope: u.as_ref().map(|u| u.scope.clone()),
        expires_at: u.as_ref().map(|u| u.expires_at),
        redirect_uri: redirect_uri(s, headers),
        requested_scopes: creds(s).scopes(),
        access_tier: u.as_ref().and_then(|u| u.access_tier.clone()),
        playback_limit,
        public_client,
    }
}

/// `GET /v1/sources/tidal/status`.
pub(crate) async fn status(
    State(s): State<Arc<NodeState>>,
    axum::Extension(caller): axum::Extension<crate::accounts::Caller>,
    headers: axum::http::HeaderMap,
) -> ApiResult<TidalStatus> {
    Ok(Json(status_view(&s, &Who::of(&caller), &headers)))
}

/// `DELETE /v1/sources/tidal/session`: forget the caller's tokens.
pub(crate) async fn logout(
    State(s): State<Arc<NodeState>>,
    axum::Extension(caller): axum::Extension<crate::accounts::Caller>,
    headers: axum::http::HeaderMap,
) -> ApiResult<TidalStatus> {
    let who = Who::of(&caller);
    store_user(&s, &who, None)?;
    clear_collection_cache(&s.library.lock().expect("library poisoned"), &who);
    crate::service_library::clear_saved_tracks_for(&s, &who, "tidal");
    Ok(Json(status_view(&s, &who, &headers)))
}

/// The node's TIDAL app changed (Settings › Service apps): everyone's sign-in with it and the
/// app's own token belonged to the old one.
pub(crate) fn app_changed(s: &NodeState) -> Result<(), ApiError> {
    crate::accounts::forget_everyones(&s.library.lock().expect("library poisoned"), USER_KEY)?;
    *app_token_cache().lock().expect("app token") = None;
    Ok(())
}

// ---- one Sign in, the ways side by side (STEWARD-CREDENTIALS-REUSE.md) ----

pub(crate) const WAY_BROWSER: &str = "browser";
pub(crate) const WAY_APP: &str = "app";
pub(crate) const WAY_IMPORT: &str = "import";
pub(crate) const WAY_DEVICE: &str = "device";
pub(crate) const WAY_OWN_DEVICE: &str = "own-device";
pub(crate) const WAY_PASTE: &str = "paste";

/// The official app's name by where it comes from: the project's built-in one or the node's own.
fn app_label(c: &TidalCredentials) -> &'static str {
    let project = crate::project_apps::tidal_client_id().is_some_and(|id| id == c.client_id);
    if project {
        "Odeion's app"
    } else {
        "Your own TIDAL app"
    }
}

/// The ways to sign in to TIDAL, which one is in use, and the overview line (owner, 2026-11-04):
/// first and Recommended "Sign in with TIDAL" (the browser sign-in, full tracks lossless and
/// hi-res), then the code sign-in (a fallback TIDAL may send AAC only), a sign-in found in another
/// app on this machine only when one is found, and under Advanced the official app, a device
/// client of your own and a pasted token. The two sessions (the official app's and the
/// full-tracks one) can both exist: the full-tracks one plays, the official one serves the
/// collection and playlist imports.
pub(crate) fn sign_in(
    s: &NodeState,
    who: &Who,
    headers: Option<&axum::http::HeaderMap>,
) -> crate::signin::SignIn {
    use crate::signin::{InUse, SignIn, Way, NOT_SIGNED_IN};
    let c = creds(s);
    // One lock, every read at once (two locks in one expression deadlock)
    let (user, mode, device_client, chosen, playback_limit) = {
        let lib = s.library.lock().expect("library poisoned");
        (
            load_user_from(&lib, who),
            crate::tidal_unofficial::load(&lib, who),
            crate::tidal_unofficial::client_of(&lib),
            crate::signin::chosen(&lib, who, SOURCE_ID),
            who.get(&lib, PLAYBACK_LIMIT_KEY),
        )
    };
    let app = app_label(&c);
    let browser = endpoints(s).browser_client.is_some();
    let own_client = device_client.as_ref().is_some_and(|d| d.from != "builtin");
    let device_label = if own_client {
        "Your own device client"
    } else {
        "Sign in with a code"
    };
    // Other apps' files are looked at for the tab, not for the overview line, and only for the
    // owner: they are on the owner's machine
    let found = if headers.is_some() && who.is_owner() {
        crate::imports::scan_tidal(crate::imports::Renewers::of(s))
    } else {
        Vec::new()
    };
    let usable: Vec<&crate::imports::Import> = found.iter().filter(|i| i.found.usable).collect();
    let import_note = if found.is_empty() {
        format!(
            "Nothing in the known places on this machine ({}). From another machine, pick the file or paste it below.",
            crate::imports::tidal_places_text()
                .iter()
                .map(|p| p.split(':').next().unwrap_or(p).to_string())
                .collect::<Vec<_>>()
                .join(", ")
        )
    } else {
        format!(
            "Found: {}. The other app's file is only read; the sign-in is kept here like the node's own.",
            found
                .iter()
                .map(|i| {
                    let f = &i.found;
                    match (&f.user, &f.reason) {
                        (_, Some(_)) => format!("{} (not usable)", f.app),
                        (Some(u), None) => format!("{} (user {u})", f.app),
                        (None, None) => f.app.clone(),
                    }
                })
                .collect::<Vec<_>>()
                .join(" · ")
        )
    };
    let signed_in_node = *who != Who::Nobody;
    let mut ways = vec![
        Way {
            id: WAY_BROWSER.into(),
            label: "Sign in with TIDAL".into(),
            note: "Full tracks, lossless and hi-res: sign in at TIDAL in a new tab, then paste the address of the page you land on. Unofficial: TIDAL has not approved this for other apps and can stop it at any time.".into(),
            action: "browser".into(),
            recommended: browser,
            advanced: false,
            available: browser && signed_in_node,
            reason: (!browser).then(|| crate::tidal_unofficial::NO_BROWSER_CLIENT.to_string()),
        },
        Way {
            id: WAY_DEVICE.into(),
            label: device_label.into(),
            note: if own_client {
                "Fallback, which TIDAL may send AAC only (lossy): a code you enter at link.tidal.com, with the device client set on this node.".into()
            } else {
                "Fallback, which TIDAL may send AAC only (lossy): a code you enter at link.tidal.com.".into()
            },
            action: "code".into(),
            recommended: false,
            advanced: false,
            available: device_client.is_some() && signed_in_node,
            reason: device_client.is_none().then(|| {
                if who.is_owner() {
                    "This build has no device client: add one under Advanced › Your own device client.".to_string()
                } else {
                    "The node's owner hasn't added a TIDAL device client yet.".to_string()
                }
            }),
        },
    ];
    // Only when something was found (also what isn't usable, which says why)
    if !found.is_empty() {
        ways.push(Way {
            id: WAY_IMPORT.into(),
            label: "A sign-in from another app on this machine".into(),
            note: import_note,
            action: "import".into(),
            recommended: false,
            advanced: false,
            available: !usable.is_empty(),
            reason: usable
                .is_empty()
                .then(|| "What was found is not usable; pick a newer file or paste one instead.".to_string()),
        });
    }
    ways.extend([
        Way {
            id: WAY_APP.into(),
            label: app.into(),
            note: "Official API, sign in at TIDAL in this browser: search, albums, your collection and playlists. TIDAL plays 30-second previews to apps on its third-party developer tier.".into(),
            action: "browser".into(),
            recommended: false,
            advanced: true,
            available: c.configured(),
            reason: (!c.configured()).then(|| {
                "This build has no built-in TIDAL app; add one in Settings › Music services › Advanced."
                    .to_string()
            }),
        },
        // The owner's device client: the code sign-in then uses it instead of the build's
        Way {
            id: WAY_OWN_DEVICE.into(),
            label: "Your own device client".into(),
            note: "A TIDAL device client id and secret you are allowed to use, for the code sign-in. It replaces the built-in one for everyone on this node.".into(),
            action: "setup".into(),
            recommended: false,
            advanced: true,
            available: who.is_owner(),
            reason: (!who.is_owner()).then(|| "The node's device client is the owner's.".to_string()),
        },
        Way {
            id: WAY_PASTE.into(),
            label: "Paste a token".into(),
            note: "Another app's token file (tidal-dl-ng, beets, tidal-dl, streamrip) or its contents, or a bare TIDAL access token (a refresh token on the next line keeps it alive). Nothing is shown again once saved.".into(),
            action: "paste".into(),
            recommended: false,
            advanced: true,
            available: true,
            reason: None,
        },
    ]);
    let previews = playback_limit.is_some()
        || user.as_ref().and_then(|u| u.access_tier.as_deref()) == Some("THIRD_PARTY");
    let device_session = mode.session.as_ref().filter(|_| mode.enabled);
    // An imported session is its own way, named after the app it came from
    let device_in_use = || {
        device_session.map(|d| {
            let (way, label) = match (d.from.as_deref(), d.client) {
                (Some("pasted"), _) => (WAY_PASTE, "Pasted token".to_string()),
                (Some(app), _) => (WAY_IMPORT, format!("{}'s sign-in", crate::imports::app_name(app))),
                (None, crate::tidal_unofficial::ClientKind::Pkce) => {
                    (WAY_BROWSER, "Sign in with TIDAL".to_string())
                }
                (None, crate::tidal_unofficial::ClientKind::Device) => (WAY_DEVICE, device_label.to_string()),
            };
            InUse {
                way: way.into(),
                label,
                user: (!d.unconfirmed).then(|| d.user_id.clone()).flatten(),
                expires_at: Some(d.expires_at),
                gives: Some(
                    if d.client == crate::tidal_unofficial::ClientKind::Pkce {
                        "full tracks, lossless"
                    } else {
                        "full tracks"
                    }
                    .into(),
                ),
            }
        })
    };
    let app_in_use = || {
        user.as_ref().map(|u| InUse {
            way: WAY_APP.into(),
            label: app.into(),
            user: u.user_id.clone(),
            expires_at: Some(u.expires_at),
            gives: Some(
                if previews {
                    "30-second previews, your collection"
                } else {
                    "the official API, your collection"
                }
                .into(),
            ),
        })
    };
    // The picked way's sign-in when it has one, else whichever exists (the device one streams)
    let in_use = match chosen.as_deref() {
        Some(WAY_APP) => app_in_use().or_else(device_in_use),
        _ => device_in_use().or_else(app_in_use),
    };
    let line = match &in_use {
        None => NOT_SIGNED_IN.to_string(),
        Some(u) if u.way != WAY_APP => format!(
            "{} · full tracks{}",
            u.label,
            if user.is_some() {
                format!("; collection through {app}")
            } else {
                String::new()
            }
        ),
        Some(u) => format!(
            "{} · {}",
            u.label,
            if previews { "previews" } else { "signed in" }
        ),
    };
    let details = match headers {
        Some(h) => serde_json::json!({
            "status": status_view(s, who, h),
            "unofficial": crate::tidal_unofficial::view(s, who),
        }),
        None => serde_json::Value::Null,
    };
    SignIn {
        source: SOURCE_ID.into(),
        ways,
        chosen,
        in_use,
        line,
        imports: found.into_iter().map(|i| i.found).collect(),
        places: if headers.is_some() {
            crate::imports::tidal_places_text()
        } else {
            Vec::new()
        },
        details,
    }
}

/// A sign-in from another app's file or a paste becomes the device-way session: full tracks,
/// kept like the node's own (`tidal.unofficial`, sealed in backups), renewed by the node where
/// the refresh token came from the client this build carries.
pub(crate) fn import_sign_in(
    s: &NodeState,
    who: &Who,
    session: crate::tidal_unofficial::Session,
) -> Result<(), ApiError> {
    crate::tidal_unofficial::update_signed_in(s, who, "tidal-full", |st| {
        // What the file said made it was for the import's check only
        st.session = Some(crate::tidal_unofficial::Session {
            named_client: None,
            ..session
        });
        st.login = None;
        st.enabled = true;
        st.health = None;
    })
}

/// A way was picked. The device way is what the Full tracks switch used to turn on; the app way
/// turns it off again (its session is kept until Sign out). Setting up your own client changes
/// nothing yet.
pub(crate) fn way_chosen(s: &NodeState, who: &Who, way: &str) {
    match way {
        WAY_BROWSER | WAY_DEVICE | WAY_IMPORT | WAY_PASTE => {
            crate::tidal_unofficial::update(s, who, |st| {
                st.enabled = true;
                st.health = None;
            });
        }
        WAY_APP => {
            crate::tidal_unofficial::update(s, who, |st| st.enabled = false);
        }
        _ => {}
    }
}

/// TIDAL's ways, for `crate::signin`.
pub(crate) struct TidalSignIn;

#[async_trait::async_trait]
impl crate::signin::SignInSource for TidalSignIn {
    fn describe(
        &self,
        s: &NodeState,
        who: &Who,
        headers: Option<&axum::http::HeaderMap>,
    ) -> crate::signin::SignIn {
        sign_in(s, who, headers)
    }

    fn way_chosen(&self, s: &Arc<NodeState>, who: &Who, way: &str) {
        way_chosen(s, who, way);
    }

    fn sign_out_of(&self, s: &NodeState, who: &Who, way: &str) -> Result<(), ApiError> {
        sign_out_of(s, who, way)
    }

    async fn import(
        &self,
        s: &Arc<NodeState>,
        who: &Who,
        body: crate::signin::ImportBody,
    ) -> Result<&'static str, ApiError> {
        let (imp, way) = match (body.text.as_deref().map(str::trim), body.id.as_deref()) {
            (Some(text), _) if !text.is_empty() => (
                crate::imports::pasted_tidal(text, crate::imports::Renewers::of(s))
                    .map_err(|e| ApiError::bad_request(format!("Not usable: {e}")))?,
                WAY_PASTE,
            ),
            (_, Some(id)) => {
                if !who.is_owner() {
                    return Err(crate::accounts::refused("other apps' files on this node"));
                }
                let imp = crate::imports::scan_tidal(crate::imports::Renewers::of(s))
                    .into_iter()
                    .find(|i| i.found.id == id)
                    .ok_or_else(|| ApiError::not_found(format!("nothing found for {id} on this machine")))?;
                if !imp.found.usable {
                    return Err(ApiError::bad_request(format!(
                        "{}'s sign-in is not usable: {}",
                        imp.found.app,
                        imp.found.reason.clone().unwrap_or_default()
                    )));
                }
                (imp, WAY_IMPORT)
            }
            _ => {
                return Err(ApiError::bad_request(
                    "Say which sign-in (id) or paste one (text)",
                ))
            }
        };
        let session = crate::tidal_unofficial::held_to_its_person(s, who, imp.session, false).await?;
        import_sign_in(s, who, session)?;
        Ok(way)
    }
}

/// Drop `who`'s cached TIDAL collection so sign-out or switching accounts never serves stale data.
fn clear_collection_cache(lib: &pm_library::Library, who: &Who) {
    if let Some(key) = who.setting(COLLECTION_KEY) {
        let _ = lib.delete_setting(&key);
    }
}

/// Sign out of one way: the device way also goes off, so TIDAL falls back to the official app.
/// A browser sign-in on its way is dropped too, so its token answer is not kept after this.
pub(crate) fn sign_out_of(s: &NodeState, who: &Who, way: &str) -> Result<(), ApiError> {
    clear_collection_cache(&s.library.lock().expect("library poisoned"), who);
    crate::service_library::clear_saved_tracks_for(s, who, "tidal");
    if way != WAY_APP {
        crate::tidal_unofficial::update(s, who, |st| {
            st.session = None;
            st.login = None;
            st.browser = None;
            st.enabled = false;
        });
        Ok(())
    } else {
        store_user(s, who, None)
    }
}

// ---- the user's collection and playlists ----

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TidalCollection {
    pub tracks: Vec<SourceHit>,
    pub albums: Vec<SourceHit>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TidalPlaylist {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub items: u64,
    pub url: String,
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ImportReport {
    /// Entries that became canonical URIs (ISRC, else the service link).
    pub imported: usize,
    /// Entries left out (nothing to name them by).
    pub skipped: usize,
    /// Unidentified entries kept in the playlist as a MusicBrainz search for their words
    /// (TASK-pinakes-social-ux.md B4).
    #[serde(default, skip_serializing_if = "is_zero")]
    pub kept: usize,
    /// Entries beyond the per-import limit that were omitted.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub omitted: usize,
    /// True when entries past the per-import limit were omitted.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub playlist: Option<PlaylistDetail>,
}

fn signed_in_user(s: &NodeState) -> Result<UserSession, ApiError> {
    load_user(s, &crate::accounts::asking()).ok_or_else(|| {
        ApiError::new(
            StatusCode::PRECONDITION_FAILED,
            "sign in to TIDAL under Settings › Music services first",
        )
    })
}

fn user_id_of(u: &UserSession) -> Result<String, ApiError> {
    u.user_id.clone().ok_or_else(|| {
        ApiError::new(
            StatusCode::PRECONDITION_FAILED,
            "the TIDAL session has no user id; sign in again",
        )
    })
}

/// Resource ids of a paged to-many relationship, following `links.next` until `max` ids (a
/// big artist has dozens of pages, and TIDAL's rate limit made each one past the first few
/// wait seconds: an artist page took up to 80 s).
pub(crate) async fn relationship_ids(
    s: &NodeState,
    path: &str,
    query: &[(&str, String)],
    max: usize,
) -> Result<Vec<String>, ApiError> {
    Ok(relationship_ids_with(s, path, query, max, false).await?.0)
}

/// [`relationship_ids`], keeping the ids read when a page after the first fails (only the first
/// page's failure is an error), and whether that cut the read short.
pub(crate) async fn relationship_ids_partial(
    s: &NodeState,
    path: &str,
    query: &[(&str, String)],
    max: usize,
) -> Result<(Vec<String>, bool), ApiError> {
    relationship_ids_with(s, path, query, max, true).await
}

async fn relationship_ids_with(
    s: &NodeState,
    path: &str,
    query: &[(&str, String)],
    max: usize,
    partial: bool,
) -> Result<(Vec<String>, bool), ApiError> {
    let mut ids = Vec::new();
    let mut cut = false;
    let mut page = get_json(s, path, query).await?;
    for _ in 0..50 {
        ids.extend(
            page["data"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|d| d["id"].as_str().map(str::to_string))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default(),
        );
        if ids.len() >= max {
            break;
        }
        let Some(next) = page["links"]["next"].as_str().map(str::to_string) else {
            break;
        };
        page = match get_json(s, &next, &[]).await {
            Ok(p) => p,
            Err(e) if partial => {
                tracing::info!(%path, read = ids.len(), "TIDAL: a later page did not answer ({}); going on with what came", e.message);
                cut = true;
                break;
            }
            Err(e) => return Err(e),
        };
    }
    ids.truncate(max);
    Ok((ids, cut))
}

/// The album of a TIDAL track: (title, link, cover, year).
pub(crate) async fn track_album(
    s: &NodeState,
    id: &str,
) -> Option<(String, String, Option<String>, Option<i32>)> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) || !endpoints(s).creds.configured() {
        return None;
    }
    let v = get_json(
        s,
        &format!("/tracks/{id}"),
        &[("countryCode", country(s)), ("include", "albums".into())],
    )
    .await
    .ok()?;
    let inc = included(&v);
    let (aid, _) = rel_ids(&v["data"], "albums").into_iter().next()?;
    let a = inc.get(&("albums".to_string(), aid.clone()))?;
    let attrs = &a["attributes"];
    Some((
        attrs["title"].as_str()?.to_string(),
        tidal_url("album", &aid),
        None,
        year_of(attrs["releaseDate"].as_str()),
    ))
}

/// What an album is on TIDAL: with the node's TIDAL app (or its user token when the built-in
/// app has no secret), else with the person's own full-tracks sign-in.
pub(crate) async fn album_facts(s: &NodeState, id: &str) -> crate::one_page::FactsAnswer {
    use crate::one_page::FactsAnswer;
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return FactsAnswer::Missing;
    }
    if !can_use_v2(s) {
        return crate::tidal_unofficial::album_facts(s, id).await;
    }
    let v = match get_json(
        s,
        &format!("/albums/{id}"),
        &[("countryCode", country(s)), ("include", "artists".into())],
    )
    .await
    {
        Ok(v) => v,
        Err(e) if e.status == StatusCode::NOT_FOUND => return FactsAnswer::Missing,
        Err(_) => return FactsAnswer::Unavailable,
    };
    let inc = included(&v);
    let a = &v["data"];
    let Some(title) = a["attributes"]["title"]
        .as_str()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_string)
    else {
        return FactsAnswer::Unavailable;
    };
    let artist = rel_ids(a, "artists").into_iter().find_map(|(aid, _)| {
        let name = inc.get(&("artists".to_string(), aid.clone()))?["attributes"]["name"].as_str()?;
        Some((name.to_string(), tidal_url("artist", &aid)))
    });
    FactsAnswer::Found(crate::one_page::AlbumFacts {
        title,
        upc: a["attributes"]["barcodeId"].as_str().map(str::to_string),
        quality: a["attributes"]["mediaTags"]
            .is_array()
            .then(|| format_label(a).trim_end_matches(" (TIDAL)").to_string()),
        artist,
    })
}

/// A TIDAL track's ISRC (needs the node's TIDAL app).
pub(crate) async fn track_isrc(s: &NodeState, id: &str) -> Option<String> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) || !endpoints(s).creds.configured() {
        return None;
    }
    let v = get_json(s, &format!("/tracks/{id}"), &[("countryCode", country(s))])
        .await
        .ok()?;
    v["data"]["attributes"]["isrc"].as_str().map(str::to_string)
}

/// Full detail + ISRC for a TIDAL track via the node's TIDAL app.
pub(crate) async fn track_detail(s: &NodeState, id: &str) -> Option<(SourceItem, Option<String>)> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) || !endpoints(s).creds.configured() {
        return None;
    }
    let v = get_json(
        s,
        &format!("/tracks/{id}"),
        &[
            ("countryCode", country(s)),
            ("include", "artists,albums,albums.coverArt".into()),
        ],
    )
    .await
    .ok()?;
    let inc = included(&v);
    let t = &v["data"];
    let isrc = t["attributes"]["isrc"].as_str().map(str::to_string);
    let album = rel_ids(t, "albums")
        .into_iter()
        .next()
        .and_then(|(aid, _)| inc.get(&("albums".to_string(), aid)).copied());
    let track = source_track(&inc, t, Some(1), None);
    let item = SourceItem {
        source: SOURCE_ID.into(),
        id: format!("track:{id}"),
        title: track.title.clone(),
        creator: track.artist.clone(),
        year: album.and_then(|a| year_of(a["attributes"]["releaseDate"].as_str())),
        description: album
            .and_then(|a| a["attributes"]["title"].as_str())
            .map(|t| format!("From {t}")),
        licence: None,
        image: track
            .image
            .clone()
            .or_else(|| album.and_then(|a| artwork_url(&inc, a))),
        url: tidal_url("track", id),
        tracks: vec![track],
        library_album_id: None,
        ..Default::default()
    };
    Some((item, isrc))
}

/// The canonical identity of a TIDAL track: its ISRC, else the TIDAL link.
pub(crate) fn canonical_track(track: &Value) -> Option<pm_model::MusicUri> {
    let id = track["id"].as_str()?;
    if let Some(isrc) = track["attributes"]["isrc"].as_str() {
        if let Ok(isrc) = pm_model::Isrc::parse(isrc) {
            return Some(pm_model::MusicUri::Isrc { isrc });
        }
    }
    pm_model::MusicUri::parse(&tidal_url("track", id)).ok()
}

/// An artist's popular tracks on TIDAL (the artist's track relationship,
/// duplicates by fingerprint collapsed), as hits with queue URIs.
pub(crate) async fn artist_top_tracks(
    s: &NodeState,
    artist_id: &str,
    limit: usize,
) -> Result<Vec<SourceHit>, ApiError> {
    if let Some((v1, sess)) = unofficial_v1(s).await {
        return pm_sources::tidal::catalog::artist_top_tracks(&s.http_client(), &v1, &sess, artist_id, limit)
            .await
            .map_err(Into::into);
    }
    if artist_id.is_empty() || !artist_id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(ApiError::bad_request("bad TIDAL artist id"));
    }
    let ids = relationship_ids(
        s,
        &format!("/artists/{artist_id}/relationships/tracks"),
        &[("countryCode", country(s)), ("collapseBy", "FINGERPRINT".into())],
        limit,
    )
    .await?;
    Ok(track_hits(s, &ids).await?.0)
}

pub(crate) async fn track_hits(
    s: &NodeState,
    ids: &[String],
) -> Result<(Vec<SourceHit>, Vec<Value>), ApiError> {
    let mut hits = Vec::new();
    let mut docs = Vec::new();
    for chunk in ids.chunks(20) {
        let detail = tracks_by_ids(s, chunk).await?;
        let dinc = included(&detail);
        for t in detail["data"].as_array().cloned().unwrap_or_default() {
            let id = t["id"].as_str().unwrap_or("").to_string();
            let artists = names(&dinc, &t, "artists", "artists");
            let album = rel_ids(&t, "albums")
                .into_iter()
                .next()
                .and_then(|(aid, _)| dinc.get(&("albums".to_string(), aid)).copied());
            hits.push(SourceHit {
                id: format!("track:{id}"),
                title: t["attributes"]["title"].as_str().unwrap_or("").to_string(),
                creator: (!artists.is_empty()).then(|| artists.join(", ")),
                year: album.and_then(|a| year_of(a["attributes"]["releaseDate"].as_str())),
                downloads: None,
                image: album.and_then(|a| artwork_url(&dinc, a)),
                kind: "track".into(),
                duration_ms: t["attributes"]["duration"].as_str().and_then(duration_ms),
                library_artist_id: None,
                isrc: t["attributes"]["isrc"].as_str().map(str::to_string),
                upc: None,
                library_track_id: None,
                library_album_id: None,
                uri: Some(track_uri(&id)),
                album: album
                    .and_then(|a| a["attributes"]["title"].as_str())
                    .map(str::to_string),
                album_url: album
                    .and_then(|a| a["id"].as_str())
                    .map(|aid| tidal_url("album", aid)),
                url: tidal_url("track", &id),
            });
            docs.push(t);
        }
    }
    Ok((hits, docs))
}

/// An artist's whole catalogue (up to [`crate::releases::MAX_RELEASES`]): every page of the
/// album relationship (TIDAL has no type filter and no page size there), then the albums
/// themselves, 20 per call, each with TIDAL's `albumType`. Complete only when the last page was
/// reached and every listed album's details came back. A page that fails, a page with nothing new
/// that still says there is more, or a `next` link off the artist's own list ends the fetch with
/// what arrived and says why; past the page or release bound it says TIDAL lists more.
async fn artist_catalogue(s: &NodeState, aid: &str) -> (Vec<ArtistRelease>, Catalogue) {
    let max = crate::releases::MAX_RELEASES;
    let mut cat = Catalogue {
        source: SOURCE_ID.into(),
        ..Default::default()
    };
    let list = format!("/artists/{aid}/relationships/albums");
    let mut ids: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut next: Option<String> = None;
    let mut reached_end = false;
    for page_no in 0..crate::releases::max_pages(crate::releases::TIDAL_PAGE_FLOOR) {
        let page = if page_no == 0 {
            get_json(s, &list, &[("countryCode", country(s))]).await
        } else {
            // Checked before any token goes with it
            match crate::releases::checked_next(&api_base(s), &next.take().unwrap_or_default(), &list) {
                Ok(u) => get_json(s, &u, &[]).await,
                Err(e) => {
                    cat.error = Some(format!("TIDAL: {e}"));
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
        let before = ids.len();
        for id in page["data"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|d| d["id"].as_str())
        {
            if !seen.insert(id.to_string()) {
                continue;
            }
            if ids.len() == max {
                cat.truncated = true;
                break;
            }
            ids.push(id.to_string());
        }
        next = page["links"]["next"].as_str().map(str::to_string);
        if cat.truncated {
            break;
        }
        if next.is_none() {
            reached_end = true;
            break;
        }
        if ids.len() == before {
            cat.error = Some(format!(
                "TIDAL's page {} brought nothing new but said there was more",
                page_no + 1
            ));
            break;
        }
        if ids.len() == max {
            cat.truncated = true;
            break;
        }
    }
    // Out of pages with more to come: TIDAL lists more than the bound fetches
    if !reached_end && cat.error.is_none() {
        cat.truncated = true;
    }
    let mut releases = Vec::new();
    for chunk in ids.chunks(20) {
        match album_releases(s, chunk).await {
            Ok(r) => releases.extend(r),
            Err(e) => {
                cat.error.get_or_insert(e.message);
                break;
            }
        }
    }
    crate::releases::dedupe(&mut releases);
    // Listed but not described (not in this country, withdrawn): said, never dropped quietly
    if cat.error.is_none() {
        let got: std::collections::HashSet<&str> = releases
            .iter()
            .map(|r| r.hit.id.trim_start_matches("album:"))
            .collect();
        let missing = ids.iter().filter(|i| !got.contains(i.as_str())).count();
        if missing > 0 {
            cat.error = Some(format!(
                "TIDAL listed {} without their details",
                crate::plural(missing as u64, "release")
            ));
        }
    }
    crate::releases::sort_releases(&mut releases);
    cat.complete = cat.error.is_none() && !cat.truncated && reached_end;
    (releases, cat)
}

pub(crate) async fn album_hits(s: &NodeState, ids: &[String]) -> Result<Vec<SourceHit>, ApiError> {
    Ok(album_releases(s, ids).await?.into_iter().map(|r| r.hit).collect())
}

/// Albums by id (20 per call, TIDAL's `filter[id]` limit), with what TIDAL says each one is.
async fn album_releases(s: &NodeState, ids: &[String]) -> Result<Vec<ArtistRelease>, ApiError> {
    let mut hits = Vec::new();
    for chunk in ids.chunks(20) {
        let mut q: Vec<(&str, String)> = vec![
            ("countryCode", country(s)),
            ("include", "artists".into()),
            ("include", "coverArt".into()),
        ];
        for id in chunk {
            q.push(("filter[id]", id.clone()));
        }
        let detail = get_json(s, "/albums", &q).await?;
        let dinc = included(&detail);
        for a in detail["data"].as_array().cloned().unwrap_or_default() {
            let id = a["id"].as_str().unwrap_or("").to_string();
            let artists = names(&dinc, &a, "artists", "artists");
            hits.push(ArtistRelease {
                release: crate::releases::tidal(&a["attributes"]),
                hit: SourceHit {
                    id: format!("album:{id}"),
                    title: a["attributes"]["title"].as_str().unwrap_or("").to_string(),
                    creator: (!artists.is_empty()).then(|| artists.join(", ")),
                    year: year_of(a["attributes"]["releaseDate"].as_str()),
                    downloads: None,
                    image: artwork_url(&dinc, &a),
                    kind: "album".into(),
                    duration_ms: None,
                    library_artist_id: None,
                    isrc: None,
                    upc: a["attributes"]["barcodeId"].as_str().map(str::to_string),
                    library_track_id: None,
                    library_album_id: None,
                    uri: None,
                    album: None,
                    album_url: None,
                    url: tidal_url("album", &id),
                },
            });
        }
    }
    Ok(hits)
}

const COLLECTION_KEY: &str = "tidal.collection";
const COLLECTION_TTL_SECS: i64 = 15 * 60;

#[derive(Debug, Deserialize, Default)]
pub(crate) struct CollectionQuery {
    #[serde(default)]
    refresh: Option<u8>,
}

fn artist_hit(id: &str, title: String, downloads: Option<u64>, image: Option<String>) -> SourceHit {
    SourceHit {
        id: format!("artist:{id}"),
        title,
        creator: None,
        year: None,
        downloads,
        image,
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
        url: tidal_url("artist", id),
    }
}

/// Artist hits with their portrait, by id (≤ 20 per call).
pub(crate) async fn artist_hits(s: &NodeState, ids: &[String]) -> Result<Vec<SourceHit>, ApiError> {
    if let Some((v1, sess)) = unofficial_v1(s).await {
        let mut out = Vec::with_capacity(ids.len().min(20));
        for id in ids.iter().take(20) {
            let aid = id.strip_prefix("artist:").unwrap_or(id);
            match pm_sources::tidal::catalog::describe_item(&s.http_client(), &v1, &sess, "artist", aid).await
            {
                Ok(m) => out.push(artist_hit(aid, m.title, None, m.image)),
                Err(e) if e.status == StatusCode::NOT_FOUND => {}
                Err(e) => return Err(e.into()),
            }
        }
        return Ok(out);
    }
    let mut q: Vec<(&str, String)> = vec![("countryCode", country(s)), ("include", "profileArt".into())];
    for id in ids.iter().take(20) {
        q.push(("filter[id]", id.clone()));
    }
    let v = get_json(s, "/artists", &q).await?;
    let inc = included(&v);
    Ok(v["data"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|ar| {
                    let id = ar["id"].as_str()?;
                    Some(artist_hit(
                        id,
                        ar["attributes"]["name"].as_str().unwrap_or("").to_string(),
                        ar["attributes"]["numberOfFollowers"].as_u64(),
                        profile_art_url(&inc, ar),
                    ))
                })
                .collect()
        })
        .unwrap_or_default())
}

/// The artist's profile picture closest to 640 px wide.
fn profile_art_url(inc: &Included<'_>, res: &Value) -> Option<String> {
    let (id, _) = rel_ids(res, "profileArt").into_iter().next()?;
    let art = inc.get(&("artworks".to_string(), id))?;
    let files = art["attributes"]["files"].as_array()?;
    files
        .iter()
        .filter_map(|f| {
            let w = f["meta"]["width"].as_i64().unwrap_or(0);
            Some((f["href"].as_str()?.to_string(), (w - 640).abs()))
        })
        .min_by_key(|(_, d)| *d)
        .map(|(href, _)| href)
}

/// `GET /v1/sources/tidal/collection?refresh=`: the user's favourite tracks
/// and albums, cached for a quarter hour (it is many calls to TIDAL).
pub(crate) async fn collection(
    State(s): State<Arc<NodeState>>,
    Query(q): Query<CollectionQuery>,
) -> ApiResult<TidalCollection> {
    let who = crate::accounts::asking().resolved(&s.library.lock().expect("library poisoned"));
    signed_in_user(&s)?;
    let (cache_key, acct_tag) = {
        let lib = s.library.lock().expect("library poisoned");
        (who.setting(COLLECTION_KEY), account_tag(&lib, &who))
    };
    if q.refresh.unwrap_or(0) == 0 {
        if let Some(key) = &cache_key {
            let cached = s
                .library
                .lock()
                .expect("library poisoned")
                .get_setting(key)
                .ok()
                .flatten()
                .and_then(|j| serde_json::from_str::<(i64, Option<String>, TidalCollection)>(&j).ok())
                .filter(|(at, tag, _)| now_unix() - at < COLLECTION_TTL_SECS && *tag == acct_tag);
            if let Some((_, _, c)) = cached {
                return Ok(Json(c));
            }
        }
    }
    // The collection resources take `me` for the signed-in user.
    let track_ids = relationship_ids(
        &s,
        "/userCollectionTracks/me/relationships/items",
        &[("sort", "-addedAt".into())],
        usize::MAX,
    )
    .await?;
    let album_ids = relationship_ids(
        &s,
        "/userCollectionAlbums/me/relationships/items",
        &[("sort", "-addedAt".into())],
        usize::MAX,
    )
    .await?;
    let (mut tracks, _) = track_hits(&s, &track_ids).await?;
    let mut albums = album_hits(&s, &album_ids).await?;
    let lib = s.library.lock().expect("library poisoned");
    for h in tracks.iter_mut().chain(albums.iter_mut()) {
        crate::streaming::mark_library(&lib, h);
    }
    let c = TidalCollection { tracks, albums };
    if let Some(key) = &cache_key {
        let _ = lib.set_setting(
            key,
            &serde_json::to_string(&(now_unix(), &acct_tag, &c)).expect("serializes"),
        );
    }
    Ok(Json(c))
}

/// `POST /v1/sources/tidal/collection/import`: the collection as node
/// bookmarks (ISRC where TIDAL has one, else the TIDAL link; ADR 0010).
pub(crate) async fn import_collection(State(s): State<Arc<NodeState>>) -> ApiResult<ImportReport> {
    signed_in_user(&s)?;
    let track_ids = relationship_ids(
        &s,
        "/userCollectionTracks/me/relationships/items",
        &[],
        usize::MAX,
    )
    .await?;
    let album_ids = relationship_ids(
        &s,
        "/userCollectionAlbums/me/relationships/items",
        &[],
        usize::MAX,
    )
    .await?;
    let (_, docs) = track_hits(&s, &track_ids).await?;
    let mut report = ImportReport::default();
    let lib = s.library.lock().expect("library poisoned");
    for t in &docs {
        match canonical_track(t) {
            Some(uri) => {
                crate::bookmarks::add(&lib, uri)?;
                report.imported += 1;
            }
            None => report.skipped += 1,
        }
    }
    for id in &album_ids {
        match pm_model::MusicUri::parse(&tidal_url("album", id)) {
            Ok(uri) => {
                crate::bookmarks::add(&lib, uri)?;
                report.imported += 1;
            }
            Err(_) => report.skipped += 1,
        }
    }
    drop(lib);
    s.notify_library();
    Ok(Json(report))
}

/// `GET /v1/sources/tidal/playlists`: playlists the user owns.
pub(crate) async fn playlists(State(s): State<Arc<NodeState>>) -> ApiResult<Vec<TidalPlaylist>> {
    let uid = user_id_of(&signed_in_user(&s)?)?;
    let mut out = Vec::new();
    let mut page = get_json(
        &s,
        "/playlists",
        &[("countryCode", country(&s)), ("filter[owners.id]", uid)],
    )
    .await?;
    for _ in 0..50 {
        for p in page["data"].as_array().cloned().unwrap_or_default() {
            let id = p["id"].as_str().unwrap_or("").to_string();
            let a = &p["attributes"];
            out.push(TidalPlaylist {
                url: tidal_url("playlist", &id),
                name: a["name"].as_str().unwrap_or("").to_string(),
                description: a["description"]
                    .as_str()
                    .filter(|d| !d.is_empty())
                    .map(str::to_string),
                items: a["numberOfTrackItems"]
                    .as_u64()
                    .or(a["numberOfItems"].as_u64())
                    .unwrap_or(0),
                id,
            });
        }
        let Some(next) = page["links"]["next"].as_str().map(str::to_string) else {
            break;
        };
        page = get_json(&s, &next, &[]).await?;
    }
    Ok(Json(out))
}

/// `POST /v1/sources/tidal/playlists/{id}/import`: a TIDAL playlist as a
/// private Pubky playlist of canonical URIs (ADR 0006).
pub(crate) async fn import_playlist(
    State(s): State<Arc<NodeState>>,
    axum::extract::Path(id): axum::extract::Path<String>,
    axum::extract::Query(opt): axum::extract::Query<ImportOptions>,
) -> ApiResult<ImportReport> {
    let keep = opt.keep_source.unwrap_or(false);
    signed_in_user(&s)?;
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err(ApiError::bad_request("bad TIDAL playlist id"));
    }
    let head = get_json(&s, &format!("/playlists/{id}"), &[("countryCode", country(&s))]).await?;
    let name = head["data"]["attributes"]["name"]
        .as_str()
        .unwrap_or("TIDAL playlist")
        .to_string();
    let description = head["data"]["attributes"]["description"]
        .as_str()
        .filter(|d| !d.is_empty())
        .map(str::to_string);
    let mut uris = Vec::new();
    let mut sources = Vec::new();
    let mut skipped = 0usize;
    let mut page = get_json(
        &s,
        &format!("/playlists/{id}/relationships/items"),
        &[("countryCode", country(&s)), ("include", "items".into())],
    )
    .await?;
    for _ in 0..50 {
        let inc = included(&page);
        for d in page["data"].as_array().cloned().unwrap_or_default() {
            let key = (
                d["type"].as_str().unwrap_or("").to_string(),
                d["id"].as_str().unwrap_or("").to_string(),
            );
            match inc.get(&key).and_then(|t| canonical_track(t)) {
                Some(u) => {
                    uris.push(u.to_url());
                    sources.push(Some(if keep && key.0 == "tracks" {
                        pm_pubky::ItemSource {
                            service: SOURCE_ID.into(),
                            uri: Some(tidal_url("track", &key.1)),
                        }
                    } else {
                        pm_pubky::ItemSource {
                            service: "auto".into(),
                            uri: None,
                        }
                    }));
                }
                None => skipped += 1,
            }
        }
        let Some(next) = page["links"]["next"].as_str().map(str::to_string) else {
            break;
        };
        page = get_json(&s, &next, &[("include", "items".into())]).await?;
    }
    if uris.is_empty() {
        return Err(ApiError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "none of the playlist's items could be identified",
        ));
    }
    let imported = uris.len();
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
        playlist: Some(detail),
        ..Default::default()
    }))
}

// ---- versions: where a library album or track streams from on TIDAL ----

pub(crate) fn cache_get(s: &NodeState, key: &str) -> Option<Vec<Version>> {
    cache_get_ttl(s, key, 7 * 24 * 3600)
}

const VERSION_CACHE_VER: u8 = 2;

pub(crate) fn decode_version_cache(j: &str, now: i64, ttl_secs: i64) -> Option<Vec<Version>> {
    let (at, v) = if let Ok((at, v, ver)) = serde_json::from_str::<(i64, Vec<Version>, u8)>(j) {
        if ver != VERSION_CACHE_VER {
            return None;
        }
        (at, v)
    } else {
        // Legacy pre-v2 empty `[]` entries must stop counting automatically on every node.
        let (at, v) = serde_json::from_str::<(i64, Vec<Version>)>(j).ok()?;
        if v.is_empty() {
            return None;
        }
        (at, v)
    };
    (now - at < ttl_secs).then_some(v)
}

pub(crate) fn encode_version_cache(now: i64, v: &[Version]) -> String {
    serde_json::to_string(&(now, v, VERSION_CACHE_VER)).expect("serializes")
}

pub(crate) fn cache_get_ttl(s: &NodeState, key: &str, ttl_secs: i64) -> Option<Vec<Version>> {
    let lib = s.library.lock().expect("library poisoned");
    let j = lib.get_setting(key).ok().flatten()?;
    decode_version_cache(&j, now_unix(), ttl_secs)
}

pub(crate) fn cache_put(s: &NodeState, key: &str, v: &[Version]) {
    let lib = s.library.lock().expect("library poisoned");
    let _ = lib.set_setting(key, &encode_version_cache(now_unix(), v));
}

/// TIDAL albums with the library album's UPC.
pub(crate) async fn album_versions(s: &NodeState, album: &pm_model::Album) -> Result<Vec<Version>, ApiError> {
    if !creds(s).configured() {
        return Ok(Vec::new());
    }
    let Some(upc) = album.upc.as_ref() else {
        return Ok(Vec::new());
    };
    let country = country(s);
    let key = format!("tidal.version.album.{country}.{}", album.id.unwrap_or(0));
    if let Some(v) = cache_get(s, &key) {
        return Ok(v);
    }
    let v = get_json(
        s,
        "/albums",
        &[
            ("countryCode", country),
            ("filter[barcodeId]", upc.to_string()),
            ("include", "artists".into()),
        ],
    )
    .await?;
    let out: Vec<Version> = v["data"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|al| {
                    let id = al["id"].as_str()?;
                    Some(Version {
                        page: None,
                        source: SOURCE_ID.into(),
                        id: format!("album:{id}"),
                        label: format!("TIDAL · {}", format_label(al).trim_end_matches(" (TIDAL)")),
                        url: tidal_url("album", id),
                        uri: None,
                        ..Default::default()
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    cache_put(s, &key, &out);
    Ok(out)
}

/// TIDAL tracks with the library track's ISRC.
pub(crate) async fn track_versions(s: &NodeState, track: &pm_model::Track) -> Result<Vec<Version>, ApiError> {
    if !creds(s).configured() {
        return Ok(Vec::new());
    }
    let Some(isrc) = track.isrc.as_ref() else {
        return Ok(Vec::new());
    };
    isrc_versions(s, &isrc.to_string()).await
}

/// What [`isrc_versions`] kept, asking nobody. `None`: never looked up.
pub(crate) fn isrc_kept_versions(s: &NodeState, isrc: &str) -> Option<Vec<Version>> {
    if !creds(s).configured() {
        return Some(Vec::new());
    }
    cache_get(s, &format!("tidal.version.isrc.{}.{isrc}", country(s)))
}

/// TIDAL tracks with this ISRC (cached per ISRC and country: catalogues differ, so one person's
/// answer never stands in for someone's in another country).
pub(crate) async fn isrc_versions(s: &NodeState, isrc: &str) -> Result<Vec<Version>, ApiError> {
    if !creds(s).configured() {
        return Ok(Vec::new());
    }
    let country = country(s);
    let key = format!("tidal.version.isrc.{country}.{isrc}");
    if let Some(v) = cache_get(s, &key) {
        return Ok(v);
    }
    let v = get_json(
        s,
        "/tracks",
        &[("countryCode", country), ("filter[isrc]", isrc.to_string())],
    )
    .await?;
    let out: Vec<Version> = v["data"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|t| {
                    let id = t["id"].as_str()?;
                    Some(Version {
                        page: None,
                        source: SOURCE_ID.into(),
                        id: format!("track:{id}"),
                        label: format!("TIDAL · {}", format_label(t).trim_end_matches(" (TIDAL)")),
                        url: tidal_url("track", id),
                        uri: Some(track_uri(id)),
                        ..Default::default()
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    cache_put(s, &key, &out);
    Ok(out)
}

/// Whole tracks fetched for browsers, kept a short while so seeking and
/// replaying do not hit TIDAL again. Previews are tiny; full tracks are tens
/// of megabytes, so only a few are kept, [`STREAM_CACHE_BYTES`] at most.
/// (track id, fetched at, bytes, media type). The bytes are shared: a range
/// served from them is a slice, never a copy of the track.
pub(crate) type CachedStream = (String, std::time::Instant, bytes::Bytes, String);

pub(crate) fn stream_cache() -> &'static Mutex<Vec<CachedStream>> {
    static C: std::sync::OnceLock<Mutex<Vec<CachedStream>>> = std::sync::OnceLock::new();
    C.get_or_init(|| Mutex::new(Vec::new()))
}

/// Drops the tracks fetched for one person (`Who::tag`): they were removed.
pub(crate) fn forget_streams_of(tag: &str) {
    let prefix = format!("{tag}/");
    stream_cache()
        .lock()
        .expect("stream cache")
        .retain(|(k, _, _, _)| !k.starts_with(&prefix));
}
const STREAM_CACHE_ENTRIES: usize = 6;
/// The most the kept tracks may hold together: six full hi-res tracks were up to 1.8 GB.
pub(crate) const STREAM_CACHE_BYTES: usize = 256 * 1024 * 1024;
const STREAM_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(20 * 60);
const STREAM_MAX_BYTES: usize = 300 * 1024 * 1024;

/// How long a segmented track's segments are asked for their sizes. The track comes meanwhile; a
/// player that needs its length waits for the whole track after that.
const LENGTH_WITHIN: std::time::Duration = std::time::Duration::from_secs(5);

/// A segmented full track's length, from its segments' sizes, asked while it is downloaded.
fn segments_total(id: &str, urls: &[String], download: &pm_sources::readahead::Control) -> Option<u64> {
    let since = std::time::Instant::now();
    let total = pm_sources::readahead::total_size(urls, download, LENGTH_WITHIN);
    let (segments, ms) = (urls.len(), since.elapsed().as_millis() as u64);
    match &total {
        Ok(bytes) => {
            tracing::info!(track = %id, segments, bytes, ms, "TIDAL full track: its length is known")
        }
        Err(e) => {
            tracing::info!(track = %id, segments, ms, "TIDAL full track: its length is not known ({e})")
        }
    }
    // (one too big to hold breaks off at the limit, as without a length)
    total.ok().filter(|n| *n <= STREAM_MAX_BYTES as u64)
}

/// Keep a fetched track in `cache` (replacing one of the same key), dropping the oldest until
/// there are at most [`STREAM_CACHE_ENTRIES`] of at most [`STREAM_CACHE_BYTES`] together. A
/// track bigger than that on its own is served but not kept.
pub(crate) fn keep_stream(cache: &mut Vec<CachedStream>, entry: CachedStream) {
    cache.retain(|(k, _, _, _)| *k != entry.0);
    if entry.2.len() > STREAM_CACHE_BYTES {
        return;
    }
    let held = |c: &Vec<CachedStream>| c.iter().map(|(_, _, b, _)| b.len()).sum::<usize>();
    while !cache.is_empty()
        && (cache.len() >= STREAM_CACHE_ENTRIES || held(cache) + entry.2.len() > STREAM_CACHE_BYTES)
    {
        cache.remove(0);
    }
    cache.push(entry);
}

/// Recent mid-stream playing-elsewhere refusals keyed by `(stream_key, player, seq)` so the
/// browser's immediate error probe sees `409 Conflict` instead of re-hitting TIDAL or Qobuz.
const STREAM_REFUSAL_TTL: std::time::Duration = std::time::Duration::from_secs(30);
const STREAM_REFUSAL_MAX: usize = 128;

struct StreamRefusal {
    key: String,
    player: String,
    seq: u64,
    at: std::time::Instant,
    msg: String,
}

fn stream_refusals() -> &'static std::sync::Mutex<Vec<StreamRefusal>> {
    static REFUSALS: std::sync::OnceLock<std::sync::Mutex<Vec<StreamRefusal>>> = std::sync::OnceLock::new();
    REFUSALS.get_or_init(|| std::sync::Mutex::new(Vec::new()))
}

pub(crate) fn record_stream_refusal(key: &str, player: Option<&str>, seq: Option<u64>, msg: &str) {
    let (Some(player), Some(seq)) = (player, seq) else {
        return;
    };
    let mut list = stream_refusals().lock().expect("stream refusals");
    list.retain(|r| r.at.elapsed() < STREAM_REFUSAL_TTL);
    if list.len() >= STREAM_REFUSAL_MAX {
        list.remove(0);
    }
    list.push(StreamRefusal {
        key: key.to_string(),
        player: player.to_string(),
        seq,
        at: std::time::Instant::now(),
        msg: msg.to_string(),
    });
}

pub(crate) fn check_stream_refusal(key: &str, player: Option<&str>, seq: Option<u64>) -> Option<String> {
    let (Some(player), Some(seq)) = (player, seq) else {
        return None;
    };
    let mut list = stream_refusals().lock().expect("stream refusals");
    list.retain(|r| r.at.elapsed() < STREAM_REFUSAL_TTL);
    list.iter()
        .find(|r| r.key == key && r.player == player && r.seq == seq)
        .map(|r| r.msg.clone())
}

fn tidal_official_elsewhere(status: reqwest::StatusCode, v: &Value) -> bool {
    if !pm_sources::readahead::is_elsewhere_http_status(status.as_u16()) {
        return false;
    }
    let sub = v["subStatus"].as_u64();
    if matches!(sub, Some(4005 | 4006)) {
        return false;
    }
    let detail = v["userMessage"]
        .as_str()
        .or(v["error"].as_str())
        .or_else(|| {
            v["errors"]
                .as_array()
                .and_then(|a| a.first())
                .and_then(|e| e["detail"].as_str())
        })
        .unwrap_or("");
    pm_sources::readahead::is_elsewhere_text(detail)
}

/// The longest name a player may give itself (more is no name).
const PLAYER_MAX: usize = 64;

/// Who asks for a stream, and with which of its choices: the app's player in headers, a page's in
/// the address (`pmp`, `pms`).
pub(crate) fn stream_player(
    headers: &axum::http::HeaderMap,
    query: Option<&str>,
) -> (Option<String>, Option<u64>) {
    let header_s = |k: &str| {
        headers
            .get(k)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= PLAYER_MAX)
            .map(str::to_string)
    };
    let mut player = header_s("x-pm-player");
    let mut seq = header_s("x-pm-seq").and_then(|s| s.parse::<u64>().ok());
    if let Some(q) = query {
        for part in q.split('&') {
            if let Some(v) = part
                .strip_prefix("pmp=")
                .filter(|v| !v.is_empty() && v.len() <= PLAYER_MAX && player.is_none())
            {
                player = Some(v.to_string());
            } else if let Some(v) = part.strip_prefix("pms=").filter(|_| seq.is_none()) {
                seq = v.parse::<u64>().ok();
            }
        }
    }
    (player, seq)
}

/// `GET /v1/sources/tidal/stream/{id}`: the track as one `audio/mp4` body
/// with a known length and byte ranges, so browsers (the web UI's own zone)
/// can play, pause and seek it like a file. Same rules as node playback
/// (sign-in, previews, DRM refused).
pub(crate) async fn stream_route(
    State(s): State<Arc<NodeState>>,
    axum::Extension(caller): axum::Extension<crate::accounts::Caller>,
    axum::extract::Path(id): axum::extract::Path<String>,
    axum::extract::RawQuery(raw_query): axum::extract::RawQuery,
    headers: axum::http::HeaderMap,
) -> Result<Response, ApiError> {
    stream_with_query(s, caller, id, raw_query.as_deref(), headers).await
}

#[cfg(test)]
pub(crate) async fn stream(
    State(s): State<Arc<NodeState>>,
    axum::Extension(caller): axum::Extension<crate::accounts::Caller>,
    axum::extract::Path(id): axum::extract::Path<String>,
    headers: axum::http::HeaderMap,
) -> Result<Response, ApiError> {
    stream_with_query(s, caller, id, None, headers).await
}

async fn stream_with_query(
    s: Arc<NodeState>,
    caller: crate::accounts::Caller,
    id: String,
    raw_query: Option<&str>,
    headers: axum::http::HeaderMap,
) -> Result<Response, ApiError> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(ApiError::bad_request("bad TIDAL track id"));
    }
    // With the account the caller plays with (their own, or the node's under its source policy);
    // what one person fetched is never served to another
    let who = Who::of(&caller).resolved(&s.library.lock().expect("library poisoned"));
    if who == Who::Nobody {
        return Err(ApiError::new(StatusCode::FORBIDDEN, not_connected(&who)));
    }
    let (person, tag) = (who.own().tag(), who.tag());
    let key = format!("{tag}/{id}");
    let find = || {
        let mut c = stream_cache().lock().expect("stream cache");
        c.retain(|(_, at, _, _)| at.elapsed() < STREAM_CACHE_TTL);
        c.iter()
            .find(|(k, _, _, _)| *k == key)
            .map(|(_, _, b, mime)| (b.clone(), mime.clone()))
    };
    let (player, seq) = stream_player(&headers, raw_query);
    let ahead = headers.get("x-pm-ahead").is_some_and(|v| v.as_bytes() == b"1");
    if !ahead {
        if let Some(msg) = check_stream_refusal(&key, player.as_deref(), seq) {
            return Err(ApiError::new(StatusCode::CONFLICT, msg));
        }
    }
    let ask = crate::growing::Ask {
        key: &key,
        who: &person,
        owner: who == Who::Owner,
        track: &key,
        mime: "audio/flac",
        // The app's player asking for the next song while one plays: an early open (it waits for
        // the account's download under way, however long)
        ahead,
        player: player.as_deref(),
        seq,
    };
    let cached = match s.streams.kept(ask, find).await {
        Ok(c) => c,
        Err(crate::growing::StartErr::Overtaken) => return Ok(crate::growing::overtaken()),
        Err(crate::growing::StartErr::Full) => return Ok(crate::growing::come_back_later()),
    };
    // Full tracks (unofficial) first when switched on; any trouble falls back to the official
    // stream (a preview), as on the node, except when TIDAL refused playback because this account
    // is playing on another device (409 Conflict, never a preview fallback).
    let full = if cached.is_none()
        && crate::tidal_unofficial::load(&s.library.lock().expect("library poisoned"), &who).enabled
    {
        let (s2, id2, who2, key2, key3, player2) = (
            s.clone(),
            id.clone(),
            who.clone(),
            key.clone(),
            key.clone(),
            player.clone(),
        );
        let started = s.streams.join_or_start(
            ask,
            move |f| {
                use std::io::Read;
                let ep = endpoints(&s2);
                let r = crate::tidal_unofficial::open_blocking(&s2.library, &ep, &id2, &who2);
                crate::tidal_unofficial::record(&s2.library, &who2, &r);
                let mut full = match r {
                    Ok(Some(f)) => f,
                    Ok(None) => return Err("off".into()),
                    // Given up while it waited its turn (nobody waits for it, or its place went to
                    // a song asked for since): never the official stream in its place
                    Err(_) if pm_sources::readahead::is_cancelled() => {
                        return Err("the play was given up".into());
                    }
                    Err(pm_sources::tidal::full::FullError::PlayingElsewhere(msg)) => {
                        if !ahead {
                            record_stream_refusal(&key3, player2.as_deref(), seq, &msg);
                        }
                        return Err(format!("409 {msg}"));
                    }
                    Err(e) => {
                        tracing::warn!(track = %id2, "TIDAL full track not available: {e:?}");
                        return Err("not available".into());
                    }
                };
                // (one too big to hold is refused before it is downloaded)
                if full.length.is_some_and(|n| n > STREAM_MAX_BYTES as u64) {
                    return Err("track larger than the proxy allows".into());
                }
                f.set_mime(full.mime);
                f.set_total(full.length);
                if let (None, Some(segments)) = (full.length, &full.segments) {
                    let (urls, download, id) = (segments.urls(), full.control.clone(), id2.clone());
                    f.offer_total(move || segments_total(&id, &urls, &download));
                }
                let mut buf = vec![0u8; 256 << 10];
                let mut n = 0usize;
                loop {
                    let k = match full.reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(k) => k,
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(e) => {
                            let s = e.to_string();
                            if pm_sources::readahead::is_elsewhere_text(&s) {
                                let msg = "TIDAL is playing on another device with this account";
                                if !ahead {
                                    record_stream_refusal(&key3, player2.as_deref(), seq, msg);
                                }
                                return Err(format!("409 {msg}"));
                            }
                            return Err(s);
                        }
                    };
                    n += k;
                    if n > STREAM_MAX_BYTES {
                        return Err("track larger than the proxy allows".into());
                    }
                    // Nobody has waited for it for a few seconds (the player went away): stop
                    if !f.push(&buf[..k]) {
                        return Err("nobody plays it any more".into());
                    }
                }
                tracing::info!(track = %id2, bytes = n, "TIDAL full track fetched for a browser (unofficial)");
                Ok(())
            },
            move |whole, mime| {
                // Kept for seeks and plays again, before any ask hears the fetch ended
                keep_stream(
                    &mut stream_cache().lock().expect("stream cache"),
                    (key2, std::time::Instant::now(), whole, mime),
                );
            },
        );
        let (fetch, rx) = match started.await {
            Ok(v) => v,
            Err(crate::growing::StartErr::Overtaken) => return Ok(crate::growing::overtaken()),
            Err(crate::growing::StartErr::Full) => return Ok(crate::growing::come_back_later()),
        };
        match crate::growing::answer(fetch, rx, &headers).await {
            crate::growing::Answer::Whole(b, mime) => Some((b, mime)),
            crate::growing::Answer::Now(resp) => return Ok(resp),
            crate::growing::Answer::Failed(e) if e.starts_with("409 ") => {
                let msg = e.trim_start_matches("409 ");
                return Err(ApiError::new(StatusCode::CONFLICT, msg));
            }
            crate::growing::Answer::Failed(e) if e == "off" || e == "not available" => {
                tracing::info!(track = %id, "TIDAL full track for a browser: {e}; the official stream plays");
                None
            }
            // A wait or a fetch that broke off: said, never a preview kept in the track's place
            crate::growing::Answer::Failed(e) => {
                return Err(ApiError::new(StatusCode::BAD_GATEWAY, format!("TIDAL: {e}")));
            }
        }
    } else {
        None
    };
    let (bytes, mime) = match (cached, full) {
        (Some(c), _) => c,
        // (kept in the stream cache by the fetch, with its media type)
        (None, Some(whole)) => whole,
        (None, None) => {
            let token = user_token(&s, &who)
                .await?
                .ok_or_else(|| ApiError::new(StatusCode::PRECONDITION_FAILED, not_connected(&who)))?;
            let api = api_base(&s);
            let resp = s
                .http_client()
                .get(format!("{api}/trackManifests/{id}"))
                .bearer_auth(&token)
                .header(reqwest::header::ACCEPT, ACCEPT)
                .query(&[
                    ("adaptive", "false"),
                    ("formats", "FLAC_HIRES,FLAC,AACLC"),
                    ("manifestType", "HLS"),
                    ("uriScheme", "HTTPS"),
                    ("usage", "PLAYBACK"),
                ])
                .send()
                .await
                .map_err(upstream)?;
            let status = resp.status();
            let v: Value = crate::capped::json(resp, crate::capped::PLAYBACK_JSON_MAX)
                .await
                .map_err(upstream)?;
            if tidal_official_elsewhere(status, &v) {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "TIDAL is playing on another device with this account",
                ));
            }
            let m = parse_manifest(&v).map_err(upstream)?;
            if m.drm {
                return Err(upstream("this track is DRM-protected"));
            }
            let mime = if m.formats.iter().any(|f| f.starts_with("FLAC")) {
                "audio/mp4; codecs=\"flac\""
            } else {
                "audio/mp4; codecs=\"mp4a.40.2\""
            }
            .to_string();
            let uri = m.uri.clone();
            // One fetch however many asks join it, as for a full track; answered once it is whole
            let (official, key2) = (format!("{key}/official"), key.clone());
            let ask = crate::growing::Ask {
                key: &official,
                mime: &mime,
                ..ask
            };
            let started = s.streams.join_or_start(
                ask,
                move |f| {
                    use std::io::Read;
                    let client = crate::sources::http_client();
                    let mut reader = crate::hls::HlsReader::open(client, &uri)?;
                    let mut buf = vec![0u8; 256 * 1024];
                    let mut n = 0usize;
                    loop {
                        let k = reader.read(&mut buf).map_err(|e| e.to_string())?;
                        if k == 0 {
                            return Ok(());
                        }
                        n += k;
                        if n > STREAM_MAX_BYTES {
                            return Err("track larger than the proxy allows".into());
                        }
                        if !f.push(&buf[..k]) {
                            return Err("nobody plays it any more".into());
                        }
                    }
                },
                move |whole, mime| {
                    keep_stream(
                        &mut stream_cache().lock().expect("stream cache"),
                        (key2, std::time::Instant::now(), whole, mime),
                    );
                },
            );
            let (fetch, rx) = match started.await {
                Ok(v) => v,
                Err(crate::growing::StartErr::Overtaken) => return Ok(crate::growing::overtaken()),
                Err(crate::growing::StartErr::Full) => return Ok(crate::growing::come_back_later()),
            };
            let (bytes, mime) = crate::growing::whole(fetch, rx).await.map_err(|m| {
                if pm_sources::readahead::is_elsewhere_text(&m) {
                    let msg = "TIDAL is playing on another device with this account";
                    if !ahead {
                        record_stream_refusal(&key, player.as_deref(), seq, msg);
                    }
                    ApiError::new(StatusCode::CONFLICT, msg)
                } else {
                    upstream(m)
                }
            })?;
            tracing::info!(track = %id, bytes = bytes.len(), presentation = %m.presentation, "TIDAL stream fetched for a browser");
            (bytes, mime)
        }
    };
    let mut resp = crate::ranged_response(&headers, bytes, &mime);
    resp.headers_mut().insert(
        "Cache-Control",
        axum::http::HeaderValue::from_static("private, max-age=600"),
    );
    Ok(resp)
}

// ---- playback (audio thread, blocking) ----

pub const TRACK_URI_PREFIX: &str = "tidal:track:";

/// What a stream manifest told us, for the signal path and the logs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestInfo {
    pub uri: String,
    pub formats: Vec<String>,
    pub presentation: String,
    pub preview_reason: Option<String>,
    pub drm: bool,
}

pub(crate) fn parse_manifest(v: &Value) -> Result<ManifestInfo, String> {
    let a = &v["data"]["attributes"];
    let uri = a["uri"]
        .as_str()
        .ok_or_else(|| {
            v["errors"][0]["detail"]
                .as_str()
                .map(|d| format!("manifest refused: {d}"))
                .unwrap_or_else(|| "manifest has no uri".to_string())
        })?
        .to_string();
    Ok(ManifestInfo {
        uri,
        formats: a["formats"]
            .as_array()
            .map(|f| f.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
            .unwrap_or_default(),
        presentation: a["trackPresentation"].as_str().unwrap_or("FULL").to_string(),
        preview_reason: a["previewReason"].as_str().map(str::to_string),
        drm: a["drmData"].as_object().is_some_and(|o| !o.is_empty()),
    })
}

/// Why a track can't play for this person: they have no TIDAL sign-in of their own.
pub(crate) fn not_connected(who: &Who) -> String {
    match who {
        Who::Owner => "TIDAL: sign in under Settings › Music services first".into(),
        Who::Listener(_) => "Connect TIDAL (Settings › Music services) to play this".into(),
        Who::ListenerOnNode(_) => "This node has no TIDAL sign-in: ask its owner to sign in".into(),
        Who::Nobody => "TIDAL plays with the account of whoever queued it, and this has none".into(),
    }
}

/// A valid access token of `who`'s for the audio thread: the stored one, or a blocking refresh
/// when it is about to expire.
fn user_token_blocking(
    library: &pm_library::LibraryLock,
    ep: &TidalEndpoints,
    client: &reqwest::blocking::Client,
    who: &Who,
) -> Result<String, String> {
    let u = {
        let lib = library.lock().map_err(|_| "library poisoned")?;
        load_user_from(&lib, who).ok_or_else(|| not_connected(who))?
    };
    if u.expires_at - now_unix() > 60 {
        return Ok(u.access_token);
    }
    let refresh = u
        .refresh_token
        .clone()
        .ok_or("TIDAL session expired; sign in again")?;
    let body = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("grant_type", "refresh_token")
        .append_pair("refresh_token", &refresh)
        .append_pair("client_id", &ep.creds.client_id)
        .finish();
    let resp = client
        .post(format!("{}/v1/oauth2/token", ep.auth_base.trim_end_matches('/')))
        .basic_auth(&ep.creds.client_id, Some(&ep.creds.client_secret))
        .header(reqwest::header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("TIDAL token refresh: {e}"))?;
    let v: Value =
        crate::capped::json_blocking(resp, crate::capped::SMALL_JSON_MAX).map_err(|e| e.to_string())?;
    let fresh = session_from(&v, Some(&u)).map_err(|e| e.message)?;
    let lib = library.lock().map_err(|_| "library poisoned")?;
    // Only over the session this refresh started from: one signed out (or a person removed)
    // meanwhile stays gone
    let key = who.setting(USER_KEY).ok_or_else(|| not_connected(who))?;
    let was = u.access_token.clone();
    let still = |cur: &str| serde_json::from_str::<UserSession>(cur).is_ok_and(|c| c.access_token == was);
    let raw = serde_json::to_string(&fresh).expect("session serializes");
    if !crate::vault_cache::store_refreshed(&lib, &key, still, &raw) {
        // Use what is there now, if anything
        return lib
            .get_setting(&key)
            .ok()
            .flatten()
            .and_then(|v| serde_json::from_str::<UserSession>(&v).ok())
            .map(|c| c.access_token)
            .ok_or_else(|| not_connected(who));
    }
    Ok(fresh.access_token)
}

/// Open `tidal:track:<id>` for playback: fetch the stream manifest with the
/// user's token, then read the HLS segments as one FLAC/AAC stream.
pub(crate) fn open_track_blocking(
    library: &pm_library::LibraryLock,
    endpoints: &SharedEndpoints,
    id: &str,
    who: &Who,
) -> Result<Box<dyn pm_zones::FrameSource>, pm_zones::SourceError> {
    let uri = format!("{TRACK_URI_PREFIX}{id}");
    let err = |reason: String| pm_zones::SourceError::Open {
        uri: uri.clone(),
        reason,
    };
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(err("malformed TIDAL track id".into()));
    }
    let ep = endpoints
        .read()
        .map_err(|_| err("endpoints poisoned".into()))?
        .clone();
    // Full tracks (unofficial) first when the owner switched it on; any trouble falls back to the
    // official path (a preview) and is noted
    let full = crate::tidal_unofficial::open_blocking(library, &ep, id, who);
    crate::tidal_unofficial::record(library, who, &full);
    match full {
        Ok(Some(f)) => {
            // open_blocking logged what TIDAL answered
            if let Ok(lib) = library.lock() {
                let _ = who.put(&lib, PLAYBACK_LIMIT_KEY, None);
            }
            // DASH seeks by segment; a single file streams as it comes
            // (read ahead of playback, holding the account's turn until it is all in)
            return match f.segments {
                Some(segs) => crate::sources::frame_source_from_read_ahead_segments(
                    f.reader,
                    f.control,
                    segs,
                    Some(f.ext),
                    &uri,
                ),
                None => crate::sources::frame_source_from_read_ahead(f.reader, Some(f.ext), &uri),
            };
        }
        Ok(None) => {}
        // Given up while it waited its turn (the zone moved on): nothing else is opened
        Err(_) if pm_sources::readahead::is_cancelled() => return Err(err("the play was given up".into())),
        // (it opens again at its turn, with a fresh sign-in: never the preview in its place)
        Err(pm_sources::tidal::full::FullError::Track(m)) if m.contains("ran out while the song waited") => {
            return Err(err(m));
        }
        Err(pm_sources::tidal::full::FullError::PlayingElsewhere(reason)) => {
            return Err(pm_zones::SourceError::Stopped { uri, reason });
        }
        Err(e) => tracing::warn!(
            track = id,
            "TIDAL full track not available, playing the official stream: {e:?}"
        ),
    }
    if !ep.creds.configured() {
        return Err(err("TIDAL is not configured on this node".into()));
    }
    let client = crate::sources::http_client();
    let token = user_token_blocking(library, &ep, client, who).map_err(err)?;
    let resp = client
        .get(format!(
            "{}/trackManifests/{id}",
            ep.api_base.trim_end_matches('/')
        ))
        .bearer_auth(&token)
        .header(reqwest::header::ACCEPT, ACCEPT)
        .query(&[
            ("adaptive", "false"),
            ("formats", "FLAC_HIRES,FLAC,AACLC"),
            ("manifestType", "HLS"),
            ("uriScheme", "HTTPS"),
            ("usage", "PLAYBACK"),
        ])
        .send()
        .map_err(|e| err(format!("manifest request: {e}")))?;
    let status = resp.status();
    let v: Value = crate::capped::json_blocking(resp, crate::capped::PLAYBACK_JSON_MAX)
        .map_err(|e| err(format!("manifest body: {e}")))?;
    if tidal_official_elsewhere(status, &v) {
        return Err(pm_zones::SourceError::Stopped {
            uri,
            reason: "TIDAL is playing on another device with this account".into(),
        });
    }
    let m = parse_manifest(&v).map_err(err)?;
    if m.drm {
        return Err(err(
            "TIDAL serves this track DRM-protected; bit-perfect playback is not possible".into(),
        ));
    }
    let limit = if m.presentation == "FULL" {
        None
    } else {
        tracing::warn!(
            track = id,
            reason = ?m.preview_reason,
            "TIDAL serves a preview, not the full track"
        );
        Some(m.preview_reason.clone().unwrap_or_else(|| m.presentation.clone()))
    };
    if let Ok(lib) = library.lock() {
        let _ = who.put(&lib, PLAYBACK_LIMIT_KEY, limit.as_deref());
    }
    tracing::info!(track = id, formats = ?m.formats, presentation = %m.presentation, "TIDAL manifest");
    let segs = crate::hls::open_segments(client, &m.uri).map_err(|m| {
        if pm_sources::readahead::is_elsewhere_text(&m) {
            pm_zones::SourceError::Stopped {
                uri: uri.clone(),
                reason: "TIDAL is playing on another device with this account".into(),
            }
        } else {
            err(m)
        }
    })?;
    let ext = if m.formats.iter().any(|f| f.starts_with("FLAC")) {
        Some("m4a")
    } else {
        Some("aac")
    };
    crate::sources::frame_source_from_segments(segs, ext, &uri)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn started_sign_ins_wait_ten_minutes_and_only_so_many() {
        let t0 = std::time::Instant::now();
        let at = |ms: u64| t0 + std::time::Duration::from_millis(ms);
        let mut m: HashMap<String, std::time::Instant> = HashMap::new();
        m.insert("old".into(), t0);
        make_room(&mut m, |t| *t, t0 + SIGN_IN_FOR);
        assert!(m.is_empty(), "over 10 minutes old: gone");
        for i in 0..SIGN_IN_MAX as u64 {
            make_room(&mut m, |t| *t, at(i));
            m.insert(format!("s{i}"), at(i));
        }
        assert_eq!(m.len(), SIGN_IN_MAX);
        make_room(&mut m, |t| *t, at(SIGN_IN_MAX as u64));
        assert_eq!(m.len(), SIGN_IN_MAX - 1);
        assert!(!m.contains_key("s0") && m.contains_key("s1"), "the oldest goes");
    }

    /// One person's started sign-ins make room among their own: nobody else's goes for them.
    #[test]
    fn one_person_has_only_a_few_sign_ins_waiting() {
        let t0 = std::time::Instant::now();
        let at = |ms: u64| t0 + std::time::Duration::from_millis(ms);
        // (whose, when started)
        let mut m: HashMap<String, (&str, std::time::Instant)> = HashMap::new();
        m.insert("owner".into(), ("owner", t0));
        for i in 0..40u64 {
            make_room_of(&mut m, |p| p.1, |p| p.0 == "anna");
            make_room(&mut m, |p| p.1, at(i + 1));
            m.insert(format!("a{i}"), ("anna", at(i + 1)));
        }
        assert!(m.contains_key("owner"), "the owner's still waits");
        let hers: Vec<&String> = m.iter().filter(|(_, p)| p.0 == "anna").map(|(k, _)| k).collect();
        assert_eq!(hers.len(), SIGN_IN_EACH, "{hers:?}");
        assert!(
            m.contains_key("a39") && !m.contains_key("a35"),
            "her newest are kept"
        );
    }

    #[test]
    fn manifests_parse() {
        let v = serde_json::json!({"data": {"attributes": {"uri": "https://cdn/m.m3u8", "formats": ["FLAC"], "trackPresentation": "FULL"}}});
        let m = parse_manifest(&v).unwrap();
        assert_eq!(m.uri, "https://cdn/m.m3u8");
        assert!(!m.drm);
        let v = serde_json::json!({"data": {"attributes": {"uri": "u", "trackPresentation": "PREVIEW", "previewReason": "FULL_REQUIRES_SUBSCRIPTION", "drmData": {"system": "WIDEVINE"}}}});
        let m = parse_manifest(&v).unwrap();
        assert!(m.drm);
        assert_eq!(m.preview_reason.as_deref(), Some("FULL_REQUIRES_SUBSCRIPTION"));
        assert!(parse_manifest(&serde_json::json!({"errors": [{"detail": "no"}]}))
            .unwrap_err()
            .contains("no"));
    }

    #[test]
    fn iso_durations() {
        assert_eq!(duration_ms("PT4M32S"), Some(272_000));
        assert_eq!(duration_ms("PT1H21S"), Some(3_621_000));
        assert_eq!(duration_ms("PT2.5S"), Some(2_500));
        assert_eq!(duration_ms("4M"), None);
    }

    #[test]
    fn user_id_from_jwt_claim() {
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(br#"{"uid":12345,"sub":"x"}"#);
        let token = format!("h.{payload}.s");
        assert_eq!(
            user_id_from(&serde_json::json!({}), &token).as_deref(),
            Some("12345")
        );
        assert_eq!(
            user_id_from(&serde_json::json!({"user_id": 7}), "nojwt").as_deref(),
            Some("7")
        );
    }

    async fn tidal_oversized_state(stated: bool) -> (tempfile::TempDir, Arc<NodeState>) {
        let base = crate::capped::test_http::serve(move |line| {
            let path = line.split_whitespace().nth(1).unwrap_or("");
            if path.starts_with("/v1/oauth2/token") {
                crate::capped::test_http::MockReply::Oversized {
                    status: "200 OK",
                    content_type: "application/json",
                    stated_len: stated,
                    prefix: br#"{"access_token":"t","expires_in":3600"#,
                    suffix: b"}",
                    total_len: crate::capped::SMALL_JSON_MAX + 1,
                }
            } else if path.starts_with("/trackManifests/") {
                crate::capped::test_http::MockReply::Oversized {
                    status: "200 OK",
                    content_type: "application/json",
                    stated_len: stated,
                    prefix: br#"{"data":{"attributes":{"uri":"u","trackPresentation":"PREVIEW","drmData":{"system":"WIDEVINE"}}}"#,
                    suffix: b"}",
                    total_len: crate::capped::PLAYBACK_JSON_MAX + 1,
                }
            } else {
                crate::capped::test_http::MockReply::Oversized {
                    status: "200 OK",
                    content_type: "application/json",
                    stated_len: stated,
                    prefix: br#"{"data":[]"#,
                    suffix: b"}",
                    total_len: crate::capped::SERVICE_JSON_MAX + 1,
                }
            }
        });
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        {
            let mut ep = s.tidal.write().unwrap();
            ep.api_base = base.clone();
            ep.auth_base = base;
            ep.creds = TidalCredentials {
                client_id: "cid".into(),
                client_secret: "sec".into(),
                scopes: String::new(),
            };
        }
        store_user(
            &s,
            &Who::Owner,
            Some(&UserSession {
                access_token: "u-tok".into(),
                refresh_token: None,
                expires_at: now_unix() + 3600,
                user_id: Some("42".into()),
                country: None,
                scope: String::new(),
                access_tier: None,
            }),
        )
        .unwrap();
        (dir, s)
    }

    async fn check_finish_users_oversized(stated: bool) {
        use std::sync::atomic::{AtomicBool, Ordering};
        let asked_user = Arc::new(AtomicBool::new(false));
        let asked = asked_user.clone();
        let base = crate::capped::test_http::serve(move |line| {
            let path = line.split_whitespace().nth(1).unwrap_or("");
            if path.starts_with("/v1/oauth2/token") {
                crate::capped::test_http::MockReply::Small(
                    "200 OK",
                    "application/json",
                    br#"{"access_token":"tok","expires_in":3600,"user_id":99}"#.to_vec(),
                )
            } else {
                asked.store(true, Ordering::SeqCst);
                crate::capped::test_http::MockReply::Oversized {
                    status: "200 OK",
                    content_type: "application/json",
                    stated_len: stated,
                    prefix: br#"{"data":{"attributes":{"country":"DE"}}"#,
                    suffix: b"}",
                    total_len: crate::capped::SMALL_JSON_MAX + 1,
                }
            }
        });
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        {
            let mut ep = s.tidal.write().unwrap();
            ep.api_base = base.clone();
            ep.auth_base = base;
            ep.creds = TidalCredentials {
                client_id: "cid".into(),
                client_secret: "sec".into(),
                scopes: String::new(),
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
                error_description: None,
            },
            crate::accounts::LoginFinish::Pasted(Who::Owner),
        )
        .await
        .unwrap();
        assert!(asked_user.load(Ordering::SeqCst));
        assert_eq!(load_user(&s, &Who::Owner).unwrap().country, None);
    }

    fn blocking_tidal_setup(stated: bool, expired: bool) -> (pm_library::LibraryLock, TidalEndpoints) {
        let base = crate::capped::test_http::serve(move |line| {
            let path = line.split_whitespace().nth(1).unwrap_or("");
            if path.starts_with("/v1/oauth2/token") {
                crate::capped::test_http::MockReply::Oversized {
                    status: "200 OK",
                    content_type: "application/json",
                    stated_len: stated,
                    prefix: br#"{"access_token":"fresh","expires_in":3600"#,
                    suffix: b"}",
                    total_len: crate::capped::SMALL_JSON_MAX + 1,
                }
            } else {
                crate::capped::test_http::MockReply::Oversized {
                    status: "200 OK",
                    content_type: "application/json",
                    stated_len: stated,
                    prefix: br#"{"data":{"attributes":{"uri":"u","trackPresentation":"PREVIEW","drmData":{"system":"WIDEVINE"}}}"#,
                    suffix: b"}",
                    total_len: crate::capped::PLAYBACK_JSON_MAX + 1,
                }
            }
        });
        let lib = pm_library::LibraryLock::new(pm_library::Library::open_in_memory().unwrap());
        let sess = UserSession {
            access_token: "ok".into(),
            refresh_token: Some("rt".into()),
            expires_at: if expired { 1 } else { now_unix() + 3600 },
            user_id: Some("42".into()),
            country: None,
            scope: String::new(),
            access_tier: None,
        };
        lib.lock()
            .unwrap()
            .set_setting(USER_KEY, &serde_json::to_string(&sess).unwrap())
            .unwrap();
        let ep = TidalEndpoints {
            creds: TidalCredentials {
                client_id: "cid".into(),
                client_secret: "sec".into(),
                scopes: String::new(),
            },
            api_base: base.clone(),
            auth_base: base,
            login_base: String::new(),
            v1_base: String::new(),
            browser_client: None,
        };
        (lib, ep)
    }

    #[tokio::test]
    async fn token_request_stated_oversized_is_refused() {
        let (_dir, s) = tidal_oversized_state(true).await;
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
        let (_dir, s) = tidal_oversized_state(false).await;
        let e = token_request(&s, &[("grant_type", "client_credentials")])
            .await
            .unwrap_err();
        assert!(e.message.contains(&format!(
            "longer than {} KiB",
            crate::capped::SMALL_JSON_MAX >> 10
        )));
    }

    #[tokio::test]
    async fn token_request_public_stated_oversized_is_refused() {
        let (_dir, s) = tidal_oversized_state(true).await;
        let (st, msg) = token_request_public(&s, &[("grant_type", "client_credentials")])
            .await
            .unwrap_err();
        assert_eq!(st, 200);
        assert!(msg.contains(&format!(
            "longer than {} KiB",
            crate::capped::SMALL_JSON_MAX >> 10
        )));
    }

    #[tokio::test]
    async fn token_request_public_unstated_oversized_is_refused() {
        let (_dir, s) = tidal_oversized_state(false).await;
        let (st, msg) = token_request_public(&s, &[("grant_type", "client_credentials")])
            .await
            .unwrap_err();
        assert_eq!(st, 200);
        assert!(msg.contains(&format!(
            "longer than {} KiB",
            crate::capped::SMALL_JSON_MAX >> 10
        )));
    }

    #[tokio::test]
    async fn get_json_stated_oversized_is_refused() {
        let (_dir, s) = tidal_oversized_state(true).await;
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
        let (_dir, s) = tidal_oversized_state(false).await;
        let e = crate::accounts::as_owner(get_json(&s, "/tracks/1", &[]))
            .await
            .unwrap_err();
        assert!(e.message.contains(&format!(
            "longer than {} KiB",
            crate::capped::SERVICE_JSON_MAX >> 10
        )));
    }

    #[tokio::test]
    async fn finish_login_users_stated_oversized_is_ignored() {
        check_finish_users_oversized(true).await;
    }

    #[tokio::test]
    async fn finish_login_users_unstated_oversized_is_ignored() {
        check_finish_users_oversized(false).await;
    }

    #[tokio::test]
    async fn stream_manifest_stated_oversized_is_refused() {
        let (_dir, s) = tidal_oversized_state(true).await;
        let e = stream(
            State(s),
            axum::Extension(crate::accounts::Caller {
                role: crate::accounts::Role::Owner,
                key: None,
            }),
            axum::extract::Path("1".into()),
            axum::http::HeaderMap::new(),
        )
        .await
        .unwrap_err();
        assert!(e.message.contains(&format!(
            "longer than {} KiB",
            crate::capped::PLAYBACK_JSON_MAX >> 10
        )));
    }

    #[tokio::test]
    async fn stream_manifest_unstated_oversized_is_refused() {
        let (_dir, s) = tidal_oversized_state(false).await;
        let e = stream(
            State(s),
            axum::Extension(crate::accounts::Caller {
                role: crate::accounts::Role::Owner,
                key: None,
            }),
            axum::extract::Path("1".into()),
            axum::http::HeaderMap::new(),
        )
        .await
        .unwrap_err();
        assert!(e.message.contains(&format!(
            "longer than {} KiB",
            crate::capped::PLAYBACK_JSON_MAX >> 10
        )));
    }

    #[test]
    fn user_token_blocking_stated_oversized_is_refused() {
        let (lib, ep) = blocking_tidal_setup(true, true);
        let e = user_token_blocking(&lib, &ep, crate::sources::http_client(), &Who::Owner).unwrap_err();
        assert!(e.contains(&format!(
            "longer than {} KiB",
            crate::capped::SMALL_JSON_MAX >> 10
        )));
    }

    #[test]
    fn user_token_blocking_unstated_oversized_is_refused() {
        let (lib, ep) = blocking_tidal_setup(false, true);
        let e = user_token_blocking(&lib, &ep, crate::sources::http_client(), &Who::Owner).unwrap_err();
        assert!(e.contains(&format!(
            "longer than {} KiB",
            crate::capped::SMALL_JSON_MAX >> 10
        )));
    }

    #[test]
    fn open_track_blocking_stated_oversized_is_refused() {
        let (lib, ep) = blocking_tidal_setup(true, false);
        let sep = Arc::new(std::sync::RwLock::new(ep));
        let err = match open_track_blocking(&lib, &sep, "1", &Who::Owner) {
            Ok(_) => panic!("expected error"),
            Err(e) => e,
        };
        assert!(err.to_string().contains(&format!(
            "longer than {} KiB",
            crate::capped::PLAYBACK_JSON_MAX >> 10
        )));
    }

    #[test]
    fn open_track_blocking_unstated_oversized_is_refused() {
        let (lib, ep) = blocking_tidal_setup(false, false);
        let sep = Arc::new(std::sync::RwLock::new(ep));
        let err = match open_track_blocking(&lib, &sep, "1", &Who::Owner) {
            Ok(_) => panic!("expected error"),
            Err(e) => e,
        };
        assert!(err.to_string().contains(&format!(
            "longer than {} KiB",
            crate::capped::PLAYBACK_JSON_MAX >> 10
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
            if path.starts_with("/v1/oauth2/token") {
                return match cur {
                    0 => crate::capped::test_http::MockReply::Small(
                        "401 Unauthorized",
                        "application/json",
                        br#"{"error":"invalid_client"}"#.to_vec(),
                    ),
                    _ => crate::capped::test_http::MockReply::Small(
                        "503 Service Unavailable",
                        "text/plain",
                        b"down".to_vec(),
                    ),
                };
            }
            match cur {
                0 => crate::capped::test_http::MockReply::Small(
                    "401 Unauthorized",
                    "application/json",
                    br#"{"errors":[{"detail":"bad token"}]}"#.to_vec(),
                ),
                1 => crate::capped::test_http::MockReply::Small(
                    "404 Not Found",
                    "application/json",
                    br#"{"errors":[{"detail":"missing"}]}"#.to_vec(),
                ),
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
                            br#"{"data":{"id":"1"}}"#.to_vec(),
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
            let mut ep = s.tidal.write().unwrap();
            ep.api_base = base.clone();
            ep.auth_base = base;
            ep.creds = TidalCredentials {
                client_id: "cid".into(),
                client_secret: "sec".into(),
                scopes: String::new(),
            };
        }
        store_user(
            &s,
            &Who::Owner,
            Some(&UserSession {
                access_token: "u-tok".into(),
                refresh_token: None,
                expires_at: now_unix() + 3600,
                user_id: Some("42".into()),
                country: None,
                scope: String::new(),
                access_tier: None,
            }),
        )
        .unwrap();

        mode.store(0, Ordering::SeqCst);
        assert_eq!(
            token_request_public(&s, &[("grant_type", "client_credentials")])
                .await
                .unwrap_err()
                .0,
            401
        );
        let e = crate::accounts::as_owner(get_json(&s, "/tracks/1", &[]))
            .await
            .unwrap_err();
        assert!(
            e.message.contains("401") && e.message.contains("bad token"),
            "{}",
            e.message
        );

        mode.store(1, Ordering::SeqCst);
        assert_eq!(
            token_request_public(&s, &[("grant_type", "client_credentials")])
                .await
                .unwrap_err()
                .0,
            503
        );
        let e = crate::accounts::as_owner(get_json(&s, "/tracks/1", &[]))
            .await
            .unwrap_err();
        assert_eq!(e.status, StatusCode::NOT_FOUND);

        mode.store(2, Ordering::SeqCst);
        assert_eq!(
            crate::accounts::as_owner(get_json(&s, "/tracks/1", &[]))
                .await
                .unwrap()["data"]["id"],
            "1"
        );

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

    #[test]
    fn tidal_official_elsewhere_ignores_429_and_5xx() {
        let payload = serde_json::json!({
            "userMessage": "Concurrent request limit reached on another device",
            "subStatus": 4010
        });
        assert!(!tidal_official_elsewhere(
            reqwest::StatusCode::TOO_MANY_REQUESTS,
            &payload
        ));
        assert!(!tidal_official_elsewhere(
            reqwest::StatusCode::BAD_GATEWAY,
            &payload
        ));
        assert!(!tidal_official_elsewhere(
            reqwest::StatusCode::SERVICE_UNAVAILABLE,
            &payload
        ));
        assert!(tidal_official_elsewhere(reqwest::StatusCode::CONFLICT, &payload));
    }
}
