//! A listener's own music tags on their own homeserver (`/pub/social/v1/tags/`), mirroring
//! [`crate::personal_collections`] and [`crate::personal`] so listeners can tag, rename, merge,
//! and remove their own tags without touching the owner's tags or homeserver.
//!
//! The node keeps a copy (`person.<z32>.tags`). A change is written there first and then sent:
//! new tags, then the removals. A renamed or merged tag stays on the homeserver, and comes back
//! on the page if its new one is refused, until the homeserver has taken the new one
//! (`PersonalTag::replaced_by`). What one request has no time for goes on in a task
//! (`finish_later`).

use crate::accounts::PERSON_PREFIX;
use crate::personal::{
    backend, is_lost, mark_lost, needs_connect, person_lock, request_started, require_access, PersonalError,
    PersonalHomeserver,
};
use crate::state::NodeState;
use crate::tags::{make_tag, make_tag_url, normal_label, stored_label, stored_label_with_fallback};
use crate::types::*;
use crate::{ApiError, ApiResult};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_model::MusicUri;
use pm_pubky::song_identity::{address_rank, once_per_label, SongAddresses};
use pm_pubky::v1;
use pubky_social_specs::traits::HasIdPath;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;
use tokio::time::Instant;

const CALLS_PER_REQUEST: usize = 32;
const REQUEST_TIME: Duration = Duration::from_secs(8);
/// A copy read in full this short a while ago answers without asking again (a page asks for the
/// tags and for suggestions at once).
const FRESH_SECS: i64 = 5;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
struct Copy {
    #[serde(default)]
    items: Vec<PersonalTag>,
    #[serde(default)]
    pending_deletes: Vec<String>,
    /// Ids of tag files that are not on music or posts (another app's): listed, never read again.
    #[serde(default)]
    not_music: Vec<String>,
    /// Tags on public post URIs not currently known as collections: `tag_id -> canonical post URI`.
    #[serde(default)]
    skipped_posts: HashMap<String, String>,
    /// When the folder was last read in full (Unix seconds).
    #[serde(default)]
    read_at: i64,
    /// The last read stopped before its end: tags on the homeserver are missing here.
    #[serde(default)]
    unread: bool,
    /// One-time migration: drop legacy id-only `not_music` list so post URIs get stored.
    #[serde(default)]
    rechecked_collections: bool,
    /// Second-pass migration for nodes upgraded before `rechecked_collections` stored post URIs.
    #[serde(default)]
    rechecked_skipped: bool,
    /// A collection was just closed/deleted and its remote tags still need a clean pass.
    #[serde(default)]
    needs_closed_clean: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct PersonalTag {
    id: String,
    uri: String,
    label: String,
    created_at: i64,
    #[serde(default)]
    pending: bool,
    /// Renamed or merged: the id of the tag that takes its place. This one is removed from the
    /// homeserver once that one is there, and is an ordinary tag again if that one is refused.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    replaced_by: Option<String>,
}

impl Copy {
    /// How many changes the homeserver doesn't have yet.
    fn waiting(&self) -> usize {
        self.items
            .iter()
            .filter(|t| t.pending || t.replaced_by.is_some())
            .count()
            + self.pending_deletes.len()
    }

    /// Takes tag `id` out. What it was to replace waits for the one that replaces it in turn (two
    /// renames one after the other); with none, as when the homeserver never takes it, that stays.
    fn take_out(&mut self, id: &str) {
        let next = self
            .items
            .iter()
            .find(|t| t.id == id)
            .and_then(|t| t.replaced_by.clone());
        self.items.retain(|t| t.id != id);
        for t in &mut self.items {
            if t.replaced_by.as_deref() == Some(id) {
                t.replaced_by = next.clone().filter(|n| *n != t.id);
            }
        }
    }

    /// `ids` and every tag that was renamed or merged into one of them, however many steps ago.
    fn with_earlier(&self, mut ids: HashSet<String>) -> HashSet<String> {
        loop {
            let more: Vec<String> = self
                .items
                .iter()
                .filter(|t| !ids.contains(&t.id) && t.replaced_by.as_ref().is_some_and(|r| ids.contains(r)))
                .map(|t| t.id.clone())
                .collect();
            if more.is_empty() {
                return ids;
            }
            ids.extend(more);
        }
    }

    /// The person's tag as the page shows it: not one that is on its way out.
    fn shown(&self) -> impl Iterator<Item = &PersonalTag> {
        self.items.iter().filter(|t| t.replaced_by.is_none())
    }
}

fn copy_key(key: &str) -> String {
    format!("{PERSON_PREFIX}{}.tags", key.trim_start_matches("pubky"))
}

fn load(s: &NodeState, key: &str) -> Result<Copy, ApiError> {
    let lib = s.library.lock().expect("library poisoned");
    let Some(json) = lib.get_setting(&copy_key(key))? else {
        return Ok(Copy::default());
    };
    serde_json::from_str(&json).map_err(|e| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("cannot read saved tags: {e}"),
        )
    })
}

fn save_guarded(
    s: &NodeState,
    key: &str,
    c: &Copy,
    started: u64,
    _roster: &tokio::sync::MutexGuard<'_, ()>,
) -> Result<(), ApiError> {
    require_access(s, key, started)?;
    let serialized = serde_json::to_string(c).expect("tags serialize");
    let lib = s.library.lock().expect("library poisoned");
    let setting_key = copy_key(key);
    let prev_raw = lib.get_setting(&setting_key)?;
    if prev_raw.as_deref() == Some(serialized.as_str()) {
        return Ok(());
    }
    let same_tags = prev_raw
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Copy>(raw).ok())
        .is_some_and(|mut prev| {
            prev.read_at = c.read_at;
            prev == *c
        });
    lib.set_setting(&setting_key, &serialized)?;
    if !same_tags {
        crate::home::invalidate_caller(s, Some(key), &["similar-people", "yours", "tag"]);
    }
    Ok(())
}

async fn save(s: &NodeState, key: &str, c: &Copy, started: u64) -> Result<(), ApiError> {
    let roster = s.roster.lock().await;
    save_guarded(s, key, c, started, &roster)
}

pub(crate) fn pending(s: &NodeState, key: &str) -> Result<usize, ApiError> {
    Ok(load(s, key)?.waiting())
}

pub(crate) fn behind(s: &NodeState, key: &str) -> Result<bool, ApiError> {
    Ok(load(s, key)?.unread)
}

/// Every address the listener's own tags on the song behind `uri` can be kept under.
fn addresses_of(s: &NodeState, c: &Copy, uri: &str) -> SongAddresses {
    let lib = s.library.lock().expect("library poisoned");
    crate::song_identity::addresses_of(&lib, uri, c.shown().map(|t| t.uri.as_str()))
}

/// All their tags, or those on `filter_uri`, wherever the song's tags are kept and each label once.
fn tag_entries(s: &NodeState, key: &str, c: &Copy, filter_uri: Option<&str>) -> Vec<TagEntry> {
    let mut rows: Vec<&PersonalTag> = c.shown().collect();
    if let Some(u) = filter_uri {
        let song = addresses_of(s, c, u);
        rows.retain(|t| song.has(&t.uri));
        rows = once_per_label(rows, |t| &t.label, |t| address_rank(&t.uri).0);
    }
    rows.into_iter()
        .map(|t| TagEntry {
            uri: t.uri.clone(),
            label: t.label.clone(),
            created_at: t.created_at,
            synced: !t.pending,
            pending: false,
            stays: !is_bulk_editable_uri(s, key, &t.uri),
        })
        .collect()
}

/// Why a pass over the homeserver stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stop {
    /// The homeserver refused the grant ([`mark_lost`] is done).
    Lost,
    /// No answer, or this request's calls or time are used up.
    Later,
}

/// Read a listener's locally mirrored tags without touching the homeserver, returning whether the
/// copy still has unread homeserver tags or a read error so Home/Discover can refresh or report
/// failures rather than claiming none exist.
pub(crate) fn cached_state(s: &NodeState, key: &str) -> Result<(Vec<TagEntry>, bool), String> {
    load(s, key)
        .map(|c| (tag_entries(s, key, &c, None), c.unread || c.read_at == 0))
        .map_err(|e| e.message)
}

/// One request's calls to a listener's homeserver, counted and timed.
struct Work<'a> {
    s: &'a NodeState,
    key: &'a str,
    started: u64,
    until: Instant,
    left: usize,
}

impl<'a> Work<'a> {
    fn new(s: &'a NodeState, key: &'a str, started: u64) -> Self {
        Self {
            s,
            key,
            started,
            until: Instant::now() + REQUEST_TIME,
            left: CALLS_PER_REQUEST,
        }
    }

    /// One call: `Ok(Ok(v))` its answer, `Ok(Err(why))` what the homeserver will never take,
    /// `Err(stop)` to end the pass. The outer error is access that ended meanwhile.
    async fn call<T>(
        &mut self,
        f: impl std::future::Future<Output = Result<T, PersonalError>>,
    ) -> Result<Result<Result<T, String>, Stop>, ApiError> {
        require_access(self.s, self.key, self.started)?;
        if self.left == 0 || Instant::now() >= self.until {
            return Ok(Err(Stop::Later));
        }
        self.left -= 1;
        let r = tokio::time::timeout_at(self.until, f).await;
        require_access(self.s, self.key, self.started)?;
        Ok(match r {
            Ok(Ok(v)) => Ok(Ok(v)),
            Ok(Err(PersonalError::Rejected(m))) => Ok(Err(m)),
            Ok(Err(PersonalError::Refused(m))) => {
                mark_lost(self.s, self.key, &m, self.started).await?;
                Err(Stop::Lost)
            }
            Ok(Err(PersonalError::NoGrant | PersonalError::Unreachable(_))) | Err(_) => Err(Stop::Later),
        })
    }

    /// Like [`Self::call`], treating single-folder unreachable/timeout as a local `Err` (`Unknown`)
    /// rather than ending the whole pass (`l L2`), while still obeying call/time caps and `Stop::Lost`.
    async fn call_soft<T>(
        &mut self,
        f: impl std::future::Future<Output = Result<T, PersonalError>>,
    ) -> Result<Result<Result<T, String>, Stop>, ApiError> {
        require_access(self.s, self.key, self.started)?;
        if self.left == 0 || Instant::now() >= self.until {
            return Ok(Err(Stop::Later));
        }
        self.left -= 1;
        let r = tokio::time::timeout_at(self.until, f).await;
        require_access(self.s, self.key, self.started)?;
        Ok(match r {
            Ok(Ok(v)) => Ok(Ok(v)),
            Ok(Err(PersonalError::Rejected(m))) => Ok(Err(m)),
            Ok(Err(PersonalError::Refused(m))) => {
                mark_lost(self.s, self.key, &m, self.started).await?;
                Err(Stop::Lost)
            }
            Ok(Err(PersonalError::NoGrant)) => Err(Stop::Later),
            Ok(Err(PersonalError::Unreachable(m))) => Ok(Err(m)),
            Err(_) => {
                if Instant::now() >= self.until {
                    Err(Stop::Later)
                } else {
                    Ok(Err("timed out".into()))
                }
            }
        })
    }

    /// Whether the node may write this person's tags: connected, and the grant has the tags
    /// folder (one from before listeners could tag has not).
    async fn may_tag(&self, b: &dyn PersonalHomeserver) -> bool {
        b.connected(self.key)
            && tokio::time::timeout_at(self.until, b.may_tag(self.key))
                .await
                .unwrap_or(true)
    }
}

pub(crate) async fn has_public_post_now(
    s: &NodeState,
    key: &str,
    started: u64,
    post_id: &str,
) -> Result<(pm_pubky::homeserver::PublicPostState, Option<bool>), ApiError> {
    let b = backend(s);
    let mut w = Work::new(s, key, started);
    let (state, stop) = has_public_post(Some(s), b.as_ref(), &mut w, post_id, Duration::from_secs(6)).await?;
    let lost = match stop {
        Some(Stop::Lost) => Some(true),
        Some(Stop::Later) => Some(false),
        None => None,
    };
    Ok((state, lost))
}

async fn has_public_post(
    s: Option<&NodeState>,
    b: &dyn PersonalHomeserver,
    w: &mut Work<'_>,
    post_id: &str,
    base_timeout: Duration,
) -> Result<(pm_pubky::homeserver::PublicPostState, Option<Stop>), ApiError> {
    if v1::micros_of(post_id).is_none() {
        return Ok((pm_pubky::homeserver::PublicPostState::No, None));
    }
    let rkey = w.key.trim_start_matches("pubky").to_string();
    let timeout = if base_timeout < Duration::from_secs(6)
        && s.is_some_and(|st| {
            st.closed_clean_timeouts
                .lock()
                .expect("closed_clean_timeouts poisoned")
                .contains(&(rkey.clone(), post_id.to_string()))
        }) {
        Duration::from_secs(6)
    } else {
        base_timeout
    };
    let timed_out = std::sync::atomic::AtomicBool::new(false);
    let timed_out_ref = &timed_out;
    let dir = format!("{}{post_id}/", v1::posts_dir(v1::Root::Pub, v1::SOCIAL_NAMESPACE));
    let key = w.key;
    match w
        .call_soft(async move {
            match tokio::time::timeout(timeout, b.list(key, &dir, false)).await {
                Ok(r) => r,
                Err(_) => {
                    timed_out_ref.store(true, std::sync::atomic::Ordering::Relaxed);
                    Err(PersonalError::Unreachable("timed out".into()))
                }
            }
        })
        .await?
    {
        Ok(Ok(entries)) => {
            if let Some(st) = s {
                st.closed_clean_timeouts
                    .lock()
                    .expect("closed_clean_timeouts poisoned")
                    .remove(&(rkey, post_id.to_string()));
            }
            Ok((
                if entries.is_empty() {
                    pm_pubky::homeserver::PublicPostState::No
                } else {
                    pm_pubky::homeserver::PublicPostState::Yes
                },
                None,
            ))
        }
        Ok(Err(_)) => {
            if timed_out.load(std::sync::atomic::Ordering::Relaxed) {
                if let Some(st) = s {
                    st.closed_clean_timeouts
                        .lock()
                        .expect("closed_clean_timeouts poisoned")
                        .insert((rkey, post_id.to_string()));
                }
            }
            Ok((pm_pubky::homeserver::PublicPostState::Unknown, None))
        }
        Err(stop) => Ok((pm_pubky::homeserver::PublicPostState::Unknown, Some(stop))),
    }
}

/// Sends what waits: the new tags, then the removals. For an own post, asks the homeserver right
/// before writing whether a public copy exists (Table row 1).
async fn push(
    b: &dyn PersonalHomeserver,
    s: &NodeState,
    key: &str,
    c: &mut Copy,
    w: &mut Work<'_>,
    closed_uris: &HashSet<String>,
) -> Result<Option<Stop>, ApiError> {
    let mut known_posts = crate::personal_collections::known_collection_uris(s, key);
    known_posts.extend(crate::personal::bookmarked_known_collections(s, key));
    let mut deferred_own_uris: HashSet<String> = HashSet::new();
    let new: Vec<PersonalTag> = c.items.iter().filter(|t| t.pending).cloned().collect();
    for it in new {
        if let Some(post_id) = crate::playlists::own_post_id(&it.uri, key) {
            let canon = crate::playlists::closed_post_uri(key, &post_id);
            if !known_posts.contains(&it.uri)
                && !known_posts.contains(&canon)
                && !closed_uris.contains(&canon)
            {
                deferred_own_uris.insert(it.uri.clone());
                continue;
            }
            match has_public_post(Some(s), b, w, &post_id, Duration::from_secs(2)).await? {
                (pm_pubky::homeserver::PublicPostState::Yes, None) => {}
                (pm_pubky::homeserver::PublicPostState::No, None) => {
                    if crate::personal_collections::is_collection_public_here(s, key, &post_id) {
                        deferred_own_uris.insert(it.uri.clone());
                    } else {
                        // Collection is private/deleted here: drop the waiting tag and its paired delete.
                        c.items.retain(|t| t.id != it.id);
                        for t in &mut c.items {
                            if t.replaced_by.as_deref() == Some(it.id.as_str()) {
                                t.replaced_by = None;
                            }
                        }
                    }
                    continue;
                }
                (_, Some(stop)) => return Ok(Some(stop)),
                (pm_pubky::homeserver::PublicPostState::Unknown, None) => {
                    deferred_own_uris.insert(it.uri.clone());
                    continue;
                }
            }
        }
        let made = v1::music_tag(&it.uri, &it.label, it.created_at)
            .ok()
            .filter(|(_, id, _)| *id == it.id);
        let Some((tag, id, path)) = made else {
            c.take_out(&it.id);
            continue;
        };
        let val = serde_json::to_value(&tag).expect("tag serializes");
        match w.call(b.write(w.key, &path, &val)).await? {
            Ok(Ok(())) => {
                if let Some(t) = c.items.iter_mut().find(|t| t.id == id) {
                    t.pending = false;
                }
            }
            Ok(Err(why)) => {
                tracing::info!(uri = it.uri, "a listener's homeserver doesn't take a tag: {why}");
                c.take_out(&id);
            }
            Err(stop) => return Ok(Some(stop)),
        }
    }
    let there: HashSet<String> = c.items.iter().map(|t| t.id.clone()).collect();
    for t in &mut c.items {
        if t.replaced_by.as_ref().is_some_and(|to| !there.contains(to)) {
            t.replaced_by = None;
        }
    }
    let gone: Vec<String> = c
        .items
        .iter()
        .filter(|t| t.replaced_by.is_some() && !deferred_own_uris.contains(&t.uri))
        .map(|t| t.id.clone())
        .chain(c.pending_deletes.clone())
        .collect();
    for id in gone {
        let path = format!("{}{id}.json", v1::tags_dir());
        if let Err(stop) = w.call(b.remove(w.key, &path)).await? {
            return Ok(Some(stop));
        }
        if c.items.iter().any(|t| t.id == id && t.replaced_by.is_some()) {
            c.take_out(&id);
        }
        c.pending_deletes.retain(|d| *d != id);
    }
    Ok(None)
}

fn own_canon(uri: &str, key: &str) -> Option<(String, String)> {
    let pid = crate::playlists::own_post_id(uri, key)?;
    Some((crate::playlists::closed_post_uri(key, &pid), pid))
}

/// Reads the tags folder: what is new there comes in, what is gone there goes here, skipped post
/// tags keep their address until their post is confirmed as a collection or becomes closed, and any
/// own tag pointing at a closed collection is removed from the homeserver ONLY after
/// `has_public_post` returns `No` right before deletion (Rules 1 & 2).
async fn pull(
    b: &dyn PersonalHomeserver,
    s: &NodeState,
    c: &mut Copy,
    w: &mut Work<'_>,
    key: &str,
    known_posts: &HashSet<String>,
    closed_uris: &HashSet<String>,
) -> Result<(Option<Stop>, bool, HashSet<String>, HashSet<String>), ApiError> {
    let expected = c.items.iter().any(|t| !t.pending);
    let dir = v1::tags_dir();
    let paths = match w.call(b.list(w.key, &dir, expected)).await? {
        Ok(Ok(p)) => p,
        Ok(Err(_)) => return Ok((Some(Stop::Later), false, HashSet::new(), HashSet::new())),
        Err(stop) => return Ok((Some(stop), false, HashSet::new(), HashSet::new())),
    };
    let remote: HashSet<&str> = paths.iter().filter_map(|p| v1::tag_id_of(p)).collect();
    c.items.retain(|t| t.pending || remote.contains(t.id.as_str()));
    c.not_music.retain(|id| remote.contains(id.as_str()));
    c.skipped_posts.retain(|id, _| remote.contains(id.as_str()));

    // Candidate closed-post tags to check with `has_public_post`: NEVER delete any local row or
    // tombstone before `has_public_post` answers `No` and remote delete succeeds (Rules 1 & 2).
    struct ClosedCand {
        id: String,
        path: String,
    }
    let mut by_post: std::collections::BTreeMap<(String, String), Vec<ClosedCand>> =
        std::collections::BTreeMap::new();
    let mut add_cand = |canon: String, pid: String, id: String, path: String| {
        let list = by_post.entry((canon, pid)).or_default();
        if !list.iter().any(|c| c.id == id) {
            list.push(ClosedCand { id, path });
        }
    };
    for t in &c.items {
        if let Some((canon, pid)) = own_canon(&t.uri, key) {
            if closed_uris.contains(&canon) {
                add_cand(
                    canon,
                    pid,
                    t.id.clone(),
                    format!("{}{}.json", v1::tags_dir(), t.id),
                );
            }
        }
    }
    for (sid, post_uri) in &c.skipped_posts {
        if let Some((canon, pid)) = own_canon(post_uri, key) {
            if closed_uris.contains(&canon) {
                add_cand(canon, pid, sid.clone(), format!("{}{sid}.json", v1::tags_dir()));
            }
        }
    }

    // Re-read skipped tags whose target became a known collection.
    let recheck_ids: HashSet<String> = c
        .skipped_posts
        .iter()
        .filter(|(_, post_uri)| known_posts.contains(*post_uri))
        .map(|(id, _)| id.clone())
        .collect();
    for id in &recheck_ids {
        c.skipped_posts.remove(id);
    }

    let known: HashSet<String> = c
        .items
        .iter()
        .map(|t| &t.id)
        .chain(&c.pending_deletes)
        .chain(&c.not_music)
        .chain(c.skipped_posts.keys())
        .cloned()
        .collect();
    c.unread = true;
    for path in &paths {
        let Some(id) = v1::tag_id_of(path).filter(|id| !known.contains(*id)) else {
            continue;
        };
        match w.call(b.read(w.key, path)).await? {
            Ok(Ok(Some(bytes))) => match v1::classify_node_tag_known(path, &bytes, known_posts) {
                Some(v1::KnownTagOutcome::Music(tid, t)) => {
                    if let Some((canon, pid)) = own_canon(&t.uri, key) {
                        if closed_uris.contains(&canon) {
                            // Persist in skipped_posts immediately so if calls run out before cleanup,
                            // the next pass doesn't re-read this file (l M1).
                            c.items.retain(|x| x.id != tid);
                            c.skipped_posts.insert(tid.clone(), t.uri);
                            add_cand(canon, pid, tid, path.clone());
                            continue;
                        }
                    }
                    c.items.push(PersonalTag {
                        id: tid,
                        uri: t.uri,
                        label: t.label,
                        created_at: t.created_at,
                        pending: false,
                        replaced_by: None,
                    });
                }
                Some(v1::KnownTagOutcome::SkippedPost { id: sid, post_uri }) => {
                    if let Some((canon, pid)) = own_canon(&post_uri, key) {
                        if closed_uris.contains(&canon) {
                            c.skipped_posts.insert(sid.clone(), post_uri);
                            add_cand(canon, pid, sid, path.clone());
                            continue;
                        }
                    }
                    c.skipped_posts.insert(sid, post_uri);
                }
                Some(v1::KnownTagOutcome::Other(oid)) => c.not_music.push(oid),
                None => c.not_music.push(id.to_string()),
            },
            Ok(Ok(None)) => {}
            Ok(Err(_)) => c.not_music.push(id.to_string()),
            Err(stop) => return Ok((Some(stop), false, HashSet::new(), HashSet::new())),
        }
    }
    c.unread = false;
    c.read_at = pm_library::db::now_unix();

    let rkey = key.trim_start_matches("pubky").to_string();
    let timed_out_posts = s
        .closed_clean_timeouts
        .lock()
        .expect("closed_clean_timeouts poisoned")
        .clone();
    let (mut fast_posts, mut slow_posts): (Vec<_>, Vec<_>) = by_post
        .into_iter()
        .partition(|((_, pid), _)| !timed_out_posts.contains(&(rkey.clone(), pid.clone())));
    fast_posts.append(&mut slow_posts);

    let mut incomplete_cleanup = false;
    let mut public_uris = HashSet::new();
    let mut retry_uris = HashSet::new();
    for ((canon, pid), items) in fast_posts {
        match has_public_post(Some(s), b, w, &pid, Duration::from_secs(2)).await? {
            (pm_pubky::homeserver::PublicPostState::No, None) => {
                for ClosedCand { id: tid, path } in items {
                    match w.call(b.remove(w.key, &path)).await? {
                        Ok(Ok(())) => {
                            c.items.retain(|t| t.id != tid);
                            c.skipped_posts.remove(&tid);
                            c.pending_deletes.retain(|d| d != &tid);
                        }
                        Ok(Err(_)) => {
                            retry_uris.insert(canon.clone());
                            incomplete_cleanup = true;
                        }
                        Err(stop) => {
                            retry_uris.insert(canon);
                            return Ok((Some(stop), false, public_uris, retry_uris));
                        }
                    }
                }
            }
            (pm_pubky::homeserver::PublicPostState::Yes, None) => {
                if crate::personal_collections::close_status(s, key, &pid) {
                    retry_uris.insert(canon);
                    incomplete_cleanup = true;
                } else {
                    public_uris.insert(canon);
                }
            }
            (_, Some(stop)) => {
                retry_uris.insert(canon);
                return Ok((Some(stop), false, public_uris, retry_uris));
            }
            (pm_pubky::homeserver::PublicPostState::Unknown, None) => {
                retry_uris.insert(canon);
                incomplete_cleanup = true;
            }
        }
    }
    Ok((None, !incomplete_cleanup, public_uris, retry_uris))
}

/// Sends what waits and reads what is new (bounded per request), then the copy and where the
/// homeserver stands. Never calls `refresh_for_tags_locked` (Rules 1–3, `l M1`).
async fn sync_copy_inner(
    s: &Arc<NodeState>,
    key: &str,
    started: u64,
    w: &mut Work<'_>,
    force_refresh: bool,
    held: &tokio::sync::MutexGuard<'_, ()>,
) -> Result<(Copy, PersonalState), ApiError> {
    let b = backend(s);
    let mut c = load(s, key)?;
    let connected = w.may_tag(b.as_ref()).await;
    let mut lost = is_lost(s, key)?;
    let mut stop = None;
    let has_closed_deleted = !crate::personal_collections::closed_deleted_uris(s, key).is_empty();
    let age = pm_library::db::now_unix() - c.read_at;
    let fresh = !force_refresh
        && !has_closed_deleted
        && !c.needs_closed_clean
        && !c.unread
        && c.waiting() == 0
        && (0..FRESH_SECS).contains(&age);
    if connected && !lost && !fresh {
        if !c.rechecked_skipped {
            c.not_music.clear();
            c.rechecked_collections = true;
            c.rechecked_skipped = true;
        }
        let closed_uris = crate::personal_collections::closed_collection_uris(s, key);
        let mut known_posts = crate::personal_collections::known_collection_uris(s, key);
        known_posts.extend(crate::personal::bookmarked_known_collections(s, key));
        stop = push(b.as_ref(), s, key, &mut c, w, &closed_uris).await?;
        let mut clean_pull = false;
        let mut public_uris = HashSet::new();
        let mut retry_uris = HashSet::new();
        if stop.is_none() {
            let (pstop, clean, pub_kept, retry_kept) =
                pull(b.as_ref(), s, &mut c, w, key, &known_posts, &closed_uris).await?;
            stop = pstop;
            clean_pull = clean;
            public_uris = pub_kept;
            retry_uris = retry_kept;
        }
        lost = stop == Some(Stop::Lost);
        if !lost && (stop == Some(Stop::Later) || !clean_pull || !retry_uris.is_empty()) {
            c.needs_closed_clean = true;
        } else if clean_pull && !c.unread && stop.is_none() && !lost && retry_uris.is_empty() {
            c.needs_closed_clean = false;
        }
        save(s, key, &c, started).await?;
        if clean_pull && !c.unread && stop.is_none() && !lost {
            let closed_deleted = crate::personal_collections::closed_deleted_uris(s, key);
            if !closed_deleted.is_empty() {
                let remaining_deletes = c.pending_deletes.clone();
                let mut retire = HashSet::new();
                for curi in closed_deleted {
                    if public_uris.contains(&curi) || retry_uris.contains(&curi) {
                        continue;
                    }
                    let cid = crate::playlists::own_post_id(&curi, key);
                    let any_local = c.items.iter().any(|t| {
                        cid.as_deref().is_some() && crate::playlists::own_post_id(&t.uri, key) == cid
                    });
                    let any_skipped = c
                        .skipped_posts
                        .values()
                        .any(|u| cid.as_deref().is_some() && crate::playlists::own_post_id(u, key) == cid);
                    if !any_local && !any_skipped && remaining_deletes.is_empty() {
                        retire.insert(curi);
                    }
                }
                crate::personal_collections::retire_closed_deleted_locked(s, key, started, &retire, held)
                    .await?;
            }
        }
        if stop == Some(Stop::Later)
            || c.waiting() > 0
            || c.needs_closed_clean
            || !crate::personal_collections::closed_deleted_uris(s, key).is_empty()
        {
            finish_later(s, key, started);
        }
    }
    let state = PersonalState {
        connected,
        lost: connected && lost,
        pending: c.waiting(),
        stale: stop == Some(Stop::Later)
            || (connected
                && (c.unread
                    || c.needs_closed_clean
                    || !crate::personal_collections::closed_deleted_uris(s, key).is_empty())),
        older_grant: false,
    };
    Ok((c, state))
}

async fn sync_copy(
    s: &Arc<NodeState>,
    key: &str,
    started: u64,
    w: &mut Work<'_>,
    force_refresh: bool,
    held: &tokio::sync::MutexGuard<'_, ()>,
) -> Result<(Copy, PersonalState), ApiError> {
    sync_copy_inner(s, key, started, w, force_refresh, held).await
}

/// How long the task of [`finish_later`] waits before a pass: longer each time one got nowhere.
const PAUSE: Duration = Duration::from_millis(if cfg!(test) { 50 } else { 1000 });
const LONGEST_PAUSE: Duration = Duration::from_secs(300);
/// The calls of one such pass: hearts and collections of the person wait behind it.
const CALLS_PER_PASS: usize = 16;
/// Passes without progress until it gives up reading, with nothing left to send.
const IDLE_READS: u32 = 5;

/// Goes on with what one request had no time for, pass after pass, until the homeserver has it all
/// or refuses the grant, or the person's access changes. One task per person and sign-in.
fn finish_later(s: &Arc<NodeState>, key: &str, started: u64) {
    type Tasks = std::sync::Mutex<HashSet<(usize, String, u64)>>;
    static RUNNING: std::sync::OnceLock<Tasks> = std::sync::OnceLock::new();
    let running = || RUNNING.get_or_init(Default::default).lock().expect("tag tasks");
    let me = (Arc::as_ptr(s) as usize, key.to_string(), started);
    if !running().insert(me.clone()) {
        return;
    }
    struct Ends<F: Fn()>(F);
    impl<F: Fn()> Drop for Ends<F> {
        fn drop(&mut self) {
            (self.0)()
        }
    }
    let ends = Ends(move || {
        running().remove(&me);
    });
    let (s, key) = (s.clone(), key.to_string());
    tokio::spawn(async move {
        let _ends = ends;
        let (mut before, mut idle) = (None, 0u32);
        loop {
            tokio::time::sleep((PAUSE * 2u32.pow(idle.min(9))).min(LONGEST_PAUSE)).await;
            let lock = person_lock(&s, &key);
            let _one = lock.lock().await;
            if require_access(&s, &key, started).is_err() {
                return;
            }
            let mut w = Work::new(&s, &key, started);
            w.left = CALLS_PER_PASS;
            let Ok((c, state)) = sync_copy(&s, &key, started, &mut w, false, &_one).await else {
                return;
            };
            let has_closed = c.needs_closed_clean
                || !crate::personal_collections::closed_deleted_uris(&s, &key).is_empty();
            if !state.connected || state.lost || (!state.stale && !has_closed && c.waiting() == 0) {
                return;
            }
            let now = Some((
                c.waiting(),
                c.items.len() + c.not_music.len() + c.skipped_posts.len(),
                has_closed,
            ));
            idle = if now == before { idle + 1 } else { 0 };
            if c.waiting() == 0 && !has_closed && idle >= IDLE_READS {
                return;
            }
            before = now;
        }
    });
}

/// At the node's start: goes on with what was waiting when it stopped (including unfinished closed
/// collection tag cleanup, `l M3`).
pub(crate) fn resume(s: &Arc<NodeState>) {
    let kept = {
        let lib = s.library.lock().expect("library poisoned");
        lib.settings_with_prefix(PERSON_PREFIX).unwrap_or_default()
    };
    let mut to_resume: HashSet<String> = HashSet::new();
    for (name, json) in &kept {
        if let Some(key) = name
            .strip_prefix(PERSON_PREFIX)
            .and_then(|k| k.strip_suffix(".tags"))
        {
            if serde_json::from_str::<Copy>(json).is_ok_and(|c| c.waiting() > 0 || c.needs_closed_clean) {
                to_resume.insert(key.to_string());
            }
        }
        if let Some(key) = name
            .strip_prefix(PERSON_PREFIX)
            .and_then(|k| k.strip_suffix(".collections"))
        {
            if !crate::personal_collections::closed_deleted_uris(s, key).is_empty() {
                to_resume.insert(key.to_string());
            }
        }
    }
    for key in to_resume {
        finish_later(s, &key, request_started(s));
    }
}

pub(crate) async fn all_tags(s: &Arc<NodeState>, key: &str) -> Result<Vec<TagEntry>, ApiError> {
    Ok(list(s, key, None).await?.0.tags)
}

pub(crate) type PersonTagFetches =
    std::sync::Mutex<HashMap<String, tokio::sync::broadcast::Sender<Result<(Vec<TagEntry>, bool), String>>>>;

struct PersonTagFetchGuard(Arc<NodeState>, String);

impl Drop for PersonTagFetchGuard {
    fn drop(&mut self) {
        if let Ok(mut fetches) = self.0.person_tag_fetches.lock() {
            fetches.remove(&self.1);
        }
    }
}

pub(crate) async fn wait_all_tags_checked(
    s: &Arc<NodeState>,
    key: &str,
    wait: Duration,
) -> Result<(Vec<TagEntry>, bool), String> {
    let norm = key.trim_start_matches("pubky").to_string();
    let mut rx = {
        let mut fetches = s.person_tag_fetches.lock().expect("person_tag_fetches");
        if let Some(tx) = fetches.get(&norm) {
            tx.subscribe()
        } else {
            let (tx, rx) = tokio::sync::broadcast::channel(1);
            fetches.insert(norm.clone(), tx.clone());
            #[cfg(test)]
            s.started_tag_fetches
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let s_task = s.clone();
            let key_task = key.to_string();
            let norm_task = norm.clone();
            tokio::spawn(async move {
                let guard = PersonTagFetchGuard(s_task.clone(), norm_task);
                let res = all_tags_checked(&s_task, &key_task).await;
                drop(guard);
                let _ = tx.send(res);
            });
            rx
        }
    };
    match tokio::time::timeout(wait, rx.recv()).await {
        Ok(Ok(res)) => res,
        Ok(Err(_)) => Err("Pubky did not answer.".into()),
        Err(_) => Err("Pubky did not answer in time.".into()),
    }
}

pub(crate) async fn all_tags_checked(s: &Arc<NodeState>, key: &str) -> Result<(Vec<TagEntry>, bool), String> {
    let Json(res) = list(s, key, None).await.map_err(|e| e.message)?;
    let partial = res.homeserver.is_some_and(|hs| hs.lost || hs.stale);
    if res.tags.is_empty() && partial {
        return Err("Pubky did not answer.".into());
    }
    Ok((res.tags, partial))
}

pub(crate) async fn list(s: &Arc<NodeState>, key: &str, filter_uri: Option<&str>) -> ApiResult<Tags> {
    let started = request_started(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    require_access(s, key, started)?;
    let mut w = Work::new(s, key, started);
    let (c, hs) = sync_copy(s, key, started, &mut w, false, &_one).await?;
    Ok(Json(Tags {
        uri: filter_uri.map(str::to_string),
        tags: tag_entries(s, key, &c, filter_uri),
        needs_match: false,
        homeserver: Some(hs),
    }))
}

fn changed(uri: &str, label: &str, tagged: bool) -> Response {
    Json(TagChanged {
        uri: uri.to_string(),
        label: label.to_string(),
        tagged,
        removed: None,
        kept: 0,
    })
    .into_response()
}

/// Sends what `c` has waiting now, as far as this request goes, and leaves the rest to
/// [`finish_later`]. `Some`: the homeserver refused the grant (the changes keep waiting).
async fn send(
    s: &Arc<NodeState>,
    key: &str,
    c: &mut Copy,
    started: u64,
    w: &mut Work<'_>,
) -> Result<Option<Response>, ApiError> {
    // (kept first: a node that stops here still knows what was asked)
    save(s, key, c, started).await?;
    let closed_uris = crate::personal_collections::closed_collection_uris(s, key);
    let stop = push(backend(s).as_ref(), s, key, c, w, &closed_uris).await?;
    save(s, key, c, started).await?;
    match stop {
        Some(Stop::Lost) => return Ok(Some(needs_connect(true))),
        Some(Stop::Later) => finish_later(s, key, started),
        None if c.waiting() > 0 => finish_later(s, key, started),
        None => {}
    }
    Ok(None)
}

pub(crate) async fn put(s: &Arc<NodeState>, key: &str, url: &str, label: &str) -> Result<Response, ApiError> {
    let started = request_started(s);
    let b = backend(s);
    let lock = person_lock(s, key);
    let one = lock.lock().await;
    require_access(s, key, started)?;
    if let Some(post_id) = crate::playlists::own_post_id(url, key) {
        if let Some(resp) =
            crate::personal_collections::ensure_public_for_tag_locked(s, key, &post_id, started, &one).await?
        {
            return Ok(resp);
        }
    }
    let mut w = Work::new(s, key, started);
    if !w.may_tag(b.as_ref()).await {
        return Ok(needs_connect(false));
    }
    let mut c = load(s, key)?;
    if is_lost(s, key)? {
        return Ok(needs_connect(true));
    }
    let (tag, id) = make_tag_url(url, &normal_label(label)?)?;
    let age = pm_library::db::now_unix() - c.read_at;
    // (only from a copy just read: another app may have taken it off since)
    let fresh = (0..FRESH_SECS).contains(&age);
    // Kept under another address of the same song already: that tag stays the one
    let song = addresses_of(s, &c, &tag.uri);
    let there = |t: &PersonalTag| t.label == tag.label && song.has(&t.uri) && (t.id != id || !t.pending);
    if fresh && c.shown().any(there) {
        return Ok(changed(&tag.uri, &tag.label, true));
    }
    let path = pubky_social_specs::PubkySocialTag::create_path(&id);
    let val = serde_json::to_value(&tag).expect("tag serializes");
    let pending = match w.call(b.write(key, &path, &val)).await? {
        Ok(Ok(())) => false,
        Ok(Err(why)) => return Err(ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, why)),
        Err(Stop::Lost) => return Ok(needs_connect(true)),
        Err(Stop::Later) => true,
    };
    c.pending_deletes.retain(|d| d != &id);
    c.items.retain(|t| t.id != id);
    c.items.push(PersonalTag {
        id,
        uri: tag.uri.clone(),
        label: tag.label.clone(),
        created_at: tag.created_at,
        pending,
        replaced_by: None,
    });
    save(s, key, &c, started).await?;
    if pending {
        finish_later(s, key, started);
    }
    Ok(changed(&tag.uri, &tag.label, true))
}

/// The answer while the node doesn't know all of a person's tags: a change of every item with a
/// label would miss the rest and say it was done.
fn not_whole(c: &Copy) -> Option<ApiError> {
    let why = if c.unread {
        "Your tags are still being read from your homeserver. Try again in a moment."
    } else if c.read_at == 0 {
        "Your homeserver hasn't listed your tags yet, so not every item with this tag is known here. Nothing was changed."
    } else {
        return None;
    };
    Some(ApiError::new(StatusCode::SERVICE_UNAVAILABLE, why))
}

fn is_bulk_editable_uri(s: &NodeState, key: &str, uri: &str) -> bool {
    let Some(post_u) = pm_pubky::schemas::post_uri(uri) else {
        return true;
    };
    let mut known = crate::personal_collections::known_collection_uris(s, key);
    known.extend(crate::personal::bookmarked_known_collections(s, key));
    known.contains(&post_u) || known.contains(uri)
}

pub(crate) async fn delete(
    s: &Arc<NodeState>,
    key: &str,
    target_uri: Option<&str>,
    label: &str,
    exact: bool,
) -> Result<Response, ApiError> {
    let started = request_started(s);
    let b = backend(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    require_access(s, key, started)?;
    let mut w = Work::new(s, key, started);
    let connected = w.may_tag(b.as_ref()).await;
    let mut c = load(s, key)?;
    if connected && is_lost(s, key)? {
        return Ok(needs_connect(true));
    }
    if connected && target_uri.is_none() {
        let (now, state) = sync_copy(s, key, started, &mut w, false, &_one).await?;
        if state.lost {
            return Ok(needs_connect(true));
        }
        if let Some(e) = not_whole(&now) {
            return Err(e);
        }
        c = now;
    }
    let song = target_uri.map(|u| {
        if exact {
            SongAddresses::only(u)
        } else {
            addresses_of(s, &c, u)
        }
    });
    let here = |t: &PersonalTag| match &song {
        Some(a) => a.has(&t.uri),
        None => is_bulk_editable_uri(s, key, &t.uri),
    };
    let label = if target_uri.is_none() {
        stored_label_with_fallback(
            c.shown().filter(|t| here(t)).map(|t| t.label.as_str()),
            c.shown().map(|t| t.label.as_str()),
            label,
        )?
    } else {
        stored_label(c.shown().filter(|t| here(t)).map(|t| t.label.as_str()), label)?
    };
    let kept = if target_uri.is_none() {
        c.shown()
            .filter(|t| t.label == label && !is_bulk_editable_uri(s, key, &t.uri))
            .map(|t| t.uri.as_str())
            .collect::<HashSet<_>>()
            .len()
    } else {
        0
    };
    let mut out: HashSet<String> = c
        .shown()
        .filter(|t| t.label == label && here(t))
        .map(|t| t.id.clone())
        .collect();
    let removed = out.len();
    if !out.is_empty() {
        // (renamed to this one and not yet gone from the homeserver: they go too, not come back)
        out = c.with_earlier(out);
        c.items.retain(|t| !out.contains(&t.id));
        c.pending_deletes.retain(|d| !out.contains(d));
        c.pending_deletes.extend(out);
        if connected {
            if let Some(refused) = send(s, key, &mut c, started, &mut w).await? {
                return Ok(refused);
            }
        } else {
            save(s, key, &c, started).await?;
        }
    }
    Ok(Json(TagChanged {
        uri: target_uri.unwrap_or_default().to_string(),
        label,
        tagged: false,
        removed: target_uri.is_none().then_some(removed),
        kept,
    })
    .into_response())
}

/// Persists `needs_closed_clean = true` under `person_lock` alongside Make private / Delete
/// (`l L1`), so disconnects/restarts never lose cleanup work.
pub(crate) async fn mark_closed_clean_locked(
    s: &NodeState,
    key: &str,
    started: u64,
    _held: &tokio::sync::MutexGuard<'_, ()>,
) -> Result<(), ApiError> {
    let mut c = load(s, key)?;
    if !c.needs_closed_clean {
        c.needs_closed_clean = true;
        save(s, key, &c, started).await?;
    }
    Ok(())
}

/// Persists `needs_closed_clean = true` and starts background cleanup when a collection read
/// discovers a newly private or deleted collection (`l L1`).
pub(crate) async fn start_closed_clean_locked(
    s: &Arc<NodeState>,
    key: &str,
    started: u64,
    held: &tokio::sync::MutexGuard<'_, ()>,
) -> Result<(), ApiError> {
    mark_closed_clean_locked(s, key, started, held).await?;
    finish_later(s, key, started);
    Ok(())
}

/// Cleans local and remote tags pointing at a just-unshared or deleted collection `id`; if the
/// close is still pending, marks `needs_closed_clean` and starts `finish_later` (`l M3`).
pub(crate) async fn clean_closed(s: &Arc<NodeState>, key: &str, id: &str) -> Result<(), ApiError> {
    let started = request_started(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    require_access(s, key, started)?;
    let still_pending = crate::personal_collections::close_status(s, key, id);
    if still_pending {
        let mut c = load(s, key)?;
        c.needs_closed_clean = true;
        save(s, key, &c, started).await?;
        finish_later(s, key, started);
        return Ok(());
    }
    let mut w = Work::new(s, key, started);
    let _ = sync_copy_inner(s, key, started, &mut w, true, &_one).await?;
    Ok(())
}

pub(crate) async fn bulk(
    s: &Arc<NodeState>,
    key: &str,
    tracks: Vec<pm_model::Track>,
    label: &str,
) -> Result<Response, ApiError> {
    let label = normal_label(label)?;
    let started = request_started(s);
    let b = backend(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    require_access(s, key, started)?;
    let mut w = Work::new(s, key, started);
    if !w.may_tag(b.as_ref()).await {
        return Ok(needs_connect(false));
    }
    let mut c = load(s, key)?;
    if is_lost(s, key)? {
        return Ok(needs_connect(true));
    }
    let mut out = BulkTagged {
        label: label.clone(),
        ..Default::default()
    };
    let known: HashSet<String> = c.shown().map(|t| t.id.clone()).collect();
    let mut new: HashSet<String> = HashSet::new();
    let mut seen: HashSet<String> = HashSet::new();
    for t in tracks {
        let Some(uri) = t.publishable_uri() else {
            out.skipped_no_identity += 1;
            continue;
        };
        let (tag, id) = make_tag(uri, &label)?;
        if !seen.insert(id.clone()) {
            continue;
        }
        if known.contains(&id) {
            out.already += 1;
            continue;
        }
        c.pending_deletes.retain(|d| d != &id);
        c.items.retain(|t| t.id != id);
        c.items.push(PersonalTag {
            id: id.clone(),
            uri: tag.uri,
            label: tag.label,
            created_at: tag.created_at,
            pending: true,
            replaced_by: None,
        });
        new.insert(id);
    }
    if let Some(refused) = send(s, key, &mut c, started, &mut w).await? {
        return Ok(refused);
    }
    for t in c.items.iter().filter(|t| new.contains(&t.id)) {
        out.tagged += 1;
        out.waiting += u64::from(t.pending);
    }
    out.refused = new.len() as u64 - out.tagged;
    Ok(Json(out).into_response())
}

/// Rename or merge tags on a listener's homeserver. Every item gets the new tag written (also one
/// that seems to have it: the node's copy may be behind), and its old one goes only after that.
pub(crate) async fn rename_or_merge(
    s: &Arc<NodeState>,
    key: &str,
    sources: &[String],
    to: &str,
) -> Result<Response, ApiError> {
    let to_label = normal_label(to)?;
    let started = request_started(s);
    let b = backend(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    require_access(s, key, started)?;
    let mut w = Work::new(s, key, started);
    if !w.may_tag(b.as_ref()).await {
        return Ok(needs_connect(false));
    }
    let (mut c, state) = sync_copy(s, key, started, &mut w, false, &_one).await?;
    if state.lost {
        return Ok(needs_connect(true));
    }
    if let Some(e) = not_whole(&c) {
        return Err(e);
    }
    let from = crate::tags::source_labels_with_fallback(
        c.shown()
            .filter(|t| is_bulk_editable_uri(s, key, &t.uri))
            .map(|t| t.label.as_str()),
        c.shown().map(|t| t.label.as_str()),
        sources,
        &to_label,
    )?;
    let old: HashMap<String, String> = c
        .shown()
        .filter(|t| from.contains(&t.label) && is_bulk_editable_uri(s, key, &t.uri))
        .map(|t| (t.id.clone(), t.uri.clone()))
        .collect();
    let mut out = TagEditReport {
        to: to_label.clone(),
        updated: old.values().collect::<HashSet<_>>().len(),
        ..Default::default()
    };
    let mut new_of: HashMap<String, String> = HashMap::new();
    for uri in old.values() {
        if new_of.contains_key(uri) {
            continue;
        }
        let valid_url = MusicUri::parse(uri)
            .map(|u| u.to_url())
            .ok()
            .or_else(|| pm_pubky::schemas::post_uri(uri))
            .ok_or_else(|| ApiError::bad_request(format!("{uri}: unsupported tag target")))?;
        let (tag, id) = make_tag_url(&valid_url, &to_label)?;
        new_of.insert(uri.clone(), id.clone());
        c.pending_deletes.retain(|d| d != &id);
        match c.items.iter_mut().find(|t| t.id == id) {
            Some(t) => {
                t.pending = true;
                t.replaced_by = None;
            }
            None => {
                out.added += 1;
                c.items.push(PersonalTag {
                    id,
                    uri: tag.uri,
                    label: tag.label,
                    created_at: tag.created_at,
                    pending: true,
                    replaced_by: None,
                });
            }
        }
    }
    for t in &mut c.items {
        if old.contains_key(&t.id) {
            t.replaced_by = new_of.get(&t.uri).cloned();
        }
    }
    if let Some(refused) = send(s, key, &mut c, started, &mut w).await? {
        return Ok(refused);
    }
    let mut kept: HashSet<&str> = HashSet::new();
    let mut there = 0;
    for t in c.items.iter().filter(|t| old.contains_key(&t.id)) {
        there += 1;
        if t.replaced_by.is_some() {
            out.waiting += 1;
        } else {
            kept.insert(&t.uri);
        }
    }
    out.kept = kept.len();
    out.removed = old.len() - there;
    Ok(Json(out).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::personal::{PersonalError, PersonalHomeserver};
    use axum::body::Body;
    use axum::http::Request;
    use http_body_util::BodyExt;
    use std::collections::BTreeMap;
    use std::sync::Mutex;
    use tower::ServiceExt;

    #[derive(Default)]
    struct MockTagHomeserver {
        files: Mutex<BTreeMap<String, Vec<u8>>>,
        fail_write_after: Mutex<Option<usize>>,
        /// A label the homeserver never takes.
        rejects: Mutex<Option<String>>,
        reads: std::sync::atomic::AtomicUsize,
        no_tags_folder: std::sync::atomic::AtomicBool,
        no_listing: std::sync::atomic::AtomicBool,
        no_remove: std::sync::atomic::AtomicBool,
        no_list_sub: Mutex<Option<String>>,
        no_read_sub: Mutex<Option<String>>,
        no_remove_sub: Mutex<Option<String>>,
        listed_dirs: Mutex<Vec<String>>,
        delay_list_sub: Mutex<Option<(String, Duration)>>,
        #[allow(clippy::type_complexity)]
        on_list: Mutex<Option<Box<dyn FnMut(&str, &str, &MockTagHomeserver) + Send>>>,
    }

    impl MockTagHomeserver {
        fn keys_under(&self, prefix: &str) -> Vec<String> {
            self.files
                .lock()
                .unwrap()
                .keys()
                .filter(|k| k.starts_with(prefix))
                .cloned()
                .collect()
        }
    }

    #[async_trait::async_trait]
    impl PersonalHomeserver for MockTagHomeserver {
        fn connected(&self, _key: &str) -> bool {
            true
        }
        async fn disconnect(&self, _key: &str) -> Result<(), String> {
            Ok(())
        }
        async fn bookmarks(
            &self,
            _key: &str,
            known: &[(String, i64)],
        ) -> Result<Vec<(String, i64)>, PersonalError> {
            Ok(known.to_vec())
        }
        async fn put_bookmark(&self, _key: &str, _uri: &str, _at: i64) -> Result<(), PersonalError> {
            Ok(())
        }
        async fn delete_bookmark(&self, _key: &str, _uri: &str) -> Result<(), PersonalError> {
            Ok(())
        }
        async fn list(&self, key: &str, dir: &str, _expected: bool) -> Result<Vec<String>, PersonalError> {
            self.listed_dirs.lock().unwrap().push(dir.to_string());
            if let Some(mut hook) = self.on_list.lock().unwrap().take() {
                hook(key, dir, self);
            }
            let delay = self
                .delay_list_sub
                .lock()
                .unwrap()
                .as_ref()
                .and_then(|(sub, d)| dir.contains(sub).then_some(*d));
            if let Some(d) = delay {
                tokio::time::sleep(d).await;
            }
            if self.no_listing.load(std::sync::atomic::Ordering::SeqCst)
                || self
                    .no_list_sub
                    .lock()
                    .unwrap()
                    .as_deref()
                    .is_some_and(|s| dir.contains(s))
            {
                return Err(PersonalError::Unreachable("no answer".into()));
            }
            let prefix = format!("{key}:{dir}");
            Ok(self
                .files
                .lock()
                .unwrap()
                .keys()
                .filter(|k| k.starts_with(&prefix))
                .map(|k| k[key.len() + 1..].to_string())
                .collect())
        }
        async fn may_tag(&self, _key: &str) -> bool {
            !self.no_tags_folder.load(std::sync::atomic::Ordering::SeqCst)
        }
        async fn read(&self, key: &str, path: &str) -> Result<Option<Vec<u8>>, PersonalError> {
            self.reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if self
                .no_read_sub
                .lock()
                .unwrap()
                .as_deref()
                .is_some_and(|s| path.contains(s))
            {
                return Err(PersonalError::Unreachable("injected read failure".into()));
            }
            Ok(self.files.lock().unwrap().get(&format!("{key}:{path}")).cloned())
        }
        async fn write(&self, key: &str, path: &str, body: &serde_json::Value) -> Result<(), PersonalError> {
            if self
                .rejects
                .lock()
                .unwrap()
                .as_deref()
                .is_some_and(|l| body["label"] == l)
            {
                return Err(PersonalError::Rejected("not this one".into()));
            }
            {
                let mut left = self.fail_write_after.lock().unwrap();
                if let Some(n) = *left {
                    if n == 0 {
                        return Err(PersonalError::Unreachable("injected write failure".into()));
                    }
                    *left = Some(n - 1);
                }
            }
            self.files
                .lock()
                .unwrap()
                .insert(format!("{key}:{path}"), serde_json::to_vec(body).unwrap());
            Ok(())
        }
        async fn remove(&self, key: &str, path: &str) -> Result<(), PersonalError> {
            if self.no_remove.load(std::sync::atomic::Ordering::SeqCst)
                || self
                    .no_remove_sub
                    .lock()
                    .unwrap()
                    .as_deref()
                    .is_some_and(|s| path.contains(s))
            {
                return Err(PersonalError::Unreachable("injected remove error".into()));
            }
            self.files.lock().unwrap().remove(&format!("{key}:{path}"));
            Ok(())
        }
    }

    async fn call_as(
        app: &axum::Router,
        method: &str,
        uri: &str,
        token: Option<&str>,
        body: Option<serde_json::Value>,
    ) -> (StatusCode, serde_json::Value) {
        let mut req = Request::builder().method(method).uri(uri);
        if let Some(t) = token {
            req = req.header("authorization", format!("Bearer {t}"));
        }
        let body = match body {
            Some(v) => {
                req = req.header("content-type", "application/json");
                Body::from(v.to_string())
            }
            None => Body::empty(),
        };
        let resp = app.clone().oneshot(req.body(body).unwrap()).await.unwrap();
        let st = resp.status();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let v = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
        (st, v)
    }

    #[tokio::test]
    async fn listener_tags_stay_on_own_homeserver_and_rename_writes_before_delete() {
        let dir = tempfile::tempdir().unwrap();
        let listener_key = "b".repeat(52);
        let nexus = axum::Router::new().route(
            "/nexus/v0/stream/users/by_ids",
            axum::routing::post(|| async { Json(serde_json::json!([crate::tests::followed_user(&"a".repeat(52), true), crate::tests::followed_user(&"c".repeat(52), false)])) }),
        ).route(
            "/nexus/v0/stream/resources/by_ids",
            axum::routing::post(|| async {
                Json(serde_json::json!([{
                    "resource": {"id": "r1", "uri": "https://musicbrainz.org/isrc/USBBB1111111"},
                    "tags": [
                        {"label": "friend-tag", "taggers": ["a".repeat(52)], "taggers_count": 1, "relationship": false},
                        {"label": "stranger-tag", "taggers": ["c".repeat(52)], "taggers_count": 1, "relationship": true}
                    ]
                }]))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, nexus).await.unwrap() });
        let pubky = pm_pubky::config::PmPubkyConfig {
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s = crate::tests::state_with(dir.path(), Some("owner-secret"), pubky).await;
        s.set_contact("test@example.org").unwrap();
        s.library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people": [
                    {"key": listener_key, "access": "music", "music_enabled": true, "added_at": 1}
                ]})
                .to_string(),
            )
            .unwrap();
        let store = Arc::new(MockTagHomeserver::default());
        s.set_personal_homeserver(store.clone());
        let l_tok = crate::accounts::mint(&s, &listener_key).unwrap();

        let (t1, t2) = {
            let lib = s.library.lock().unwrap();
            let mut tr1 = crate::tests::untagged_track(dir.path().join("1.flac"), "First", "Art");
            tr1.canonical = Some((
                pm_model::MusicUri::Isrc {
                    isrc: pm_model::Isrc::parse("USBBB1111111").unwrap(),
                },
                pm_model::Confidence::TaggedIsrc,
            ));
            tr1.genres = vec!["Ambient".into()];
            let mut tr2 = crate::tests::untagged_track(dir.path().join("2.flac"), "Second", "Art");
            tr2.canonical = Some((
                pm_model::MusicUri::Isrc {
                    isrc: pm_model::Isrc::parse("USBBB2222222").unwrap(),
                },
                pm_model::Confidence::TaggedIsrc,
            ));
            let t1 = lib.upsert_track(&tr1).unwrap().0;
            let t2 = lib.upsert_track(&tr2).unwrap().0;
            (t1, t2)
        };

        let app = crate::router(s.clone());
        // Owner puts a tag on t1: invisible to listener, and listener's tags never touch owner's DB.
        let (st, _) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some("owner-secret"),
            Some(serde_json::json!({"track_id": t1, "label": "owner-only"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);

        // Listener tags t1 and t2.
        let (st, _) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&l_tok),
            Some(serde_json::json!({"track_id": t1, "label": "late-night"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let (st, _) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&l_tok),
            Some(serde_json::json!({"track_id": t2, "label": "late-night"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let (st, _) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&l_tok),
            Some(serde_json::json!({"track_id": t2, "label": "deep"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);

        let paths = store.keys_under(&format!("{listener_key}:/pub/social/v1/tags/"));
        assert_eq!(paths.len(), 3, "wrote 3 tag objects on listener's homeserver");

        // Owner still has ONLY "owner-only".
        {
            let lib = s.library.lock().unwrap();
            let owner_tags: Vec<String> = lib
                .list_tags(None)
                .unwrap()
                .into_iter()
                .map(|r| r.label)
                .collect();
            assert_eq!(owner_tags, vec!["owner-only"]);
        }

        // Suggestions for t1 as listener: mine ("deep"), following ("friend-tag", not "stranger-tag"), genre ("ambient").
        let (st, sug) = call_as(
            &app,
            "GET",
            &format!("/v1/tags/suggestions?track_id={t1}"),
            Some(&l_tok),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{sug}");
        assert_eq!(sug["mine"][0]["label"], "deep");
        assert_eq!(sug["following"][0]["label"], "friend-tag");
        assert_eq!(sug["following"].as_array().unwrap().len(), 1);
        assert_eq!(sug["genres"][0]["label"], "ambient");

        // Rename stops at the 2nd homeserver write: every old tag is still on the homeserver, and
        // the answer says what waits.
        *store.fail_write_after.lock().unwrap() = Some(1);
        let (st, cut) = call_as(
            &app,
            "POST",
            "/v1/tags/rename",
            Some(&l_tok),
            Some(serde_json::json!({"from": "late-night", "to": "afterhours"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(cut["waiting"], 2, "{cut}");
        let old_there = |label: &str| {
            let files = store.files.lock().unwrap();
            let has = |v: &&Vec<u8>| String::from_utf8_lossy(v).contains(label);
            files.values().filter(has).count()
        };
        assert_eq!(
            old_there("late-night"),
            2,
            "all old tags are there while a write failed"
        );
        *store.fail_write_after.lock().unwrap() = None;

        // The rest goes by itself, then a merge of "afterhours" + "deep" into "nightshift".
        for _ in 0..200 {
            if old_there("late-night") == 0 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        assert_eq!((old_there("late-night"), old_there("afterhours")), (0, 2));
        let (st, rep) = call_as(
            &app,
            "POST",
            "/v1/tags/merge",
            Some(&l_tok),
            Some(serde_json::json!({"sources": ["late-night", "afterhours", "deep"], "to": "nightshift"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{rep}");
        assert_eq!(rep["to"], "nightshift");
        assert_eq!(rep["removed"], 3);

        let (_, listed) = call_as(&app, "GET", "/v1/tags", Some(&l_tok), None).await;
        let labels: Vec<&str> = listed["tags"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["label"].as_str().unwrap())
            .collect();
        assert_eq!(labels, vec!["nightshift", "nightshift"]);
        assert_eq!(
            store
                .keys_under(&format!("{listener_key}:/pub/social/v1/tags/"))
                .len(),
            2
        );

        // Label-wide delete removes both remaining tags on homeserver.
        let (st, _) = call_as(&app, "DELETE", "/v1/tags?label=nightshift", Some(&l_tok), None).await;
        assert_eq!(st, StatusCode::OK);
        assert!(store
            .keys_under(&format!("{listener_key}:/pub/social/v1/tags/"))
            .is_empty());

        // Shared lost state: mark_lost blocks tag writes (409 needs_connect), and clearing it allows sync again.
        mark_lost(&s, &listener_key, "fixture revoked", request_started(&s))
            .await
            .unwrap();
        let (st, lost_body) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&l_tok),
            Some(serde_json::json!({"track_id": t1, "label": "blocked"})),
        )
        .await;
        assert_eq!(st, StatusCode::CONFLICT, "{lost_body}");
        assert_eq!(lost_body["lost"], true);
        assert_eq!(lost_body["needs_connect"], true);

        // Simulated Ring re-approval clears lost on bookmarks copy -> unblocks tags too.
        let mut bm: serde_json::Value = serde_json::from_str(
            &s.library
                .lock()
                .unwrap()
                .get_setting(&format!("person.{listener_key}.bookmarks"))
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        bm["lost"] = serde_json::json!(false);
        s.library
            .lock()
            .unwrap()
            .set_setting(
                &format!("person.{listener_key}.bookmarks"),
                &serde_json::to_string(&bm).unwrap(),
            )
            .unwrap();
        let (st, _) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&l_tok),
            Some(serde_json::json!({"track_id": t1, "label": "restored"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let _ = call_as(&app, "DELETE", "/v1/tags?label=restored", Some(&l_tok), None).await;

        // Listener can open /v1/home/tag when clicking a tag chip.
        let (st, _) = call_as(&app, "GET", "/v1/home/tag?labels=nightshift", Some(&l_tok), None).await;
        assert_eq!(st, StatusCode::OK);

        // Party guest and app passwords are both denied tag writes.
        let guest = crate::accounts::Caller {
            role: crate::accounts::Role::Guest,
            key: None,
        };
        let app_caller = crate::accounts::Caller {
            role: crate::accounts::Role::App,
            key: None,
        };
        assert!(crate::access::decide_path(&s, &guest, &axum::http::Method::PUT, "/tags").is_some());
        assert!(crate::access::decide_path(&s, &app_caller, &axum::http::Method::PUT, "/tags").is_some());
        assert!(crate::access::decide_path(&s, &guest, &axum::http::Method::POST, "/tags/rename").is_some());
        assert!(
            crate::access::decide_path(&s, &app_caller, &axum::http::Method::POST, "/tags/merge").is_some()
        );
    }

    /// A listener, their homeserver stand-in and `n` songs they can tag.
    async fn listener_with(
        n: usize,
    ) -> (
        tempfile::TempDir,
        Arc<NodeState>,
        Arc<MockTagHomeserver>,
        String,
        Vec<i64>,
    ) {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state_with(dir.path(), Some("owner-secret"), Default::default()).await;
        let people: Vec<serde_json::Value> = ["b", "d"]
            .iter()
            .map(|k| serde_json::json!({"key": k.repeat(52), "access": "music", "music_enabled": true, "added_at": 1}))
            .collect();
        let songs = {
            let lib = s.library.lock().unwrap();
            lib.set_setting("people", &serde_json::json!({ "people": people }).to_string())
                .unwrap();
            (0..n)
                .map(|i| {
                    let mut t =
                        crate::tests::untagged_track(dir.path().join(format!("{i}.flac")), "Song", "Art");
                    let isrc = pm_model::Isrc::parse(&format!("USBBB{i:07}")).unwrap();
                    t.canonical = Some((MusicUri::Isrc { isrc }, pm_model::Confidence::TaggedIsrc));
                    lib.upsert_track(&t).unwrap().0
                })
                .collect()
        };
        let store = Arc::new(MockTagHomeserver::default());
        s.set_personal_homeserver(store.clone());
        let token = crate::accounts::mint(&s, &"b".repeat(52)).unwrap();
        (dir, s, store, token, songs)
    }

    /// Gil, 2027-01-01: "Tags don't show directly after adding locally". A tag added from a service's
    /// link is saved under the song's MusicBrainz recording or ISRC; the page asks with the link. The
    /// same for the node's owner and for a listener, each with their own tags.
    #[tokio::test]
    async fn a_tag_just_added_is_on_the_link_it_was_added_from_for_owner_and_listener() {
        use crate::song_identity::{save_isrc_recordings, save_link_identity_with, CachedLinkMeta};
        let (_dir, s, store, listener, _) = listener_with(0).await;
        let (r1, r2) = (
            "11111111-1111-4111-8111-111111111101",
            "11111111-1111-4111-8111-111111111102",
        );
        let (one, remix, several) = ("GBSIN0000001", "GBREM0000002", "GBAMB0000003");
        let (tidal, qobuz) = ("https://tidal.com/track/101", "https://open.qobuz.com/track/201");
        {
            let lib = s.library.lock().unwrap();
            let meta = CachedLinkMeta {
                title: Some("Dawn Song".into()),
                ..Default::default()
            };
            let know = |u: &str, i: Option<&str>| {
                save_link_identity_with(&lib, u, i, None, Some(&meta), false, i.is_none())
            };
            know(tidal, Some(one));
            know(qobuz, Some(one));
            know("https://tidal.com/track/102", Some(remix));
            know("https://tidal.com/track/103", None);
            know("https://tidal.com/track/202", Some("GBEXM0000067"));
            know("https://tidal.com/track/301", Some(several));
            let two = Some("GBTWO0000004");
            know("https://tidal.com/track/403", two);
            for (u, m) in [
                (
                    "https://tidal.com/track/401",
                    "11111111-1111-4111-8111-111111111103",
                ),
                (
                    "https://open.qobuz.com/track/402",
                    "11111111-1111-4111-8111-111111111104",
                ),
            ] {
                save_link_identity_with(&lib, u, two, Some(m), Some(&meta), false, false);
            }
            save_isrc_recordings(&lib, one, &[r1.into()]);
            save_isrc_recordings(&lib, remix, &[r2.into()]);
            save_isrc_recordings(&lib, several, &[r1.into(), r2.into()]);
            save_isrc_recordings(&lib, "GBEXM0000067", &[]);
        }
        let rec1 = format!("https://musicbrainz.org/recording/{r1}");
        let rec2 = format!("https://musicbrainz.org/recording/{r2}");
        let app = crate::router(s.clone());
        let enc = |u: &str| url::form_urlencoded::byte_serialize(u.as_bytes()).collect::<String>();
        for token in ["owner-secret", listener.as_str()] {
            let on = async |uri: &str| {
                let at = format!("/v1/tags?uri={}", enc(uri));
                let (st, v) = call_as(&app, "GET", &at, Some(token), None).await;
                assert_eq!(st, StatusCode::OK, "{v}");
                let tags = v["tags"].as_array().unwrap();
                let mut l: Vec<String> = tags.iter().map(|t| t["label"].as_str().unwrap().into()).collect();
                l.sort();
                l
            };
            let tag = async |uri: &str, label: &str| {
                let body = serde_json::json!({ "uri": uri, "label": label });
                let (st, v) = call_as(&app, "PUT", "/v1/tags", Some(token), Some(body)).await;
                assert_eq!(st, StatusCode::OK, "{v}");
                v["uri"].as_str().unwrap().to_string()
            };
            let untag = async |uri: &str, label: &str| {
                let at = format!("/v1/tags?uri={}&label={label}", enc(uri));
                let (st, v) = call_as(&app, "DELETE", &at, Some(token), None).await;
                assert_eq!(st, StatusCode::OK, "{v}");
            };
            let kept = async |label: &str| {
                let (_, v) = call_as(&app, "GET", "/v1/tags", Some(token), None).await;
                let tags = v["tags"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|t| t["label"] == label);
                tags.map(|t| t["uri"].as_str().unwrap().to_string())
                    .collect::<Vec<_>>()
            };
            assert_eq!(tag(tidal, "dawn").await, rec1, "{token}");
            for uri in [tidal, qobuz, &rec1] {
                assert_eq!(on(uri).await, ["dawn"], "{token} {uri}");
            }
            // The same label twice, and a tag from before songs had one address, are one tag
            tag(qobuz, "Dawn").await;
            assert_eq!(kept("dawn").await, std::slice::from_ref(&rec1), "{token}");
            if token == "owner-secret" {
                let lib = s.library.lock().unwrap();
                let (t, id) = make_tag_url(tidal, "old").unwrap();
                lib.add_tag(&id, &t.uri, &t.label, t.created_at).unwrap();
            } else {
                put_there(&store, tidal, "old");
                let mut c = load(&s, &"b".repeat(52)).unwrap();
                c.read_at = 0; // (the next read asks the homeserver)
                let json = serde_json::to_string(&c).unwrap();
                let lib = s.library.lock().unwrap();
                lib.set_setting(&copy_key(&"b".repeat(52)), &json).unwrap();
            }
            assert_eq!(on(&rec1).await, ["dawn", "old"], "{token}");
            tag(&rec1, "old").await;
            assert_eq!(kept("old").await, [tidal], "{token}");
            // Removed right after adding, and from the other address: gone everywhere
            untag(tidal, "dawn").await;
            untag(&rec1, "old").await;
            for uri in [tidal, qobuz, &rec1] {
                assert!(on(uri).await.is_empty(), "{token} {uri}");
            }
            // The remix never has the original's tag
            tag("https://tidal.com/track/102", "club").await;
            assert_eq!(on("https://tidal.com/track/102").await, ["club"], "{token}");
            assert!(on(tidal).await.is_empty(), "{token}");
            // An ISRC only, and neither
            let at = tag("https://tidal.com/track/202", "late").await;
            assert_eq!(at, "https://musicbrainz.org/isrc/GBEXM0000067", "{token}");
            assert_eq!(on("https://tidal.com/track/202").await, ["late"], "{token}");
            tag("https://tidal.com/track/103", "bare").await;
            assert_eq!(on("https://tidal.com/track/103").await, ["bare"], "{token}");
            // An ISRC of two recordings: on the link it was added from and on neither recording
            tag("https://tidal.com/track/301", "mixed").await;
            assert_eq!(on("https://tidal.com/track/301").await, ["mixed"], "{token}");
            assert!(on(&rec1).await.is_empty(), "{token}");
            assert_eq!(on(&rec2).await, ["club"], "{token}");
            // An ISRC of two songs that only their links tell (MusicBrainz was never asked): the same
            tag("https://tidal.com/track/403", "unsure").await;
            assert_eq!(
                kept("unsure").await,
                ["https://musicbrainz.org/isrc/GBTWO0000004"],
                "{token}"
            );
            for of_two in ["https://tidal.com/track/401", "https://open.qobuz.com/track/402"] {
                assert!(on(of_two).await.is_empty(), "{token} {of_two}");
            }
            // Moved from the link to the recording: off the link only, and the recording keeps it
            tag(&rec2, "moved").await;
            if token == "owner-secret" {
                let lib = s.library.lock().unwrap();
                let (t, id) = make_tag_url("https://tidal.com/track/102", "moved").unwrap();
                lib.add_tag(&id, &t.uri, &t.label, t.created_at).unwrap();
            }
            let at = enc("https://tidal.com/track/102");
            let at = format!("/v1/tags?uri={at}&label=moved&exact=1");
            let (st, v) = call_as(&app, "DELETE", &at, Some(token), None).await;
            assert_eq!(st, StatusCode::OK, "{v}");
            assert_eq!(kept("moved").await, std::slice::from_ref(&rec2), "{token}");
        }
    }

    /// The labels on the stand-in homeserver, by song.
    fn labels_there(store: &MockTagHomeserver) -> std::collections::BTreeMap<String, Vec<String>> {
        let mut by: std::collections::BTreeMap<String, Vec<String>> = Default::default();
        for body in store.files.lock().unwrap().values() {
            let Ok(v) = serde_json::from_slice::<serde_json::Value>(body) else {
                continue;
            };
            if let Some(l) = v["label"].as_str() {
                by.entry(v["uri"].as_str().unwrap().into())
                    .or_default()
                    .push(l.into());
            }
        }
        by
    }

    async fn until(what: &str, ok: impl Fn() -> bool) {
        for _ in 0..400 {
            if ok() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("never: {what}");
    }

    /// Puts a tag file on the stand-in homeserver as another app of theirs would.
    fn put_there(store: &MockTagHomeserver, uri: &str, label: &str) -> String {
        let (tag, _, path) = v1::music_tag(uri, label, 1_700_000_000_000_000).unwrap();
        let at = format!("{}:{path}", "b".repeat(52));
        store
            .files
            .lock()
            .unwrap()
            .insert(at.clone(), serde_json::to_vec(&tag).unwrap());
        at
    }

    #[tokio::test]
    async fn more_tags_than_one_request_sends_go_on_and_no_song_is_ever_without() {
        let (_dir, s, store, token, songs) = listener_with(80).await;
        let app = crate::router(s.clone());
        let body = serde_json::json!({"track_ids": songs, "label": "late"});
        let (st, r) = call_as(&app, "POST", "/v1/tags/tracks", Some(&token), Some(body)).await;
        assert_eq!(st, StatusCode::OK, "{r}");
        assert_eq!(r["tagged"], 80, "{r}");
        assert_eq!(r["waiting"], 80 - CALLS_PER_REQUEST, "said, not hidden: {r}");
        until("every tag is there", || labels_there(&store).len() == 80).await;

        // (the rename waits for a copy read in full)
        until("read in full", || !behind(&s, &"b".repeat(52)).unwrap()).await;
        let body = serde_json::json!({"from": "late", "to": "night"});
        let (st, r) = call_as(&app, "POST", "/v1/tags/rename", Some(&token), Some(body)).await;
        assert_eq!(st, StatusCode::OK, "{r}");
        assert_eq!((&r["updated"], &r["removed"]), (&80.into(), &0.into()), "{r}");
        assert_eq!(r["waiting"], 80, "{r}");
        for _ in 0..400 {
            let there = labels_there(&store);
            assert_eq!(
                there.len(),
                80,
                "a song has the old tag or the new one at any time"
            );
            if there.values().all(|l| l == &["night"]) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(labels_there(&store).values().all(|l| l == &["night"]));
        let (_, r) = call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        assert!(
            r["tags"]
                .as_array()
                .unwrap()
                .iter()
                .all(|t| t["label"] == "night"),
            "{r}"
        );
    }

    #[tokio::test]
    async fn a_merge_writes_the_kept_tag_also_where_the_node_thinks_it_is() {
        let (_dir, s, store, token, songs) = listener_with(1).await;
        let app = crate::router(s.clone());
        for label in ["late", "chill"] {
            let body = serde_json::json!({"track_id": songs[0], "label": label});
            call_as(&app, "PUT", "/v1/tags", Some(&token), Some(body)).await;
        }
        call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        // Another app takes #chill off right after: the node's copy still has it
        store
            .files
            .lock()
            .unwrap()
            .retain(|_, v| !String::from_utf8_lossy(v).contains("chill"));
        let body = serde_json::json!({"sources": ["late"], "to": "chill"});
        let (st, r) = call_as(&app, "POST", "/v1/tags/merge", Some(&token), Some(body)).await;
        assert_eq!(st, StatusCode::OK, "{r}");
        assert_eq!(
            labels_there(&store).values().next().unwrap(),
            &["chill"],
            "never without both"
        );
    }

    #[tokio::test]
    async fn a_refused_new_tag_leaves_the_old_one() {
        let (_dir, s, store, token, songs) = listener_with(1).await;
        let app = crate::router(s.clone());
        let body = serde_json::json!({"track_id": songs[0], "label": "late"});
        call_as(&app, "PUT", "/v1/tags", Some(&token), Some(body)).await;
        *store.rejects.lock().unwrap() = Some("spam".into());
        let body = serde_json::json!({"from": "late", "to": "spam"});
        let (st, r) = call_as(&app, "POST", "/v1/tags/rename", Some(&token), Some(body)).await;
        assert_eq!(st, StatusCode::OK, "{r}");
        assert_eq!((&r["kept"], &r["removed"]), (&1.into(), &0.into()), "{r}");
        assert_eq!(labels_there(&store).values().next().unwrap(), &["late"]);
        let (_, r) = call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        assert_eq!(r["tags"][0]["label"], "late", "{r}");
    }

    #[tokio::test]
    async fn other_apps_tags_are_read_once_and_never_hide_music_tags() {
        let (_dir, s, store, token, _) = listener_with(0).await;
        let app = crate::router(s.clone());
        for i in 0..70 {
            let at = format!("{}:{}{i:013}.json", "b".repeat(52), v1::tags_dir());
            store
                .files
                .lock()
                .unwrap()
                .insert(at, br#"{"on":"a post"}"#.to_vec());
        }
        put_there(&store, "https://musicbrainz.org/isrc/USBBB0000001", "late");
        let (_, r) = call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        assert_eq!(r["homeserver"]["stale"], true, "not all of it yet: {r}");
        let (st, r) = call_as(&app, "DELETE", "/v1/tags?label=late", Some(&token), None).await;
        assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE, "never half of them: {r}");
        until("read in full", || !behind(&s, &"b".repeat(52)).unwrap()).await;
        let reads = || store.reads.load(std::sync::atomic::Ordering::SeqCst);
        assert_eq!(reads(), 71);
        let (_, r) = call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        assert_eq!(r["tags"][0]["label"], "late", "{r}");
        // Looked at again later: listed, none read a second time
        let key = "b".repeat(52);
        let mut c = load(&s, &key).unwrap();
        c.read_at = 1;
        s.library
            .lock()
            .unwrap()
            .set_setting(&copy_key(&key), &serde_json::to_string(&c).unwrap())
            .unwrap();
        call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        assert_eq!(reads(), 71);
        // The last one removed in another app goes here too
        store.files.lock().unwrap().clear();
        c.read_at = 1;
        s.library
            .lock()
            .unwrap()
            .set_setting(&copy_key(&key), &serde_json::to_string(&c).unwrap())
            .unwrap();
        let (_, r) = call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        assert!(r["tags"].as_array().unwrap().is_empty(), "{r}");
    }

    #[tokio::test]
    async fn a_grant_without_the_tags_folder_asks_and_stays_and_people_are_apart() {
        let (_dir, s, store, token, songs) = listener_with(1).await;
        let app = crate::router(s.clone());
        store
            .no_tags_folder
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let body = serde_json::json!({"track_id": songs[0], "label": "late"});
        let (st, r) = call_as(&app, "PUT", "/v1/tags", Some(&token), Some(body.clone())).await;
        assert_eq!(st, StatusCode::CONFLICT, "{r}");
        assert_eq!(
            (&r["needs_connect"], &r["lost"]),
            (&true.into(), &false.into()),
            "{r}"
        );
        assert!(
            !is_lost(&s, &"b".repeat(52)).unwrap(),
            "bookmarks and collections go on"
        );
        let (_, r) = call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        assert_eq!(r["homeserver"]["connected"], false, "{r}");
        store
            .no_tags_folder
            .store(false, std::sync::atomic::Ordering::SeqCst);
        let (st, _) = call_as(&app, "PUT", "/v1/tags", Some(&token), Some(body)).await;
        assert_eq!(st, StatusCode::OK);
        let other = crate::accounts::mint(&s, &"d".repeat(52)).unwrap();
        let (st, r) = call_as(&app, "GET", "/v1/tags", Some(&other), None).await;
        assert_eq!(st, StatusCode::OK);
        assert!(
            r["tags"].as_array().unwrap().is_empty(),
            "another listener's: {r}"
        );
        let (_, r) = call_as(&app, "GET", "/v1/tags", Some("owner-secret"), None).await;
        assert!(r["tags"].as_array().unwrap().is_empty(), "the owner's: {r}");
        // No scope: never the whole library
        let body = serde_json::json!({"label": "late"});
        let (st, _) = call_as(&app, "POST", "/v1/tags/bulk", Some(&token), Some(body)).await;
        assert_eq!(st, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn a_label_kept_with_its_hash_can_be_removed_and_renamed() {
        let (_dir, s, store, token, _) = listener_with(0).await;
        let app = crate::router(s.clone());
        let uri = "https://musicbrainz.org/isrc/USBBB0000001";
        for label in ["#chill", "chill", "#old"] {
            put_there(&store, uri, label);
        }
        let (st, r) = call_as(&app, "DELETE", "/v1/tags?label=%23chill", Some(&token), None).await;
        assert_eq!((st, &r["label"]), (StatusCode::OK, &"#chill".into()), "{r}");
        let mut there = labels_there(&store).remove(uri).unwrap();
        there.sort();
        assert_eq!(there, ["#old", "chill"], "the one meant, not its namesake");
        let body = serde_json::json!({"from": "#old", "to": "new"});
        let (_, r) = call_as(&app, "POST", "/v1/tags/rename", Some(&token), Some(body)).await;
        assert_eq!(r["removed"], 1, "{r}");
        // Renamed, then the new one removed before the old one is gone: neither comes back
        *store.fail_write_after.lock().unwrap() = Some(0);
        let body = serde_json::json!({"from": "new", "to": "newer"});
        let (_, r) = call_as(&app, "POST", "/v1/tags/rename", Some(&token), Some(body)).await;
        assert_eq!(r["waiting"], 1, "{r}");
        let q = format!("/v1/tags?label=newer&uri={uri}");
        call_as(&app, "DELETE", &q, Some(&token), None).await;
        *store.fail_write_after.lock().unwrap() = None;
        until("only chill is left", || {
            labels_there(&store).get(uri).is_some_and(|l| l == &["chill"])
        })
        .await;
    }

    /// Two renames one after the other while the homeserver is away: whatever comes next, a tag
    /// removed doesn't come back, and one refused leaves the last name.
    #[tokio::test]
    async fn a_tag_renamed_twice_goes_with_its_last_name() {
        let (_dir, s, store, token, songs) = listener_with(1).await;
        let app = crate::router(s.clone());
        let tag = |method: &'static str, path: &'static str, body: serde_json::Value| {
            call_as(&app, method, path, Some(&token), Some(body))
        };
        let away = |on: bool| *store.fail_write_after.lock().unwrap() = on.then_some(0);
        tag(
            "PUT",
            "/v1/tags",
            serde_json::json!({"track_id": songs[0], "label": "one"}),
        )
        .await;
        call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        away(true);
        for (from, to) in [("one", "two"), ("two", "three")] {
            let (st, r) = tag(
                "POST",
                "/v1/tags/rename",
                serde_json::json!({"from": from, "to": to}),
            )
            .await;
            assert_eq!(st, StatusCode::OK, "{r}");
        }
        let q = format!("/v1/tags?label=three&track_id={}", songs[0]);
        call_as(&app, "DELETE", &q, Some(&token), None).await;
        away(false);
        until("nothing is left of it", || store.files.lock().unwrap().is_empty()).await;
        let (_, r) = call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        assert!(r["tags"].as_array().unwrap().is_empty(), "{r}");

        // The middle name refused: the first goes once the last is there
        tag(
            "PUT",
            "/v1/tags",
            serde_json::json!({"track_id": songs[0], "label": "one"}),
        )
        .await;
        call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        away(true);
        for (from, to) in [("one", "two"), ("two", "three")] {
            let (_, r) = tag(
                "POST",
                "/v1/tags/rename",
                serde_json::json!({"from": from, "to": to}),
            )
            .await;
            assert_eq!((&r["updated"], &r["waiting"]), (&1.into(), &1.into()), "{r}");
        }
        *store.rejects.lock().unwrap() = Some("two".into());
        away(false);
        until("only the last name", || {
            labels_there(&store)
                .values()
                .next()
                .is_some_and(|l| l == &["three"])
        })
        .await;
    }

    #[tokio::test]
    async fn a_node_started_again_sends_what_waited() {
        let (_dir, s, store, token, songs) = listener_with(1).await;
        let app = crate::router(s.clone());
        let key = "b".repeat(52);
        let body = serde_json::json!({"track_id": songs[0], "label": "late"});
        call_as(&app, "PUT", "/v1/tags", Some(&token), Some(body)).await;
        // As a node that stopped before it was sent finds it
        store.files.lock().unwrap().clear();
        let mut c = load(&s, &key).unwrap();
        c.items[0].pending = true;
        s.library
            .lock()
            .unwrap()
            .set_setting(&copy_key(&key), &serde_json::to_string(&c).unwrap())
            .unwrap();
        resume(&s);
        until("sent", || labels_there(&store).len() == 1).await;
    }

    #[tokio::test]
    async fn a_folder_never_listed_is_not_said_to_be_clean() {
        let (_dir, s, store, token, songs) = listener_with(1).await;
        let app = crate::router(s.clone());
        store.no_listing.store(true, std::sync::atomic::Ordering::SeqCst);
        let body = serde_json::json!({"track_id": songs[0], "label": "late"});
        call_as(&app, "PUT", "/v1/tags", Some(&token), Some(body)).await;
        let (st, r) = call_as(&app, "DELETE", "/v1/tags?label=late", Some(&token), None).await;
        assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE, "{r}");
        assert_eq!(labels_there(&store).len(), 1, "nothing was changed");
    }

    #[tokio::test]
    async fn listener_collection_tag_requires_public_catches_remote_unshare_and_cleans_on_private() {
        let (_dir, s, store, _tok, _songs) = listener_with(0).await;
        let key = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
        s.library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people": [{"key": key, "access": "music", "music_enabled": true, "added_at": 1}]}).to_string(),
            )
            .unwrap();
        let token = crate::accounts::mint(&s, key).unwrap();
        let app = crate::router(s.clone());

        let (st, c1) = call_as(
            &app,
            "POST",
            "/v1/collections",
            Some(&token),
            Some(serde_json::json!({"name": "Listener Mix"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{c1}");
        let id1 = c1["summary"]["id"].as_str().unwrap().to_string();
        let uri1 = format!("pubky://{key}/pub/social/v1/posts/{id1}");

        // Private own collection cannot be tagged (409 Conflict)
        let (st, err) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&token),
            Some(serde_json::json!({"uri": uri1, "label": "chill"})),
        )
        .await;
        assert_eq!(st, StatusCode::CONFLICT, "{err}");

        // Publish -> tag succeeds
        let (st, _) = call_as(
            &app,
            "PUT",
            &format!("/v1/playlists/{id1}/visibility"),
            Some(&token),
            Some(serde_json::json!({"public": true})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let (st, _) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&token),
            Some(serde_json::json!({"uri": uri1, "label": "chill"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        until("collection tag written", || {
            labels_there(&store).contains_key(&uri1)
        })
        .await;

        // Make private -> own tag removed & returns 409 on re-tag
        let (st, _) = call_as(
            &app,
            "PUT",
            &format!("/v1/playlists/{id1}/visibility"),
            Some(&token),
            Some(serde_json::json!({"public": false})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        until("tag deleted after make-private", || {
            !labels_there(&store).contains_key(&uri1)
        })
        .await;
        let (st, _) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&token),
            Some(serde_json::json!({"uri": uri1, "label": "chill"})),
        )
        .await;
        assert_eq!(st, StatusCode::CONFLICT);

        // Publish again, tag, delete collection -> tag removed
        call_as(
            &app,
            "PUT",
            &format!("/v1/playlists/{id1}/visibility"),
            Some(&token),
            Some(serde_json::json!({"public": true})),
        )
        .await;
        call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&token),
            Some(serde_json::json!({"uri": uri1, "label": "chill"})),
        )
        .await;
        until("tag rewritten", || labels_there(&store).contains_key(&uri1)).await;
        let (st, _) = call_as(
            &app,
            "DELETE",
            &format!("/v1/playlists/{id1}"),
            Some(&token),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::NO_CONTENT);
        until("tag deleted after collection delete", || {
            !labels_there(&store).contains_key(&uri1)
        })
        .await;

        // Remote unshare (public post deleted on homeserver) is caught before tagging -> 409 Conflict
        let (st, c2) = call_as(
            &app,
            "POST",
            "/v1/collections",
            Some(&token),
            Some(serde_json::json!({"name": "Remote Unshared"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let id2 = c2["summary"]["id"].as_str().unwrap().to_string();
        call_as(
            &app,
            "PUT",
            &format!("/v1/playlists/{id2}/visibility"),
            Some(&token),
            Some(serde_json::json!({"public": true})),
        )
        .await;
        let uri2 = format!("pubky://{key}/pub/social/v1/posts/{id2}");
        {
            let mut files = store.files.lock().unwrap();
            files.retain(|k, _| !k.starts_with(&format!("{key}:/pub/social/v1/posts/{id2}/")));
        }
        let (st, err) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&token),
            Some(serde_json::json!({"uri": uri2, "label": "chill"})),
        )
        .await;
        assert_eq!(st, StatusCode::CONFLICT, "{err}");
    }

    #[tokio::test]
    async fn listener_tag_pull_keeps_known_collections_and_ignores_unknown_notes() {
        let (_dir, s, store, _tok, _songs) = listener_with(0).await;
        let key = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
        let other = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
        s.library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people": [{"key": key, "access": "music", "music_enabled": true, "added_at": 1}]}).to_string(),
            )
            .unwrap();
        let token = crate::accounts::mint(&s, key).unwrap();
        let app = crate::router(s.clone());

        let (st, c1) = call_as(
            &app,
            "POST",
            "/v1/collections",
            Some(&token),
            Some(serde_json::json!({"name": "Pulled Mix"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let id1 = c1["summary"]["id"].as_str().unwrap().to_string();
        let (st, _) = call_as(
            &app,
            "PUT",
            &format!("/v1/playlists/{id1}/visibility"),
            Some(&token),
            Some(serde_json::json!({"public": true})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let known_uri = format!("pubky://{key}/pub/social/v1/posts/{id1}");
        let note_uri = format!("pubky://{other}/pub/social/v1/posts/0035WKVKQDHSM");

        for (uri, label, at) in [
            (&known_uri, "mix-tag", 1_792_540_800_000_000),
            (&note_uri, "note-tag", 1_792_540_801_000_000),
        ] {
            let (tag, _tid, path) = v1::music_tag(uri, label, at).unwrap();
            store
                .files
                .lock()
                .unwrap()
                .insert(format!("{key}:{path}"), serde_json::to_vec(&tag).unwrap());
        }

        let (st, list) = call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        assert_eq!(st, StatusCode::OK, "{list}");
        let tags = list["tags"].as_array().unwrap();
        assert!(
            tags.iter()
                .any(|t| t["uri"] == known_uri && t["label"] == "mix-tag"),
            "{list}"
        );
        assert!(!tags.iter().any(|t| t["uri"] == note_uri), "{list}");
    }

    #[tokio::test]
    async fn listener_make_private_pulls_cross_device_collection_tag_and_deletes_it() {
        let (_dir, s, store, _tok, _songs) = listener_with(0).await;
        let key = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
        s.library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people": [{"key": key, "access": "music", "music_enabled": true, "added_at": 1}]}).to_string(),
            )
            .unwrap();
        let token = crate::accounts::mint(&s, key).unwrap();
        let app = crate::router(s.clone());

        let (st, c1) = call_as(
            &app,
            "POST",
            "/v1/collections",
            Some(&token),
            Some(serde_json::json!({"name": "Cross Device"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let id1 = c1["summary"]["id"].as_str().unwrap().to_string();
        let (st, _) = call_as(
            &app,
            "PUT",
            &format!("/v1/playlists/{id1}/visibility"),
            Some(&token),
            Some(serde_json::json!({"public": true})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);

        // Simulate another device tagging the collection directly on the homeserver
        // before this node ever called GET /v1/tags.
        let col_uri = format!("pubky://{key}/pub/social/v1/posts/{id1}");
        let (tag, _tid, path) = v1::music_tag(&col_uri, "other-device", 1_792_540_805_000_000).unwrap();
        store
            .files
            .lock()
            .unwrap()
            .insert(format!("{key}:{path}"), serde_json::to_vec(&tag).unwrap());

        let (st, _) = call_as(
            &app,
            "PUT",
            &format!("/v1/playlists/{id1}/visibility"),
            Some(&token),
            Some(serde_json::json!({"public": false})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        until("cross-device collection tag deleted on make-private", || {
            !labels_there(&store).contains_key(&col_uri)
        })
        .await;
    }

    #[tokio::test]
    async fn listener_closed_collection_cleanup_retries_after_500_and_pending_push_respects_conflict() {
        let (_dir, s, store, _tok, _songs) = listener_with(0).await;
        let key = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
        let other = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
        s.library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people": [{"key": key, "access": "music", "music_enabled": true, "added_at": 1}]}).to_string(),
            )
            .unwrap();
        let token = crate::accounts::mint(&s, key).unwrap();
        let app = crate::router(s.clone());

        // 1. Create & share collection, add cross-device tag on all post forms + remote stranger tag
        let (st, c1) = call_as(
            &app,
            "POST",
            "/v1/collections",
            Some(&token),
            Some(serde_json::json!({"name": "Delete Retry"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let id1 = c1["summary"]["id"].as_str().unwrap().to_string();
        let (st, _) = call_as(
            &app,
            "PUT",
            &format!("/v1/playlists/{id1}/visibility"),
            Some(&token),
            Some(serde_json::json!({"public": true})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);

        let col_music_uri = format!("pubky://{key}/pub/music/v1/posts/{id1}");
        let (mtag, _tid, mpath) = v1::music_tag(&col_music_uri, "v1music", 1_792_540_810_000_000).unwrap();
        store
            .files
            .lock()
            .unwrap()
            .insert(format!("{key}:{mpath}"), serde_json::to_vec(&mtag).unwrap());

        // 2. Delete fails ONLY on tags folder -> collection post is cleanly deleted, deleted URI stays in closed_deleted and cleans on next GET /v1/tags (t 7)
        *store.no_remove_sub.lock().unwrap() = Some(v1::tags_dir());
        let (st, _) = call_as(
            &app,
            "DELETE",
            &format!("/v1/collections/{id1}"),
            Some(&token),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::NO_CONTENT);
        assert!(
            store
                .keys_under(&format!("{key}:/pub/social/v1/posts/{id1}/"))
                .is_empty(),
            "public post deleted even while tags folder fails 500"
        );
        let uri1 = format!("pubky://{key}/pub/social/v1/posts/{id1}");
        assert!(crate::personal_collections::closed_deleted_uris(&s, key).contains(&uri1));
        assert!(store
            .files
            .lock()
            .unwrap()
            .contains_key(&format!("{key}:{mpath}")));

        *store.no_remove_sub.lock().unwrap() = None;
        let (st, _) = call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        assert_eq!(st, StatusCode::OK);
        until("own music post tag deleted on next run", || {
            !store
                .files
                .lock()
                .unwrap()
                .contains_key(&format!("{key}:{mpath}"))
        })
        .await;
        assert!(!crate::personal_collections::closed_deleted_uris(&s, key).contains(&uri1));

        // 2b. Held-back public collection already public on homeserver ALLOWS tagging (l M4),
        // while an unreachable/offline-only check or private draft still returns 409.
        let (st, c2) = call_as(
            &app,
            "POST",
            "/v1/collections",
            Some(&token),
            Some(serde_json::json!({"name": "Conflicted Mix"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let id2 = c2["summary"]["id"].as_str().unwrap().to_string();
        let (st, _) = call_as(
            &app,
            "PUT",
            &format!("/v1/playlists/{id2}/visibility"),
            Some(&token),
            Some(serde_json::json!({"public": true})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let cur_path = store
            .files
            .lock()
            .unwrap()
            .keys()
            .find(|k| k.contains(&format!("/posts/{id2}/")))
            .cloned()
            .expect("published post path exists");
        let (dir_prefix, _) = cur_path.rsplit_once('/').expect("post version path");
        let future_edit = pm_pubky::ids::timestamp_id(2_500_000_000_000_000);
        store
            .files
            .lock()
            .unwrap()
            .insert(format!("{dir_prefix}/{future_edit}.json"), b"{corrupt".to_vec());
        let (st, ok_body) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&token),
            Some(serde_json::json!({
                "uri": format!("pubky://{key}/pub/social/v1/posts/{id2}"),
                "label": "heldtag"
            })),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::OK,
            "held-back collection already public on homeserver must accept tag (l M4): {ok_body}"
        );
        // Unreachable check for c2 returns 409
        *store.no_list_sub.lock().unwrap() = Some(format!("/posts/{id2}/"));
        let (st, err_body) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&token),
            Some(serde_json::json!({
                "uri": format!("pubky://{key}/pub/social/v1/posts/{id2}"),
                "label": "heldtag2"
            })),
        )
        .await;
        *store.no_list_sub.lock().unwrap() = None;
        assert_eq!(
            st,
            StatusCode::CONFLICT,
            "unreachable homeserver check must return 409: {err_body}"
        );

        // 3. Another device shares & tags an external collection bookmark -> confirming it imports its skipped tag
        let bob_post_id = pm_pubky::ids::timestamp_id(1_792_540_820_000_000);
        let bob_uri = format!("pubky://{other}/pub/social/v1/posts/{bob_post_id}");
        let (btag, _btid, bpath) = v1::music_tag(&bob_uri, "bobpick", 1_792_540_821_000_000).unwrap();
        store
            .files
            .lock()
            .unwrap()
            .insert(format!("{key}:{bpath}"), serde_json::to_vec(&btag).unwrap());
        let (_, t_skip) = call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        assert!(
            !t_skip["tags"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["label"] == "bobpick"),
            "skipped external collection tag stays out until confirmed: {t_skip}"
        );

        let _ = crate::personal::mark_collection_marks(&s, key, std::slice::from_ref(&bob_uri), &[]);
        call_as(
            &app,
            "PUT",
            "/v1/bookmarks",
            Some(&token),
            Some(serde_json::json!({"uri": bob_uri})),
        )
        .await;
        // Wait past FRESH_SECS not needed if bookmark triggers refresh or test waits >FRESH_SECS? Force clear read_at via another write or put:
        {
            let mut copy = load(&s, key).unwrap();
            copy.read_at = 0;
            let _ = s
                .library
                .lock()
                .unwrap()
                .set_setting(&copy_key(key), &serde_json::to_string(&copy).unwrap());
        }
        let (_, t_got) = call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        assert!(
            t_got["tags"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["label"] == "bobpick"),
            "skipped post tag must import once bookmarked collection is confirmed: {t_got}"
        );
    }

    #[tokio::test]
    async fn listener_rules_cover_concurrent_publish_remote_private_notes_and_locks() {
        let (_dir, s, store, _tok, _songs) = listener_with(0).await;
        let key = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
        let other = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
        s.library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people": [{"key": key, "access": "music", "music_enabled": true, "added_at": 1}]}).to_string(),
            )
            .unwrap();
        let token = crate::accounts::mint(&s, key).unwrap();
        let app = crate::router(s.clone());

        // 1. Mid-run concurrent publish right before tag cleanup: has_public_post == Yes preserves remote tag!
        let (st, c1) = call_as(
            &app,
            "POST",
            "/v1/collections",
            Some(&token),
            Some(serde_json::json!({"name": "Race Mix"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let id1 = c1["summary"]["id"].as_str().unwrap().to_string();
        let uri1 = format!("pubky://{key}/pub/social/v1/posts/{id1}");
        call_as(
            &app,
            "PUT",
            &format!("/v1/playlists/{id1}/visibility"),
            Some(&token),
            Some(serde_json::json!({"public": true})),
        )
        .await;
        call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&token),
            Some(serde_json::json!({"uri": uri1, "label": "kept-race"})),
        )
        .await;
        until("initial race tag written", || {
            labels_there(&store).contains_key(&uri1)
        })
        .await;

        let race_pub_path = store
            .keys_under(&format!("{key}:/pub/social/v1/posts/{id1}/"))
            .into_iter()
            .next()
            .expect("pub post path")
            .split_once(':')
            .unwrap()
            .1
            .to_string();
        let race_pub_bytes = store
            .files
            .lock()
            .unwrap()
            .get(&format!("{key}:{race_pub_path}"))
            .unwrap()
            .clone();
        // Mark as closed_deleted locally ONLY via direct delete? Simulate: delete locally, then while listing /tags/ another device re-publishes + writes "otherdev"!
        call_as(
            &app,
            "PUT",
            &format!("/v1/playlists/{id1}/visibility"),
            Some(&token),
            Some(serde_json::json!({"public": false})),
        )
        .await;
        until("initial race tag removed on private", || {
            !labels_there(&store).contains_key(&uri1)
        })
        .await;
        let (other_tag, _otid, other_path) = v1::music_tag(&uri1, "otherdev", 1_792_540_830_000_000).unwrap();
        let on_list_bytes = race_pub_bytes.clone();
        let on_list_pub_path = race_pub_path.clone();
        let on_list_tag_path = other_path.clone();
        let on_list_tag_bytes = serde_json::to_vec(&other_tag).unwrap();
        *store.on_list.lock().unwrap() = Some(Box::new(move |k, dir, st_hs| {
            if dir.starts_with(&v1::tags_dir()) {
                let mut f = st_hs.files.lock().unwrap();
                f.insert(format!("{k}:{on_list_pub_path}"), on_list_bytes.clone());
                f.insert(format!("{k}:{on_list_tag_path}"), on_list_tag_bytes.clone());
            }
        }));
        {
            let mut copy = load(&s, key).unwrap();
            copy.read_at = 0;
            s.library
                .lock()
                .unwrap()
                .set_setting(&copy_key(key), &serde_json::to_string(&copy).unwrap())
                .unwrap();
        }
        let (st, _) = call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        assert_eq!(st, StatusCode::OK);
        assert!(
            store
                .files
                .lock()
                .unwrap()
                .contains_key(&format!("{key}:{other_path}")),
            "concurrently published public collection tag must NEVER be deleted remotely"
        );

        // 2. Rename, Merge, and Remove everywhere on shared label covering public collection + bookmarked note (t 8)
        let (st, c2) = call_as(
            &app,
            "POST",
            "/v1/collections",
            Some(&token),
            Some(serde_json::json!({"name": "Bulk Col"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let id2 = c2["summary"]["id"].as_str().unwrap().to_string();
        let uri2 = format!("pubky://{key}/pub/social/v1/posts/{id2}");
        call_as(
            &app,
            "PUT",
            &format!("/v1/playlists/{id2}/visibility"),
            Some(&token),
            Some(serde_json::json!({"public": true})),
        )
        .await;
        let note_id = pm_pubky::ids::timestamp_id(1_792_540_840_000_000);
        let note_uri = format!("pubky://{other}/pub/social/v1/posts/{note_id}");
        for u in [&uri2, &note_uri] {
            let (st, r) = call_as(
                &app,
                "PUT",
                "/v1/tags",
                Some(&token),
                Some(serde_json::json!({"uri": u, "label": "sharedlbl"})),
            )
            .await;
            assert_eq!(st, StatusCode::OK, "{r}");
        }
        // Foreign non-own file from stranger stays untouched too (`t 9`)
        let foreign_key_file = format!("{other}:{}0035FOREIGN999.json", v1::tags_dir());
        store
            .files
            .lock()
            .unwrap()
            .insert(foreign_key_file.clone(), b"{\"keep\":true}".to_vec());

        // Rename & Merge sharedlbl -> renamedlbl (updates collection only, leaves note_uri on sharedlbl)
        let (st, ren) = call_as(
            &app,
            "POST",
            "/v1/tags/rename",
            Some(&token),
            Some(serde_json::json!({"from": "sharedlbl", "to": "renamedlbl"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{ren}");
        assert_eq!(ren["updated"], 1, "only confirmed collection renamed: {ren}");
        until("rename synced", || {
            let m = labels_there(&store);
            m.get(&uri2).is_some_and(|v| v == &["renamedlbl"])
                && m.get(&note_uri).is_some_and(|v| v == &["sharedlbl"])
        })
        .await;
        call_as(
            &app,
            "POST",
            "/v1/tags/merge",
            Some(&token),
            Some(serde_json::json!({"sources": ["renamedlbl"], "to": "mergedlbl"})),
        )
        .await;
        until("merge synced leaving note untouched", || {
            let m = labels_there(&store);
            m.get(&uri2).is_some_and(|v| v == &["mergedlbl"])
                && m.get(&note_uri).is_some_and(|v| v == &["sharedlbl"])
        })
        .await;

        // Tag another label on collection and test label-wide DELETE skips note_uri
        call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&token),
            Some(serde_json::json!({"uri": uri2, "label": "sharedlbl"})),
        )
        .await;
        until("sharedlbl added to col", || {
            labels_there(&store)
                .get(&uri2)
                .is_some_and(|v| v.contains(&"sharedlbl".into()))
        })
        .await;
        let (st, del) = call_as(&app, "DELETE", "/v1/tags?label=sharedlbl", Some(&token), None).await;
        assert_eq!(st, StatusCode::OK, "{del}");
        until("bulk delete removed collection tag and left note tag", || {
            let m = labels_there(&store);
            !m.get(&uri2).is_some_and(|v| v.contains(&"sharedlbl".into()))
                && m.get(&note_uri).is_some_and(|v| v == &["sharedlbl"])
        })
        .await;
        assert!(
            store.files.lock().unwrap().contains_key(&foreign_key_file),
            "stranger file on another homeserver stays untouched"
        );

        // 3. col_marks never blocks on person_lock (`l M5`)
        {
            let bm = format!(
                "pubky://{other}/pub/social/v1/posts/{}",
                pm_pubky::ids::timestamp_id(1_792_540_850_000_000)
            );
            call_as(
                &app,
                "PUT",
                "/v1/bookmarks",
                Some(&token),
                Some(serde_json::json!({"uri": bm})),
            )
            .await;
            let lock = crate::personal::person_lock(&s, key);
            let _held = lock.lock().await;
            crate::personal::mark_collection_marks(&s, key, std::slice::from_ref(&bm), &[]).unwrap();
            assert!(crate::personal::bookmarked_known_collections(&s, key).contains(&bm));
        }

        // 4. Made private on another device -> GET /v1/collections then GET /v1/tags removes existing own tag (t 5)
        store
            .files
            .lock()
            .unwrap()
            .retain(|k, _| !k.starts_with(&format!("{key}:/pub/social/v1/posts/{id2}/")));
        let priv_post = v1::to_v1(&pm_pubky::schemas::MusicContent::Playlist(
            pm_pubky::schemas::Playlist::new("Bulk Col", None, None, vec![]),
        ))
        .unwrap();
        let owner_id = v1::PubkyId::try_from(key).unwrap();
        let priv_path = priv_post
            .version_path(&id2, None, v1::Root::Priv, &owner_id)
            .unwrap();
        store.files.lock().unwrap().insert(
            format!("{key}:{priv_path}"),
            serde_json::to_vec(&priv_post.to_json()).unwrap(),
        );
        call_as(&app, "GET", "/v1/collections", Some(&token), None).await;
        {
            let mut copy = load(&s, key).unwrap();
            copy.read_at = 0;
            s.library
                .lock()
                .unwrap()
                .set_setting(&copy_key(key), &serde_json::to_string(&copy).unwrap())
                .unwrap();
        }
        call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        until("remote unshare tag cleaned", || {
            !labels_there(&store)
                .get(&uri2)
                .is_some_and(|v| v.contains(&"mergedlbl".into()))
        })
        .await;
    }

    #[tokio::test]
    async fn listener_unreadable_or_failing_public_copy_keeps_the_tag() {
        let (_dir, s, store, _tok, _songs) = listener_with(0).await;
        let key = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
        s.library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people": [{"key": key, "access": "music", "music_enabled": true, "added_at": 1}]}).to_string(),
            )
            .unwrap();
        let token = crate::accounts::mint(&s, key).unwrap();
        let app = crate::router(s.clone());
        let owner_id = v1::PubkyId::try_from(key).unwrap();

        let (st, priv_col) = call_as(
            &app,
            "POST",
            "/v1/collections",
            Some(&token),
            Some(serde_json::json!({"name": "Local Priv"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{priv_col}");
        let id1 = priv_col["summary"]["id"].as_str().unwrap().to_string();
        let ts1 = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_micros() as i64
            + 5_000_000;
        let uri1 = format!("pubky://{key}/pub/social/v1/posts/{id1}");
        let mut pl1 = pm_pubky::schemas::Playlist::new("Local Priv", None, None, vec![]);
        pl1.created_at = ts1;
        pl1.updated_at = ts1;
        let mp1 = pm_pubky::schemas::MusicPost::new(pm_pubky::schemas::MusicContent::Playlist(pl1));
        let v1p1 = v1::to_v1(&mp1.content).unwrap();
        let pub_path1 = v1p1.version_path(&id1, None, v1::Root::Pub, &owner_id).unwrap();
        store
            .files
            .lock()
            .unwrap()
            .insert(format!("{key}:{pub_path1}"), b"{corrupt".to_vec());
        let (rtag1, _rtid1, rpath1) = v1::music_tag(&uri1, "kept1b", ts1 + 10).unwrap();
        store
            .files
            .lock()
            .unwrap()
            .insert(format!("{key}:{rpath1}"), serde_json::to_vec(&rtag1).unwrap());

        // No GET /v1/collections before GET /v1/tags: tag pass itself asks the post folder & preserves tag.
        store.listed_dirs.lock().unwrap().clear();
        call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        assert!(
            store
                .listed_dirs
                .lock()
                .unwrap()
                .iter()
                .any(|d| d.contains(&format!("/posts/{id1}/"))),
            "GET /v1/tags asks public post folder directly without prior GET /v1/collections"
        );
        assert!(
            !crate::personal_collections::is_collection_public_here(&s, key, &id1),
            "collection remains private locally"
        );
        assert!(
            store
                .files
                .lock()
                .unwrap()
                .contains_key(&format!("{key}:{rpath1}")),
            "unreadable public post version preserves remote tag"
        );

        // Failing read on valid public version also preserves tag without prior GET /v1/collections
        let valid_pub_path = v1p1
            .version_path(
                &id1,
                Some(&pm_pubky::ids::timestamp_id(ts1 + 500)),
                v1::Root::Pub,
                &owner_id,
            )
            .unwrap();
        store.files.lock().unwrap().remove(&format!("{key}:{pub_path1}"));
        store.files.lock().unwrap().insert(
            format!("{key}:{valid_pub_path}"),
            serde_json::to_vec(&v1p1.to_json()).unwrap(),
        );
        *store.no_read_sub.lock().unwrap() = Some(format!("/posts/{id1}/"));
        store.listed_dirs.lock().unwrap().clear();
        {
            let mut copy = load(&s, key).unwrap();
            copy.read_at = 0;
            s.library
                .lock()
                .unwrap()
                .set_setting(&copy_key(key), &serde_json::to_string(&copy).unwrap())
                .unwrap();
        }
        call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        *store.no_read_sub.lock().unwrap() = None;
        assert!(
            store
                .listed_dirs
                .lock()
                .unwrap()
                .iter()
                .any(|d| d.contains(&format!("/posts/{id1}/"))),
            "GET /v1/tags asks post folder when public read fails"
        );
        assert!(
            !crate::personal_collections::is_collection_public_here(&s, key, &id1),
            "collection still private locally"
        );
        assert!(
            store
                .files
                .lock()
                .unwrap()
                .contains_key(&format!("{key}:{rpath1}")),
            "failed collection read preserves existing remote tag"
        );
    }

    #[tokio::test]
    async fn listener_covers_corrupt_version_pending_write_post_list_500_and_resurrected_delete() {
        let (_dir, s, store, _tok, _songs) = listener_with(0).await;
        let key = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
        s.library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people": [{"key": key, "access": "music", "music_enabled": true, "added_at": 1}]}).to_string(),
            )
            .unwrap();
        let token = crate::accounts::mint(&s, key).unwrap();
        let app = crate::router(s.clone());

        // 2. Failing collection write holds pending public collection back -> PUT /tags returns 409 & writes no tag (t 3)
        *store.fail_write_after.lock().unwrap() = Some(0);
        let (st, c_wait) = call_as(
            &app,
            "POST",
            "/v1/collections",
            Some(&token),
            Some(serde_json::json!({"name": "Offline Wait", "public": true})),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{c_wait}");
        let wait_id = c_wait["summary"]["id"].as_str().unwrap().to_string();
        let wait_uri = format!("pubky://{key}/pub/social/v1/posts/{wait_id}");
        let (st, err_wait) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&token),
            Some(serde_json::json!({"uri": wait_uri, "label": "blockedwait"})),
        )
        .await;
        assert_eq!(st, StatusCode::CONFLICT, "{err_wait}");
        assert!(
            !labels_there(&store).contains_key(&wait_uri),
            "failed collection push must leave no tag file on homeserver"
        );
        *store.fail_write_after.lock().unwrap() = None;

        // 3. Make private when listing `/posts/{id}/` returns 500 -> tag preserved on 500, cleaned once 500 clears (`t 7`)
        let (st, c3) = call_as(
            &app,
            "POST",
            "/v1/collections",
            Some(&token),
            Some(serde_json::json!({"name": "Post List 500"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let id3 = c3["summary"]["id"].as_str().unwrap().to_string();
        let uri3 = format!("pubky://{key}/pub/social/v1/posts/{id3}");
        call_as(
            &app,
            "PUT",
            &format!("/v1/playlists/{id3}/visibility"),
            Some(&token),
            Some(serde_json::json!({"public": true})),
        )
        .await;
        let (pt3, _ptid3, ppath3) = v1::music_tag(&uri3, "xdev3", 1_792_540_920_000_000).unwrap();
        store
            .files
            .lock()
            .unwrap()
            .insert(format!("{key}:{ppath3}"), serde_json::to_vec(&pt3).unwrap());
        *store.no_list_sub.lock().unwrap() = Some(format!("/posts/{id3}/"));
        let (st, _) = call_as(
            &app,
            "PUT",
            &format!("/v1/playlists/{id3}/visibility"),
            Some(&token),
            Some(serde_json::json!({"public": false})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert!(
            store
                .files
                .lock()
                .unwrap()
                .contains_key(&format!("{key}:{ppath3}")),
            "has_public_post == Unknown on 500 must NOT delete tag"
        );
        *store.no_list_sub.lock().unwrap() = None;
        call_as(&app, "GET", "/v1/collections", Some(&token), None).await;
        assert!(
            store
                .keys_under(&format!("{key}:/pub/social/v1/posts/{id3}/"))
                .is_empty(),
            "pending unshare completes when homeserver recovers"
        );
        // Even once public post is removed, a 500 on tags' has_public_post check leaves tag intact until next clean GET /v1/tags
        let id3_sub = format!("/posts/{id3}/");
        *store.on_list.lock().unwrap() = Some(Box::new(move |_k, dir, hs| {
            if dir.starts_with(&v1::tags_dir()) {
                *hs.no_list_sub.lock().unwrap() = Some(id3_sub.clone());
            }
        }));
        call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        assert!(
            store
                .files
                .lock()
                .unwrap()
                .contains_key(&format!("{key}:{ppath3}")),
            "500 inside has_public_post keeps tag intact"
        );
        *store.no_list_sub.lock().unwrap() = None;
        call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        until("post-list-500 tag cleaned on next run", || {
            !store
                .files
                .lock()
                .unwrap()
                .contains_key(&format!("{key}:{ppath3}"))
        })
        .await;

        // 4. Collection deleted locally while offline, brought back public by another device -> restored & tag kept (Case 6)
        call_as(
            &app,
            "PUT",
            &format!("/v1/playlists/{id3}/visibility"),
            Some(&token),
            Some(serde_json::json!({"public": true})),
        )
        .await;
        let (pt4, _ptid4, ppath4) = v1::music_tag(&uri3, "back6", 1_792_540_930_000_000).unwrap();
        store
            .files
            .lock()
            .unwrap()
            .insert(format!("{key}:{ppath4}"), serde_json::to_vec(&pt4).unwrap());
        let saved_pub: Vec<(String, Vec<u8>)> = store
            .files
            .lock()
            .unwrap()
            .iter()
            .filter(|(k, _)| k.contains(&format!("/posts/{id3}/")))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        store.no_remove.store(true, std::sync::atomic::Ordering::SeqCst);
        let (st, _) = call_as(
            &app,
            "DELETE",
            &format!("/v1/collections/{id3}"),
            Some(&token),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::NO_CONTENT);
        store.no_remove.store(false, std::sync::atomic::Ordering::SeqCst);
        // Homeserver still holds the re-published public files & tag; GET /v1/tags keeps tag alive!
        for (k, v) in saved_pub {
            store.files.lock().unwrap().insert(k, v);
        }
        call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        assert!(
            store
                .files
                .lock()
                .unwrap()
                .contains_key(&format!("{key}:{ppath4}")),
            "Case 6: public collection still live on homeserver keeps tag"
        );

        // 5. Failing ONLY on tags folder + another person's tag on closed collection stays intact (`Table row 1` / `row 4`):
        // Create & share a fresh collection, add own waiting tag AND another user's tag file in their store
        let other = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
        let (st, c5) = call_as(
            &app,
            "POST",
            "/v1/collections",
            Some(&token),
            Some(serde_json::json!({"name": "Wait Rows"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let id5 = c5["summary"]["id"].as_str().unwrap().to_string();
        let uri5 = format!("pubky://{key}/pub/social/v1/posts/{id5}");
        let (st, _) = call_as(
            &app,
            "PUT",
            &format!("/v1/playlists/{id5}/visibility"),
            Some(&token),
            Some(serde_json::json!({"public": true})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let (other_t, _otid, other_path) = v1::music_tag(&uri5, "stranger", 1_792_540_950_000_000).unwrap();
        store.files.lock().unwrap().insert(
            format!("{other}:{other_path}"),
            serde_json::to_vec(&other_t).unwrap(),
        );

        // Write waiting tag while tags folder write fails, then make private while tags_dir listing fails ->
        // No + public post gone drops paired waiting tag? Wait: No (deleted post) drops tag once tags_dir recovers; Unknown keeps waiting!
        *store.fail_write_after.lock().unwrap() = Some(0);
        let (st, t_wait) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&token),
            Some(serde_json::json!({"uri": uri5, "label": "waited"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{t_wait}");
        *store.fail_write_after.lock().unwrap() = None;
        *store.no_list_sub.lock().unwrap() = Some(v1::tags_dir().to_string());
        let (st, _) = call_as(
            &app,
            "PUT",
            &format!("/v1/playlists/{id5}/visibility"),
            Some(&token),
            Some(serde_json::json!({"public": false})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        *store.no_list_sub.lock().unwrap() = None;
        // Now public post is gone (No), next GET /v1/tags drops paired waiting tag cleanly & keeps stranger's file
        let (st, tags_after_w) = call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        assert_eq!(st, StatusCode::OK);
        assert!(
            !tags_after_w["tags"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["uri"] == uri5),
            "waiting tag for now-private collection dropped cleanly: {tags_after_w}"
        );
        assert!(
            store
                .files
                .lock()
                .unwrap()
                .contains_key(&format!("{other}:{other_path}")),
            "another person's tag file on their homeserver stays untouched"
        );
    }

    #[tokio::test]
    async fn listener_hundred_tags_on_one_closed_collection_all_go() {
        let (_dir, s, store, _tok, _songs) = listener_with(0).await;
        let key = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
        s.library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people": [{"key": key, "access": "music", "music_enabled": true, "added_at": 1}]}).to_string(),
            )
            .unwrap();
        let token = crate::accounts::mint(&s, key).unwrap();
        let app = crate::router(s.clone());

        let (st, created) = call_as(
            &app,
            "POST",
            "/v1/collections",
            Some(&token),
            Some(serde_json::json!({"name": "Hundred Closed", "public": true})),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{created}");
        let cid = created["summary"]["id"].as_str().unwrap().to_string();
        let curi = format!("pubky://{key}/pub/social/v1/posts/{cid}");

        let mut song_paths = Vec::new();
        for sidx in 0..5i64 {
            let suri = format!("https://musicbrainz.org/recording/{sidx:08x}-2222-2222-2222-222222222222");
            let (tag, _tid, path) =
                v1::music_tag(&suri, &format!("song{sidx}"), 1_792_550_000_000_000 + sidx).unwrap();
            let full = format!("{key}:{path}");
            store
                .files
                .lock()
                .unwrap()
                .insert(full.clone(), serde_json::to_vec(&tag).unwrap());
            song_paths.push(full);
        }
        let mut col_paths = Vec::with_capacity(100);
        for i in 0..100i64 {
            let (tag, _tid, path) =
                v1::music_tag(&curi, &format!("c{i}"), 1_792_550_100_000_000 + i).unwrap();
            let full = format!("{key}:{path}");
            store
                .files
                .lock()
                .unwrap()
                .insert(full.clone(), serde_json::to_vec(&tag).unwrap());
            col_paths.push(full);
        }

        for _ in 0..6 {
            let _ = call_as(&app, "GET", "/v1/tags?fresh=1", Some(&token), None).await;
        }
        let (st, priv_res) = call_as(
            &app,
            "PUT",
            &format!("/v1/playlists/{cid}/visibility"),
            Some(&token),
            Some(serde_json::json!({"public": false})),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{priv_res}");

        for _ in 0..8 {
            if col_paths
                .iter()
                .all(|p| !store.files.lock().unwrap().contains_key(p))
            {
                break;
            }
            let _ = call_as(&app, "GET", "/v1/tags?fresh=1", Some(&token), None).await;
        }
        let remaining_col = col_paths
            .iter()
            .filter(|p| store.files.lock().unwrap().contains_key(*p))
            .count();
        assert_eq!(remaining_col, 0, "all 100 closed-collection tags removed");
        for sp in &song_paths {
            assert!(
                store.files.lock().unwrap().contains_key(sp),
                "song tag {sp} must remain"
            );
        }
        let (st, final_tags) = call_as(&app, "GET", "/v1/tags?fresh=1", Some(&token), None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(
            final_tags["tags"].as_array().unwrap().len(),
            5,
            "only the 5 song tags stay: {final_tags}"
        );
    }

    #[tokio::test]
    async fn listener_tags_mark_stays_matching_delete_counts() {
        let (_dir, s, store, token, _songs) = listener_with(0).await;
        let key = "b".repeat(52);
        let app = crate::router(s.clone());
        const AUTHOR_A: &str = "zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o";
        const AUTHOR_C: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let known_col_id = pm_pubky::ids::timestamp_id(1_792_551_001_000_000);
        let known_col_uri = format!("pubky://{AUTHOR_A}/pub/social/v1/posts/{known_col_id}");
        let other_post_uri = format!(
            "pubky://{AUTHOR_C}/pub/social/v1/posts/{}",
            pm_pubky::ids::timestamp_id(1_792_551_002_000_000)
        );
        let track_uri = "https://musicbrainz.org/recording/33333333-3333-3333-3333-333333333333";

        crate::personal::mark_collection_marks(&s, &key, std::slice::from_ref(&known_col_uri), &[]).unwrap();
        let _ = call_as(
            &app,
            "PUT",
            "/v1/bookmarks",
            Some(&token),
            Some(serde_json::json!({"uri": known_col_uri})),
        )
        .await;
        for (u, ts) in [
            (known_col_uri.as_str(), 1_792_551_010_000_000i64),
            (track_uri, 1_792_551_012_000_000),
        ] {
            let (tag, _id, path) = v1::music_tag(u, "house", ts).unwrap();
            store
                .files
                .lock()
                .unwrap()
                .insert(format!("{key}:{path}"), serde_json::to_vec(&tag).unwrap());
        }
        let (st, put_other) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&token),
            Some(serde_json::json!({"uri": other_post_uri, "label": "house"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{put_other}");

        let (st, list) = call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        assert_eq!(st, StatusCode::OK);
        let house_rows: Vec<_> = list["tags"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|t| t["label"] == "house")
            .collect();
        let stays_n = house_rows.iter().filter(|t| t["stays"] == true).count();
        let removable_n = house_rows.len() - stays_n;
        assert_eq!(
            (stays_n, removable_n),
            (1, 2),
            "listener stays count: {house_rows:?}"
        );

        let (st, del) = call_as(&app, "DELETE", "/v1/tags?label=house", Some(&token), None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(del["removed"], serde_json::json!(removable_n));
        assert_eq!(del["kept"], serde_json::json!(stays_n));
    }

    #[tokio::test]
    async fn listener_bulk_delete_counts_kept_legacy_label_on_stays_post_when_no_editable_match() {
        let (_dir, s, store, token, _songs) = listener_with(0).await;
        let key = "b".repeat(52);
        let app = crate::router(s.clone());
        const AUTHOR_C: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let col_uri = format!(
            "pubky://{AUTHOR_C}/pub/social/v1/posts/{}",
            pm_pubky::ids::timestamp_id(1_792_551_002_000_000)
        );
        crate::personal::mark_collection_marks(&s, &key, std::slice::from_ref(&col_uri), &[]).unwrap();
        let (st, _) = call_as(
            &app,
            "PUT",
            "/v1/bookmarks",
            Some(&token),
            Some(serde_json::json!({"uri": col_uri})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let (tag, _id, path) = v1::music_tag(&col_uri, "#chill", 1_792_551_010_000_000).unwrap();
        let ed_uri = "https://musicbrainz.org/recording/44444444-4444-4444-8444-444444444444";
        let (ed_tag, _ed_id, ed_path) = v1::music_tag(ed_uri, "chill", 1_792_551_011_000_000).unwrap();
        {
            let mut files = store.files.lock().unwrap();
            files.insert(format!("{key}:{path}"), serde_json::to_vec(&tag).unwrap());
            files.insert(format!("{key}:{ed_path}"), serde_json::to_vec(&ed_tag).unwrap());
        }

        // Pull `#chill` while the collection is bookmarked, then remove the bookmark so the tag becomes `stays: true`.
        let (st, list_before) = call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        assert_eq!(st, StatusCode::OK, "{list_before}");
        let (st, _) = call_as(
            &app,
            "DELETE",
            &format!(
                "/v1/bookmarks?uri={}",
                url::form_urlencoded::byte_serialize(col_uri.as_bytes()).collect::<String>()
            ),
            Some(&token),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);

        let (st, del) = call_as(&app, "DELETE", "/v1/tags?label=%23chill", Some(&token), None).await;
        assert_eq!(st, StatusCode::OK, "{del}");
        assert_eq!(del["removed"], serde_json::json!(0), "{del}");
        assert_eq!(del["kept"], serde_json::json!(1), "{del}");
        assert_eq!(del["label"], serde_json::json!("#chill"), "{del}");
        let (st, list_after) = call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        assert_eq!(st, StatusCode::OK);
        assert!(
            list_after["tags"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["uri"] == ed_uri && t["label"] == "chill"),
            "editable normalized `chill` tag must remain after deleting `#chill`: {list_after}"
        );
    }

    #[tokio::test]
    async fn listener_waiting_tag_no_answer_and_public_here_keeps_waiting() {
        let (_dir, s, store, _tok, _songs) = listener_with(0).await;
        let key = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
        s.library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people": [{"key": key, "access": "music", "music_enabled": true, "added_at": 1}]}).to_string(),
            )
            .unwrap();
        let token = crate::accounts::mint(&s, key).unwrap();
        let app = crate::router(s.clone());

        let (st, c) = call_as(
            &app,
            "POST",
            "/v1/collections",
            Some(&token),
            Some(serde_json::json!({"name": "Public Waiting", "public": true})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let cid = c["summary"]["id"].as_str().unwrap().to_string();
        let curi = format!("pubky://{key}/pub/social/v1/posts/{cid}");

        *store.fail_write_after.lock().unwrap() = Some(0);
        let (st, _) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&token),
            Some(serde_json::json!({"uri": curi, "label": "holdwait"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        *store.fail_write_after.lock().unwrap() = None;

        // Remove the post's files from the homeserver so the post folder is empty (No), while public here.
        let saved_post_files: Vec<(String, Vec<u8>)> = {
            let mut files = store.files.lock().unwrap();
            let post_keys: Vec<String> = files
                .keys()
                .filter(|k| k.contains(&format!("/posts/{cid}/")))
                .cloned()
                .collect();
            post_keys
                .into_iter()
                .filter_map(|k| files.remove(&k).map(|v| (k, v)))
                .collect()
        };
        assert!(!saved_post_files.is_empty(), "public collection had post files");

        let (st, tags_mid) = call_as(&app, "GET", "/v1/tags?fresh=1", Some(&token), None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(
            pending(&s, key).unwrap(),
            1,
            "waiting tag stays pending on No while public here"
        );
        assert!(
            tags_mid["tags"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["label"] == "holdwait" && t["synced"] == false),
            "waiting tag stays visible while public here: {tags_mid}"
        );
        assert!(!labels_there(&store).contains_key(&curi));

        {
            let mut files = store.files.lock().unwrap();
            for (k, v) in saved_post_files {
                files.insert(k, v);
            }
        }
        let (st, tags_done) = call_as(&app, "GET", "/v1/tags?fresh=1", Some(&token), None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(pending(&s, key).unwrap(), 0);
        assert!(
            tags_done["tags"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["label"] == "holdwait" && t["synced"] == true),
            "waiting tag writes once post folder answers: {tags_done}"
        );
        assert!(labels_there(&store)
            .get(&curi)
            .is_some_and(|v| v.contains(&"holdwait".into())));
    }

    #[tokio::test(start_paused = true)]
    async fn listener_waiting_tag_not_known_keeps_waiting_and_the_task_goes_on() {
        let (_dir, s, store, _tok, _songs) = listener_with(0).await;
        let key = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
        s.library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people": [{"key": key, "access": "music", "music_enabled": true, "added_at": 1}]}).to_string(),
            )
            .unwrap();
        let token = crate::accounts::mint(&s, key).unwrap();
        let app = crate::router(s.clone());

        let (st, c) = call_as(
            &app,
            "POST",
            "/v1/collections",
            Some(&token),
            Some(serde_json::json!({"name": "Paused Timeout", "public": true})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let cid = c["summary"]["id"].as_str().unwrap().to_string();
        let curi = format!("pubky://{key}/pub/social/v1/posts/{cid}");

        *store.fail_write_after.lock().unwrap() = Some(0);
        let (st, _) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&token),
            Some(serde_json::json!({"uri": curi, "label": "slowwait"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        *store.fail_write_after.lock().unwrap() = None;

        // Folder answers 500 error for the first request and the task's first TWO passes -> keeps waiting & task stays alive (`c.waiting() > 0`).
        *store.no_list_sub.lock().unwrap() = Some(format!("/posts/{cid}/"));
        let (st, _) = call_as(&app, "GET", "/v1/tags?fresh=1", Some(&token), None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(
            pending(&s, key).unwrap(),
            1,
            "failing-folder waiting tag keeps waiting"
        );

        // Pass 1 and Pass 2 of background task still fail; nobody asks for tags in between
        tokio::time::advance(PAUSE).await;
        tokio::task::yield_now().await;
        assert_eq!(pending(&s, key).unwrap(), 1);
        tokio::time::advance(PAUSE * 2).await;
        tokio::task::yield_now().await;
        assert_eq!(pending(&s, key).unwrap(), 1);

        // Now post folder answers: pass 3 writes it without anyone asking for tags!
        *store.no_list_sub.lock().unwrap() = None;
        for _ in 0..8 {
            tokio::time::advance(PAUSE * 4).await;
            tokio::task::yield_now().await;
            if pending(&s, key).unwrap() == 0 {
                break;
            }
        }
        assert_eq!(pending(&s, key).unwrap(), 0, "finish_later completed waiting tag");
        assert!(labels_there(&store)
            .get(&curi)
            .is_some_and(|v| v.contains(&"slowwait".into())));
    }

    #[tokio::test]
    async fn listener_waiting_rename_on_a_closed_collection_keeps_the_old_tag_row_right() {
        let (_dir, s, store, _tok, _songs) = listener_with(0).await;
        let key = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
        s.library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people": [{"key": key, "access": "music", "music_enabled": true, "added_at": 1}]}).to_string(),
            )
            .unwrap();
        let token = crate::accounts::mint(&s, key).unwrap();
        let app = crate::router(s.clone());

        let (st, c) = call_as(
            &app,
            "POST",
            "/v1/collections",
            Some(&token),
            Some(serde_json::json!({"name": "Rename Close", "public": true})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let cid = c["summary"]["id"].as_str().unwrap().to_string();
        let curi = format!("pubky://{key}/pub/social/v1/posts/{cid}");

        let (st, _) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&token),
            Some(serde_json::json!({"uri": curi, "label": "oldname"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert!(labels_there(&store)
            .get(&curi)
            .is_some_and(|v| v.contains(&"oldname".into())));

        // Rename while writes fail so `"newname"` waits and `"oldname"` has `replaced_by`.
        *store.fail_write_after.lock().unwrap() = Some(0);
        let (st, ren) = call_as(
            &app,
            "POST",
            "/v1/tags/rename",
            Some(&token),
            Some(serde_json::json!({"from": "oldname", "to": "newname"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{ren}");
        assert_eq!(ren["waiting"], serde_json::json!(1));
        *store.fail_write_after.lock().unwrap() = None;

        // Close collection locally (while remote delete skipped), then make remote folder EMPTY (No) & keep tags dir failing delete so pull leaves oldname in place to inspect push's replaced_by clear.
        *store.no_remove_sub.lock().unwrap() = Some(format!("/posts/{cid}/"));
        let (st, _) = call_as(
            &app,
            "PUT",
            &format!("/v1/playlists/{cid}/visibility"),
            Some(&token),
            Some(serde_json::json!({"public": false})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        store
            .files
            .lock()
            .unwrap()
            .retain(|k, _| !k.contains(&format!("/pub/social/v1/posts/{cid}/")));
        *store.no_remove_sub.lock().unwrap() = Some(v1::tags_dir());

        let (st, tags_kept) = call_as(&app, "GET", "/v1/tags?fresh=1", Some(&token), None).await;
        assert_eq!(st, StatusCode::OK);
        assert!(
            tags_kept["tags"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["uri"] == curi && t["label"] == "oldname" && t["synced"] == true),
            "old tag row kept with replaced_by cleared on No + private here: {tags_kept}"
        );
        assert!(
            !tags_kept["tags"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["label"] == "newname"),
            "waiting rename dropped on closed collection: {tags_kept}"
        );
        let saved = load(&s, key).unwrap();
        let old_row = saved.items.iter().find(|t| t.label == "oldname").unwrap();
        assert!(
            old_row.replaced_by.is_none(),
            "replaced_by must be cleared: {old_row:?}"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_homeserver_still_cleans_a_closed_collection() {
        let (_dir, s, store, _tok, _songs) = listener_with(0).await;
        let key = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
        s.library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people": [{"key": key, "access": "music", "music_enabled": true, "added_at": 1}]}).to_string(),
            )
            .unwrap();
        let token = crate::accounts::mint(&s, key).unwrap();
        let app = crate::router(s.clone());

        // Collection 1: shared, tagged, then closed with 2.5s delay on folder list (>2s, <6s).
        let (st, c1) = call_as(
            &app,
            "POST",
            "/v1/collections",
            Some(&token),
            Some(serde_json::json!({"name": "Slow Close", "public": true})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let id1 = c1["summary"]["id"].as_str().unwrap().to_string();
        let uri1 = format!("pubky://{key}/pub/social/v1/posts/{id1}");
        let (st, _) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&token),
            Some(serde_json::json!({"uri": uri1, "label": "slowgone"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);

        // Unshare completes cleanly first while tags_dir is held, then a 2.5s delay on the post
        // folder triggers Pass 1's 2s timeout and Pass 2's 6s retry removes `"slowgone"`.
        *store.no_list_sub.lock().unwrap() = Some(v1::tags_dir().to_string());
        let (st, _) = call_as(
            &app,
            "PUT",
            &format!("/v1/playlists/{id1}/visibility"),
            Some(&token),
            Some(serde_json::json!({"public": false})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        *store.no_list_sub.lock().unwrap() = None;
        *store.delay_list_sub.lock().unwrap() = Some((
            format!("/pub/social/v1/posts/{id1}/"),
            Duration::from_millis(2500),
        ));
        // Pass 1: 2s timeout -> keeps tag & records `(key, id1)` in `closed_clean_timeouts`.
        let (st, _) = call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        assert_eq!(st, StatusCode::OK);
        assert!(labels_there(&store)
            .get(&uri1)
            .is_some_and(|v| v.contains(&"slowgone".into())));
        // Pass 2: upgraded 6s timeout -> finishes 2.5s list (`No`) and cleans closed-collection tag.
        let (st, _) = call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        assert_eq!(st, StatusCode::OK);
        assert!(
            !labels_there(&store).contains_key(&uri1),
            "6s retry cleaned slow closed collection"
        );

        // Collection 2: shared, post folder takes 2.5s -> PUT /v1/tags uses 6s `has_public_post_now` and succeeds!
        let (st, c2) = call_as(
            &app,
            "POST",
            "/v1/collections",
            Some(&token),
            Some(serde_json::json!({"name": "Slow Shared", "public": true})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let id2 = c2["summary"]["id"].as_str().unwrap().to_string();
        let uri2 = format!("pubky://{key}/pub/social/v1/posts/{id2}");
        *store.delay_list_sub.lock().unwrap() = Some((format!("/posts/{id2}/"), Duration::from_millis(2500)));
        let (st, put_slow) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&token),
            Some(serde_json::json!({"uri": uri2, "label": "slowok"})),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::OK,
            "PUT /v1/tags accepts slow 2.5s shared collection: {put_slow}"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn listener_unfinished_make_private_keeps_the_clean_up_going() {
        let (_dir, s, store, _tok, _songs) = listener_with(0).await;
        let key = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
        s.library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people": [{"key": key, "access": "music", "music_enabled": true, "added_at": 1}]}).to_string(),
            )
            .unwrap();
        let token = crate::accounts::mint(&s, key).unwrap();
        let app = crate::router(s.clone());

        let (st, c) = call_as(
            &app,
            "POST",
            "/v1/collections",
            Some(&token),
            Some(serde_json::json!({"name": "Unfinished Close", "public": true})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let cid = c["summary"]["id"].as_str().unwrap().to_string();
        let curi = format!("pubky://{key}/pub/social/v1/posts/{cid}");

        let (st, _) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&token),
            Some(serde_json::json!({"uri": curi, "label": "privme"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert!(labels_there(&store)
            .get(&curi)
            .is_some_and(|v| v.contains(&"privme".into())));

        // Removal of the public copy fails at Make private -> public_kept: true & pending close on HS
        *store.no_remove_sub.lock().unwrap() = Some(format!("/posts/{cid}/"));
        let (st, priv_res) = call_as(
            &app,
            "PUT",
            &format!("/v1/playlists/{cid}/visibility"),
            Some(&token),
            Some(serde_json::json!({"public": false})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(priv_res["summary"]["public_kept"], true, "{priv_res}");

        // Tag pass runs (Yes): unfinished close keeps needs_closed_clean set
        *store.no_remove_sub.lock().unwrap() = None;
        let (st, _) = call_as(&app, "GET", "/v1/tags?fresh=1", Some(&token), None).await;
        assert_eq!(st, StatusCode::OK);
        assert!(
            load(&s, key).unwrap().needs_closed_clean,
            "needs_closed_clean must stay set when Make private still waits (Yes)"
        );

        // GET /v1/collections finishes taking the public copy down; nobody asks for tags after
        let (st, _) = call_as(&app, "GET", "/v1/collections?fresh=1", Some(&token), None).await;
        assert_eq!(st, StatusCode::OK);
        assert!(
            !store
                .files
                .lock()
                .unwrap()
                .keys()
                .any(|k| k.contains(&format!("/pub/social/v1/posts/{cid}/"))),
            "public copy removed by GET /v1/collections"
        );

        // Advance paused time: background finish_later removes the tag file without GET /v1/tags
        for _ in 0..8 {
            tokio::time::advance(PAUSE).await;
            tokio::task::yield_now().await;
            if !labels_there(&store).contains_key(&curi) {
                break;
            }
        }
        assert!(
            !labels_there(&store).contains_key(&curi),
            "background task removed closed tag after public copy went"
        );
    }

    #[tokio::test]
    async fn listener_waiting_tag_public_there_private_here_is_written() {
        let (_dir, s, store, _tok, _songs) = listener_with(0).await;
        let key = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
        s.library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people": [{"key": key, "access": "music", "music_enabled": true, "added_at": 1}]}).to_string(),
            )
            .unwrap();
        let token = crate::accounts::mint(&s, key).unwrap();
        let app = crate::router(s.clone());

        // Public on HS, then mark private in this node's local copy with nothing waiting on collection
        let (st, c) = call_as(
            &app,
            "POST",
            "/v1/collections",
            Some(&token),
            Some(serde_json::json!({"name": "Two Devices", "public": true})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let cid = c["summary"]["id"].as_str().unwrap().to_string();
        let curi = format!("pubky://{key}/pub/social/v1/posts/{cid}");
        let mut sh: serde_json::Value = serde_json::from_str(
            &s.library
                .lock()
                .unwrap()
                .get_setting(&format!("person.{key}.collections"))
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        sh["items"][0]["public"] = serde_json::json!(false);
        sh["items"][0]["unshare"] = serde_json::json!(false);
        sh["items"][0]["pending"] = serde_json::json!(false);
        s.library
            .lock()
            .unwrap()
            .set_setting(&format!("person.{key}.collections"), &sh.to_string())
            .unwrap();

        // Tag write fails once -> stays pending (`tagged: true`)
        *store.fail_write_after.lock().unwrap() = Some(0);
        let (st, put_res) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&token),
            Some(serde_json::json!({"uri": curi, "label": "devtwo"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{put_res}");
        assert_eq!(pending(&s, key).unwrap(), 1);
        *store.fail_write_after.lock().unwrap() = None;

        // Next pass: Yes on HS writes the tag even though local collection copy says private
        let (st, _) = call_as(&app, "GET", "/v1/tags?fresh=1", Some(&token), None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(pending(&s, key).unwrap(), 0);
        assert!(
            labels_there(&store)
                .get(&curi)
                .is_some_and(|v| v.contains(&"devtwo".into())),
            "Yes on HS must write waiting tag: {:?}",
            labels_there(&store)
        );
    }

    /// A listener with a stale `read_at` whose homeserver fails to list syncs at most once per
    /// `/v1/home/tag` request, rather than once when decorating Pinakes rows and again in `own_tagged`.
    #[tokio::test]
    async fn tag_page_stale_listener_homeserver_syncs_at_most_once() {
        let _home_lock = crate::tests::HOME_TEST_LOCK.lock().await;
        struct ClearHome;
        impl Drop for ClearHome {
            fn drop(&mut self) {
                crate::home::invalidate_all();
            }
        }
        let _clear_home = ClearHome;
        crate::home::invalidate_all();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mock = axum::Router::new().route(
            "/v1/search",
            axum::routing::get(|| async {
                axum::Json(serde_json::json!({
                    "items": [],
                    "facets": { "tags": [] }
                }))
            }),
        );
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let pubky = pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s = crate::tests::state_with(dir.path(), Some("owner-secret"), pubky).await;
        s.set_contact("test@example.org").unwrap();
        let listener_key = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        {
            let lib = s.library.lock().unwrap();
            lib.set_setting(
                "people",
                &serde_json::json!({
                    "people": [
                        {"key": listener_key, "access": "music", "music_enabled": true, "added_at": 1}
                    ]
                })
                .to_string(),
            )
            .unwrap();
            lib.set_setting(
                &format!("person.{listener_key}.tags"),
                &serde_json::json!({
                    "items": [
                        {"id": "la1", "uri": "https://tidal.com/track/771122", "label": "chill", "created_at": 1, "pending": false}
                    ],
                    "pending_deletes": [],
                    "not_music": [],
                    "skipped_posts": {},
                    "rechecked_collections": true,
                    "rechecked_skipped": true,
                    "read_at": 0,
                    "unread": false
                })
                .to_string(),
            )
            .unwrap();
        }
        let store = Arc::new(MockTagHomeserver::default());
        store.no_listing.store(true, std::sync::atomic::Ordering::SeqCst);
        s.set_personal_homeserver(store.clone());

        let l_tok = crate::accounts::mint(&s, listener_key).unwrap();
        let app = crate::router(s.clone());
        let (st, pg) = tokio::time::timeout(
            Duration::from_secs(5),
            call_as(
                &app,
                "GET",
                "/v1/home/tag?labels=chill&limit=60&suggested=false",
                Some(&l_tok),
                None,
            ),
        )
        .await
        .expect("call_as timed out in 5s");
        assert_eq!(st, StatusCode::OK, "{pg}");
        let listed = store.listed_dirs.lock().unwrap().clone();
        assert_eq!(
            listed.len(),
            1,
            "stale listener homeserver must be synchronized at most once per tag-page request: {listed:?}"
        );
    }

    #[tokio::test]
    async fn listener_rename_and_merge_legacy_hash_on_non_collection_leaves_normalized_editable_untouched() {
        let (_dir, s, store, token, _songs) = listener_with(0).await;
        let key = "b".repeat(52);
        let app = crate::router(s.clone());
        const AUTHOR_C: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let stays_post = format!(
            "pubky://{AUTHOR_C}/pub/social/v1/posts/{}",
            pm_pubky::ids::timestamp_id(1_792_551_002_000_000)
        );
        crate::personal::mark_collection_marks(&s, &key, std::slice::from_ref(&stays_post), &[]).unwrap();
        let (st, _) = call_as(
            &app,
            "PUT",
            "/v1/bookmarks",
            Some(&token),
            Some(serde_json::json!({"uri": stays_post})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let editable_uri = "https://tidal.com/track/771122";
        let (t_stays, _, path_stays) = v1::music_tag(&stays_post, "#chill", 1_792_551_010_000_000).unwrap();
        let (t_edit, _, path_edit) = v1::music_tag(editable_uri, "chill", 1_792_551_011_000_000).unwrap();
        {
            let mut f = store.files.lock().unwrap();
            f.insert(
                format!("{key}:{path_stays}"),
                serde_json::to_vec(&t_stays).unwrap(),
            );
            f.insert(format!("{key}:{path_edit}"), serde_json::to_vec(&t_edit).unwrap());
        }

        // Pull `#chill` while bookmarked, then remove the bookmark so `stays_post` becomes `stays: true`.
        let (st, _) = call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        assert_eq!(st, StatusCode::OK);
        let (st, _) = call_as(
            &app,
            "DELETE",
            &format!(
                "/v1/bookmarks?uri={}",
                url::form_urlencoded::byte_serialize(stays_post.as_bytes()).collect::<String>()
            ),
            Some(&token),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);

        let (st_ren, ren) = call_as(
            &app,
            "POST",
            "/v1/tags/rename",
            Some(&token),
            Some(serde_json::json!({ "from": "#chill", "to": "ambient" })),
        )
        .await;
        assert_eq!(st_ren, StatusCode::OK, "{ren}");
        assert_eq!(
            ren["updated"], 0,
            "legacy #chill only on non-collection post must not rename editable chill: {ren}"
        );

        let (st_merge, merge) = call_as(
            &app,
            "POST",
            "/v1/tags/merge",
            Some(&token),
            Some(serde_json::json!({ "sources": ["#chill"], "to": "ambient" })),
        )
        .await;
        assert_eq!(st_merge, StatusCode::OK, "{merge}");
        assert_eq!(
            merge["updated"], 0,
            "legacy #chill only on non-collection post must not merge editable chill: {merge}"
        );

        let (_, listed) = call_as(&app, "GET", "/v1/tags", Some(&token), None).await;
        let tags: Vec<(&str, &str)> = listed["tags"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| (t["uri"].as_str().unwrap(), t["label"].as_str().unwrap()))
            .collect();
        assert!(tags.contains(&(editable_uri, "chill")), "{listed}");
        assert!(tags.contains(&(stays_post.as_str(), "#chill")), "{listed}");
    }
}
