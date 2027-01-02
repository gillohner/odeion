//! Jamendo: Creative Commons music with an official API and full-length streams, FLAC included.
//!
//! A developer app (`client_id`) is all catalogue and streaming need; no account to search and
//! play. Tracks queue as `jamendo:track:<id>`: the stream URL carries the app's `client_id`, so it
//! is looked up only when a track plays and never stored or shown.

use crate::types::{SourceHit, SourceItem, SourceTrack};
use crate::{SourceError, StatusCode};
use pm_model::brand::build_env;
use serde_json::Value;
use std::sync::{Arc, RwLock};

pub const SOURCE_ID: &str = "jamendo";
pub const TRACK_URI_PREFIX: &str = "jamendo:track:";
pub const API_BASE: &str = "https://api.jamendo.com/v3.0";

/// The project's Jamendo app (public client id; streaming and the catalogue need nothing more).
pub fn built_in_client_id() -> Option<&'static str> {
    build_env(
        option_env!("ODEION_PROJECT_JAMENDO_CLIENT_ID"),
        option_env!("PM_PROJECT_JAMENDO_CLIENT_ID"),
    )
    .filter(|v| !v.trim().is_empty())
}

/// The developer app. `Debug` never shows the values.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct JamendoCredentials {
    pub client_id: String,
    pub client_secret: String,
}

impl std::fmt::Debug for JamendoCredentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("JamendoCredentials")
            .field("client_id", &if self.client_id.is_empty() { "" } else { "<set>" })
            .field(
                "client_secret",
                &if self.client_secret.is_empty() {
                    ""
                } else {
                    "<set>"
                },
            )
            .finish()
    }
}

impl JamendoCredentials {
    pub fn configured(&self) -> bool {
        !self.client_id.trim().is_empty()
    }
}

/// Credentials and the API origin (tests point it at a mock), shared across callers.
#[derive(Debug, Clone)]
pub struct JamendoEndpoints {
    pub creds: JamendoCredentials,
    pub base: String,
}

impl Default for JamendoEndpoints {
    fn default() -> Self {
        Self {
            creds: JamendoCredentials {
                client_id: built_in_client_id().unwrap_or_default().to_string(),
                client_secret: String::new(),
            },
            base: API_BASE.into(),
        }
    }
}

pub type SharedEndpoints = Arc<RwLock<JamendoEndpoints>>;

pub fn track_uri(id: &str) -> String {
    format!("{TRACK_URI_PREFIX}{id}")
}

/// `https://www.jamendo.com/{kind}/{id}`: the canonical service link (ADR 0001).
pub fn page_url(kind: &str, id: &str) -> String {
    format!("https://www.jamendo.com/{kind}/{id}")
}

pub fn upstream(e: impl std::fmt::Display) -> SourceError {
    SourceError::new(StatusCode::BAD_GATEWAY, format!("jamendo: {e}"))
}

pub fn numeric(id: &str) -> Result<&str, SourceError> {
    if id.is_empty() || id.len() > 12 || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Err(SourceError::bad_request("bad Jamendo id"));
    }
    Ok(id)
}

pub fn check_configured(e: &JamendoEndpoints) -> Result<(), SourceError> {
    if !e.creds.configured() {
        return Err(SourceError::new(
            StatusCode::PRECONDITION_FAILED,
            "This build has no built-in Jamendo app: add one in Settings › Music services › Advanced",
        ));
    }
    Ok(())
}

/// One API call; Jamendo answers 200 with `headers.status` = `failed` on errors.
pub async fn get_json(
    http: &reqwest::Client,
    e: &JamendoEndpoints,
    path: &str,
    query: &[(&str, String)],
) -> Result<Value, SourceError> {
    check_configured(e)?;
    let mut q: Vec<(&str, String)> = vec![
        ("client_id", e.creds.client_id.clone()),
        ("format", "json".into()),
    ];
    q.extend(query.iter().cloned());
    let resp = http
        .get(format!("{}{path}", e.base.trim_end_matches('/')))
        .query(&q)
        .send()
        .await
        .map_err(|err| upstream(err.without_url()))?;
    if !resp.status().is_success() {
        return Err(upstream(format!("{path} answered {}", resp.status())));
    }
    let v: Value = crate::capped::json(resp, crate::capped::MAX_JSON_BYTES)
        .await
        .map_err(upstream)?;
    if v["headers"]["status"].as_str() == Some("failed") {
        return Err(upstream(
            v["headers"]["error_message"].as_str().unwrap_or("request failed"),
        ));
    }
    Ok(v)
}

/// One track or album by id. Jamendo sometimes answers an id lookup with no results, then
/// with the item a moment later: ask twice.
pub async fn by_id(
    http: &reqwest::Client,
    e: &JamendoEndpoints,
    path: &str,
    id: &str,
    extra: &[(&str, String)],
) -> Result<Value, SourceError> {
    let mut q: Vec<(&str, String)> = vec![("id", id.to_string())];
    q.extend(extra.iter().cloned());
    for attempt in 0..2 {
        let v = get_json(http, e, path, &q).await?;
        if let Some(t) = v["results"].as_array().and_then(|a| a.first()) {
            return Ok(t.clone());
        }
        if attempt == 0 {
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        }
    }
    Err(SourceError::not_found(format!("no Jamendo item {id}")))
}

fn year_of(v: &Value) -> Option<i32> {
    v["releasedate"].as_str()?.get(..4)?.parse().ok()
}

pub fn id_of(v: &Value) -> Option<String> {
    match &v["id"] {
        Value::String(s) if !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) => Some(s.clone()),
        Value::Number(n) => n.as_u64().map(|n| n.to_string()),
        _ => None,
    }
}

fn image_of(v: &Value) -> Option<String> {
    v["image"]
        .as_str()
        .or(v["album_image"].as_str())
        .filter(|i| i.starts_with("https://"))
        .map(str::to_string)
}

/// A track or album document → hit.
pub fn hit(kind: &str, v: &Value) -> Option<SourceHit> {
    let id = id_of(v)?;
    Some(SourceHit {
        id: format!("{kind}:{id}"),
        title: v["name"].as_str().filter(|n| !n.trim().is_empty())?.to_string(),
        creator: v["artist_name"].as_str().map(str::to_string),
        year: year_of(v),
        downloads: None,
        image: image_of(v),
        kind: kind.into(),
        duration_ms: v["duration"].as_u64().map(|d| d * 1000),
        library_artist_id: None,
        isrc: None,
        upc: None,
        library_track_id: None,
        library_album_id: None,
        uri: (kind == "track").then(|| track_uri(&id)),
        album: None,
        album_url: None,
        url: page_url(kind, &id),
    })
}

fn source_track(v: &Value, n: u32) -> Option<SourceTrack> {
    let id = id_of(v)?;
    Some(SourceTrack {
        title: v["name"].as_str()?.to_string(),
        track_no: v["position"]
            .as_u64()
            .or_else(|| v["position"].as_str().and_then(|p| p.parse().ok()))
            .map(|p| p as u32)
            .or(Some(n)),
        disc_no: None,
        duration_ms: v["duration"].as_u64().map(|d| d * 1000),
        format: "FLAC (Jamendo)".into(),
        url: track_uri(&id),
        artist: v["artist_name"].as_str().map(str::to_string),
        ..Default::default()
    })
}

fn licence_of(v: &Value) -> Option<String> {
    v["license_ccurl"]
        .as_str()
        .filter(|l| !l.is_empty())
        .map(str::to_string)
}

/// A track document → single-track item.
pub fn track_item(v: &Value) -> Option<SourceItem> {
    let h = hit("track", v)?;
    Some(SourceItem {
        source: SOURCE_ID.into(),
        id: h.id.clone(),
        title: v["album_name"]
            .as_str()
            .filter(|a| !a.trim().is_empty())
            .unwrap_or(&h.title)
            .to_string(),
        creator: h.creator.clone(),
        year: h.year,
        description: None,
        licence: licence_of(v),
        image: h.image.clone(),
        url: h.url.clone(),
        tracks: vec![source_track(v, 1)?],
        library_album_id: None,
        ..Default::default()
    })
}

pub async fn search(
    http: &reqwest::Client,
    e: &JamendoEndpoints,
    term: &str,
    limit: u32,
) -> Result<Vec<SourceHit>, SourceError> {
    let albums = get_json(
        http,
        e,
        "/albums/",
        &[
            ("namesearch", term.to_string()),
            ("limit", (limit / 4).max(1).to_string()),
        ],
    )
    .await?;
    let tracks = get_json(
        http,
        e,
        "/tracks/",
        &[("search", term.to_string()), ("limit", limit.to_string())],
    )
    .await?;
    let mut out: Vec<SourceHit> = Vec::new();
    for (kind, v) in [("album", &albums), ("track", &tracks)] {
        if let Some(a) = v["results"].as_array() {
            out.extend(a.iter().filter_map(|x| hit(kind, x)));
        }
    }
    Ok(out.into_iter().take(limit as usize).collect())
}

pub async fn item(http: &reqwest::Client, e: &JamendoEndpoints, id: &str) -> Result<SourceItem, SourceError> {
    let (kind, raw) = id.split_once(':').unwrap_or(("track", id));
    let raw = numeric(raw)?;
    match kind {
        "track" => {
            let t = by_id(http, e, "/tracks/", raw, &[]).await?;
            track_item(&t).ok_or_else(|| SourceError::not_found(format!("no Jamendo track {raw}")))
        }
        "album" => {
            let a = by_id(http, e, "/albums/", raw, &[]).await?;
            let v = get_json(
                http,
                e,
                "/tracks/",
                &[
                    ("album_id", raw.to_string()),
                    ("order", "position".into()),
                    ("limit", "200".into()),
                ],
            )
            .await?;
            let tracks: Vec<SourceTrack> = v["results"]
                .as_array()
                .map(|l| {
                    l.iter()
                        .enumerate()
                        .filter_map(|(i, t)| source_track(t, i as u32 + 1))
                        .collect()
                })
                .unwrap_or_default();
            Ok(SourceItem {
                source: SOURCE_ID.into(),
                id: format!("album:{raw}"),
                title: a["name"].as_str().unwrap_or("Untitled").to_string(),
                creator: a["artist_name"].as_str().map(str::to_string),
                year: year_of(&a),
                description: None,
                licence: v["results"][0]["license_ccurl"].as_str().map(str::to_string),
                image: image_of(&a),
                url: page_url("album", raw),
                tracks,
                library_album_id: None,
                ..Default::default()
            })
        }
        _ => Err(SourceError::bad_request(
            "Jamendo items are track:<id> or album:<id>",
        )),
    }
}

/// The stream URL of a track (async), with the requested `audioformat` (`flac` or `mp32`).
pub async fn audio_url(
    http: &reqwest::Client,
    e: &JamendoEndpoints,
    id: &str,
    format: &str,
) -> Result<String, SourceError> {
    let raw = numeric(id)?;
    let t = by_id(http, e, "/tracks/", raw, &[("audioformat", format.into())]).await?;
    t["audio"]
        .as_str()
        .filter(|u| u.starts_with("https://") || u.starts_with("http://"))
        .map(str::to_string)
        .ok_or_else(|| SourceError::not_found("Jamendo has no stream for this track"))
}

/// The stream URL of a track (blocking; the audio thread).
pub fn audio_url_blocking(
    http: &reqwest::blocking::Client,
    e: &JamendoEndpoints,
    id: &str,
    format: &str,
) -> Result<String, String> {
    if !e.creds.configured() {
        return Err("Jamendo is not configured on this node".into());
    }
    let q = [
        ("client_id", e.creds.client_id.as_str()),
        ("format", "json"),
        ("id", id),
        ("audioformat", format),
    ];
    for _ in 0..2 {
        let resp = http
            .get(format!("{}/tracks/", e.base.trim_end_matches('/')))
            .query(&q)
            .send()
            .map_err(|err| err.without_url().to_string())?;
        if !resp.status().is_success() {
            return Err(format!("Jamendo answered {}", resp.status()));
        }
        let v: Value = crate::capped::json_blocking(resp, crate::capped::MAX_PLAYBACK_JSON_BYTES)
            .map_err(|err| err.to_string())?;
        if let Some(url) = v["results"][0]["audio"]
            .as_str()
            .filter(|u| u.starts_with("https://") || u.starts_with("http://"))
        {
            return Ok(url.to_string());
        }
    }
    Err(format!("Jamendo has no stream for track {id}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn documents_parse_and_never_carry_the_stream_url() {
        let t = serde_json::json!({"id": "1369762", "name": "Trifle № 9", "duration": 56, "artist_name": "Vladimir",
            "album_name": "Trifle № 9 (single)", "album_id": "164070", "releasedate": "2016-08-20", "position": 1,
            "image": "https://usercontent.jamendo.com?type=album&id=164070&width=300",
            "audio": "https://prod-1.storage.jamendo.com/?trackid=1369762&format=flac&from=app-SECRET",
            "license_ccurl": "http://creativecommons.org/licenses/by-nc-nd/3.0/", "shareurl": "https://www.jamendo.com/track/1369762"});
        let h = hit("track", &t).unwrap();
        assert_eq!(h.id, "track:1369762");
        assert_eq!(h.uri.as_deref(), Some("jamendo:track:1369762"));
        assert_eq!(h.url, "https://www.jamendo.com/track/1369762");
        assert_eq!((h.year, h.duration_ms), (Some(2016), Some(56_000)));
        let it = track_item(&t).unwrap();
        assert_eq!(it.title, "Trifle № 9 (single)");
        assert_eq!(it.tracks[0].title, "Trifle № 9");
        assert_eq!(it.tracks[0].url, "jamendo:track:1369762");
        assert_eq!(
            it.licence.as_deref(),
            Some("http://creativecommons.org/licenses/by-nc-nd/3.0/")
        );
        let all = serde_json::to_string(&(h, it)).unwrap();
        assert!(
            !all.contains("SECRET") && !all.contains("storage.jamendo"),
            "{all}"
        );
        assert!(hit("track", &serde_json::json!({"id": "x1", "name": "bad id"})).is_none());
        let creds = JamendoCredentials {
            client_id: "abc".into(),
            client_secret: "def".into(),
        };
        assert!(!format!("{creds:?}").contains("abc"));
    }

    #[tokio::test]
    async fn jamendo_oversized_json_rejected() {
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
        let ep = JamendoEndpoints {
            base: base.clone(),
            creds: JamendoCredentials {
                client_id: "abc".into(),
                client_secret: String::new(),
            },
        };
        let err = get_json(&reqwest::Client::new(), &ep, "/tracks/", &[])
            .await
            .unwrap_err();
        assert!(err.message.contains("longer than"), "got: {}", err.message);

        let ep_b = ep.clone();
        let err_b = tokio::task::spawn_blocking(move || {
            audio_url_blocking(&reqwest::blocking::Client::new(), &ep_b, "1369762", "flac")
        })
        .await
        .unwrap()
        .unwrap_err();
        assert!(err_b.contains("longer than"), "got: {err_b}");
    }
}
