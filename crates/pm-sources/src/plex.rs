//! Your Plex Media Server as a source, shared between `pm-api` (node) and `pm-offline` (phone
//! mode).

use crate::media_server::{
    capped_json, capped_json_small, capped_json_with, clean_server_url, valid_header_token, CAP_LIST,
    CAP_SMALL,
};
use crate::types::{SourceHit, SourceItem, SourceTrack};
use crate::SourceError;
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;

pub const SOURCE_ID: &str = "plex";
pub const TRACK_URI_PREFIX: &str = "plex:track:";
pub const SETTING: &str = "plex.server";
pub const CLIENT_ID_SETTING: &str = "plex.client_id";
pub const PRODUCT: &str = "Odeion";
pub const PLEX_TV: &str = "https://plex.tv";
const AUTH_APP: &str = "https://app.plex.tv/auth";

fn default_true() -> bool {
    true
}

/// The connected server. `Debug` never shows the token.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Server {
    pub url: String,
    pub token: String,
    #[serde(default)]
    pub server_name: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub machine_id: Option<String>,
    /// The plex.tv account, when signed in with Plex.
    #[serde(default)]
    pub user: Option<String>,
    /// Whether this server is owned by the signed-in Plex account (shared third-party servers are guarded).
    #[serde(default = "default_true")]
    pub owned: bool,
}

impl Default for Server {
    fn default() -> Self {
        Self {
            url: String::new(),
            token: String::new(),
            server_name: None,
            version: None,
            machine_id: None,
            user: None,
            owned: true,
        }
    }
}

/// Selects the right async HTTP client for a Plex server (enforcing public HTTPS + DNS guard on `!owned` servers).
pub fn async_client_for(
    srv: &Server,
    allow: &crate::guarded::TestAllow,
) -> Result<reqwest::Client, SourceError> {
    if !srv.owned {
        crate::guarded::parse_shared_https_url(&srv.url, allow)?;
        Ok(crate::guarded::same_origin_async_client(
            Some(Duration::from_secs(20)),
            allow.clone(),
        ))
    } else {
        Ok(crate::media_server::async_client_for(&srv.url))
    }
}

/// Selects the right blocking HTTP client for a Plex server (enforcing public HTTPS + DNS guard on `!owned` servers).
pub fn blocking_client_for(
    srv: &Server,
    allow: &crate::guarded::TestAllow,
    timeout: Duration,
) -> Result<reqwest::blocking::Client, SourceError> {
    if !srv.owned {
        crate::guarded::parse_shared_https_url(&srv.url, allow)?;
        Ok(crate::guarded::same_origin_blocking_client(
            timeout,
            allow.clone(),
        ))
    } else if srv.url.starts_with("http://") {
        Ok(crate::media_server::local_blocking_client())
    } else {
        Ok(crate::media_server::blocking_client())
    }
}

/// Validates a persisted or vault-loaded [`Server`].
pub fn validate_server(srv: &Server, allow: &crate::guarded::TestAllow) -> Result<(), SourceError> {
    clean_server_url(&srv.url, false)?;
    valid_header_token(&srv.token, "bad Plex token")?;
    if !srv.owned {
        crate::guarded::parse_shared_https_url(&srv.url, allow)?;
    }
    Ok(())
}

impl std::fmt::Debug for Server {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Server")
            .field("url", &self.url)
            .field("server_name", &self.server_name)
            .field("token", &"<set>")
            .finish()
    }
}

/// The connected Plex as the UI sees it: never the token.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PlexView {
    pub connected: bool,
    pub url: Option<String>,
    pub server_name: Option<String>,
    pub version: Option<String>,
    pub user: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct PlexConnect {
    pub url: String,
    pub token: String,
}

/// A sign-in in progress: open `auth_url`, approve, then poll `GET …/pin/{id}`.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PlexPin {
    pub id: u64,
    pub code: String,
    pub auth_url: String,
}

/// Where a sign-in stands.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PlexPinStatus {
    /// `waiting`, `connected` or `expired`.
    pub status: String,
    pub server: PlexView,
}

pub fn track_uri(id: &str) -> String {
    format!("{TRACK_URI_PREFIX}{id}")
}

fn upstream(e: impl std::fmt::Display) -> SourceError {
    SourceError::new(StatusCode::BAD_GATEWAY, format!("Plex: {e}"))
}

/// Plex rating keys are numbers.
pub fn valid_id(id: &str) -> Result<&str, SourceError> {
    if id.is_empty() || id.len() > 20 || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Err(SourceError::bad_request("bad Plex id"));
    }
    Ok(id)
}

/// The headers Plex asks of every client.
pub fn with_headers(
    rb: reqwest::RequestBuilder,
    client_id: &str,
    token: Option<&str>,
) -> reqwest::RequestBuilder {
    let rb = rb
        .header(reqwest::header::ACCEPT, "application/json")
        .header("X-Plex-Product", PRODUCT)
        .header("X-Plex-Version", env!("CARGO_PKG_VERSION"))
        .header("X-Plex-Client-Identifier", client_id);
    match token {
        Some(t) => rb.header("X-Plex-Token", t),
        None => rb,
    }
}

pub fn blocking_with_headers(
    rb: reqwest::blocking::RequestBuilder,
    client_id: &str,
    token: Option<&str>,
) -> reqwest::blocking::RequestBuilder {
    let rb = rb
        .header(reqwest::header::ACCEPT, "application/json")
        .header("X-Plex-Product", PRODUCT)
        .header("X-Plex-Version", env!("CARGO_PKG_VERSION"))
        .header("X-Plex-Client-Identifier", client_id);
    match token {
        Some(t) => rb.header("X-Plex-Token", t),
        None => rb,
    }
}

pub async fn get_capped(
    http: &reqwest::Client,
    client_id: &str,
    srv: &Server,
    path: &str,
    query: &[(&str, &str)],
    max_bytes: usize,
) -> Result<Value, SourceError> {
    let resp = with_headers(
        http.get(format!("{}{path}", srv.url.trim_end_matches('/'))),
        client_id,
        Some(&srv.token),
    )
    .query(query)
    .send()
    .await
    .map_err(|e| upstream(e.without_url()))?;
    match resp.status() {
        st if st.is_success() => capped_json_with(resp, max_bytes).await.map_err(upstream),
        StatusCode::UNAUTHORIZED => Err(SourceError::new(
            StatusCode::PRECONDITION_FAILED,
            "Plex no longer accepts this token: connect again (Settings › Music services)",
        )),
        StatusCode::NOT_FOUND => Err(SourceError::not_found("Plex has no such item")),
        st => Err(upstream(format!("{path} answered {st}"))),
    }
}

pub async fn get(
    http: &reqwest::Client,
    client_id: &str,
    srv: &Server,
    path: &str,
    query: &[(&str, &str)],
) -> Result<Value, SourceError> {
    get_capped(http, client_id, srv, path, query, CAP_LIST).await
}

/// Plex names pictures `/library/metadata/<id>/thumb/<version>`, relayed as
/// `/v1/sources/plex/cover/<id>/<version>`.
pub fn cover_path(thumb: &str) -> Option<String> {
    let rest = thumb.strip_prefix("/library/metadata/")?;
    let (id, ver) = rest.split_once("/thumb/")?;
    (valid_id(id).is_ok() && valid_id(ver).is_ok()).then(|| format!("/v1/sources/plex/cover/{id}/{ver}"))
}

pub fn upstream_cover_url(srv: &Server, id: &str, ver: &str) -> String {
    format!(
        "{}/library/metadata/{id}/thumb/{ver}",
        srv.url.trim_end_matches('/')
    )
}

fn str_of(v: &Value, k: &str) -> Option<String> {
    match &v[k] {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

pub fn metadata(v: &Value) -> &[Value] {
    v["MediaContainer"]["Metadata"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn artist_of(v: &Value) -> Option<String> {
    str_of(v, "originalTitle").or_else(|| str_of(v, "grandparentTitle"))
}

fn image_of(v: &Value) -> Option<String> {
    ["thumb", "parentThumb", "grandparentThumb"]
        .iter()
        .find_map(|k| v[*k].as_str().and_then(cover_path))
}

fn year_of(v: &Value) -> Option<i32> {
    v["year"]
        .as_i64()
        .or_else(|| v["parentYear"].as_i64())
        .map(|y| y as i32)
}

pub fn hit(v: &Value) -> Option<SourceHit> {
    let id = str_of(v, "ratingKey")?;
    let kind = match v["type"].as_str()? {
        "track" => "track",
        "album" => "album",
        _ => return None,
    };
    Some(SourceHit {
        id: format!("{kind}:{id}"),
        title: str_of(v, "title")?,
        creator: if kind == "album" {
            str_of(v, "parentTitle")
        } else {
            artist_of(v)
        },
        year: year_of(v),
        downloads: v["viewCount"].as_u64(),
        image: image_of(v),
        kind: kind.into(),
        duration_ms: v["duration"].as_u64(),
        library_artist_id: None,
        isrc: None,
        upc: None,
        library_track_id: None,
        library_album_id: None,
        uri: (kind == "track").then(|| track_uri(&id)),
        album: (kind == "track").then(|| str_of(v, "parentTitle")).flatten(),
        album_url: None,
        url: String::new(),
    })
}

fn format_of(v: &Value) -> String {
    let m = &v["Media"][0];
    let codec = m["audioCodec"].as_str().or(m["container"].as_str());
    match (codec, m["bitrate"].as_u64()) {
        (Some(c), Some(b)) => format!("{} {b} kbps (Plex)", c.to_uppercase()),
        (Some(c), None) => format!("{} (Plex)", c.to_uppercase()),
        _ => "Plex".into(),
    }
}

pub fn source_track(v: &Value, n: u32) -> Option<SourceTrack> {
    let id = str_of(v, "ratingKey")?;
    Some(SourceTrack {
        title: str_of(v, "title")?,
        track_no: v["index"].as_u64().map(|t| t as u32).or(Some(n)),
        disc_no: v["parentIndex"].as_u64().map(|d| d as u32),
        duration_ms: v["duration"].as_u64(),
        format: format_of(v),
        url: track_uri(&id),
        artist: artist_of(v),
        image: image_of(v),
        album: str_of(v, "parentTitle"),
        album_url: None,
    })
}

/// Decodes ASCII `%XX` sequences in a single path segment; returns `None` on invalid `%` or disallowed decoded bytes.
fn clean_part_filename(raw: &str) -> Option<String> {
    if raw.is_empty()
        || raw == "."
        || raw == ".."
        || raw.contains('/')
        || raw
            .bytes()
            .any(|b| b.is_ascii_control() || matches!(b, b' ' | b'?' | b'#' | b'\\'))
    {
        return None;
    }
    let bytes = raw.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hi = *bytes.get(i + 1)? as char;
            let lo = *bytes.get(i + 2)? as char;
            let h = hi.to_digit(16)? as u8;
            let l = lo.to_digit(16)? as u8;
            let b = (h << 4) | l;
            if b.is_ascii_control() || matches!(b, b'/' | b'\\' | b'?' | b'#' | 0x7f) {
                return None;
            }
            decoded.push(b);
            i += 3;
        } else {
            decoded.push(bytes[i]);
            i += 1;
        }
    }
    let dec = std::str::from_utf8(&decoded).ok()?;
    if dec.is_empty() || dec == "." || dec == ".." {
        return None;
    }
    Some(raw.to_string())
}

/// The original file's path on the server (`/library/parts/<id>/<ver>/<file>`).
pub fn part_key(v: &Value) -> Option<String> {
    let k = v["Media"][0]["Part"][0]["key"].as_str()?;
    let rest = k.strip_prefix("/library/parts/")?;
    let mut segs = rest.splitn(4, '/');
    let part_id = segs.next()?;
    let ver = segs.next()?;
    let file = segs.next()?;
    if segs.next().is_some() || valid_id(part_id).is_err() || valid_id(ver).is_err() {
        return None;
    }
    let _ = clean_part_filename(file)?;
    Some(k.to_string())
}

pub async fn track_part_url(
    http: &reqwest::Client,
    client_id: &str,
    srv: &Server,
    id: &str,
) -> Result<String, SourceError> {
    let id = valid_id(id)?;
    let meta = get_capped(
        http,
        client_id,
        srv,
        &format!("/library/metadata/{id}"),
        &[],
        CAP_SMALL,
    )
    .await?;
    let key = metadata(&meta)
        .first()
        .and_then(part_key)
        .ok_or_else(|| SourceError::not_found("Plex has no file for this track"))?;
    let base = reqwest::Url::parse(srv.url.trim_end_matches('/'))
        .map_err(|_| SourceError::bad_request("bad Plex server URL"))?;
    let base_path = base.path().trim_end_matches('/');
    let expected_prefix = format!("{base_path}/library/parts/");
    let joined_str = format!("{}{key}", srv.url.trim_end_matches('/'));
    let joined = reqwest::Url::parse(&joined_str)
        .map_err(|_| SourceError::new(StatusCode::BAD_GATEWAY, "Plex returned an invalid part URL"))?;
    if !joined.path().starts_with(&expected_prefix) {
        return Err(SourceError::new(
            StatusCode::BAD_GATEWAY,
            "Plex returned an invalid file path",
        ));
    }
    Ok(joined.into())
}

pub fn view(srv: Option<&Server>) -> PlexView {
    PlexView {
        connected: srv.is_some(),
        url: srv.map(|v| v.url.clone()),
        server_name: srv.and_then(|v| v.server_name.clone()),
        version: srv.and_then(|v| v.version.clone()),
        user: srv.and_then(|v| v.user.clone()),
    }
}

pub async fn search(
    http: &reqwest::Client,
    client_id: &str,
    srv: &Server,
    term: &str,
    limit: u32,
) -> Result<Vec<SourceHit>, SourceError> {
    let cap = limit.clamp(1, 100);
    let n = cap.to_string();
    let v = get(
        http,
        client_id,
        srv,
        "/hubs/search",
        &[("query", term), ("limit", &n)],
    )
    .await?;
    let mut out: Vec<SourceHit> = v["MediaContainer"]["Hub"]
        .as_array()
        .map(|hubs| {
            hubs.iter()
                .filter(|h| matches!(h["type"].as_str(), Some("album" | "track")))
                .filter_map(|h| h["Metadata"].as_array())
                .flat_map(|a| a.iter())
                .take(200)
                .filter_map(hit)
                .collect()
        })
        .unwrap_or_default();
    out.sort_by_key(|h| h.kind != "album");
    out.truncate(cap as usize * 2);
    Ok(out)
}

pub async fn item(
    http: &reqwest::Client,
    client_id: &str,
    srv: &Server,
    id: &str,
) -> Result<SourceItem, SourceError> {
    let (kind, raw) = id.split_once(':').unwrap_or(("track", id));
    let raw = valid_id(raw)?;
    let doc = get_capped(
        http,
        client_id,
        srv,
        &format!("/library/metadata/{raw}"),
        &[],
        CAP_SMALL,
    )
    .await?;
    let it = metadata(&doc)
        .first()
        .ok_or_else(|| SourceError::not_found("Plex has no such item"))?;
    match kind {
        "album" => {
            const MAX_ALBUM_TRACKS: usize = 500;
            let children = get(
                http,
                client_id,
                srv,
                &format!("/library/metadata/{raw}/children"),
                &[("X-Plex-Container-Start", "0"), ("X-Plex-Container-Size", "500")],
            )
            .await?;
            let raw_list = metadata(&children);
            let raw_len = raw_list.len();
            let declared = children["MediaContainer"]["totalSize"]
                .as_u64()
                .or_else(|| it["leafCount"].as_u64())
                .map(|n| n as usize)
                .unwrap_or(raw_len)
                .max(raw_len);
            let tracks = raw_list
                .iter()
                .take(MAX_ALBUM_TRACKS)
                .enumerate()
                .filter_map(|(i, t)| source_track(t, i as u32 + 1))
                .collect();
            let truncated = declared > raw_len.min(MAX_ALBUM_TRACKS);
            Ok(SourceItem {
                source: SOURCE_ID.into(),
                id: format!("album:{raw}"),
                title: str_of(it, "title").unwrap_or_else(|| "Untitled".into()),
                creator: str_of(it, "parentTitle"),
                year: year_of(it),
                description: str_of(it, "summary"),
                licence: None,
                image: image_of(it),
                url: String::new(),
                tracks,
                library_album_id: None,
                truncated,
                total_tracks: truncated.then_some(declared),
            })
        }
        "track" => Ok(SourceItem {
            source: SOURCE_ID.into(),
            id: format!("track:{raw}"),
            title: str_of(it, "parentTitle")
                .or_else(|| str_of(it, "title"))
                .unwrap_or_else(|| "Untitled".into()),
            creator: artist_of(it),
            year: year_of(it),
            description: None,
            licence: None,
            image: image_of(it),
            url: String::new(),
            tracks: source_track(it, 1).into_iter().collect(),
            library_album_id: None,
            ..Default::default()
        }),
        _ => Err(SourceError::bad_request(
            "Plex items are track:<id> or album:<id>",
        )),
    }
}

/// Checks a server with a token: `/identity` (open) then `/` (proves token and names the server).
/// When `expected_machine_id` is given (e.g. `clientIdentifier` from plex.tv), refuses servers
/// whose `/identity` reports a different `machineIdentifier` before sending `X-Plex-Token`.
pub async fn probe(
    http: &reqwest::Client,
    client_id: &str,
    url: &str,
    token: &str,
    timeout: Duration,
    expected_machine_id: Option<&str>,
) -> Result<Server, SourceError> {
    let identity = with_headers(http.get(format!("{url}/identity")), client_id, None)
        .timeout(timeout)
        .send()
        .await
        .map_err(|e| upstream(e.without_url()))?;
    let id_doc = capped_json_small::<Value>(identity)
        .await
        .ok()
        .filter(|v| v["MediaContainer"]["machineIdentifier"].is_string())
        .ok_or_else(|| upstream("this address does not answer like a Plex Media Server"))?;
    let actual_id = str_of(&id_doc["MediaContainer"], "machineIdentifier")
        .ok_or_else(|| upstream("this address does not answer like a Plex Media Server"))?;
    if let Some(expected) = expected_machine_id {
        if actual_id != expected {
            return Err(upstream("another Plex server answered at this address"));
        }
    }
    let resp = with_headers(http.get(format!("{url}/")), client_id, Some(token))
        .timeout(timeout)
        .send()
        .await
        .map_err(|e| upstream(e.without_url()))?;
    if resp.status() == StatusCode::UNAUTHORIZED {
        return Err(SourceError::new(
            StatusCode::UNAUTHORIZED,
            "Plex refused this token",
        ));
    }
    if !resp.status().is_success() {
        return Err(upstream(format!("the server answered {}", resp.status())));
    }
    let root: Value = capped_json_small(resp).await.map_err(upstream)?;
    let mc = &root["MediaContainer"];
    let mc_id = str_of(mc, "machineIdentifier");
    if let Some(expected) = expected_machine_id {
        if mc_id.as_deref().is_some_and(|m| m != expected) {
            return Err(upstream("another Plex server answered at this address"));
        }
    }
    Ok(Server {
        url: url.to_string(),
        token: token.to_string(),
        server_name: str_of(mc, "friendlyName"),
        version: str_of(mc, "version"),
        machine_id: mc_id.or(Some(actual_id)),
        user: None,
        owned: true,
    })
}

pub async fn connect_direct(
    http: &reqwest::Client,
    client_id: &str,
    body: PlexConnect,
) -> Result<Server, SourceError> {
    connect_direct_with_local_client(http, client_id, body, crate::media_server::local_async_client()).await
}

pub async fn connect_direct_with_local_client(
    http: &reqwest::Client,
    client_id: &str,
    body: PlexConnect,
    local_http: reqwest::Client,
) -> Result<Server, SourceError> {
    let url = clean_server_url(&body.url, false)?;
    let token = valid_header_token(&body.token, "a Plex token is required")?;
    if token.len() > 200 {
        return Err(SourceError::bad_request("a Plex token is required"));
    }
    let client = if url.starts_with("http://") {
        local_http
    } else {
        http.clone()
    };
    probe(&client, client_id, &url, token, Duration::from_secs(15), None).await
}

pub async fn start_pin(
    http: &reqwest::Client,
    client_id: &str,
    tv_base: &str,
) -> Result<PlexPin, SourceError> {
    let resp = with_headers(http.post(format!("{tv_base}/api/v2/pins")), client_id, None)
        .query(&[("strong", "true")])
        .send()
        .await
        .map_err(|e| upstream(e.without_url()))?;
    if !resp.status().is_success() {
        return Err(upstream(format!("plex.tv answered {}", resp.status())));
    }
    let v: Value = capped_json_small(resp).await.map_err(upstream)?;
    let id = v["id"].as_u64().ok_or_else(|| upstream("no PIN id"))?;
    let code = str_of(&v, "code").ok_or_else(|| upstream("no PIN code"))?;
    let mut auth = reqwest::Url::parse(AUTH_APP).expect("valid");
    let frag = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("clientID", client_id)
        .append_pair("code", &code)
        .append_pair("context[device][product]", PRODUCT)
        .finish();
    auth.set_fragment(Some(&format!("?{frag}")));
    Ok(PlexPin {
        id,
        code,
        auth_url: auth.to_string(),
    })
}

/// Connections to try, in order: local HTTPS, local HTTP, direct remote HTTPS, then Plex's relay.
pub fn connection_order(res: &Value) -> Vec<String> {
    let mut cs: Vec<&Value> = res["connections"]
        .as_array()
        .map(|a| a.iter().take(20).collect())
        .unwrap_or_default();
    cs.sort_by_key(|c| {
        (
            c["relay"].as_bool().unwrap_or(false),
            !c["local"].as_bool().unwrap_or(false),
            !c["uri"].as_str().is_some_and(|u| u.starts_with("https://")),
        )
    });
    cs.iter()
        .filter_map(|c| c["uri"].as_str().map(str::to_string))
        .collect()
}

/// Result of polling a Plex PIN: either still `waiting`/`expired`, or `Ok(Some(Server))` once a
/// reachable server is chosen.
pub enum PinOutcome {
    Waiting,
    Expired,
    Connected(Server),
}

pub async fn poll_pin(
    http: &reqwest::Client,
    client_id: &str,
    tv_base: &str,
    id: u64,
    not_reachable_msg: &str,
    allow: &crate::guarded::TestAllow,
) -> Result<PinOutcome, SourceError> {
    poll_pin_with_local_client(
        http,
        client_id,
        tv_base,
        id,
        not_reachable_msg,
        allow,
        crate::media_server::local_async_client(),
    )
    .await
}

pub async fn poll_pin_with_local_client(
    http: &reqwest::Client,
    client_id: &str,
    tv_base: &str,
    id: u64,
    not_reachable_msg: &str,
    allow: &crate::guarded::TestAllow,
    local_http: reqwest::Client,
) -> Result<PinOutcome, SourceError> {
    let resp = with_headers(http.get(format!("{tv_base}/api/v2/pins/{id}")), client_id, None)
        .send()
        .await
        .map_err(|e| upstream(e.without_url()))?;
    if resp.status() == StatusCode::NOT_FOUND {
        return Ok(PinOutcome::Expired);
    }
    if !resp.status().is_success() {
        return Err(upstream(format!("plex.tv answered {}", resp.status())));
    }
    let pin: Value = capped_json_small(resp).await.map_err(upstream)?;
    let Some(account_token) = str_of(&pin, "authToken") else {
        return Ok(PinOutcome::Waiting);
    };
    let user = with_headers(
        http.get(format!("{tv_base}/api/v2/user")),
        client_id,
        Some(&account_token),
    )
    .send()
    .await
    .ok()
    .and_then(|r| r.error_for_status().ok());
    let user = match user {
        Some(r) => capped_json_small::<Value>(r)
            .await
            .ok()
            .and_then(|u| str_of(&u, "username")),
        None => None,
    };
    let res = with_headers(
        http.get(format!("{tv_base}/api/v2/resources")),
        client_id,
        Some(&account_token),
    )
    .query(&[("includeHttps", "1"), ("includeRelay", "1")])
    .send()
    .await
    .map_err(|e| upstream(e.without_url()))?;
    let res: Value = capped_json(res).await.map_err(upstream)?;
    let mut servers: Vec<&Value> = res
        .as_array()
        .map(|a| {
            a.iter()
                .take(100)
                .filter(|r| {
                    r["provides"]
                        .as_str()
                        .is_some_and(|p| p.split(',').any(|x| x == "server"))
                })
                .collect()
        })
        .unwrap_or_default();
    servers.sort_by_key(|r| !r["owned"].as_bool().unwrap_or(false));
    for r in servers {
        let owned = r["owned"].as_bool().unwrap_or(false);
        let raw_tok = match str_of(r, "accessToken") {
            Some(t) => t,
            None if owned => account_token.clone(),
            None => continue,
        };
        let Ok(token) = valid_header_token(&raw_tok, "bad Plex token") else {
            continue;
        };
        let Some(expected_id) = str_of(r, "clientIdentifier") else {
            continue;
        };
        for uri in connection_order(r) {
            let Ok(url) = clean_server_url(&uri, false) else {
                continue;
            };
            if !owned
                && (crate::media_server::is_loopback_or_link_local(&url)
                    || crate::guarded::parse_shared_https_url(&url, allow).is_err())
            {
                continue;
            }
            let probe_client = if !owned {
                crate::guarded::same_origin_async_client(Some(Duration::from_secs(4)), allow.clone())
            } else if url.starts_with("http://") {
                local_http.clone()
            } else {
                crate::media_server::async_client()
            };
            if let Ok(mut srv) = probe(
                &probe_client,
                client_id,
                &url,
                token,
                Duration::from_secs(4),
                Some(&expected_id),
            )
            .await
            {
                srv.user = user.clone();
                srv.server_name = str_of(r, "name").or(srv.server_name);
                srv.owned = owned;
                return Ok(PinOutcome::Connected(srv));
            }
        }
    }
    Err(SourceError::new(StatusCode::BAD_GATEWAY, not_reachable_msg))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn items_map_and_never_carry_the_token() {
        let song = serde_json::json!({"ratingKey": "1201", "type": "track", "title": "Bohemian Rhapsody",
            "grandparentTitle": "Queen", "parentTitle": "A Night at the Opera", "parentRatingKey": "1200",
            "parentThumb": "/library/metadata/1200/thumb/1", "duration": 354_000, "index": 11, "parentYear": 1975,
            "Media": [{"audioCodec": "flac", "bitrate": 1000, "Part": [{"key": "/library/parts/9/1/file.flac"}]}]});
        let h = hit(&song).unwrap();
        assert_eq!(h.uri.as_deref(), Some("plex:track:1201"));
        assert_eq!(h.creator.as_deref(), Some("Queen"));
        assert_eq!((h.duration_ms, h.year), (Some(354_000), Some(1975)));
        assert_eq!(h.image.as_deref(), Some("/v1/sources/plex/cover/1200/1"));
        assert_eq!(h.album.as_deref(), Some("A Night at the Opera"));
        assert!(cover_path("/library/metadata/1/../../x/thumb/2").is_none());
        let t = source_track(&song, 1).unwrap();
        assert_eq!(
            (t.track_no, t.format.as_str()),
            (Some(11), "FLAC 1000 kbps (Plex)")
        );
        assert_eq!(part_key(&song).as_deref(), Some("/library/parts/9/1/file.flac"));
        assert!(hit(&serde_json::json!({"ratingKey": "1", "title": "Film", "type": "movie"})).is_none());
        let srv = Server {
            token: "T0KEN".into(),
            ..Default::default()
        };
        assert!(!format!("{srv:?}").contains("T0KEN"));
        assert!(valid_id("../etc").is_err());
        assert!(valid_id("1201").is_ok());
    }

    #[test]
    fn local_connections_first_relay_last() {
        let r = serde_json::json!({"connections": [
            {"uri": "https://relay.plex.direct:8443", "local": false, "relay": true},
            {"uri": "https://remote.plex.direct:32400", "local": false, "relay": false},
            {"uri": "http://192.168.1.5:32400", "local": true, "relay": false},
            {"uri": "https://192-168-1-5.abc.plex.direct:32400", "local": true, "relay": false}]});
        assert_eq!(
            connection_order(&r),
            [
                "https://192-168-1-5.abc.plex.direct:32400",
                "http://192.168.1.5:32400",
                "https://remote.plex.direct:32400",
                "https://relay.plex.direct:8443"
            ]
        );
        assert!(
            part_key(&serde_json::json!({"Media":[{"Part":[{"key":"/library/parts/1/../../secret"}]}]}))
                .is_none()
        );
        assert!(part_key(&serde_json::json!({"Media":[{"Part":[{"key":"/other/path"}]}]})).is_none());
        for bad in [
            "/library/parts/%2e%2e/%2e%2e/system/:/prefs",
            "/library/parts/.%2E/1/a.flac",
            "/library/parts/abc/1/tune.flac",
            "/library/parts/9/1/sub/tune.flac",
            "/library/parts/9/1/tune%2ffoo.flac",
        ] {
            assert!(
                part_key(&serde_json::json!({"Media":[{"Part":[{"key": bad}]}]})).is_none(),
                "must reject unsafe part_key {bad}"
            );
        }
        // Legitimate URL-encoded space in filename still accepted.
        assert_eq!(
            part_key(&serde_json::json!({"Media":[{"Part":[{"key":"/library/parts/9/1/01%20Tune.flac"}]}]}))
                .as_deref(),
            Some("/library/parts/9/1/01%20Tune.flac")
        );
    }

    #[tokio::test]
    async fn shared_unowned_plex_requires_public_https_and_rejects_local_targets() {
        use axum::{routing::get, routing::post, Json, Router};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let tv_base = format!("http://{addr}");
        let srv_hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let h2 = srv_hits.clone();
        let app = Router::new()
            .route(
                "/api/v2/pins/1",
                get(|| async { Json(serde_json::json!({"id": 1, "authToken": "tok-1"})) }),
            )
            .route(
                "/api/v2/user",
                get(|| async { Json(serde_json::json!({"username": "friend"})) }),
            )
            .route(
                "/api/v2/resources",
                get(move || {
                    let base = format!("http://{addr}");
                    async move {
                        Json(serde_json::json!([{
                            "provides": "server",
                            "owned": false,
                            "accessToken": "shared-tok",
                            "clientIdentifier": "m-shared",
                            "name": "Friend Plex",
                            "connections": [
                                {"uri": "http://192.168.1.10:32400", "local": true, "relay": false},
                                {"uri": format!("{base}/shared"), "local": false, "relay": false}
                            ]
                        }]))
                    }
                }),
            )
            .route(
                "/shared/identity",
                post({
                    let h = h2.clone();
                    move || async move {
                        h.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        Json(serde_json::json!({"MediaContainer": {"machineIdentifier": "m-shared"}}))
                    }
                })
                .get(move || async move {
                    h2.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    Json(serde_json::json!({"MediaContainer": {"machineIdentifier": "m-shared"}}))
                }),
            );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let res = poll_pin(
            &reqwest::Client::new(),
            "cid",
            &tv_base,
            1,
            "unreachable",
            &crate::guarded::TestAllow::default(),
        )
        .await;
        assert!(
            res.is_err(),
            "unowned shared HTTP/loopback server must be rejected"
        );
        assert_eq!(srv_hits.load(std::sync::atomic::Ordering::SeqCst), 0);

        let legacy: Server =
            serde_json::from_str(r#"{"url":"https://plex.example.com","token":"t"}"#).unwrap();
        assert!(legacy.owned, "legacy persisted Server must default to owned=true");
        let unowned: Server =
            serde_json::from_str(r#"{"url":"http://192.168.1.10:32400","token":"t","owned":false}"#).unwrap();
        assert!(validate_server(&unowned, &crate::guarded::TestAllow::default()).is_err());
    }

    #[tokio::test]
    async fn album_501_reports_truncation_remainder() {
        use axum::{routing::get, Router};
        let app = Router::new()
            .route(
                "/library/metadata/501",
                get(|| async move {
                    serde_json::json!({"MediaContainer": {"Metadata": [{"ratingKey": "501", "title": "Plex Box", "leafCount": 501}]}}).to_string()
                }),
            )
            .route(
                "/library/metadata/501/children",
                get(|| async move {
                    let tracks: Vec<Value> = (1..=500)
                        .map(|i| serde_json::json!({"ratingKey": format!("{i}"), "title": format!("T{i}"), "Media": [{"Part": [{"key": format!("/library/parts/{i}/1/t.flac")}]}]}))
                        .collect();
                    serde_json::json!({"MediaContainer": {"totalSize": 501, "Metadata": tracks}}).to_string()
                }),
            );
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        let srv = Server {
            url: format!("http://127.0.0.1:{}", addr.port()),
            token: "tok".into(),
            ..Default::default()
        };
        let alb = item(
            &crate::media_server::local_async_client(),
            "cid",
            &srv,
            "album:501",
        )
        .await
        .unwrap();
        assert_eq!(alb.tracks.len(), 500);
        assert!(alb.truncated);
        assert_eq!(alb.total_tracks, Some(501));
    }
}
