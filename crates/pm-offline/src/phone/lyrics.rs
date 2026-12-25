//! Lyrics in phone mode:
//! - `GET /v1/library/tracks/{id}/lyrics`: sidecar `.lrc`, then embedded tags, then LRCLIB.
//! - `GET /v1/lyrics?title&artist&album&duration_ms`: LRCLIB.
//!
//! Answers are cached per person in `phone/<pubky>/lyrics.json` (found/instrumental kept long,
//! not found kept 1 day, bounded count) so found lyrics work offline. Errors are never cached.

use super::{err, Phone};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_sources::lyrics::{
    cache_key, FoundLyrics, LookupError, Outcome, Query as LyricsLookupQuery, KEEP_FOUND_SECS, KEEP_NONE_SECS,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path as FsPath, PathBuf};
use std::sync::{Arc, Mutex};

const FILE: &str = "lyrics.json";
const DEFAULT_MAX_ENTRIES: usize = 500;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum CachedKind {
    Found { text: String, synced: bool },
    Instrumental,
    None,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Entry {
    #[serde(default)]
    v: u8,
    at: i64,
    #[serde(default)]
    used: i64,
    #[serde(flatten)]
    kind: CachedKind,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct StoreData {
    #[serde(default)]
    entries: BTreeMap<String, Entry>,
}

/// Bounded persistent LRCLIB cache for one person on the phone.
pub struct Cache {
    path: PathBuf,
    max_entries: usize,
    entries: Mutex<BTreeMap<String, Entry>>,
    save_lock: Mutex<()>,
    turns: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

impl Cache {
    pub fn open(dir: &FsPath) -> Self {
        Self::open_with_cap(dir, DEFAULT_MAX_ENTRIES)
    }

    fn open_with_cap(dir: &FsPath, max_entries: usize) -> Self {
        let path = dir.join(FILE);
        let entries = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice::<StoreData>(&bytes)
                .map(|d| d.entries)
                .unwrap_or_else(|e| {
                    tracing::warn!("phone mode: could not read {}: {e}", path.display());
                    BTreeMap::new()
                }),
            Err(_) => BTreeMap::new(),
        };
        Self {
            path,
            max_entries,
            entries: Mutex::new(entries),
            save_lock: Mutex::new(()),
            turns: Mutex::new(HashMap::new()),
        }
    }

    fn turn(&self, key: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut turns = self.turns.lock().unwrap_or_else(|e| e.into_inner());
        if turns.len() > 64 {
            turns.retain(|_, v| Arc::strong_count(v) > 1);
        }
        turns.entry(key.to_string()).or_default().clone()
    }

    fn is_fresh(entry: &Entry, now: i64) -> bool {
        if entry.v != 2 {
            return false;
        }
        let age = now - entry.at;
        match entry.kind {
            CachedKind::Found { .. } | CachedKind::Instrumental => age < KEEP_FOUND_SECS,
            CachedKind::None => age < KEEP_NONE_SECS,
        }
    }

    fn get(&self, key: &str, now: i64) -> Option<Outcome> {
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let entry = entries.get_mut(key)?;
        if !Self::is_fresh(entry, now) {
            return None;
        }
        entry.used = now;
        Some(match &entry.kind {
            CachedKind::Found { text, synced } => Outcome::Found(FoundLyrics {
                source: pm_sources::lrclib::SOURCE_ID,
                text: text.clone(),
                synced: *synced,
            }),
            CachedKind::Instrumental => Outcome::Instrumental {
                source: pm_sources::lrclib::SOURCE_ID,
            },
            CachedKind::None => Outcome::NotFound,
        })
    }

    fn put(&self, key: String, outcome: &Outcome, now: i64) {
        let kind = match outcome {
            Outcome::Found(f) => CachedKind::Found {
                text: f.text.clone(),
                synced: f.synced,
            },
            Outcome::Instrumental { .. } => CachedKind::Instrumental,
            Outcome::NotFound => CachedKind::None,
        };
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        entries.insert(
            key,
            Entry {
                v: 2,
                at: now,
                used: now,
                kind,
            },
        );
        if entries.len() > self.max_entries {
            entries.retain(|_, e| Self::is_fresh(e, now));
        }
        while entries.len() > self.max_entries {
            let victim = entries
                .iter()
                .min_by_key(|(k, e)| {
                    let tier = match e.kind {
                        CachedKind::None => 0u8,
                        CachedKind::Instrumental | CachedKind::Found { .. } => 1u8,
                    };
                    (tier, e.used, e.at, (*k).clone())
                })
                .map(|(k, _)| k.clone());
            let Some(k) = victim else { break };
            entries.remove(&k);
        }
        drop(entries);
        let _saving = self.save_lock.lock().unwrap_or_else(|e| e.into_inner());
        let snapshot = StoreData {
            entries: self.entries.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        };
        let _ = save_atomic(&self.path, &snapshot);
    }
}

fn save_atomic(path: &FsPath, data: &StoreData) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_vec(data).map_err(std::io::Error::other)?;
    std::fs::write(&tmp, &body)?;
    std::fs::rename(&tmp, path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

async fn find(
    p: &Phone,
    title: &str,
    artist: &str,
    album: Option<&str>,
    duration_ms: Option<u64>,
) -> Result<Outcome, LookupError> {
    let title = title.trim();
    let artist = artist.trim();
    if title.is_empty() || artist.is_empty() {
        return Ok(Outcome::NotFound);
    }
    let secs = duration_ms.map(|d| (d + 500) / 1000).unwrap_or(0);
    let key = cache_key(title, artist, secs);
    let now = pm_sources::now_unix();
    if let Some(cached) = p.lyrics.get(&key, now) {
        return Ok(cached);
    }
    let turn = p.lyrics.turn(&key);
    let _guard = turn.lock().await;
    let now = pm_sources::now_unix();
    if let Some(cached) = p.lyrics.get(&key, now) {
        return Ok(cached);
    }
    let base = p.lrclib_base.read().unwrap_or_else(|e| e.into_inner()).clone();
    let ua = pm_sources::lyrics::phone_user_agent();
    let q = LyricsLookupQuery {
        title,
        artist,
        album,
        duration_ms,
    };
    let outcome = pm_sources::lrclib::lookup(&p.http, &base, Some(&ua), &q).await?;
    p.lyrics.put(key, &outcome, pm_sources::now_unix());
    Ok(outcome)
}

fn lyrics_response(track_id: i64, text: String, source: &str) -> Response {
    let (lines, synced) = pm_library::lyrics::parse(&text);
    Json(json!({
        "track_id": track_id,
        "source": source,
        "synced": synced,
        "text": text,
        "lines": lines,
    }))
    .into_response()
}

fn outcome_response(track_id: i64, outcome: Outcome, not_found_msg: &str) -> Response {
    match outcome {
        Outcome::Found(f) => {
            let text = if !f.synced {
                pm_sources::lrclib::strip_lrc_timestamps(&f.text)
            } else {
                f.text
            };
            lyrics_response(track_id, text, f.source)
        }
        Outcome::Instrumental { source } => (
            StatusCode::NOT_FOUND,
            Json(json!({
                "error": "Instrumental",
                "instrumental": true,
                "source": source,
            })),
        )
            .into_response(),
        Outcome::NotFound => err(StatusCode::NOT_FOUND, not_found_msg),
    }
}

fn error_response(e: LookupError) -> Response {
    match e {
        LookupError::RateLimited => err(StatusCode::SERVICE_UNAVAILABLE, &e.to_string()),
        LookupError::Upstream(msg) => err(StatusCode::BAD_GATEWAY, &msg),
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct LyricsQuery {
    title: String,
    artist: String,
    #[serde(default)]
    album: Option<String>,
    #[serde(default)]
    duration_ms: Option<u64>,
}

/// `GET /v1/lyrics?title&artist&album&duration_ms`: lyrics for a streamed song.
pub(crate) async fn get(State(p): State<Arc<Phone>>, Query(q): Query<LyricsQuery>) -> Response {
    match find(&p, &q.title, &q.artist, q.album.as_deref(), q.duration_ms).await {
        Ok(outcome) => outcome_response(0, outcome, "No lyrics found for this song"),
        Err(e) => error_response(e),
    }
}

/// `GET /v1/library/tracks/{id}/lyrics`: sidecar `.lrc`, then embedded tags, then LRCLIB.
pub(crate) async fn track(State(p): State<Arc<Phone>>, Path(id): Path<i64>) -> Response {
    let Some(song) = p.songs.get(id) else {
        return err(StatusCode::NOT_FOUND, "not on this phone");
    };
    let path = p.songs.path_of(&song);
    let local = tokio::task::spawn_blocking(move || {
        if let Some(text) = pm_library::lyrics::sidecar(&path) {
            return Some((text, "lrc"));
        }
        if let Ok((_, tags)) = pm_library::tags::probe_and_read(&path) {
            if let Some(text) = tags.lyrics.filter(|t| !t.trim().is_empty()) {
                return Some((text, "tag"));
            }
        }
        None
    })
    .await
    .ok()
    .flatten();
    if let Some((text, source)) = local {
        return lyrics_response(id, text, source);
    }
    let artist = song.artists.join(", ");
    match find(&p, &song.title, &artist, song.album.as_deref(), song.duration_ms).await {
        Ok(outcome) => outcome_response(id, outcome, &format!("no lyrics for track {id}")),
        Err(e) => error_response(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_bounds_entries_expires_none_in_one_day_and_reasks_old_v1_none() {
        let dir = tempfile::tempdir().unwrap();
        let cache = Cache::open_with_cap(dir.path(), 3);
        let now = 1_700_000_000;

        cache.put("none-old".into(), &Outcome::NotFound, now);
        cache.put(
            "found-1".into(),
            &Outcome::Found(FoundLyrics {
                source: "lrclib",
                text: "One".into(),
                synced: false,
            }),
            now + 1,
        );
        cache.put(
            "found-2".into(),
            &Outcome::Found(FoundLyrics {
                source: "lrclib",
                text: "Two".into(),
                synced: false,
            }),
            now + 2,
        );
        // Fourth entry evicts "none-old" first before found entries
        cache.put(
            "inst-3".into(),
            &Outcome::Instrumental { source: "lrclib" },
            now + 3,
        );
        assert!(cache.get("none-old", now + 4).is_none());
        assert!(cache.get("found-1", now + 4).is_some());
        assert!(cache.get("found-2", now + 4).is_some());
        assert!(cache.get("inst-3", now + 4).is_some());

        // "none" expires after 1 day (86_400 s), while "found" stays
        let ttl_cache = Cache::open_with_cap(dir.path(), 4);
        ttl_cache.put("none-ttl".into(), &Outcome::NotFound, now + 10);
        assert_eq!(
            ttl_cache.get("none-ttl", now + 10 + 3_600),
            Some(Outcome::NotFound)
        );
        assert_eq!(ttl_cache.get("none-ttl", now + 10 + KEEP_NONE_SECS), None);
        assert!(ttl_cache.get("inst-3", now + 10 + KEEP_NONE_SECS).is_some());

        // Reload from disk keeps found entries offline
        let reopened = Cache::open_with_cap(dir.path(), 4);
        assert!(reopened.get("inst-3", now + 20).is_some());

        // Old v1 entry (v: 0 / absent) is ignored so it is asked again
        std::fs::write(
            dir.path().join(FILE),
            serde_json::json!({
                "entries": {
                    "legacy-none": { "at": now, "kind": "none" }
                }
            })
            .to_string(),
        )
        .unwrap();
        let legacy = Cache::open_with_cap(dir.path(), 3);
        assert!(legacy.get("legacy-none", now + 10).is_none());
    }
}
