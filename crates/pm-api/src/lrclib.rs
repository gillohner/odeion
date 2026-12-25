//! Lyrics from LRCLIB (lrclib.net, open and keyless) for songs whose files carry none and for
//! streamed songs. Delegates lookup to `pm_sources::lrclib` while keeping the node's routes,
//! contact requirement, and SQLite settings cache.

use crate::state::NodeState;
use crate::types::Lyrics;
use crate::ApiError;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_sources::lyrics::{
    cache_key, FoundLyrics, LookupError, Outcome, Query as LyricsLookupQuery, KEEP_FOUND_SECS, KEEP_NONE_SECS,
};
use serde::Deserialize;
use std::sync::{Arc, OnceLock, RwLock};

fn base() -> &'static RwLock<String> {
    static B: OnceLock<RwLock<String>> = OnceLock::new();
    B.get_or_init(|| RwLock::new(pm_sources::lrclib::DEFAULT_BASE.into()))
}

/// Tests point the lookups at a mock.
pub fn set_base(url: &str) {
    *base().write().expect("lrclib base") = url.trim_end_matches('/').to_string();
}

fn effective_base(s: &NodeState) -> String {
    s.lrclib_base
        .read()
        .expect("lrclib base")
        .clone()
        .unwrap_or_else(|| base().read().expect("lrclib base").clone())
}

fn read_cached(raw: &str, now: i64) -> Option<Outcome> {
    let c: serde_json::Value = serde_json::from_str(raw).ok()?;
    let age = now - c["at"].as_i64().unwrap_or(0);
    if c["v"].as_u64() == Some(2) {
        return match c["kind"].as_str()? {
            "found" if age < KEEP_FOUND_SECS => {
                let text = c["text"].as_str()?.to_string();
                let synced = c["synced"].as_bool().unwrap_or(false);
                Some(Outcome::Found(FoundLyrics {
                    source: pm_sources::lrclib::SOURCE_ID,
                    text,
                    synced,
                }))
            }
            "instrumental" if age < KEEP_FOUND_SECS => Some(Outcome::Instrumental {
                source: pm_sources::lrclib::SOURCE_ID,
            }),
            "none" if age < KEEP_NONE_SECS => Some(Outcome::NotFound),
            _ => None,
        };
    }
    // Pre-v2 cache format: keep cached found texts, ignore old "none" entries so they are asked again.
    let text = c["text"].as_str()?;
    (age < KEEP_FOUND_SECS).then(|| {
        Outcome::Found(FoundLyrics {
            source: pm_sources::lrclib::SOURCE_ID,
            text: text.to_string(),
            synced: c["synced"].as_bool().unwrap_or(false),
        })
    })
}

fn encode_cached(outcome: &Outcome, now: i64) -> serde_json::Value {
    match outcome {
        Outcome::Found(f) => serde_json::json!({
            "v": 2,
            "at": now,
            "kind": "found",
            "text": f.text,
            "synced": f.synced,
        }),
        Outcome::Instrumental { .. } => serde_json::json!({
            "v": 2,
            "at": now,
            "kind": "instrumental",
        }),
        Outcome::NotFound => serde_json::json!({
            "v": 2,
            "at": now,
            "kind": "none",
        }),
    }
}

/// LRCLIB's lyrics outcome for a song (`Found`, `Instrumental`, `NotFound`), cached in settings.
/// Errors are returned and never cached.
pub(crate) async fn find(
    s: &NodeState,
    title: &str,
    artist: &str,
    album: Option<&str>,
    duration_ms: Option<u64>,
) -> Result<Outcome, LookupError> {
    let title = title.trim();
    let artist = artist.trim();
    // Outside services hear who asks (the contact in the User-Agent); none set, none asked
    if title.is_empty() || artist.is_empty() || s.contact().is_empty() {
        return Ok(Outcome::NotFound);
    }
    let secs = duration_ms.map(|d| (d + 500) / 1000).unwrap_or(0);
    let k = cache_key(title, artist, secs);
    if let Some(v) = s
        .library
        .lock()
        .expect("library poisoned")
        .get_setting(&k)
        .ok()
        .flatten()
    {
        if let Some(cached) = read_cached(&v, pm_library::db::now_unix()) {
            return Ok(cached);
        }
    }
    let q = LyricsLookupQuery {
        title,
        artist,
        album,
        duration_ms,
    };
    let outcome = pm_sources::lrclib::lookup(&s.http_client(), &effective_base(s), None, &q).await?;
    let val = encode_cached(&outcome, pm_library::db::now_unix()).to_string();
    let _ = s.library.lock().expect("library poisoned").set_setting(&k, &val);
    Ok(outcome)
}

pub(crate) fn lyrics_json(track_id: i64, text: String, source: String) -> Json<Lyrics> {
    let (lines, synced) = pm_library::lyrics::parse(&text);
    Json(Lyrics {
        track_id,
        source,
        synced,
        text,
        lines,
    })
}

pub(crate) fn outcome_response(track_id: i64, outcome: Outcome, not_found_msg: &str) -> Response {
    match outcome {
        Outcome::Found(f) => {
            let text = if !f.synced {
                pm_sources::lrclib::strip_lrc_timestamps(&f.text)
            } else {
                f.text
            };
            lyrics_json(track_id, text, f.source.into()).into_response()
        }
        Outcome::Instrumental { source } => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({
                "error": "Instrumental",
                "instrumental": true,
                "source": source,
            })),
        )
            .into_response(),
        Outcome::NotFound => ApiError::not_found(not_found_msg).into_response(),
    }
}

pub(crate) fn error_response(e: LookupError) -> Response {
    match e {
        LookupError::RateLimited => {
            ApiError::new(StatusCode::SERVICE_UNAVAILABLE, e.to_string()).into_response()
        }
        LookupError::Upstream(msg) => ApiError::new(StatusCode::BAD_GATEWAY, msg).into_response(),
    }
}

#[derive(Debug, Deserialize)]
pub struct LyricsQuery {
    pub title: String,
    pub artist: String,
    #[serde(default)]
    pub album: Option<String>,
    #[serde(default)]
    pub duration_ms: Option<u64>,
}

/// `GET /v1/lyrics?title&artist&album&duration_ms`: lyrics for a streamed song.
pub(crate) async fn get(State(s): State<Arc<NodeState>>, Query(q): Query<LyricsQuery>) -> Response {
    match find(&s, &q.title, &q.artist, q.album.as_deref(), q.duration_ms).await {
        Ok(outcome) => outcome_response(0, outcome, "No lyrics found for this song"),
        Err(e) => error_response(e),
    }
}
