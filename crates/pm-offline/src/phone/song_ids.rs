//! The MusicBrainz IDs of a service's song in phone mode, so that it gets the labels Pinakes keeps
//! under them: its ISRC (TIDAL and Qobuz send it) names a recording and its artists at MusicBrainz,
//! as on the node (`pm-api`'s `suggested_tags`). Exact identifiers only, never a title. Everything
//! is kept in `data.json`, and MusicBrainz is asked at most once a second.

use super::{data, item, qobuz, tidal, Phone};
use axum::http::StatusCode;
use pm_library::musicbrainz::{gap_after, MusicBrainzClient, MusicBrainzConfig};
use pm_library::suggested_tags::{artist_uri, recording_uri};
use pm_library::LibraryError;
use pm_model::ids::{parse_pinakes_uri, Isrc, Mbid, MusicUri};
use pm_pubky::song_identity::{is_multi_recording, norm_mbid, validated_isrc, SongAddresses};
use pm_pubky::tags_util::{ERROR_RETRY_SECS, NONE_RETRY_SECS, OK_REFRESH_SECS};
use pm_sources::SourceError;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

/// The newest songs of the person's that are looked up.
pub(super) const MAX_SONGS: usize = 500;
/// Of an ISRC's recordings, the first ones: MusicBrainz can have several, and Pinakes labels for any.
pub(super) const MAX_RECORDINGS: usize = 3;
/// Of their artists, the first ones (as MusicBrainz credits them).
pub(super) const MAX_ARTISTS: usize = 3;
const MAX_PER_PASS: usize = 25;
/// How long a service may take to name a song's ISRC.
const SERVICE_TIMEOUT: Duration = Duration::from_secs(10);

/// What a service said a song's ISRC is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct SongIsrc {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isrc: Option<String>,
    /// When to ask again; with an ISRC never.
    #[serde(default)]
    pub next_retry_at: i64,
}

/// What MusicBrainz has under an ISRC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct IsrcIds {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub recordings: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artists: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artist_names: Vec<String>,
    #[serde(default)]
    pub next_retry_at: i64,
}

impl IsrcIds {
    fn of(found: Vec<(Mbid, Vec<(Mbid, String)>)>) -> Self {
        let mut ids = Self::default();
        for (recording, artists) in found.into_iter().take(MAX_RECORDINGS) {
            ids.recordings.push(recording.to_string());
            for (id, name) in artists {
                let id = id.to_string();
                if ids.artists.len() < MAX_ARTISTS && !ids.artists.contains(&id) {
                    ids.artists.push(id);
                    ids.artist_names.push(name);
                }
            }
        }
        ids
    }

    /// Their MusicBrainz links, with their kinds.
    fn links(&self) -> impl Iterator<Item = (String, &'static str)> + '_ {
        let recordings = self.recordings.iter().map(|r| (recording_uri(r), "track"));
        recordings.chain(self.artists.iter().map(|a| (artist_uri(a), "artist")))
    }
}

/// `uri` (canonical) as a song this looks up: a TIDAL or Qobuz song, or an ISRC's MusicBrainz link.
enum Song {
    Service(&'static str, String),
    Isrc(String),
}

fn song_of(uri: &str) -> Option<Song> {
    if let Some((svc, kind, id)) = item::service_item_of_url(uri) {
        return (matches!(svc, "tidal" | "qobuz") && kind == "track").then_some(Song::Service(svc, id));
    }
    match MusicUri::parse(uri) {
        Ok(MusicUri::Isrc { isrc }) => Some(Song::Isrc(isrc.to_string())),
        _ => None,
    }
}

/// The ISRC known for a song's canonical link.
pub(super) fn isrc_of(l: &data::Local, uri: &str) -> Option<String> {
    match song_of(uri)? {
        Song::Isrc(isrc) => Some(isrc),
        Song::Service(..) => l.suggested_song_isrc.get(uri)?.isrc.clone(),
    }
}

/// What MusicBrainz said of the song behind a canonical link.
pub(super) fn ids_of<'a>(l: &'a data::Local, uri: &str) -> Option<&'a IsrcIds> {
    l.suggested_isrc_ids.get(&isrc_of(l, uri)?)
}

/// Whether MusicBrainz has several recordings under this ISRC. Another ISRC can name one of them too
/// and be another song, so none of them says which song it is; they are for labels only.
pub(super) fn names_several(l: &data::Local, isrc: &str) -> bool {
    let ids = l.suggested_isrc_ids.get(isrc);
    ids.is_some_and(|ids| ids.recordings.len() > 1)
}

/// Whether Pinakes gave labels under the song's MusicBrainz IDs.
pub(super) fn labelled(l: &data::Local, uri: &str) -> bool {
    let has = |u: &str| l.suggested_cache.get(u).is_some_and(|r| r.status == "ok");
    ids_of(l, uri).is_some_and(|ids| ids.links().any(|(u, _)| has(&u)))
}

/// Whether the song's ISRC or its MusicBrainz IDs are still to be asked for, or again. Without
/// MusicBrainz's labels at Pinakes they are of no use.
pub(super) fn due(l: &data::Local, uri: &str, now: i64) -> bool {
    if l.suggested_catalogue_on != Some(true) {
        return false;
    }
    let isrc = match song_of(uri) {
        None => return false,
        Some(Song::Isrc(isrc)) => isrc,
        Some(Song::Service(..)) => match l.suggested_song_isrc.get(uri) {
            None => return true,
            Some(SongIsrc {
                isrc: None,
                next_retry_at,
            }) => return *next_retry_at <= now,
            Some(SongIsrc { isrc: Some(isrc), .. }) => isrc.clone(),
        },
    };
    l.suggested_isrc_ids
        .get(&isrc)
        .is_none_or(|ids| ids.next_retry_at <= now)
}

/// The person's newest songs with a service's or an ISRC's link: opened, played, tagged, bookmarked.
pub(super) fn songs(l: &data::Local) -> Vec<String> {
    const MICROS: i64 = 1_000_000;
    let wanted = l.suggested_wanted.iter().map(|(u, (_, at))| (u, *at));
    let tagged = l.tags.values().map(|t| (&t.uri, t.created_at / MICROS));
    let bookmarked = l.bookmarks.iter().map(|(u, at)| (u, *at / MICROS));
    let mut newest: HashMap<String, i64> = HashMap::new();
    for (uri, at) in wanted.chain(tagged).chain(bookmarked) {
        if let Some(canon) = parse_pinakes_uri(uri).filter(|c| song_of(c).is_some()) {
            let kept = newest.entry(canon).or_insert(at);
            *kept = at.max(*kept);
        }
    }
    let mut out: Vec<(String, i64)> = newest.into_iter().collect();
    out.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    out.truncate(MAX_SONGS);
    out.into_iter().map(|(u, _)| u).collect()
}

/// The MusicBrainz links of those songs, with their kinds: what to ask Pinakes for.
pub(super) fn links(l: &data::Local) -> Vec<(String, &'static str)> {
    let songs = songs(l);
    let ids = songs.iter().filter_map(|u| ids_of(l, u));
    ids.flat_map(IsrcIds::links).collect()
}

/// The recordings known only as another link's song: no songs of their own.
pub(super) fn recordings(l: &data::Local) -> HashSet<String> {
    let ids = l.suggested_isrc_ids.values();
    ids.flat_map(|i| i.recordings.iter().map(|r| recording_uri(r)))
        .collect()
}

/// `sources` (`song`, `album`, `artist` and a link) with the MusicBrainz links of their songs, still
/// in the order song, album, artist; and the names of those artists.
pub(super) fn with_ids(l: &data::Local, sources: &[(&str, &str)]) -> (Vec<(String, String)>, Vec<String>) {
    let mut out: Vec<(String, String)> = Vec::new();
    let mut names = Vec::new();
    let mut push = |from: &str, uri: String| {
        if !out.iter().any(|(_, u)| *u == uri) {
            out.push((from.to_string(), uri));
        }
    };
    let mut artists = Vec::new();
    for (from, uri) in sources {
        push(from, (*uri).to_string());
        let canon = parse_pinakes_uri(uri).unwrap_or_else(|| (*uri).to_string());
        if let Some(ids) = (*from == "song").then(|| ids_of(l, &canon)).flatten() {
            for r in &ids.recordings {
                push("song", recording_uri(r));
            }
            artists.extend(ids.artists.iter().map(|a| artist_uri(a)));
            names.extend(ids.artist_names.iter().cloned());
        }
    }
    for a in artists {
        push("artist", a);
    }
    let rank = |from: &str| match from {
        "song" => 0,
        "album" => 1,
        _ => 2,
    };
    out.sort_by_key(|(from, _)| rank(from));
    (out, names)
}

/// Whether the service of this song can be asked now (signed in and on).
fn answers(p: &Phone, uri: &str) -> bool {
    match song_of(uri) {
        Some(Song::Service(svc @ ("tidal" | "qobuz"), _)) => p.is_source_active(svc),
        Some(Song::Service(..)) => false,
        Some(Song::Isrc(_)) => true,
        None => false,
    }
}

async fn ask_service(p: &Arc<Phone>, svc: &str, id: &str) -> Result<Option<String>, SourceError> {
    if !matches!(svc, "tidal" | "qobuz") {
        return Ok(None);
    }
    p.ensure_source_on(svc)?;
    let ask = async {
        match svc {
            "tidal" => {
                let sess = tidal::session(p).await?;
                pm_sources::tidal::catalog::track_isrc(&p.http, &p.tidal.v1_base, &sess, id).await
            }
            "qobuz" => {
                let (app, sess) = qobuz::ready(p)?;
                pm_sources::qobuz::track_isrc(&p.http, &app, &sess.token, id)
                    .await
                    .map_err(|e| qobuz::failed(p, e))
            }
            _ => Ok(None),
        }
    };
    match tokio::time::timeout(SERVICE_TIMEOUT, ask).await {
        Ok(Err(e)) if e.status == StatusCode::NOT_FOUND => Ok(None),
        Ok(answer) => answer,
        Err(_) => Err(SourceError::new(
            StatusCode::GATEWAY_TIMEOUT,
            format!("{svc} took too long"),
        )),
    }
}

/// Saves what a pass learnt (`from`), and forgets songs that are no longer among [`songs`], with the
/// labels of recordings that were only theirs (each would count as a song of its own).
fn keep(p: &Phone, from: data::Local) -> bool {
    data::change(p, |l| {
        l.suggested_song_isrc = from.suggested_song_isrc;
        l.suggested_isrc_ids = from.suggested_isrc_ids;
        if l.suggested_song_isrc.len() > MAX_SONGS || l.suggested_isrc_ids.len() > MAX_SONGS {
            let before = recordings(l);
            let songs: HashSet<String> = songs(l).into_iter().collect();
            l.suggested_song_isrc.retain(|u, _| songs.contains(u));
            let isrcs: HashSet<String> = songs.iter().filter_map(|u| isrc_of(l, u)).collect();
            l.suggested_isrc_ids.retain(|i, _| isrcs.contains(i));
            let (after, own) = (recordings(l), own_links(l));
            for gone in before.difference(&after).filter(|u| !own.contains(*u)) {
                l.suggested_cache.remove(gone);
            }
        }
    })
    .is_ok()
}

/// The canonical links the person opened, tagged or bookmarked themselves.
fn own_links(l: &data::Local) -> HashSet<String> {
    let tagged = l.tags.values().map(|t| &t.uri);
    let all = l.suggested_wanted.keys().chain(l.bookmarks.keys()).chain(tagged);
    all.filter_map(|u| parse_pinakes_uri(u)).collect()
}

fn musicbrainz(p: &Phone, interval: Duration) -> Option<MusicBrainzClient> {
    let base = p.mb_base.read().unwrap_or_else(|e| e.into_inner()).clone();
    // A test's phone never asks the real MusicBrainz
    #[cfg(any(test, feature = "test-hooks"))]
    if base == pm_library::musicbrainz::DEFAULT_BASE {
        return None;
    }
    // (the app's name and page: no contact of the person's goes out)
    let mut cfg = MusicBrainzConfig::for_app(pm_sources::lyrics::phone_user_agent());
    cfg.base_url = base;
    cfg.min_interval = interval;
    MusicBrainzClient::new(cfg).ok()
}

/// Asks for the ISRCs and MusicBrainz IDs that are due, newest songs first, `interval` apart (longer
/// once MusicBrainz asks for it), and saves them together. Whether more wait that can be asked now.
pub(super) async fn look_up(p: &Arc<Phone>, start_epoch: u64, interval: Duration) -> bool {
    let (Some(mb), Ok(mut l)) = (musicbrainz(p, interval), data::load(p)) else {
        return false;
    };
    let mut learnt = false;
    let more = ask(p, &mb, &mut l, &mut learnt, start_epoch, interval).await;
    (!learnt || keep(p, l)) && more
}

/// One pass of [`look_up`], into `l`; `learnt` once there is something to save.
async fn ask(
    p: &Arc<Phone>,
    mb: &MusicBrainzClient,
    l: &mut data::Local,
    learnt: &mut bool,
    start_epoch: u64,
    interval: Duration,
) -> bool {
    let now = super::suggested::now_unix;
    let mut todo = songs(l);
    todo.retain(|u| due(l, u, now()) && (isrc_of(l, u).is_some() || answers(p, u)));
    let mut more = todo.len() > MAX_PER_PASS;
    todo.truncate(MAX_PER_PASS);

    let mut silent: HashSet<&'static str> = HashSet::new();
    let (mut gap, mut refusals, mut errors) = (Duration::ZERO, 0, 0);
    for (n, uri) in todo.iter().enumerate() {
        if n > 0 {
            gap = gap_after(gap, mb.refusals() > refusals, interval);
            refusals = mb.refusals();
            tokio::time::sleep(gap.max(interval)).await;
        }
        let on = data::load(p).is_ok_and(|l| super::suggested::enabled(&l));
        if super::suggested::halted(p) || p.pinakes_epoch() != start_epoch || !on {
            return false;
        }
        // (another song of this pass can have had the same ISRC)
        if !due(l, uri, now()) {
            continue;
        }
        let isrc = match (isrc_of(l, uri), song_of(uri)) {
            (Some(isrc), _) => isrc,
            (None, Some(Song::Service(svc, id))) if !silent.contains(svc) => {
                let answer = ask_service(p, svc, &id).await;
                let wait = if answer.is_ok() {
                    NONE_RETRY_SECS
                } else {
                    ERROR_RETRY_SECS
                };
                if let Err(e) = &answer {
                    // It refuses or doesn't answer: its other songs wait for another time
                    tracing::debug!(svc, "phone mode: no ISRC: {}", e.message);
                    silent.insert(svc);
                    more = false;
                }
                let isrc = answer.ok().flatten();
                let isrc = isrc.and_then(|i| Isrc::parse(&i).ok()).map(|i| i.to_string());
                let row = SongIsrc {
                    isrc: isrc.clone(),
                    next_retry_at: now() + wait,
                };
                l.suggested_song_isrc.insert(uri.clone(), row);
                *learnt = true;
                match isrc {
                    Some(isrc) => isrc,
                    None => continue,
                }
            }
            _ => continue,
        };
        // (the ISRC just learnt can be one that is known)
        if !due(l, uri, now()) {
            continue;
        }
        let Ok(code) = Isrc::parse(&isrc) else { continue };
        let (found, wait) = match mb.isrc_recordings_and_artists(&code).await {
            Ok(found) if found.is_empty() => (found, NONE_RETRY_SECS),
            Ok(found) => (found, OK_REFRESH_SECS),
            // Not reachable: the next pass asks
            Err(LibraryError::MusicBrainzNetwork(_)) => return false,
            Err(e) => {
                tracing::debug!(%isrc, "phone mode: MusicBrainz did not answer: {e}");
                (Vec::new(), ERROR_RETRY_SECS)
            }
        };
        errors = if wait == ERROR_RETRY_SECS { errors + 1 } else { 0 };
        let ids = l.suggested_isrc_ids.entry(isrc.clone()).or_default();
        // (what was known stays when there is no new answer)
        if !found.is_empty() {
            *ids = IsrcIds::of(found);
            p.isrc_cache.save_isrc_recs(&isrc, &ids.recordings);
        }
        ids.next_retry_at = now() + wait;
        *learnt = true;
        if errors >= 3 {
            return false;
        }
    }
    more
}

// ---- Persistent per-link ISRC & unambiguous recording cache (phone/<pubky>/isrc-cache.json) ----

const ISRC_CACHE_FILE: &str = "isrc-cache.json";
const LINK_RETRY_COOLDOWN: std::time::Duration = std::time::Duration::from_secs(30);
const LINK_FETCH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(4);
const LINK_WAVE_LIMIT: usize = 12;
const LINK_CONCURRENCY: usize = 4;
const EMPTY_RESULT_TTL_SECS: i64 = 7 * 86_400;
const ISRC_SEARCH_EMPTY_TTL_SECS: i64 = 300;

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct CachedLinkMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct CachedLinkEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isrc: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mbid: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub ambiguous: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub legacy_case_folded: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isrc_checked_at: Option<i64>,
    #[serde(flatten, default)]
    pub meta: CachedLinkMeta,
}

/// Distinguishes missing `data.json` (`Ready`) from unreadable/corrupt (`Unreadable`, fail closed).
#[derive(Clone, Copy)]
pub(crate) enum LocalSnapshot<'a> {
    Ready(&'a data::Local),
    Unreadable,
}

impl<'a> LocalSnapshot<'a> {
    pub(crate) fn from_result<E>(res: &'a Result<data::Local, E>) -> Self {
        res.as_ref().map_or(Self::Unreadable, Self::Ready)
    }

    pub(crate) fn ready(self) -> Option<&'a data::Local> {
        match self {
            Self::Ready(l) => Some(l),
            Self::Unreadable => None,
        }
    }

    pub(crate) fn is_unreadable(self) -> bool {
        matches!(self, Self::Unreadable)
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct StoredIsrcCache {
    #[serde(default, skip_serializing_if = "is_false")]
    links_case_preserved: bool,
    #[serde(default)]
    links: std::collections::BTreeMap<String, CachedLinkEntry>,
    #[serde(default)]
    song_isrcs: std::collections::BTreeMap<i64, String>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    song_isrc_checked_at: std::collections::BTreeMap<i64, i64>,
    #[serde(default)]
    isrc_recs: std::collections::BTreeMap<String, Vec<String>>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    isrc_empty_at: std::collections::BTreeMap<String, i64>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    mbid_isrcs: std::collections::BTreeMap<String, Vec<String>>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeSet::is_empty")]
    mbid_full: std::collections::BTreeSet<String>,
}

/// Unbounded per-account cache of discovered link ISRCs, album metadata, local-song ISRCs, and
/// MusicBrainz ISRC -> recording lists (`phone/<pubky>/isrc-cache.json`). Works regardless of
/// whether catalogued label suggestions are switched on.
#[derive(Clone)]
pub(crate) struct IsrcCache {
    inner: Arc<IsrcCacheInner>,
}

struct IsrcCacheInner {
    path: std::path::PathBuf,
    unreadable: bool,
    state: std::sync::Mutex<StoredIsrcCache>,
    dirty: std::sync::atomic::AtomicBool,
    flush_scheduled: std::sync::atomic::AtomicBool,
    io_lock: std::sync::Mutex<()>,
    isrc_svc_empty: std::sync::Mutex<HashMap<(String, String), i64>>,
    isrc_svc_inflight: std::sync::Mutex<HashSet<(String, String)>>,
    isrc_svc_cooldown: std::sync::Mutex<HashMap<(String, String), std::time::Instant>>,
}

impl Drop for IsrcCacheInner {
    fn drop(&mut self) {
        if self.dirty.load(std::sync::atomic::Ordering::Acquire) {
            self.write_snapshot_now();
        }
    }
}

impl IsrcCacheInner {
    fn write_snapshot_now(&self) {
        let _io = self.io_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.write_snapshot_locked();
    }

    fn write_snapshot_locked(&self) {
        if self.unreadable {
            return;
        }
        let body = {
            let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let Ok(b) = serde_json::to_vec(&*st) else {
                return;
            };
            b
        };
        if let Some(parent) = self.path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let tmp = self.path.with_extension("json.tmp");
        let write = (|| -> std::io::Result<()> {
            use std::io::Write;
            let mut f = std::fs::File::create(&tmp)?;
            f.write_all(&body)?;
            f.sync_all()?;
            std::fs::rename(&tmp, &self.path)
        })();
        if let Err(e) = write {
            let _ = std::fs::remove_file(&tmp);
            tracing::warn!(path = %self.path.display(), "phone mode: couldn't save isrc cache ({e})");
        }
    }
}

impl IsrcCache {
    pub(crate) fn open(dir: &std::path::Path) -> Self {
        let path = dir.join(ISRC_CACHE_FILE);
        let (mut state, unreadable) = match std::fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<StoredIsrcCache>(&bytes) {
                Ok(v) => (v, false),
                Err(e) => {
                    tracing::error!(
                        path = %path.display(),
                        "phone mode: isrc cache can't be read ({e}); left untouched"
                    );
                    (StoredIsrcCache::default(), true)
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (
                StoredIsrcCache {
                    links_case_preserved: true,
                    ..Default::default()
                },
                false,
            ),
            Err(e) => {
                tracing::error!(
                    path = %path.display(),
                    "phone mode: isrc cache can't be read ({e}); left untouched"
                );
                (StoredIsrcCache::default(), true)
            }
        };
        if !unreadable && !state.links_case_preserved {
            // Pre-upgrade v0 caches folded case-sensitive URLs into lowercase; mark all
            // lowercase non-numeric/non-MBID entries so they never leak across cases.
            for (k, e) in state.links.iter_mut() {
                if !is_case_insensitive_uri(k) && !has_uppercase_path_or_query(k) {
                    e.legacy_case_folded = true;
                }
            }
            state.links_case_preserved = true;
        }
        Self {
            inner: Arc::new(IsrcCacheInner {
                path,
                unreadable,
                state: std::sync::Mutex::new(state),
                dirty: std::sync::atomic::AtomicBool::new(false),
                flush_scheduled: std::sync::atomic::AtomicBool::new(false),
                io_lock: std::sync::Mutex::new(()),
                isrc_svc_empty: std::sync::Mutex::new(HashMap::new()),
                isrc_svc_inflight: std::sync::Mutex::new(HashSet::new()),
                isrc_svc_cooldown: std::sync::Mutex::new(HashMap::new()),
            }),
        }
    }

    pub(crate) fn is_unreadable(&self) -> bool {
        self.inner.unreadable
    }

    pub(crate) fn flush(&self) {
        if self.inner.dirty.swap(false, std::sync::atomic::Ordering::AcqRel) {
            self.inner.write_snapshot_now();
        } else {
            let _io = self.inner.io_lock.lock().unwrap_or_else(|e| e.into_inner());
        }
    }

    fn mark_dirty(&self) {
        use std::sync::atomic::Ordering;
        if self.inner.unreadable {
            return;
        }
        self.inner.dirty.store(true, Ordering::Release);
        let Ok(rt) = tokio::runtime::Handle::try_current() else {
            self.flush();
            return;
        };
        if self
            .inner
            .flush_scheduled
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let inner = self.inner.clone();
        rt.spawn(async move {
            tokio::time::sleep(Duration::from_millis(120)).await;
            loop {
                let inner_w = inner.clone();
                let wrote = tokio::task::spawn_blocking(move || {
                    let _io = inner_w.io_lock.lock().unwrap_or_else(|e| e.into_inner());
                    if !inner_w.dirty.swap(false, Ordering::AcqRel) {
                        return false;
                    }
                    inner_w.write_snapshot_locked();
                    true
                })
                .await
                .unwrap_or(false);
                if !wrote && !inner.dirty.load(Ordering::Acquire) {
                    inner.flush_scheduled.store(false, Ordering::Release);
                    if inner.dirty.load(Ordering::Acquire)
                        && inner
                            .flush_scheduled
                            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                            .is_ok()
                    {
                        continue;
                    }
                    break;
                }
                if !inner.dirty.load(Ordering::Acquire) {
                    inner.flush_scheduled.store(false, Ordering::Release);
                    if inner.dirty.load(Ordering::Acquire)
                        && inner
                            .flush_scheduled
                            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                            .is_ok()
                    {
                        continue;
                    }
                    break;
                }
            }
        });
    }

    pub(crate) fn norm_key(uri: &str) -> String {
        norm_uri(uri)
    }

    pub(crate) fn entry(&self, uri: &str) -> Option<CachedLinkEntry> {
        let k = Self::norm_key(uri);
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(hit) = st.links.get(&k) {
            return (!hit.legacy_case_folded).then(|| hit.clone());
        }
        // Safe legacy lowercase-cache fallback: never attach an old lowercase entry to a
        // mixed-case URL or when another case-distinct key shares that lowercase spelling.
        let legacy_k = pm_pubky::smart_rules::norm_url(uri);
        if legacy_k != k
            && !has_uppercase_path_or_query(&k)
            && !st
                .links
                .keys()
                .any(|other| other != &legacy_k && pm_pubky::smart_rules::norm_url(other) == legacy_k)
        {
            return st
                .links
                .get(&legacy_k)
                .filter(|hit| !hit.legacy_case_folded)
                .cloned();
        }
        None
    }

    pub(crate) fn isrc_of(&self, uri: &str) -> Option<String> {
        if let Ok(MusicUri::Isrc { isrc }) = MusicUri::parse(uri.trim()) {
            return Some(isrc.to_string());
        }
        self.entry(uri).and_then(|e| e.isrc)
    }

    pub(crate) fn is_no_isrc_checked(&self, uri: &str) -> bool {
        let now = pm_sources::now_unix();
        self.entry(uri).is_some_and(|e| {
            e.isrc.is_none()
                && e.isrc_checked_at
                    .is_some_and(|at| now.saturating_sub(at) < EMPTY_RESULT_TTL_SECS)
        })
    }

    pub(crate) fn recs_of(&self, isrc: &str) -> Vec<String> {
        let Some(norm_i) = pm_pubky::song_identity::validated_isrc(isrc) else {
            return Vec::new();
        };
        self.inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .isrc_recs
            .get(&norm_i)
            .cloned()
            .unwrap_or_default()
    }

    pub(crate) fn has_recs(&self, isrc: &str) -> bool {
        let Some(norm_i) = pm_pubky::song_identity::validated_isrc(isrc) else {
            return false;
        };
        let now = pm_sources::now_unix();
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.isrc_recs.get(&norm_i).is_some_and(|r| !r.is_empty()) {
            return true;
        }
        st.isrc_empty_at
            .get(&norm_i)
            .is_some_and(|&at| now.saturating_sub(at) < EMPTY_RESULT_TTL_SECS)
    }

    /// Read cached or canonical-URI ISRC for a local phone song without blocking on disk probe or I/O.
    pub(crate) fn cached_song_isrc(&self, song: &super::songs::Song) -> Option<String> {
        if let Some(cached) = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .song_isrcs
            .get(&song.id)
            .cloned()
        {
            return (!cached.is_empty()).then_some(cached);
        }
        if let Some(MusicUri::Isrc { isrc }) = song.canonical.as_deref().and_then(|u| MusicUri::parse(u).ok())
        {
            let s = isrc.to_string();
            let changed = {
                let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                let prev = st.song_isrcs.get(&song.id).cloned();
                if prev.as_deref() != Some(s.as_str()) {
                    st.song_isrcs.insert(song.id, s.clone());
                    true
                } else {
                    false
                }
            };
            if changed {
                self.mark_dirty();
            }
            return Some(s);
        }
        None
    }

    fn song_needs_probe(&self, song: &super::songs::Song) -> bool {
        if let Some(MusicUri::Isrc { .. }) = song.canonical.as_deref().and_then(|u| MusicUri::parse(u).ok()) {
            return false;
        }
        let now = pm_sources::now_unix();
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        match st.song_isrcs.get(&song.id) {
            Some(v) if !v.is_empty() => false,
            Some(_) => !st
                .song_isrc_checked_at
                .get(&song.id)
                .is_some_and(|&at| now.saturating_sub(at) < EMPTY_RESULT_TTL_SECS),
            None => true,
        }
    }

    pub(crate) fn record_song_probe(&self, song_id: i64, found: Option<String>) {
        let now = pm_sources::now_unix();
        let val = found.unwrap_or_default();
        let changed = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let prev = st.song_isrcs.insert(song_id, val.clone());
            if val.is_empty() {
                st.song_isrc_checked_at.insert(song_id, now);
            } else {
                st.song_isrc_checked_at.remove(&song_id);
            }
            prev.as_deref() != Some(val.as_str()) || val.is_empty()
        };
        if changed {
            self.mark_dirty();
        }
    }

    pub(crate) fn save_link(
        &self,
        uri: &str,
        isrc: Option<&str>,
        mbid: Option<&str>,
        meta: Option<&CachedLinkMeta>,
    ) {
        self.save_link_with(uri, isrc, mbid, meta, false, false);
    }

    pub(crate) fn save_card(&self, uri: &str, card: &pm_pubky::pinakes::Card, meta: Option<&CachedLinkMeta>) {
        let raw_isrc = card
            .isrc
            .as_deref()
            .and_then(|s| pm_pubky::song_identity::isrcs_from_raw(s).into_iter().next());
        let mut recs = pm_pubky::song_identity::card_recordings(card);
        for u in std::iter::once(card.uri.as_str()).chain(card.also_on.iter().map(|a| a.uri.as_str())) {
            if let Ok(MusicUri::Recording { mbid }) = MusicUri::parse(u.trim()) {
                recs.push(mbid.to_string());
            }
        }
        let multi_card = pm_pubky::song_identity::is_multi_recording(&recs);
        if multi_card {
            if let Some(i) = &raw_isrc {
                self.save_isrc_recs(i, &recs);
            }
        }
        let mbid = if multi_card { None } else { card.mbid.as_deref() };
        let safe_meta =
            if multi_card && !matches!(MusicUri::parse(uri.trim()), Ok(MusicUri::Recording { .. })) {
                None
            } else {
                meta
            };
        self.save_link_with(uri, raw_isrc.as_deref(), mbid, safe_meta, multi_card, false);
        if let Ok(MusicUri::Recording { mbid: rec_id }) = MusicUri::parse(uri.trim()) {
            let card_isrcs = card
                .isrc
                .as_deref()
                .map(pm_pubky::song_identity::isrcs_from_raw)
                .unwrap_or_default();
            if !card_isrcs.is_empty() {
                self.save_recording_isrcs(uri, &rec_id.to_string(), &card_isrcs, meta, false);
            }
        }
    }

    pub(crate) fn has_full_recording_isrcs(&self, uri: &str) -> bool {
        let Ok(MusicUri::Recording { mbid }) = MusicUri::parse(uri.trim()) else {
            return false;
        };
        let mid = mbid.to_string().to_lowercase();
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        st.mbid_full.contains(&mid)
    }

    pub(crate) fn isrcs_for_recording(&self, uri: &str) -> Vec<String> {
        let mut out = Vec::new();
        if let Ok(MusicUri::Recording { mbid }) = MusicUri::parse(uri.trim()) {
            let mid = mbid.to_string().to_lowercase();
            let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(list) = st.mbid_isrcs.get(&mid) {
                for i in list {
                    if !out.contains(i) {
                        out.push(i.clone());
                    }
                }
            }
        }
        if let Some(i) = self.entry(uri).and_then(|e| e.isrc) {
            if !out.contains(&i) {
                out.push(i);
            }
        }
        out
    }

    /// What the cache knows that `isrc` can name: the recordings listing it, and its links' own.
    fn recordings_with(&self, isrc: &str) -> Vec<String> {
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        let lists = st.mbid_isrcs.iter().filter(|(_, l)| l.iter().any(|i| i == isrc));
        let links = st.links.values().filter(|e| e.isrc.as_deref() == Some(isrc));
        lists
            .map(|(m, _)| m.clone())
            .chain(links.filter_map(|e| e.mbid.clone()))
            .collect()
    }

    fn add_links_to(&self, a: &mut SongAddresses) {
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        for (url, e) in st
            .links
            .iter()
            .filter(|(_, e)| !e.legacy_case_folded && !e.ambiguous)
        {
            if matches!(MusicUri::parse(url), Ok(MusicUri::Service(_))) {
                a.add_link(url, e.mbid.as_deref(), e.isrc.as_deref());
            }
        }
    }

    pub(crate) fn save_recording_isrcs(
        &self,
        uri: &str,
        mbid: &str,
        isrcs: &[String],
        meta: Option<&CachedLinkMeta>,
        full: bool,
    ) {
        let Some(norm_m) = pm_pubky::song_identity::norm_mbid(mbid) else {
            return;
        };
        let mut clean = Vec::new();
        for raw in isrcs {
            if let Some(i) = pm_pubky::song_identity::validated_isrc(raw) {
                if !clean.contains(&i) {
                    clean.push(i);
                }
            }
        }
        let first_isrc = clean.first().cloned();
        let changed = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let mut changed = false;
            if !clean.is_empty() {
                let entry = st.mbid_isrcs.entry(norm_m.clone()).or_default();
                for i in &clean {
                    if !entry.contains(i) {
                        entry.push(i.clone());
                        changed = true;
                    }
                }
            }
            if full && st.mbid_full.insert(norm_m.clone()) {
                changed = true;
            }
            changed
        };
        self.save_link_with(
            uri,
            first_isrc.as_deref(),
            Some(&norm_m),
            meta,
            false,
            first_isrc.is_none(),
        );
        if changed {
            self.mark_dirty();
        }
    }

    pub(crate) fn save_link_with(
        &self,
        uri: &str,
        isrc: Option<&str>,
        mbid: Option<&str>,
        meta: Option<&CachedLinkMeta>,
        ambiguous: bool,
        checked_no_isrc: bool,
    ) {
        let key = Self::norm_key(uri);
        if key.is_empty() {
            return;
        }
        let norm_i = isrc.and_then(pm_pubky::song_identity::validated_isrc);
        let norm_m = mbid.and_then(pm_pubky::song_identity::norm_mbid);
        let now = pm_sources::now_unix();
        let is_isrc_uri = matches!(MusicUri::parse(uri.trim()), Ok(MusicUri::Isrc { .. }));
        let changed = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let multi = is_isrc_uri
                && norm_i
                    .as_deref()
                    .and_then(|i| st.isrc_recs.get(i))
                    .is_some_and(|recs| pm_pubky::song_identity::is_multi_recording(recs));
            let cur = st.links.entry(key).or_default();
            let before = cur.clone();
            if cur.legacy_case_folded {
                *cur = CachedLinkEntry::default();
            }
            if let Some(i) = norm_i {
                cur.isrc = Some(i);
                cur.isrc_checked_at = None;
            } else if checked_no_isrc && cur.isrc.is_none() {
                cur.isrc_checked_at = Some(now);
            }
            let is_rec_uri = matches!(MusicUri::parse(uri.trim()), Ok(MusicUri::Recording { .. }));
            let is_isrc_uri = matches!(MusicUri::parse(uri.trim()), Ok(MusicUri::Isrc { .. }));
            let keep_concrete_mbid = !is_rec_uri && !is_isrc_uri && cur.mbid.is_some() && !cur.ambiguous;
            if !is_rec_uri && (ambiguous || multi) && !keep_concrete_mbid {
                cur.ambiguous = true;
                cur.mbid = None;
            } else if !cur.ambiguous {
                if let Some(m) = norm_m {
                    if let Some(prev) = cur.mbid.as_deref().and_then(norm_mbid) {
                        if prev != m && !is_rec_uri {
                            cur.ambiguous = true;
                            cur.mbid = None;
                        }
                    } else {
                        cur.mbid = Some(m);
                    }
                }
            }
            if let Some(m) = meta {
                if cur.meta.title.is_none() {
                    cur.meta.title = m.title.clone();
                }
                if cur.meta.artist.is_none() {
                    cur.meta.artist = m.artist.clone();
                }
                if cur.meta.album.is_none() {
                    cur.meta.album = m.album.clone();
                }
                if cur.meta.album_id.is_none() {
                    cur.meta.album_id = m.album_id.clone();
                }
                if cur.meta.image.is_none() {
                    cur.meta.image = m.image.clone();
                }
                if cur.meta.duration_ms.is_none() {
                    cur.meta.duration_ms = m.duration_ms;
                }
            }
            *cur != before
        };
        if changed {
            self.mark_dirty();
        }
    }

    pub(crate) fn save_isrc_recs(&self, isrc: &str, recs: &[String]) {
        let Some(norm_i) = validated_isrc(isrc) else {
            return;
        };
        let mut clean: Vec<String> = Vec::new();
        for r in recs {
            if let Some(m) = norm_mbid(r).filter(|m| !clean.contains(m)) {
                clean.push(m);
            }
        }
        let now = pm_sources::now_unix();
        let changed = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let mut mod_any = st.isrc_recs.get(&norm_i).as_ref() != Some(&&clean);
            let multi = is_multi_recording(&clean);
            st.isrc_recs.insert(norm_i.clone(), clean.clone());
            if clean.is_empty() {
                st.isrc_empty_at.insert(norm_i.clone(), now);
                mod_any = true;
            } else {
                st.isrc_empty_at.remove(&norm_i);
            }
            if multi {
                // Only clear MBID on bare `isrc/...` URIs; preserve proven per-link recording
                // MBIDs on concrete service tracks (`tidal/track/...`, `qobuz/track/...`) so exact
                // offline recording playback continues to work when one ISRC names `[A, B]`.
                for (url, e) in st.links.iter_mut() {
                    let is_isrc_uri = matches!(MusicUri::parse(url.trim()), Ok(MusicUri::Isrc { .. }));
                    if is_isrc_uri
                        && e.isrc.as_deref() == Some(norm_i.as_str())
                        && (e.mbid.is_some() || !e.ambiguous)
                    {
                        e.mbid = None;
                        e.ambiguous = true;
                        mod_any = true;
                    }
                }
            }
            if mod_any {
                self.inner
                    .isrc_svc_empty
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clear();
            }
            mod_any
        };
        if changed {
            self.mark_dirty();
        }
    }

    /// Return known MusicBrainz recording MBIDs for `isrc` from `IsrcCache`, falling back to
    /// `data.json` (`suggested_isrc_ids`) for already-persisted state.
    pub(crate) fn recs_of_in(&self, local: LocalSnapshot<'_>, isrc: &str) -> Vec<String> {
        let recs = self.recs_of(isrc);
        if !recs.is_empty() {
            return recs;
        }
        let (Some(loc), Some(norm_i)) = (local.ready(), validated_isrc(isrc)) else {
            return recs;
        };
        loc.suggested_isrc_ids
            .get(&norm_i)
            .or_else(|| loc.suggested_isrc_ids.get(isrc))
            .map(|ids| ids.recordings.clone())
            .unwrap_or_default()
    }

    /// Return whether `isrc` is known to name multiple recordings in `data.json` or `IsrcCache`,
    /// failing closed (`true`) when either `data.json` or `isrc-cache.json` is unreadable.
    pub(crate) fn is_ambiguous_isrc_in(&self, local: LocalSnapshot<'_>, isrc: &str) -> bool {
        let Some(norm_i) = validated_isrc(isrc) else {
            return false;
        };
        if local.is_unreadable() || self.is_unreadable() {
            return true;
        }
        if local.ready().is_some_and(|loc| {
            loc.suggested_isrc_ids
                .get(&norm_i)
                .or_else(|| loc.suggested_isrc_ids.get(isrc))
                .is_some_and(|ids| is_multi_recording(&ids.recordings))
        }) {
            return true;
        }
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        if st
            .isrc_recs
            .get(&norm_i)
            .is_some_and(|recs| is_multi_recording(recs))
        {
            return true;
        }
        let mut seen_mbid: Option<String> = None;
        for entry in st
            .links
            .values()
            .filter(|e| e.isrc.as_deref() == Some(norm_i.as_str()))
        {
            if entry.ambiguous {
                return true;
            }
            if let Some(m) = entry.mbid.as_deref().and_then(norm_mbid) {
                if seen_mbid.as_ref().is_some_and(|prev| prev != &m) {
                    return true;
                }
                if seen_mbid.is_none() {
                    seen_mbid = Some(m);
                }
            }
        }
        false
    }

    /// Whether a network TIDAL/Qobuz ISRC search is safe to run for `(isrc, recording)`.
    pub(crate) fn can_search_isrc_on_network(
        &self,
        local: LocalSnapshot<'_>,
        isrc: &str,
        recording: Option<&str>,
    ) -> bool {
        let Some(norm_i) = validated_isrc(isrc) else {
            return false;
        };
        if self.is_ambiguous_isrc_in(local, &norm_i) {
            return false;
        }
        let want_rec = recording.and_then(norm_mbid);
        if recording.is_some() && want_rec.is_none() {
            return false;
        }
        let Some(ref want) = want_rec else {
            return true;
        };
        let recs = self.recs_of_in(local, &norm_i);
        if recs.is_empty() && !self.has_recs(&norm_i) {
            return false;
        }
        if !rec_allowed(&recs, want) {
            return false;
        }
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        !st.links.values().any(|e| {
            e.isrc.as_deref() == Some(norm_i.as_str())
                && e.mbid.as_deref().and_then(norm_mbid).is_some_and(|g| &g != want)
        })
    }

    /// Look up a cached service track for `(isrc, svc)` that is safe for `recording`.
    pub(crate) fn cached_service_hit_for_song(
        &self,
        local: LocalSnapshot<'_>,
        isrc: &str,
        svc: &str,
        recording: Option<&str>,
    ) -> Option<(String, String, CachedLinkEntry)> {
        if self.is_unreadable() {
            return None;
        }
        let norm_i = validated_isrc(isrc)?;
        let want_rec = recording.and_then(norm_mbid);
        if recording.is_some() && want_rec.is_none() {
            return None;
        }
        if want_rec.is_none() && (local.is_unreadable() || self.is_ambiguous_isrc_in(local, &norm_i)) {
            return None;
        }
        let recs = self.recs_of_in(local, &norm_i);
        if let Some(ref want) = want_rec {
            if !rec_allowed(&recs, want) {
                return None;
            }
        }
        let isrc_exclusive = !local.is_unreadable()
            && want_rec.as_ref().is_some_and(|want| {
                recs.len() == 1
                    && norm_mbid(&recs[0]).as_deref() == Some(want.as_str())
                    && !self.is_ambiguous_isrc_in(local, &norm_i)
            });
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        for (url, entry) in &st.links {
            if entry.isrc.as_deref() != Some(norm_i.as_str()) || entry.ambiguous || entry.legacy_case_folded {
                continue;
            }
            if let Some(ref want) = want_rec {
                match entry.mbid.as_deref().and_then(norm_mbid) {
                    Some(ref got) if got == want => {}
                    None if isrc_exclusive && entry.meta.title.is_some() => {}
                    _ => continue,
                }
            } else if entry.meta.title.is_none() {
                continue;
            }
            let Some((link_svc, "track", sid)) = item::service_item_of_url(url) else {
                continue;
            };
            if link_svc == svc {
                return Some((url.clone(), sid, entry.clone()));
            }
        }
        None
    }

    pub(crate) fn record_isrc_search_empty(&self, isrc: &str, svc: &str) {
        let Some(norm_i) = pm_pubky::song_identity::validated_isrc(isrc) else {
            return;
        };
        self.inner
            .isrc_svc_empty
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert((norm_i, svc.to_string()), pm_sources::now_unix());
    }

    pub(crate) fn clear_isrc_search_empty(&self, isrc: &str, svc: &str) {
        let Some(norm_i) = pm_pubky::song_identity::validated_isrc(isrc) else {
            return;
        };
        let key = (norm_i, svc.to_string());
        self.inner
            .isrc_svc_empty
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&key);
        self.inner
            .isrc_svc_cooldown
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&key);
    }

    pub(crate) fn is_isrc_search_empty(&self, isrc: &str, svc: &str) -> bool {
        let Some(norm_i) = pm_pubky::song_identity::validated_isrc(isrc) else {
            return false;
        };
        let now = pm_sources::now_unix();
        let key = (norm_i, svc.to_string());
        let mut empty = self
            .inner
            .isrc_svc_empty
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(&at) = empty.get(&key) {
            if now.saturating_sub(at) < ISRC_SEARCH_EMPTY_TTL_SECS {
                return true;
            }
            empty.remove(&key);
        }
        false
    }

    pub(crate) fn is_isrc_search_inflight(&self, isrc: &str, svc: &str) -> bool {
        let Some(norm_i) = pm_pubky::song_identity::validated_isrc(isrc) else {
            return false;
        };
        self.inner
            .isrc_svc_inflight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(&(norm_i, svc.to_string()))
    }

    pub(crate) fn is_isrc_search_in_cooldown(&self, isrc: &str, svc: &str) -> bool {
        let Some(norm_i) = pm_pubky::song_identity::validated_isrc(isrc) else {
            return false;
        };
        let now = std::time::Instant::now();
        let mut cd = self
            .inner
            .isrc_svc_cooldown
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        cd.retain(|_, until| *until > now);
        cd.contains_key(&(norm_i, svc.to_string()))
    }

    pub(crate) fn try_start_isrc_search(&self, isrc: &str, svc: &str) -> bool {
        let Some(norm_i) = pm_pubky::song_identity::validated_isrc(isrc) else {
            return false;
        };
        if self.is_isrc_search_in_cooldown(&norm_i, svc) {
            return false;
        }
        self.inner
            .isrc_svc_inflight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert((norm_i, svc.to_string()))
    }

    pub(crate) fn finish_isrc_search(&self, isrc: &str, svc: &str, ok: bool) {
        let Some(norm_i) = pm_pubky::song_identity::validated_isrc(isrc) else {
            return;
        };
        let key = (norm_i, svc.to_string());
        self.inner
            .isrc_svc_inflight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&key);
        let mut cd = self
            .inner
            .isrc_svc_cooldown
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if ok {
            cd.remove(&key);
        } else {
            cd.insert(key, std::time::Instant::now() + LINK_RETRY_COOLDOWN);
        }
    }
}

fn rec_allowed(recs: &[String], want: &str) -> bool {
    recs.is_empty() || recs.iter().any(|r| norm_mbid(r).as_deref() == Some(want))
}

pub(crate) enum IsrcSearchOutcome {
    Found,
    Empty,
    Unfinished,
}

pub(crate) fn source_meta_for_service_track(
    svc: &str,
    sid: &str,
    url: String,
    meta: &CachedLinkMeta,
) -> pm_model::SourceMeta {
    let label = item::label(svc);
    pm_model::SourceMeta {
        service: svc.into(),
        name: label.into(),
        url: Some(url),
        label: label.into(),
        mode: "full".into(),
        available: true,
        stream_uri: item::playable_uri(svc, "track", sid).or_else(|| Some(format!("{svc}:track:{sid}"))),
        track_id: None,
        title: meta.title.clone(),
        artist: meta.artist.clone(),
        album: meta.album.clone(),
        album_id: meta.album_id.clone(),
        image: meta.image.clone(),
        duration_ms: meta.duration_ms,
        year: None,
    }
}

pub(crate) async fn search_qobuz_by_isrc(p: &Arc<Phone>, isrc: &str, timeout: Duration) -> IsrcSearchOutcome {
    let Ok((app, sess)) = qobuz::ready(p) else {
        return IsrcSearchOutcome::Empty;
    };
    let list = match tokio::time::timeout(
        timeout,
        pm_sources::qobuz::tracks_by_isrc(&p.http, &app, &sess.token, isrc),
    )
    .await
    {
        Ok(Ok(list)) => list,
        Ok(Err(_)) | Err(_) => return IsrcSearchOutcome::Unfinished,
    };
    let Some(it) = list.into_iter().next() else {
        p.isrc_cache.record_isrc_search_empty(isrc, "qobuz");
        return IsrcSearchOutcome::Empty;
    };
    let Some((_, "track", _)) = item::service_item_of_url(&it.url) else {
        p.isrc_cache.record_isrc_search_empty(isrc, "qobuz");
        return IsrcSearchOutcome::Empty;
    };
    let meta = CachedLinkMeta {
        title: Some(it.title),
        artist: it.creator,
        album: None,
        album_id: None,
        image: it.image,
        duration_ms: it.duration_ms,
    };
    p.isrc_cache.save_link(&it.url, Some(isrc), None, Some(&meta));
    p.isrc_cache.clear_isrc_search_empty(isrc, "qobuz");
    IsrcSearchOutcome::Found
}

pub(crate) async fn search_tidal_by_isrc(p: &Arc<Phone>, isrc: &str, timeout: Duration) -> IsrcSearchOutcome {
    let Ok(sess) = tidal::session(p).await else {
        return IsrcSearchOutcome::Unfinished;
    };
    let list = match tokio::time::timeout(
        timeout,
        pm_sources::tidal::catalog::search(&p.http, &p.tidal.v1_base, &sess, isrc, 5),
    )
    .await
    {
        Ok(Ok(list)) => list,
        Ok(Err(_)) | Err(_) => return IsrcSearchOutcome::Unfinished,
    };
    let Some(hit) = list
        .into_iter()
        .find(|h| h.isrc.as_deref().is_some_and(|i| i.eq_ignore_ascii_case(isrc)))
    else {
        p.isrc_cache.record_isrc_search_empty(isrc, "tidal");
        return IsrcSearchOutcome::Empty;
    };
    let Some((_, "track", _)) = item::service_item_of_url(&hit.url) else {
        p.isrc_cache.record_isrc_search_empty(isrc, "tidal");
        return IsrcSearchOutcome::Empty;
    };
    let meta = CachedLinkMeta {
        title: Some(hit.title),
        artist: hit.creator,
        album: None,
        album_id: None,
        image: hit.image,
        duration_ms: hit.duration_ms,
    };
    p.isrc_cache.save_link(&hit.url, Some(isrc), None, Some(&meta));
    p.isrc_cache.clear_isrc_search_empty(isrc, "tidal");
    IsrcSearchOutcome::Found
}

pub(crate) async fn search_service_by_isrc_net(
    p: &Arc<Phone>,
    isrc: &str,
    svc: &str,
    timeout: Duration,
) -> IsrcSearchOutcome {
    if p.isrc_cache.is_isrc_search_empty(isrc, svc) {
        return IsrcSearchOutcome::Empty;
    }
    if timeout.is_zero() {
        return IsrcSearchOutcome::Unfinished;
    }
    match svc {
        "qobuz" => search_qobuz_by_isrc(p, isrc, timeout).await,
        "tidal" => search_tidal_by_isrc(p, isrc, timeout).await,
        _ => IsrcSearchOutcome::Empty,
    }
}

pub(crate) fn not_found_on_services_reason(searched_tidal: bool, searched_qobuz: bool) -> String {
    match (searched_tidal, searched_qobuz) {
        (true, true) => "Not on TIDAL or Qobuz".to_string(),
        (true, false) => "Not on TIDAL".to_string(),
        (false, true) => "Not on Qobuz".to_string(),
        (false, false) => "No connected source has this song".to_string(),
    }
}

#[derive(Debug, Clone, Default)]
pub(crate) struct SongIdentity {
    pub recording: Option<String>,
    pub isrcs: Vec<String>,
    pub uris: Vec<String>,
    /// Explicit service track version pin `(service, track_id, service_url)`.
    pub pinned_track: Option<(&'static str, String, Option<String>)>,
    /// Optional collection pin URI used only for ISRC fallback when compatible.
    pub pin_uri: Option<String>,
    /// Fallback artist names from `suggested_cache`, emitted only when the resolved identity
    /// stays non-ambiguous.
    pub fallback_artists: Vec<String>,
    /// Whether `resolve_song_until` may query link ISRCs (`tidal`/`qobuz`/`pinakes`) when missing.
    pub resolve_link_isrcs: bool,
    /// Whether `resolve_song_until` skips ISRC searches in cooldown and reports inflight searches.
    pub respect_search_cooldown: bool,
}

impl SongIdentity {
    pub(crate) fn from_uri(uri: &str) -> Self {
        Self {
            uris: vec![uri.to_string()],
            ..Default::default()
        }
    }
}

#[derive(Debug, Clone, Default)]
pub(crate) struct ResolvedSong {
    pub recording: Option<String>,
    pub isrcs: Vec<String>,
    pub meta: CachedLinkMeta,
    pub sources: Vec<pm_model::SourceMeta>,
    pub fallback_site: Option<String>,
    pub searched_tidal: bool,
    pub searched_qobuz: bool,
    pub unfinished_links: Vec<String>,
    pub unfinished_svcs: Vec<(String, bool, Option<String>)>,
}

impl ResolvedSong {
    pub(crate) fn winner(&self) -> Option<&pm_model::SourceMeta> {
        self.sources.iter().find(|s| s.available)
    }

    pub(crate) fn unavailable_reason(&self, active: &super::ActiveSources) -> Option<String> {
        self.winner().is_none().then(|| {
            if self.searched_tidal || self.searched_qobuz {
                not_found_on_services_reason(self.searched_tidal, self.searched_qobuz)
            } else if !active.tidal && !active.qobuz {
                "Connect TIDAL or Qobuz in Settings".to_string()
            } else {
                "No connected source has this song".to_string()
            }
        })
    }
}

pub(crate) async fn resolve_global_song_sources(
    p: &Arc<Phone>,
    url: &str,
    stored: &[String],
    allow_pinakes: bool,
    timeout: Duration,
) -> Option<ResolvedSong> {
    resolve_global_song_sources_until(
        p,
        url,
        stored,
        allow_pinakes,
        tokio::time::Instant::now() + timeout,
    )
    .await
}

pub(crate) async fn resolve_global_song_sources_until(
    p: &Arc<Phone>,
    url: &str,
    stored: &[String],
    allow_pinakes: bool,
    deadline: tokio::time::Instant,
) -> Option<ResolvedSong> {
    if !matches!(
        MusicUri::parse(url.trim()).ok()?,
        MusicUri::Recording { .. } | MusicUri::Isrc { .. }
    ) {
        return None;
    }
    Some(
        resolve_song_until(
            p,
            &SongIdentity::from_uri(url.trim()),
            stored,
            allow_pinakes,
            deadline,
        )
        .await,
    )
}

fn fill_opt<T: Clone>(dst: &mut Option<T>, src: &Option<T>) {
    if dst.is_none() {
        *dst = src.clone();
    }
}

fn fill_opt_non_empty(dst: &mut Option<String>, src: &Option<String>) {
    if dst.as_deref().is_none_or(|v| v.trim().is_empty()) {
        if let Some(v) = src.as_ref().filter(|v| !v.trim().is_empty()) {
            *dst = Some(v.clone());
        }
    }
}

pub(crate) fn merge_cached_link_meta(dst: &mut CachedLinkMeta, src: &CachedLinkMeta) {
    fill_opt_non_empty(&mut dst.title, &src.title);
    fill_opt_non_empty(&mut dst.artist, &src.artist);
    fill_opt_non_empty(&mut dst.album, &src.album);
    fill_opt_non_empty(&mut dst.album_id, &src.album_id);
    fill_opt_non_empty(&mut dst.image, &src.image);
    if dst.duration_ms.is_none_or(|d| d == 0) {
        if let Some(d) = src.duration_ms.filter(|&d| d > 0) {
            dst.duration_ms = Some(d);
        }
    }
}

pub(crate) fn merge_source_meta(dst: &mut Vec<pm_model::SourceMeta>, m: pm_model::SourceMeta) {
    if let Some(cur) = dst
        .iter_mut()
        .find(|x| x.service == m.service && x.url == m.url && x.track_id == m.track_id)
    {
        fill_opt(&mut cur.title, &m.title);
        fill_opt(&mut cur.artist, &m.artist);
        fill_opt(&mut cur.album, &m.album);
        fill_opt(&mut cur.album_id, &m.album_id);
        fill_opt(&mut cur.image, &m.image);
        if cur.duration_ms.is_none() {
            cur.duration_ms = m.duration_ms;
        }
        if cur.year.is_none() {
            cur.year = m.year;
        }
        return;
    }
    dst.push(m);
}

fn meta_from_source(s: &pm_model::SourceMeta) -> CachedLinkMeta {
    CachedLinkMeta {
        title: s.title.clone(),
        artist: s.artist.clone(),
        album: s.album.clone(),
        album_id: s.album_id.clone(),
        image: s.image.clone(),
        duration_ms: s.duration_ms,
    }
}

pub(crate) fn sort_sources_by_play_order(sources: &mut [pm_model::SourceMeta], play_order: &[String]) {
    let pos = |svc: &str| play_order.iter().position(|o| o == svc).unwrap_or(usize::MAX);
    sources.sort_by_key(|s| (!s.available, pos(&s.service)));
}

#[derive(Default)]
struct LoopScratch {
    tried: HashSet<String>,
    rec_info_results: HashMap<String, (Vec<String>, CachedLinkMeta)>,
    link_isrc_results: HashMap<String, Vec<String>>,
    svc_empty: HashSet<(String, String)>,
    unfinished_links: HashSet<String>,
    unfinished_svcs: HashSet<(String, String)>,
    timed_out: bool,
}

enum NextLookup {
    RecordingInfo(String),
    LinkIsrcs(String),
    IsrcRecordings(String),
    ServiceIsrc { isrc: String, svc: String },
}

enum StepOutcome {
    Done(Box<ResolvedSong>),
    Lookup(NextLookup),
}

fn resolve_want_recording(p: &Phone, local: LocalSnapshot<'_>, id: &SongIdentity) -> Option<String> {
    if let Some(rec) = id.recording.as_deref().and_then(norm_mbid) {
        return Some(rec);
    }
    if let Some(explicit) = id.uris.iter().find_map(|u| match MusicUri::parse(u.trim()) {
        Ok(MusicUri::Recording { mbid }) => Some(mbid.to_string().to_lowercase()),
        _ => None,
    }) {
        return Some(explicit);
    }
    let mut derived: Option<String> = None;
    for r in id
        .uris
        .iter()
        .filter_map(|u| keys_for_uri(p, local, u, None).recording)
    {
        if derived.as_ref().is_some_and(|prev| prev != &r) {
            return None;
        }
        derived.get_or_insert(r);
    }
    derived
}

fn local_isrc(loc: &data::Local, uri: &str) -> Option<String> {
    isrc_of(loc, uri).or_else(|| {
        loc.suggested_song_isrc
            .get(&IsrcCache::norm_key(uri))?
            .isrc
            .clone()
    })
}

fn fill_meta_for_url(p: &Phone, u: &str, meta: &mut CachedLinkMeta) {
    if let Some(c) = p.names.get(&super::describe::cache_key(u)) {
        merge_cached_link_meta(
            meta,
            &CachedLinkMeta {
                title: (!c.title.trim().is_empty()).then_some(c.title),
                artist: c.artist,
                album: c.album,
                album_id: c.album_id,
                image: c.image,
                duration_ms: c.duration_ms,
            },
        );
    }
    if let Some(entry) = p.isrc_cache.entry(u) {
        merge_cached_link_meta(meta, &entry.meta);
    }
    if let Some((svc, "track", sid)) = item::service_item_for_phone_url(p, u) {
        if let Some(c) = item::cached_service_track_now_for(p, svc, &sid) {
            merge_cached_link_meta(
                meta,
                &CachedLinkMeta {
                    title: (!c.title.trim().is_empty()).then_some(c.title),
                    artist: c.artist,
                    album: c.album,
                    album_id: c.album_id,
                    image: c.image,
                    duration_ms: c.duration_ms,
                },
            );
        }
    }
}

fn push_isrc_str(out: &mut Vec<String>, raw: &str) {
    if let Some(v) = validated_isrc(raw).filter(|v| !out.contains(v)) {
        out.push(v);
    }
}

fn effective_isrcs(
    p: &Phone,
    local: LocalSnapshot<'_>,
    id: &SongIdentity,
    want_rec: Option<&str>,
    scratch: Option<&LoopScratch>,
) -> Vec<String> {
    let mut out = Vec::new();
    id.isrcs.iter().for_each(|i| push_isrc_str(&mut out, i));
    for u in &id.uris {
        if let Ok(MusicUri::Isrc { isrc }) = MusicUri::parse(u.trim()) {
            push_isrc_str(&mut out, &isrc.to_string());
        }
    }
    if let Some(w) = want_rec {
        let rec_url = recording_uri(w);
        p.isrc_cache
            .isrcs_for_recording(&rec_url)
            .iter()
            .for_each(|i| push_isrc_str(&mut out, i));
        if let Some((rec_isrcs, _)) = scratch.and_then(|s| s.rec_info_results.get(&rec_url)) {
            rec_isrcs.iter().for_each(|i| push_isrc_str(&mut out, i));
        }
    }
    let push_uri = |out: &mut Vec<String>, u: &str| {
        if !uri_compatible_with_recording(p, local, u, want_rec) {
            return;
        }
        p.isrc_cache
            .isrc_of(u)
            .into_iter()
            .for_each(|i| push_isrc_str(out, &i));
        let norm_u = IsrcCache::norm_key(u);
        if let Some(loc) = local.ready() {
            local_isrc(loc, u)
                .into_iter()
                .for_each(|i| push_isrc_str(out, &i));
            loc.suggested_cache
                .get(&norm_u)
                .into_iter()
                .flat_map(|c| &c.isrcs)
                .for_each(|i| push_isrc_str(out, i));
        }
        scratch
            .and_then(|s| s.link_isrc_results.get(&norm_u))
            .into_iter()
            .flatten()
            .for_each(|i| push_isrc_str(out, i));
    };
    id.uris.iter().for_each(|u| push_uri(&mut out, u));
    if out.is_empty() {
        if let Some(pu) = id.pin_uri.as_deref() {
            push_uri(&mut out, pu);
        }
    }
    out
}

fn source_meta_for_direct_track(
    p: &Phone,
    svc: &str,
    sid: &str,
    url: Option<&str>,
    active: super::ActiveSources,
) -> pm_model::SourceMeta {
    let on = active.has(svc);
    let name = item::label(svc);
    let mut m = CachedLinkMeta::default();
    if let Some(u) = url {
        fill_meta_for_url(p, u, &mut m);
    } else if let Some(c) = item::cached_service_track_now_for(p, svc, sid) {
        m = CachedLinkMeta {
            title: (!c.title.trim().is_empty()).then_some(c.title),
            artist: c.artist,
            album: c.album,
            album_id: c.album_id,
            image: c.image,
            duration_ms: c.duration_ms,
        };
    }
    pm_model::SourceMeta {
        service: svc.into(),
        name: name.into(),
        url: url.map(str::to_string),
        label: if on {
            name.into()
        } else {
            format!("{name} · not connected")
        },
        mode: if on { "full" } else { "none" }.into(),
        available: on,
        stream_uri: on.then(|| item::playable_uri(svc, "track", sid)).flatten(),
        track_id: None,
        title: m.title,
        artist: m.artist,
        album: m.album,
        album_id: m.album_id,
        image: m.image,
        duration_ms: m.duration_ms,
        year: None,
    }
}

/// Pure synchronous resolver step: given a fresh `data.json` + cache snapshot and optional
/// loop-local `scratch`, produces either the finished [`ResolvedSong`] or the single next
/// lookup still missing.
fn resolve_song_step(
    p: &Phone,
    local: LocalSnapshot<'_>,
    id: &SongIdentity,
    play_order: &[String],
    active: super::ActiveSources,
    scratch: Option<&LoopScratch>,
) -> StepOutcome {
    let want_rec = resolve_want_recording(p, local, id);
    let isrcs = effective_isrcs(p, local, id, want_rec.as_deref(), scratch);

    let mut compat_uris: Vec<String> = Vec::new();
    for u in id
        .uris
        .iter()
        .map(String::as_str)
        .chain(want_rec.as_deref().map(recording_uri).as_deref())
    {
        if !u.is_empty()
            && !compat_uris.iter().any(|x| x == u)
            && uri_compatible_with_recording(p, local, u, want_rec.as_deref())
        {
            compat_uris.push(u.to_string());
        }
    }
    compat_uris.sort_by_key(|u| match item::service_item_for_phone_url(p, u) {
        Some((svc, "track", _)) if active.has(svc) => 0u8,
        Some((_, "track", _)) => 1,
        _ if matches!(MusicUri::parse(u.trim()), Ok(MusicUri::Recording { .. })) => 2,
        _ => 3,
    });

    let mut sources: Vec<pm_model::SourceMeta> = Vec::new();
    for u in &compat_uris {
        if let Some((svc, "track", sid)) = item::service_item_for_phone_url(p, u) {
            merge_source_meta(
                &mut sources,
                source_meta_for_direct_track(p, svc, &sid, Some(u), active),
            );
        }
    }
    if let Some((svc, ref sid, ref pin_url)) = id.pinned_track {
        if pin_url.as_deref().is_none_or(|u| {
            want_rec.is_none() || uri_compatible_with_recording(p, local, u, want_rec.as_deref())
        }) {
            merge_source_meta(
                &mut sources,
                source_meta_for_direct_track(p, svc, sid, pin_url.as_deref(), active),
            );
        }
    }

    let mut fallback_site = compat_uris
        .iter()
        .find_map(|u| pm_sources::pages::site_of(u).filter(|s| s != "MusicBrainz"));
    let mut disconnected_isrc_meta = CachedLinkMeta::default();
    let (mut searched_tidal, mut searched_qobuz) = (false, false);
    let mut first_svc_lookup: Option<NextLookup> = None;
    let mut unfinished_svcs: Vec<(String, bool, Option<String>)> = Vec::new();

    for svc in play_order
        .iter()
        .filter(|s| matches!(s.as_str(), "tidal" | "qobuz"))
    {
        let is_q = svc == "qobuz";
        let mut matched_svc = sources.iter().any(|s| s.service == *svc && s.available);
        let mut svc_lookup: Option<NextLookup> = None;
        let mut svc_unfinished: Vec<(String, bool, Option<String>)> = Vec::new();
        for isrc in isrcs.iter().take(3) {
            if let Some((url, sid, entry)) =
                p.isrc_cache
                    .cached_service_hit_for_song(local, isrc, svc, want_rec.as_deref())
            {
                if fallback_site.is_none() {
                    fallback_site = pm_sources::pages::site_of(&url).filter(|s| s != "MusicBrainz");
                }
                let mut sm_meta = entry.meta.clone();
                fill_meta_for_url(p, &url, &mut sm_meta);
                if active.has(svc) && !matched_svc {
                    merge_source_meta(
                        &mut sources,
                        source_meta_for_service_track(svc, &sid, url, &sm_meta),
                    );
                    matched_svc = true;
                    break;
                } else if !active.has(svc) {
                    merge_cached_link_meta(&mut disconnected_isrc_meta, &sm_meta);
                    if !sources.iter().any(|s| s.service == *svc) {
                        merge_source_meta(
                            &mut sources,
                            source_meta_for_direct_track(p, svc, &sid, Some(&url), active),
                        );
                    }
                    matched_svc = true;
                    break;
                }
            } else if active.has(svc)
                && !matched_svc
                && p.isrc_cache
                    .can_search_isrc_on_network(local, isrc, want_rec.as_deref())
            {
                if scratch.is_some_and(|s| s.svc_empty.contains(&(isrc.clone(), svc.clone())))
                    || p.isrc_cache.is_isrc_search_empty(isrc, svc)
                {
                    if is_q {
                        searched_qobuz = true
                    } else {
                        searched_tidal = true
                    };
                    continue;
                }
                if let Some(sc) = scratch {
                    let key = (isrc.clone(), svc.clone());
                    let cooldown =
                        id.respect_search_cooldown && p.isrc_cache.is_isrc_search_in_cooldown(isrc, svc);
                    let inflight =
                        id.respect_search_cooldown && p.isrc_cache.is_isrc_search_inflight(isrc, svc);
                    let tried = sc.tried.contains(&format!("s:{svc}:{isrc}"));
                    if !cooldown && !inflight && !tried && svc_lookup.is_none() {
                        svc_lookup = Some(NextLookup::ServiceIsrc {
                            isrc: isrc.clone(),
                            svc: svc.clone(),
                        });
                    }
                    if !p.isrc_cache.is_isrc_search_in_cooldown(isrc, svc)
                        && (sc.unfinished_svcs.contains(&key)
                            || p.isrc_cache.is_isrc_search_inflight(isrc, svc)
                            || (sc.timed_out && !tried))
                        && !svc_unfinished.iter().any(|(i, q, _)| i == isrc && *q == is_q)
                    {
                        svc_unfinished.push((isrc.clone(), is_q, want_rec.clone()));
                    }
                }
            }
        }
        if !matched_svc {
            if first_svc_lookup.is_none() {
                first_svc_lookup = svc_lookup;
            }
            for item in svc_unfinished {
                if !unfinished_svcs.contains(&item) {
                    unfinished_svcs.push(item);
                }
            }
        }
    }

    sort_sources_by_play_order(&mut sources, play_order);
    let mut meta = CachedLinkMeta::default();
    sources
        .iter()
        .for_each(|s| merge_cached_link_meta(&mut meta, &meta_from_source(s)));
    merge_cached_link_meta(&mut meta, &disconnected_isrc_meta);
    if let Some((_, rec_meta)) = want_rec
        .as_deref()
        .and_then(|w| scratch.and_then(|s| s.rec_info_results.get(&recording_uri(w))))
    {
        merge_cached_link_meta(&mut meta, rec_meta);
    }
    compat_uris
        .iter()
        .for_each(|u| fill_meta_for_url(p, u, &mut meta));

    if meta.artist.is_none()
        && !local.is_unreadable()
        && !p.isrc_cache.is_unreadable()
        && !compat_uris.is_empty()
        && !isrcs.iter().any(|i| p.isrc_cache.is_ambiguous_isrc_in(local, i))
    {
        if !id.fallback_artists.is_empty() {
            meta.artist = Some(id.fallback_artists.join(", "));
        } else if let Some(loc) = local.ready() {
            let names: Vec<String> = compat_uris
                .iter()
                .filter_map(|u| loc.suggested_cache.get(&IsrcCache::norm_key(u)))
                .flat_map(|c| c.artist_names.iter().cloned())
                .collect();
            meta.artist = (!names.is_empty()).then(|| names.join(", "));
        }
    }
    fallback_site = fallback_site.or_else(|| {
        sources
            .iter()
            .find(|s| s.service != "library")
            .map(|s| item::label(&s.service).into())
    });

    let mut unfinished_links = Vec::new();
    if let Some(sc) = scratch {
        let need_svc = (active.tidal && !sources.iter().any(|s| s.service == "tidal" && s.available))
            || (active.qobuz && !sources.iter().any(|s| s.service == "qobuz" && s.available));
        let next =
            pick_next_lookup(p, local, id, want_rec.as_deref(), &isrcs, need_svc, sc).or(first_svc_lookup);
        if !sc.timed_out {
            if let Some(lookup) = next {
                return StepOutcome::Lookup(lookup);
            }
        }
        for u in &sc.unfinished_links {
            if uri_compatible_with_recording(p, local, u, want_rec.as_deref())
                && p.isrc_cache.isrc_of(u).is_none()
                && !p.isrc_cache.is_no_isrc_checked(u)
                && !unfinished_links.contains(u)
            {
                unfinished_links.push(u.clone());
            }
        }
        if sc.timed_out {
            let extra = match next {
                Some(NextLookup::LinkIsrcs(u) | NextLookup::RecordingInfo(u)) => Some(u),
                Some(NextLookup::IsrcRecordings(isrc)) => {
                    Some(format!("https://musicbrainz.org/isrc/{isrc}"))
                }
                _ => None,
            };
            if let Some(u) = extra.filter(|u| !unfinished_links.contains(u)) {
                unfinished_links.push(u);
            }
        }
    }

    StepOutcome::Done(Box::new(ResolvedSong {
        recording: want_rec,
        isrcs,
        meta,
        sources,
        fallback_site,
        searched_tidal,
        searched_qobuz,
        unfinished_links,
        unfinished_svcs,
    }))
}

fn pick_next_lookup(
    p: &Phone,
    local: LocalSnapshot<'_>,
    id: &SongIdentity,
    want_rec: Option<&str>,
    isrcs: &[String],
    need_svc: bool,
    sc: &LoopScratch,
) -> Option<NextLookup> {
    if let Some(w) = want_rec {
        let rec_url = recording_uri(w);
        if (isrcs.is_empty() || !p.isrc_cache.has_full_recording_isrcs(&rec_url))
            && !p.isrc_cache.is_no_isrc_checked(&rec_url)
            && !sc.tried.contains(&format!("r:{rec_url}"))
        {
            return Some(NextLookup::RecordingInfo(rec_url));
        }
    }
    if id.resolve_link_isrcs && isrcs.is_empty() && need_svc {
        for u in id.uris.iter().chain(id.pin_uri.iter()) {
            let is_global = matches!(
                MusicUri::parse(u.trim()),
                Ok(MusicUri::Recording { .. } | MusicUri::Isrc { .. })
            );
            if !is_global
                && uri_compatible_with_recording(p, local, u, want_rec)
                && p.isrc_cache.isrc_of(u).is_none()
                && !p.isrc_cache.is_no_isrc_checked(u)
                && !sc.tried.contains(&format!("l:{}", IsrcCache::norm_key(u)))
            {
                return Some(NextLookup::LinkIsrcs(u.clone()));
            }
        }
    }
    for isrc in isrcs.iter().take(3) {
        let in_local = local
            .ready()
            .and_then(|l| l.suggested_isrc_ids.get(isrc))
            .is_some_and(|i| !i.recordings.is_empty());
        if !p.isrc_cache.is_ambiguous_isrc_in(local, isrc)
            && !p.isrc_cache.has_recs(isrc)
            && !in_local
            && !sc.tried.contains(&format!("i:{isrc}"))
        {
            return Some(NextLookup::IsrcRecordings(isrc.clone()));
        }
    }
    None
}

/// Unified synchronous resolver for any song's identity against persisted/in-memory phone caches.
/// Never crosses ambiguous ISRCs without an exact matching recording ID.
pub(crate) fn resolve_song_cached(
    p: &Phone,
    local: LocalSnapshot<'_>,
    id: &SongIdentity,
    play_order: &[String],
    active: super::ActiveSources,
) -> ResolvedSong {
    match resolve_song_step(p, local, id, play_order, active, None) {
        StepOutcome::Done(res) => *res,
        StepOutcome::Lookup(_) => unreachable!("resolve_song_step with scratch=None never requests a lookup"),
    }
}

pub(crate) async fn fetch_isrc_recs_until(p: &Phone, isrc: &str, deadline: tokio::time::Instant) {
    let Some(norm_i) = validated_isrc(isrc) else {
        return;
    };
    let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
    if let (Some(mb), Ok(code), true) = (mb_client_for_links(p), Isrc::parse(&norm_i), !rem.is_zero()) {
        if let Ok(Ok(found)) = tokio::time::timeout(rem, mb.recordings_by_isrc(&code)).await {
            let strs: Vec<String> = found.into_iter().map(|m| m.to_string().to_lowercase()).collect();
            p.isrc_cache.save_isrc_recs(&norm_i, &strs);
        }
    }
}

/// Resolve a song's playable sources and metadata by repeatedly reading fresh `data.json`,
/// caches, and `active_sources()`, choosing one missing lookup synchronously, awaiting it, and
/// dropping all pre-await derived state before the next iteration.
pub(crate) async fn resolve_song_until(
    p: &Arc<Phone>,
    id: &SongIdentity,
    play_order: &[String],
    allow_pinakes: bool,
    deadline: tokio::time::Instant,
) -> ResolvedSong {
    let mut scratch = LoopScratch::default();
    loop {
        let local_res = data::load(p);
        let lookup = match resolve_song_step(
            p,
            LocalSnapshot::from_result(&local_res),
            id,
            play_order,
            p.active_sources(),
            Some(&scratch),
        ) {
            StepOutcome::Done(res) => return *res,
            StepOutcome::Lookup(l) => l,
        };
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        if rem.is_zero() {
            scratch.timed_out = true;
            continue;
        }
        match lookup {
            NextLookup::RecordingInfo(rec_url) => {
                scratch.tried.insert(format!("r:{rec_url}"));
                if let Some(info) = resolve_recording_info_until(p, &rec_url, allow_pinakes, deadline).await {
                    scratch.rec_info_results.insert(rec_url, info);
                }
            }
            NextLookup::LinkIsrcs(uri) => {
                let k = IsrcCache::norm_key(&uri);
                scratch.tried.insert(format!("l:{k}"));
                let found = resolve_uri_isrcs(p, &uri, allow_pinakes, rem).await;
                if found.is_empty() && !p.isrc_cache.is_no_isrc_checked(&uri) {
                    scratch.unfinished_links.insert(uri);
                } else if !found.is_empty() {
                    scratch.link_isrc_results.insert(k, found);
                }
            }
            NextLookup::IsrcRecordings(isrc) => {
                scratch.tried.insert(format!("i:{isrc}"));
                fetch_isrc_recs_until(p, &isrc, deadline).await;
            }
            NextLookup::ServiceIsrc { isrc, svc } => {
                scratch.tried.insert(format!("s:{svc}:{isrc}"));
                match search_service_by_isrc_net(p, &isrc, &svc, rem).await {
                    IsrcSearchOutcome::Found => {}
                    IsrcSearchOutcome::Empty => {
                        scratch.svc_empty.insert((isrc, svc));
                    }
                    IsrcSearchOutcome::Unfinished => {
                        scratch.unfinished_svcs.insert((isrc, svc));
                    }
                }
            }
        }
    }
}

/// Resolve ISRC(s) and basic metadata for a MusicBrainz `recording/<mbid>` URL via local phone
/// library, persisted `isrc-cache.json`, optional Pinakes card, and MusicBrainz `recording_by_mbid`.
pub(crate) async fn resolve_recording_info_bounded(
    p: &Arc<Phone>,
    uri: &str,
    allow_pinakes: bool,
    timeout: Duration,
) -> Option<(Vec<String>, CachedLinkMeta)> {
    resolve_recording_info_until(p, uri, allow_pinakes, tokio::time::Instant::now() + timeout).await
}
pub(crate) async fn resolve_recording_info_until(
    p: &Arc<Phone>,
    uri: &str,
    allow_pinakes: bool,
    deadline: tokio::time::Instant,
) -> Option<(Vec<String>, CachedLinkMeta)> {
    let Ok(MusicUri::Recording { mbid }) = MusicUri::parse(uri.trim()) else {
        return None;
    };
    let mbid_str = mbid.to_string().to_lowercase();
    let rec_url = recording_uri(&mbid_str);
    // 1. Local phone song carrying this recording MBID
    let songs = p.songs.list();
    if let Some(s) = songs
        .iter()
        .find(|s| s.canonical.as_deref().is_some_and(|c| c == rec_url))
    {
        let mut isrcs = Vec::new();
        if let Some(i) = self::cached_song_isrc_or_tag(p, s) {
            isrcs.push(i);
        }
        let meta = CachedLinkMeta {
            title: Some(s.title.clone()),
            artist: (!s.artists.is_empty()).then(|| s.artists.join(", ")),
            album: s.album.clone(),
            album_id: s.album_id().map(|a| format!("lib-{a}")),
            image: s
                .cover
                .is_some()
                .then(|| s.album_id().map(|a| format!("/v1/library/albums/{a}/cover")))
                .flatten(),
            duration_ms: s.duration_ms.filter(|&d| d > 0),
        };
        if !isrcs.is_empty() {
            p.isrc_cache
                .save_recording_isrcs(&rec_url, &mbid_str, &isrcs, Some(&meta), false);
            return Some((isrcs, meta));
        }
    }

    // 2. Persisted cache (only skip MusicBrainz if full recording ISRCs were already fetched)
    let cached_isrcs = p.isrc_cache.isrcs_for_recording(&rec_url);
    let cached_entry = p.isrc_cache.entry(&rec_url);
    if p.isrc_cache.has_full_recording_isrcs(&rec_url)
        && !cached_isrcs.is_empty()
        && cached_entry.as_ref().is_some_and(|e| e.meta.title.is_some())
    {
        return Some((cached_isrcs, cached_entry.unwrap().meta));
    }
    if p.isrc_cache.is_no_isrc_checked(&rec_url) {
        return Some((Vec::new(), cached_entry.map(|e| e.meta).unwrap_or_default()));
    }

    // 3. Pinakes when public / shared
    let rem_pinakes = deadline.saturating_duration_since(tokio::time::Instant::now());
    if allow_pinakes && cached_isrcs.is_empty() && !rem_pinakes.is_zero() {
        let (_, base) = p.pinakes_snapshot();
        let pinakes_client = if base != pm_pubky::config::DEFAULT_PINAKES_BASE {
            super::suggested::pinakes_client_for_base(&base)
        } else {
            data::discovery()
                .map(|d| d.pinakes().clone())
                .or_else(|| super::suggested::pinakes_client_for_base(&base))
        };
        if let Some(pc) = pinakes_client {
            if let Ok(Ok(Some(card))) =
                tokio::time::timeout(rem_pinakes.min(Duration::from_secs(2)), pc.card_for_uri(&rec_url)).await
            {
                let meta = CachedLinkMeta {
                    title: card.name.clone(),
                    artist: card.artist.clone(),
                    album: card.album.clone(),
                    album_id: None,
                    image: card.image.clone(),
                    duration_ms: pm_pubky::song_identity::card_duration_ms(&card),
                };
                p.isrc_cache.save_card(&rec_url, &card, Some(&meta));
                let isrcs = p.isrc_cache.isrcs_for_recording(&rec_url);
                if !isrcs.is_empty() {
                    return Some((isrcs, meta));
                }
            }
        }
    }

    // 4. MusicBrainz `recording/<mbid>?inc=isrcs+artists+releases`
    let rem_mb = deadline.saturating_duration_since(tokio::time::Instant::now());
    if !rem_mb.is_zero() {
        if let Some(mb) = mb_client_for_links(p) {
            if let Ok(res) = tokio::time::timeout(rem_mb, mb.recording_by_mbid(mbid)).await {
                match res {
                    Ok(Some(rec)) => {
                        let isrcs: Vec<String> = rec.isrcs.iter().map(|i| i.as_str().to_string()).collect();
                        let artist_name = if rec.artists.is_empty() {
                            None
                        } else {
                            Some(
                                rec.artists
                                    .iter()
                                    .map(|(_, name)| name.as_str())
                                    .collect::<Vec<_>>()
                                    .join(", "),
                            )
                        };
                        let meta = CachedLinkMeta {
                            title: (!rec.title.is_empty()).then_some(rec.title),
                            artist: artist_name,
                            album: rec.releases.first().map(|(_, title)| title.clone()),
                            album_id: None,
                            image: None,
                            duration_ms: rec.length_ms.filter(|&d| d > 0),
                        };
                        p.isrc_cache
                            .save_recording_isrcs(&rec_url, &mbid_str, &isrcs, Some(&meta), true);
                        return Some((isrcs, meta));
                    }
                    Ok(None) => {
                        p.isrc_cache
                            .save_link_with(&rec_url, None, Some(&mbid_str), None, false, true);
                        return Some((Vec::new(), cached_entry.map(|e| e.meta).unwrap_or_default()));
                    }
                    Err(_) => {}
                }
            }
        }
    }

    if !cached_isrcs.is_empty() || cached_entry.is_some() {
        return Some((cached_isrcs, cached_entry.map(|e| e.meta).unwrap_or_default()));
    }
    None
}

fn cached_song_isrc_or_tag(p: &Phone, s: &super::songs::Song) -> Option<String> {
    p.isrc_cache.cached_song_isrc(s).or_else(|| {
        s.canonical
            .as_deref()
            .and_then(|c| match MusicUri::parse(c.trim()) {
                Ok(MusicUri::Isrc { isrc }) => Some(isrc.to_string()),
                _ => None,
            })
    })
}

/// Resolve ISRC(s) for any song URI (`recording/<mbid>`, `isrc/<ISRC>`, or service track link).
pub(crate) async fn resolve_uri_isrcs(
    p: &Arc<Phone>,
    uri: &str,
    allow_pinakes: bool,
    timeout: Duration,
) -> Vec<String> {
    match MusicUri::parse(uri.trim()) {
        Ok(MusicUri::Isrc { isrc }) => return vec![isrc.to_string()],
        Ok(MusicUri::Recording { .. }) => {
            return resolve_recording_info_bounded(p, uri, allow_pinakes, timeout)
                .await
                .map(|(isrcs, _)| isrcs)
                .unwrap_or_default();
        }
        _ => {}
    }
    if let Some(isrc) = p.isrc_cache.isrc_of(uri) {
        return vec![isrc];
    }
    if p.isrc_cache.is_no_isrc_checked(uri) {
        return Vec::new();
    }
    if let Some((svc, "track", sid)) = item::service_item_of_url(uri) {
        if matches!(svc, "tidal" | "qobuz") && p.is_source_active(svc) {
            if let Ok(Ok((it, isrc_opt))) =
                tokio::time::timeout(timeout, item::read_track_detail(p, svc, &sid)).await
            {
                let first = it.tracks.first();
                let clean_i = isrc_opt
                    .as_deref()
                    .and_then(pm_pubky::song_identity::validated_isrc);
                p.isrc_cache.save_link_with(
                    uri,
                    clean_i.as_deref(),
                    None,
                    Some(&CachedLinkMeta {
                        title: (!it.title.is_empty()).then(|| it.title.clone()),
                        artist: first.and_then(|t| t.artist.clone()).or(it.creator.clone()),
                        album: first.and_then(|t| t.album.clone()),
                        album_id: first
                            .and_then(|t| t.album_url.as_deref())
                            .map(item::page_id_of_url),
                        image: first.and_then(|t| t.image.clone()).or(it.image.clone()),
                        duration_ms: first.and_then(|t| t.duration_ms),
                    }),
                    false,
                    clean_i.is_none(),
                );
                if let Some(i) = clean_i {
                    return vec![i];
                }
            }
        }
    }
    if allow_pinakes {
        let (_, base) = p.pinakes_snapshot();
        let pinakes_client = if base != pm_pubky::config::DEFAULT_PINAKES_BASE {
            super::suggested::pinakes_client_for_base(&base)
        } else {
            data::discovery()
                .map(|d| d.pinakes().clone())
                .or_else(|| super::suggested::pinakes_client_for_base(&base))
        };
        if let Some(pc) = pinakes_client {
            if let Ok(Ok(Some(card))) =
                tokio::time::timeout(timeout.min(Duration::from_secs(2)), pc.card_for_uri(uri)).await
            {
                p.isrc_cache.save_card(
                    uri,
                    &card,
                    Some(&CachedLinkMeta {
                        title: card.name.clone(),
                        artist: card.artist.clone(),
                        album: card.album.clone(),
                        album_id: None,
                        image: card.image.clone(),
                        duration_ms: pm_pubky::song_identity::card_duration_ms(&card),
                    }),
                );
                let (keys, _) = pm_pubky::song_identity::card_keys(uri, Some(&card), &[], |_| Vec::new());
                if keys.isrcs.is_empty() {
                    p.isrc_cache.save_link_with(
                        uri,
                        None,
                        None,
                        None,
                        pm_pubky::song_identity::card_is_multi_recording(&card),
                        true,
                    );
                }
                return keys.isrcs;
            }
        }
    }
    Vec::new()
}

/// Outcome of resolving a song URI for saving under ADR 0001 on phone.
#[derive(Debug, Clone)]
pub(crate) struct ResolvedSaveTarget {
    pub url: String,
    pub pin: Option<pm_pubky::ItemSource>,
}

/// Resolve unique URIs concurrently within a shared batch deadline (`batch_budget`), keeping order.
pub(crate) async fn resolve_save_targets_bounded(
    p: &Arc<Phone>,
    uris: &[String],
    batch_budget: Duration,
) -> Vec<ResolvedSaveTarget> {
    use futures_util::StreamExt;
    const SAVE_WAIT: Duration = Duration::from_millis(1500);
    let batch_deadline = tokio::time::Instant::now() + batch_budget;
    let mut unique: Vec<String> = Vec::new();
    let mut index_of: HashMap<String, usize> = HashMap::new();
    let mut keys: Vec<String> = Vec::with_capacity(uris.len());
    for raw in uris {
        let t = raw.trim().to_string();
        if !index_of.contains_key(&t) {
            index_of.insert(t.clone(), unique.len());
            unique.push(t.clone());
        }
        keys.push(t);
    }
    let resolved_unique: Vec<ResolvedSaveTarget> = futures_util::stream::iter(unique)
        .map(|u| {
            let p = p.clone();
            async move {
                let d = (tokio::time::Instant::now() + SAVE_WAIT).min(batch_deadline);
                resolve_save_target_until(&p, &u, d).await
            }
        })
        .buffered(6)
        .collect()
        .await;
    keys.into_iter()
        .map(|k| resolved_unique[index_of[&k]].clone())
        .collect()
}

/// Resolve a song link to its ADR 0001 address (`recording/<mbid>`, else `isrc/<ISRC>`, else
/// normalized link) within a short wait (`SAVE_WAIT`), keeping ISRC next to MBID and preserving the
/// picked service track as a collection pin.
pub(crate) async fn resolve_save_target(p: &Arc<Phone>, raw: &str) -> ResolvedSaveTarget {
    resolve_save_target_until(p, raw, tokio::time::Instant::now() + Duration::from_millis(1500)).await
}

pub(crate) async fn resolve_save_target_until(
    p: &Arc<Phone>,
    raw: &str,
    deadline: tokio::time::Instant,
) -> ResolvedSaveTarget {
    let trimmed = raw.trim();
    if trimmed.is_empty() || pm_pubky::schemas::post_uri(trimmed).is_some() {
        return ResolvedSaveTarget {
            url: trimmed.to_string(),
            pin: None,
        };
    }
    let normalized = pm_sources::pages::page_of_queue_uri(trimmed).unwrap_or_else(|| trimmed.to_string());
    let Ok(mu) = MusicUri::parse(&normalized) else {
        return ResolvedSaveTarget {
            url: normalized,
            pin: None,
        };
    };

    match mu {
        MusicUri::Recording { .. } => {
            let rec_url = mu.to_url();
            if p.isrc_cache.isrcs_for_recording(&rec_url).is_empty()
                && !p.isrc_cache.is_no_isrc_checked(&rec_url)
            {
                let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
                if !rem.is_zero() {
                    let _ = resolve_recording_info_bounded(p, &rec_url, false, rem).await;
                }
            }
            ResolvedSaveTarget {
                url: rec_url,
                pin: None,
            }
        }
        MusicUri::Isrc { ref isrc } => {
            let code_str = isrc.to_string();
            let mut recs = if p.isrc_cache.has_recs(&code_str) {
                p.isrc_cache.recs_of(&code_str)
            } else {
                Vec::new()
            };
            if recs.is_empty() && !p.isrc_cache.has_recs(&code_str) {
                if let Some(mb) = mb_client_for_links(p) {
                    let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
                    if !rem.is_zero() {
                        if let Ok(Ok(found)) = tokio::time::timeout(rem, mb.recordings_by_isrc(isrc)).await {
                            let strs: Vec<String> =
                                found.into_iter().map(|m| m.to_string().to_lowercase()).collect();
                            p.isrc_cache.save_isrc_recs(&code_str, &strs);
                            recs = strs;
                        }
                    }
                }
            }
            if recs.len() == 1 && !pm_pubky::song_identity::is_multi_recording(&recs) {
                let mbid = &recs[0];
                let rec_url = recording_uri(mbid);
                p.isrc_cache.save_recording_isrcs(
                    &rec_url,
                    mbid,
                    std::slice::from_ref(&code_str),
                    None,
                    false,
                );
                ResolvedSaveTarget {
                    url: rec_url,
                    pin: None,
                }
            } else {
                ResolvedSaveTarget {
                    url: mu.to_url(),
                    pin: None,
                }
            }
        }
        MusicUri::Service(ref link) if link.kind == pm_model::ServiceLinkKind::Track => {
            let svc_url = mu.to_url();
            let svc = link.service.label().to_string();
            let sid = link.id.clone().unwrap_or_default();

            let mut cached = p.isrc_cache.entry(&svc_url);
            let need_fetch = cached.as_ref().is_none_or(|e| e.isrc.is_none())
                && !p.isrc_cache.is_no_isrc_checked(&svc_url)
                && !sid.is_empty()
                && matches!(svc.as_str(), "tidal" | "qobuz")
                && p.is_source_active(&svc);

            if need_fetch {
                let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
                if !rem.is_zero() {
                    if let Ok(Ok((it, isrc_opt))) =
                        tokio::time::timeout(rem, item::read_track_detail(p, &svc, &sid)).await
                    {
                        let first = it.tracks.first();
                        let clean_i = isrc_opt
                            .as_deref()
                            .and_then(pm_pubky::song_identity::validated_isrc);
                        let meta = CachedLinkMeta {
                            title: (!it.title.is_empty()).then(|| it.title.clone()),
                            artist: first.and_then(|t| t.artist.clone()).or(it.creator.clone()),
                            album: first.and_then(|t| t.album.clone()),
                            album_id: first
                                .and_then(|t| t.album_url.as_deref())
                                .map(item::page_id_of_url),
                            image: first.and_then(|t| t.image.clone()).or(it.image.clone()),
                            duration_ms: first.and_then(|t| t.duration_ms),
                        };
                        p.isrc_cache.save_link_with(
                            &svc_url,
                            clean_i.as_deref(),
                            None,
                            Some(&meta),
                            false,
                            clean_i.is_none(),
                        );
                        cached = p.isrc_cache.entry(&svc_url);
                    }
                }
            }

            if let Some(entry) = cached.as_ref() {
                if !entry.ambiguous {
                    if let Some(mbid) = entry.mbid.as_ref() {
                        let rec_url = recording_uri(mbid);
                        if let Some(i) = entry.isrc.as_ref() {
                            p.isrc_cache.save_recording_isrcs(
                                &rec_url,
                                mbid,
                                std::slice::from_ref(i),
                                Some(&entry.meta),
                                false,
                            );
                        }
                        return ResolvedSaveTarget {
                            url: rec_url,
                            pin: Some(pm_pubky::ItemSource {
                                service: svc,
                                uri: Some(svc_url),
                            }),
                        };
                    }
                }
                if let Some(isrc) = entry.isrc.clone() {
                    let mut recs = if p.isrc_cache.has_recs(&isrc) {
                        p.isrc_cache.recs_of(&isrc)
                    } else {
                        Vec::new()
                    };
                    if !p.isrc_cache.has_recs(&isrc) && !entry.ambiguous {
                        if let (Some(mb), Ok(code)) = (mb_client_for_links(p), Isrc::parse(&isrc)) {
                            let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
                            if !rem.is_zero() {
                                if let Ok(Ok(found)) =
                                    tokio::time::timeout(rem, mb.recordings_by_isrc(&code)).await
                                {
                                    let strs: Vec<String> =
                                        found.into_iter().map(|m| m.to_string().to_lowercase()).collect();
                                    p.isrc_cache.save_isrc_recs(&isrc, &strs);
                                    recs = strs;
                                }
                            }
                        }
                    }
                    let canonical = if recs.len() == 1
                        && !pm_pubky::song_identity::is_multi_recording(&recs)
                        && !entry.ambiguous
                    {
                        let mbid = &recs[0];
                        let rec_url = recording_uri(mbid);
                        p.isrc_cache.save_recording_isrcs(
                            &rec_url,
                            mbid,
                            std::slice::from_ref(&isrc),
                            Some(&entry.meta),
                            false,
                        );
                        p.isrc_cache.save_link(&svc_url, Some(&isrc), Some(mbid), None);
                        rec_url
                    } else {
                        let isrc_url = format!("https://musicbrainz.org/isrc/{isrc}");
                        p.isrc_cache
                            .save_link(&isrc_url, Some(&isrc), None, Some(&entry.meta));
                        isrc_url
                    };
                    return ResolvedSaveTarget {
                        url: canonical,
                        pin: Some(pm_pubky::ItemSource {
                            service: svc,
                            uri: Some(svc_url),
                        }),
                    };
                }
            }

            ResolvedSaveTarget {
                url: svc_url,
                pin: None,
            }
        }
        other => ResolvedSaveTarget {
            url: other.to_url(),
            pin: None,
        },
    }
}

/// Canonical [`SongKeys`] for any link on phone using persisted `isrc-cache.json`,
/// optional Pinakes card, and local suggested-tags caches (respecting multi-recording ISRCs).
pub(crate) fn keys_for_uri(
    p: &Phone,
    l: LocalSnapshot<'_>,
    uri: &str,
    card: Option<&pm_pubky::pinakes::Card>,
) -> pm_pubky::song_identity::SongKeys {
    let cached = (!p.isrc_cache.is_unreadable())
        .then(|| p.isrc_cache.entry(uri))
        .flatten();
    let mut extra_isrcs: Vec<String> = Vec::new();
    if let Some(i) = cached
        .as_ref()
        .and_then(|e| e.isrc.as_deref())
        .and_then(validated_isrc)
    {
        extra_isrcs.push(i);
    }
    if let Some(i) = l.ready().and_then(|loc| local_isrc(loc, uri)) {
        push_isrc_str(&mut extra_isrcs, &i);
    }
    if let Some(i) = p
        .names
        .get(&super::describe::cache_key(uri))
        .or_else(|| p.names.get(uri))
        .and_then(|c| c.isrc)
        .and_then(|s| validated_isrc(&s))
    {
        push_isrc_str(&mut extra_isrcs, &i);
    }
    let recs_of = |i: &str| p.isrc_cache.recs_of_in(l, i);
    let (mut keys, multi) = pm_pubky::song_identity::card_keys(uri, card, &extra_isrcs, recs_of);
    let parsed_uri = MusicUri::parse(uri.trim()).ok();
    let is_isrc_uri = matches!(parsed_uri, Some(MusicUri::Isrc { .. }));
    let is_concrete_svc = !matches!(
        parsed_uri,
        Some(MusicUri::Recording { .. } | MusicUri::Isrc { .. })
    );
    let isrc_uri_ambig = match &parsed_uri {
        Some(MusicUri::Isrc { isrc }) => p.isrc_cache.is_ambiguous_isrc_in(l, isrc.as_str()),
        _ => false,
    };
    let card_multi = card.is_some_and(pm_pubky::song_identity::card_is_multi_recording);
    let cache_ambig = cached.as_ref().is_some_and(|e| e.ambiguous);
    if keys.recording.is_none() && !cache_ambig && !p.isrc_cache.is_unreadable() {
        let mbid = cached
            .as_ref()
            .filter(|_| is_concrete_svc || (!is_isrc_uri && !card_multi && !multi))
            .and_then(|e| e.mbid.as_deref())
            .and_then(norm_mbid);
        if let Some(m) = mbid {
            keys.recording = Some(m);
        }
    }
    if keys.recording.is_none()
        && !isrc_uri_ambig
        && !multi
        && !card_multi
        && !cache_ambig
        && !l.is_unreadable()
        && !p.isrc_cache.is_unreadable()
    {
        for i in &keys.isrcs.clone() {
            keys.set_unambiguous_recordings(&p.isrc_cache.recs_of_in(l, i));
            if keys.recording.is_some() {
                break;
            }
        }
        if keys.recording.is_none() {
            if let Some(loc) = l.ready() {
                let norm_u = IsrcCache::norm_key(uri);
                if let Some(ids) = ids_of(loc, uri).or_else(|| ids_of(loc, &norm_u)) {
                    keys.set_unambiguous_recordings(&ids.recordings);
                }
            }
        }
    }
    keys
}

/// Every address the person's own tags on the song behind `uri` can be kept under, from what this
/// phone has saved already (no request).
pub(crate) fn addresses_of(p: &Phone, l: &data::Local, uri: &str) -> SongAddresses {
    let is_song = match MusicUri::parse(uri.trim()) {
        Ok(MusicUri::Recording { .. } | MusicUri::Isrc { .. }) => true,
        Ok(MusicUri::Service(s)) => s.kind == pm_model::ServiceLinkKind::Track,
        _ => false,
    };
    if !is_song {
        return SongAddresses::only(uri);
    }
    let snap = LocalSnapshot::Ready(l);
    let keys = keys_for_uri(p, snap, uri, None);
    let mut isrcs = keys.isrcs;
    isrcs.extend(p.isrc_cache.isrcs_for_recording(uri));
    // (a file's own ISRC, for a song of this phone)
    let here = p.songs.list();
    let same = here.iter().filter(|s| {
        s.canonical
            .as_deref()
            .is_some_and(|c| norm_uri(c) == norm_uri(uri))
    });
    isrcs.extend(same.filter_map(|s| p.isrc_cache.cached_song_isrc(s)));
    let mut a = SongAddresses::of_song(uri, keys.recording.as_deref(), &isrcs, |i| {
        (!p.isrc_cache.is_ambiguous_isrc_in(snap, i)).then(|| {
            let mut recs = p.isrc_cache.recs_of_in(snap, i);
            recs.extend(p.isrc_cache.recordings_with(i));
            recs
        })
    });
    p.isrc_cache.add_links_to(&mut a);
    for (link, known) in &l.suggested_song_isrc {
        a.add_link(
            link,
            p.isrc_cache.entry(link).and_then(|e| e.mbid).as_deref(),
            known.isrc.as_deref(),
        );
    }
    a
}

/// Build compatible `also_on` URLs and safe non-chaining [`SongKeys`] for a Pinakes song card,
/// blocking unproven `also_on` links and ambiguous ISRCs when the card names multiple
/// recordings or carries an ambiguous ISRC.
pub(crate) fn card_compat<'a>(
    p: &Phone,
    snap: LocalSnapshot<'_>,
    c: &'a pm_pubky::pinakes::Card,
) -> (pm_pubky::song_identity::SongKeys, Vec<&'a str>) {
    let mut card_keys = keys_for_uri(p, snap, &c.uri, Some(c));
    let mut all_isrcs = card_keys.isrcs.clone();
    if let Some(raw) = c
        .extra
        .get("facts")
        .and_then(|f| f.get("isrc"))
        .and_then(|v| v.as_str())
    {
        for i in pm_pubky::song_identity::isrcs_from_raw(raw) {
            if !all_isrcs.contains(&i) {
                all_isrcs.push(i);
            }
        }
    }
    let multi_rec = card_has_multiple_recordings(c, card_keys.recording.as_deref());
    let has_ambig_isrc = all_isrcs
        .iter()
        .any(|i| p.isrc_cache.is_ambiguous_isrc_in(snap, i));
    let card_multi = multi_rec || has_ambig_isrc;
    if card_multi {
        let primary_rec = match MusicUri::parse(c.uri.trim()) {
            Ok(MusicUri::Recording { mbid }) => norm_mbid(&mbid.to_string()),
            _ if !multi_rec => card_keys.recording.clone(),
            _ => None,
        };
        let compat_also_on: Vec<&str> = match primary_rec.as_deref() {
            None => Vec::new(),
            Some(want) => {
                let want_mbid = norm_mbid(want);
                c.also_on
                    .iter()
                    .map(|a| a.uri.as_str())
                    .filter(|u| {
                        let proven = match MusicUri::parse(u.trim()) {
                            Ok(MusicUri::Recording { mbid }) => {
                                want_mbid.is_some() && norm_mbid(&mbid.to_string()) == want_mbid
                            }
                            _ => p
                                .isrc_cache
                                .entry(u)
                                .filter(|e| !e.ambiguous)
                                .and_then(|e| e.mbid.as_deref().and_then(norm_mbid))
                                .is_some_and(|got| Some(got) == want_mbid),
                        };
                        proven && uri_compatible_with_recording(p, snap, u, Some(want))
                    })
                    .collect()
            }
        };
        let mut safe_keys = pm_pubky::song_identity::SongKeys::default();
        safe_keys.add_url(&c.uri);
        for u in &compat_also_on {
            safe_keys.add_url(u);
        }
        safe_keys.recording = primary_rec;
        safe_keys.isrcs.clear();
        return (safe_keys, compat_also_on);
    }

    let compat_also_on: Vec<&str> = c
        .also_on
        .iter()
        .map(|a| a.uri.as_str())
        .filter(|u| uri_compatible_with_recording(p, snap, u, card_keys.recording.as_deref()))
        .collect();
    if compat_also_on.len() != c.also_on.len() {
        let mut safe_keys = pm_pubky::song_identity::SongKeys::default();
        safe_keys.add_url(&c.uri);
        for u in &compat_also_on {
            safe_keys.add_url(u);
        }
        safe_keys.recording = card_keys.recording;
        safe_keys.isrcs = card_keys.isrcs;
        card_keys = safe_keys;
    }
    (card_keys, compat_also_on)
}

/// Whether `c` (and optional `extra_rec`) names multiple distinct MusicBrainz recordings.
pub(crate) fn card_has_multiple_recordings(c: &pm_pubky::pinakes::Card, extra_rec: Option<&str>) -> bool {
    let mut all_recs = pm_pubky::song_identity::card_recordings(c);
    if let Some(rec) = extra_rec {
        all_recs.push(rec.to_string());
    }
    for u in std::iter::once(c.uri.as_str()).chain(c.also_on.iter().map(|a| a.uri.as_str())) {
        if let Ok(MusicUri::Recording { mbid }) = MusicUri::parse(u.trim()) {
            all_recs.push(mbid.to_string());
        }
    }
    pm_pubky::song_identity::card_is_multi_recording(c)
        || pm_pubky::song_identity::is_multi_recording(&all_recs)
}

/// Normalize a music URL for local matching while preserving path and query case
/// (such as case-sensitive Spotify track IDs or YouTube video IDs).
pub(crate) fn norm_uri(u: &str) -> String {
    pm_pubky::smart_rules::norm_uri(u)
}

fn is_case_insensitive_uri(k: &str) -> bool {
    let Ok(mu) = MusicUri::parse(k.trim()) else {
        return false;
    };
    match mu {
        MusicUri::Recording { .. }
        | MusicUri::Release { .. }
        | MusicUri::ReleaseGroup { .. }
        | MusicUri::Artist { .. }
        | MusicUri::Isrc { .. } => true,
        MusicUri::Service(l) => {
            l.id.as_deref()
                .is_some_and(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
        }
    }
}

fn has_uppercase_path_or_query(k: &str) -> bool {
    if let Ok(parsed) = url::Url::parse(k) {
        return parsed.path().bytes().any(|b| b.is_ascii_uppercase())
            || parsed
                .query()
                .is_some_and(|q| q.bytes().any(|b| b.is_ascii_uppercase()));
    }
    k.bytes().any(|b| b.is_ascii_uppercase())
}

/// Group local library songs by their case-preserving normalized canonical URL.
pub(crate) fn songs_by_canonical_url(
    all: &[super::songs::Song],
) -> HashMap<String, Vec<&super::songs::Song>> {
    let mut map: HashMap<String, Vec<&super::songs::Song>> = HashMap::new();
    for s in all {
        if let Some(u) = s.canonical.as_ref() {
            map.entry(norm_uri(u)).or_default().push(s);
        }
    }
    map
}

/// Return the sole local song matching `u` by canonical URL, or `None` when ambiguous/missing.
pub(crate) fn unique_song_by_url<'a>(
    by_url: &HashMap<String, Vec<&'a super::songs::Song>>,
    u: &str,
) -> Option<&'a super::songs::Song> {
    let list = by_url.get(&norm_uri(u))?;
    (list.len() == 1).then_some(list[0])
}

/// Return card URLs safe to match against local songs, excluding `c.uri` when it is an
/// ISRC URL whose `card_compat` check cleared ISRCs (ambiguous ISRC or multi-recording card).
pub(crate) fn card_local_match_urls<'a>(
    c: &'a pm_pubky::pinakes::Card,
    card_keys: &pm_pubky::song_identity::SongKeys,
    compat_also_on: &[&'a str],
) -> Vec<&'a str> {
    let primary_is_unsafe_isrc =
        matches!(MusicUri::parse(c.uri.trim()), Ok(MusicUri::Isrc { .. })) && card_keys.isrcs.is_empty();
    let mut out = Vec::with_capacity(1 + compat_also_on.len());
    if !primary_is_unsafe_isrc {
        out.push(c.uri.as_str());
    }
    out.extend_from_slice(compat_also_on);
    out
}

/// Return whether local song `s` can safely match card `c` via `matched_url` without
/// joining conflicting recording MBIDs or ambiguous ISRCs.
pub(crate) fn song_matches_card_url(
    p: &Phone,
    local: LocalSnapshot<'_>,
    s: &super::songs::Song,
    c: &pm_pubky::pinakes::Card,
    card_keys: &pm_pubky::song_identity::SongKeys,
    matched_url: &str,
) -> bool {
    let song_keys = keys_for_song(p, s);
    let song_uris: Vec<String> = s.canonical.iter().cloned().collect();
    let card_uris = [c.uri.clone()];
    let shared_key = match MusicUri::parse(matched_url.trim()) {
        Ok(MusicUri::Isrc { isrc }) => format!("isrc:{isrc}"),
        _ => norm_uri(matched_url),
    };
    keys_can_join(
        p,
        local,
        card_keys.recording.as_deref(),
        &card_uris,
        song_keys.recording.as_deref(),
        &song_uris,
        &shared_key,
    )
}

/// Return whether `uri` is a bare `isrc/` URL whose ISRC is ambiguous in `local` or `isrc_cache`
/// (including when either is unreadable).
pub(crate) fn is_ambiguous_isrc_uri(p: &Phone, local: LocalSnapshot<'_>, uri: &str) -> bool {
    matches!(
        MusicUri::parse(uri.trim()),
        Ok(MusicUri::Isrc { ref isrc }) if p.isrc_cache.is_ambiguous_isrc_in(local, isrc.as_str())
    )
}

/// Return whether precomputed local song keys match precomputed URI keys safely without joining
/// across conflicting recordings or ambiguous ISRCs.
pub(crate) fn song_keys_match_uri_keys(
    p: &Phone,
    local: LocalSnapshot<'_>,
    s: &super::songs::Song,
    song_keys: &pm_pubky::song_identity::SongKeys,
    uri: &str,
    uri_keys: &pm_pubky::song_identity::SongKeys,
) -> bool {
    let uri_strs = uri_keys.to_strings();
    if uri_strs.is_empty() {
        return false;
    }
    let song_uris: Vec<String> = s.canonical.iter().cloned().collect();
    let target_uris = [uri.to_string()];
    song_keys.to_strings().iter().any(|k| {
        uri_strs.contains(k)
            && keys_can_join(
                p,
                local,
                song_keys.recording.as_deref(),
                &song_uris,
                uri_keys.recording.as_deref(),
                &target_uris,
                k,
            )
    })
}

/// Return whether a local library song `s` matches `uri` safely without joining across
/// conflicting recordings or ambiguous ISRCs.
pub(crate) fn local_song_matches_uri(
    p: &Phone,
    local: LocalSnapshot<'_>,
    s: &super::songs::Song,
    uri: &str,
) -> bool {
    let song_keys = keys_for_song(p, s);
    let uri_keys = keys_for_uri(p, local, uri, None);
    song_keys_match_uri_keys(p, local, s, &song_keys, uri, &uri_keys)
}

/// Return whether `uri` may supply metadata or direct playback for a song backed by `recording`.
pub(crate) fn uri_compatible_with_recording(
    p: &Phone,
    local: LocalSnapshot<'_>,
    uri: &str,
    recording: Option<&str>,
) -> bool {
    let want_rec = recording.and_then(norm_mbid);
    if recording.is_some() && want_rec.is_none() {
        return false;
    }
    match MusicUri::parse(uri.trim()) {
        Ok(MusicUri::Isrc { isrc }) => {
            if local.is_unreadable()
                || p.isrc_cache.is_unreadable()
                || p.isrc_cache.is_ambiguous_isrc_in(local, isrc.as_str())
            {
                return false;
            }
            let Some(ref want) = want_rec else {
                return true;
            };
            let recs = p.isrc_cache.recs_of_in(local, isrc.as_str());
            let exact = recs.len() == 1 && norm_mbid(&recs[0]).as_deref() == Some(want.as_str());
            let entry_rec = p
                .isrc_cache
                .entry(uri)
                .filter(|e| !e.ambiguous)
                .and_then(|e| e.mbid)
                .and_then(|m| norm_mbid(&m));
            exact || entry_rec.as_deref() == Some(want.as_str())
        }
        Ok(MusicUri::Recording { mbid }) => want_rec
            .as_ref()
            .is_none_or(|want| norm_mbid(&mbid.to_string()).as_deref() == Some(want.as_str())),
        _ => {
            let Some(ref want) = want_rec else {
                return true;
            };
            if p.isrc_cache.is_unreadable() {
                return false;
            }
            let entry = p.isrc_cache.entry(uri);
            if let Some(got) = entry.as_ref().and_then(|e| e.mbid.as_deref()).and_then(norm_mbid) {
                if &got != want {
                    return false;
                }
                if entry.as_ref().is_some_and(|e| !e.ambiguous) {
                    return true;
                }
            }
            if local.is_unreadable() || entry.as_ref().is_some_and(|e| e.ambiguous) {
                return false;
            }
            let isrc = entry
                .as_ref()
                .and_then(|e| e.isrc.clone())
                .or_else(|| local.ready().and_then(|loc| local_isrc(loc, uri)))
                .or_else(|| p.names.get(&super::describe::cache_key(uri)).and_then(|c| c.isrc));
            if let Some(ref code) = isrc {
                if p.isrc_cache.is_ambiguous_isrc_in(local, code) {
                    return false;
                }
                if !rec_allowed(&p.isrc_cache.recs_of_in(local, code), want) {
                    return false;
                }
            }
            true
        }
    }
}

/// Return whether two song entries sharing `shared_key` may merge into one group.
/// Blocks conflicting recordings and prevents an ambiguous ISRC from bridging an unmapped
/// service track or bare `isrc/` address with a recording-backed or separate-kind entry.
pub(crate) fn keys_can_join(
    p: &Phone,
    local: LocalSnapshot<'_>,
    existing_rec: Option<&str>,
    existing_uris: &[String],
    incoming_rec: Option<&str>,
    incoming_uris: &[String],
    shared_key: &str,
) -> bool {
    let rec_ok = match (existing_rec, incoming_rec) {
        (Some(x), Some(y)) => x == y,
        _ => true,
    };
    if !rec_ok {
        return false;
    }
    let ambig_isrc = shared_key.strip_prefix("isrc:").map(str::to_string).or_else(|| {
        let raw = shared_key.strip_prefix("url:")?;
        match MusicUri::parse(raw.trim()) {
            Ok(MusicUri::Isrc { isrc }) => Some(isrc.to_string()),
            _ => None,
        }
    });
    if let Some(isrc) = ambig_isrc {
        if p.isrc_cache.is_ambiguous_isrc_in(local, &isrc) {
            if existing_rec.is_some() != incoming_rec.is_some() {
                return false;
            }
            let is_isrc_only = |uris: &[String]| {
                !uris.is_empty()
                    && uris
                        .iter()
                        .all(|u| matches!(MusicUri::parse(u.trim()), Ok(MusicUri::Isrc { .. })))
            };
            if is_isrc_only(existing_uris) != is_isrc_only(incoming_uris) {
                return false;
            }
        }
    }
    true
}

/// Build exact non-chaining [`SongKeys`] for a local phone [`super::songs::Song`].
pub(crate) fn keys_for_song(p: &Phone, s: &super::songs::Song) -> pm_pubky::song_identity::SongKeys {
    let mut keys = pm_pubky::song_identity::SongKeys::default();
    if let Some(can) = s.canonical.as_deref() {
        keys.add_url(can);
    }
    if let Some(isrc) = p.isrc_cache.cached_song_isrc(s) {
        keys.add_isrc(&isrc);
    }
    keys
}

/// Queue non-blocking audio-tag probes off request threads for local phone songs missing a cached ISRC.
pub(crate) fn schedule_song_probes(p: &Arc<Phone>, songs: Vec<super::songs::Song>) -> bool {
    let mut work = Vec::new();
    let mut any_inflight = false;
    for s in songs {
        if !p.isrc_cache.song_needs_probe(&s) {
            continue;
        }
        let pk = format!("songprobe:{}", s.id);
        let inflight = link_inflight()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(&pk);
        if inflight {
            any_inflight = true;
            continue;
        }
        if can_try_link(&pk) {
            work.push((pk, s));
            if work.len() >= LINK_WAVE_LIMIT {
                break;
            }
        }
    }
    if work.is_empty() {
        return any_inflight;
    }
    let p = p.clone();
    tokio::task::spawn_blocking(move || {
        for (pk, s) in work {
            let path = p.songs.path_of(&s);
            let probe_res = pm_library::tags::probe_and_read(&path);
            let readable_ok = probe_res.is_ok();
            let found = probe_res
                .ok()
                .and_then(|(_, tags)| tags.isrc.map(|i| i.to_string()))
                .and_then(|raw| pm_pubky::song_identity::validated_isrc(&raw));
            // Only cache a 7-day negative entry after actually reading the file; missing or
            // unreadable files use the short retry cooldown on `finish_link`.
            if readable_ok {
                p.isrc_cache.record_song_probe(s.id, found);
            }
            finish_link(&pk, readable_ok);
        }
    });
    true
}

fn mb_client_for_links(p: &Phone) -> Option<MusicBrainzClient> {
    let base = p.mb_base.read().unwrap_or_else(|e| e.into_inner()).clone();
    #[cfg(any(test, feature = "test-hooks"))]
    let interval = if base.starts_with("http://127.0.0.1") || base.starts_with("http://localhost") {
        Duration::from_millis(0)
    } else {
        Duration::from_millis(1100)
    };
    #[cfg(not(any(test, feature = "test-hooks")))]
    let interval = {
        let _ = &base;
        Duration::from_millis(1100)
    };
    musicbrainz(p, interval)
}

fn link_inflight() -> &'static std::sync::Mutex<HashSet<String>> {
    static SET: std::sync::OnceLock<std::sync::Mutex<HashSet<String>>> = std::sync::OnceLock::new();
    SET.get_or_init(Default::default)
}

fn link_cooldown() -> &'static std::sync::Mutex<HashMap<String, std::time::Instant>> {
    static MAP: std::sync::OnceLock<std::sync::Mutex<HashMap<String, std::time::Instant>>> =
        std::sync::OnceLock::new();
    MAP.get_or_init(Default::default)
}

fn can_try_link(k: &str) -> bool {
    let mut cd = link_cooldown().lock().unwrap_or_else(|e| e.into_inner());
    cd.retain(|_, until| *until > std::time::Instant::now());
    if cd.contains_key(k) {
        return false;
    }
    link_inflight()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(k.to_string())
}

fn finish_link(k: &str, ok: bool) {
    link_inflight()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(k);
    if !ok {
        link_cooldown()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(k.to_string(), std::time::Instant::now() + LINK_RETRY_COOLDOWN);
    }
}

/// Queue a non-blocking background wave to learn missing ISRCs (from signed-in TIDAL/Qobuz or
/// Pinakes) and MusicBrainz ISRC recording lists for phone `uris`.
pub(crate) fn schedule_links(p: &Arc<Phone>, uris: Vec<String>, allow_pinakes_lookup: bool) -> bool {
    let mut need_link: Vec<String> = Vec::new();
    let mut need_mb_isrc: Vec<String> = Vec::new();
    let mut seen_link: HashSet<String> = HashSet::new();
    let mut seen_isrc: HashSet<String> = HashSet::new();
    let mut any_inflight = false;
    let mb_active = mb_client_for_links(p).is_some();
    #[cfg(any(test, feature = "test-hooks"))]
    let pinakes_configured = {
        let (_, mem_base) = p.pinakes_snapshot();
        mem_base != pm_pubky::config::DEFAULT_PINAKES_BASE || data::has_discovery_override()
    };
    #[cfg(not(any(test, feature = "test-hooks")))]
    let pinakes_configured = true;
    let allow_pinakes = allow_pinakes_lookup && pinakes_configured;
    let disc = if allow_pinakes {
        data::discovery().or_else(|| {
            let (_, mem_base) = p.pinakes_snapshot();
            let mut cfg = data::pubky_config();
            cfg.pinakes_base = mem_base;
            let pin = pm_pubky::PinakesClient::with_user_agent(
                &cfg.pinakes_base,
                &pm_sources::lyrics::phone_user_agent(),
            )
            .ok()?;
            let nex = pm_pubky::NexusClient::new(&cfg).ok()?;
            Some(Arc::new(pm_pubky::Discovery::new(pin, nex)))
        })
    } else {
        None
    };

    let tidal_on = tidal::streams(p);
    let qobuz_on = qobuz::streams(p);

    {
        let inf = link_inflight().lock().unwrap_or_else(|e| e.into_inner());
        let cd = link_cooldown().lock().unwrap_or_else(|e| e.into_inner());
        for raw in uris {
            let norm = IsrcCache::norm_key(&raw);
            if norm.is_empty() || !seen_link.insert(norm.clone()) {
                continue;
            }
            if inf.contains(&norm) {
                any_inflight = true;
                continue;
            }
            if let Some(isrc) = p.isrc_cache.isrc_of(&raw) {
                if mb_active && !p.isrc_cache.has_recs(&isrc) {
                    let mk = format!("mb:{isrc}");
                    if inf.contains(&mk) {
                        any_inflight = true;
                    } else if seen_isrc.insert(isrc.clone())
                        && !cd.get(&mk).is_some_and(|t| *t > std::time::Instant::now())
                    {
                        need_mb_isrc.push(isrc);
                    }
                }
                continue;
            }
            if p.isrc_cache.is_no_isrc_checked(&raw) {
                continue;
            }
            let svc_ready = item::service_item_of_url(&raw).is_some_and(|(svc, kind, _)| {
                kind == "track" && ((svc == "tidal" && tidal_on) || (svc == "qobuz" && qobuz_on))
            });
            let pinakes_ready = allow_pinakes && disc.is_some();
            if (svc_ready || pinakes_ready) && !cd.get(&norm).is_some_and(|t| *t > std::time::Instant::now())
            {
                need_link.push(raw);
            }
        }
    }

    if need_link.is_empty() && need_mb_isrc.is_empty() {
        return any_inflight;
    }

    let wave_links: Vec<String> = need_link.into_iter().take(LINK_WAVE_LIMIT).collect();
    let wave_isrcs: Vec<String> = need_mb_isrc.into_iter().take(LINK_WAVE_LIMIT).collect();
    let mut work_links = Vec::new();
    for raw in &wave_links {
        let k = IsrcCache::norm_key(raw);
        if can_try_link(&k) {
            work_links.push((raw.clone(), k));
        }
    }
    let mut mb_work = Vec::new();
    for i in &wave_isrcs {
        let mk = format!("mb:{i}");
        if can_try_link(&mk) {
            mb_work.push(i.clone());
        }
    }
    if work_links.is_empty() && mb_work.is_empty() {
        if any_inflight {
            return true;
        }
        let inf = link_inflight().lock().unwrap_or_else(|e| e.into_inner());
        return wave_links
            .iter()
            .any(|raw| inf.contains(&IsrcCache::norm_key(raw)))
            || wave_isrcs.iter().any(|i| inf.contains(&format!("mb:{i}")));
    }

    let p = p.clone();
    tokio::spawn(async move {
        use futures_util::stream::{self, StreamExt};

        let learned_isrcs: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
        let p_ref = &p;
        let disc_ref = &disc;
        let isrcs_ref = &learned_isrcs;

        stream::iter(work_links)
            .for_each_concurrent(LINK_CONCURRENCY, |(raw, k)| async move {
                let mut ok = false;
                let mut found_isrc: Option<String> = None;
                let mut found_card: Option<pm_pubky::pinakes::Card> = None;
                let mut found_meta: Option<CachedLinkMeta> = None;

                if let Some((svc, kind, sid)) = item::service_item_of_url(&raw) {
                    if kind == "track" {
                        if let Ok(Ok((detail, isrc))) = tokio::time::timeout(
                            LINK_FETCH_TIMEOUT,
                            item::read_track_detail(p_ref, svc, &sid),
                        )
                        .await
                        {
                            ok = true;
                            found_isrc = isrc.as_deref().and_then(pm_pubky::song_identity::validated_isrc);
                            let first = detail.tracks.first();
                            let album = first.and_then(|t| t.album.clone());
                            let album_id = first
                                .and_then(|t| t.album_url.as_deref())
                                .map(super::item::page_id_of_url);
                            found_meta = Some(CachedLinkMeta {
                                title: Some(detail.title),
                                artist: first.and_then(|t| t.artist.clone()).or(detail.creator),
                                album,
                                album_id,
                                image: first.and_then(|t| t.image.clone()).or(detail.image),
                                duration_ms: first.and_then(|t| t.duration_ms),
                            });
                        }
                    }
                }

                if found_isrc.is_none() && allow_pinakes {
                    if let Some(d) = disc_ref {
                        if let Ok(Ok(Some(card))) =
                            tokio::time::timeout(LINK_FETCH_TIMEOUT, d.pinakes().card_for_uri(&raw)).await
                        {
                            ok = true;
                            if let Some(raw_i) = card.isrc.as_deref() {
                                found_isrc =
                                    pm_pubky::song_identity::isrcs_from_raw(raw_i).into_iter().next();
                            }
                            found_meta.get_or_insert_with(|| CachedLinkMeta {
                                title: card.name.clone(),
                                artist: card.artist.clone(),
                                album: card.album.clone(),
                                album_id: None,
                                image: card.image.clone(),
                                duration_ms: pm_pubky::song_identity::card_duration_ms(&card),
                            });
                            found_card = Some(card);
                        }
                    }
                }

                if let Some(i) = &found_isrc {
                    isrcs_ref
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .push(i.clone());
                }
                if ok {
                    if let Some(card) = found_card.as_ref() {
                        p_ref.isrc_cache.save_card(&raw, card, found_meta.as_ref());
                        if found_isrc.is_none() {
                            p_ref.isrc_cache.save_link_with(
                                &raw,
                                None,
                                None,
                                found_meta.as_ref(),
                                pm_pubky::song_identity::card_is_multi_recording(card),
                                true,
                            );
                        }
                    } else {
                        p_ref.isrc_cache.save_link_with(
                            &raw,
                            found_isrc.as_deref(),
                            None,
                            found_meta.as_ref(),
                            false,
                            found_isrc.is_none(),
                        );
                    }
                }
                finish_link(&k, ok);
            })
            .await;

        let mut all_isrcs = mb_work;
        for i in learned_isrcs.into_inner().unwrap_or_else(|e| e.into_inner()) {
            let mk = format!("mb:{i}");
            if !p.isrc_cache.has_recs(&i) && !all_isrcs.contains(&i) && can_try_link(&mk) {
                all_isrcs.push(i);
            }
        }

        if let Some(mb) = mb_client_for_links(&p) {
            let mb_ref = &mb;
            let p_ref = &p;
            stream::iter(all_isrcs)
                .for_each_concurrent(LINK_CONCURRENCY, |isrc| async move {
                    let mk = format!("mb:{isrc}");
                    let ok = if let Ok(code) = Isrc::parse(&isrc) {
                        match tokio::time::timeout(LINK_FETCH_TIMEOUT, mb_ref.recordings_by_isrc(&code)).await
                        {
                            Ok(Ok(recs)) => {
                                let strs: Vec<String> =
                                    recs.into_iter().map(|m| m.to_string().to_lowercase()).collect();
                                p_ref.isrc_cache.save_isrc_recs(&isrc, &strs);
                                true
                            }
                            _ => false,
                        }
                    } else {
                        true
                    };
                    finish_link(&mk, ok);
                })
                .await;
        } else {
            for i in all_isrcs {
                finish_link(&format!("mb:{i}"), true);
            }
        }
    });

    true
}

#[cfg(test)]
mod tests {
    use super::super::suggested;
    use super::*;
    use axum::extract::{Path, State};
    use axum::response::{IntoResponse, Response};
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use pm_pubky::config::DEFAULT_PINAKES_BASE;
    use serde_json::{json, Value};
    use std::sync::Mutex;

    const REC: &str = "11111111-1111-4111-8111-111111111111";
    const ART: &str = "22222222-2222-4222-8222-222222222222";
    const LINK: &str = "https://tidal.com/track/42";

    /// TIDAL, MusicBrainz and Pinakes in one stand-in, which notes what each was asked. Pinakes
    /// doesn't list its catalogues, has no card for the recording and labels for the artist.
    #[derive(Default)]
    struct World {
        tidal: Mutex<Vec<String>>,
        musicbrainz: Mutex<Vec<String>>,
        looked_up: Mutex<Vec<String>>,
        resolved: Mutex<Vec<String>>,
        /// MusicBrainz knows no ISRC
        unknown: bool,
        /// ... or three more recordings of it, and Pinakes has labels for the second
        several: bool,
        /// The phone, whose app leaves the screen at a resolve when `leaves` is set
        phone: std::sync::OnceLock<std::sync::Weak<Phone>>,
        leaves: std::sync::atomic::AtomicBool,
        /// ... or leaves it and is back at once when `blinks` is set
        blinks: std::sync::atomic::AtomicBool,
        /// How often `/v1/info` was asked: once a pass
        passes: std::sync::atomic::AtomicUsize,
        /// Whether `data.json` had an ISRC when MusicBrainz was asked
        saved_before: Mutex<Vec<bool>>,
    }

    impl World {
        fn phone(&self) -> Arc<Phone> {
            self.phone.get().unwrap().upgrade().unwrap()
        }
    }

    impl World {
        fn asked(&self) -> (usize, usize, usize) {
            let links = self.looked_up.lock().unwrap();
            (
                self.tidal.lock().unwrap().len(),
                self.musicbrainz.lock().unwrap().len(),
                links.iter().filter(|u| u.contains(REC)).count(),
            )
        }
    }

    async fn track(State(w): State<Arc<World>>, Path(id): Path<String>) -> Json<Value> {
        let isrc = match id.as_str() {
            "42" => "NL-ABC-12-34567".to_string(),
            id => format!("NLABC12{id:0>5}"),
        };
        w.tidal.lock().unwrap().push(id);
        // (the title is another artist's: nothing goes by it)
        Json(json!({ "id": 42, "title": "Bohemian Rhapsody", "isrc": isrc }))
    }

    async fn isrc(State(w): State<Arc<World>>, Path(isrc): Path<String>) -> Response {
        w.musicbrainz.lock().unwrap().push(isrc);
        let saved = data::load(&w.phone()).unwrap();
        let saved = !saved.suggested_song_isrc.is_empty() || !saved.suggested_isrc_ids.is_empty();
        w.saved_before.lock().unwrap().push(saved);
        if w.unknown {
            return StatusCode::NOT_FOUND.into_response();
        }
        let artist = json!({ "name": "Dr. X", "artist": { "id": ART, "name": "Dr. X" } });
        let mut ids = vec![REC.to_string()];
        if w.several {
            ids.extend((2..=4).map(|n| REC.replace("11111111-", &format!("1111111{n}-"))));
        }
        let recording = |id| json!({ "id": id, "artist-credit": [artist] });
        Json(json!({ "recordings": ids.iter().map(recording).collect::<Vec<_>>() })).into_response()
    }

    async fn lookup(State(w): State<Arc<World>>, Json(body): Json<Value>) -> Json<Vec<Value>> {
        let uris: Vec<String> = serde_json::from_value(body["uris"].clone()).unwrap();
        w.looked_up.lock().unwrap().extend(uris.iter().cloned());
        let known = pm_pubky::pinakes::WELL_KNOWN_LABELLED;
        let second = |u: &str| u.contains("11111112-");
        let labelled = |u: &String| u.contains(ART) || second(u) || known.contains(&u.as_str());
        let card = |u: String| {
            let labels: &[&str] = if second(&u) {
                &["acid"]
            } else {
                &["hard-techno", "dr-x", "gabber"]
            };
            json!({ "id": "c", "uri": u, "status": "ok", "labels": labels })
        };
        Json(uris.into_iter().filter(labelled).map(card).collect())
    }

    async fn resolve(State(w): State<Arc<World>>, Json(body): Json<Value>) -> StatusCode {
        let uri = body["uri"].as_str().unwrap().to_string();
        w.resolved.lock().unwrap().push(uri);
        if w.leaves.load(std::sync::atomic::Ordering::SeqCst) {
            w.phone().set_on_screen(false);
        }
        if w.blinks.swap(false, std::sync::atomic::Ordering::SeqCst) {
            let p = w.phone();
            p.set_on_screen(false);
            assert!(suggested::halted(&p));
            p.set_on_screen(true);
        }
        StatusCode::NOT_FOUND
    }

    async fn info(State(w): State<Arc<World>>) -> Json<Value> {
        w.passes.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Json(json!({ "version": "0.2.0" }))
    }

    async fn phone(world: Arc<World>, dir: &tempfile::TempDir) -> Arc<Phone> {
        let app = Router::new()
            .route("/v1/tracks/{id}", get(track))
            .route("/isrc/{isrc}", get(isrc))
            .route("/v1/info", get(info))
            .route("/v1/resources/lookup", post(lookup))
            .route("/v1/resolve", post(resolve))
            .with_state(world.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let p = Phone::open(super::super::Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: None,
            tidal: super::super::TidalConf {
                v1_base: format!("{base}/v1"),
                ..Default::default()
            },
        })
        .unwrap();
        world.phone.set(Arc::downgrade(&p)).unwrap();
        p.set_pinakes_base(&base);
        p.set_musicbrainz_base(&base);
        let session = pm_sources::tidal::full::Session {
            access_token: "t".into(),
            expires_at: pm_sources::now_unix() + 3600,
            country: "CH".into(),
            user_id: Some("42".into()),
            ..Default::default()
        };
        let signed_in = pm_sources::tidal::full::ModeState {
            enabled: true,
            session: Some(session),
            ..Default::default()
        };
        let state = serde_json::to_string(&signed_in).unwrap();
        p.store()
            .put(pm_sources::tidal::full::STATE_KEY, Some(&state))
            .unwrap();
        data::change(&p, |l| {
            suggested::record_wanted_in_local(l, "https://tidal.com/browse/track/42", "track");
        })
        .unwrap();
        p
    }

    #[tokio::test]
    async fn a_qobuz_songs_isrc_comes_from_qobuz() {
        use pm_sources::qobuz;
        let _one_at_a_time = qobuz::API_TEST_LOCK.lock().await;
        let world: Arc<World> = Default::default();
        let dir = tempfile::tempdir().unwrap();
        let p = phone(world.clone(), &dir).await;
        let track = || async { Json(json!({ "id": 7, "title": "X", "isrc": "NLABC1234567" })) };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new().route("/track/get", get(track));
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        qobuz::set_api_base(&base);
        let app = json!({ "id": "app1", "secret": "s", "from": "test" }).to_string();
        let session = json!({ "token": "t", "user_id": "9" });
        let state = json!({ "enabled": true, "quality": "cd", "session": session }).to_string();
        p.store().put(qobuz::APP_KEY, Some(&app)).unwrap();
        p.store().put(qobuz::STATE_KEY, Some(&state)).unwrap();
        let link = "https://open.qobuz.com/track/7";
        data::change(&p, |l| {
            l.suggested_wanted.clear();
            suggested::record_wanted_in_local(l, link, "track");
        })
        .unwrap();
        suggested::pass(&p).await;
        let l = data::load(&p).unwrap();
        assert_eq!(ids_of(&l, link).unwrap().artists, [ART]);
        assert!(!suggested::tags_for_sources(&l, &[("song", link)]).is_empty());
        assert_eq!(world.asked(), (0, 1, 1));
    }

    fn labels(p: &Phone) -> Vec<(String, String)> {
        let l = data::load(p).unwrap();
        suggested::tags_for_sources(&l, &[("song", LINK)])
            .into_iter()
            .map(|t| (t.from, t.label))
            .collect()
    }

    #[tokio::test]
    async fn a_tidal_song_gets_its_artists_labels_through_its_isrc() {
        let world: Arc<World> = Default::default();
        let dir = tempfile::tempdir().unwrap();
        let p = phone(world.clone(), &dir).await;
        suggested::pass(&p).await;
        let from_artist = |l: &str| ("artist".to_string(), l.to_string());
        assert_eq!(labels(&p), [from_artist("hard-techno"), from_artist("gabber")]);
        assert_eq!(*world.tidal.lock().unwrap(), ["42"]);
        assert_eq!(*world.musicbrainz.lock().unwrap(), ["NLABC1234567"]);

        // One song, not one more for its recording, and nothing is asked twice
        let l = data::load(&p).unwrap();
        let songs = suggested::merged_songs(&p, &l);
        assert_eq!(songs.len(), 1);
        assert!(songs[0].has_ok_suggested && songs[0].keys.contains(&format!("mb:{REC}")));
        let asked = world.asked();
        suggested::pass(&p).await;
        assert_eq!((asked, world.asked()), ((1, 1, 1), (1, 1, 1)));
        // A suggestion is no tag of the person's, and nothing waits to be written for it
        assert!(l.tags.is_empty() && l.pending.is_empty());
        // It has what it needs: its link isn't resolved too, and it isn't waiting
        assert!(world.resolved.lock().unwrap().is_empty());
        let status = suggested::status(State(p.clone())).await.into_body();
        let status = axum::body::to_bytes(status, usize::MAX).await.unwrap();
        let status: Value = serde_json::from_slice(&status).unwrap();
        assert_eq!((&status["with_tags"], &status["waiting"]), (&json!(1), &json!(0)));
    }

    #[tokio::test]
    async fn an_isrcs_second_recording_gives_its_labels_too() {
        let world = Arc::new(World {
            several: true,
            ..Default::default()
        });
        let dir = tempfile::tempdir().unwrap();
        let p = phone(world, &dir).await;
        suggested::pass(&p).await;
        let l = data::load(&p).unwrap();
        assert_eq!(ids_of(&l, LINK).unwrap().recordings.len(), MAX_RECORDINGS);
        assert_eq!(ids_of(&l, LINK).unwrap().artists, [ART]);
        let got = labels(&p);
        assert_eq!(got[0], ("song".to_string(), "acid".to_string()), "{got:?}");
        assert_eq!(suggested::merged_songs(&p, &l).len(), 1);
    }

    #[tokio::test]
    async fn what_a_pass_learns_is_saved_once() {
        let world: Arc<World> = Default::default();
        let dir = tempfile::tempdir().unwrap();
        let p = phone(world.clone(), &dir).await;
        data::change(&p, |l| {
            l.bookmarks.insert("https://tidal.com/track/7".into(), 1);
            l.bookmarks.insert("https://tidal.com/track/8".into(), 1);
        })
        .unwrap();
        suggested::pass(&p).await;
        assert_eq!(*world.saved_before.lock().unwrap(), [false; 3]);
        assert_eq!(data::load(&p).unwrap().suggested_isrc_ids.len(), 3);
    }

    #[tokio::test]
    async fn slow_resolves_are_few_and_wait_for_the_screen() {
        use std::sync::atomic::Ordering::SeqCst;
        let world: Arc<World> = Default::default();
        let dir = tempfile::tempdir().unwrap();
        let p = phone(world.clone(), &dir).await;
        data::change(&p, |l| {
            for n in 1..=60 {
                l.bookmarks.insert(format!("https://tidal.com/album/{n}"), n);
            }
        })
        .unwrap();
        let resolved = || world.resolved.lock().unwrap().len();

        // The app leaves the screen: nothing more is asked, also not for a song played meanwhile
        world.leaves.store(true, SeqCst);
        suggested::pass(&p).await;
        assert_eq!(resolved(), 1);
        let looked_up = world.looked_up.lock().unwrap().len();
        suggested::mark_wanted(&p, "https://tidal.com/track/9", "track");
        suggested::pass(&p).await;
        let now = world.looked_up.lock().unwrap().len();
        assert_eq!((resolved(), now), (1, looked_up));

        // Back on it: the rest goes on by itself, up to the few of one start of the app
        world.leaves.store(false, SeqCst);
        p.set_on_screen(true);
        for _ in 0..500 {
            if resolved() == 12 && !p.suggested_busy.load(SeqCst) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(world.looked_up.lock().unwrap().len() > looked_up);
        suggested::pass(&p).await;
        assert_eq!(resolved(), 12);

        // The app started again, twice: the day has its own few
        for _ in 0..2 {
            p.suggested_resolves.store(0, SeqCst);
            suggested::pass(&p).await;
            suggested::pass(&p).await;
            assert_eq!(resolved(), 24);
        }
        data::change(&p, |l| l.suggested_day_window -= 86_400).unwrap();
        suggested::pass(&p).await;
        assert_eq!(resolved(), 36);
    }

    /// The app is back while the pass that saw it away still runs: that pass goes round once more.
    #[tokio::test]
    async fn back_on_the_screen_while_a_pass_stops_goes_on() {
        use std::sync::atomic::Ordering::SeqCst;
        let world: Arc<World> = Default::default();
        let dir = tempfile::tempdir().unwrap();
        let p = phone(world.clone(), &dir).await;
        data::change(&p, |l| {
            l.bookmarks.insert("https://tidal.com/album/1".into(), 1);
        })
        .unwrap();
        world.blinks.store(true, SeqCst);
        suggested::spawn_if_idle(&p);
        for _ in 0..500 {
            if world.passes.load(SeqCst) == 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(!world.blinks.load(SeqCst), "the app left and came back");
        assert_eq!(world.passes.load(SeqCst), 2);
    }

    fn recording_no(n: usize) -> String {
        format!("11111111-1111-4111-8111-{n:012}")
    }

    /// Bookmarked TIDAL songs 1, 2, …, each with an ISRC of its own that names these recordings, and
    /// the labels Pinakes has for those (recordings 1 to 4).
    async fn songs_naming(dir: &tempfile::TempDir, named: &[&[usize]]) -> Arc<Phone> {
        let p = phone(Default::default(), dir).await;
        data::change(&p, |l| {
            l.suggested_wanted.clear();
            for (n, recordings) in (1..).zip(named) {
                let (link, isrc) = (format!("https://tidal.com/track/{n}"), format!("NLABC12{n:05}"));
                l.bookmarks.insert(link.clone(), 1);
                let row = SongIsrc {
                    isrc: Some(isrc.clone()),
                    next_retry_at: 0,
                };
                l.suggested_song_isrc.insert(link, row);
                let ids = IsrcIds {
                    recordings: recordings.iter().map(|r| recording_no(*r)).collect(),
                    ..Default::default()
                };
                l.suggested_isrc_ids.insert(isrc, ids);
            }
            for (n, label) in (1..).zip(["acid", "dub", "house", "techno"]) {
                if !named.iter().any(|r| r.contains(&n)) {
                    continue;
                }
                let uri = recording_uri(&recording_no(n));
                let row = data::StoredSuggested {
                    uri: uri.clone(),
                    kind: "track".into(),
                    labels: vec![label.into()],
                    status: "ok".into(),
                    ..Default::default()
                };
                l.suggested_cache.insert(uri, row);
            }
        })
        .unwrap();
        p
    }

    fn tag(l: &mut data::Local, uri: &str, label: &str) {
        let tag = data::StoredTag {
            uri: uri.into(),
            label: label.into(),
            created_at: 1,
            synced: false,
            path: None,
        };
        l.tags.insert(label.into(), tag);
    }

    /// Each song's link, with the person's tags and the suggested ones.
    fn rows(p: &Phone) -> Vec<(String, Vec<String>, Vec<String>)> {
        let sorted = |mut v: Vec<String>| {
            v.sort();
            v
        };
        let songs = suggested::merged_songs(p, &data::load(p).unwrap());
        let mut rows: Vec<_> = songs
            .into_iter()
            .map(|s| {
                let own = sorted(s.user_tags.into_iter().collect());
                (s.primary_uri, own, sorted(s.suggested_tags))
            })
            .collect();
        rows.sort();
        rows
    }

    /// MusicBrainz has such ISRCs (AEA2M2298352 to -54, shifted by one along an album): each names two
    /// recordings and shares one with the next. They are three songs.
    #[tokio::test]
    async fn isrcs_that_share_a_recording_stay_songs_of_their_own() {
        let dir = tempfile::tempdir().unwrap();
        let p = songs_naming(&dir, &[&[1, 2], &[2, 3], &[3, 4]]).await;
        data::change(&p, |l| tag(l, "https://tidal.com/track/1", "mine")).unwrap();
        let row = |n: usize, own: &[&str], suggested: &[&str]| {
            let strings = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
            (
                format!("https://tidal.com/track/{n}"),
                strings(own),
                strings(suggested),
            )
        };
        let want = [
            row(1, &["mine"], &["acid", "dub"]),
            row(2, &[], &["dub", "house"]),
            row(3, &[], &["house", "techno"]),
        ];
        assert_eq!(rows(&p), want);
    }

    #[tokio::test]
    async fn isrcs_that_name_the_same_one_recording_are_one_song() {
        let dir = tempfile::tempdir().unwrap();
        let p = songs_naming(&dir, &[&[1], &[1], &[1, 2]]).await;
        assert_eq!(rows(&p).len(), 2);
    }

    /// Pinakes's own cards name recordings and ISRCs too: those of an ISRC with several recordings
    /// join nothing either.
    #[tokio::test]
    async fn a_cards_ids_dont_join_songs_whose_isrc_names_several_recordings() {
        let dir = tempfile::tempdir().unwrap();
        // (no recording in common: only the cards could join these)
        let p = songs_naming(&dir, &[&[1, 2], &[3, 4]]).await;
        let recording = recording_uri(&recording_no(9));
        data::change(&p, |l| {
            let card = |uri: &str| data::StoredSuggested {
                uri: uri.into(),
                kind: "track".into(),
                mbid: Some(recording_no(9)),
                isrcs: vec!["NLABC1200001".into(), "NLABC1200002".into()],
                status: "none".into(),
                ..Default::default()
            };
            for uri in [
                "https://tidal.com/track/1",
                "https://tidal.com/track/2",
                &recording,
            ] {
                l.suggested_cache.insert(uri.into(), card(uri));
            }
            tag(l, &recording, "mine");
        })
        .unwrap();
        let own: Vec<_> = rows(&p).into_iter().map(|(uri, own, _)| (uri, own)).collect();
        let want = [
            (recording.clone(), vec!["mine".to_string()]),
            ("https://tidal.com/track/1".to_string(), vec![]),
            ("https://tidal.com/track/2".to_string(), vec![]),
        ];
        assert_eq!(own, want);
    }

    #[tokio::test]
    async fn a_song_no_longer_looked_after_leaves_no_song_behind() {
        let dir = tempfile::tempdir().unwrap();
        let p = phone(Default::default(), &dir).await;
        let recording = |n: usize| format!("11111111-1111-4111-8111-{n:012}");
        data::change(&p, |l| {
            l.suggested_wanted.clear();
            for n in 0..=MAX_SONGS {
                let link = format!("https://tidal.com/track/{}", 1_000 + n);
                let isrc = format!("NLABC12{n:05}");
                l.bookmarks.insert(link.clone(), 1_000_000 * n as i64);
                let row = SongIsrc {
                    isrc: Some(isrc.clone()),
                    next_retry_at: 0,
                };
                l.suggested_song_isrc.insert(link, row);
                let ids = IsrcIds {
                    recordings: vec![recording(n)],
                    ..Default::default()
                };
                l.suggested_isrc_ids.insert(isrc, ids);
                let uri = recording_uri(&recording(n));
                let row = data::StoredSuggested {
                    uri: uri.clone(),
                    kind: "track".into(),
                    status: "ok".into(),
                    ..Default::default()
                };
                l.suggested_cache.insert(uri, row);
            }
        })
        .unwrap();
        assert!(keep(&p, data::load(&p).unwrap()));
        let l = data::load(&p).unwrap();
        assert_eq!(l.suggested_isrc_ids.len(), MAX_SONGS);
        assert!(!l.suggested_cache.contains_key(&recording_uri(&recording(0))));
        assert_eq!(l.suggested_cache.len(), MAX_SONGS);
        // (its bookmark is still a song: 501 of them, not 502)
        assert_eq!(suggested::merged_songs(&p, &l).len(), MAX_SONGS + 1);
    }

    #[tokio::test]
    async fn a_song_musicbrainz_doesnt_know_has_no_labels_and_is_asked_again_later() {
        let world = Arc::new(World {
            unknown: true,
            ..Default::default()
        });
        let dir = tempfile::tempdir().unwrap();
        let p = phone(world.clone(), &dir).await;
        for _ in 0..3 {
            suggested::pass(&p).await;
        }
        assert!(labels(&p).is_empty());
        assert_eq!(world.asked(), (1, 1, 0));
        assert_eq!(*world.resolved.lock().unwrap(), [LINK], "the second way, once");
        // Weeks later: MusicBrainz again, TIDAL not (an ISRC doesn't change)
        data::change(&p, |l| {
            for ids in l.suggested_isrc_ids.values_mut() {
                assert!(ids.next_retry_at > suggested::now_unix() + 86_400);
                ids.next_retry_at = 0;
            }
        })
        .unwrap();
        suggested::pass(&p).await;
        assert_eq!(world.asked(), (1, 2, 0));
    }

    #[tokio::test]
    async fn the_phone_starts_with_the_one_default_and_leaves_a_former_one() {
        let at = |saved: Option<&'static str>| {
            let dir = tempfile::tempdir().unwrap();
            let data = json!({ "suggested_pinakes_base": saved });
            std::fs::write(dir.path().join("data.json"), data.to_string()).unwrap();
            let p = Phone::open(super::super::Config {
                dir: dir.path().to_path_buf(),
                cache: dir.path().join("streams"),
                version: "test".into(),
                pubky: None,
                tidal: Default::default(),
            })
            .unwrap();
            let used = suggested::effective_pinakes_base(&p, &data::load(&p).unwrap());
            assert_eq!(p.pinakes_snapshot().1, used);
            used
        };
        assert_eq!(at(None), DEFAULT_PINAKES_BASE);
        assert_eq!(at(Some("https://pinakes.pubky.org")), DEFAULT_PINAKES_BASE);
        assert_eq!(
            at(Some("https://pinakes.example.org/")),
            "https://pinakes.example.org"
        );
        assert_eq!(data::pubky_config().pinakes_base, DEFAULT_PINAKES_BASE);
    }

    #[tokio::test]
    async fn a_changed_default_drops_the_old_labels_and_its_wait() {
        let world: Arc<World> = Default::default();
        let dir = tempfile::tempdir().unwrap();
        let p = phone(world, &dir).await;
        data::change(&p, |l| {
            l.suggested_source_sig = Some("https://old.example|cat:0".into());
            l.suggested_cooldown_until = suggested::now_unix() + 9_000;
            let old = data::StoredSuggested {
                uri: LINK.into(),
                kind: "track".into(),
                labels: vec!["from-before".into()],
                status: "ok".into(),
                next_retry_at: i64::MAX,
                ..Default::default()
            };
            l.suggested_cache.insert(LINK.into(), old);
            l.bookmarks.insert(LINK.into(), 1);
        })
        .unwrap();
        suggested::pass(&p).await;
        let found: Vec<String> = labels(&p).into_iter().map(|(_, l)| l).collect();
        assert_eq!(found, ["hard-techno", "gabber"]);
        assert!(data::load(&p).unwrap().bookmarks.contains_key(LINK));
    }

    #[tokio::test]
    async fn free_sources_and_switched_off_services_do_not_trigger_isrc_lookups() {
        assert!(song_of("https://www.jamendo.com/track/1369762").is_none());
        assert!(song_of("https://audius.co/techwipe/ambient-piano-interlude-353852").is_none());
        assert!(song_of("https://archive.org/download/fixture-set/one.flac").is_none());

        let world: Arc<World> = Default::default();
        let dir = tempfile::tempdir().unwrap();
        let p = phone(world.clone(), &dir).await;
        assert!(answers(&p, LINK));
        p.set_source_enabled("tidal", false).unwrap();
        assert!(!answers(&p, LINK));
        assert!(ask_service(&p, "tidal", "42").await.is_err());
        assert_eq!(world.asked().0, 0);
        assert!(matches!(ask_service(&p, "jamendo", "1369762").await, Ok(None)));
    }
}
