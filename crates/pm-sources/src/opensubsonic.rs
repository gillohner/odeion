//! Your own (Open)Subsonic server as a source: Navidrome, Airsonic, Gonic, Ampache, LMS, or
//! another Odeion node. Shared between `pm-api` (node) and `pm-offline` (phone mode).

use crate::media_server::{
    capped_json_with, clean_server_url, random_token, CAP_COLLECTION, CAP_LIST, CAP_SMALL,
};
use crate::types::{SourceHit, SourceItem, SourceTrack};
use crate::SourceError;
use md5::{Digest, Md5};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const SOURCE_ID: &str = "subsonic";
pub const TRACK_URI_PREFIX: &str = "subsonic:track:";
pub const SETTING: &str = "opensubsonic.server";
const CLIENT: &str = "pubky-music-node";
const API_VERSION: &str = "1.16.1";

/// The connected server. `Debug` never shows the password.
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Server {
    pub url: String,
    pub user: String,
    pub password: String,
    /// What `ping` said: `navidrome`, `gonic`, … (OpenSubsonic `type`), and its version.
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
}

impl std::fmt::Debug for Server {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Server")
            .field("url", &self.url)
            .field("user", &self.user)
            .field("password", &"<set>")
            .field("kind", &self.kind)
            .finish()
    }
}

/// The connected server as the UI sees it: never the password.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubsonicServerView {
    pub connected: bool,
    pub url: Option<String>,
    pub user: Option<String>,
    /// "Navidrome", "Gonic", … from the server's own answer.
    pub name: Option<String>,
    pub version: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct SubsonicServerForm {
    pub url: String,
    pub user: String,
    pub password: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubsonicPlaylist {
    pub id: String,
    pub name: String,
    pub songs: usize,
}

/// Imported playlist summary returned after converting canonical tracks.
#[derive(Debug, Clone)]
pub struct ImportedPlaylist {
    pub name: String,
    pub description: Option<String>,
    pub uris: Vec<String>,
    pub sources: Vec<Option<String>>,
    pub skipped: usize,
    /// Entries beyond the per-import limit that were omitted.
    pub omitted: usize,
}

pub fn track_uri(id: &str) -> String {
    format!("{TRACK_URI_PREFIX}{id}")
}

fn upstream(e: impl std::fmt::Display) -> SourceError {
    SourceError::new(StatusCode::BAD_GATEWAY, format!("your Subsonic server: {e}"))
}

/// Subsonic ids are opaque; anything URL-safe and short is accepted.
pub fn valid_id(id: &str) -> Result<&str, SourceError> {
    if id.is_empty()
        || id.len() > 96
        || id.contains("..")
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(SourceError::bad_request("bad Subsonic id"));
    }
    Ok(id)
}

fn hex_lower(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

/// Signed URL for a Subsonic REST method (`stream`, `getCoverArt`, `ping`, …).
pub fn signed_url(srv: &Server, method: &str, params: &[(&str, &str)]) -> Result<reqwest::Url, String> {
    let salt = random_token(12);
    let mut h = Md5::new();
    h.update(srv.password.as_bytes());
    h.update(salt.as_bytes());
    let token = hex_lower(&h.finalize());
    let mut u = reqwest::Url::parse(&format!("{}/rest/{method}", srv.url.trim_end_matches('/')))
        .map_err(|e| e.to_string())?;
    {
        let mut q = u.query_pairs_mut();
        q.append_pair("u", &srv.user)
            .append_pair("t", &token)
            .append_pair("s", &salt)
            .append_pair("v", API_VERSION)
            .append_pair("c", CLIENT)
            .append_pair("f", "json");
        for (k, v) in params {
            q.append_pair(k, v);
        }
    }
    Ok(u)
}

/// Execute one Subsonic REST call (`status == "ok"` required) under explicit response byte cap.
pub async fn call_capped(
    http: &reqwest::Client,
    srv: &Server,
    method: &str,
    params: &[(&str, &str)],
    max_bytes: usize,
) -> Result<Value, SourceError> {
    let url = signed_url(srv, method, params).map_err(upstream)?;
    let resp = http
        .get(url)
        .send()
        .await
        .map_err(|e| upstream(e.without_url()))?;
    if !resp.status().is_success() {
        return Err(upstream(format!("{method} answered {}", resp.status())));
    }
    let mut v: Value = capped_json_with(resp, max_bytes).await.map_err(upstream)?;
    let r = v
        .get_mut("subsonic-response")
        .map(Value::take)
        .ok_or_else(|| upstream("missing subsonic-response"))?;
    if r["status"].as_str() != Some("ok") {
        return Err(upstream(
            r["error"]["message"]
                .as_str()
                .unwrap_or("the server refused the request"),
        ));
    }
    Ok(r)
}

/// Execute one Subsonic REST call (`status == "ok"` required).
pub async fn call(
    http: &reqwest::Client,
    srv: &Server,
    method: &str,
    params: &[(&str, &str)],
) -> Result<Value, SourceError> {
    call_capped(http, srv, method, params, CAP_LIST).await
}

pub fn cover_path(id: &str) -> Option<String> {
    valid_id(id)
        .ok()
        .map(|v| format!("/v1/sources/subsonic/cover/{v}"))
}

fn str_of(v: &Value, k: &str) -> Option<String> {
    match &v[k] {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

/// The song's canonical identity: its MusicBrainz recording, else its first ISRC.
pub fn canonical_song(v: &Value) -> Option<pm_model::MusicUri> {
    if let Some(m) = v["musicBrainzId"]
        .as_str()
        .and_then(|m| pm_model::Mbid::parse(m).ok())
    {
        return Some(pm_model::MusicUri::recording(m));
    }
    let isrc = match &v["isrc"] {
        Value::Array(a) => a.iter().find_map(Value::as_str),
        Value::String(s) => Some(s.as_str()),
        _ => None,
    }?;
    pm_model::Isrc::parse(isrc)
        .ok()
        .map(|i| pm_model::MusicUri::Isrc { isrc: i })
}

fn first_isrc(v: &Value) -> Option<String> {
    match &v["isrc"] {
        Value::Array(a) => a.iter().find_map(Value::as_str).map(str::to_string),
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        _ => None,
    }
}

pub fn song_hit(v: &Value) -> Option<SourceHit> {
    let raw_id = str_of(v, "id")?;
    let id = valid_id(&raw_id).ok()?.to_string();
    Some(SourceHit {
        id: format!("track:{id}"),
        title: v["title"].as_str()?.to_string(),
        creator: v["artist"].as_str().map(str::to_string),
        year: v["year"].as_i64().map(|y| y as i32),
        downloads: v["playCount"].as_u64(),
        image: str_of(v, "coverArt").and_then(|c| cover_path(&c)),
        kind: "track".into(),
        duration_ms: v["duration"].as_u64().map(|d| d * 1000),
        library_artist_id: None,
        isrc: first_isrc(v),
        upc: None,
        library_track_id: None,
        library_album_id: None,
        uri: Some(track_uri(&id)),
        album: str_of(v, "album"),
        album_url: None,
        url: canonical_song(v).map(|u| u.to_url()).unwrap_or_default(),
    })
}

pub fn album_hit(v: &Value) -> Option<SourceHit> {
    let raw_id = str_of(v, "id")?;
    let id = valid_id(&raw_id).ok()?.to_string();
    Some(SourceHit {
        id: format!("album:{id}"),
        title: v["name"].as_str().or(v["title"].as_str())?.to_string(),
        creator: v["artist"].as_str().map(str::to_string),
        year: v["year"].as_i64().map(|y| y as i32),
        downloads: None,
        image: str_of(v, "coverArt").and_then(|c| cover_path(&c)),
        kind: "album".into(),
        duration_ms: None,
        library_artist_id: None,
        isrc: None,
        upc: None,
        library_track_id: None,
        library_album_id: None,
        uri: None,
        album: None,
        album_url: None,
        url: v["musicBrainzId"]
            .as_str()
            .and_then(|m| pm_model::Mbid::parse(m).ok())
            .map(|mbid| pm_model::MusicUri::Release { mbid }.to_url())
            .unwrap_or_default(),
    })
}

pub fn source_track(v: &Value, n: u32) -> Option<SourceTrack> {
    let raw_id = str_of(v, "id")?;
    let id = valid_id(&raw_id).ok()?.to_string();
    let fmt = match (v["suffix"].as_str(), v["bitRate"].as_u64()) {
        (Some(sfx), Some(br)) => format!("{} {br} kbps (your server)", sfx.to_uppercase()),
        (Some(sfx), None) => format!("{} (your server)", sfx.to_uppercase()),
        _ => "your server".into(),
    };
    Some(SourceTrack {
        title: v["title"].as_str()?.to_string(),
        track_no: v["track"].as_u64().map(|t| t as u32).or(Some(n)),
        disc_no: v["discNumber"].as_u64().map(|d| d as u32),
        duration_ms: v["duration"].as_u64().map(|d| d * 1000),
        format: fmt,
        url: track_uri(&id),
        artist: v["artist"].as_str().map(str::to_string),
        image: str_of(v, "coverArt").and_then(|c| cover_path(&c)),
        album: str_of(v, "album"),
        album_url: None,
    })
}

pub fn server_name(srv: &Server) -> String {
    match srv.kind.as_deref() {
        Some("navidrome") => "Navidrome".into(),
        Some("gonic") => "Gonic".into(),
        Some("ampache") => "Ampache".into(),
        Some("airsonic") | Some("airsonic-advanced") => "Airsonic".into(),
        Some("lms") => "LMS".into(),
        // compat: pre-Odeion server type, as this node reports it
        Some("pubky-music-node") => "Odeion node".into(),
        Some(k) if !k.is_empty() => k.to_string(),
        _ => "Your server".into(),
    }
}

pub fn view(srv: Option<&Server>) -> SubsonicServerView {
    SubsonicServerView {
        connected: srv.is_some(),
        url: srv.map(|v| v.url.clone()),
        user: srv.map(|v| v.user.clone()),
        name: srv.map(server_name),
        version: srv.and_then(|v| v.version.clone()),
    }
}

/// Validates server address (`https://`, or `http://` only for local addresses), verifies login
/// with `ping`, and returns the normalized [`Server`].
/// Validates a persisted or vault-loaded [`Server`].
pub fn validate_server(srv: &Server) -> Result<(), SourceError> {
    clean_server_url(&srv.url, true)?;
    if srv.user.trim().is_empty() || srv.password.is_empty() {
        return Err(SourceError::bad_request("user and password are required"));
    }
    Ok(())
}

pub async fn connect(http: &reqwest::Client, form: SubsonicServerForm) -> Result<Server, SourceError> {
    connect_with_local_client(http, form, crate::media_server::local_async_client()).await
}

pub async fn connect_with_local_client(
    http: &reqwest::Client,
    form: SubsonicServerForm,
    local_http: reqwest::Client,
) -> Result<Server, SourceError> {
    let url = clean_server_url(&form.url, true)?;
    if form.user.trim().is_empty() || form.password.is_empty() {
        return Err(SourceError::bad_request("user and password are required"));
    }
    let srv = Server {
        url,
        user: form.user.trim().to_string(),
        password: form.password,
        kind: None,
        version: None,
    };
    let client = if srv.url.starts_with("http://") {
        local_http
    } else {
        http.clone()
    };
    let mut srv = srv;
    let r = call_capped(&client, &srv, "ping", &[], CAP_SMALL).await?;
    srv.kind = r["type"].as_str().map(str::to_string);
    srv.version = r["serverVersion"]
        .as_str()
        .or(r["version"].as_str())
        .map(str::to_string);
    Ok(srv)
}

pub async fn search(
    http: &reqwest::Client,
    srv: &Server,
    term: &str,
    limit: u32,
) -> Result<Vec<SourceHit>, SourceError> {
    let cap = limit.clamp(1, 100);
    let n = cap.to_string();
    let a = (cap / 4).max(1).to_string();
    let r = call(
        http,
        srv,
        "search3",
        &[
            ("query", term),
            ("songCount", &n),
            ("albumCount", &a),
            ("artistCount", "0"),
        ],
    )
    .await?;
    let mut out: Vec<SourceHit> = Vec::new();
    if let Some(l) = r["searchResult3"]["album"].as_array() {
        out.extend(l.iter().take(cap as usize).filter_map(album_hit));
    }
    if let Some(l) = r["searchResult3"]["song"].as_array() {
        out.extend(l.iter().take(cap as usize).filter_map(song_hit));
    }
    out.truncate(cap as usize);
    Ok(out)
}

const MAX_ALBUM_TRACKS: usize = 500;
const MAX_PLAYLIST_IMPORT: usize = 1000;

pub async fn item(http: &reqwest::Client, srv: &Server, id: &str) -> Result<SourceItem, SourceError> {
    let (kind, raw) = id.split_once(':').unwrap_or(("track", id));
    let raw = valid_id(raw)?;
    match kind {
        "album" => {
            let r = call(http, srv, "getAlbum", &[("id", raw)]).await?;
            let a = &r["album"];
            let raw_list = a["song"].as_array();
            let raw_len = raw_list.map_or(0, Vec::len);
            let declared = a["songCount"]
                .as_u64()
                .map(|n| n as usize)
                .unwrap_or(raw_len)
                .max(raw_len);
            let tracks = raw_list
                .map(|l| {
                    l.iter()
                        .take(MAX_ALBUM_TRACKS)
                        .enumerate()
                        .filter_map(|(i, t)| source_track(t, i as u32 + 1))
                        .collect()
                })
                .unwrap_or_default();
            let truncated = declared > raw_len.min(MAX_ALBUM_TRACKS);
            Ok(SourceItem {
                source: SOURCE_ID.into(),
                id: format!("album:{raw}"),
                title: a["name"].as_str().unwrap_or("Untitled").to_string(),
                creator: a["artist"].as_str().map(str::to_string),
                year: a["year"].as_i64().map(|y| y as i32),
                description: None,
                licence: None,
                image: str_of(a, "coverArt").and_then(|c| cover_path(&c)),
                url: String::new(),
                tracks,
                library_album_id: None,
                truncated,
                total_tracks: truncated.then_some(declared),
            })
        }
        "track" => {
            let r = call_capped(http, srv, "getSong", &[("id", raw)], CAP_SMALL).await?;
            let t = &r["song"];
            Ok(SourceItem {
                source: SOURCE_ID.into(),
                id: format!("track:{raw}"),
                title: t["album"]
                    .as_str()
                    .or(t["title"].as_str())
                    .unwrap_or("Untitled")
                    .to_string(),
                creator: t["artist"].as_str().map(str::to_string),
                year: t["year"].as_i64().map(|y| y as i32),
                description: None,
                licence: None,
                image: str_of(t, "coverArt").and_then(|c| cover_path(&c)),
                url: canonical_song(t).map(|u| u.to_url()).unwrap_or_default(),
                tracks: source_track(t, 1).into_iter().collect(),
                library_album_id: None,
                ..Default::default()
            })
        }
        _ => Err(SourceError::bad_request(
            "server items are track:<id> or album:<id>",
        )),
    }
}

pub async fn playlists(http: &reqwest::Client, srv: &Server) -> Result<Vec<SubsonicPlaylist>, SourceError> {
    let r = call(http, srv, "getPlaylists", &[]).await?;
    Ok(r["playlists"]["playlist"]
        .as_array()
        .map(|l| {
            l.iter()
                .take(200)
                .filter_map(|p| {
                    let id = str_of(p, "id")?;
                    let id = valid_id(&id).ok()?.to_string();
                    Some(SubsonicPlaylist {
                        id,
                        name: p["name"].as_str().unwrap_or("Playlist").to_string(),
                        songs: p["songCount"].as_u64().unwrap_or(0) as usize,
                    })
                })
                .collect()
        })
        .unwrap_or_default())
}

pub async fn playlist_for_import(
    http: &reqwest::Client,
    srv: &Server,
    id: &str,
) -> Result<ImportedPlaylist, SourceError> {
    let id = valid_id(id)?;
    let r = call_capped(http, srv, "getPlaylist", &[("id", id)], CAP_COLLECTION).await?;
    let p = &r["playlist"];
    let mut uris = Vec::new();
    let mut sources = Vec::new();
    let mut skipped = 0;
    let entries = p.get("entry").and_then(Value::as_array);
    let entries_len = entries.map_or(0, Vec::len);
    let declared = p["songCount"]
        .as_u64()
        .map(|n| n as usize)
        .unwrap_or(entries_len)
        .max(entries_len);
    let omitted = declared.saturating_sub(entries_len.min(MAX_PLAYLIST_IMPORT));
    if let Some(entries) = entries {
        for e in entries.iter().take(MAX_PLAYLIST_IMPORT) {
            match canonical_song(e) {
                Some(u) => {
                    uris.push(u.to_url());
                    sources.push(str_of(e, "id").and_then(|s| valid_id(&s).ok().map(track_uri)));
                }
                None => skipped += 1,
            }
        }
    }
    if uris.is_empty() {
        return Err(SourceError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "none of the playlist's songs has a MusicBrainz id or ISRC on the server: tag them (Picard) and try again",
        ));
    }
    Ok(ImportedPlaylist {
        name: p["name"].as_str().unwrap_or("Playlist").to_string(),
        description: p["comment"]
            .as_str()
            .filter(|c| !c.is_empty())
            .map(str::to_string),
        uris,
        sources,
        skipped,
        omitted,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn songs_map_to_canonical_ids_and_never_carry_auth() {
        let srv = Server {
            url: "http://nas:4533/".into(),
            user: "me".into(),
            password: "sesame".into(),
            ..Default::default()
        };
        let u = signed_url(&srv, "stream", &[("id", "ab12")]).unwrap();
        let q: std::collections::HashMap<String, String> = u.query_pairs().into_owned().collect();
        assert_eq!(u.path(), "/rest/stream");
        assert!(!u.as_str().contains("sesame"));
        let mut h = Md5::new();
        h.update(b"sesame");
        h.update(q["s"].as_bytes());
        assert_eq!(q["t"], hex_lower(&h.finalize()));
        assert!(!format!("{srv:?}").contains("sesame"));

        let song = serde_json::json!({"id": "ab12", "title": "Bohemian Rhapsody", "artist": "Queen", "album": "A Night at the Opera",
            "duration": 354, "coverArt": "al-1", "suffix": "flac", "musicBrainzId": "b1a9c0e9-d987-4042-ae91-78d6a3267d69", "isrc": ["GBUM71029604"]});
        let hit = song_hit(&song).unwrap();
        assert_eq!(hit.uri.as_deref(), Some("subsonic:track:ab12"));
        assert_eq!(
            hit.url,
            "https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69"
        );
        assert_eq!(hit.isrc.as_deref(), Some("GBUM71029604"));
        assert_eq!(hit.image.as_deref(), Some("/v1/sources/subsonic/cover/al-1"));
        assert_eq!(hit.album.as_deref(), Some("A Night at the Opera"));
        let isrc_only = serde_json::json!({"id": 7, "title": "x", "isrc": "GBUM71029604"});
        assert_eq!(
            canonical_song(&isrc_only).unwrap().to_url(),
            "https://musicbrainz.org/isrc/GBUM71029604"
        );
        assert!(canonical_song(&serde_json::json!({"id": "1", "title": "untagged"})).is_none());
        assert!(valid_id("../x").is_err());
        let bad_alb =
            album_hit(&serde_json::json!({"id": "al-2", "name": "Bad", "musicBrainzId": "../bad/id"}))
                .unwrap();
        assert!(
            bad_alb.url.is_empty(),
            "invalid MBID must not form URL: {}",
            bad_alb.url
        );
    }

    #[tokio::test]
    async fn search_refuses_oversized_json_payloads() {
        use axum::{routing::get, Router};
        let huge_title = "x".repeat(3 * 1024 * 1024);
        let body = serde_json::json!({
            "subsonic-response": {
                "status": "ok",
                "searchResult3": {
                    "song": [{ "id": "1", "title": huge_title }]
                }
            }
        })
        .to_string();
        let app = Router::new().route("/rest/search3", get(move || async move { body.clone() }));
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        let srv = Server {
            url: format!("http://127.0.0.1:{}", addr.port()),
            user: "alice".into(),
            password: "pw".into(),
            ..Default::default()
        };
        let err = search(&crate::media_server::local_async_client(), &srv, "x", 20)
            .await
            .expect_err("3 MiB search response must be rejected under list cap");
        assert!(
            err.message.contains("2048 KiB"),
            "unexpected error for oversized JSON: {}",
            err.message
        );
    }

    #[tokio::test]
    async fn playlist_for_import_keeps_native_subsonic_track_sources() {
        use axum::{routing::get, Router};
        let app = Router::new().route(
            "/rest/getPlaylist",
            get(|| async move {
                serde_json::json!({
                    "subsonic-response": {
                        "status": "ok",
                        "playlist": {
                            "id": "pl-1",
                            "name": "Mix",
                            "entry": [
                                {"id": "sg-1", "title": "Song 1", "musicBrainzId": "b1a9c0e9-d987-4042-ae91-78d6a3267d69"},
                                {"id": "sg-2", "title": "Untagged"}
                            ]
                        }
                    }
                })
                .to_string()
            }),
        );
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        let srv = Server {
            url: format!("http://127.0.0.1:{}", addr.port()),
            user: "alice".into(),
            password: "pw".into(),
            ..Default::default()
        };
        let pl = playlist_for_import(&crate::media_server::local_async_client(), &srv, "pl-1")
            .await
            .unwrap();
        assert_eq!(
            pl.uris,
            vec!["https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69"]
        );
        assert_eq!(pl.sources, vec![Some("subsonic:track:sg-1".to_string())]);
        assert_eq!(pl.skipped, 1);
    }

    #[tokio::test]
    async fn adversarial_many_object_responses_truncate_under_bounds() {
        use axum::{routing::get, Router};
        let app = Router::new()
            .route(
                "/rest/search3",
                get(|| async move {
                    let songs: Vec<Value> = (1..=120)
                        .map(|i| serde_json::json!({"id": format!("s{i}"), "title": format!("Song {i}")}))
                        .collect();
                    serde_json::json!({
                        "subsonic-response": { "status": "ok", "searchResult3": { "song": songs } }
                    })
                    .to_string()
                }),
            )
            .route(
                "/rest/getPlaylist",
                get(|| async move {
                    let entries: Vec<Value> = (1..=1100)
                        .map(|_| serde_json::json!({"id": "tr-1", "title": "S", "musicBrainzId": "b1a9c0e9-d987-4042-ae91-78d6a3267d69"}))
                        .collect();
                    serde_json::json!({
                        "subsonic-response": { "status": "ok", "playlist": { "id": "p", "name": "Big", "entry": entries } }
                    })
                    .to_string()
                }),
            );
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        let srv = Server {
            url: format!("http://127.0.0.1:{}", addr.port()),
            user: "alice".into(),
            password: "pw".into(),
            ..Default::default()
        };
        let hits = search(&crate::media_server::local_async_client(), &srv, "s", 10)
            .await
            .unwrap();
        assert_eq!(hits.len(), 10);
        let pl = playlist_for_import(&crate::media_server::local_async_client(), &srv, "p")
            .await
            .unwrap();
        assert_eq!(pl.uris.len(), 1000);
        assert_eq!(pl.omitted, 100);
    }

    #[tokio::test]
    async fn playlist_import_1001_and_album_501_report_truncation_remainder() {
        use axum::{routing::get, Router};
        let app = Router::new()
            .route(
                "/rest/getPlaylist",
                get(|| async move {
                    let entries: Vec<Value> = (1..=1001)
                        .map(|i| serde_json::json!({"id": format!("tr-{i}"), "title": format!("S{i}"), "musicBrainzId": "b1a9c0e9-d987-4042-ae91-78d6a3267d69"}))
                        .collect();
                    serde_json::json!({
                        "subsonic-response": { "status": "ok", "playlist": { "id": "p-1001", "name": "Long", "entry": entries } }
                    })
                    .to_string()
                }),
            )
            .route(
                "/rest/getAlbum",
                get(|| async move {
                    let songs: Vec<Value> = (1..=501)
                        .map(|i| serde_json::json!({"id": format!("s-{i}"), "title": format!("T{i}")}))
                        .collect();
                    serde_json::json!({
                        "subsonic-response": { "status": "ok", "album": { "id": "a-501", "name": "Box Set", "song": songs } }
                    })
                    .to_string()
                }),
            );
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        let srv = Server {
            url: format!("http://127.0.0.1:{}", addr.port()),
            user: "alice".into(),
            password: "pw".into(),
            ..Default::default()
        };
        let pl = playlist_for_import(&crate::media_server::local_async_client(), &srv, "p-1001")
            .await
            .unwrap();
        assert_eq!(pl.uris.len(), 1000);
        assert_eq!(pl.omitted, 1);

        let alb = item(&crate::media_server::local_async_client(), &srv, "album:a-501")
            .await
            .unwrap();
        assert_eq!(alb.tracks.len(), 500);
        assert!(alb.truncated);
        assert_eq!(alb.total_tracks, Some(501));
    }
}
