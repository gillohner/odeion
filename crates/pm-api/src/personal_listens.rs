//! A listener's own play history and synced Pubky listen posts (`/priv|pub/music/v1/posts/`).
//!
//! - **Local play history** (`person.<z32>.play_history`, newest first, capped at `MAX_PLAY_HISTORY`):
//!   never synced to the homeserver, matches Phone Mode's `play-history.json` (`GET/POST /v1/library/history`
//!   and Home's Recently played / Most played / Forgotten bookmarks).
//! - **Synced listen posts** (`person.<z32>.listens`, `GET /v1/me/listens`, `.../stats`, `.../settings`,
//!   `.../visibility`, `DELETE /v1/me/listens`): `/music/v1/posts/` under the root picked by `history`
//!   (`private` by default, `public`, or `off`), syncing with the listener's own homeserver through their
//!   grant (`LISTENS_CAPABILITY`).
//! - **Race safety:** every handler captures `personal::request_started(s)` before any `.await`, holds
//!   `person_lock(s, key)` around its homeserver session, and acquires `s.roster` + re-checks
//!   `require_access` right before every local write; zone plays check `people::listed_for_music`
//!   under the library lock right before writing. Local state is always saved before remote deletes.

use crate::accounts::PERSON_PREFIX;
use crate::personal::{
    backend, is_lost, mark_lost, needs_connect, person_lock, request_started, require_access, save_setting,
    PersonalError, PersonalHomeserver,
};
use crate::song_identity::{cached_link_identity, link_key, parse_service_track, CachedLinkMeta};
use crate::state::NodeState;
use crate::types::*;
use crate::{ApiError, ApiResult};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_library::{Library, PlayEntry};
use pm_model::{Album, Artist, Confidence, MusicUri, Track, TrackId};
use pm_pubky::{v1, Activity, ActivitySource, MusicContent};
use pubky_music_specs::MUSIC_NAMESPACE;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;
use std::time::{Duration, Instant};

const MAX_PLAY_HISTORY: usize = 200;
const MAX_LISTENS: usize = 2_000;
const CALLS_PER_REQUEST: usize = 32;
const READS_PER_REQUEST: usize = 16;
const REQUEST_TIME: Duration = Duration::from_secs(8);
const TWIN_SECS: i64 = 5;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct LocalPlay {
    pub id: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub track_id: Option<i64>,
    pub uri: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zone: Option<String>,
    pub played_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredListen {
    id: String,
    uri: String,
    played_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source: Option<ActivitySource>,
    visibility: String,
    #[serde(default)]
    synced: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    stale_paths: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ListensCopy {
    #[serde(default)]
    history: ListenHistory,
    #[serde(default)]
    cleared_before: Option<i64>,
    #[serde(default)]
    items: BTreeMap<String, StoredListen>,
    #[serde(default)]
    pending_put: BTreeSet<String>,
    /// Remote version paths to delete on the homeserver (local state already cleared/moved).
    #[serde(default)]
    pending_delete: Vec<String>,
    #[serde(default)]
    remote_versions: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    unread: bool,
}

fn norm_key(key: &str) -> &str {
    key.trim_start_matches("pubky")
}

fn play_history_key(key: &str) -> String {
    format!("{PERSON_PREFIX}{}.play_history", norm_key(key))
}

fn listens_key(key: &str) -> String {
    format!("{PERSON_PREFIX}{}.listens", norm_key(key))
}

fn load_play_history(lib: &Library, key: &str) -> Result<Vec<LocalPlay>, ApiError> {
    let Some(raw) = lib.get_setting(&play_history_key(key))? else {
        return Ok(Vec::new());
    };
    serde_json::from_str(&raw).map_err(|e| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("cannot read play history: {e}"),
        )
    })
}

fn load_listens(lib: &Library, key: &str) -> Result<ListensCopy, ApiError> {
    let Some(raw) = lib.get_setting(&listens_key(key))? else {
        return Ok(ListensCopy::default());
    };
    serde_json::from_str(&raw).map_err(|e| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("cannot read listens copy: {e}"),
        )
    })
}

pub(crate) fn pending(s: &NodeState, key: &str) -> Result<usize, ApiError> {
    let lib = s.library.lock().expect("library poisoned");
    let c = load_listens(&lib, key)?;
    Ok(c.pending_put.len() + c.pending_delete.len())
}

pub(crate) fn behind(s: &NodeState, key: &str) -> Result<bool, ApiError> {
    let lib = s.library.lock().expect("library poisoned");
    Ok(load_listens(&lib, key)?.unread)
}

pub(crate) fn has_played(s: &NodeState, key: &str) -> bool {
    let lib = s.library.lock().expect("library poisoned");
    load_play_history(&lib, key).is_ok_and(|p| !p.is_empty())
}

pub(crate) type LastPlayedMaps = (Vec<LocalPlay>, HashMap<i64, i64>, HashMap<String, i64>);

pub(crate) async fn last_played_maps(s: &Arc<NodeState>, key: &str) -> Result<LastPlayedMaps, ApiError> {
    let plays = named_plays(s, key, NAMES_FOR).await?;
    let mut by_track: HashMap<i64, i64> = HashMap::new();
    let mut by_uri: HashMap<String, i64> = HashMap::new();
    for p in &plays {
        if let Some(tid) = p.track_id {
            by_track
                .entry(tid)
                .and_modify(|cur| *cur = (*cur).max(p.played_at))
                .or_insert(p.played_at);
        }
        by_uri
            .entry(p.uri.clone())
            .and_modify(|cur| *cur = (*cur).max(p.played_at))
            .or_insert(p.played_at);
    }
    Ok((plays, by_track, by_uri))
}

/// The names a play carries, when it has a title.
fn play_name(p: &LocalPlay) -> Option<CachedLinkMeta> {
    let title = p
        .title
        .clone()
        .filter(|t| !t.trim().is_empty() && !crate::discover::only_the_site(&p.uri, Some(t)))?;
    Some(CachedLinkMeta {
        title: Some(title),
        artist: p.artist.clone(),
        album: p.album.clone(),
        album_id: None,
        image: p.image.clone(),
        duration_ms: p.duration_ms,
    })
}

/// The names the asking listener played a link with, from their own history (no one else's).
pub(crate) fn name_of(s: &NodeState, url: &str) -> Option<CachedLinkMeta> {
    let key = crate::accounts::asking().by()?;
    let link = link_key(url);
    let lib = s.library.lock().expect("library poisoned");
    let plays = load_play_history(&lib, &key).ok()?;
    plays
        .iter()
        .filter(|p| link_key(&p.uri) == link)
        .find_map(play_name)
}

/// How long Home waits for the names of plays kept without one.
const NAMES_FOR: Duration = Duration::from_secs(2);
/// How many songs are asked for at a time, and how long one isn't asked for again.
const NAMES_AT_ONCE: usize = 20;
const NAME_AGAIN: Duration = Duration::from_secs(600);

/// Which of `links` to ask for now: none asked for by this person a moment ago.
fn names_to_ask(links: Vec<String>) -> Vec<String> {
    static ASKED: std::sync::OnceLock<std::sync::Mutex<HashMap<String, Instant>>> =
        std::sync::OnceLock::new();
    let who = crate::accounts::asking().tag();
    let mut asked = ASKED
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    asked.retain(|_, at| at.elapsed() < NAME_AGAIN);
    links
        .into_iter()
        .filter(|l| !asked.contains_key(&format!("{who}|{l}")))
        .take(NAMES_AT_ONCE)
        .collect::<Vec<_>>()
        .into_iter()
        .inspect(|l| {
            asked.insert(format!("{who}|{l}"), Instant::now());
        })
        .collect()
}

/// Gives plays kept without a name ("Untitled") the one known by now; answers the links of those
/// still without.
fn fill_names(lib: &Library, plays: &mut [LocalPlay]) -> Vec<String> {
    let mut left: Vec<String> = Vec::new();
    for p in plays.iter_mut().filter(|p| p.track_id.is_none()) {
        if play_name(p).is_some() {
            continue;
        }
        p.title = None;
        let link = link_key(&p.uri);
        match cached_link_identity(lib, &link)
            .meta
            .filter(|m| m.title.is_some())
        {
            Some(m) => {
                p.title = m.title;
                p.artist = p.artist.take().or(m.artist);
                p.album = p.album.take().or(m.album);
                p.image = p.image.take().or(m.image);
                p.duration_ms = p.duration_ms.or(m.duration_ms);
            }
            None if parse_service_track(&link).is_some() && !left.contains(&link) => left.push(link),
            None => {}
        }
    }
    left
}

/// A listener's plays, each with its name. The ones nobody knows yet are asked for (with their own
/// sign-ins), waited for `wait` long and there for the next look.
async fn named_plays(s: &Arc<NodeState>, key: &str, wait: Duration) -> Result<Vec<LocalPlay>, ApiError> {
    let (mut plays, left) = {
        let lib = s.library.lock().expect("library poisoned");
        let mut plays = load_play_history(&lib, key)?;
        let left = fill_names(&lib, &mut plays);
        (plays, left)
    };
    let ask = names_to_ask(left);
    if ask.is_empty() {
        return Ok(plays);
    }
    let s2 = s.clone();
    let asked = crate::accounts::spawn_asking(async move {
        crate::discover::describe_uris(&s2, &ask).await;
    });
    if !wait.is_zero() {
        let _ = tokio::time::timeout(wait, asked).await;
        fill_names(&s.library.lock().expect("library poisoned"), &mut plays);
    }
    Ok(plays)
}

fn synthetic_track(p: &LocalPlay) -> Track {
    let artists = p
        .artist
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|name| {
            vec![Artist {
                id: None,
                name: name.to_string(),
                mbid: None,
            }]
        })
        .unwrap_or_default();
    let album = p
        .album
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|title| Album {
            id: None,
            title: title.to_string(),
            album_artist: p.artist.clone(),
            release_mbid: None,
            release_group_mbid: None,
            year: None,
            upc: None,
            total_discs: None,
        });
    Track {
        id: p.track_id.map(TrackId),
        title: p.title.clone().unwrap_or_else(|| p.uri.clone()),
        artists,
        album,
        track_no: None,
        disc_no: None,
        duration_ms: p.duration_ms,
        file: pm_model::AudioFile {
            path: Default::default(),
            size_bytes: 0,
            mtime_unix: 0,
            container: String::new(),
            format: pm_model::AudioFormat::pcm(44_100, 16, 2),
            duration_ms: p.duration_ms,
        },
        recording_mbid: None,
        isrc: None,
        acoustid: None,
        canonical: MusicUri::parse(&p.uri)
            .ok()
            .map(|u| (u, Confidence::ConfirmedByUser)),
        replaygain_track_gain_db: None,
        replaygain_album_gain_db: None,
        genres: Vec::new(),
    }
}

pub(crate) fn to_play_entry(lib: &Library, p: &LocalPlay) -> PlayEntry {
    let track = p
        .track_id
        .and_then(|id| lib.get_track(TrackId(id)).ok().flatten())
        .unwrap_or_else(|| synthetic_track(p));
    PlayEntry {
        id: p.id,
        track,
        zone: p.zone.clone(),
        played_at: p.played_at,
    }
}

pub(crate) async fn history_entries(
    s: &Arc<NodeState>,
    key: &str,
    limit: usize,
) -> Result<Vec<PlayEntry>, ApiError> {
    let plays = named_plays(s, key, NAMES_FOR).await?;
    let lib = s.library.lock().expect("library poisoned");
    Ok(plays
        .into_iter()
        .take(limit)
        .map(|p| to_play_entry(&lib, &p))
        .collect())
}

fn push_local_play(history: &mut Vec<LocalPlay>, entry: LocalPlay) -> bool {
    let dup = history.iter().any(|e| {
        e.played_at == entry.played_at
            && e.zone == entry.zone
            && ((entry.track_id.is_some() && e.track_id == entry.track_id) || e.uri == entry.uri)
    });
    if dup {
        return false;
    }
    history.push(entry);
    history.sort_by(|a, b| b.played_at.cmp(&a.played_at).then_with(|| b.id.cmp(&a.id)));
    history.truncate(MAX_PLAY_HISTORY);
    true
}

fn listen_input_from_uri(
    lib: &Library,
    raw_uri: &str,
    duration_ms: Option<u64>,
) -> Option<(MusicUri, ActivitySource, Option<u64>)> {
    if let Some(id) = raw_uri
        .strip_prefix(crate::sources::TRACK_SCHEME)
        .and_then(|r| r.parse::<i64>().ok())
    {
        let t = lib.get_track(TrackId(id)).ok().flatten()?;
        let u = t.publishable_uri().cloned()?;
        return Some((u, ActivitySource::Local, t.duration_ms.or(duration_ms)));
    }
    let u = MusicUri::parse(raw_uri).ok()?;
    let source = match &u {
        MusicUri::Service(l) => ActivitySource::Service {
            name: l.service.label().to_string(),
        },
        _ => ActivitySource::Unknown,
    };
    Some((u, source, duration_ms))
}

fn add_listen_to_copy(
    copy: &mut ListensCopy,
    uri: &MusicUri,
    source: ActivitySource,
    duration_ms: Option<u64>,
    played_at_micros: i64,
) -> Option<String> {
    let vis = match copy.history {
        ListenHistory::Off => return None,
        ListenHistory::Private => "private",
        ListenHistory::Public => "public",
    };
    let url = uri.to_url();
    if let Some(existing) = copy
        .items
        .values()
        .find(|i| i.played_at == played_at_micros && i.uri == url)
    {
        return Some(existing.id.clone());
    }
    let mut written = pm_pubky::ids::now_micros();
    let mut id = pm_pubky::ids::timestamp_id(written);
    while copy.items.contains_key(&id) {
        written += 1;
        id = pm_pubky::ids::timestamp_id(written);
    }
    copy.items.insert(
        id.clone(),
        StoredListen {
            id: id.clone(),
            uri: url,
            played_at: played_at_micros,
            duration_ms,
            source: Some(source),
            visibility: vis.to_string(),
            synced: false,
            stale_paths: Vec::new(),
        },
    );
    copy.pending_put.insert(id.clone());
    trim_listens(copy);
    Some(id)
}

fn trim_listens(copy: &mut ListensCopy) {
    if copy.items.len() <= MAX_LISTENS {
        return;
    }
    let mut by_age: Vec<(i64, String)> = copy.items.iter().map(|(k, v)| (v.played_at, k.clone())).collect();
    by_age.sort_by_key(|(t, k)| (*t, k.clone()));
    let drop_n = by_age.len().saturating_sub(MAX_LISTENS);
    for (_, k) in by_age.into_iter().take(drop_n) {
        if !copy.pending_put.contains(&k) {
            copy.items.remove(&k);
        }
    }
}

/// Which active listener owns a non-owner play on `zone`, if any (`None` for party guests).
pub(crate) fn zone_listener_of(s: &NodeState, zone: &str, item: &pm_zones::QueueItem) -> Option<String> {
    let key = if let Some(ref by) = item.by {
        Some(by.clone())
    } else if crate::party::open_on(s, zone) || crate::listens::plays_are_the_owners(s, zone) {
        None
    } else {
        crate::presence::player_for(s, zone).filter(|k| k != crate::presence::OWNER)
    }?;
    let lib = s.library.lock().expect("library poisoned");
    crate::people::listed_for_music(&lib, &key).then_some(key)
}

/// Record a zone track start into the listener's local play history + queued Pubky listen.
/// Verifies `listed_for_music` under the library lock right before writing so a concurrent
/// removal in People never resurrects `person.<z32>.*` settings.
pub(crate) fn record_zone_play(s: &Arc<NodeState>, key: &str, zone: &str, item: &pm_zones::QueueItem) {
    let started = crate::people::access_started(s);
    let now_s = pm_library::db::now_unix();
    let now_us = pm_pubky::ids::now_micros();
    let track_id = item
        .uri
        .strip_prefix(crate::sources::TRACK_SCHEME)
        .and_then(|r| r.parse::<i64>().ok());
    {
        let lib = s.library.lock().expect("library poisoned");
        if !crate::people::listed_for_music(&lib, key) {
            return;
        }
        let lib_track = track_id.and_then(|id| lib.get_track(TrackId(id)).ok().flatten());
        let resolved_uri = lib_track
            .as_ref()
            .and_then(|t| t.publishable_uri().map(|u| u.to_url()))
            .unwrap_or_else(|| item.uri.clone());
        let mut hist = load_play_history(&lib, key).unwrap_or_default();
        let entry = LocalPlay {
            id: now_us,
            track_id,
            uri: resolved_uri.clone(),
            title: item
                .title
                .clone()
                .or_else(|| lib_track.as_ref().map(|t| t.title.clone())),
            artist: item.artist.clone().or_else(|| {
                lib_track.as_ref().filter(|t| !t.artists.is_empty()).map(|t| {
                    t.artists
                        .iter()
                        .map(|a| a.name.as_str())
                        .collect::<Vec<_>>()
                        .join(", ")
                })
            }),
            album: item.album.clone().or_else(|| {
                lib_track
                    .as_ref()
                    .and_then(|t| t.album.as_ref().map(|a| a.title.clone()))
            }),
            image: item.image.clone(),
            duration_ms: item
                .duration_ms
                .or_else(|| lib_track.as_ref().and_then(|t| t.duration_ms)),
            zone: Some(zone.to_string()),
            played_at: now_s,
        };
        if push_local_play(&mut hist, entry) {
            let _ = lib.set_setting(
                &play_history_key(key),
                &serde_json::to_string(&hist).expect("play history serializes"),
            );
        }
        if let Some((music, source, dur)) = listen_input_from_uri(&lib, &item.uri, item.duration_ms) {
            let mut copy = load_listens(&lib, key).unwrap_or_default();
            if add_listen_to_copy(&mut copy, &music, source, dur, now_us).is_some() {
                let _ = lib.set_setting(
                    &listens_key(key),
                    &serde_json::to_string(&copy).expect("listens copy serializes"),
                );
            }
        }
    }

    // Best-effort background push when the homeserver has a listen grant.
    let s2 = s.clone();
    let key2 = key.to_string();
    tokio::spawn(async move {
        let b = backend(&s2);
        if !has_listens_cap(b.as_ref(), &key2).await {
            return;
        }
        let lock = person_lock(&s2, &key2);
        let _one = lock.lock().await;
        if require_access(&s2, &key2, started).is_err() {
            return;
        }
        let Ok(mut copy) = ({
            let lib = s2.library.lock().expect("library poisoned");
            load_listens(&lib, &key2)
        }) else {
            return;
        };
        if copy.pending_put.is_empty() && copy.pending_delete.is_empty() {
            return;
        }
        let _ = push_pending(&s2, &key2, started, b.as_ref(), &mut copy).await;
    });
}

/// `POST /v1/library/history` for a listener: accepts `{track_id}` or `{uri, title, ...}`.
/// Never returns `409 needs_connect`; stores locally even when disconnected or homeserver is down.
pub(crate) async fn record_http_play(s: &Arc<NodeState>, key: &str, req: RecordPlay) -> ApiResult<History> {
    let started = request_started(s);
    let now_s = pm_library::db::now_unix();
    let played_s = req.played_at.unwrap_or(now_s);
    let played_us = played_s.saturating_mul(1_000_000);

    // Validate before taking locks: unknown track_id or missing both track_id and uri.
    let (resolved_uri, title, artist, album, image, duration_ms, listen_input) = {
        let lib = s.library.lock().expect("library poisoned");
        if let Some(tid) = req.track_id {
            let t = lib
                .get_track(TrackId(tid))?
                .ok_or_else(|| ApiError::not_found(format!("track {tid}")))?;
            let uri_str = t
                .publishable_uri()
                .map(|u| u.to_url())
                .or_else(|| req.uri.clone())
                .unwrap_or_else(|| format!("{}{tid}", crate::sources::TRACK_SCHEME));
            let artist_str = (!t.artists.is_empty()).then(|| {
                t.artists
                    .iter()
                    .map(|a| a.name.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            });
            let album_str = t.album.as_ref().map(|a| a.title.clone());
            let dur = t.duration_ms.or(req.duration_ms);
            let listen = t
                .publishable_uri()
                .cloned()
                .map(|u| (u, ActivitySource::Local, dur));
            (
                uri_str,
                Some(t.title),
                artist_str,
                album_str,
                req.image.clone(),
                dur,
                listen,
            )
        } else if let Some(raw_uri) = req.uri.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
            let listen = listen_input_from_uri(&lib, raw_uri, req.duration_ms);
            let uri_str = listen
                .as_ref()
                .map(|(u, _, _)| u.to_url())
                .unwrap_or_else(|| raw_uri.to_string());
            (
                uri_str,
                req.title.clone(),
                req.artist.clone(),
                req.album.clone(),
                req.image.clone(),
                req.duration_ms,
                listen,
            )
        } else {
            return Err(ApiError::bad_request("track_id or uri is required"));
        }
    };

    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    require_access(s, key, started)?;

    let (hist, copy_opt) = {
        let lib = s.library.lock().expect("library poisoned");
        let mut hist = load_play_history(&lib, key)?;
        let entry = LocalPlay {
            id: pm_pubky::ids::now_micros(),
            track_id: req.track_id,
            uri: resolved_uri,
            title,
            artist,
            album,
            image,
            duration_ms,
            zone: req.zone.clone(),
            played_at: played_s,
        };
        push_local_play(&mut hist, entry);
        let mut copy_out = None;
        if let Some((music, source, dur)) = listen_input {
            let mut copy = load_listens(&lib, key)?;
            if add_listen_to_copy(&mut copy, &music, source, dur, played_us).is_some() {
                copy_out = Some(copy);
            }
        }
        (hist, copy_out)
    };

    save_setting(
        s,
        key,
        &play_history_key(key),
        &serde_json::to_string(&hist).expect("play history serializes"),
        started,
    )
    .await?;
    if let Some(copy) = copy_opt {
        save_setting(
            s,
            key,
            &listens_key(key),
            &serde_json::to_string(&copy).expect("listens copy serializes"),
            started,
        )
        .await?;
    }

    let plays = {
        let lib = s.library.lock().expect("library poisoned");
        hist.into_iter()
            .take(1)
            .map(|p| to_play_entry(&lib, &p))
            .collect()
    };

    // Best-effort async push if connected with LISTENS_CAPABILITY
    let s2 = s.clone();
    let key2 = key.to_string();
    tokio::spawn(async move {
        let b = backend(&s2);
        if !has_listens_cap(b.as_ref(), &key2).await {
            return;
        }
        let lock = person_lock(&s2, &key2);
        let _one = lock.lock().await;
        if require_access(&s2, &key2, started).is_err() {
            return;
        }
        let Ok(mut copy) = ({
            let lib = s2.library.lock().expect("library poisoned");
            load_listens(&lib, &key2)
        }) else {
            return;
        };
        let _ = push_pending(&s2, &key2, started, b.as_ref(), &mut copy).await;
    });

    Ok(Json(History { plays }))
}

async fn has_listens_cap(b: &dyn PersonalHomeserver, key: &str) -> bool {
    b.connected(key)
        && tokio::time::timeout(REQUEST_TIME, b.may_listens(key))
            .await
            .unwrap_or(true)
}

async fn ensure_listens_connected(
    s: &NodeState,
    key: &str,
    started: u64,
    b: &dyn PersonalHomeserver,
) -> Result<Option<Response>, ApiError> {
    require_access(s, key, started)?;
    if !has_listens_cap(b, key).await {
        return Ok(Some(needs_connect(false)));
    }
    if is_lost(s, key)? {
        return Ok(Some(needs_connect(true)));
    }
    Ok(None)
}

fn root_of(vis: &str) -> v1::Root {
    if vis == "public" {
        v1::Root::Pub
    } else {
        v1::Root::Priv
    }
}

fn owner_pubky(key: &str) -> Result<v1::PubkyId, ApiError> {
    v1::PubkyId::try_from(norm_key(key))
        .map_err(|e| ApiError::bad_request(format!("invalid public key: {e:?}")))
}

async fn save_listens(s: &NodeState, key: &str, copy: &ListensCopy, started: u64) -> Result<(), ApiError> {
    save_setting(
        s,
        key,
        &listens_key(key),
        &serde_json::to_string(copy).expect("listens copy serializes"),
        started,
    )
    .await
}

fn default_listen_paths(id: &str, root: v1::Root) -> Vec<String> {
    let dir = v1::posts_dir(root, MUSIC_NAMESPACE);
    vec![format!("{dir}{id}/{id}.json")]
}

async fn push_pending(
    s: &NodeState,
    key: &str,
    started: u64,
    b: &dyn PersonalHomeserver,
    copy: &mut ListensCopy,
) -> Result<bool, ApiError> {
    if is_lost(s, key)? {
        return Ok(false);
    }
    let owner = owner_pubky(key)?;
    let begun = Instant::now();
    let mut calls = 0usize;
    let mut stale = false;
    let mut dirty = false;

    // 1. Delete paths whose local removal/move is already saved on this node.
    while !copy.pending_delete.is_empty() && calls < CALLS_PER_REQUEST && begun.elapsed() < REQUEST_TIME {
        let path = copy.pending_delete[0].clone();
        require_access(s, key, started)?;
        calls += 1;
        let rem =
            tokio::time::timeout(REQUEST_TIME.saturating_sub(begun.elapsed()), b.remove(key, &path)).await;
        require_access(s, key, started)?;
        match rem {
            Ok(Ok(())) | Ok(Err(PersonalError::Rejected(_))) => {
                copy.pending_delete.remove(0);
                dirty = true;
            }
            Ok(Err(PersonalError::Refused(m))) => {
                if dirty {
                    save_listens(s, key, copy, started).await?;
                }
                mark_lost(s, key, &m, started).await?;
                return Ok(false);
            }
            _ => {
                stale = true;
                break;
            }
        }
    }

    // 2. Write queued listen posts (including moved ones, before removing stale_paths).
    let put_ids: Vec<String> = copy.pending_put.iter().cloned().collect();
    for id in put_ids {
        if stale || calls >= CALLS_PER_REQUEST || begun.elapsed() >= REQUEST_TIME {
            stale = true;
            break;
        }
        let Some(item) = copy.items.get(&id).cloned() else {
            copy.pending_put.remove(&id);
            dirty = true;
            continue;
        };
        let Ok(uri) = MusicUri::parse(&item.uri) else {
            copy.pending_put.remove(&id);
            dirty = true;
            continue;
        };
        let mut act = Activity::new(
            &uri,
            item.source.unwrap_or(ActivitySource::Unknown),
            item.duration_ms,
        );
        act.played_at = item.played_at;
        let Ok(v1_post) = v1::to_v1(&MusicContent::Activity(act)) else {
            copy.pending_put.remove(&id);
            dirty = true;
            continue;
        };
        let root = root_of(&item.visibility);
        let Ok(path) = v1_post.version_path(&id, None, root, &owner) else {
            copy.pending_put.remove(&id);
            dirty = true;
            continue;
        };
        require_access(s, key, started)?;
        calls += 1;
        let wr = tokio::time::timeout(
            REQUEST_TIME.saturating_sub(begun.elapsed()),
            b.write(key, &path, &v1_post.to_json()),
        )
        .await;
        require_access(s, key, started)?;
        match wr {
            Ok(Ok(())) => {
                let mut old_stale = Vec::new();
                if let Some(slot) = copy.items.get_mut(&id) {
                    slot.synced = true;
                    old_stale = std::mem::take(&mut slot.stale_paths);
                }
                copy.pending_put.remove(&id);
                // Safe to queue removal of previous-visibility copies only now that new root succeeded.
                for sp in old_stale {
                    if sp != path && !copy.pending_delete.contains(&sp) {
                        copy.pending_delete.push(sp);
                    }
                }
                let mut remaining: Vec<String> = copy
                    .remote_versions
                    .remove(&id)
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|p| p != &path && !copy.pending_delete.contains(p))
                    .collect();
                remaining.push(path);
                copy.remote_versions.insert(id.clone(), remaining);
                dirty = true;
            }
            Ok(Err(PersonalError::Rejected(_))) => {
                copy.pending_put.remove(&id);
                dirty = true;
            }
            Ok(Err(PersonalError::Refused(m))) => {
                if dirty {
                    save_listens(s, key, copy, started).await?;
                }
                mark_lost(s, key, &m, started).await?;
                return Ok(false);
            }
            _ => {
                stale = true;
                break;
            }
        }
    }

    // Remove any stale_paths released during step 2 if budget remains.
    while !stale
        && !copy.pending_delete.is_empty()
        && calls < CALLS_PER_REQUEST
        && begun.elapsed() < REQUEST_TIME
    {
        let path = copy.pending_delete[0].clone();
        require_access(s, key, started)?;
        calls += 1;
        let rem =
            tokio::time::timeout(REQUEST_TIME.saturating_sub(begun.elapsed()), b.remove(key, &path)).await;
        require_access(s, key, started)?;
        match rem {
            Ok(Ok(())) | Ok(Err(PersonalError::Rejected(_))) => {
                copy.pending_delete.remove(0);
                dirty = true;
            }
            Ok(Err(PersonalError::Refused(m))) => {
                if dirty {
                    save_listens(s, key, copy, started).await?;
                }
                mark_lost(s, key, &m, started).await?;
                return Ok(false);
            }
            _ => {
                stale = true;
                break;
            }
        }
    }

    copy.unread = stale;
    if dirty || stale {
        save_listens(s, key, copy, started).await?;
    }
    Ok(!stale)
}

async fn sync_listens(
    s: &NodeState,
    key: &str,
    started: u64,
    b: &dyn PersonalHomeserver,
    copy: &mut ListensCopy,
) -> Result<(), ApiError> {
    if !has_listens_cap(b, key).await || is_lost(s, key)? {
        return Ok(());
    }
    if !push_pending(s, key, started, b, copy).await? {
        return Ok(());
    }
    let begun = Instant::now();
    let priv_dir = v1::posts_dir(v1::Root::Priv, MUSIC_NAMESPACE);
    let pub_dir = v1::posts_dir(v1::Root::Pub, MUSIC_NAMESPACE);
    let expect_priv = copy.items.values().any(|i| i.synced && i.visibility == "private");
    let expect_pub = copy.items.values().any(|i| i.synced && i.visibility == "public");

    require_access(s, key, started)?;
    let list_priv = tokio::time::timeout(
        REQUEST_TIME.saturating_sub(begun.elapsed()),
        b.list(key, &priv_dir, expect_priv),
    )
    .await;
    require_access(s, key, started)?;
    let priv_paths = match list_priv {
        Ok(Ok(p)) => p,
        Ok(Err(PersonalError::Refused(m))) => {
            mark_lost(s, key, &m, started).await?;
            return Ok(());
        }
        _ => {
            copy.unread = true;
            save_listens(s, key, copy, started).await?;
            return Ok(());
        }
    };

    require_access(s, key, started)?;
    let list_pub = tokio::time::timeout(
        REQUEST_TIME.saturating_sub(begun.elapsed()),
        b.list(key, &pub_dir, expect_pub),
    )
    .await;
    require_access(s, key, started)?;
    let pub_paths = match list_pub {
        Ok(Ok(p)) => p,
        Ok(Err(PersonalError::Refused(m))) => {
            mark_lost(s, key, &m, started).await?;
            return Ok(());
        }
        _ => {
            copy.unread = true;
            save_listens(s, key, copy, started).await?;
            return Ok(());
        }
    };

    let priv_heads = v1::heads(priv_paths);
    let pub_heads = v1::heads(pub_paths);
    let mut remote_seen: BTreeMap<String, (&str, v1::Head)> = BTreeMap::new();
    let mut all_versions: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut push_versions = |id: &str, versions: &[String]| {
        let entry = all_versions.entry(id.to_string()).or_default();
        for vp in versions {
            if !entry.contains(vp) {
                entry.push(vp.clone());
            }
        }
    };
    for (id, h) in priv_heads {
        push_versions(&id, &h.versions);
        remote_seen.insert(id, ("private", h));
    }
    for (id, h) in pub_heads {
        push_versions(&id, &h.versions);
        match remote_seen.get(&id) {
            Some((_, prev)) if prev.edit_id.as_bytes() > h.edit_id.as_bytes() => {}
            _ => {
                remote_seen.insert(id, ("public", h));
            }
        }
    }

    let mut dirty = false;
    let mut reads = 0usize;
    let mut stale = false;
    let mut remote_ids: BTreeSet<String> = BTreeSet::new();

    for (id, (vis, head)) in remote_seen {
        let union_paths = all_versions.remove(&id).unwrap_or_else(|| head.versions.clone());
        // Respect prior clear cutoff for listens written at/before cleared_before
        if copy.cleared_before.is_some_and(|c| head.edited_micros() <= c) {
            for vp in union_paths {
                if !copy.pending_delete.contains(&vp) {
                    copy.pending_delete.push(vp);
                    dirty = true;
                }
            }
            if copy.remote_versions.remove(&id).is_some() {
                dirty = true;
            }
            continue;
        }
        remote_ids.insert(id.clone());
        if copy.pending_put.contains(&id) {
            continue;
        }
        if copy.remote_versions.get(&id) != Some(&union_paths) {
            copy.remote_versions.insert(id.clone(), union_paths);
            dirty = true;
        }
        if let Some(cur) = copy.items.get_mut(&id) {
            if cur.visibility != vis {
                cur.visibility = vis.to_string();
                dirty = true;
            }
            if !cur.synced {
                cur.synced = true;
                dirty = true;
            }
            continue;
        }
        if reads >= READS_PER_REQUEST || begun.elapsed() >= REQUEST_TIME {
            stale = true;
            continue;
        }
        require_access(s, key, started)?;
        reads += 1;
        let rd = tokio::time::timeout(
            REQUEST_TIME.saturating_sub(begun.elapsed()),
            b.read(key, &head.path),
        )
        .await;
        require_access(s, key, started)?;
        match rd {
            Ok(Ok(Some(bytes))) => {
                let Some(post) = serde_json::from_slice::<pubky_music_specs::MusicPost>(&bytes).ok() else {
                    continue;
                };
                let Some(MusicContent::Activity(a)) = v1::from_music(&post, &id) else {
                    continue;
                };
                copy.items.insert(
                    id.clone(),
                    StoredListen {
                        id,
                        uri: a.uri,
                        played_at: a.played_at,
                        duration_ms: a.duration_ms,
                        source: Some(a.source_kind),
                        visibility: vis.to_string(),
                        synced: true,
                        stale_paths: Vec::new(),
                    },
                );
                dirty = true;
            }
            Ok(Ok(None)) | Ok(Err(PersonalError::Rejected(_))) => {}
            Ok(Err(PersonalError::Refused(m))) => {
                mark_lost(s, key, &m, started).await?;
                return Ok(());
            }
            _ => stale = true,
        }
    }

    // Items previously synced that disappeared from both homeserver folders (and not pending) were deleted elsewhere.
    if !stale {
        let to_remove: Vec<String> = copy
            .items
            .iter()
            .filter(|(id, v)| v.synced && !copy.pending_put.contains(*id) && !remote_ids.contains(*id))
            .map(|(id, _)| id.clone())
            .collect();
        for id in to_remove {
            copy.items.remove(&id);
            copy.remote_versions.remove(&id);
            dirty = true;
        }
    }

    trim_listens(copy);
    copy.unread = stale;
    if dirty || !copy.pending_delete.is_empty() {
        save_listens(s, key, copy, started).await?;
        if !copy.pending_delete.is_empty() && !stale {
            let _ = push_pending(s, key, started, b, copy).await;
        }
    }
    Ok(())
}

fn track_of_uri(lib: &Library, uri: &str) -> Option<Track> {
    let m = MusicUri::parse(uri).ok()?;
    lib.tracks_by_canonical(&m).ok()?.into_iter().next()
}

fn listen_entry_of(lib: &Library, l: &StoredListen) -> ListenEntry {
    ListenEntry {
        id: Some(l.id.clone()),
        uri: l.uri.clone(),
        played_at: l.played_at,
        duration_ms: l.duration_ms,
        source: l.source.clone(),
        zone: None,
        track: track_of_uri(lib, &l.uri),
        visibility: l.visibility.clone(),
        synced: l.synced,
    }
}

fn local_play_entry(lib: &Library, p: &LocalPlay) -> ListenEntry {
    let pe = to_play_entry(lib, p);
    ListenEntry {
        id: None,
        uri: p.uri.clone(),
        played_at: p.played_at.saturating_mul(1_000_000),
        duration_ms: p.duration_ms.or(pe.track.duration_ms),
        source: Some(ActivitySource::Local),
        zone: p.zone.clone(),
        track: Some(pe.track),
        visibility: "node".into(),
        synced: false,
    }
}

fn has_twin(items: &BTreeMap<String, StoredListen>, p: &LocalPlay) -> bool {
    let p_us = p.played_at.saturating_mul(1_000_000);
    let w = TWIN_SECS * 1_000_000;
    items
        .values()
        .any(|i| i.uri == p.uri && (i.played_at - p_us).abs() <= w)
}

/// `GET /v1/me/listens/settings` for a listener.
pub(crate) async fn get_settings(s: &Arc<NodeState>, key: &str) -> ApiResult<ListenSettings> {
    let lib = s.library.lock().expect("library poisoned");
    let copy = load_listens(&lib, key)?;
    let mut private = 0u64;
    let mut public = 0u64;
    for l in copy.items.values() {
        if l.visibility == "public" {
            public += 1;
        } else {
            private += 1;
        }
    }
    Ok(Json(ListenSettings {
        history: copy.history,
        private,
        public,
    }))
}

/// `PUT /v1/me/listens/settings {history}` for a listener. Turning on (`private`/`public`) needs
/// a connected homeserver with `LISTENS_CAPABILITY`; `off` stays local.
pub(crate) async fn put_settings(
    s: &Arc<NodeState>,
    key: &str,
    body: SetListenSettings,
) -> Result<Response, ApiError> {
    let started = request_started(s);
    let b = backend(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    if body.history != ListenHistory::Off {
        if let Some(resp) = ensure_listens_connected(s, key, started, b.as_ref()).await? {
            return Ok(resp);
        }
    } else {
        require_access(s, key, started)?;
    }

    let mut copy = {
        let lib = s.library.lock().expect("library poisoned");
        load_listens(&lib, key)?
    };
    copy.history = body.history;
    save_listens(s, key, &copy, started).await?;
    let mut private = 0u64;
    let mut public = 0u64;
    for l in copy.items.values() {
        if l.visibility == "public" {
            public += 1;
        } else {
            private += 1;
        }
    }
    Ok(Json(ListenSettings {
        history: copy.history,
        private,
        public,
    })
    .into_response())
}

/// `GET /v1/me/listens?limit=&before=` for a listener.
pub(crate) async fn list(s: &Arc<NodeState>, key: &str, q: ListenPage) -> ApiResult<ListenPageResult> {
    let started = request_started(s);
    let b = backend(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    require_access(s, key, started)?;
    let mut copy = {
        let lib = s.library.lock().expect("library poisoned");
        load_listens(&lib, key)?
    };
    sync_listens(s, key, started, b.as_ref(), &mut copy).await?;

    let limit = q.limit.unwrap_or(50).clamp(1, 500) as usize;
    let plays = named_plays(s, key, Duration::ZERO).await?;
    let lib = s.library.lock().expect("library poisoned");

    let mut out: Vec<ListenEntry> = copy
        .items
        .values()
        .filter(|l| q.before.is_none_or(|b| l.played_at < b))
        .map(|l| listen_entry_of(&lib, l))
        .collect();
    for p in &plays {
        let t_us = p.played_at.saturating_mul(1_000_000);
        if q.before.is_none_or(|b| t_us < b) && !has_twin(&copy.items, p) {
            out.push(local_play_entry(&lib, p));
        }
    }
    out.sort_by_key(|e| std::cmp::Reverse(e.played_at));
    out.truncate(limit);
    let next = (out.len() == limit)
        .then(|| out.last().map(|e| e.played_at))
        .flatten();
    Ok(Json(ListenPageResult { listens: out, next }))
}

/// `GET /v1/me/listens/stats?period=week|month|year|all&limit=` for a listener.
pub(crate) async fn get_stats(
    s: &Arc<NodeState>,
    key: &str,
    period: &str,
    since: Option<i64>,
    limit: usize,
) -> ApiResult<ListenStats> {
    let started = request_started(s);
    let b = backend(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    require_access(s, key, started)?;
    let mut copy = {
        let lib = s.library.lock().expect("library poisoned");
        load_listens(&lib, key)?
    };
    sync_listens(s, key, started, b.as_ref(), &mut copy).await?;

    let plays = named_plays(s, key, Duration::ZERO).await?;
    let lib = s.library.lock().expect("library poisoned");
    let since_us = since.unwrap_or(i64::MIN);
    let since_s = since.map(|t| t.div_euclid(1_000_000));

    let mut counts: HashMap<String, u64> = HashMap::new();
    let mut total = 0u64;
    let mut tracks: HashMap<String, Option<Track>> = HashMap::new();

    for l in copy.items.values().filter(|l| l.played_at >= since_us) {
        *counts.entry(l.uri.clone()).or_default() += 1;
        total += 1;
        tracks
            .entry(l.uri.clone())
            .or_insert_with(|| track_of_uri(&lib, &l.uri));
    }
    for p in plays
        .iter()
        .filter(|p| since_s.is_none_or(|s| p.played_at >= s) && !has_twin(&copy.items, p))
    {
        *counts.entry(p.uri.clone()).or_default() += 1;
        total += 1;
        tracks
            .entry(p.uri.clone())
            .or_insert_with(|| Some(to_play_entry(&lib, p).track));
    }

    let mut by_artist: HashMap<String, (u64, Option<i64>)> = HashMap::new();
    for (uri, n) in &counts {
        if let Some(Some(t)) = tracks.get(uri) {
            for a in &t.artists {
                let slot = by_artist.entry(a.name.clone()).or_insert((0, a.id));
                slot.0 += n;
            }
        }
    }
    let mut top_tracks: Vec<TopTrack> = counts
        .into_iter()
        .map(|(uri, n)| TopTrack {
            track: tracks.get(&uri).cloned().flatten(),
            uri,
            plays: n,
        })
        .collect();
    top_tracks.sort_by(|a, b| b.plays.cmp(&a.plays).then_with(|| a.uri.cmp(&b.uri)));
    top_tracks.truncate(limit);
    let mut top_artists: Vec<TopArtist> = by_artist
        .into_iter()
        .map(|(name, (n, artist_id))| TopArtist {
            name,
            artist_id,
            plays: n,
        })
        .collect();
    top_artists.sort_by(|a, b| b.plays.cmp(&a.plays).then_with(|| a.name.cmp(&b.name)));
    top_artists.truncate(limit);

    Ok(Json(ListenStats {
        period: period.to_string(),
        since,
        listens: total,
        top_tracks,
        top_artists,
    }))
}

/// `POST /v1/me/listens/visibility {public}` for a listener: save locally, write to new root,
/// then remove old root paths.
pub(crate) async fn move_all(s: &Arc<NodeState>, key: &str, body: MoveListens) -> Result<Response, ApiError> {
    let started = request_started(s);
    let b = backend(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    if let Some(resp) = ensure_listens_connected(s, key, started, b.as_ref()).await? {
        return Ok(resp);
    }

    let mut copy = {
        let lib = s.library.lock().expect("library poisoned");
        load_listens(&lib, key)?
    };
    let target = if body.public { "public" } else { "private" };
    let mut moved = 0usize;
    let ids: Vec<String> = copy.items.keys().cloned().collect();
    for id in ids {
        let old_vis = copy.items.get(&id).map(|i| i.visibility.clone());
        let Some(old_vis) = old_vis else { continue };
        if old_vis == target {
            continue;
        }
        let remote_paths = copy
            .remote_versions
            .get(&id)
            .cloned()
            .unwrap_or_else(|| default_listen_paths(&id, root_of(&old_vis)));
        if let Some(item) = copy.items.get_mut(&id) {
            for p in remote_paths {
                if !item.stale_paths.contains(&p) {
                    item.stale_paths.push(p);
                }
            }
            item.visibility = target.to_string();
            item.synced = false;
            copy.pending_put.insert(id);
            moved += 1;
        }
    }
    if moved > 0 {
        save_listens(s, key, &copy, started).await?;
        let _ = push_pending(s, key, started, b.as_ref(), &mut copy).await;
    }
    Ok(Json(MovedListens { moved }).into_response())
}

/// `DELETE /v1/me/listens?local=` for a listener: save cleared cutoff & deletion queue locally
/// before deleting any files on the homeserver.
pub(crate) async fn delete_all(
    s: &Arc<NodeState>,
    key: &str,
    q: DeleteListens,
) -> Result<Response, ApiError> {
    let started = request_started(s);
    let b = backend(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;

    require_access(s, key, started)?;
    let (mut copy, local_count) = {
        let lib = s.library.lock().expect("library poisoned");
        let c = load_listens(&lib, key)?;
        let n = load_play_history(&lib, key)?.len();
        (c, n)
    };

    let now = pm_pubky::ids::now_micros();
    let deleted = copy.items.len();
    for (id, item) in std::mem::take(&mut copy.items) {
        let paths = copy.remote_versions.remove(&id).unwrap_or_else(|| {
            if item.synced {
                default_listen_paths(&id, root_of(&item.visibility))
            } else {
                Vec::new()
            }
        });
        for p in paths {
            if !copy.pending_delete.contains(&p) {
                copy.pending_delete.push(p);
            }
        }
        for sp in item.stale_paths {
            if !copy.pending_delete.contains(&sp) {
                copy.pending_delete.push(sp);
            }
        }
    }
    copy.pending_put.clear();
    copy.cleared_before = Some(now);
    save_listens(s, key, &copy, started).await?;

    let plays_cleared = if q.local == Some(true) && local_count > 0 {
        save_setting(s, key, &play_history_key(key), "[]", started).await?;
        local_count
    } else {
        0
    };

    if has_listens_cap(b.as_ref(), key).await && !is_lost(s, key)? {
        let _ = sync_listens(s, key, started, b.as_ref(), &mut copy).await;
    }

    Ok(Json(DeletedListens {
        deleted,
        plays_cleared,
    })
    .into_response())
}
