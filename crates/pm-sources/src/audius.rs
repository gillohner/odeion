//! Audius: a decentralised music platform with a public read API.
//!
//! No account or key is needed to search and stream; the API asks for an `app_name`.
//! Discovery nodes are found through `api.audius.co`; a track streams via
//! `/v1/tracks/{id}/stream`, which redirects to the content node.

use crate::types::{SourceHit, SourceItem, SourceTrack};
use crate::{SourceError, StatusCode};
use base64::Engine;
use std::sync::Mutex;

pub const SOURCE_ID: &str = "audius";
pub const APP_NAME: &str = "pubky-music-node";
pub const TRACK_URI_PREFIX: &str = "audius:track:";
pub const PERMALINK: &str = "permalink:";

fn upstream(e: impl std::fmt::Display) -> SourceError {
    SourceError::new(StatusCode::BAD_GATEWAY, format!("audius: {e}"))
}

/// Queue URI used on phone mode so audio streams through the app's own local proxy
/// (`/v1/sources/audius/stream/{id}`).
pub fn track_uri(id: &str) -> String {
    format!("{TRACK_URI_PREFIX}{id}")
}

/// Queue URI token for an unresolved Audius permalink (`<handle>/<slug>`), so links in Home or
/// collections stream straight through `/v1/sources/audius/stream/u-<b64url>`.
pub fn permalink_track_token(handle_slug: &str) -> String {
    format!(
        "u-{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(handle_slug.as_bytes())
    )
}

/// Validate a permalink path `<handle>/<slug>` and return the canonical URL.
pub fn permalink_url(path: &str) -> Result<String, SourceError> {
    let ok = |x: &str| {
        !x.is_empty()
            && x.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    };
    match path.split_once('/') {
        Some((handle, slug)) if ok(handle) && ok(slug) && !slug.contains('/') => {
            Ok(format!("https://audius.co/{handle}/{slug}"))
        }
        _ => Err(SourceError::bad_request("bad track link")),
    }
}

/// Resolve an Audius stream id (`W0NJ0` or `u-<b64url(handle/slug)>`) into a raw track id or
/// permalink target.
pub fn parse_stream_id(id: &str) -> Result<ItemTarget, SourceError> {
    if let Some(enc) = id.strip_prefix("u-") {
        let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(enc)
            .map_err(|_| SourceError::bad_request("bad track link"))?;
        let path = std::str::from_utf8(&bytes).map_err(|_| SourceError::bad_request("bad track link"))?;
        return Ok(ItemTarget::Permalink(permalink_url(path)?));
    }
    if id.trim().is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(SourceError::bad_request("bad track id"));
    }
    Ok(ItemTarget::Id(id.to_string()))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ItemTarget {
    Id(String),
    Permalink(String),
}

pub fn parse_item_id(id: &str) -> Result<ItemTarget, SourceError> {
    if let Some(path) = id.strip_prefix(PERMALINK) {
        return Ok(ItemTarget::Permalink(permalink_url(path)?));
    }
    if id.trim().is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(SourceError::bad_request("bad track id"));
    }
    Ok(ItemTarget::Id(id.to_string()))
}

const DEFAULT_DISCOVERY: &str = "https://api.audius.co";

/// Pick a discovery node: `configured` when non-empty, else cached from `https://api.audius.co`
/// and verified as a public `https://` address.
pub async fn host(http: &reqwest::Client, configured: &str) -> Result<String, SourceError> {
    host_from(
        http,
        configured,
        DEFAULT_DISCOVERY,
        &crate::guarded::TestAllow::default(),
    )
    .await
}

async fn host_from(
    http: &reqwest::Client,
    configured: &str,
    discovery_url: &str,
    allow: &crate::guarded::TestAllow,
) -> Result<String, SourceError> {
    static CACHED: Mutex<Option<String>> = Mutex::new(None);
    let configured = configured.trim().trim_end_matches('/').to_string();
    if !configured.is_empty() {
        return Ok(configured);
    }
    if discovery_url == DEFAULT_DISCOVERY {
        if let Some(h) = CACHED.lock().expect("audius host").clone() {
            return Ok(h);
        }
    }
    let resp = http
        .get(discovery_url)
        .send()
        .await
        .map_err(|e| upstream(e.without_url()))?;
    if !resp.status().is_success() {
        return Err(upstream(format!("discovery answered {}", resp.status())));
    }
    let v: serde_json::Value = crate::capped::json(resp, crate::capped::MAX_SMALL_JSON_BYTES)
        .await
        .map_err(upstream)?;
    let raw = v["data"][0]
        .as_str()
        .map(str::trim)
        .filter(|h| h.starts_with("https://"))
        .ok_or_else(|| upstream("no discovery node"))?;
    let parsed = crate::guarded::parse_public_http_url(raw, allow)
        .map_err(|_| upstream("untrusted discovery node"))?;
    let h = parsed.as_str().trim_end_matches('/').to_string();
    if discovery_url == DEFAULT_DISCOVERY {
        *CACHED.lock().expect("audius host") = Some(h.clone());
    }
    Ok(h)
}

fn year_of(v: &serde_json::Value) -> Option<i32> {
    v["release_date"]
        .as_str()
        .or(v["created_at"].as_str())
        .and_then(|d| {
            d.split([' ', '-', 'T'])
                .find_map(|p| (p.len() == 4).then(|| p.parse::<i32>().ok()).flatten())
        })
}

fn valid_track_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric())
}

pub fn stream_url(host: &str, id: &str) -> String {
    format!(
        "{}/v1/tracks/{id}/stream?app_name={APP_NAME}",
        host.trim_end_matches('/')
    )
}

/// A track document → hit.
pub fn hit(host: &str, t: &serde_json::Value) -> Option<SourceHit> {
    let id = t["id"].as_str().filter(|s| valid_track_id(s))?.to_string();
    let permalink = t["permalink"].as_str().unwrap_or("");
    Some(SourceHit {
        title: t["title"].as_str().unwrap_or(&id).to_string(),
        creator: t["user"]["name"].as_str().map(str::to_string),
        year: year_of(t),
        downloads: t["play_count"].as_u64(),
        image: t["artwork"]["480x480"]
            .as_str()
            .or(t["artwork"]["150x150"].as_str())
            .map(str::to_string),
        kind: "track".into(),
        duration_ms: None,
        library_artist_id: None,
        isrc: None,
        upc: None,
        library_track_id: None,
        library_album_id: None,
        uri: Some(stream_url(host, &id)),
        album: None,
        album_url: None,
        url: if permalink.is_empty() {
            format!("{}/v1/tracks/{id}", host.trim_end_matches('/'))
        } else {
            format!("https://audius.co{permalink}")
        },
        id,
    })
}

/// A track document → single-track item.
pub fn item_from_value(host: &str, t: &serde_json::Value) -> Option<SourceItem> {
    let h = hit(host, t)?;
    let secs = t["duration"].as_f64();
    let track = SourceTrack {
        title: h.title.clone(),
        track_no: Some(1),
        disc_no: None,
        duration_ms: secs.map(|d| (d * 1000.0) as u64),
        format: "MP3 (Audius stream)".into(),
        url: stream_url(host, &h.id),
        artist: h.creator.clone(),
        image: h.image.clone(),
        ..Default::default()
    };
    Some(SourceItem {
        source: SOURCE_ID.into(),
        id: h.id.clone(),
        title: h.title.clone(),
        creator: h.creator.clone(),
        year: h.year,
        description: t["description"]
            .as_str()
            .filter(|d| !d.trim().is_empty())
            .map(str::to_string),
        licence: t["license"]
            .as_str()
            .filter(|l| !l.trim().is_empty())
            .map(str::to_string),
        image: h.image.clone(),
        url: h.url.clone(),
        tracks: vec![track],
        library_album_id: None,
        ..Default::default()
    })
}

pub async fn search(
    http: &reqwest::Client,
    configured_base: &str,
    term: &str,
    limit: u32,
) -> Result<Vec<SourceHit>, SourceError> {
    let host = host(http, configured_base).await?;
    let resp = http
        .get(format!("{host}/v1/tracks/search"))
        .query(&[
            ("query", term),
            ("app_name", APP_NAME),
            ("limit", &limit.to_string()),
        ])
        .send()
        .await
        .map_err(|e| upstream(e.without_url()))?;
    if !resp.status().is_success() {
        return Err(upstream(format!("search answered {}", resp.status())));
    }
    let v: serde_json::Value = crate::capped::json(resp, crate::capped::MAX_JSON_BYTES)
        .await
        .map_err(upstream)?;
    Ok(v["data"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|t| hit(&host, t))
                .take(limit as usize)
                .collect()
        })
        .unwrap_or_default())
}

pub async fn item(
    http: &reqwest::Client,
    configured_base: &str,
    id: &str,
) -> Result<SourceItem, SourceError> {
    let target = parse_item_id(id)?;
    item_target(http, configured_base, &target, id).await
}

pub async fn item_target(
    http: &reqwest::Client,
    configured_base: &str,
    target: &ItemTarget,
    label: &str,
) -> Result<SourceItem, SourceError> {
    let host = host(http, configured_base).await?;
    let req = match target {
        ItemTarget::Permalink(url) => http
            .get(format!("{host}/v1/resolve"))
            .query(&[("url", url.as_str()), ("app_name", APP_NAME)]),
        ItemTarget::Id(id) => http
            .get(format!("{host}/v1/tracks/{id}"))
            .query(&[("app_name", APP_NAME)]),
    };
    let resp = req.send().await.map_err(|e| upstream(e.without_url()))?;
    if resp.status() == StatusCode::NOT_FOUND {
        return Err(SourceError::not_found(format!("no Audius track {label}")));
    }
    if !resp.status().is_success() {
        return Err(upstream(format!("track answered {}", resp.status())));
    }
    let v: serde_json::Value = crate::capped::json(resp, crate::capped::MAX_JSON_BYTES)
        .await
        .map_err(upstream)?;
    item_from_value(&host, &v["data"])
        .ok_or_else(|| SourceError::not_found(format!("no Audius track {label}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn track_documents_parse() {
        let t = serde_json::json!({"id": "W0NJ0", "title": "Ambient Piano Interlude", "user": {"name": "Techwipe", "handle": "techwipe"},
            "duration": 90, "genre": "Electronic", "permalink": "/techwipe/ambient-piano-interlude-353852",
            "artwork": {"150x150": "https://img/150", "480x480": "https://img/480"}, "release_date": "Fri Oct 10 2025 10:00:00 GMT+0000", "play_count": 42});
        let h = hit("https://api.audius.co", &t).unwrap();
        assert_eq!(h.kind, "track");
        assert_eq!(h.url, "https://audius.co/techwipe/ambient-piano-interlude-353852");
        assert_eq!(h.year, Some(2025));
        assert_eq!(h.image.as_deref(), Some("https://img/480"));
        let it = item_from_value("https://api.audius.co", &t).unwrap();
        assert_eq!(it.tracks.len(), 1);
        assert_eq!(
            it.tracks[0].url,
            "https://api.audius.co/v1/tracks/W0NJ0/stream?app_name=pubky-music-node"
        );
        assert_eq!(it.tracks[0].duration_ms, Some(90_000));
        assert!(hit("h", &serde_json::json!({"title": "no id"})).is_none());
    }

    #[test]
    fn stream_tokens_parse_cleanly() {
        let tok = permalink_track_token("techwipe/ambient-piano-interlude-353852");
        assert_eq!(
            parse_stream_id(&tok).unwrap(),
            ItemTarget::Permalink("https://audius.co/techwipe/ambient-piano-interlude-353852".into())
        );
        assert_eq!(parse_stream_id("W0NJ0").unwrap(), ItemTarget::Id("W0NJ0".into()));
        assert!(parse_stream_id("../bad").is_err());
    }

    #[tokio::test]
    async fn audius_oversized_json_rejected() {
        use std::io::{Read, Write};
        let srv = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", srv.local_addr().unwrap());
        std::thread::spawn(move || {
            for mut c in srv.incoming().flatten() {
                let mut r = [0u8; 512];
                let _ = c.read(&mut r);
                let _ = c.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 999999999\r\nConnection: close\r\n\r\n{}",
                );
            }
        });
        let client = reqwest::Client::new();
        let err_s = search(&client, &base, "piano", 5).await.unwrap_err();
        assert!(err_s.message.contains("longer than"), "got: {}", err_s.message);
        let err_i = item(&client, &base, "W0NJ0").await.unwrap_err();
        assert!(err_i.message.contains("longer than"), "got: {}", err_i.message);

        // Discovery must reject non-public HTTPS discovery hosts.
        let disc = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let disc_url = format!("http://{}/disc", disc.local_addr().unwrap());
        std::thread::spawn(move || {
            for mut c in disc.incoming().flatten() {
                let mut r = [0u8; 512];
                let _ = c.read(&mut r);
                let body = r#"{"data":["https://127.0.0.1:8443"]}"#;
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = c.write_all(head.as_bytes());
                let _ = c.write_all(body.as_bytes());
            }
        });
        let err_d = host_from(&client, "", &disc_url, &crate::guarded::TestAllow::default())
            .await
            .unwrap_err();
        assert!(err_d.message.contains("discovery"), "got: {}", err_d.message);
    }
}
