//! A listener's own Collections on their own homeserver (TASK-listener-personal-library-1104,
//! ADR 0016 step 5; the grant and their Bookmarks are in [`crate::personal`]). The owner's stay
//! what they were: rows in the library ([`crate::playlists`]), pushed by the owner's sync.
//!
//! - **Their homeserver** holds them the way the owner's sync writes the owner's: social v1
//!   `collection` posts, every version a private draft under `/priv/social/v1/posts/`, and a
//!   public one also published under `/pub/social/v1/posts/` (pubky-social-specs `plan_publish`).
//! - **The node's copy** (`person.<z32>.collections`) answers at once. A change made while their
//!   homeserver is away waits there and is written at their next read or write: the newest state
//!   of the collection, not every step. A newer version from their homeserver (written on
//!   another device) replaces the copy's, and one deleted there goes here too. A change that
//!   waited is written whole as the node has it, its sharing included: the newest change wins,
//!   so a rename made here while away unpublishes a share made since on another device. This
//!   holds too for a change that waits because another app wrote a version in the middle of the
//!   node's request: it is written later on top of that version, which stays in their history.
//! - **Routes:** `/v1/collections` and `/v1/playlists` answer each caller with their own: the
//!   owner [`crate::playlists`], a listener this module. What only the owner has stays refused
//!   (accounts.rs): node-only songs, play orders and pins, imports, Play from.
//! - **Play:** a listener's collection queues what the library has, on a zone open to them.
//!   Nothing plays through the owner's streaming accounts.

use crate::accounts::{Caller, Role, PERSON_PREFIX};
use crate::personal::{self, PersonalError, PersonalHomeserver};
use crate::playlists;
use crate::state::NodeState;
use crate::types::*;
use crate::{ApiError, ApiResult};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use pm_library::Library;
use pm_pubky::v1;
use pm_pubky::{MusicContent, MusicPost, Playlist};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

/// At most this many of their collections are downloaded per request (a first connect with
/// many); the rest come with the next.
const READS_PER_REQUEST: usize = 16;

/// Shared by listings, downloads, replay and removals, including the fallback. A slow
/// homeserver cannot keep the person operation lock for a whole backlog. Each completed
/// mutation is checkpointed; reaching either limit leaves the remaining intent pending.
const CALLS_PER_REQUEST: usize = 32;
/// The time one request may spend waiting on their homeserver, all calls together. The node's
/// own work (reading and saving a large copy) doesn't count: on slow hardware it could otherwise
/// use the whole allowance before the first write, and every request would leave it waiting.
const REQUEST_TIME: Duration = Duration::from_secs(8);
/// The time one request may take in all, its own work included: how long it can hold their
/// person operation lock. Generous next to [`REQUEST_TIME`], so a large copy on slow hardware
/// still gets its writes done, but a request can't work through every collection for minutes.
const REQUEST_WORK_TIME: Duration = Duration::from_secs(60);

struct Work<'a> {
    state: &'a NodeState,
    key: &'a str,
    /// The authenticated revision, captured before waiting for the person operation lock.
    started: u64,
    left: usize,
    reads: usize,
    /// Time spent waiting on their homeserver so far in this request.
    waited: Duration,
    /// When the request's work began ([`REQUEST_WORK_TIME`]).
    begun: tokio::time::Instant,
}

impl<'a> Work<'a> {
    fn new(state: &'a NodeState, key: &'a str, started: u64) -> Self {
        Self {
            state,
            key,
            started,
            left: CALLS_PER_REQUEST,
            reads: READS_PER_REQUEST,
            waited: Duration::ZERO,
            begun: tokio::time::Instant::now(),
        }
    }

    fn available(&self) -> bool {
        self.left > 0 && self.waited < REQUEST_TIME && self.begun.elapsed() < REQUEST_WORK_TIME
    }

    /// Access failures escape the operation; backend failures retain their offline/retry
    /// meaning. Keeping them separate prevents a stale revision being treated as a delay.
    async fn call<T>(
        &mut self,
        f: impl Future<Output = Result<T, PersonalError>>,
    ) -> Result<Result<T, PersonalError>, ApiError> {
        personal::require_access(self.state, self.key, self.started)?;
        if !self.available() {
            return Ok(Err(PersonalError::Unreachable(
                "collection work will continue on the next request".into(),
            )));
        }
        self.left -= 1;
        let asked = tokio::time::Instant::now();
        let result = tokio::time::timeout(REQUEST_TIME.saturating_sub(self.waited), f)
            .await
            .unwrap_or_else(|_| {
                self.left = 0;
                Err(PersonalError::Unreachable(
                    "the collection request's time for their homeserver is used up".into(),
                ))
            });
        self.waited += asked.elapsed();
        // A completed call cannot be undone. Reject its stale result before any further
        // remote call, error handling that writes a grant flag, or local checkpoint.
        personal::require_access(self.state, self.key, self.started)?;
        Ok(result)
    }

    async fn read(
        &mut self,
        b: &dyn PersonalHomeserver,
        key: &str,
        path: &str,
    ) -> Result<Result<Option<Vec<u8>>, PersonalError>, ApiError> {
        personal::require_access(self.state, self.key, self.started)?;
        if self.reads == 0 {
            return Ok(Err(PersonalError::Unreachable(
                "collection downloads will continue on the next request".into(),
            )));
        }
        self.reads -= 1;
        self.call(b.read(key, path)).await
    }
}

/// At most this many of their collections are kept on the node; newer ones from their homeserver
/// beyond it aren't taken, and making one more here is refused. Their listings are bounded too
/// (`personal::PERSONAL_LIST`), so their homeserver can't make the node hold more.
const MAX_COLLECTIONS: usize = 1_000;

/// At most this big, one of their collections as written (its social post): the node can't read
/// back a bigger one ([`pm_pubky::homeserver::OBJECT_MAX`]).
const MAX_COLLECTION_BYTES: usize = pm_pubky::homeserver::OBJECT_MAX;

/// At most this big, the node's whole copy of one listener's collections, as stored.
const MAX_SHELF_BYTES: usize = 32 * 1024 * 1024;

/// Older releases could save a bigger copy; up to twice [`MAX_SHELF_BYTES`] is read and then
/// bounded ([`bound_existing`]). A bigger one is never parsed: it stays saved exactly as it is,
/// and every request says it can't be read, as for a copy that doesn't parse.
const MAX_SAVED_SHELF_BYTES: usize = 2 * MAX_SHELF_BYTES;

fn bytes_of<T: Serialize>(x: &T) -> usize {
    serde_json::to_vec(x).map_or(usize::MAX, |v| v.len())
}

/// How big `p` is as the social post the node writes for it.
fn post_size(p: &Playlist) -> usize {
    match v1::to_v1(&MusicContent::Playlist(p.clone())) {
        Ok(v1::V1Post::Social(post)) => bytes_of(&post),
        _ => 0,
    }
}

/// The node's copy of one listener's collections.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Shelf {
    #[serde(default)]
    items: Vec<Kept>,
    /// Newest versions of their private posts that aren't music collections (other drafts of
    /// theirs): not downloaded again.
    #[serde(default)]
    other: Vec<String>,
    /// Newest versions of their collections the node left unread because its copy would pass
    /// [`MAX_SHELF_BYTES`], with what they would take: not downloaded again until they fit (other
    /// collections deleted or shortened), and never written over.
    #[serde(default)]
    too_big: Vec<TooBig>,
    /// The last read couldn't list all of their posts (more than the node lists, or their
    /// homeserver away): `GET /v1/me/homeserver` says `stale`.
    #[serde(default)]
    behind: bool,
    /// Deleted own collection URIs whose own public tags still need to be verified gone after one
    /// complete read of the tags folder with no failed delete (`full pubky://.../posts/<id>` URIs;
    /// bare legacy ids are adopted for `key`).
    #[serde(default)]
    closed_deleted: std::collections::HashSet<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct TooBig {
    path: String,
    bytes: usize,
}

/// Whether a version left unread for the copy's size would fit now, in place of `was`.
fn fits_now(sh: &Shelf, path: &str, was: usize) -> bool {
    sh.too_big
        .iter()
        .find(|t| t.path == path)
        .is_some_and(|t| reserved_size(sh).saturating_sub(was).saturating_add(t.bytes) <= MAX_SHELF_BYTES)
}

/// What a refresh found: whether the node couldn't read what is there, and the collections
/// whose newer version it left unread (to stay within [`MAX_SHELF_BYTES`], or one it can't read
/// or hold at all): a change of those is refused rather than written over it; a delete goes.
#[derive(Debug, Default)]
struct Caught {
    stale: bool,
    closed_newly: bool,
    held_back: std::collections::HashMap<String, Held>,
}

/// Why a collection is held back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Held {
    /// Its newer version would take the node past [`MAX_SHELF_BYTES`].
    Size,
    /// Its newer version is one the node can't read or hold (over its read cap, refused, or not
    /// a collection it can keep).
    Unreadable,
}

/// Whether the node already knows a version of `k` newer than its head that it set aside
/// (`other`) or left unread for the copy's size (`too_big`), even when it can read nothing now.
fn known_unread(other: &[String], too_big: &[TooBig], k: &Kept) -> Option<Held> {
    let newer = |path: &str| {
        v1::parse_version(path).is_some_and(|(id, edit)| id == k.id && edit.as_bytes() >= k.head.as_bytes())
    };
    if other.iter().any(|p| newer(p)) {
        Some(Held::Unreadable)
    } else if too_big.iter().any(|t| newer(&t.path)) {
        Some(Held::Size)
    } else {
        None
    }
}

impl Caught {
    fn stale(stale: bool) -> Self {
        Self {
            stale,
            ..Self::default()
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Kept {
    id: String,
    playlist: Playlist,
    #[serde(default)]
    public: bool,
    /// The newest version the node has, written or read (its edit id); empty before the first.
    #[serde(default)]
    head: String,
    /// Only current heads and an in-flight write's paths. Full histories are listed for each
    /// deletion batch, never cached here: older remote paths cannot grow the shelf unboundedly.
    #[serde(default)]
    versions: Vec<String>,
    /// Changed here and not on their homeserver yet.
    #[serde(default)]
    pending: bool,
    /// Deleted here: its versions go at the next write.
    #[serde(default)]
    deleted: bool,
    /// An explicit make-private intent may remove published copies even while an unfamiliar
    /// private head prevents rewriting the collection.
    #[serde(default, skip_serializing_if = "is_false")]
    unshare: bool,
    /// The exact version being sent. Retrying an interrupted write uses the same path/body.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    writing: Option<Writing>,
    /// Set when `observe` empties `head` after a remote wipe without a mark (`b 2`).
    #[serde(default, skip_serializing_if = "is_false")]
    was_on_homeserver: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Writing {
    edit: String,
    drafted: bool,
    published: bool,
}

/// Whether the node knows a draft of `k` (a private version): its private folder is then
/// expected to list something. One only known by its public copy isn't.
fn has_drafts(k: &Kept) -> bool {
    k.versions.iter().any(|p| p.starts_with("/priv/"))
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// Reserve the largest checkpoint, not just today's encoding. A first draft fills the head;
/// after an uncertain response, observation can fill it before `drafted` becomes true. Keep
/// the full head growth available without claiming that a planned write has landed. Clearing
/// `behind` can also grow the shelf by one byte; completion removes the larger Writing record.
fn reserved_size(sh: &Shelf) -> usize {
    bytes_of(sh)
        + usize::from(sh.behind)
        + sh.items
            .iter()
            .filter_map(|k| k.writing.as_ref().map(|w| (k, w)))
            .map(|(k, w)| bytes_of(&w.edit).saturating_sub(bytes_of(&k.head)))
            .sum::<usize>()
}

fn shelf_key(key: &str) -> String {
    format!("{PERSON_PREFIX}{}.collections", key.trim_start_matches("pubky"))
}

fn load(s: &NodeState, key: &str) -> Result<Shelf, ApiError> {
    let lib = s.library.lock().expect("library poisoned");
    let saved = shelf_key(key);
    // Its size first, from the database: an oversized copy is never read into memory at all
    if let Some(bytes) = lib
        .setting_bytes(&saved)?
        .filter(|n| *n > MAX_SAVED_SHELF_BYTES as u64)
    {
        return Err(ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!(
                "cannot read saved collections: {} MiB, over the {} MiB this node reads (kept as they are)",
                bytes >> 20,
                MAX_SAVED_SHELF_BYTES >> 20
            ),
        ));
    }
    let Some(json) = lib.get_setting(&saved)? else {
        return Ok(Shelf::default());
    };
    serde_json::from_str(&json).map_err(|e| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("cannot read saved collections: {e}"),
        )
    })
}

async fn save(s: &NodeState, key: &str, sh: &Shelf, started: u64) -> Result<(), ApiError> {
    let encoded = serde_json::to_string(sh).expect("serializes");
    if encoded.len() > MAX_SHELF_BYTES {
        return Err(shelf_full());
    }
    // Restore invalidates the revision and replaces the database under this same guard.
    // Every acceptance, progress checkpoint and final save must commit on that boundary,
    // even if the restored roster still enables this person. No network work holds it.
    let _roster = s.roster.lock().await;
    personal::require_access(s, key, started)?;
    let lib = s.library.lock().expect("library poisoned");
    lib.set_setting(&shelf_key(key), &encoded)?;
    Ok(())
}

/// How many of their collections wait to be written (`GET /v1/me/homeserver`).
pub(crate) fn pending(s: &NodeState, key: &str) -> Result<usize, ApiError> {
    Ok(load(s, key)?.items.iter().filter(|k| k.pending).count())
}

/// URIs of sibling items sharing any of this listener's collections with `target_uri`.
pub(crate) fn sibling_uris_in_collections(
    s: &NodeState,
    key: &str,
    target_uri: Option<&str>,
) -> std::collections::HashSet<String> {
    let mut out = std::collections::HashSet::new();
    let Some(target) = target_uri.map(str::trim).filter(|u| !u.is_empty()) else {
        return out;
    };
    let Ok(sh) = load(s, key) else {
        return out;
    };
    for k in sh.items {
        if k.playlist.items.iter().any(|it| it.uri == target) {
            for it in k.playlist.items {
                if it.uri != target {
                    out.insert(it.uri);
                }
            }
        }
    }
    out
}

/// Stored collection copy for `key`, if present.
pub(crate) fn get_playlist(s: &NodeState, key: &str, id: &str) -> Result<Option<Playlist>, ApiError> {
    Ok(load(s, key)?
        .items
        .into_iter()
        .find(|k| k.id == id)
        .map(|k| k.playlist))
}

/// Whether the node's last read of their collections was incomplete (`GET /v1/me/homeserver`).
pub(crate) fn behind(s: &NodeState, key: &str) -> Result<bool, ApiError> {
    Ok(load(s, key)?.behind)
}

/// Why their homeserver didn't take a change, as the listener reads it.
fn why_not(e: &PersonalError) -> &str {
    match e {
        PersonalError::NoGrant => "this node has no approval from you to write there",
        PersonalError::Refused(m) | PersonalError::Unreachable(m) | PersonalError::Rejected(m) => m,
    }
}

fn rejected(e: impl std::fmt::Display) -> PersonalError {
    PersonalError::Rejected(e.to_string())
}

fn shelf_full() -> ApiError {
    ApiError::new(
        StatusCode::PAYLOAD_TOO_LARGE,
        format!(
            "Your collections on this node would be over {} MiB: delete or shorten some first",
            MAX_SHELF_BYTES >> 20
        ),
    )
}

/// Keep only the two current heads. History remains on the homeserver and is listed afresh
/// before every mutation. In-flight paths are reserved before their writes begin.
fn compact_versions(paths: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut roots = BTreeMap::new();
    for path in paths {
        let root = if path.starts_with("/pub/") { "pub" } else { "priv" };
        let entry = roots.entry(root).or_default();
        if path > *entry {
            *entry = path;
        }
    }
    roots.into_values().collect()
}

/// Old releases could persist an oversized cache through history growth. Only remotely backed,
/// non-pending cache entries may be evicted to recover that legacy state. Pending user intent
/// and the collection being edited are retained. Evicted data is fetched again from its source.
fn bound_existing(sh: &mut Shelf, keep: Option<&str>) -> Result<(), ApiError> {
    for k in &mut sh.items {
        k.versions = compact_versions(std::mem::take(&mut k.versions));
    }
    while reserved_size(sh) > MAX_SHELF_BYTES {
        sh.behind = true;
        if sh.other.pop().is_some() || sh.too_big.pop().is_some() {
            continue;
        }
        let Some(i) = sh
            .items
            .iter()
            .rposition(|k| !k.pending && !k.head.is_empty() && Some(k.id.as_str()) != keep)
        else {
            return Err(shelf_full());
        };
        sh.items.remove(i);
    }
    Ok(())
}

fn replace(sh: &mut Shelf, k: Kept) -> Result<(), ApiError> {
    let mut candidate = sh.clone();
    if let Some(i) = candidate.items.iter().position(|x| x.id == k.id) {
        candidate.items[i] = k;
    } else {
        candidate.items.push(k);
    }
    if reserved_size(&candidate) > MAX_SHELF_BYTES {
        return Err(shelf_full());
    }
    *sh = candidate;
    Ok(())
}

#[derive(Default)]
struct Remote {
    private: Option<v1::Head>,
    public: Option<v1::Head>,
    has_deleted_mark: bool,
}

impl Remote {
    fn heads(&self) -> impl Iterator<Item = &v1::Head> {
        [&self.private, &self.public].into_iter().flatten()
    }
    fn versions(&self) -> Vec<String> {
        // Public copies go first: an interrupted delete still reduces exposure.
        [&self.public, &self.private]
            .into_iter()
            .flatten()
            .flat_map(|h| h.versions.iter().cloned())
            .collect()
    }
}

/// Whether two listings of one collection have the same current versions. Another app's
/// change is a new version, a new path: equal head paths mean nobody wrote one in between.
fn same_heads(a: &Remote, b: &Remote) -> bool {
    let path = |h: &Option<v1::Head>| h.as_ref().map(|h| h.path.clone());
    path(&a.private) == path(&b.private) && path(&a.public) == path(&b.public)
}

/// A listing that failed around a change: the change waits. Never a refusal of the change
/// itself, which would drop an accepted edit as one the homeserver won't keep.
fn unlisted(e: PersonalError) -> PersonalError {
    match e {
        PersonalError::Rejected(m) => PersonalError::Unreachable(m),
        e => e,
    }
}

/// Another app wrote the collection between the node's listing and its change.
fn changed_meanwhile() -> PersonalError {
    PersonalError::Unreachable(
        "the collection changed on their homeserver meanwhile: the change is written at the next request"
            .into(),
    )
}

enum Pushed {
    Done,
    Held,
    Waiting(PersonalError),
    Full,
}

type Prepared = (String, serde_json::Value, Option<(String, serde_json::Value)>);

fn prepare(key: &str, k: &mut Kept) -> Result<Prepared, PersonalError> {
    let id = k.id.clone();
    let owner = match v1::PubkyId::try_from(key) {
        Ok(o) => o,
        Err(e) => return Err(rejected(e)),
    };
    let post = match v1::to_v1(&MusicContent::Playlist(k.playlist.clone())) {
        Ok(v1::V1Post::Social(p)) => p,
        other => return Err(rejected(format!("not a collection: {other:?}"))),
    };
    if k.writing.is_none() {
        let path = match v1::V1Post::Social(post.clone()).version_path(
            &k.id,
            (!k.head.is_empty()).then_some(k.head.as_str()),
            v1::Root::Priv,
            &owner,
        ) {
            Ok(p) => p,
            Err(e) => return Err(rejected(e)),
        };
        let (_, edit) = v1::parse_version(&path).expect("a version path");
        k.writing = Some(Writing {
            edit,
            drafted: false,
            published: false,
        });
    }
    let writing = k.writing.clone().expect("prepared write");
    let path = format!(
        "{}{id}/{}.json",
        v1::posts_dir(v1::Root::Priv, v1::SOCIAL_NAMESPACE),
        writing.edit
    );
    let publication = if k.public {
        match v1::publish_plan(&post, &id, &writing.edit, &owner) {
            Ok(p) => Some(p),
            Err(e) => return Err(rejected(e)),
        }
    } else {
        None
    };
    k.versions.push(path.clone());
    if let Some((dest, _)) = &publication {
        k.versions.push(dest.clone());
    }
    k.versions = compact_versions(std::mem::take(&mut k.versions));
    Ok((
        path,
        serde_json::to_value(post).expect("a post serializes"),
        publication,
    ))
}

struct ListenerDeleteIo<'a, 'w> {
    s: &'a NodeState,
    b: &'a dyn PersonalHomeserver,
    key: &'a str,
    sh: &'a mut Shelf,
    k: &'a mut Kept,
    work: &'a mut Work<'w>,
}

enum ListenerDeleteErr {
    Access(ApiError),
    Personal(PersonalError),
}

impl pm_pubky::collections_util::CollectionDeleteIo for ListenerDeleteIo<'_, '_> {
    type Error = ListenerDeleteErr;

    fn delete_path(&mut self, path: String) -> futures_util::future::BoxFuture<'_, Result<(), Self::Error>> {
        Box::pin(async move {
            if !crate::people::may_use_music(self.s, self.key) {
                return Err(ListenerDeleteErr::Personal(PersonalError::NoGrant));
            }
            match self.work.call(self.b.remove(self.key, &path)).await {
                Ok(Ok(())) => {
                    self.k.versions.retain(|p| p != &path);
                    replace(self.sh, self.k.clone()).map_err(ListenerDeleteErr::Access)?;
                    save(self.s, self.key, self.sh, self.work.started)
                        .await
                        .map_err(ListenerDeleteErr::Access)?;
                    Ok(())
                }
                Ok(Err(e)) => Err(ListenerDeleteErr::Personal(e)),
                Err(e) => Err(ListenerDeleteErr::Access(e)),
            }
        })
    }

    fn write_mark(
        &mut self,
        path: String,
        body: serde_json::Value,
    ) -> futures_util::future::BoxFuture<'_, Result<(), Self::Error>> {
        Box::pin(async move {
            if !crate::people::may_use_music(self.s, self.key) {
                return Err(ListenerDeleteErr::Personal(PersonalError::NoGrant));
            }
            match self.work.call(self.b.write(self.key, &path, &body)).await {
                Ok(Ok(())) => Ok(()),
                Ok(Err(e)) => Err(ListenerDeleteErr::Personal(e)),
                Err(e) => Err(ListenerDeleteErr::Access(e)),
            }
        })
    }

    fn is_full(&self, err: &Self::Error) -> bool {
        matches!(
            err,
            ListenerDeleteErr::Personal(PersonalError::Unreachable(m))
                if m.contains("507") || m.to_ascii_lowercase().contains("insufficient storage")
        )
    }
}

/// Durable intent precedes I/O. Each returned success is checkpointed before the next await;
/// a cancelled/expired write is retried at its reserved path, and removals are idempotent.
async fn push(
    b: &dyn PersonalHomeserver,
    key: &str,
    sh: &mut Shelf,
    id: &str,
    remote: &Remote,
    held: Option<Held>,
    work: &mut Work<'_>,
) -> Result<Pushed, ApiError> {
    let s = work.state;
    let mut k = sh
        .items
        .iter()
        .find(|k| k.id == id)
        .expect("pending collection")
        .clone();
    if !crate::people::may_use_music(s, key) {
        return Ok(Pushed::Waiting(PersonalError::NoGrant));
    }
    // A collection never written has no version another app could have changed meanwhile.
    let fresh = k.head.is_empty() && remote.heads().next().is_none() && !remote.has_deleted_mark;
    let prepared = if !k.deleted && held.is_none() {
        let prepared = match prepare(key, &mut k) {
            Ok(p) => p,
            Err(e) => return Ok(Pushed::Waiting(e)),
        };
        // Budget the complete shelf, including resulting paths and progress, before ANY
        // remote mutation. A refusal here leaves remote files untouched.
        if replace(sh, k.clone()).is_err() {
            return Ok(Pushed::Full);
        }
        save(s, key, sh, work.started).await?;
        Some(prepared)
    } else {
        None
    };
    let removals: Vec<String> = if k.deleted || k.unshare || (held.is_none() && !k.public) {
        remote
            .versions()
            .into_iter()
            .filter(|p| k.deleted || p.starts_with("/pub/"))
            .collect()
    } else {
        Vec::new()
    };
    let writes = prepared.as_ref().is_some_and(|(_, _, publication)| {
        k.writing
            .as_ref()
            .is_some_and(|w| !w.drafted || (publication.is_some() && !w.published))
    });
    // The homeserver has no conditional writes (a lock covers one file; another app's version is
    // a new file), so the collection is listed again right before the first change. A version
    // written since the listing this push was planned on leaves the intent pending: the next
    // request classifies that version first, then replays.
    if !fresh && (!removals.is_empty() || writes) {
        let expected = (remote.private.is_some(), remote.public.is_some());
        match list_one(b, key, id, expected, work).await? {
            Ok(now) if same_heads(&now, remote) => {}
            Ok(_) => return Ok(Pushed::Waiting(changed_meanwhile())),
            Err(e) => return Ok(Pushed::Waiting(unlisted(e))),
        }
    }
    if k.deleted {
        let pub_paths: Vec<String> = remote
            .public
            .iter()
            .flat_map(|h| h.versions.iter().cloned())
            .collect();
        let priv_paths: Vec<String> = remote
            .private
            .iter()
            .flat_map(|h| h.versions.iter().cloned())
            .collect();
        let mut del_io = ListenerDeleteIo {
            s,
            b,
            key,
            sh,
            k: &mut k,
            work,
        };
        match pm_pubky::collections_util::delete_collection(&mut del_io, id, pub_paths, priv_paths).await {
            Ok(()) => {}
            Err(ListenerDeleteErr::Access(e)) => return Err(e),
            Err(ListenerDeleteErr::Personal(e)) => return Ok(Pushed::Waiting(e)),
        }
        // Gone only when listing it again finds no version: one written meanwhile goes next time.
        if !fresh {
            match list_one(b, key, id, (false, false), work).await? {
                Ok(now) if now.heads().next().is_none() => {}
                Ok(_) => return Ok(Pushed::Waiting(changed_meanwhile())),
                Err(e) => return Ok(Pushed::Waiting(unlisted(e))),
            }
        }
        sh.items.retain(|x| x.id != id);
        sh.closed_deleted
            .insert(crate::playlists::closed_post_uri(key, id));
        save(s, key, sh, work.started).await?;
        return Ok(Pushed::Done);
    }
    for path in removals {
        if !crate::people::may_use_music(s, key) {
            return Ok(Pushed::Waiting(PersonalError::NoGrant));
        }
        if let Err(e) = work.call(b.remove(key, &path)).await? {
            return Ok(Pushed::Waiting(e));
        }
        k.versions.retain(|p| p != &path);
        replace(sh, k.clone())?;
        save(s, key, sh, work.started).await?;
    }
    if held.is_some() {
        return Ok(Pushed::Held);
    }
    let (path, body, publication) = prepared.expect("a writable collection was prepared");
    let writing = k.writing.clone().expect("prepared write");
    if !writing.drafted {
        if !crate::people::may_use_music(s, key) {
            return Ok(Pushed::Waiting(PersonalError::NoGrant));
        }
        if let Err(e) = work.call(b.write(key, &path, &body)).await? {
            return Ok(Pushed::Waiting(e));
        }
        k.head = writing.edit.clone();
        k.writing.as_mut().expect("prepared write").drafted = true;
        replace(sh, k.clone())?;
        save(s, key, sh, work.started).await?;
    }
    if let Some((dest, body)) = publication {
        if !writing.published {
            if !crate::people::may_use_music(s, key) {
                return Ok(Pushed::Waiting(PersonalError::NoGrant));
            }
            if let Err(e) = work.call(b.write(key, &dest, &body)).await? {
                return Ok(Pushed::Waiting(e));
            }
            k.writing.as_mut().expect("prepared write").published = true;
            replace(sh, k.clone())?;
            save(s, key, sh, work.started).await?;
        }
    }
    // Synced only when its own version is still the newest, and a private one has no public
    // copy left. Otherwise the intent stays pending with its progress for the next request.
    if !fresh {
        let ours = &writing.edit;
        match list_one(b, key, id, (true, k.public), work).await? {
            Ok(now)
                if now.private.as_ref().is_some_and(|h| &h.edit_id == ours)
                    && !now.heads().any(|h| &h.edit_id > ours)
                    && (k.public || now.public.is_none()) => {}
            Ok(_) => return Ok(Pushed::Waiting(changed_meanwhile())),
            Err(e) => return Ok(Pushed::Waiting(unlisted(e))),
        }
    }
    k.pending = false;
    k.unshare = false;
    k.writing = None;
    k.was_on_homeserver = false;
    replace(sh, k)?;
    save(s, key, sh, work.started).await?;
    Ok(Pushed::Done)
}

/// What a homeserver answer means for a read: a refusal marks the grant lost.
async fn read_outcome(s: &NodeState, key: &str, e: PersonalError, started: u64) -> Result<bool, ApiError> {
    match e {
        PersonalError::Refused(m) => {
            personal::mark_lost(s, key, &m, started).await?;
            Ok(false)
        }
        _ => Ok(true),
    }
}

fn hold(sh: &mut Shelf, id: &str, head: &v1::Head, why: Held, bytes: usize, caught: &mut Caught) {
    caught.held_back.insert(id.to_string(), why);
    let mut candidate = sh.clone();
    candidate.other.retain(|p| p != &head.path);
    candidate.too_big.retain(|t| t.path != head.path);
    match why {
        Held::Unreadable => candidate.other.push(head.path.clone()),
        Held::Size => candidate.too_big.push(TooBig {
            path: head.path.clone(),
            bytes,
        }),
    }
    if reserved_size(&candidate) <= MAX_SHELF_BYTES {
        *sh = candidate;
    } else {
        // No space even for a marker: don't write or advance the head. The next request must
        // classify it again. A marker is only a download optimization, never write authority.
        sh.behind = true;
    }
}

/// Classify new heads BEFORE replay, on both listing paths. An edit also validates the cached
/// head: older releases may have cached a lossy display projection. Pending intent is retained
/// while all newly seen original posts are checked, including a newer public copy.
async fn observe(
    b: &dyn PersonalHomeserver,
    key: &str,
    sh: &mut Shelf,
    id: &str,
    remote: &Remote,
    force: bool,
    work: &mut Work<'_>,
) -> Result<Caught, ApiError> {
    let s = work.state;
    let mut caught = Caught::default();
    let old = sh.items.iter().find(|k| k.id == id).cloned();
    if old.as_ref().is_some_and(|k| k.deleted) {
        return Ok(caught);
    }
    if remote.has_deleted_mark {
        let mut all_removed = true;
        for path in remote.versions() {
            if work.call(b.remove(key, &path)).await?.is_err() {
                all_removed = false;
                caught.stale = true;
                break;
            }
        }
        if !all_removed {
            return Ok(caught);
        }
        if old.as_ref().is_some_and(|k| !k.deleted) {
            caught.closed_newly = true;
            sh.closed_deleted
                .insert(crate::playlists::closed_post_uri(key, id));
        }
        sh.items.retain(|k| k.id != id);
        return Ok(caught);
    }
    if remote.private.is_none() && remote.public.is_none() {
        if let Some(mut k) = old.filter(|k| !k.deleted && (!k.pending || !k.head.is_empty() || k.public)) {
            if k.public && !k.head.is_empty() {
                caught.closed_newly = true;
                sh.closed_deleted
                    .insert(crate::playlists::closed_post_uri(key, id));
            }
            if !k.head.is_empty() || !k.pending {
                if !k.head.is_empty() {
                    k.was_on_homeserver = true;
                }
                k.public = false;
                k.head.clear();
                k.versions.clear();
                k.writing = None;
                k.pending = true;
                let _ = replace(sh, k);
            }
        }
        return Ok(caught);
    }
    if old.is_none() && sh.items.len() >= MAX_COLLECTIONS {
        return Ok(caught);
    }
    // Always sync public flag & closed_deleted from listing BEFORE returning on held_back so
    // an un-writable remote collection published/unpublished elsewhere stays accurate (l H1).
    let remote_public = remote.public.is_some();
    for k in sh.items.iter_mut() {
        if k.id == id && !k.pending && !k.deleted {
            if k.public && !remote_public {
                caught.closed_newly = true;
            }
            k.public = remote_public;
        }
    }
    if remote_public && old.as_ref().is_none_or(|k| !k.deleted) {
        sh.closed_deleted.remove(id);
        sh.closed_deleted
            .remove(&crate::playlists::closed_post_uri(key, id));
    }
    let paths: Vec<String> = remote.heads().map(|h| h.path.clone()).collect();
    sh.other
        .retain(|p| v1::parse_version(p).is_none_or(|(i, _)| i != id) || paths.contains(p));
    sh.too_big
        .retain(|t| v1::parse_version(&t.path).is_none_or(|(i, _)| i != id) || paths.contains(&t.path));
    let needs_read = |head: &v1::Head| {
        old.as_ref()
            .is_none_or(|k| force || k.pending || head.edit_id > k.head)
    };
    let was = old.as_ref().map_or(0, bytes_of);
    // A current held head already prevents replacing or replaying this collection. Check
    // both roots before downloading either sibling: otherwise an uncached private sibling
    // spends a read on every request and can permanently starve older discovery. A size
    // hold stops doing so once there is room. No cached candidate becomes write authority;
    // explicit deletion/unsharing can still remove the current public paths while held.
    for head in remote.heads() {
        if !needs_read(head) {
            continue;
        }
        if sh.other.contains(&head.path) {
            caught.held_back.insert(id.to_string(), Held::Unreadable);
        } else if sh.too_big.iter().any(|t| t.path == head.path) && !fits_now(sh, &head.path, was) {
            caught.held_back.insert(id.to_string(), Held::Size);
        }
    }
    if caught.held_back.contains_key(id) {
        return Ok(caught);
    }
    let mut candidate = old.clone();
    // The edit id of the version `candidate` was read from here, if it was
    let mut taken: Option<String> = None;
    for head in remote.heads() {
        if !needs_read(head) {
            continue;
        }
        let bytes = match work.read(b, key, &head.path).await? {
            Ok(Some(bytes)) => bytes,
            Ok(None) => {
                caught.stale = true;
                continue;
            }
            Err(PersonalError::Rejected(_)) => {
                hold(sh, id, head, Held::Unreadable, 0, &mut caught);
                continue;
            }
            Err(e) => {
                caught.stale = read_outcome(s, key, e, work.started).await?;
                return Ok(caught);
            }
        };
        let root = if head.path.starts_with("/pub/") {
            v1::Root::Pub
        } else {
            v1::Root::Priv
        };
        let Some(playlist) = their_collection(&bytes, key, id, &head.edit_id, root) else {
            hold(sh, id, head, Held::Unreadable, 0, &mut caught);
            continue;
        };
        let remote_k = Kept {
            id: id.to_string(),
            playlist,
            public: remote.public.is_some(),
            head: head.edit_id.clone(),
            versions: paths.clone(),
            pending: false,
            deleted: false,
            unshare: false,
            writing: None,
            was_on_homeserver: false,
        };
        let mut trial = sh.clone();
        if replace(&mut trial, remote_k.clone()).is_err() {
            hold(sh, id, head, Held::Size, bytes_of(&remote_k), &mut caught);
            continue;
        }
        sh.too_big.retain(|t| t.path != head.path);
        // The collection is its newest valid version: the draft, or a newer public copy (or the
        // only one left) from another app; the draft when they are the same version. Pending
        // intent stays the node's own, written above every version seen.
        if !old.as_ref().is_some_and(|k| k.pending) && taken.as_ref().is_none_or(|t| head.edit_id > *t) {
            taken = Some(head.edit_id.clone());
            candidate = Some(remote_k);
        }
    }
    if caught.stale || caught.held_back.contains_key(id) {
        return Ok(caught);
    }
    if let Some(mut k) = candidate {
        k.versions = paths;
        if !k.pending {
            k.public = remote.public.is_some();
            if k.public && !k.deleted {
                sh.closed_deleted.remove(id);
                sh.closed_deleted
                    .remove(&crate::playlists::closed_post_uri(key, id));
            }
        }
        if let Some(newest) = remote.heads().map(|h| &h.edit_id).max() {
            if k.writing.as_ref().is_some_and(|w| newest > &w.edit) {
                k.writing = None;
            }
            // Only pending intent moves past a version it didn't take; a kept collection's head
            // is the version its content came from, never a newer one with older content.
            if k.pending && newest > &k.head {
                k.head = newest.clone();
            }
        }
        if let Some(w) = &k.writing {
            k.versions.push(format!(
                "{}{id}/{}.json",
                v1::posts_dir(v1::Root::Priv, v1::SOCIAL_NAMESPACE),
                w.edit
            ));
            if k.public {
                k.versions.push(format!(
                    "{}{id}/{}.json",
                    v1::posts_dir(v1::Root::Pub, v1::SOCIAL_NAMESPACE),
                    w.edit
                ));
            }
        }
        k.versions = compact_versions(k.versions);
        if replace(sh, k).is_err() {
            caught.held_back.insert(id.to_string(), Held::Size);
        }
    }
    Ok(caught)
}

async fn list_one(
    b: &dyn PersonalHomeserver,
    key: &str,
    id: &str,
    expected: (bool, bool),
    work: &mut Work<'_>,
) -> Result<Result<Remote, PersonalError>, ApiError> {
    let dir = |root| format!("{}{id}/", v1::posts_dir(root, v1::SOCIAL_NAMESPACE));
    let (private, has_deleted_mark) = match work.call(b.list(key, &dir(v1::Root::Priv), expected.0)).await? {
        Ok(paths) => {
            let deleted = v1::deleted_marks(paths.iter().cloned()).contains(id);
            (v1::heads(paths).remove(id), deleted)
        }
        Err(e) => return Ok(Err(e)),
    };
    let public = match work.call(b.list(key, &dir(v1::Root::Pub), expected.1)).await? {
        Ok(paths) => v1::heads(paths).remove(id),
        Err(e) => return Ok(Err(e)),
    };
    Ok(Ok(Remote {
        private,
        public,
        has_deleted_mark,
    }))
}

async fn catch_up_one(
    s: &NodeState,
    b: &dyn PersonalHomeserver,
    key: &str,
    sh: &mut Shelf,
    id: &str,
    work: &mut Work<'_>,
) -> Result<(Caught, Remote), ApiError> {
    let expected = sh.items.iter().find(|k| k.id == id).map_or((false, false), |k| {
        (!k.pending && has_drafts(k), !k.pending && k.public)
    });
    let remote = match list_one(b, key, id, expected, work).await? {
        Ok(r) => r,
        Err(e) => {
            return Ok((
                Caught::stale(read_outcome(s, key, e, work.started).await?),
                Remote::default(),
            ))
        }
    };
    let caught = observe(b, key, sh, id, &remote, true, work).await?;
    save(s, key, sh, work.started).await?;
    Ok((caught, remote))
}

fn discard_rejected(sh: &mut Shelf, id: &str) {
    if let Some(k) = sh.items.iter_mut().find(|k| k.id == id) {
        // A reserved path is not proof that a draft landed. For an existing collection,
        // re-read its actual remote state; one that had lived on a homeserver keeps its
        // place as unsynced (`b 2`). A rejected never-written new one is dropped.
        if k.head.is_empty() && k.was_on_homeserver {
            k.pending = true;
            k.writing = None;
            k.unshare = false;
            k.public = false;
        } else if k.head.is_empty() {
            sh.items.retain(|k| k.id != id);
        } else {
            k.pending = false;
            k.writing = None;
            k.unshare = false;
            k.head.clear();
        }
    }
}

async fn replay(
    b: &dyn PersonalHomeserver,
    key: &str,
    sh: &mut Shelf,
    id: &str,
    remote: &Remote,
    caught: &mut Caught,
    work: &mut Work<'_>,
) -> Result<(), ApiError> {
    let s = work.state;
    if !sh.items.iter().any(|k| k.id == id && k.pending) {
        return Ok(());
    }
    save(s, key, sh, work.started).await?;
    match push(b, key, sh, id, remote, caught.held_back.get(id).copied(), work).await? {
        Pushed::Done | Pushed::Held => {}
        Pushed::Full => {
            caught.held_back.insert(id.to_string(), Held::Size);
        }
        Pushed::Waiting(PersonalError::Rejected(_)) => {
            if sh.items.iter().any(|k| k.id == id && (k.deleted || k.unshare)) {
                caught.stale = true;
                return Ok(());
            }
            discard_rejected(sh, id);
            let read = observe(b, key, sh, id, remote, true, work).await?;
            caught.stale |= read.stale;
            caught.held_back.extend(read.held_back);
            save(s, key, sh, work.started).await?;
        }
        Pushed::Waiting(e) => caught.stale |= read_outcome(s, key, e, work.started).await?,
    }
    Ok(())
}

/// Full and targeted listings share the same budget and classification/replay code. During an
/// edit refresh, no pending target is replayed. Unrelated replay follows the durable new edit.
async fn refresh(
    s: &NodeState,
    b: &dyn PersonalHomeserver,
    key: &str,
    sh: &mut Shelf,
    first: Option<&str>,
    editing: bool,
    work: &mut Work<'_>,
) -> Result<(Caught, HashMap<String, Remote>), ApiError> {
    let had = sh.items.iter().any(|k| !k.pending && has_drafts(k));
    let had_public = sh.items.iter().any(|k| !k.pending && k.public);
    let (private, deleted_marks) = match work
        .call(b.list(key, &v1::posts_dir(v1::Root::Priv, v1::SOCIAL_NAMESPACE), had))
        .await?
    {
        Ok(paths) => {
            let marks = v1::deleted_marks(paths.iter().cloned());
            (v1::heads(paths), marks)
        }
        Err(e) => {
            return Ok((
                Caught::stale(read_outcome(s, key, e, work.started).await?),
                HashMap::new(),
            ))
        }
    };
    let public = match work
        .call(b.list(
            key,
            &v1::posts_dir(v1::Root::Pub, v1::SOCIAL_NAMESPACE),
            had_public,
        ))
        .await?
    {
        Ok(paths) => v1::heads(paths),
        Err(e) => {
            return Ok((
                Caught::stale(read_outcome(s, key, e, work.started).await?),
                HashMap::new(),
            ))
        }
    };
    let heads: std::collections::HashSet<&str> = private
        .values()
        .chain(public.values())
        .map(|h| h.path.as_str())
        .collect();
    sh.other.retain(|p| heads.contains(p.as_str()));
    sh.too_big.retain(|t| heads.contains(t.path.as_str()));
    // A collection with only a public copy left (another app removed its drafts) is found too;
    // it goes through the same reads, checks and holds as any other version.
    let mut ids: Vec<String> = private
        .keys()
        .chain(public.keys())
        .chain(deleted_marks.iter())
        .cloned()
        .collect();
    ids.extend(sh.items.iter().map(|k| k.id.clone()));
    ids.sort();
    ids.dedup();
    let pending: HashMap<String, usize> = sh
        .items
        .iter()
        .filter(|k| k.pending)
        .enumerate()
        .map(|(i, k)| (k.id.clone(), i))
        .collect();
    let turn = sh
        .items
        .iter()
        .find(|k| k.pending && Some(k.id.as_str()) != first)
        .map(|k| k.id.clone());
    ids.sort_by(|a, b| {
        (Some(b.as_str()) == first)
            .cmp(&(Some(a.as_str()) == first))
            // Give the stored pending queue a turn before discovery can spend every read.
            // Then leave room for discovery, with the remaining pending work in queue order.
            .then_with(|| (Some(b) == turn.as_ref()).cmp(&(Some(a) == turn.as_ref())))
            .then_with(|| match (pending.get(a), pending.get(b)) {
                (Some(a), Some(b)) => a.cmp(b),
                (Some(_), None) => std::cmp::Ordering::Greater,
                (None, Some(_)) => std::cmp::Ordering::Less,
                (None, None) => std::cmp::Ordering::Equal,
            })
            .then_with(|| {
                // Newest first, by the draft, or the public copy when that is all there is
                let newer = private.get(b).or_else(|| public.get(b)).map(|h| &h.edit_id);
                let older = private.get(a).or_else(|| public.get(a)).map(|h| &h.edit_id);
                newer.cmp(&older)
            })
    });
    let mut caught = Caught::default();
    let mut remotes = HashMap::new();
    for id in ids {
        if !work.available() || (pending.contains_key(&id) && work.reads == 0) {
            caught.stale = true;
            break;
        }
        let remote = Remote {
            private: private.get(&id).cloned(),
            public: public.get(&id).cloned(),
            has_deleted_mark: deleted_marks.contains(&id),
        };
        if pending.contains_key(&id) {
            rotate_pending(s, key, sh, &id, work.started).await?;
        }
        // Work::read charges actual downloads. Known held heads cost no read allowance,
        // so unrelated or unrepresentable posts cannot starve older valid collections.
        let mut one = observe(b, key, sh, &id, &remote, Some(id.as_str()) == first, work).await?;
        if !editing && !one.stale && !personal::is_lost(s, key)? {
            replay(b, key, sh, &id, &remote, &mut one, work).await?;
        }
        let stopped = one.stale || personal::is_lost(s, key)?;
        caught.stale |= one.stale;
        caught.closed_newly |= one.closed_newly;
        caught.held_back.extend(one.held_back);
        remotes.insert(id, remote);
        if stopped {
            break;
        }
    }
    save(s, key, sh, work.started).await?;
    Ok((caught, remotes))
}

async fn rotate_pending(
    s: &NodeState,
    key: &str,
    sh: &mut Shelf,
    id: &str,
    started: u64,
) -> Result<(), ApiError> {
    // The stored order is a round-robin queue (the UI sorts by playlist timestamps).
    // Move an attempted entry before awaiting: budget exhaustion or cancellation must
    // leave the next request a new starting point. Reordering adds no shelf metadata.
    let i = sh.items.iter().position(|k| k.id == id).expect("pending item");
    let k = sh.items.remove(i);
    sh.items.push(k);
    save(s, key, sh, started).await
}

async fn drain_one_by_one(
    s: &Arc<NodeState>,
    b: &dyn PersonalHomeserver,
    key: &str,
    sh: &mut Shelf,
    skip: Option<&str>,
    work: &mut Work<'_>,
    held: &tokio::sync::MutexGuard<'_, ()>,
) -> Result<(), ApiError> {
    let ids: Vec<String> = sh
        .items
        .iter()
        .filter(|k| k.pending && Some(k.id.as_str()) != skip)
        .map(|k| k.id.clone())
        .take(READS_PER_REQUEST)
        .collect();
    let mut closed_newly = false;
    for id in ids {
        if !work.available() || work.reads == 0 {
            sh.behind = true;
            break;
        }
        rotate_pending(s, key, sh, &id, work.started).await?;
        let (mut caught, remote) = catch_up_one(s, b, key, sh, &id, work).await?;
        closed_newly |= caught.closed_newly;
        if caught.stale || personal::is_lost(s, key)? {
            break;
        }
        replay(b, key, sh, &id, &remote, &mut caught, work).await?;
        closed_newly |= caught.closed_newly;
        if caught.stale || personal::is_lost(s, key)? {
            break;
        }
    }
    if closed_newly {
        crate::personal_tags::start_closed_clean_locked(s, key, work.started, held).await?;
    }
    Ok(())
}

/// The display projection is editable only when it is lossless. Validate the ORIGINAL post,
/// then compare its full JSON (including opaque members and the parsed content envelope) to
/// what the node would write. Notes, unsupported URIs/layouts and unknown extensions are held.
fn their_collection(bytes: &[u8], key: &str, id: &str, edit_id: &str, root: v1::Root) -> Option<Playlist> {
    if bytes.len() > MAX_COLLECTION_BYTES {
        return None;
    }
    let mut original: serde_json::Value = serde_json::from_slice(bytes).ok()?;
    let post: pubky_social_specs::PubkySocialPost = serde_json::from_value(original.clone()).ok()?;
    let owner = v1::PubkyId::try_from(key).ok()?;
    v1::validate_social(&post, id, root, &owner).ok()?;
    let MusicContent::Playlist(p) = v1::from_social(&post, id, edit_id)? else {
        return None;
    };
    let p = checked(id, p).ok()?;
    let mut encoded = v1::to_v1(&MusicContent::Playlist(p.clone())).ok()?.to_json();
    original["content"] = serde_json::from_str(original["content"].as_str()?).ok()?;
    encoded["content"] = serde_json::from_str(encoded["content"].as_str()?).ok()?;
    (original == encoded).then_some(p)
}

/// A collection as the node keeps one, or 422 with why not.
fn checked(id: &str, p: Playlist) -> Result<Playlist, ApiError> {
    let post = MusicPost::new(MusicContent::Playlist(p));
    post.validate(Some(id))
        .map_err(|e| ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, e.to_string()))?;
    match post.content {
        MusicContent::Playlist(p) => Ok(p),
        _ => unreachable!("a playlist stays a playlist"),
    }
}

/// Library songs as collection items; a song not identified yet can't be in a listener's
/// collection (node-only songs are the owner's).
fn identified_tracks(lib: &Library, ids: &[i64]) -> Result<Vec<pm_pubky::PlaylistItem>, ApiError> {
    let (items, local) = playlists::split_tracks(lib, ids)?;
    if !local.is_empty() {
        return Err(ApiError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            format!(
                "{} not matched to a song yet, so {} can't go in your collection",
                crate::plural(local.len() as u64, "library song"),
                if local.len() == 1 { "it" } else { "they" }
            ),
        ));
    }
    Ok(items)
}

/// A listener's key, when the request is a listener's.
fn listener(c: &Caller) -> Option<String> {
    (c.role == Role::Listener)
        .then_some(c.key.as_deref())
        .flatten()
        .map(|k| k.trim_start_matches("pubky").to_string())
}

/// Their copy, refreshed from their homeserver when it answers; `None` when they haven't
/// connected it (theirs aren't known here then).
async fn read(
    s: &Arc<NodeState>,
    key: &str,
    started: u64,
    held: &tokio::sync::MutexGuard<'_, ()>,
) -> Result<Option<Shelf>, ApiError> {
    personal::require_access(s, key, started)?;
    let b = personal::backend(s);
    if !b.connected(key) {
        return Ok(None);
    }
    let mut sh = load(s, key)?;
    bound_existing(&mut sh, None)?;
    let mut work = Work::new(s, key, started);
    if !personal::is_lost(s, key)? {
        let (caught, _) = refresh(s, b.as_ref(), key, &mut sh, None, false, &mut work).await?;
        sh.behind = caught.stale;
        if caught.stale && !personal::is_lost(s, key)? {
            drain_one_by_one(s, b.as_ref(), key, &mut sh, None, &mut work, held).await?;
        }
        save(s, key, &sh, work.started).await?;
        if caught.closed_newly {
            crate::personal_tags::start_closed_clean_locked(s, key, started, held).await?;
        }
    }
    Ok(Some(sh))
}

fn not_found(id: &str) -> ApiError {
    ApiError::not_found(format!("no collection {id}"))
}

enum ChangePlan {
    Save(Kept),
    NoOp(Response),
}

/// One change to one of their collections (`id` `None`: a new one), written to their homeserver
/// at once, or kept to be written when it answers again.
async fn change(
    s: &Arc<NodeState>,
    key: &str,
    id: Option<&str>,
    edit: impl FnOnce(&Library, Option<Kept>) -> Result<Kept, ApiError>,
) -> Result<Response, ApiError> {
    change_with_dupes(s, key, id, None, edit).await
}

async fn change_with_dupes(
    s: &Arc<NodeState>,
    key: &str,
    id: Option<&str>,
    already_in: Option<&std::sync::atomic::AtomicUsize>,
    edit: impl FnOnce(&Library, Option<Kept>) -> Result<Kept, ApiError>,
) -> Result<Response, ApiError> {
    change_with_outcome(
        s,
        key,
        id,
        |lib, old| Ok(ChangePlan::Save(edit(lib, old)?)),
        |mut detail| {
            if let Some(cnt) = already_in {
                detail.already_in = cnt.load(std::sync::atomic::Ordering::Relaxed);
            }
            Json(detail).into_response()
        },
    )
    .await
}

async fn change_with_outcome(
    s: &Arc<NodeState>,
    key: &str,
    id: Option<&str>,
    edit: impl FnOnce(&Library, Option<Kept>) -> Result<ChangePlan, ApiError>,
    finish: impl FnOnce(crate::PlaylistDetail) -> Response,
) -> Result<Response, ApiError> {
    let started = personal::request_started(s);
    let b = personal::backend(s);
    let lock = personal::person_lock(s, key);
    let _one = lock.lock().await;
    personal::require_access(s, key, started)?;
    if !b.connected(key) {
        return Ok(personal::needs_connect(false));
    }
    if personal::is_lost(s, key)? {
        return Ok(personal::needs_connect(true));
    }
    let mut sh = load(s, key)?;
    let mut bounded = sh.clone();
    let recovering = bound_existing(&mut bounded, id).is_err();
    if !recovering {
        sh = bounded;
    }
    let mut work = Work::new(s, key, started);
    // The target's old queued publication must never precede this request's newer intent.
    // Refresh validates it but replays nothing until the new edit has been saved durably.
    // Protected legacy intent may itself exceed today's budget. Let an explicit reducing
    // edit build a bounded candidate first, without losing other intent or held markers.
    // No remote operation starts until a later request can validate that saved candidate.
    let (mut caught, mut remotes) = if recovering {
        (Caught::stale(true), HashMap::new())
    } else {
        refresh(s, b.as_ref(), key, &mut sh, id, true, &mut work).await?
    };
    sh.behind = caught.stale;
    if let (true, Some(id)) = (caught.stale, id) {
        if !recovering && !personal::is_lost(s, key)? && work.available() {
            let (one, remote) = catch_up_one(s, b.as_ref(), key, &mut sh, id, &mut work).await?;
            caught.stale = one.stale;
            caught.held_back.extend(one.held_back);
            remotes.insert(id.to_string(), remote);
        }
    }
    if !recovering {
        save(s, key, &sh, work.started).await?;
    }
    if personal::is_lost(s, key)? {
        return Ok(personal::needs_connect(true));
    }
    if id.is_none() && sh.items.iter().filter(|k| !k.deleted).count() >= MAX_COLLECTIONS {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            format!("You have {MAX_COLLECTIONS} collections here: delete one first"),
        ));
    }
    let old = match id {
        Some(id) => Some(
            sh.items
                .iter()
                .find(|k| k.id == id && !k.deleted)
                .cloned()
                .ok_or_else(|| not_found(id))?,
        ),
        None => None,
    };
    let mut k = {
        let lib = s.library.lock().expect("library poisoned");
        match edit(&lib, old.clone())? {
            ChangePlan::Save(k) => k,
            ChangePlan::NoOp(resp) => return Ok(resp),
        }
    };
    let mut held = caught
        .held_back
        .get(&k.id)
        .copied()
        .or_else(|| old.as_ref().and_then(|k| known_unread(&sh.other, &sh.too_big, k)));
    if !k.deleted && !k.unshare {
        if let Some(why) = held {
            let message = match why {
                Held::Size => format!("This collection has a newer version from another app that would take this node past the {} MiB of collections it keeps for you: delete or shorten others here and try again, or change it there", MAX_SHELF_BYTES >> 20),
                Held::Unreadable => "This collection has a version from another app that this node can't read or safely rewrite (over 1 MiB, invalid, or containing data it cannot preserve): change it there. Deleting it or making it private here still works".to_string(),
            };
            return Err(ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, message));
        }
    }
    if !k.deleted && !k.unshare && post_size(&k.playlist) > MAX_COLLECTION_BYTES {
        return Err(ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            format!(
                "This collection would be over {} MiB: make it smaller, or split it",
                MAX_COLLECTION_BYTES >> 20
            ),
        ));
    }
    k.pending = true;
    // This request supersedes the complete previous edit, including its share.
    k.writing = None;
    // A delete no longer needs its cached payload; this also makes space for durable intent
    // at a full shelf. Remote history is discovered again before every deletion batch.
    if k.deleted {
        k.playlist = Playlist::new(String::new(), None, None, Vec::new());
        k.versions.clear();
    }
    if !k.deleted && held.is_none() {
        prepare(key, &mut k).map_err(|e| {
            ApiError::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                format!("Your homeserver won't keep this collection: {}", why_not(&e)),
            )
        })?;
    }
    if k.unshare {
        let mut candidate = sh.clone();
        if replace(&mut candidate, k.clone()).is_err() {
            // At a full shelf, retain the smaller privacy intent without reserving a new
            // draft. Keep old versions (including `/pub/`) if they fit so `public_kept`
            // stays accurate until `push` removes the published files.
            k.writing = None;
            k.versions = old.as_ref().map(|k| k.versions.clone()).unwrap_or_default();
            let mut with_pub = sh.clone();
            if replace(&mut with_pub, k.clone()).is_err() {
                k.versions.retain(|p| !p.starts_with("/pub/"));
            }
            held = Some(Held::Size);
        }
    }
    if k.deleted {
        sh.closed_deleted
            .insert(crate::playlists::closed_post_uri(key, &k.id));
    } else if k.public {
        sh.closed_deleted.remove(&k.id);
        sh.closed_deleted
            .remove(&crate::playlists::closed_post_uri(key, &k.id));
    }
    let closing = k.unshare || k.deleted;
    replace(&mut sh, k.clone())?;
    save(s, key, &sh, work.started).await?;
    if closing {
        crate::personal_tags::mark_closed_clean_locked(s, key, work.started, &_one).await?;
    } else if caught.closed_newly {
        crate::personal_tags::start_closed_clean_locked(s, key, work.started, &_one).await?;
    }
    let remote = remotes.remove(&k.id).unwrap_or_default();
    // An existing collection waits if it couldn't be listed/read first. A new collection has
    // no unseen head to overwrite. All remaining work uses the SAME waiting, time and call
    // allowances.
    if !recovering && (!caught.stale || id.is_none()) {
        match push(b.as_ref(), key, &mut sh, &k.id, &remote, held, &mut work).await? {
            Pushed::Done | Pushed::Held => {}
            Pushed::Full if k.unshare => {} // The privacy intent remains durable for the next batch.
            Pushed::Full => return Err(shelf_full()),
            Pushed::Waiting(PersonalError::NoGrant) => {
                // This edit was already accepted durably. Return its pending result below:
                // a reconnect response would make apiSend apply the same command again.
                sh.behind = true;
            }
            Pushed::Waiting(PersonalError::Refused(m)) => {
                personal::mark_lost(s, key, &m, work.started).await?;
            }
            Pushed::Waiting(PersonalError::Rejected(m)) => {
                if !k.deleted && !k.unshare {
                    discard_rejected(&mut sh, &k.id);
                }
                save(s, key, &sh, work.started).await?;
                return Err(ApiError::new(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    format!("Your homeserver won't keep this collection: {m}"),
                ));
            }
            Pushed::Waiting(PersonalError::Unreachable(_)) => {
                sh.behind = true;
            }
        }
    }
    if !recovering && work.available() && !personal::is_lost(s, key)? {
        drain_one_by_one(s, b.as_ref(), key, &mut sh, Some(&k.id), &mut work, &_one).await?;
    }
    save(s, key, &sh, work.started).await?;
    if k.deleted {
        let public_kept = old
            .as_ref()
            .is_some_and(|o| o.public || o.versions.iter().any(|p| p.starts_with("/pub/")))
            && sh.items.iter().any(|x| x.id == k.id && x.pending);
        let mut resp = StatusCode::NO_CONTENT.into_response();
        if public_kept {
            resp.headers_mut().insert(
                axum::http::header::HeaderName::from_static("x-public-kept"),
                axum::http::HeaderValue::from_static("1"),
            );
        }
        return Ok(resp);
    }
    let k = sh
        .items
        .iter()
        .find(|x| x.id == k.id)
        .expect("the edited collection is kept");
    let lib = s.library.lock().expect("library poisoned");
    Ok(finish(listener_detail(&lib, k)))
}

fn listener_detail(lib: &Library, k: &Kept) -> crate::PlaylistDetail {
    let mut d = playlists::detail_of(lib, &k.id, &k.playlist, k.public, !k.pending);
    d.summary.public_kept = !k.public && k.pending && k.versions.iter().any(|p| p.starts_with("/pub/"));
    d
}

/// An edit of an existing collection: `f` changes its playlist, which is then checked.
fn edited<'a>(
    id: &'a str,
    f: impl FnOnce(&Library, &mut Playlist) -> Result<(), ApiError> + 'a,
) -> impl FnOnce(&Library, Option<Kept>) -> Result<Kept, ApiError> + 'a {
    move |lib, k| {
        let mut k = k.ok_or_else(|| not_found(id))?;
        f(lib, &mut k.playlist)?;
        k.unshare = false;
        k.playlist.touch();
        k.playlist = checked(id, k.playlist)?;
        Ok(k)
    }
}

/// `GET /v1/collections`: the owner's, or a listener's own (none before they connect their homeserver).
pub(crate) async fn list(
    State(s): State<Arc<NodeState>>,
    Extension(c): Extension<Caller>,
    Query(q): Query<playlists::ListQuery>,
) -> ApiResult<Vec<PlaylistSummary>> {
    let Some(key) = listener(&c) else {
        return playlists::list(State(s), Query(q)).await;
    };
    let started = personal::request_started(&s);
    let lock = personal::person_lock(&s, &key);
    let _one = lock.lock().await;
    let Some(sh) = read(&s, &key, started, &_one).await? else {
        return Ok(Json(Vec::new()));
    };
    let lib = s.library.lock().expect("library poisoned");
    let mut out: Vec<PlaylistSummary> = sh
        .items
        .iter()
        .filter(|k| !k.deleted)
        .map(|k| {
            let mut sm = playlists::own_summary(&lib, &k.id, &k.playlist, k.public, !k.pending);
            sm.already_has = playlists::collection_has_song(&lib, &k.playlist, &[], &q);
            sm
        })
        .collect();
    out.sort_by_key(|p| std::cmp::Reverse(p.updated_at));
    Ok(Json(out))
}

/// `GET /v1/collections/{id}`.
pub(crate) async fn get(
    State(s): State<Arc<NodeState>>,
    Extension(c): Extension<Caller>,
    Path(id): Path<String>,
) -> ApiResult<PlaylistDetail> {
    let Some(key) = listener(&c) else {
        return playlists::get(State(s), Path(id)).await;
    };
    let started = personal::request_started(&s);
    let lock = personal::person_lock(&s, &key);
    let _one = lock.lock().await;
    let sh = read(&s, &key, started, &_one)
        .await?
        .ok_or_else(|| not_found(&id))?;
    let k = sh
        .items
        .iter()
        .find(|k| k.id == id && !k.deleted)
        .ok_or_else(|| not_found(&id))?;
    let lib = s.library.lock().expect("library poisoned");
    Ok(Json(listener_detail(&lib, k)))
}

/// `POST /v1/collections`.
pub(crate) async fn create(
    State(s): State<Arc<NodeState>>,
    Extension(c): Extension<Caller>,
    Json(mut body): Json<CreatePlaylist>,
) -> Result<Response, ApiError> {
    let Some(key) = listener(&c) else {
        // An app password keeps collections, private ones: a public one is posted under the
        // owner's name, which is the owner's to choose
        if c.role == crate::accounts::Role::App {
            body.public = None;
        }
        return Ok(playlists::create(State(s), Json(body)).await?.into_response());
    };
    // Where a song plays from (pins) is the owner's to set: explicit `body.sources` are left out,
    // while saving a service track under its ADR 0001 address keeps its picked service pin.
    let resolved_items = playlists::resolve_uris_for_save(&s, &body.uris, &[]).await?;
    create_with_resolved(
        &s,
        &key,
        body.name,
        body.description,
        body.image,
        resolved_items,
        body.track_ids,
        body.public,
        body.layout,
        body.original,
        None,
    )
    .await
}

/// Create a listener's duplicate of a shared collection, preserving its `source_order` when set.
pub(crate) async fn create_duplicate(
    s: Arc<NodeState>,
    c: Caller,
    body: CreatePlaylist,
    source_order: Option<Vec<String>>,
) -> Result<Response, ApiError> {
    let Some(key) = listener(&c) else {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "listener only"));
    };
    let resolved_items = playlists::resolve_uris_for_save(&s, &body.uris, &[]).await?;
    create_with_resolved(
        &s,
        &key,
        body.name,
        body.description,
        body.image,
        resolved_items,
        body.track_ids,
        body.public,
        body.layout,
        body.original,
        source_order,
    )
    .await
}

/// Create a listener collection from already-resolved queue items (keeping auto-picked service
/// pins without letting external callers pass `sources`).
pub(crate) async fn create_with_items(
    s: &Arc<NodeState>,
    key: &str,
    name: String,
    items: Vec<pm_pubky::PlaylistItem>,
    track_ids: Vec<i64>,
) -> Result<Response, ApiError> {
    create_with_resolved(s, key, name, None, None, items, track_ids, None, None, None, None).await
}

#[allow(clippy::too_many_arguments)]
async fn create_with_resolved(
    s: &Arc<NodeState>,
    key: &str,
    name: String,
    description: Option<String>,
    image: Option<String>,
    resolved_items: Vec<pm_pubky::PlaylistItem>,
    track_ids: Vec<i64>,
    public: Option<bool>,
    layout: Option<String>,
    original: Option<String>,
    source_order: Option<Vec<String>>,
) -> Result<Response, ApiError> {
    let source_order = source_order.as_deref().and_then(crate::play_from::known_order);
    change(s, key, None, |lib, _| {
        let mut items = resolved_items.clone();
        items.extend(identified_tracks(lib, &track_ids)?);
        let mut p = Playlist::new(name, description, image, items);
        p.layout = match &layout {
            Some(l) => playlists::checked_layout(l)?,
            None => None,
        };
        p.source_order = source_order;
        p.original = match &original {
            Some(o) => Some(
                pm_pubky::schemas::post_uri(o)
                    .ok_or_else(|| ApiError::bad_request(format!("{o}: not a public Pubky post")))?,
            ),
            None => None,
        };
        let id = MusicPost::new(MusicContent::Playlist(p.clone())).create_id();
        Ok(Kept {
            playlist: checked(&id, p)?,
            id,
            public: public == Some(true),
            head: String::new(),
            versions: Vec::new(),
            pending: true,
            deleted: false,
            unshare: false,
            writing: None,
            was_on_homeserver: false,
        })
    })
    .await
}

/// `PUT /v1/collections/{id}`: name, description, cover, layout, or the items in a new order.
pub(crate) async fn update(
    State(s): State<Arc<NodeState>>,
    Extension(c): Extension<Caller>,
    Path(id): Path<String>,
    Json(body): Json<UpdatePlaylist>,
) -> Result<Response, ApiError> {
    let Some(key) = listener(&c) else {
        return Ok(playlists::update(State(s), Path(id), Json(body))
            .await?
            .into_response());
    };
    let edit = edited(&id, |_, p| {
        if let Some(n) = body.name {
            p.name = n;
        }
        if let Some(d) = body.description {
            p.description = Some(d).filter(|d| !d.trim().is_empty());
        }
        if let Some(i) = body.image {
            p.image = Some(i).filter(|i| !i.trim().is_empty());
        }
        if let Some(l) = body.layout {
            p.layout = playlists::checked_layout(&l)?;
        }
        if let Some(uris) = body.uris {
            // Items that stay keep when they were added and their pin
            let mut old = std::mem::take(&mut p.items);
            p.items = playlists::parse_uris(&uris)?
                .into_iter()
                .map(|mut it| {
                    if let Some(k) = old.iter().position(|o| o.uri == it.uri) {
                        let prev = old.remove(k);
                        it.added_at = prev.added_at;
                        it.source = prev.source;
                    }
                    it
                })
                .collect();
        }
        Ok(())
    });
    change(&s, &key, Some(&id), edit).await
}

/// `POST /v1/collections/{id}/items`.
pub(crate) async fn add_items(
    State(s): State<Arc<NodeState>>,
    Extension(c): Extension<Caller>,
    Path(id): Path<String>,
    Json(body): Json<AddPlaylistItems>,
) -> Result<Response, ApiError> {
    let Some(key) = listener(&c) else {
        return Ok(playlists::add_items(State(s), Path(id), Json(body))
            .await?
            .into_response());
    };
    let resolved_items = playlists::resolve_uris_for_save(&s, &body.uris, &[]).await?;
    let dupes = std::sync::atomic::AtomicUsize::new(0);
    let edit = edited(&id, |lib, p| {
        let mut items = resolved_items.clone();
        items.extend(identified_tracks(lib, &body.track_ids)?);
        if items.is_empty() {
            return Err(ApiError::bad_request("nothing to add"));
        }
        dupes.store(
            playlists::count_already_in(lib, p, &[], &items, &[]),
            std::sync::atomic::Ordering::Relaxed,
        );
        let at = body.at.unwrap_or(p.items.len()).min(p.items.len());
        p.items.splice(at..at, items);
        Ok(())
    });
    change_with_dupes(&s, &key, Some(&id), Some(&dupes), edit).await
}

/// `DELETE /v1/collections/{id}/items/{index}`.
pub(crate) async fn remove_item(
    State(s): State<Arc<NodeState>>,
    Extension(c): Extension<Caller>,
    Path((id, index)): Path<(String, usize)>,
) -> Result<Response, ApiError> {
    let Some(key) = listener(&c) else {
        return Ok(playlists::remove_item(State(s), Path((id, index)))
            .await?
            .into_response());
    };
    let edit = edited(&id, |_, p| {
        if index >= p.items.len() {
            return Err(ApiError::not_found(format!("no item {index}")));
        }
        p.items.remove(index);
        Ok(())
    });
    change(&s, &key, Some(&id), edit).await
}

/// `POST /v1/collections/{id}/items/restore`.
pub(crate) async fn restore_items(
    State(s): State<Arc<NodeState>>,
    Extension(c): Extension<Caller>,
    Path(id): Path<String>,
    Json(body): Json<crate::types::RestorePlaylistItems>,
) -> Result<Response, ApiError> {
    let Some(key) = listener(&c) else {
        return Ok(playlists::restore_items(State(s), Path(id), Json(body))
            .await?
            .into_response());
    };
    if body.items.is_empty() && body.local.is_empty() {
        return Err(ApiError::bad_request("nothing to restore"));
    }
    let op_key = body
        .op_id
        .as_deref()
        .map(str::trim)
        .filter(|o| !o.is_empty())
        .map(|o| format!("listener:{key}:{id}:{o}"));
    if let Some(ref k) = op_key {
        if let Some(cached) = s.collection_restore_ops.get(k) {
            return Ok(Json(cached).into_response());
        }
    }
    let outcome_cell = std::sync::Mutex::new(pm_pubky::collections_util::RestoreOutcome::default());
    change_with_outcome(
        &s,
        &key,
        Some(&id),
        |lib, old| {
            let old = old.ok_or_else(|| not_found(&id))?;
            let mut next = old.playlist.clone();
            let mut outcome =
                pm_pubky::collections_util::restore_items_into(&mut next, &body.items, Some(&id));
            for loc in &body.local {
                outcome
                    .failed
                    .push(pm_pubky::collections_util::RestoreFailureSpec {
                        kind: "local".into(),
                        uri: None,
                        track_id: Some(loc.track_id),
                        reason: "node-only songs are the owner’s".into(),
                    });
            }
            if outcome.restored == 0 {
                let res = crate::types::RestorePlaylistResult {
                    detail: listener_detail(lib, &old),
                    restored: 0,
                    already_present: outcome.already_present,
                    failed: outcome.failed,
                };
                if let Some(ref k) = op_key {
                    s.collection_restore_ops.insert(k.clone(), res.clone());
                }
                return Ok(ChangePlan::NoOp(Json(res).into_response()));
            }
            *outcome_cell.lock().expect("outcome lock") = outcome;
            let mut updated = old;
            updated.unshare = false;
            updated.playlist = checked(&id, next)?;
            Ok(ChangePlan::Save(updated))
        },
        |detail| {
            let outcome = std::mem::take(&mut *outcome_cell.lock().expect("outcome lock"));
            let res = crate::types::RestorePlaylistResult {
                detail,
                restored: outcome.restored,
                already_present: outcome.already_present,
                failed: outcome.failed,
            };
            if let Some(ref k) = op_key {
                s.collection_restore_ops.insert(k.clone(), res.clone());
            }
            Json(res).into_response()
        },
    )
    .await
}

/// Public collection post URIs owned by listener `key` in the node's copy.
pub(crate) fn known_collection_uris(s: &NodeState, key: &str) -> std::collections::HashSet<String> {
    let bare = key.trim_start_matches("pubky");
    load(s, key)
        .map(|sh| {
            sh.items
                .into_iter()
                .filter(|k| !k.deleted && k.public)
                .map(|k| format!("pubky://{bare}/pub/social/v1/posts/{}", k.id))
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn closed_collection_uris(s: &NodeState, key: &str) -> std::collections::HashSet<String> {
    load(s, key)
        .map(|sh| {
            let mut out: std::collections::HashSet<String> = sh
                .closed_deleted
                .into_iter()
                .map(|entry| {
                    if entry.contains("://") {
                        entry
                    } else {
                        crate::playlists::closed_post_uri(key, &entry)
                    }
                })
                .collect();
            for k in sh.items {
                if k.deleted || !k.public {
                    out.insert(crate::playlists::closed_post_uri(key, &k.id));
                }
            }
            out
        })
        .unwrap_or_default()
}

pub(crate) fn closed_deleted_uris(s: &NodeState, key: &str) -> std::collections::HashSet<String> {
    load(s, key)
        .map(|sh| {
            sh.closed_deleted
                .into_iter()
                .map(|entry| {
                    if entry.contains("://") {
                        entry
                    } else {
                        crate::playlists::closed_post_uri(key, &entry)
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn is_collection_public_here(s: &NodeState, key: &str, id: &str) -> bool {
    load(s, key).is_ok_and(|sh| sh.items.iter().any(|k| k.id == id && !k.deleted && k.public))
}

/// Returns `still_pending` for collection `id` without hitting the homeserver.
pub(crate) fn close_status(s: &NodeState, key: &str, id: &str) -> bool {
    load(s, key).is_ok_and(|sh| sh.items.iter().any(|k| k.id == id && k.pending))
}

/// Retires deleted own collection URIs only after one complete tag read with nothing remaining.
pub(crate) async fn retire_closed_deleted_locked(
    s: &NodeState,
    key: &str,
    started: u64,
    done_uris: &std::collections::HashSet<String>,
    _held: &tokio::sync::MutexGuard<'_, ()>,
) -> Result<(), ApiError> {
    if done_uris.is_empty() {
        return Ok(());
    }
    let mut sh = load(s, key)?;
    let before = sh.closed_deleted.len();
    sh.closed_deleted.retain(|entry| {
        let canon = if entry.contains("://") {
            entry.clone()
        } else {
            crate::playlists::closed_post_uri(key, entry)
        };
        !done_uris.contains(&canon)
    });
    if sh.closed_deleted.len() != before {
        save(s, key, &sh, started).await?;
    }
    Ok(())
}

/// Ensures the listener's own collection `id` is currently public (checked live on their
/// Ensures the listener's own collection `id` is currently public on their homeserver before
/// a public tag is written for it (`l M4`): asks `has_public_post` first and allows `Yes` even
/// when this node can't read/rewrite that version; pushes locally pending public collections
/// when not held back. Caller must hold `personal::person_lock(s, key)`.
pub(crate) async fn ensure_public_for_tag_locked(
    s: &Arc<NodeState>,
    key: &str,
    id: &str,
    started: u64,
    held: &tokio::sync::MutexGuard<'_, ()>,
) -> Result<Option<Response>, ApiError> {
    let b = personal::backend(s);
    personal::require_access(s, key, started)?;
    let mut sh = load(s, key)?;
    let canon = crate::playlists::closed_post_uri(key, id);
    let known =
        sh.items.iter().any(|k| k.id == id && !k.deleted) || known_collection_uris(s, key).contains(&canon);
    if !known {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "make this collection public before tagging it",
        ));
    }
    let connected = b.connected(key) && !personal::is_lost(s, key)?;
    if connected {
        match crate::personal_tags::has_public_post_now(s, key, started, id).await? {
            (pm_pubky::homeserver::PublicPostState::Yes, None) => return Ok(None),
            (_, Some(true)) => return Ok(Some(personal::needs_connect(true))),
            (_, Some(false)) => {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "couldn’t confirm this collection is public on your homeserver",
                ));
            }
            (pm_pubky::homeserver::PublicPostState::Unknown, None) => {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "your homeserver didn’t answer to confirm this collection is public; try again",
                ));
            }
            (pm_pubky::homeserver::PublicPostState::No, None) => {}
        }
        let mut work = Work::new(s, key, started);
        let (caught, rem) = catch_up_one(s, b.as_ref(), key, &mut sh, id, &mut work).await?;
        if caught.closed_newly {
            crate::personal_tags::start_closed_clean_locked(s, key, started, held).await?;
        }
        if personal::is_lost(s, key)? {
            return Ok(Some(personal::needs_connect(true)));
        }
        if rem.public.is_some() {
            return Ok(None);
        }
        let Some(k) = sh.items.iter().find(|k| k.id == id && !k.deleted).cloned() else {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "make this collection public before tagging it",
            ));
        };
        if !k.public {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "make this collection public before tagging it",
            ));
        }
        if caught.held_back.contains_key(id) {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "another app updated this collection; open Collections to resolve it first",
            ));
        }
        if caught.stale {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "couldn’t confirm this collection is public on your homeserver",
            ));
        }
        let mut work = Work::new(s, key, started);
        match push(b.as_ref(), key, &mut sh, id, &rem, None, &mut work).await? {
            Pushed::Done => {}
            _ => {
                save(s, key, &sh, started).await?;
                if personal::is_lost(s, key)? {
                    return Ok(Some(personal::needs_connect(true)));
                }
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "this collection isn’t public on your homeserver yet",
                ));
            }
        }
        save(s, key, &sh, started).await?;
        return Ok(None);
    }
    let Some(k) = sh.items.iter().find(|k| k.id == id && !k.deleted) else {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "make this collection public before tagging it",
        ));
    };
    if !k.public {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "make this collection public before tagging it",
        ));
    }
    Ok(None)
}

/// `PUT /v1/collections/{id}/visibility {public}`: published on their homeserver, or private again.
pub(crate) async fn set_visibility(
    State(s): State<Arc<NodeState>>,
    Extension(c): Extension<Caller>,
    Path(id): Path<String>,
    Json(body): Json<SetVisibility>,
) -> Result<Response, ApiError> {
    let Some(key) = listener(&c) else {
        return Ok(playlists::set_visibility(State(s), Path(id), Json(body))
            .await?
            .into_response());
    };
    let public = body.public;
    let res = change(&s, &key, Some(&id), |_, k| {
        let mut k = k.ok_or_else(|| not_found(&id))?;
        k.public = public;
        k.unshare = !public;
        k.playlist.touch();
        Ok(k)
    })
    .await?;
    if !public && res.status().is_success() {
        if let Err(e) = crate::personal_tags::clean_closed(&s, &key, &id).await {
            tracing::warn!(%key, %id, error = %e.message, "post-close tag cleanup failed");
        }
    }
    Ok(res)
}

/// `DELETE /v1/collections/{id}`: from their homeserver too, every version.
pub(crate) async fn delete(
    State(s): State<Arc<NodeState>>,
    Extension(c): Extension<Caller>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let Some(key) = listener(&c) else {
        return Ok(playlists::delete(State(s), Path(id)).await?.into_response());
    };
    let res = change(&s, &key, Some(&id), |_, k| {
        let mut k = k.ok_or_else(|| not_found(&id))?;
        k.deleted = true;
        Ok(k)
    })
    .await?;
    if res.status().is_success() {
        if let Err(e) = crate::personal_tags::clean_closed(&s, &key, &id).await {
            tracing::warn!(%key, %id, error = %e.message, "post-close tag cleanup failed");
        }
    }
    Ok(res)
}

/// `POST /v1/collections/{id}/play {zone, replace?}`: a listener's queues what the library has
/// of it, on a zone open to them.
pub(crate) async fn play(
    State(s): State<Arc<NodeState>>,
    Extension(c): Extension<Caller>,
    Path(id): Path<String>,
    Json(body): Json<PlayPlaylist>,
) -> ApiResult<PlayedPlaylist> {
    let Some(key) = listener(&c) else {
        return playlists::play(State(s), Path(id), Json(body)).await;
    };
    personal::require_access(&s, &key, personal::request_started(&s))?;
    if !crate::accounts::may_use_zone(&s, &c, &body.zone) {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "the owner has not opened that zone to listeners",
        ));
    }
    let zone = s
        .zones
        .get(&pm_zones::ZoneId::new(&body.zone))
        .ok_or_else(|| ApiError::not_found(format!("no zone {}", body.zone)))?;
    if !personal::backend(&s).connected(&key) {
        return Err(not_found(&id));
    }
    let sh = load(&s, &key)?;
    let k = sh
        .items
        .iter()
        .find(|k| k.id == id && !k.deleted)
        .ok_or_else(|| not_found(&id))?;
    let (mut items, missing) =
        playlists::library_queue(&s.library.lock().expect("library poisoned"), &k.playlist);
    if items.is_empty() {
        return Err(ApiError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "none of the collection's items is in this node's library",
        ));
    }
    // Whole or not at all, before the zone is touched
    crate::queue_room(&zone, items.len(), body.replace.unwrap_or(true))?;
    // Who queued them, as the queue routes record it: never the owner's plays (listens.rs)
    for it in &mut items {
        it.by = Some(key.clone());
    }
    crate::listens::zone_changed_by(&s, &body.zone, false);
    let queued = items.len();
    playlists::queue_into(&zone, items, body.replace).await;
    Ok(Json(PlayedPlaylist { queued, missing }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::Method;

    #[tokio::test]
    async fn a_shelf_commit_rechecks_its_revision_after_waiting_for_restore() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), Some("fixture-owner")).await;
        let key = "b".repeat(52);
        s.library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people":[
                    {"key":key, "access":"music", "music_enabled":true, "added_at":1}
                ]})
                .to_string(),
            )
            .unwrap();
        let started = personal::request_started(&s);
        let old = Shelf::default();
        let roster = s.roster.lock().await;
        let committing = save(&s, &key, &old, started);
        tokio::pin!(committing);
        assert!(futures_util::poll!(&mut committing).is_pending());
        crate::people::restored_access(&s);
        let restored = r#"{"items":[],"other":["restored-held-head"],"too_big":[],"behind":true}"#;
        s.library
            .lock()
            .unwrap()
            .set_setting(&shelf_key(&key), restored)
            .unwrap();
        drop(roster);
        assert_eq!(committing.await.unwrap_err().status, StatusCode::CONFLICT);
        assert_eq!(
            s.library
                .lock()
                .unwrap()
                .get_setting(&shelf_key(&key))
                .unwrap()
                .as_deref(),
            Some(restored)
        );
    }

    #[tokio::test]
    async fn collection_requests_waiting_for_the_person_lock_keep_their_original_revision() {
        for operation in ["list", "get", "change"] {
            let dir = tempfile::tempdir().unwrap();
            let s = crate::tests::state(dir.path(), Some("fixture-owner")).await;
            let key = "c".repeat(52);
            s.library
                .lock()
                .unwrap()
                .set_setting(
                    "people",
                    &serde_json::json!({"people":[
                        {"key":key, "access":"music", "music_enabled":true, "added_at":1}
                    ]})
                    .to_string(),
                )
                .unwrap();
            let lock = personal::person_lock(&s, &key);
            let held = lock.lock().await;
            let calling = async {
                let caller = Caller {
                    role: Role::Listener,
                    key: Some(key.clone()),
                };
                match operation {
                    "list" => list(State(s.clone()), Extension(caller), Query(Default::default()))
                        .await
                        .map(|v| v.into_response()),
                    "get" => get(State(s.clone()), Extension(caller), Path("one".into()))
                        .await
                        .map(|v| v.into_response()),
                    _ => {
                        change(&s, &key, None, |_, _| {
                            panic!("a stale command must not be applied")
                        })
                        .await
                    }
                }
            };
            tokio::pin!(calling);
            assert!(futures_util::poll!(&mut calling).is_pending());
            let roster = s.roster.lock().await;
            crate::people::restored_access(&s);
            drop(roster);
            drop(held);
            assert_eq!(
                calling.await.unwrap_err().status,
                StatusCode::CONFLICT,
                "{operation}"
            );
        }
    }

    /// Whether the route this path matches is one of a person's own collection routes
    /// (`access::ROUTES`).
    fn is_own_route(m: &Method, p: &str) -> bool {
        use crate::access::{required, route_of, Capability};
        route_of(p).and_then(|(route, _)| required(m, route)) == Some(Capability::Collections)
    }

    #[test]
    fn a_listener_reaches_only_their_own_collection_routes() {
        for (m, p) in [
            (Method::GET, "/collections"),
            (Method::POST, "/collections"),
            (Method::GET, "/playlists"),
            (Method::GET, "/collections/0034A0Z1Y2X3W"),
            (Method::PUT, "/collections/0034A0Z1Y2X3W"),
            (Method::DELETE, "/playlists/0034A0Z1Y2X3W"),
            (Method::POST, "/collections/0034A0Z1Y2X3W/items"),
            (Method::DELETE, "/collections/0034A0Z1Y2X3W/items/3"),
            (Method::POST, "/collections/0034A0Z1Y2X3W/play"),
        ] {
            assert!(is_own_route(&m, p), "{m} {p}");
        }
        // Making one public is a person's own too, under `own` (an app password has the collection
        // routes but not this)
        for p in [
            "/collections/0034A0Z1Y2X3W/visibility",
            "/playlists/0034A0Z1Y2X3W/visibility",
        ] {
            let route = crate::access::route_of(p).map(|(r, _)| r);
            assert_eq!(
                route.and_then(|r| crate::access::required(&Method::PUT, r)),
                Some(crate::access::Capability::Own),
                "{p}"
            );
        }
        for (m, p) in [
            (Method::POST, "/playlists/import"),
            (Method::GET, "/playlists/import"),
            (Method::POST, "/playlists/import/file"),
            (Method::GET, "/collections/x/play-from"),
            (Method::PUT, "/collections/x/order"),
            (Method::PUT, "/collections/x/items/2/source"),
            (Method::POST, "/collections/x/local/remove"),
            (Method::DELETE, "/collections/x/local/0"),
            (Method::DELETE, "/collections"),
            (Method::GET, "/collectionsx"),
            (Method::GET, "/collections/"),
        ] {
            assert!(!is_own_route(&m, p), "{m} {p}");
        }
    }
}
