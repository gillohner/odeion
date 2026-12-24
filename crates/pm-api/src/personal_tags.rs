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
use crate::tags::{make_tag, normal_label, stored_label};
use crate::types::*;
use crate::{ApiError, ApiResult};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_model::MusicUri;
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

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Copy {
    #[serde(default)]
    items: Vec<PersonalTag>,
    #[serde(default)]
    pending_deletes: Vec<String>,
    /// Ids of tag files that are not on music (another app's): listed, never read again.
    #[serde(default)]
    not_music: Vec<String>,
    /// When the folder was last read in full (Unix seconds).
    #[serde(default)]
    read_at: i64,
    /// The last read stopped before its end: tags on the homeserver are missing here.
    #[serde(default)]
    unread: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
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
    let lib = s.library.lock().expect("library poisoned");
    lib.set_setting(&copy_key(key), &serde_json::to_string(c).expect("tags serialize"))?;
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

fn tag_entries(c: &Copy, filter_uri: Option<&str>) -> Vec<TagEntry> {
    c.shown()
        .filter(|t| filter_uri.is_none_or(|u| t.uri == u))
        .map(|t| TagEntry {
            uri: t.uri.clone(),
            label: t.label.clone(),
            created_at: t.created_at,
            synced: !t.pending,
            pending: false,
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

    /// Whether the node may write this person's tags: connected, and the grant has the tags
    /// folder (one from before listeners could tag has not).
    async fn may_tag(&self, b: &dyn PersonalHomeserver) -> bool {
        b.connected(self.key)
            && tokio::time::timeout_at(self.until, b.may_tag(self.key))
                .await
                .unwrap_or(true)
    }
}

/// Sends what waits: the new tags, then the removals. A tag that was replaced goes only when the
/// homeserver has the one in its place.
async fn push(b: &dyn PersonalHomeserver, c: &mut Copy, w: &mut Work<'_>) -> Result<Option<Stop>, ApiError> {
    let new: Vec<PersonalTag> = c.items.iter().filter(|t| t.pending).cloned().collect();
    for it in new {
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
    let gone = c.items.iter().filter(|t| t.replaced_by.is_some());
    let gone: Vec<String> = gone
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

/// Reads the tags folder: what is new there comes in, what is gone there goes here.
async fn pull(b: &dyn PersonalHomeserver, c: &mut Copy, w: &mut Work<'_>) -> Result<Option<Stop>, ApiError> {
    let expected = c.items.iter().any(|t| !t.pending);
    let dir = v1::tags_dir();
    let paths = match w.call(b.list(w.key, &dir, expected)).await? {
        Ok(Ok(p)) => p,
        Ok(Err(_)) => return Ok(Some(Stop::Later)),
        Err(stop) => return Ok(Some(stop)),
    };
    // (`expected`: an empty folder has been asked for twice, so it is empty)
    let remote: HashSet<&str> = paths.iter().filter_map(|p| v1::tag_id_of(p)).collect();
    c.items.retain(|t| t.pending || remote.contains(t.id.as_str()));
    c.not_music.retain(|id| remote.contains(id.as_str()));
    let known: HashSet<String> = c
        .items
        .iter()
        .map(|t| &t.id)
        .chain(&c.pending_deletes)
        .chain(&c.not_music)
        .cloned()
        .collect();
    c.unread = true;
    for path in &paths {
        let Some(id) = v1::tag_id_of(path).filter(|id| !known.contains(*id)) else {
            continue;
        };
        match w.call(b.read(w.key, path)).await? {
            Ok(Ok(Some(bytes))) => match v1::music_tag_from(path, &bytes) {
                Some((tid, t)) => c.items.push(PersonalTag {
                    id: tid,
                    uri: t.uri,
                    label: t.label,
                    created_at: t.created_at,
                    pending: false,
                    replaced_by: None,
                }),
                None => c.not_music.push(id.to_string()),
            },
            Ok(Ok(None)) => {}
            // (over the size the node reads: never readable here)
            Ok(Err(_)) => c.not_music.push(id.to_string()),
            Err(stop) => return Ok(Some(stop)),
        }
    }
    c.unread = false;
    c.read_at = pm_library::db::now_unix();
    Ok(None)
}

/// Sends what waits and reads what is new (bounded per request), then the copy and where the
/// homeserver stands.
async fn sync_copy(
    s: &Arc<NodeState>,
    key: &str,
    started: u64,
    w: &mut Work<'_>,
) -> Result<(Copy, PersonalState), ApiError> {
    let b = backend(s);
    let mut c = load(s, key)?;
    let connected = w.may_tag(b.as_ref()).await;
    let mut lost = is_lost(s, key)?;
    let mut stop = None;
    let age = pm_library::db::now_unix() - c.read_at;
    let fresh = !c.unread && c.waiting() == 0 && (0..FRESH_SECS).contains(&age);
    if connected && !lost && !fresh {
        stop = push(b.as_ref(), &mut c, w).await?;
        if stop.is_none() {
            stop = pull(b.as_ref(), &mut c, w).await?;
        }
        lost = stop == Some(Stop::Lost);
        save(s, key, &c, started).await?;
        if stop == Some(Stop::Later) {
            finish_later(s, key, started);
        }
    }
    let state = PersonalState {
        connected,
        lost: connected && lost,
        pending: c.waiting(),
        stale: stop == Some(Stop::Later) || (connected && c.unread),
    };
    Ok((c, state))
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
            let Ok((c, state)) = sync_copy(&s, &key, started, &mut w).await else {
                return;
            };
            if !state.connected || state.lost || !state.stale {
                return;
            }
            let now = Some((c.waiting(), c.items.len() + c.not_music.len()));
            idle = if now == before { idle + 1 } else { 0 };
            if c.waiting() == 0 && idle >= IDLE_READS {
                return;
            }
            before = now;
        }
    });
}

/// At the node's start: goes on with what was waiting when it stopped.
pub(crate) fn resume(s: &Arc<NodeState>) {
    let kept = {
        let lib = s.library.lock().expect("library poisoned");
        lib.settings_with_prefix(PERSON_PREFIX).unwrap_or_default()
    };
    for (name, json) in kept {
        let key = name
            .strip_prefix(PERSON_PREFIX)
            .and_then(|k| k.strip_suffix(".tags"));
        let waits = |j: &str| serde_json::from_str::<Copy>(j).is_ok_and(|c| c.waiting() > 0);
        if let Some(key) = key.filter(|_| waits(&json)) {
            finish_later(s, key, request_started(s));
        }
    }
}

pub(crate) async fn all_tags(s: &Arc<NodeState>, key: &str) -> Result<Vec<TagEntry>, ApiError> {
    Ok(list(s, key, None).await?.0.tags)
}

pub(crate) async fn list(s: &Arc<NodeState>, key: &str, filter_uri: Option<&str>) -> ApiResult<Tags> {
    let started = request_started(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    require_access(s, key, started)?;
    let mut w = Work::new(s, key, started);
    let (c, hs) = sync_copy(s, key, started, &mut w).await?;
    Ok(Json(Tags {
        uri: filter_uri.map(str::to_string),
        tags: tag_entries(&c, filter_uri),
        needs_match: false,
        homeserver: Some(hs),
    }))
}

fn changed(uri: &str, label: &str, tagged: bool) -> Response {
    Json(TagChanged {
        uri: uri.to_string(),
        label: label.to_string(),
        tagged,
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
    let stop = push(backend(s).as_ref(), c, w).await?;
    save(s, key, c, started).await?;
    match stop {
        Some(Stop::Lost) => return Ok(Some(needs_connect(true))),
        Some(Stop::Later) => finish_later(s, key, started),
        None => {}
    }
    Ok(None)
}

pub(crate) async fn put(
    s: &Arc<NodeState>,
    key: &str,
    uri: &MusicUri,
    label: &str,
) -> Result<Response, ApiError> {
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
    let (tag, id) = make_tag(uri, &normal_label(label)?)?;
    let age = pm_library::db::now_unix() - c.read_at;
    // (only from a copy just read: another app may have taken it off since)
    if (0..FRESH_SECS).contains(&age) && c.shown().any(|t| t.id == id && !t.pending) {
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

pub(crate) async fn delete(
    s: &Arc<NodeState>,
    key: &str,
    target_uri: Option<&str>,
    label: &str,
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
        let (now, state) = sync_copy(s, key, started, &mut w).await?;
        if state.lost {
            return Ok(needs_connect(true));
        }
        if let Some(e) = not_whole(&now) {
            return Err(e);
        }
        c = now;
    }
    let here = |t: &PersonalTag| target_uri.is_none_or(|u| t.uri == u);
    let label = stored_label(c.shown().filter(|t| here(t)).map(|t| t.label.as_str()), label)?;
    let mut out: HashSet<String> = c
        .shown()
        .filter(|t| t.label == label && here(t))
        .map(|t| t.id.clone())
        .collect();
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
    Ok(changed(target_uri.unwrap_or_default(), &label, false))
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
    let (mut c, state) = sync_copy(s, key, started, &mut w).await?;
    if state.lost {
        return Ok(needs_connect(true));
    }
    if let Some(e) = not_whole(&c) {
        return Err(e);
    }
    let from = crate::tags::source_labels(c.shown().map(|t| t.label.as_str()), sources, &to_label)?;
    let old: HashMap<String, String> = c
        .shown()
        .filter(|t| from.contains(&t.label))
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
        let mu = MusicUri::parse(uri).map_err(|e| ApiError::bad_request(format!("{uri}: {e}")))?;
        let (tag, id) = make_tag(&mu, &to_label)?;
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
            if self.no_listing.load(std::sync::atomic::Ordering::SeqCst) {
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

    /// The labels on the stand-in homeserver, by song.
    fn labels_there(store: &MockTagHomeserver) -> std::collections::BTreeMap<String, Vec<String>> {
        let mut by: std::collections::BTreeMap<String, Vec<String>> = Default::default();
        for body in store.files.lock().unwrap().values() {
            let v: serde_json::Value = serde_json::from_slice(body).unwrap();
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
}
