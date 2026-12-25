//! The person's Odeion data on their homeserver, from the phone, written with pm-pubky's own v1
//! writers (the node's): Bookmarks (social v1 bookmarks of canonical music URLs), listens (music v1
//! `listen` posts, private) and the shared preferences (`/priv/pubky.music/prefs.json`, newest
//! `updated_at` wins; the phone uses its streaming quality).
//!
//! Phone mode keeps working without the homeserver: what the page changes is kept on the phone
//! (`phone/<pubky>/data.json`: the Bookmarks as last known, and the writes still to make) and the
//! writes go out at the next sync, in order.

use super::account::Account;
use super::Phone;
use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_pubky::homeserver::{ListBounds, NodeHomeserver};
use pm_pubky::{v1, MusicContent, Playlist, Visibility};
use pm_sources::SourceError;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredTag {
    pub uri: String,
    pub label: String,
    pub created_at: i64,
    #[serde(default)]
    pub synced: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StoredCollection {
    pub id: String,
    pub playlist: Playlist,
    pub visibility: String,
    #[serde(default)]
    pub synced: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priv_head: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pub_head: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<Playlist>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CollectionOp {
    Save,
    Visibility { public: bool },
    Delete,
}

fn default_collection_op() -> CollectionOp {
    CollectionOp::Save
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct FollowEntry {
    pub on: bool,
    pub at: i64,
}

fn deserialize_following<'de, D>(de: D) -> Result<BTreeMap<String, FollowEntry>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Raw {
        Bool(bool),
        Entry(FollowEntry),
    }
    let m: BTreeMap<String, Raw> = BTreeMap::deserialize(de)?;
    Ok(m.into_iter()
        .map(|(k, v)| match v {
            Raw::Bool(on) => (k, FollowEntry { on, at: 0 }),
            Raw::Entry(e) => (k, e),
        })
        .collect())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StoredSmart {
    pub id: String,
    pub name: String,
    #[serde(flatten)]
    pub rules: pm_pubky::smart_rules::Rules,
    #[serde(default)]
    pub updated_at: i64,
}

/// A write the homeserver hasn't had yet.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Pending {
    Bookmark {
        url: String,
        on: bool,
        at: i64,
    },
    Listen {
        url: String,
        service: Option<String>,
        duration_ms: Option<u64>,
        at: i64,
        /// The post's id: its write time, set at the first try and kept for the retries (as a
        /// node, which dates a listen's id by when it writes it, not by the play).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
    },
    /// A source's streaming quality changed here.
    Quality {
        source: String,
    },
    Tag {
        id: String,
        uri: String,
        label: String,
        on: bool,
        at: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after: Option<String>,
    },
    Collection {
        id: String,
        #[serde(default = "default_collection_op")]
        kind: CollectionOp,
    },
    Smart {
        #[serde(default)]
        id: Option<String>,
        #[serde(default)]
        at: i64,
    },
    Follow {
        id: String,
        on: bool,
    },
}

/// What the phone keeps of the person's data.
#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Local {
    /// Bookmarked canonical URLs and when (microseconds).
    #[serde(default)]
    pub bookmarks: BTreeMap<String, i64>,
    #[serde(default)]
    pub pending: Vec<Pending>,
    /// The `updated_at` of the newest prefs.json the phone took or wrote.
    #[serde(default)]
    pub prefs_at: u64,
    /// The Bookmarks as last read, by file: only new files are read again.
    #[serde(default)]
    pub known: HashMap<String, (String, i64)>,
    #[serde(default)]
    pub tags: BTreeMap<String, StoredTag>,
    #[serde(default)]
    pub tag_known: HashSet<String>,
    #[serde(default, skip_serializing_if = "HashSet::is_empty")]
    pub tag_remote: HashSet<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag_sync_cursor: Option<String>,
    #[serde(default)]
    pub playlists: BTreeMap<String, StoredCollection>,
    #[serde(default)]
    pub smart: BTreeMap<String, StoredSmart>,
    #[serde(default)]
    pub smart_deleted: BTreeMap<String, i64>,
    #[serde(default)]
    pub smart_extra: BTreeMap<String, Value>,
    #[serde(default)]
    pub smart_rev: u64,
    #[serde(default)]
    pub smart_synced: bool,
    #[serde(default, deserialize_with = "deserialize_following")]
    pub following: BTreeMap<String, FollowEntry>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub follow_aside: BTreeMap<String, i64>,
}

/// Queue a collection operation while coalescing redundant pending entries for the same `id`
/// (`REVIEW-phase5-a.md` 2, 7, 15).
pub(crate) fn queue_collection_op(l: &mut Local, id: String, kind: CollectionOp) {
    match kind {
        CollectionOp::Delete => {
            l.pending
                .retain(|op| !matches!(op, Pending::Collection { id: x, .. } if x == &id));
            l.pending.push(Pending::Collection {
                id,
                kind: CollectionOp::Delete,
            });
        }
        CollectionOp::Visibility { public } => {
            l.pending.retain(|op| {
                !matches!(
                    op,
                    Pending::Collection {
                        id: x,
                        kind: CollectionOp::Visibility { .. }
                    } if x == &id
                )
            });
            l.pending.push(Pending::Collection {
                id,
                kind: CollectionOp::Visibility { public },
            });
        }
        CollectionOp::Save => {
            if !l.pending.iter().any(|op| {
                matches!(
                    op,
                    Pending::Collection {
                        id: x,
                        kind: CollectionOp::Save
                    } if x == &id
                )
            }) {
                l.pending.push(Pending::Collection {
                    id,
                    kind: CollectionOp::Save,
                });
            }
        }
    }
}

/// Queue a per-id smart collection sync (`REVIEW-phase5-a.md` 1).
pub(crate) fn queue_smart_op(l: &mut Local, id: String, at: i64) {
    l.smart_rev = l.smart_rev.wrapping_add(1);
    l.pending.retain(|op| match op {
        Pending::Smart { id: Some(x), .. } => x != &id,
        _ => true,
    });
    l.pending.push(Pending::Smart { id: Some(id), at });
}

fn owner_z32(pubky: &str) -> Option<&str> {
    let k = pubky
        .strip_prefix("pubky")
        .filter(|s| s.len() == 52)
        .unwrap_or(pubky);
    v1::PubkyId::try_from(k).ok().map(|_| k)
}

pub(crate) fn own_collection_uri(p: &Phone, id: &str) -> Option<String> {
    let z32 = owner_z32(p.pubky.as_deref()?)?;
    Some(format!("pubky://{z32}/pub/social/v1/posts/{id}"))
}

pub(crate) fn own_post_id(p: &Phone, uri: &str) -> Option<String> {
    let z32 = owner_z32(p.pubky.as_deref()?)?;
    let norm = pm_pubky::schemas::post_uri(uri)?;
    let prefix = format!("pubky://{z32}/pub/social/v1/posts/");
    norm.strip_prefix(&prefix).map(str::to_string)
}

pub(crate) fn queue_tag_op(
    l: &mut Local,
    id: String,
    uri: String,
    label: String,
    on: bool,
    at: i64,
    after: Option<String>,
) {
    if on {
        if l.pending
            .iter()
            .any(|op| matches!(op, Pending::Tag { id: x, on: false, .. } if x == &id))
        {
            l.tag_remote.insert(id.clone());
        }
        l.pending
            .retain(|op| !matches!(op, Pending::Tag { id: x, .. } if x == &id));
        l.pending.push(Pending::Tag {
            id,
            uri,
            label,
            on: true,
            at,
            after: None,
        });
        return;
    }
    let had_pending_add = l
        .pending
        .iter()
        .any(|op| matches!(op, Pending::Tag { id: x, on: true, .. } if x == &id));
    let on_server = l.tag_remote.contains(&id) || !had_pending_add;
    l.pending
        .retain(|op| !matches!(op, Pending::Tag { id: x, .. } if x == &id));
    if !on_server {
        for op in &mut l.pending {
            if let Pending::Tag {
                after: a_opt @ Some(_),
                ..
            } = op
            {
                if a_opt.as_deref() == Some(id.as_str()) {
                    *a_opt = None;
                }
            }
        }
        return;
    }
    l.pending.push(Pending::Tag {
        id,
        uri,
        label,
        on: false,
        at,
        after,
    });
}

pub(crate) fn queue_close_collection_tags(l: &mut Local, own_uri: Option<&str>, at: i64) {
    let Some(uri) = own_uri else {
        return;
    };
    let mut to_close: Vec<(String, String, String)> = l
        .tags
        .iter()
        .filter(|(_, t)| {
            t.uri == uri
                && t.path
                    .as_deref()
                    .is_none_or(|p| p.starts_with("/pub/social/v1/tags/"))
        })
        .map(|(id, t)| (id.clone(), t.uri.clone(), t.label.clone()))
        .collect();
    for (id, _, _) in &to_close {
        l.tags.remove(id);
    }
    for op in &l.pending {
        if let Pending::Tag {
            id,
            uri: u,
            label,
            on: true,
            ..
        } = op
        {
            if u == uri && !to_close.iter().any(|(x, _, _)| x == id) {
                to_close.push((id.clone(), u.clone(), label.clone()));
            }
        }
    }
    for (id, u, label) in to_close {
        queue_tag_op(l, id, u, label, false, at, None);
    }
}

pub(crate) fn queue_follow_op(l: &mut Local, id: String, on: bool) {
    l.pending
        .retain(|op| !matches!(op, Pending::Follow { id: x, .. } if x == &id));
    l.pending.push(Pending::Follow { id, on });
}

pub(crate) fn promote_follow_aside(p: &Phone) {
    let _ = change(p, |l| {
        let aside = std::mem::take(&mut l.follow_aside);
        for (id, at) in aside {
            l.following
                .entry(id.clone())
                .or_insert(FollowEntry { on: true, at });
            queue_follow_op(l, id, true);
        }
    });
}

pub(crate) fn discovery() -> Option<&'static pm_pubky::Discovery> {
    static D: OnceLock<Option<pm_pubky::Discovery>> = OnceLock::new();
    D.get_or_init(|| {
        let cfg = pm_pubky::PmPubkyConfig {
            user_agent_contact: "Odeion app".into(),
            ..Default::default()
        };
        let pinakes = pm_pubky::PinakesClient::new(&cfg).ok()?;
        let nexus = pm_pubky::NexusClient::new(&cfg).ok()?;
        Some(pm_pubky::Discovery::new(pinakes, nexus))
    })
    .as_ref()
}

pub(crate) fn homeserver() -> Option<&'static NodeHomeserver> {
    static HS: OnceLock<Option<NodeHomeserver>> = OnceLock::new();
    HS.get_or_init(|| NodeHomeserver::new(pm_pubky::Network::Mainnet).ok())
        .as_ref()
}

fn path(phone: &Phone) -> PathBuf {
    phone.dir().join("data.json")
}

/// What the phone keeps; with no file yet, nothing. One that can't be read, or isn't its JSON, is
/// an error and is left as it is (read as empty, the next change would save over the writes still
/// waiting): nothing changes and nothing is written to the homeserver until it reads again.
pub(crate) fn load(phone: &Phone) -> std::io::Result<Local> {
    let p = path(phone);
    let bad = |e: &dyn std::fmt::Display| {
        tracing::error!("phone mode: {} can't be read ({e}); left as it is", p.display());
        std::io::Error::other(format!("what this phone keeps of your data can't be read ({e})"))
    };
    match std::fs::read(&p) {
        Ok(b) => serde_json::from_slice(&b).map_err(|e| bad(&e)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Local::default()),
        Err(e) => Err(bad(&e)),
    }
}

/// Written whole, on the disk before it replaces the old one (a power cut never leaves it cut
/// short).
fn save(phone: &Phone, l: &Local) -> std::io::Result<()> {
    use std::io::Write;
    let p = path(phone);
    let tmp = p.with_extension("json.tmp");
    let b = serde_json::to_vec(l).map_err(std::io::Error::other)?;
    let write = || -> std::io::Result<()> {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(&b)?;
        f.sync_all()?;
        std::fs::rename(&tmp, &p)
    };
    write().inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

/// One change to what the phone keeps, made under the phone's data lock. An error when it couldn't
/// be read or saved: then nothing changed (the file is what every reader reads).
#[must_use = "a change that wasn't saved didn't happen"]
pub(crate) fn change(phone: &Phone, f: impl FnOnce(&mut Local)) -> std::io::Result<()> {
    try_change(phone, |l| {
        f(l);
        Ok(())
    })
}

/// Conditional atomic update: skips writing `data.json` if `f` returns `Err(())`.
#[must_use = "a change that wasn't saved didn't happen"]
pub(crate) fn try_change(phone: &Phone, f: impl FnOnce(&mut Local) -> Result<(), ()>) -> std::io::Result<()> {
    let _g = phone.data_lock.lock().unwrap_or_else(|e| e.into_inner());
    let mut l = load(phone)?;
    if f(&mut l).is_err() {
        return Ok(());
    }
    save(phone, &l).inspect_err(|e| tracing::warn!("phone mode: the data cache could not be saved: {e}"))
}

/// What the page is told when the phone couldn't keep what it asked for.
pub(crate) fn not_kept(e: std::io::Error) -> Response {
    super::err(
        axum::http::StatusCode::INTERNAL_SERVER_ERROR,
        &format!("This phone couldn't keep that ({e}), so it isn't saved: try again"),
    )
}

/// The canonical URL of what the page names (a queue URI, a service link, a MusicBrainz link).
fn canonical(uri: &str) -> Result<pm_model::MusicUri, SourceError> {
    // A queue URI (`tidal:track:1`) is its service page
    let link = super::item::song_page(uri.trim()).unwrap_or_else(|| uri.trim().to_string());
    pm_model::MusicUri::parse(&link).map_err(|e| SourceError::bad_request(format!("{uri}: {e}")))
}

#[derive(Deserialize)]
pub(crate) struct Item {
    uri: Option<String>,
    track_id: Option<i64>,
}

/// Resolve an item reference (`track_id` or `uri`) to a taggable/collectable canonical URL.
pub(crate) fn item_url(p: &Phone, uri: Option<&str>, track_id: Option<i64>) -> Result<String, SourceError> {
    if let Some(id) = track_id {
        let s = p
            .songs
            .get(id)
            .ok_or_else(|| SourceError::not_found(format!("song {id}")))?;
        return s.canonical.ok_or_else(|| {
            SourceError::new(
                axum::http::StatusCode::UNPROCESSABLE_ENTITY,
                format!(
                    "“{}” has no MusicBrainz id or ISRC in its tags, so it can't be saved outside this phone",
                    s.title
                ),
            )
        });
    }
    let raw = uri
        .map(str::trim)
        .filter(|u| !u.is_empty())
        .ok_or_else(|| SourceError::bad_request("give the song's uri"))?;
    if let Some(post) = pm_pubky::schemas::post_uri(raw) {
        return Ok(post);
    }
    canonical(raw).map(|u| u.to_url())
}

fn uri_of(p: &Phone, it: &Item) -> Result<String, SourceError> {
    if let Some(id) = it.track_id {
        // A song added to the phone: its canonical URL, from its tags as on a node
        let s = p
            .songs
            .get(id)
            .ok_or_else(|| SourceError::not_found(format!("song {id}")))?;
        return s.canonical.ok_or_else(|| {
            SourceError::new(
                axum::http::StatusCode::UNPROCESSABLE_ENTITY,
                format!(
                    "“{}” has no MusicBrainz id or ISRC in its tags, so it can't be saved outside this phone",
                    s.title
                ),
            )
        });
    }
    it.uri
        .clone()
        .filter(|u| !u.trim().is_empty())
        .ok_or_else(|| SourceError::bad_request("give the song's uri"))
}

/// Canonical URL from `it` accepting both canonical music links and `pubky://.../posts/...` links.
fn bookmark_url(p: &Phone, it: &Item) -> Result<String, SourceError> {
    if let Some(u) = it.uri.as_deref().and_then(pm_pubky::schemas::post_uri) {
        return Ok(u);
    }
    uri_of(p, it).and_then(|u| canonical(&u)).map(|u| u.to_url())
}

/// `GET /v1/favourites`: the Bookmarks (the node's shape; on a phone they are links, no library).
pub(crate) async fn bookmarks(State(p): State<Arc<Phone>>) -> Response {
    let l = match load(&p) {
        Ok(l) => l,
        Err(e) => return super::err(axum::http::StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let mut urls: Vec<(&String, &i64)> = l.bookmarks.iter().collect();
    urls.sort_by(|a, b| b.1.cmp(a.1));
    let mut posts: Vec<&String> = Vec::new();
    let mut other: Vec<&String> = Vec::new();
    let mut all: Vec<&String> = Vec::with_capacity(urls.len());
    for (u, _) in urls {
        all.push(u);
        if pm_pubky::schemas::post_uri(u).is_some() {
            posts.push(u);
        } else {
            other.push(u);
        }
    }
    Json(json!({ "tracks": [], "albums": [], "artists": [], "posts": posts, "other": other, "uris": all }))
        .into_response()
}

async fn bookmark(p: &Arc<Phone>, it: &Item, on: bool) -> Response {
    let url = match bookmark_url(p, it) {
        Ok(u) => u,
        Err(e) => return super::source_err(e),
    };
    let at = pm_pubky::ids::now_micros();
    let kept = change(p, |l| {
        if on {
            l.bookmarks.insert(url.clone(), at);
            l.pending
                .retain(|op| !matches!(op, Pending::Bookmark { url: u, .. } if u == &url));
            l.pending.push(Pending::Bookmark {
                url: url.clone(),
                on: true,
                at,
            });
        } else {
            l.bookmarks.remove(&url);
            let had_pending_add = l
                .pending
                .iter()
                .any(|op| matches!(op, Pending::Bookmark { url: u, on: true, .. } if u == &url));
            let known_remote = l.known.values().any(|(u, _)| u == &url);
            l.pending
                .retain(|op| !matches!(op, Pending::Bookmark { url: u, .. } if u == &url));
            if known_remote || !had_pending_add {
                l.pending.push(Pending::Bookmark {
                    url: url.clone(),
                    on: false,
                    at,
                });
            }
        }
    });
    if let Err(e) = kept {
        return not_kept(e);
    }
    p.data_soon();
    Json(json!({ "uri": url, "favourite": on, "pending": true })).into_response()
}

/// `PUT /v1/favourites {uri}`.
pub(crate) async fn add(State(p): State<Arc<Phone>>, Json(it): Json<Item>) -> Response {
    bookmark(&p, &it, true).await
}

/// `DELETE /v1/favourites?uri=`.
pub(crate) async fn remove(State(p): State<Arc<Phone>>, Query(it): Query<Item>) -> Response {
    bookmark(&p, &it, false).await
}

#[derive(Deserialize)]
pub(crate) struct Played {
    uri: Option<String>,
    track_id: Option<i64>,
    duration_ms: Option<u64>,
}

/// `POST /v1/library/history {uri, duration_ms?}`: a song started on the phone, a listen (private,
/// as the node keeps them by default).
pub(crate) async fn played(State(p): State<Arc<Phone>>, Json(b): Json<Played>) -> Response {
    let it = Item {
        uri: b.uri,
        track_id: b.track_id,
    };
    let uri = match uri_of(&p, &it).and_then(|u| canonical(&u)) {
        Ok(u) => u,
        // A song of the phone's own with nothing to point at: no listen to keep
        Err(e) if it.track_id.is_some() && e.status == axum::http::StatusCode::UNPROCESSABLE_ENTITY => {
            return Json(json!({ "plays": [] })).into_response()
        }
        Err(e) => return super::source_err(e),
    };
    let service = match &uri {
        pm_model::MusicUri::Service(s) => Some(s.service.label().to_string()),
        _ => None,
    };
    let kept = change(&p, |l| {
        l.pending.push(Pending::Listen {
            url: uri.to_url(),
            service,
            duration_ms: b.duration_ms,
            at: pm_pubky::ids::now_micros(),
            id: None,
        })
    });
    if let Err(e) = kept {
        return not_kept(e);
    }
    p.data_soon();
    Json(json!({ "plays": [] })).into_response()
}

/// The person's z32 as the specs name an owner.
fn owner(acct: &Account) -> Result<v1::PubkyId, String> {
    let z32 = acct
        .pubky
        .strip_prefix("pubky")
        .filter(|k| k.len() == 52)
        .unwrap_or(&acct.pubky);
    v1::PubkyId::try_from(z32).map_err(|e| format!("{e:?}"))
}

/// Where the person keeps their listens (`listens.history`, set on a node and kept in its
/// settings copy, `/priv/pubky.music/settings.json`): the node's rule, private by default.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum History {
    Off,
    Private,
    Public,
}

/// The setting as the settings copy has it.
pub fn history_of(settings: Option<&Value>) -> History {
    let v = settings
        .and_then(|s| s.get("settings"))
        .and_then(|s| s.get("listens.history"))
        .and_then(Value::as_str);
    match v {
        Some("off") => History::Off,
        Some("public") => History::Public,
        _ => History::Private,
    }
}

async fn read_history(acct: &Account) -> Result<History, String> {
    let s = acct
        .hs
        .read_node_settings(&acct.session)
        .await
        .map_err(|e| format!("the listen history setting: {e}"))?;
    Ok(history_of(s.as_ref()))
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum WriteOutcome {
    Done,
    RetryLater,
    AlreadyHandled,
}

#[derive(Debug, Clone)]
struct WriteFailure {
    message: String,
    away: bool,
}

impl WriteFailure {
    fn permanent(msg: impl Into<String>) -> Self {
        Self {
            message: msg.into(),
            away: false,
        }
    }

    fn from_hs(e: pm_pubky::homeserver::HomeserverError) -> Self {
        let away = !pm_pubky::homeserver::is_full(&e)
            && (e.is_transient()
                || matches!(
                    e,
                    pm_pubky::homeserver::HomeserverError::Timeout
                        | pm_pubky::homeserver::HomeserverError::Transport(_)
                ));
        Self {
            message: e.to_string(),
            away,
        }
    }
}

/// Makes one pending write on the homeserver (`history`: where listens go).
async fn write(
    acct: &Account,
    p: &Phone,
    op: &Pending,
    history: History,
) -> Result<WriteOutcome, WriteFailure> {
    match op {
        Pending::Bookmark { url, on: true, at } => {
            let (bm, path) = v1::bookmark_of(url, *at).map_err(WriteFailure::permanent)?;
            acct.hs
                .write_object(&acct.session, &path, &bm)
                .await
                .map_err(WriteFailure::from_hs)?;
            let _ = change(p, |l| {
                let file = path.rsplit('/').next().unwrap_or(&path);
                l.known.insert(file.to_string(), (url.clone(), *at));
            });
            Ok(WriteOutcome::Done)
        }
        Pending::Bookmark { url, on: false, .. } => {
            let path = v1::bookmark_path(url).map_err(WriteFailure::permanent)?;
            match acct.hs.delete(&acct.session, &path).await {
                // Not there (never written, or removed elsewhere): done, as on a node
                Err(e) if e.is_not_found() => {}
                r => r.map_err(WriteFailure::from_hs)?,
            }
            let _ = change(p, |l| {
                l.known.retain(|_, (u, _)| u != url);
            });
            Ok(WriteOutcome::Done)
        }
        Pending::Listen {
            url,
            service,
            duration_ms,
            at,
            id,
        } => {
            let root = match history {
                // The person keeps no listen history
                History::Off => return Ok(WriteOutcome::Done),
                History::Private => v1::Root::Priv,
                History::Public => v1::Root::Pub,
            };
            let uri = pm_model::MusicUri::parse(url).map_err(|e| WriteFailure::permanent(e.to_string()))?;
            let source = match service {
                Some(name) => pm_pubky::ActivitySource::Service { name: name.clone() },
                None => pm_pubky::ActivitySource::Unknown,
            };
            let mut a = pm_pubky::Activity::new(&uri, source, *duration_ms);
            a.played_at = *at;
            let post = v1::to_v1(&pm_pubky::MusicContent::Activity(a))
                .map_err(|e| WriteFailure::permanent(format!("{e:?}")))?;
            let id = id.clone().unwrap_or_else(|| pm_pubky::ids::timestamp_id(*at));
            let path = post
                .version_path(&id, None, root, &owner(acct).map_err(WriteFailure::permanent)?)
                .map_err(WriteFailure::permanent)?;
            acct.hs
                .write_object(&acct.session, &path, &post.to_json())
                .await
                .map_err(WriteFailure::from_hs)?;
            Ok(WriteOutcome::Done)
        }
        Pending::Quality { .. } => unreachable!("handled directly by write_pending"),
        Pending::Tag {
            id,
            uri,
            label,
            on: true,
            at,
            ..
        } => {
            let (tag, computed, path) = pm_pubky::v1::music_tag(uri, label, *at)
                .map_err(|e| WriteFailure::permanent(e.to_string()))?;
            let (tag, path) = if computed == *id {
                (tag, path)
            } else {
                let mut t = tag;
                t.created_at = *at;
                (t, pm_pubky::tags_util::v1_tag_path(id))
            };
            acct.hs
                .write_object(&acct.session, &path, &tag)
                .await
                .map_err(WriteFailure::from_hs)?;
            let _ = change(p, |l| {
                l.tag_known.remove(id);
                l.tag_remote.insert(id.clone());
                if let Some(st) = l.tags.get_mut(id) {
                    st.synced = true;
                    st.path = Some(path.clone());
                }
            });
            Ok(WriteOutcome::Done)
        }
        Pending::Tag { id, on: false, .. } => {
            let existing_path = load(p)
                .ok()
                .and_then(|l| l.tags.get(id).and_then(|t| t.path.clone()))
                .unwrap_or_else(|| pm_pubky::tags_util::v1_tag_path(id));
            match acct.hs.delete(&acct.session, &existing_path).await {
                Err(e) if e.is_not_found() => {}
                r => r.map_err(WriteFailure::from_hs)?,
            }
            let _ = change(p, |l| {
                l.tag_known.remove(id);
                l.tag_remote.remove(id);
            });
            Ok(WriteOutcome::Done)
        }
        Pending::Collection { id, kind } => write_collection(acct, p, id, kind).await,
        Pending::Smart { .. } => write_smart_prefs(acct, p).await,
        Pending::Follow { id, on } => write_follow(acct, p, id, *on).await,
    }
}

async fn list_dir_paths(
    acct: &Account,
    root: v1::Root,
    vis: Visibility,
    with_session: bool,
    id: &str,
) -> Result<Vec<String>, pm_pubky::homeserver::HomeserverError> {
    let sess = with_session.then_some(&acct.session);
    let dir = format!("{}{id}/", v1::posts_dir(root, v1::SOCIAL_NAMESPACE));
    match acct
        .hs
        .list_tree(&acct.pubky, &dir, vis, sess, ListBounds::OWNER)
        .await
    {
        Ok(l) => Ok(l.entries),
        Err(e) if e.is_not_found() => Ok(Vec::new()),
        Err(e) => Err(e),
    }
}

/// Remove every entry inside `{posts_dir}{id}/` except `deleted.json`.
async fn delete_collection_dir(
    acct: &Account,
    root: v1::Root,
    vis: Visibility,
    with_session: bool,
    id: &str,
) -> Result<(), WriteFailure> {
    let entries = list_dir_paths(acct, root, vis, with_session, id)
        .await
        .map_err(WriteFailure::from_hs)?;
    for path in entries {
        if v1::deleted_mark_id(&path).is_some() {
            continue;
        }
        if let Err(e) = acct.hs.delete(&acct.session, &path).await {
            if !e.is_not_found() {
                return Err(WriteFailure::from_hs(e));
            }
        }
    }
    Ok(())
}

struct PhoneDeleteIo<'a> {
    acct: &'a Account,
}

impl pm_pubky::collections_util::CollectionDeleteIo for PhoneDeleteIo<'_> {
    type Error = pm_pubky::homeserver::HomeserverError;

    fn delete_path(&mut self, path: String) -> futures_util::future::BoxFuture<'_, Result<(), Self::Error>> {
        Box::pin(async move {
            match self.acct.hs.delete(&self.acct.session, &path).await {
                Err(e) if e.is_not_found() => Ok(()),
                r => r,
            }
        })
    }

    fn write_mark(
        &mut self,
        path: String,
        body: Value,
    ) -> futures_util::future::BoxFuture<'_, Result<(), Self::Error>> {
        Box::pin(async move { self.acct.hs.write_object(&self.acct.session, &path, &body).await })
    }

    fn is_full(&self, err: &Self::Error) -> bool {
        pm_pubky::homeserver::is_full(err)
    }
}

async fn delete_collection_remote(acct: &Account, id: &str) -> Result<(), WriteFailure> {
    let pub_paths = list_dir_paths(acct, v1::Root::Pub, Visibility::Public, false, id)
        .await
        .map_err(WriteFailure::from_hs)?;
    let priv_paths = list_dir_paths(acct, v1::Root::Priv, Visibility::Private, true, id)
        .await
        .map_err(WriteFailure::from_hs)?;
    let mut io = PhoneDeleteIo { acct };
    pm_pubky::collections_util::delete_collection(&mut io, id, pub_paths, priv_paths)
        .await
        .map_err(WriteFailure::from_hs)
}

async fn read_remote_collection_dir(
    acct: &Account,
    root: v1::Root,
    vis: Visibility,
    sess: Option<&pm_pubky::homeserver::PubkySession>,
    id: &str,
) -> Result<(Option<v1::Head>, bool), WriteFailure> {
    let dir = format!("{}{id}/", v1::posts_dir(root, v1::SOCIAL_NAMESPACE));
    let listing = match acct
        .hs
        .list_tree(&acct.pubky, &dir, vis, sess, ListBounds::OWNER)
        .await
    {
        Ok(l) => l,
        Err(e) if e.is_not_found() => return Ok((None, false)),
        Err(e) => return Err(WriteFailure::from_hs(e)),
    };
    let deleted = listing
        .entries
        .iter()
        .any(|p| v1::deleted_mark_id(p).as_deref() == Some(id));
    let head = v1::heads(listing.entries).get(id).cloned();
    Ok((head, deleted))
}

fn pick_field<T: PartialEq + Clone>(base: Option<&T>, loc: &T, rem: &T, rem_newer: bool) -> T {
    match base {
        Some(b) => {
            let loc_changed = loc != b;
            let rem_changed = rem != b;
            if rem_changed && (!loc_changed || rem_newer) {
                rem.clone()
            } else {
                loc.clone()
            }
        }
        None => {
            if rem_newer {
                rem.clone()
            } else {
                loc.clone()
            }
        }
    }
}

fn indexed_items(items: &[pm_pubky::PlaylistItem]) -> Vec<((String, usize), &pm_pubky::PlaylistItem)> {
    let mut counts: HashMap<&str, usize> = HashMap::new();
    let mut out = Vec::with_capacity(items.len());
    for it in items {
        let idx = counts.entry(it.uri.as_str()).or_insert(0);
        let key = (it.uri.clone(), *idx);
        *idx += 1;
        out.push((key, it));
    }
    out
}

fn merge_playlists(base: Option<&Playlist>, local: &Playlist, remote: &Playlist) -> Playlist {
    let rem_newer = remote.updated_at > local.updated_at;
    let mut merged = if rem_newer { remote.clone() } else { local.clone() };
    merged.name = pick_field(base.map(|b| &b.name), &local.name, &remote.name, rem_newer);
    merged.description = pick_field(
        base.map(|b| &b.description),
        &local.description,
        &remote.description,
        rem_newer,
    );
    merged.image = pick_field(base.map(|b| &b.image), &local.image, &remote.image, rem_newer);
    merged.layout = pick_field(base.map(|b| &b.layout), &local.layout, &remote.layout, rem_newer);
    merged.source_order = pick_field(
        base.map(|b| &b.source_order),
        &local.source_order,
        &remote.source_order,
        rem_newer,
    );
    merged.original = local.original.clone().or_else(|| remote.original.clone());
    if local.created_at > 0 && (remote.created_at <= 0 || local.created_at <= remote.created_at) {
        merged.created_at = local.created_at;
    }

    let base_keys = base.map(|b| indexed_items(&b.items)).unwrap_or_default();
    let local_keys = indexed_items(&local.items);
    let remote_keys = indexed_items(&remote.items);

    let base_map: HashMap<&(String, usize), &pm_pubky::PlaylistItem> =
        base_keys.iter().map(|(k, it)| (k, *it)).collect();
    let local_map: HashMap<&(String, usize), &pm_pubky::PlaylistItem> =
        local_keys.iter().map(|(k, it)| (k, *it)).collect();
    let remote_map: HashMap<&(String, usize), &pm_pubky::PlaylistItem> =
        remote_keys.iter().map(|(k, it)| (k, *it)).collect();

    let mut surviving: HashSet<(String, usize)> = HashSet::new();
    for (k, _) in &local_keys {
        if !(base_map.contains_key(k) && !remote_map.contains_key(k)) {
            surviving.insert(k.clone());
        }
    }
    for (k, _) in &remote_keys {
        if !(base_map.contains_key(k) && !local_map.contains_key(k)) {
            surviving.insert(k.clone());
        }
    }

    let base_seq: Vec<&(String, usize)> = base_keys
        .iter()
        .map(|(k, _)| k)
        .filter(|k| surviving.contains(*k))
        .collect();
    let local_base_seq: Vec<&(String, usize)> = local_keys
        .iter()
        .map(|(k, _)| k)
        .filter(|k| base_map.contains_key(k) && surviving.contains(*k))
        .collect();
    let remote_base_seq: Vec<&(String, usize)> = remote_keys
        .iter()
        .map(|(k, _)| k)
        .filter(|k| base_map.contains_key(k) && surviving.contains(*k))
        .collect();

    let local_reordered = base.is_some() && local_base_seq != base_seq;
    let remote_reordered = base.is_some() && remote_base_seq != base_seq;
    let take_remote_order = remote_reordered && (!local_reordered || rem_newer);

    let pick_item = |k: &(String, usize)| -> pm_pubky::PlaylistItem {
        match (base_map.get(k), local_map.get(k), remote_map.get(k)) {
            (Some(b), Some(l), Some(r)) => {
                let mut out = (*l).clone();
                let rem_src_changed = r.source != b.source;
                let loc_src_changed = l.source != b.source;
                if rem_src_changed && (!loc_src_changed || rem_newer) {
                    out.source = r.source.clone();
                }
                if r.added_at != b.added_at && (l.added_at == b.added_at || rem_newer) {
                    out.added_at = r.added_at;
                }
                out
            }
            (_, Some(l), Some(r)) => {
                let mut out = (*l).clone();
                if (rem_newer && r.source.is_some()) || l.source.is_none() {
                    out.source = r.source.clone();
                }
                out
            }
            (_, Some(l), None) => (*l).clone(),
            (_, None, Some(r)) => (*r).clone(),
            _ => unreachable!("key comes from local_keys or remote_keys"),
        }
    };

    let mut items = Vec::with_capacity(surviving.len());
    if take_remote_order {
        for (k, _) in &remote_keys {
            if surviving.contains(k) {
                items.push(pick_item(k));
            }
        }
        for (k, _) in &local_keys {
            if surviving.contains(k) && !remote_map.contains_key(k) {
                items.push(pick_item(k));
            }
        }
    } else {
        for (k, _) in &local_keys {
            if surviving.contains(k) {
                items.push(pick_item(k));
            }
        }
        for (k, _) in &remote_keys {
            if surviving.contains(k) && !local_map.contains_key(k) {
                items.push(pick_item(k));
            }
        }
    }

    merged.items = items;
    merged.updated_at = local
        .updated_at
        .max(remote.updated_at)
        .max(pm_pubky::ids::now_micros());
    merged
}

async fn write_collection(
    acct: &Account,
    p: &Phone,
    id: &str,
    kind: &CollectionOp,
) -> Result<WriteOutcome, WriteFailure> {
    let local = load(p).map_err(|e| WriteFailure::permanent(e.to_string()))?;
    if matches!(kind, CollectionOp::Delete) || !local.playlists.contains_key(id) {
        delete_collection_remote(acct, id).await?;
        let mut still_gone = false;
        change(p, |l| {
            still_gone = !l.playlists.contains_key(id);
            if still_gone {
                l.pending
                    .retain(|op| !matches!(op, Pending::Collection { id: x, .. } if x == id));
            }
        })
        .map_err(|e| WriteFailure::permanent(e.to_string()))?;
        return Ok(if still_gone {
            WriteOutcome::AlreadyHandled
        } else {
            WriteOutcome::RetryLater
        });
    }
    let mut col = local.playlists.get(id).cloned().expect("checked above");
    let started_playlist = col.playlist.clone();
    let expected_updated = col.playlist.updated_at;
    let expected_vis = col.visibility.clone();
    let owner_id = owner(acct).map_err(WriteFailure::permanent)?;

    let (rem_priv_head, rem_deleted) =
        read_remote_collection_dir(acct, v1::Root::Priv, Visibility::Private, Some(&acct.session), id)
            .await?;

    if rem_deleted {
        delete_collection_dir(acct, v1::Root::Pub, Visibility::Public, false, id).await?;
        delete_collection_dir(acct, v1::Root::Priv, Visibility::Private, true, id).await?;
        let own_uri = own_collection_uri(p, id);
        let at = pm_pubky::ids::now_micros();
        change(p, |l| {
            l.playlists.remove(id);
            l.pending
                .retain(|op| !matches!(op, Pending::Collection { id: x, .. } if x == id));
            queue_close_collection_tags(l, own_uri.as_deref(), at);
        })
        .map_err(|e| WriteFailure::permanent(e.to_string()))?;
        return Ok(WriteOutcome::AlreadyHandled);
    }

    let missing_without_mark = col.priv_head.is_some() && rem_priv_head.is_none();
    let mut head_hint = if missing_without_mark {
        None
    } else {
        col.priv_head.clone()
    };

    if let Some(rh) = rem_priv_head.as_ref() {
        head_hint = Some(rh.edit_id.clone());
        if col.priv_head.as_deref() != Some(rh.edit_id.as_str()) {
            let bytes = acct
                .hs
                .get_bytes(&acct.pubky, &rh.path, Visibility::Private, Some(&acct.session))
                .await
                .map_err(WriteFailure::from_hs)?;
            let Some(rem_pl) = v1::read_own_playlist(&bytes, id, &rh.edit_id) else {
                return Err(WriteFailure::permanent(
                    "This collection was changed by a newer version of the app. Update to edit it.",
                ));
            };
            col.playlist = merge_playlists(col.base.as_ref(), &col.playlist, &rem_pl);
        }
    }

    let pending_vis = local.pending.iter().rev().find_map(|op| match op {
        Pending::Collection {
            id: x,
            kind: CollectionOp::Visibility { public },
        } if x == id => Some(*public),
        _ => None,
    });
    let mut effective_public = if missing_without_mark {
        false
    } else if let Some(pub_flag) = pending_vis {
        pub_flag
    } else if col.priv_head.is_some() {
        let (rem_pub, _) =
            read_remote_collection_dir(acct, v1::Root::Pub, Visibility::Public, None, id).await?;
        rem_pub.is_some()
    } else {
        col.visibility == "public"
    };
    if matches!(kind, CollectionOp::Visibility { public: false }) {
        effective_public = false;
    }

    if !effective_public {
        // Delete /pub/ BEFORE writing /priv/ so a full homeserver never leaves it public (`a7`).
        delete_collection_dir(acct, v1::Root::Pub, Visibility::Public, false, id).await?;
        let _ = change(p, |l| {
            if let Some(c) = l.playlists.get_mut(id) {
                c.pub_head = None;
            }
        });
    }

    let post = v1::to_v1(&MusicContent::Playlist(col.playlist.clone()))
        .map_err(|e| WriteFailure::permanent(format!("{e:?}")))?;
    let priv_path = post
        .version_path(id, head_hint.as_deref(), v1::Root::Priv, &owner_id)
        .map_err(WriteFailure::permanent)?;
    let edit_id = v1::parse_version(&priv_path)
        .map(|(_, e)| e)
        .unwrap_or_else(|| id.to_string());
    acct.hs
        .write_object(&acct.session, &priv_path, &post.to_json())
        .await
        .map_err(WriteFailure::from_hs)?;

    let mut pub_head = None;
    if effective_public {
        let (pub_path, pub_body) = match &post {
            v1::V1Post::Social(s) => {
                v1::publish_plan(s, id, &edit_id, &owner_id).map_err(WriteFailure::permanent)?
            }
            v1::V1Post::Music(_) => (
                post.version_path(id, Some(&edit_id), v1::Root::Pub, &owner_id)
                    .map_err(WriteFailure::permanent)?,
                post.to_json(),
            ),
        };
        if let Err(e) = acct.hs.write_object(&acct.session, &pub_path, &pub_body).await {
            let written_pl = col.playlist.clone();
            let _ = change(p, |l| {
                if let Some(c) = l.playlists.get_mut(id) {
                    c.priv_head = Some(edit_id.clone());
                    c.base = Some(written_pl);
                }
            });
            return Err(WriteFailure::from_hs(e));
        }
        pub_head = Some(edit_id.clone());
    }

    let written_playlist = col.playlist;
    change(p, |l| {
        if let Some(c) = l.playlists.get_mut(id) {
            c.priv_head = Some(edit_id);
            c.pub_head = pub_head.clone();
            let unchanged = c.visibility == expected_vis && c.playlist.updated_at == expected_updated;
            if unchanged {
                c.playlist = written_playlist.clone();
                c.base = Some(written_playlist);
                c.visibility = if effective_public {
                    "public".into()
                } else {
                    "private".into()
                };
                c.synced = true;
                l.pending
                    .retain(|op| !matches!(op, Pending::Collection { id: x, .. } if x == id));
            } else {
                c.playlist = merge_playlists(Some(&started_playlist), &c.playlist, &written_playlist);
                c.base = Some(written_playlist);
                c.synced = false;
                l.pending.retain(|op| {
                    !matches!(
                        op,
                        Pending::Collection { id: x, kind: k }
                        if x == id && !matches!(k, CollectionOp::Visibility { .. } if c.visibility != expected_vis)
                    )
                });
                queue_collection_op(l, id.to_string(), CollectionOp::Save);
            }
        }
    })
    .map_err(|e| WriteFailure::permanent(e.to_string()))?;
    Ok(WriteOutcome::AlreadyHandled)
}

/// Merge remote `prefs["smart_collections"]` with local `l.smart`, `l.smart_deleted`, and
/// pending smart IDs by `updated_at`, preserving unknown remote entries in `smart_extra`
/// (`REVIEW-phase5-a.md` 1, `REVIEW-phase5-b.md` 1).
fn merge_smart_map(
    l: &mut Local,
    prefs: &Value,
    pending_ids: &HashSet<String>,
) -> serde_json::Map<String, Value> {
    let remote_obj = prefs
        .get("smart_collections")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    let mut next_smart: BTreeMap<String, StoredSmart> = BTreeMap::new();
    let mut next_extra: BTreeMap<String, Value> = BTreeMap::new();

    for (id, val) in &remote_obj {
        match serde_json::from_value::<StoredSmart>(val.clone()) {
            Ok(rem) => {
                if let Some(&del_at) = l.smart_deleted.get(id) {
                    if del_at >= rem.updated_at {
                        continue;
                    }
                    l.smart_deleted.remove(id);
                }
                if let Some(loc) = l.smart.get(id) {
                    if rem.updated_at > loc.updated_at {
                        next_smart.insert(id.clone(), rem);
                    } else {
                        next_smart.insert(id.clone(), loc.clone());
                    }
                } else {
                    next_smart.insert(id.clone(), rem);
                }
            }
            Err(_) => {
                next_extra.insert(id.clone(), val.clone());
            }
        }
    }

    for (id, loc) in &l.smart {
        if next_smart.contains_key(id) || next_extra.contains_key(id) {
            continue;
        }
        // Keep local entries not present remotely if they are still queued locally or remote
        // wasn't explicitly clearing a previously synced entry while idle.
        let keep_local = pending_ids.contains(id)
            || !prefs.get("smart_collections").is_some_and(Value::is_object)
            || loc.updated_at > (l.prefs_at as i64).saturating_mul(1000);
        if keep_local {
            next_smart.insert(id.clone(), loc.clone());
        }
    }

    // Retire deletion tombstones once the remote snapshot no longer holds them.
    l.smart_deleted
        .retain(|id, _| remote_obj.contains_key(id) || pending_ids.contains(id));
    l.smart = next_smart;
    l.smart_extra = next_extra;

    let mut out = serde_json::Map::new();
    for (k, v) in &l.smart_extra {
        out.insert(k.clone(), v.clone());
    }
    for (id, sm) in &l.smart {
        if let Ok(v) = serde_json::to_value(sm) {
            out.insert(id.clone(), v);
        }
    }
    out
}

async fn write_smart_prefs(acct: &Account, p: &Phone) -> Result<WriteOutcome, WriteFailure> {
    let mut prefs = acct
        .hs
        .read_prefs(&acct.session)
        .await
        .map_err(WriteFailure::from_hs)?
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({ "version": 1 }));
    let (queued_obj, start_rev) = {
        let mut l = load(p).map_err(|e| WriteFailure::permanent(e.to_string()))?;
        let mut obj = prefs
            .get("smart_collections")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let queued_ids: HashSet<String> = l
            .pending
            .iter()
            .filter_map(|op| match op {
                Pending::Smart { id: Some(id), .. } => Some(id.clone()),
                _ => None,
            })
            .collect();
        let all_local = queued_ids.is_empty()
            && l.pending
                .iter()
                .any(|op| matches!(op, Pending::Smart { id: None, .. }));
        let keys: Vec<String> = if all_local {
            l.smart.keys().chain(l.smart_deleted.keys()).cloned().collect()
        } else {
            queued_ids.iter().cloned().collect()
        };
        for id in keys {
            let rem_at = obj
                .get(&id)
                .and_then(|v| v.get("updated_at"))
                .and_then(Value::as_i64)
                .unwrap_or(0);
            if let Some(sm) = l.smart.get(&id) {
                if sm.updated_at >= rem_at {
                    if let Ok(v) = serde_json::to_value(sm) {
                        obj.insert(id, v);
                    }
                }
            } else if let Some(&del_at) = l.smart_deleted.get(&id) {
                if del_at >= rem_at {
                    obj.remove(&id);
                }
            }
        }
        l.smart_synced = true;
        (obj, l.smart_rev)
    };
    let _ = apply_if_newer(p, &prefs).map_err(WriteFailure::permanent)?;
    let now = (pm_pubky::ids::now_micros() / 1000) as u64;
    let at = (prefs["updated_at"].as_u64().unwrap_or(0) + 1).max(now);
    prefs["smart_collections"] = Value::Object(queued_obj);
    prefs["updated_at"] = json!(at);
    acct.hs
        .write_prefs(&acct.session, &prefs)
        .await
        .map_err(WriteFailure::from_hs)?;
    change(p, |l| {
        l.prefs_at = at;
        l.smart_synced = true;
        let pending_ids: HashSet<String> = l
            .pending
            .iter()
            .filter_map(|op| match op {
                Pending::Smart { id: Some(id), .. } => Some(id.clone()),
                _ => None,
            })
            .collect();
        let _ = merge_smart_map(l, &prefs, &pending_ids);
        if l.smart_rev == start_rev {
            l.pending.retain(|op| !matches!(op, Pending::Smart { .. }));
        }
    })
    .map_err(|e| WriteFailure::permanent(e.to_string()))?;
    Ok(WriteOutcome::AlreadyHandled)
}

async fn write_follow(acct: &Account, p: &Phone, id: &str, on: bool) -> Result<WriteOutcome, WriteFailure> {
    match acct.hs.write_follow(&acct.session, id, on).await {
        Ok(true) => {
            let mut still_same = true;
            let _ = change(p, |l| {
                l.follow_aside.remove(id);
                still_same = l.following.get(id).is_some_and(|f| f.on == on);
            });
            Ok(if still_same {
                WriteOutcome::Done
            } else {
                WriteOutcome::RetryLater
            })
        }
        Ok(false) => {
            p.add_missing_cap("/pub/pubky.app/follows/:rw");
            let mut settled = true;
            let _ = change(p, |l| {
                let current_on = l.following.get(id).map(|f| f.on);
                if current_on != Some(on) {
                    settled = false;
                } else if on {
                    let at = l.following.get(id).map_or(0, |f| f.at);
                    l.follow_aside.insert(id.to_string(), at);
                } else {
                    l.follow_aside.remove(id);
                }
            });
            Ok(if settled {
                WriteOutcome::Done
            } else {
                WriteOutcome::RetryLater
            })
        }
        Err(e) => Err(WriteFailure::from_hs(e)),
    }
}

/// The streaming quality the phone uses for a source.
fn quality_of(p: &Phone, source: &str) -> Option<String> {
    let q = match source {
        "tidal" => pm_sources::tidal::full::load(p.store.as_ref()).quality,
        "qobuz" => super::qobuz::state(p).quality,
        _ => return None,
    };
    (!q.is_empty()).then_some(q)
}

/// prefs.json with the phone's quality for `source` in it (every other member as it is), newer
/// than what is there. The quality it wrote.
async fn write_prefs(acct: &Account, p: &Phone, source: &str) -> Result<Option<String>, String> {
    let mut prefs = acct
        .hs
        .read_prefs(&acct.session)
        .await
        .map_err(|e| e.to_string())?
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({ "version": 1 }));
    let now = (pm_pubky::ids::now_micros() / 1000) as u64;
    let at = (prefs["updated_at"].as_u64().unwrap_or(0) + 1).max(now);
    if !prefs["quality"].is_object() {
        prefs["quality"] = json!({});
    }
    // What another device set since (newer than what the phone took) applies here too: this
    // write moves prefs_at past it, so only once it is saved here (else this write waits)
    let took_quality = apply_if_newer(p, &prefs)?;
    let wrote = quality_of(p, source);
    if let Some(q) = &wrote {
        prefs["quality"][source] = Value::String(q.clone());
    }
    prefs["updated_at"] = json!(at);
    acct.hs
        .write_prefs(&acct.session, &prefs)
        .await
        .map_err(|e| e.to_string())?;
    // Not kept: the next read takes this prefs.json as another device's (the same values)
    let _ = change(p, |l| {
        if took_quality.is_some() {
            l.prefs_at = at;
            let pending_ids: HashSet<String> = l
                .pending
                .iter()
                .filter_map(|op| match op {
                    Pending::Smart { id: Some(id), .. } => Some(id.clone()),
                    _ => None,
                })
                .collect();
            let _ = merge_smart_map(l, &prefs, &pending_ids);
        } else {
            l.prefs_at = at;
        }
    });
    Ok(wrote)
}

/// Whether a quality write that sent `wrote` for `source` is done: the phone's quality is still
/// that one. One set here while it was on its way (its own write already waiting, so none was
/// queued for it) is not, and is written again. Run with [`Phone::quality_lock`] held.
fn quality_done(p: &Phone, source: &str, wrote: &Option<String>) -> bool {
    quality_of(p, source) == *wrote
}

/// Takes the person's prefs.json when it is newer than what the phone last took or wrote: the
/// streaming quality set on another device applies here too.
async fn take_prefs(acct: &Account, p: &Phone) -> Result<bool, String> {
    let Some(prefs) = acct
        .hs
        .read_prefs(&acct.session)
        .await
        .map_err(|e| e.to_string())?
    else {
        return Ok(false);
    };
    took_prefs(p, &prefs)
}

/// `prefs` (the person's prefs.json) taken when newer than what the phone last took or wrote,
/// and only then noted as taken: a quality the phone couldn't save is an error, and taken again
/// next time.
fn took_prefs(p: &Phone, prefs: &Value) -> Result<bool, String> {
    let applied_at = apply_if_newer(p, prefs)?;
    let need_smart = load(p).map(|l| !l.smart_synced).unwrap_or(false);
    if applied_at.is_none() && !need_smart {
        return Ok(false);
    }
    let mut merged = false;
    change(p, |l| {
        if let Some(at) = applied_at {
            l.prefs_at = at;
        }
        if applied_at.is_some() || !l.smart_synced {
            let pending_ids: HashSet<String> = l
                .pending
                .iter()
                .filter_map(|op| match op {
                    Pending::Smart { id: Some(id), .. } => Some(id.clone()),
                    _ => None,
                })
                .collect();
            let _ = merge_smart_map(l, prefs, &pending_ids);
            l.smart_synced = true;
            merged = true;
        }
    })
    .map_err(|e| e.to_string())?;
    Ok(applied_at.is_some() || merged)
}

/// The qualities in `prefs` applied here when it is newer than what the phone last took or wrote
/// (`Some`: its `updated_at`). An error when what the phone keeps can't be read or the qualities
/// can't be saved: then nothing changed.
fn apply_if_newer(p: &Phone, prefs: &Value) -> Result<Option<u64>, String> {
    let at = prefs["updated_at"].as_u64().unwrap_or(0);
    // What waits to be written read, and the qualities applied, as one step: a quality set here
    // meanwhile is either waiting already (kept) or set after (wins)
    let _one = p.quality_lock.lock().unwrap_or_else(|e| e.into_inner());
    let l = load(p).map_err(|e| e.to_string())?;
    if at <= l.prefs_at {
        return Ok(None);
    }
    #[cfg(test)]
    tests::BETWEEN.with(|b| {
        if let Some(f) = b.borrow_mut().take() {
            f();
        }
    });
    apply_quality(p, &l, prefs)?;
    Ok(Some(at))
}

/// The qualities in `prefs` applied here, except a source's changed here and not written yet
/// (`l.pending`), in one save; an error, and nothing changed, when it can't be saved.
fn apply_quality(p: &Phone, l: &Local, prefs: &Value) -> Result<(), String> {
    let waiting = |source: &str| {
        l.pending
            .iter()
            .any(|op| matches!(op, Pending::Quality { source: s } if s == source))
    };
    let tidal = prefs["quality"]["tidal"]
        .as_str()
        .filter(|q| ["max", "high"].contains(q) && !waiting("tidal"));
    let qobuz = prefs["quality"]["qobuz"]
        .as_str()
        .filter(|q| ["max", "cd", "mp3"].contains(q) && !waiting("qobuz"));
    if tidal.is_none() && qobuz.is_none() {
        return Ok(());
    }
    p.store
        .change_if(|d| {
            if let Some(q) = tidal {
                pm_sources::tidal::full::update(d, |st| st.quality = q.into());
            }
            if let Some(q) = qobuz {
                super::qobuz::update_in(d, |st| st.quality = q.into());
            }
            Ok(true)
        })
        .map(|_| ())
        .map_err(|e| format!("the streaming quality set on another device can't be saved here: {e}"))
}

/// What the page is told when a quality set here couldn't be queued for the person's other
/// devices (it is set on the phone).
pub(crate) fn not_shared(e: std::io::Error) -> Response {
    super::err(
        axum::http::StatusCode::INTERNAL_SERVER_ERROR,
        &format!(
            "The quality is set on this phone, but this phone couldn't keep it for your other devices ({e}): set it again to share it"
        ),
    )
}

/// A source's quality changed on the phone: prefs.json gets it at the next sync. An error when the
/// phone couldn't keep that ([`not_shared`] says it to the page).
pub(crate) fn prefs_changed(p: &Phone, source: &str) -> std::io::Result<()> {
    let op = Pending::Quality {
        source: source.to_string(),
    };
    change(p, |l| {
        if !l.pending.contains(&op) {
            l.pending.push(op.clone());
        }
    })?;
    p.data_soon();
    Ok(())
}

/// What a data sync did.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Report {
    pub written: usize,
    pub left: usize,
    pub prefs_taken: bool,
    pub error: Option<String>,
}

/// The pending writes, in order (one that fails stops normal writes until the next sync, while
/// delete / Make-private ops continue), then collections, Bookmarks, prefs.json, and tags (`a9`).
pub async fn sync(p: &Phone, acct: &Account) -> Report {
    let mut r = write_pending(p, acct).await;
    // Can't be read: nothing more (write_pending said why)
    let Ok(known) = load(p).map(|l| l.known) else {
        return r;
    };
    sync_collections(p, acct).await;
    match acct.hs.read_v1_bookmarks_except(&acct.session, &known).await {
        Ok(list) => {
            // Not kept: read again next time
            let _ = change(p, |l| {
                // By file name, as the reader looks them up
                l.known = list
                    .iter()
                    .map(|(path, uri, at)| {
                        let file = path.rsplit('/').next().unwrap_or(path);
                        (file.to_string(), (uri.clone(), *at))
                    })
                    .collect();
                let mut b: BTreeMap<String, i64> = list.into_iter().map(|(_, uri, at)| (uri, at)).collect();
                for op in &l.pending {
                    if let Pending::Bookmark { url, on, at } = op {
                        if *on {
                            b.insert(url.clone(), *at);
                        } else {
                            b.remove(url);
                        }
                    }
                }
                l.bookmarks = b;
            });
        }
        Err(e) => tracing::warn!("phone mode: Bookmarks not read: {e}"),
    }
    match take_prefs(acct, p).await {
        Ok(t) => r.prefs_taken = t,
        Err(e) => tracing::warn!("phone mode: prefs.json not read: {e}"),
    }
    sync_tags(p, acct).await;
    r.left = load(p).map_or(0, |l| l.pending.len());
    p.set_sync_error(r.error.clone());
    r
}

fn apply_pending_tag_ops(l: &mut Local) {
    let ops = l.pending.clone();
    for op in &ops {
        if let Pending::Tag {
            id,
            uri,
            label,
            on,
            at,
            ..
        } = op
        {
            if *on {
                l.tags.insert(
                    id.clone(),
                    StoredTag {
                        uri: uri.clone(),
                        label: label.clone(),
                        created_at: *at,
                        synced: false,
                        path: None,
                    },
                );
            } else {
                l.tags.remove(id);
            }
        }
    }
}

async fn gather_known_posts(acct: &Account, l: &Local) -> HashSet<String> {
    use futures_util::StreamExt;
    let mut known_posts = HashSet::new();
    if let Some(z32) = owner_z32(&acct.pubky) {
        for c in l.playlists.values() {
            if c.visibility == "public" || c.pub_head.is_some() {
                known_posts.insert(format!("pubky://{z32}/pub/social/v1/posts/{}", c.id));
            }
        }
    }
    for u in l.bookmarks.keys() {
        if let Some(pu) = pm_pubky::schemas::post_uri(u) {
            known_posts.insert(pu);
        }
    }
    let followed: Vec<String> = l
        .following
        .iter()
        .filter(|(_, f)| f.on)
        .map(|(k, _)| k.clone())
        .collect();
    let mut stream = futures_util::stream::iter(followed)
        .map(|fz32| async move {
            let heads = acct
                .hs
                .v1_heads(
                    &fz32,
                    v1::Root::Pub,
                    v1::SOCIAL_NAMESPACE,
                    None,
                    ListBounds::SHARED,
                )
                .await
                .ok()
                .map(|(h, _)| h)
                .unwrap_or_default();
            (fz32, heads)
        })
        .buffer_unordered(8);
    while let Some((fz32, heads)) = stream.next().await {
        for pid in heads.keys() {
            known_posts.insert(format!("pubky://{fz32}/pub/social/v1/posts/{pid}"));
        }
    }
    known_posts
}

async fn sync_tags(p: &Phone, acct: &Account) {
    let Ok(initial) = load(p) else {
        return;
    };
    let known_posts = gather_known_posts(acct, &initial).await;
    let v1_listing = match acct
        .hs
        .list_tree(
            &acct.pubky,
            &v1::tags_dir(),
            Visibility::Public,
            None,
            ListBounds::OWNER,
        )
        .await
    {
        Ok(l) => l,
        Err(_) => return,
    };
    let v1_present: Option<HashSet<String>> = v1_listing.complete.then(|| {
        v1_listing
            .entries
            .iter()
            .filter_map(|path| v1::tag_id_of(path).map(str::to_string))
            .collect()
    });
    let mut candidates: Vec<(String, String, bool)> = Vec::new();
    for path in v1_listing.entries {
        if let Some(id) = v1::tag_id_of(&path) {
            candidates.push((id.to_string(), path, true));
        }
    }
    for dir in [pm_pubky::schemas::TAG_DIR, pm_pubky::schemas::LEGACY_TAG_DIR] {
        if let Ok(listing) = acct
            .hs
            .list_tree(&acct.pubky, dir, Visibility::Public, None, ListBounds::OWNER)
            .await
        {
            for path in listing.entries {
                let id = path.rsplit('/').next().unwrap_or(&path).to_string();
                if !id.is_empty() {
                    candidates.push((id, path, false));
                }
            }
        }
    }
    candidates.sort_by(|a, b| a.1.cmp(&b.1));

    let mut known: HashSet<String> = initial.tag_known.into_iter().collect();
    known.extend(initial.tags.keys().cloned());
    let cursor = initial.tag_sync_cursor.clone();
    let todo: Vec<(String, String, bool)> = candidates
        .into_iter()
        .filter(|(id, path, _)| !known.contains(id) && cursor.as_deref().is_none_or(|c| path.as_str() > c))
        .collect();

    const TAG_SYNC_BATCH: usize = 16;
    let total = todo.len();
    let mut incomplete = false;
    let mut offset = 0usize;
    while offset < total {
        let end = (offset + TAG_SYNC_BATCH).min(total);
        let chunk = &todo[offset..end];
        let v1_by_path: HashMap<String, bool> = chunk.iter().map(|(_, p, v)| (p.clone(), *v)).collect();
        let batch_paths: Vec<String> = chunk.iter().map(|(_, p, _)| p.clone()).collect();
        let last_path = chunk.last().map(|(_, p, _)| p.clone());
        let (files, too_large, first_err) =
            pm_pubky::homeserver::fetch_partial_tags_with(batch_paths, |path| async move {
                acct.hs
                    .get_bytes(&acct.pubky, &path, Visibility::Public, None)
                    .await
            })
            .await;
        if first_err.is_some() {
            incomplete = true;
        }
        let mut added_tags = Vec::new();
        let mut not_music = Vec::new();
        for p_tl in too_large {
            let is_v1 = v1_by_path.get(&p_tl).copied().unwrap_or(false);
            let id = if is_v1 {
                v1::tag_id_of(&p_tl).map(str::to_string)
            } else {
                p_tl.rsplit('/').next().map(str::to_string)
            };
            if let Some(id) = id {
                not_music.push(id);
            }
        }
        for (path, bytes) in files {
            let is_v1 = v1_by_path.get(&path).copied().unwrap_or(false);
            if is_v1 {
                match v1::classify_node_tag_known(&path, &bytes, &known_posts) {
                    Some(v1::KnownTagOutcome::Music(id, t)) => {
                        added_tags.push((id, path, t.uri, t.label, t.created_at, true))
                    }
                    Some(v1::KnownTagOutcome::SkippedPost { .. }) => {}
                    Some(v1::KnownTagOutcome::Other(id)) => not_music.push(id),
                    None => {
                        if let Some(id) = v1::tag_id_of(&path) {
                            not_music.push(id.to_string());
                        }
                    }
                }
            } else {
                let id = path.rsplit('/').next().unwrap_or(&path).to_string();
                if let Some((uri, label, created_at)) = v1::parse_legacy_music_tag(&bytes) {
                    added_tags.push((id, path, uri, label, created_at, false));
                } else {
                    not_music.push(id);
                }
            }
        }
        let is_last = end == total;
        let _ = change(p, |l| {
            for id in not_music {
                l.tag_known.insert(id);
            }
            for (id, path, uri, label, created_at, from_v1) in added_tags {
                l.tag_known.remove(&id);
                if from_v1 {
                    l.tag_remote.insert(id.clone());
                }
                let entry = l.tags.entry(id).or_insert(StoredTag {
                    uri,
                    label,
                    created_at,
                    synced: true,
                    path: Some(path.clone()),
                });
                if entry.path.is_none() {
                    entry.path = Some(path);
                }
            }
            l.tag_sync_cursor = if is_last { None } else { last_path };
            apply_pending_tag_ops(l);
        });
        offset = end;
    }

    let _ = todo.len();
    let _ = change(p, |l| {
        if !incomplete {
            l.tag_sync_cursor = None;
        }
        if !incomplete && cursor.is_none() {
            if let Some(present) = &v1_present {
                let pending_ids: HashSet<String> = l
                    .pending
                    .iter()
                    .filter_map(|op| match op {
                        Pending::Tag { id, .. } => Some(id.clone()),
                        _ => None,
                    })
                    .collect();
                let synced_v1 = l
                    .tags
                    .values()
                    .filter(|t| {
                        t.synced
                            && t.path
                                .as_deref()
                                .is_some_and(|p| p.starts_with("/pub/social/v1/tags/"))
                    })
                    .count();
                if present.is_empty() && synced_v1 > 0 {
                    tracing::warn!(
                        synced_v1,
                        "phone mode: remote tag listing empty while holding synced tags; keeping local copies"
                    );
                } else {
                    for id in present {
                        l.tag_remote.insert(id.clone());
                    }
                    l.tag_remote.retain(|id| present.contains(id));
                    l.tags.retain(|id, t| {
                        if !t.synced || pending_ids.contains(id) {
                            return true;
                        }
                        if t.path
                            .as_deref()
                            .is_some_and(|p| p.starts_with("/pub/social/v1/tags/"))
                        {
                            return present.contains(id);
                        }
                        true
                    });
                }
            }
        }
        apply_pending_tag_ops(l);
    });
}

async fn sync_collections(p: &Phone, acct: &Account) {
    let Ok((priv_heads, priv_deleted, priv_complete)) = acct
        .hs
        .v1_heads_with_deleted(
            &acct.pubky,
            v1::Root::Priv,
            v1::SOCIAL_NAMESPACE,
            Some(&acct.session),
            ListBounds::OWNER,
        )
        .await
    else {
        return;
    };
    let pub_state = acct
        .hs
        .v1_heads(
            &acct.pubky,
            v1::Root::Pub,
            v1::SOCIAL_NAMESPACE,
            None,
            ListBounds::OWNER,
        )
        .await
        .ok();
    let existing = load(p).ok().map(|l| l.playlists).unwrap_or_default();
    for id in &priv_deleted {
        let has_stray_pub = pub_state.as_ref().is_some_and(|(ph, _)| ph.contains_key(id));
        if has_stray_pub {
            let _ = delete_collection_dir(acct, v1::Root::Pub, Visibility::Public, false, id).await;
        }
        if priv_heads.contains_key(id) {
            let _ = delete_collection_dir(acct, v1::Root::Priv, Visibility::Private, true, id).await;
        }
    }
    let mut fetched = Vec::new();
    let mut vis_updates: Vec<(String, Option<String>)> = Vec::new();
    let priv_ids: HashSet<String> = priv_heads
        .keys()
        .filter(|id| !priv_deleted.contains(*id))
        .cloned()
        .collect();
    for (id, head) in priv_heads {
        if priv_deleted.contains(&id) {
            continue;
        }
        let remote_pub = match &pub_state {
            Some((ph, true)) => Some(ph.get(&id).map(|h| h.edit_id.clone())),
            Some((ph, false)) => ph.get(&id).map(|h| Some(h.edit_id.clone())),
            None => None,
        };
        let same_priv = existing
            .get(&id)
            .is_some_and(|c| c.priv_head.as_deref() == Some(head.edit_id.as_str()));
        let same_pub = match &remote_pub {
            Some(rp) => existing.get(&id).is_some_and(|c| &c.pub_head == rp),
            None => true,
        };
        if same_priv && same_pub {
            continue;
        }
        if same_priv {
            if let Some(rp) = remote_pub {
                vis_updates.push((id, rp));
            }
            continue;
        }
        let Ok(bytes) = acct
            .hs
            .get_bytes(&acct.pubky, &head.path, Visibility::Private, Some(&acct.session))
            .await
        else {
            continue;
        };
        let Some(pl) = v1::read_own_playlist(&bytes, &id, &head.edit_id) else {
            continue;
        };
        let pub_h = remote_pub.unwrap_or_else(|| existing.get(&id).and_then(|c| c.pub_head.clone()));
        fetched.push(StoredCollection {
            id,
            base: Some(pl.clone()),
            playlist: pl,
            visibility: if pub_h.is_some() {
                "public".into()
            } else {
                "private".into()
            },
            synced: true,
            priv_head: Some(head.edit_id),
            pub_head: pub_h,
        });
    }
    let has_missing_unmarked = priv_complete
        && existing.iter().any(|(id, c)| {
            (c.synced || c.priv_head.is_some()) && !priv_ids.contains(id) && !priv_deleted.contains(id)
        });
    let has_deleted_local = !priv_deleted.is_empty() && existing.keys().any(|id| priv_deleted.contains(id));
    if fetched.is_empty() && vis_updates.is_empty() && !has_missing_unmarked && !has_deleted_local {
        return;
    }
    let mut requeued_missing = false;
    let at = pm_pubky::ids::now_micros();
    let _ = change(p, |l| {
        for del_id in &priv_deleted {
            l.playlists.remove(del_id);
            l.pending
                .retain(|op| !matches!(op, Pending::Collection { id: x, .. } if x == del_id));
            let own_uri = own_collection_uri(p, del_id);
            queue_close_collection_tags(l, own_uri.as_deref(), at);
        }
        let pending_ids: HashSet<String> = l
            .pending
            .iter()
            .filter_map(|op| match op {
                Pending::Collection { id, .. } => Some(id.clone()),
                _ => None,
            })
            .collect();
        if priv_complete {
            let missing_ids: Vec<String> = l
                .playlists
                .iter()
                .filter(|(id, c)| {
                    (c.synced || c.priv_head.is_some())
                        && !priv_ids.contains(*id)
                        && !priv_deleted.contains(*id)
                        && !l.pending.iter().any(|op| {
                            matches!(
                                op,
                                Pending::Collection {
                                    id: x,
                                    kind: CollectionOp::Delete
                                } if x == *id
                            )
                        })
                })
                .map(|(id, _)| id.clone())
                .collect();
            for mid in missing_ids {
                if let Some(c) = l.playlists.get_mut(&mid) {
                    let was_pub = c.pub_head.is_some() || c.visibility == "public";
                    c.visibility = "private".into();
                    c.synced = false;
                    c.priv_head = None;
                    c.pub_head = None;
                    c.base = None;
                    if was_pub {
                        let own_uri = own_collection_uri(p, &mid);
                        queue_close_collection_tags(l, own_uri.as_deref(), at);
                    }
                    l.pending.retain(|op| {
                        !matches!(
                            op,
                            Pending::Collection {
                                id: x,
                                kind: CollectionOp::Visibility { public: true }
                            } if x == &mid
                        )
                    });
                    queue_collection_op(l, mid, CollectionOp::Save);
                    requeued_missing = true;
                }
            }
        }
        for (id, pub_h) in vis_updates {
            if !pending_ids.contains(&id) {
                if let Some(c) = l.playlists.get_mut(&id) {
                    c.visibility = if pub_h.is_some() {
                        "public".into()
                    } else {
                        "private".into()
                    };
                    c.pub_head = pub_h;
                }
            }
        }
        for sc in fetched {
            if !pending_ids.contains(&sc.id) && !priv_deleted.contains(&sc.id) {
                l.playlists.insert(sc.id.clone(), sc);
            }
        }
    });
    if requeued_missing {
        p.data_soon();
    }
}

fn is_delete_or_private(op: &Pending) -> bool {
    matches!(
        op,
        Pending::Tag {
            on: false,
            after: None,
            ..
        } | Pending::Bookmark { on: false, .. }
            | Pending::Collection {
                kind: CollectionOp::Delete | CollectionOp::Visibility { public: false },
                ..
            }
            | Pending::Follow { on: false, .. }
    )
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum ThingKey {
    Bookmark(String),
    Listen,
    Quality(String),
    Tag(String),
    Collection(String),
    Smart,
    Follow(String),
}

fn thing_key(op: &Pending) -> ThingKey {
    match op {
        Pending::Bookmark { url, .. } => ThingKey::Bookmark(url.clone()),
        Pending::Listen { .. } => ThingKey::Listen,
        Pending::Quality { source } => ThingKey::Quality(source.clone()),
        Pending::Tag { id, .. } => ThingKey::Tag(id.clone()),
        Pending::Collection { id, .. } => ThingKey::Collection(id.clone()),
        Pending::Smart { .. } => ThingKey::Smart,
        Pending::Follow { id, .. } => ThingKey::Follow(id.clone()),
    }
}

/// The waiting writes, in order; a failure holds back only the same thing (after three network,
/// timeout, or 5xx failures in a row the pass stops: the homeserver is away). Normal deletes and
/// Make-private still go out even while earlier writes are failing (`a7`).
pub async fn write_pending(p: &Phone, acct: &Account) -> Report {
    let mut r = Report::default();
    let mut history = None;
    let mut failed: HashSet<ThingKey> = HashSet::new();
    let mut away_streak = 0usize;
    let mut idx = 0usize;
    loop {
        let local_snap = match load(p) {
            Ok(l) => l,
            Err(e) => {
                tracing::warn!("phone mode: nothing is written to the homeserver: {e}");
                break;
            }
        };
        let Some(mut op) = local_snap.pending.get(idx).cloned() else {
            break;
        };
        let key = thing_key(&op);
        if !is_delete_or_private(&op) && failed.contains(&key) {
            idx += 1;
            continue;
        }
        if let Pending::Tag {
            on: false,
            after: Some(dep),
            ..
        } = &op
        {
            let dep_still_pending = local_snap
                .pending
                .iter()
                .any(|x| matches!(x, Pending::Tag { id, on: true, .. } if id == dep));
            if dep_still_pending {
                idx += 1;
                continue;
            }
        }
        // A listen gets its id now, its write time, kept should this try fail
        if let Pending::Listen { id: None, .. } = &op {
            let new = pm_pubky::ids::timestamp_id(pm_pubky::ids::now_micros());
            if change(p, |l| {
                if let Some(Pending::Listen { id, .. }) = l.pending.get_mut(idx) {
                    id.get_or_insert(new);
                }
            })
            .is_err()
            {
                break;
            }
            match load(p).ok().and_then(|l| l.pending.get(idx).cloned()) {
                Some(o) => op = o,
                None => break,
            }
        }
        if matches!(op, Pending::Listen { .. }) && history.is_none() {
            match read_history(acct).await {
                Ok(h) => {
                    away_streak = 0;
                    history = Some(h);
                }
                Err(e) => {
                    tracing::warn!("phone mode: a write waits for the homeserver: {e}");
                    if r.error.is_none() {
                        r.error = Some(e);
                    }
                    failed.insert(key);
                    away_streak += 1;
                    if away_streak >= 3 {
                        break;
                    }
                    idx += 1;
                    continue;
                }
            }
        }
        let wrote = match &op {
            Pending::Quality { source } => write_prefs(acct, p, source)
                .await
                .map(|q| (WriteOutcome::Done, Some(q)))
                .map_err(WriteFailure::permanent),
            _ => write(acct, p, &op, history.unwrap_or(History::Private))
                .await
                .map(|out| (out, None)),
        };
        match wrote {
            Ok((outcome, quality_wrote)) => {
                away_streak = 0;
                let _one = quality_wrote
                    .as_ref()
                    .map(|_| p.quality_lock.lock().unwrap_or_else(|e| e.into_inner()));
                let done = match (&op, &quality_wrote) {
                    (Pending::Quality { source }, Some(q)) => quality_done(p, source, q),
                    _ => outcome == WriteOutcome::Done,
                };
                match outcome {
                    WriteOutcome::AlreadyHandled => {
                        let still_same = load(p)
                            .ok()
                            .and_then(|l| l.pending.get(idx).cloned())
                            .is_some_and(|cur| cur == op);
                        if still_same {
                            idx += 1;
                        }
                    }
                    WriteOutcome::Done if done => {
                        let _ = change(p, |l| {
                            if let Some(pos) = l.pending.iter().position(|x| x == &op) {
                                l.pending.remove(pos);
                            }
                        });
                    }
                    _ => {
                        idx += 1;
                    }
                }
                r.written += 1;
            }
            Err(wf) => {
                tracing::warn!("phone mode: a write waits for the homeserver: {}", wf.message);
                if r.error.is_none() {
                    r.error = Some(wf.message);
                }
                failed.insert(key);
                idx += 1;
                if wf.away {
                    away_streak += 1;
                    if away_streak >= 3 {
                        break;
                    }
                } else {
                    away_streak = 0;
                }
            }
        }
    }
    r.left = load(p).map_or(0, |l| l.pending.len());
    p.set_sync_error(r.error.clone());
    r
}

#[cfg(test)]
mod tests {
    use super::*;

    thread_local! {
        /// Run by `apply_if_newer` between what it reads and what it applies (on this thread).
        pub(super) static BETWEEN: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = std::cell::RefCell::new(None);
    }

    #[test]
    fn a_quality_set_here_while_its_write_is_on_the_way_is_written_again() {
        let dir = tempfile::tempdir().unwrap();
        let p = Phone::open(super::super::Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: None,
            tidal: Default::default(),
        })
        .unwrap();
        pm_sources::tidal::full::update(p.store.as_ref(), |st| st.quality = "high".into());
        let wrote = quality_of(&p, "tidal");
        assert!(quality_done(&p, "tidal", &wrote), "written as it is");
        // Set to "max" while "high" was on its way: not done, written again
        pm_sources::tidal::full::update(p.store.as_ref(), |st| st.quality = "max".into());
        assert!(!quality_done(&p, "tidal", &wrote));
    }

    #[test]
    fn a_quality_set_here_while_a_sync_applies_another_devices_wins() {
        let dir = tempfile::tempdir().unwrap();
        let p = Phone::open(super::super::Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: None,
            tidal: Default::default(),
        })
        .unwrap();
        // Another device set "high"; the sync takes it while the person sets "max" here, just
        // after the sync read what waits to be written
        let prefs = json!({"version": 1, "updated_at": 10, "quality": {"tidal": "high"}});
        let p2 = p.clone();
        let (done, set) = std::sync::mpsc::channel();
        BETWEEN.with(|b| {
            *b.borrow_mut() = Some(Box::new(move || {
                std::thread::spawn(move || {
                    let u: super::super::tidal::Update =
                        serde_json::from_value(json!({"quality": "max"})).unwrap();
                    let r = tokio::runtime::Runtime::new()
                        .unwrap()
                        .block_on(super::super::tidal::put(axum::extract::State(p2), Json(u)));
                    let _ = done.send(r.status());
                });
                // (Set within this, unless it waits for the sync's step)
                let _ = set.recv_timeout(std::time::Duration::from_millis(500));
            }))
        });
        let taken = took_prefs(&p, &prefs);
        // The person's "max" stands, and it is what goes to their other devices
        let t0 = std::time::Instant::now();
        let queued = || {
            load(&p).unwrap().pending.contains(&Pending::Quality {
                source: "tidal".into(),
            })
        };
        // (The person's change ends once its write is queued)
        while !queued() && t0.elapsed().as_secs() < 5 {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert_eq!(taken, Ok(true));
        assert_eq!(pm_sources::tidal::full::load(p.store.as_ref()).quality, "max");
        assert!(load(&p).unwrap().pending.contains(&Pending::Quality {
            source: "tidal".into()
        }));
    }

    #[tokio::test]
    async fn a_change_on_the_page_wakes_only_the_writes() {
        let dir = tempfile::tempdir().unwrap();
        let p = Phone::open(super::super::Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: None,
            tidal: Default::default(),
        })
        .unwrap();
        let r = add(
            State(p.clone()),
            Json(Item {
                uri: Some("tidal:track:1".into()),
                track_id: None,
            }),
        )
        .await;
        assert_eq!(r.status(), axum::http::StatusCode::OK);
        let wait = std::time::Duration::from_millis(50);
        assert!(
            tokio::time::timeout(wait, p.data_now.notified()).await.is_ok(),
            "the write goes soon"
        );
        assert!(
            tokio::time::timeout(wait, p.sync_now.notified()).await.is_err(),
            "no vault pass for it"
        );
    }

    #[tokio::test]
    async fn what_the_phone_couldnt_keep_is_never_acknowledged() {
        let dir = tempfile::tempdir().unwrap();
        let p = Phone::open(super::super::Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: None,
            tidal: Default::default(),
        })
        .unwrap();
        // data.json can't be written now (a folder where it is written first)
        std::fs::create_dir(path(&p).with_extension("json.tmp")).unwrap();
        let item = || Item {
            uri: Some("tidal:track:1".into()),
            track_id: None,
        };
        let r = add(State(p.clone()), Json(item())).await;
        assert_eq!(r.status(), axum::http::StatusCode::INTERNAL_SERVER_ERROR);
        let r = remove(State(p.clone()), Query(item())).await;
        assert_eq!(r.status(), axum::http::StatusCode::INTERNAL_SERVER_ERROR);
        let r = played(
            State(p.clone()),
            Json(Played {
                uri: Some("tidal:track:1".into()),
                track_id: None,
                duration_ms: Some(1000),
            }),
        )
        .await;
        assert_eq!(r.status(), axum::http::StatusCode::INTERNAL_SERVER_ERROR);
        assert!(prefs_changed(&p, "tidal").is_err());
        // Nothing waits to be written, nothing woke the writes, and the page's list is as it was
        assert!(load(&p).unwrap().pending.is_empty());
        let wait = std::time::Duration::from_millis(50);
        assert!(tokio::time::timeout(wait, p.data_now.notified()).await.is_err());
        assert_eq!(body(bookmarks(State(p.clone())).await).await["uris"], json!([]));
    }

    async fn body(r: Response) -> Value {
        serde_json::from_slice(&axum::body::to_bytes(r.into_body(), usize::MAX).await.unwrap()).unwrap()
    }

    #[tokio::test]
    async fn what_the_phone_keeps_that_cant_be_read_stays_as_it_is() {
        let dir = tempfile::tempdir().unwrap();
        let p = Phone::open(super::super::Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: None,
            tidal: Default::default(),
        })
        .unwrap();
        // A Bookmark removed here waits to be written, then data.json is cut short (a power cut)
        change(&p, |l| {
            l.pending.push(Pending::Bookmark {
                url: "https://tidal.com/browse/track/1".into(),
                on: false,
                at: 5,
            })
        })
        .unwrap();
        let whole = std::fs::read(path(&p)).unwrap();
        let cut = &whole[..whole.len() / 2];
        std::fs::write(path(&p), cut).unwrap();
        assert!(load(&p).is_err());
        // A new Bookmark isn't kept over it (that would lose the one waiting): an error, the file
        // as it was; the Bookmarks are an error too, not an empty list
        let r = add(
            State(p.clone()),
            Json(Item {
                uri: Some("tidal:track:2".into()),
                track_id: None,
            }),
        )
        .await;
        assert_eq!(r.status(), axum::http::StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(std::fs::read(path(&p)).unwrap(), cut);
        let r = bookmarks(State(p.clone())).await;
        assert_eq!(r.status(), axum::http::StatusCode::INTERNAL_SERVER_ERROR);
        // The sync neither writes nor reads the person's data meanwhile (nothing replaces it)
        let s = super::super::stalled::homeserver().await;
        let acct = s.account();
        let r = tokio::time::timeout(std::time::Duration::from_secs(10), sync(&p, &acct))
            .await
            .expect("the sync ends without the homeserver");
        assert_eq!(r, Report::default());
        assert_eq!(s.taken.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert_eq!(std::fs::read(path(&p)).unwrap(), cut);
    }

    #[test]
    fn a_quality_from_another_device_that_cant_be_saved_is_taken_again() {
        let dir = tempfile::tempdir().unwrap();
        let p = Phone::open(super::super::Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: None,
            tidal: Default::default(),
        })
        .unwrap();
        let prefs = json!({"version": 1, "updated_at": 10, "quality": {"tidal": "high", "qobuz": "mp3"}});
        // The sign-ins file can't be replaced now
        let file = dir.path().join(super::super::store::FILE);
        let _ = std::fs::remove_file(&file);
        std::fs::create_dir(&file).unwrap();
        assert!(took_prefs(&p, &prefs).is_err());
        assert_eq!(load(&p).unwrap().prefs_at, 0, "not noted as taken");
        assert_ne!(pm_sources::tidal::full::load(p.store.as_ref()).quality, "high");
        // It can be again: taken, both at once
        std::fs::remove_dir(&file).unwrap();
        assert_eq!(took_prefs(&p, &prefs), Ok(true));
        assert_eq!(load(&p).unwrap().prefs_at, 10);
        assert_eq!(pm_sources::tidal::full::load(p.store.as_ref()).quality, "high");
        assert_eq!(super::super::qobuz::state(&p).quality, "mp3");
        assert_eq!(took_prefs(&p, &prefs), Ok(false), "once");
    }

    #[test]
    fn listens_go_where_the_person_keeps_them() {
        let with = |v: &str| json!({"version": 1, "settings": {"listens.history": v}});
        assert_eq!(history_of(Some(&with("off"))), History::Off);
        assert_eq!(history_of(Some(&with("public"))), History::Public);
        assert_eq!(history_of(Some(&with("private"))), History::Private);
        // No setting, or no settings copy: private, as on a node
        assert_eq!(history_of(Some(&json!({"settings": {}}))), History::Private);
        assert_eq!(history_of(None), History::Private);
    }

    #[test]
    fn songs_are_kept_by_their_canonical_link() {
        assert_eq!(
            canonical("tidal:track:12").unwrap().to_url(),
            canonical("https://tidal.com/browse/track/12").unwrap().to_url()
        );
        assert!(canonical("qobuz:track:5").is_ok());
        assert!(canonical("not a link").is_err());
    }

    #[test]
    fn pending_writes_keep_their_shape_on_disk() {
        let l = Local {
            bookmarks: [("https://tidal.com/browse/track/1".to_string(), 5)].into(),
            pending: vec![
                Pending::Bookmark {
                    url: "https://tidal.com/browse/track/1".into(),
                    on: true,
                    at: 5,
                },
                Pending::Listen {
                    url: "https://tidal.com/browse/track/1".into(),
                    service: Some("tidal".into()),
                    duration_ms: Some(1000),
                    at: 6,
                    id: None,
                },
                Pending::Quality {
                    source: "tidal".into(),
                },
            ],
            prefs_at: 3,
            known: Default::default(),
            tags: Default::default(),
            tag_known: Default::default(),
            tag_remote: Default::default(),
            tag_sync_cursor: None,
            playlists: Default::default(),
            smart: Default::default(),
            smart_deleted: Default::default(),
            smart_extra: Default::default(),
            smart_rev: 0,
            smart_synced: false,
            following: Default::default(),
            follow_aside: Default::default(),
        };
        let back: Local = serde_json::from_slice(&serde_json::to_vec(&l).unwrap()).unwrap();
        assert_eq!(back.pending, l.pending);
        assert_eq!(back.bookmarks, l.bookmarks);
    }

    #[test]
    fn remote_smart_collections_apply_unless_local_smart_pending() {
        let dir = tempfile::tempdir().unwrap();
        let p = Phone::open(super::super::Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: None,
            tidal: Default::default(),
        })
        .unwrap();
        let prefs = json!({
            "version": 1,
            "updated_at": 42,
            "smart_collections": {
                "0035WKVKQDHSM": {
                    "id": "0035WKVKQDHSM",
                    "name": "Remote Dub",
                    "rules": [],
                    "reach": "me",
                    "tags": ["dub"],
                    "match": "any"
                }
            }
        });
        assert_eq!(took_prefs(&p, &prefs), Ok(true));
        let l = load(&p).unwrap();
        assert_eq!(l.prefs_at, 42);
        assert!(l.smart.contains_key("0035WKVKQDHSM"));
        assert_eq!(l.smart["0035WKVKQDHSM"].name, "Remote Dub");

        // When Pending::Smart is waiting locally, a newer remote smart snapshot still preserves it
        change(&p, |l| queue_smart_op(l, "0035WKVKQDHSM".into(), 100)).unwrap();
        let newer = json!({
            "version": 1,
            "updated_at": 99,
            "smart_collections": {}
        });
        assert_eq!(took_prefs(&p, &newer), Ok(true));
        let l2 = load(&p).unwrap();
        assert_eq!(l2.prefs_at, 99);
        assert!(l2.smart.contains_key("0035WKVKQDHSM"));
    }
}
