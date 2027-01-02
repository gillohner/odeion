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
use pm_pubky::collections_util::merge_playlists;
use pm_pubky::homeserver::{ListBounds, NodeHomeserver};
use pm_pubky::{v1, MusicContent, Playlist, Visibility};
use pm_sources::SourceError;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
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
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pub_retry: bool,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub local_sources: std::collections::BTreeMap<String, String>,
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredSuggestedCredit {
    pub field: String,
    pub provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct StoredSuggested {
    pub uri: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mbid: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub isrcs: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artist_names: Vec<String>,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default)]
    pub genres: Vec<String>,
    #[serde(default)]
    pub credits: Vec<StoredSuggestedCredit>,
    pub status: String,
    #[serde(default)]
    pub fetched_at: i64,
    #[serde(default)]
    pub next_retry_at: i64,
}

pub use pm_pubky::smart_prefs::StoredSmart;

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
    /// Home or Discover row order/visibility changed here.
    Layout {
        rev: u64,
        #[serde(default)]
        home: bool,
        #[serde(default)]
        discover: bool,
    },
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LayoutPref {
    #[serde(default)]
    pub order: Vec<String>,
    #[serde(default)]
    pub hidden: Vec<String>,
}

pub(crate) fn check_layout(l: &LayoutPref) -> Result<(), &'static str> {
    let ok = |v: &Vec<String>| {
        v.len() <= 40
            && v.iter()
                .all(|x| x.len() <= 40 && x.bytes().all(|b| b.is_ascii_lowercase() || b == b'-'))
    };
    if !ok(&l.order) || !ok(&l.hidden) {
        return Err("a Home layout is a list of row ids");
    }
    Ok(())
}

/// Private local play history entry kept on the phone (`play-history.json`), never uploaded or
/// synced.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LocalPlay {
    pub key: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub track_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    pub played_at: i64,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub home_layout: Option<LayoutPref>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub discover_layout: Option<LayoutPref>,
    #[serde(default)]
    pub layout_rev: u64,
    /// The Bookmarks as last read, by file: only new files are read again.
    #[serde(default)]
    pub known: HashMap<String, (String, i64)>,
    #[serde(default)]
    pub tags: BTreeMap<String, StoredTag>,
    #[serde(default)]
    pub tag_known: HashSet<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub tag_known_posts: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "HashSet::is_empty")]
    pub tag_remote: HashSet<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag_sync_cursor: Option<String>,
    #[serde(default)]
    pub playlists: BTreeMap<String, StoredCollection>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub priv_not_collections: BTreeMap<String, String>,
    /// Canonical `pubky://<owner>/pub/social/v1/posts/<id>` URIs confirmed by a public
    /// fetch to be ordinary social posts rather than Odeion collections (even when bookmarked).
    #[serde(default, skip_serializing_if = "HashSet::is_empty")]
    pub not_collection_posts: HashSet<String>,
    /// Unix timestamp (seconds) until which `following()` skips re-fetching a cached
    /// `not_collection_posts` entry; missing or expired entries revalidate once.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub not_collection_post_until: BTreeMap<String, i64>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub home: Option<String>,
    #[serde(default)]
    pub suggested_cache: HashMap<String, StoredSuggested>,
    #[serde(default)]
    pub suggested_wanted: BTreeMap<String, (String, i64)>,
    #[serde(default)]
    pub suggested_enabled: Option<bool>,
    /// Private on-phone learning from tag picker takes/passes (never synced to Vault).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub tag_feedback: BTreeMap<String, pm_pubky::tag_ranking::AffinityStats>,
    /// Private on-phone dismissed suggested songs per collection id (never synced to Vault).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub song_suggestions_dismissed: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    pub suggested_cooldown_until: i64,
    /// The slow resolves of the day that began then.
    #[serde(default)]
    pub suggested_day_window: i64,
    #[serde(default)]
    pub suggested_day_used: u32,
    #[serde(default)]
    pub suggested_pinakes_base: Option<String>,
    #[serde(default)]
    pub ai_review_dismissed_tracks: Option<usize>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ai_review_not_this: Vec<String>,
    #[serde(default)]
    pub suggested_source_sig: Option<String>,
    #[serde(default)]
    pub suggested_catalogue_on: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggested_labels_check: Option<pm_pubky::pinakes::LabelsCheck>,
    /// The ISRCs of TIDAL and Qobuz songs, by canonical link (`song_ids`).
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub suggested_song_isrc: HashMap<String, super::song_ids::SongIsrc>,
    /// What MusicBrainz has under an ISRC (`song_ids`).
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub suggested_isrc_ids: HashMap<String, super::song_ids::IsrcIds>,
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
    let (key, id) = pm_pubky::schemas::post_key_and_id(uri)?;
    (key == z32).then_some(id)
}

fn own_collection_id(p: &Phone, uri: &str) -> Option<String> {
    let cid = own_post_id(p, uri)?;
    let canonical = pm_pubky::schemas::post_uri(uri)?;
    canonical.contains("/pub/social/v1/posts/").then_some(cid)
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
    l.pending
        .retain(|op| !matches!(op, Pending::Tag { id: x, .. } if x == &id));
    for op in &mut l.pending {
        if let Pending::Tag {
            after: a_opt @ Some(_),
            ..
        } = op
        {
            if a_opt.as_deref() == Some(id.as_str()) {
                *a_opt = after.clone();
            }
        }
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

pub(crate) fn queue_close_collection_tags(l: &mut Local, own_uri: Option<&str>, at: i64) -> bool {
    let Some(uri) = own_uri else {
        return false;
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
    let queued = !to_close.is_empty();
    for (id, u, label) in to_close {
        queue_tag_op(l, id, u, label, false, at, None);
    }
    queued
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

static DISCOVERY_OVERRIDE: OnceLock<Arc<pm_pubky::Discovery>> = OnceLock::new();

#[cfg(test)]
tokio::task_local! {
    pub(crate) static TEST_DISCOVERY: Arc<pm_pubky::Discovery>;
}

#[doc(hidden)]
pub fn set_discovery_urls_for_test(nexus_base: &str, pinakes_base: &str) {
    let cfg = pm_pubky::PmPubkyConfig {
        user_agent_contact: "Odeion app (test)".into(),
        nexus_base: nexus_base.into(),
        pinakes_base: pinakes_base.into(),
        ..Default::default()
    };
    if let (Ok(pinakes), Ok(nexus)) = (
        pm_pubky::PinakesClient::new(&cfg),
        pm_pubky::NexusClient::new(&cfg),
    ) {
        let _ = DISCOVERY_OVERRIDE.set(Arc::new(pm_pubky::Discovery::new(pinakes, nexus)));
    }
}

/// The services phone mode asks: the default ones.
pub(crate) fn pubky_config() -> pm_pubky::PmPubkyConfig {
    pm_pubky::PmPubkyConfig {
        user_agent_contact: "Odeion app".into(),
        ..Default::default()
    }
}

#[cfg(any(test, feature = "test-hooks"))]
pub(crate) fn has_discovery_override() -> bool {
    #[cfg(test)]
    if TEST_DISCOVERY.try_with(|_| ()).is_ok() {
        return true;
    }
    DISCOVERY_OVERRIDE.get().is_some()
}

pub(crate) fn discovery() -> Option<Arc<pm_pubky::Discovery>> {
    #[cfg(test)]
    if let Ok(d) = TEST_DISCOVERY.try_with(|d| d.clone()) {
        return Some(d);
    }
    if let Some(d) = DISCOVERY_OVERRIDE.get() {
        return Some(d.clone());
    }
    #[cfg(test)]
    {
        None
    }
    #[cfg(not(test))]
    {
        static D: OnceLock<Option<Arc<pm_pubky::Discovery>>> = OnceLock::new();
        D.get_or_init(|| {
            let cfg = pubky_config();
            let agent = pm_sources::lyrics::phone_user_agent();
            let pinakes = pm_pubky::PinakesClient::with_user_agent(&cfg.pinakes_base, &agent).ok()?;
            let nexus = pm_pubky::NexusClient::new(&cfg).ok()?;
            Some(Arc::new(pm_pubky::Discovery::new(pinakes, nexus)))
        })
        .clone()
    }
}

pub(crate) fn homeserver() -> Option<&'static NodeHomeserver> {
    static HS: OnceLock<Option<NodeHomeserver>> = OnceLock::new();
    HS.get_or_init(|| NodeHomeserver::new(pm_pubky::Network::Mainnet).ok())
        .as_ref()
}

fn play_history_path(phone: &Phone) -> PathBuf {
    phone.dir().join("play-history.json")
}

/// Private local play history (`phone/<pubky>/play-history.json`, never synced). A file that
/// can't be read is left untouched and never treated as empty.
pub(crate) fn load_play_history(phone: &Phone) -> std::io::Result<Vec<LocalPlay>> {
    let p = play_history_path(phone);
    match std::fs::read(&p) {
        Ok(b) => serde_json::from_slice(&b)
            .map_err(|e| std::io::Error::other(format!("play history can't be read ({e})"))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e),
    }
}

fn record_local_play(phone: &Phone, entry: LocalPlay) -> std::io::Result<()> {
    use std::io::Write;
    let _g = phone.data_lock.lock().unwrap_or_else(|e| e.into_inner());
    let mut items = load_play_history(phone)?;
    items.retain(|x| x.key != entry.key);
    items.insert(0, entry);
    items.truncate(100);
    let p = play_history_path(phone);
    let tmp = p.with_extension("json.tmp");
    let b = serde_json::to_vec(&items).map_err(std::io::Error::other)?;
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
pub(crate) fn canonical(uri: &str) -> Result<pm_model::MusicUri, SourceError> {
    let trimmed = uri.trim();
    // A queue URI (`tidal:track:1`, `archive:track:<tok>`) maps to its canonical service page
    let link = pm_sources::pages::page_of_queue_uri(trimmed)
        .or_else(|| super::item::song_page(trimmed))
        .unwrap_or_else(|| trimmed.to_string());
    pm_model::MusicUri::parse(&link).map_err(|e| SourceError::bad_request(format!("{uri}: {e}")))
}

/// Maps internal queue URIs (`archive:track:<tok>`, `jamendo:track:<id>`, etc.) to their
/// canonical web URL before `parse_item_uris`, leaving external URLs untouched so web links and
/// Pubky post links work alongside queue URIs.
pub(crate) fn normalize_collection_uri(uri: &str) -> String {
    let trimmed = uri.trim();
    if pm_sources::pages::page_of_queue_uri(trimmed).is_some() || super::item::song_page(trimmed).is_some() {
        if let Ok(mu) = canonical(trimmed) {
            return mu.to_url();
        }
    }
    trimmed.to_string()
}

#[derive(Default, Deserialize)]
pub(crate) struct Item {
    uri: Option<String>,
    track_id: Option<i64>,
    #[serde(default)]
    verbatim: bool,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    artist: Option<String>,
    #[serde(default)]
    image: Option<String>,
    #[serde(default)]
    site: Option<String>,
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

/// Normalize MusicBrainz, ISRC, and Pubky post URIs to their canonical form so legacy stored
/// bookmark keys match current canonical song URIs (`Song::canonical` and `pubky://`).
pub(crate) fn bookmark_key(raw: &str) -> Cow<'_, str> {
    if let Ok(uri) = pm_model::MusicUri::parse(raw) {
        return Cow::Owned(uri.to_url());
    }
    if let Some(post) = pm_pubky::schemas::post_uri(raw) {
        return Cow::Owned(post);
    }
    Cow::Borrowed(raw)
}

/// Canonical URL from `it` accepting both canonical music links and `pubky://.../posts/...` links.
fn bookmark_url(p: &Phone, it: &Item) -> Result<String, SourceError> {
    if let Some(u) = it.uri.as_deref().and_then(pm_pubky::schemas::post_uri) {
        return Ok(u);
    }
    uri_of(p, it).and_then(|u| canonical(&u)).map(|u| u.to_url())
}

/// Collapse bookmark entries by [`bookmark_key`], keeping the newest timestamp per canonical key.
fn fold_bookmarks(entries: impl IntoIterator<Item = (String, i64)>) -> BTreeMap<String, i64> {
    let mut normalized: BTreeMap<String, i64> = BTreeMap::new();
    for (raw, at) in entries {
        let key = bookmark_key(&raw).into_owned();
        normalized
            .entry(key)
            .and_modify(|cur| *cur = (*cur).max(at))
            .or_insert(at);
    }
    normalized
}

#[derive(Debug, Default, Deserialize)]
pub(crate) struct BookmarksQuery {
    #[serde(default)]
    merge: Option<String>,
}

fn unique_local_song_match<'a>(
    p: &Phone,
    local: super::song_ids::LocalSnapshot<'_>,
    song_entries: &'a [(super::songs::Song, pm_pubky::song_identity::SongKeys)],
    uri: &str,
    uri_keys: &pm_pubky::song_identity::SongKeys,
) -> Option<&'a (super::songs::Song, pm_pubky::song_identity::SongKeys)> {
    if song_entries.is_empty() || super::song_ids::is_ambiguous_isrc_uri(p, local, uri) {
        return None;
    }
    let mut matched: Option<&(super::songs::Song, pm_pubky::song_identity::SongKeys)> = None;
    for entry in song_entries {
        if super::song_ids::song_keys_match_uri_keys(p, local, &entry.0, &entry.1, uri, uri_keys) {
            if matched.is_some() {
                return None;
            }
            matched = Some(entry);
        }
    }
    matched
}

/// `GET /v1/favourites` (and `/v1/bookmarks`): the Bookmarks (the node's shape; on a phone they
/// are links, no library, plus `track:<id>` aliases in `uris` for local songs matching any
/// normalized bookmark). With `?merge=1`, merges duplicates by exact identity and play order in
/// `other` while returning every bookmarked URI in `uris`.
pub(crate) async fn bookmarks(State(p): State<Arc<Phone>>, Query(q): Query<BookmarksQuery>) -> Response {
    let merge = matches!(q.merge.as_deref(), Some("1" | "true"));
    let l = match load(&p) {
        Ok(l) => l,
        Err(e) => return super::err(axum::http::StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let normalized = fold_bookmarks(l.bookmarks.iter().map(|(k, v)| (k.clone(), *v)));
    let mut urls: Vec<(String, i64)> = normalized.into_iter().collect();
    urls.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let mut posts: Vec<String> = Vec::new();
    let mut raw_other: Vec<String> = Vec::new();
    let mut all: Vec<String> = Vec::with_capacity(urls.len());
    for (u, _) in urls {
        all.push(u.clone());
        if pm_pubky::schemas::post_uri(&u).is_some() {
            posts.push(u);
        } else {
            raw_other.push(u);
        }
    }
    let all_songs = p.songs.list();
    let mut seen_all: HashSet<String> = all.iter().cloned().collect();
    for id in super::songs::favourite_ids(&all_songs, &l.bookmarks) {
        let tid = format!("track:{id}");
        if seen_all.insert(tid.clone()) {
            all.push(tid);
        }
    }
    let sched_uris: Vec<String> = raw_other
        .iter()
        .filter(|u| u.starts_with("http"))
        .cloned()
        .collect();
    let identity_pending = super::song_ids::schedule_links(&p, sched_uris, false)
        | super::song_ids::schedule_song_probes(&p, all_songs.clone());

    let local_snap = super::song_ids::LocalSnapshot::Ready(&l);
    let song_entries: Vec<(super::songs::Song, pm_pubky::song_identity::SongKeys)> = all_songs
        .into_iter()
        .map(|s| {
            let sk = super::song_ids::keys_for_song(&p, &s);
            (s, sk)
        })
        .collect();
    let mut raw_keys: std::collections::HashMap<String, pm_pubky::song_identity::SongKeys> =
        std::collections::HashMap::with_capacity(raw_other.len());
    let mut track_aliases: BTreeMap<i64, Vec<String>> = BTreeMap::new();
    let mut track_matched: HashSet<String> = HashSet::new();
    for u in &raw_other {
        let keys = super::song_ids::keys_for_uri(&p, local_snap, u, None);
        if let Some((s, _)) = unique_local_song_match(&p, local_snap, &song_entries, u, &keys) {
            track_matched.insert(u.clone());
            track_aliases.entry(s.id).or_default().push(u.clone());
            let tid = format!("track:{}", s.id);
            if seen_all.insert(tid.clone()) {
                all.push(tid);
            }
        }
        raw_keys.insert(u.clone(), keys);
    }

    let mut other: Vec<String> = Vec::new();
    let mut groups: std::collections::BTreeMap<String, Vec<String>> = Default::default();
    if merge {
        let active = p.active_sources();
        let order = super::stored_play_order(p.store.as_ref());
        let mut grouper: pm_pubky::song_identity::IdentityGrouper<Vec<String>> =
            pm_pubky::song_identity::IdentityGrouper::new();
        for u in raw_other {
            let mut keys = raw_keys
                .get(&u)
                .cloned()
                .unwrap_or_else(|| super::song_ids::keys_for_uri(&p, local_snap, &u, None));
            if let Some((_s, sk)) = unique_local_song_match(&p, local_snap, &song_entries, &u, &keys) {
                if keys.recording.is_none() {
                    if let Some(rec) = sk.recording.as_deref() {
                        keys.set_unambiguous_recordings(&[rec]);
                    }
                }
                for isrc in &sk.isrcs {
                    if !p.isrc_cache.is_ambiguous_isrc_in(local_snap, isrc) {
                        keys.add_isrc(isrc);
                    }
                }
            }
            keys.isrcs
                .retain(|i| !p.isrc_cache.is_ambiguous_isrc_in(local_snap, i));
            grouper.insert_with(&keys, vec![u], |kept, inc| {
                for x in inc {
                    if !kept.contains(&x) {
                        kept.push(x);
                    }
                }
            });
        }

        let mb_subrank = |u: &str| match pm_model::MusicUri::parse(u.trim()) {
            Ok(pm_model::MusicUri::Recording { .. }) => 0usize,
            Ok(pm_model::MusicUri::Isrc { .. }) => 1usize,
            _ => 2usize,
        };
        let rank_url = |u: &str| -> (usize, usize) {
            if track_matched.contains(u) {
                return (0, mb_subrank(u));
            }
            if let Some((svc, _, _)) = super::item::service_item_of_url(u) {
                let pos = order.iter().position(|o| o == svc).unwrap_or(usize::MAX);
                if active.has(svc) {
                    return (0, pos.saturating_add(3));
                }
                return (2, pos);
            }
            match mb_subrank(u) {
                0 => (1, 0),
                1 if !super::song_ids::is_ambiguous_isrc_uri(&p, local_snap, u) => (1, 1),
                1 => (3, 0),
                _ => (3, usize::MAX),
            }
        };
        for mut g in grouper.finish() {
            let mut ranked = g.clone();
            ranked.sort_by_key(|u| rank_url(u));
            let winner = ranked.into_iter().next().unwrap_or_default();
            if winner.is_empty() {
                continue;
            }
            if g.len() > 1 {
                g.sort();
                g.dedup();
                groups.insert(winner.clone(), g);
            }
            other.push(winner);
        }
        for (tid, mut aliases) in track_aliases {
            aliases.sort();
            aliases.dedup();
            if !aliases.is_empty() {
                groups.insert(format!("track:{tid}"), aliases);
            }
        }
    } else {
        other = raw_other;
    }

    let mut body = json!({
        "tracks": [],
        "albums": [],
        "artists": [],
        "posts": posts,
        "other": other,
        "uris": all,
    });
    if !groups.is_empty() {
        body["groups"] = json!(groups);
    }
    if identity_pending {
        body["identity_pending"] = json!(true);
    }
    Json(body).into_response()
}

async fn bookmark(p: &Arc<Phone>, it: &Item, on: bool) -> Response {
    if !on {
        if let Some(tid) = it.track_id {
            let Some(song) = p.songs.get(tid) else {
                return super::source_err(SourceError::not_found(format!("song {tid}")));
            };
            let all_songs = p.songs.list();
            let song_entries: Vec<(super::songs::Song, pm_pubky::song_identity::SongKeys)> = all_songs
                .into_iter()
                .map(|s| {
                    let sk = super::song_ids::keys_for_song(p, &s);
                    (s, sk)
                })
                .collect();
            let at = pm_pubky::ids::now_micros();
            let can_key = song.canonical.as_deref().map(|c| bookmark_key(c).into_owned());
            let kept = change(p, |l| {
                let snap = super::song_ids::LocalSnapshot::Ready(l);
                let matches_song = |k: &str| {
                    if can_key
                        .as_deref()
                        .is_some_and(|ck| bookmark_key(k).as_ref() == ck)
                    {
                        return true;
                    }
                    let uk = super::song_ids::keys_for_uri(p, snap, k, None);
                    unique_local_song_match(p, snap, &song_entries, k, &uk).is_some_and(|(s, _)| s.id == tid)
                };
                let mut del_urls: BTreeSet<String> =
                    l.bookmarks.keys().filter(|k| matches_song(k)).cloned().collect();
                for (k, _) in l.known.values() {
                    if matches_song(k) {
                        del_urls.insert(k.clone());
                    }
                }
                for op in &l.pending {
                    if let Pending::Bookmark { url: k, .. } = op {
                        if matches_song(k) {
                            del_urls.insert(k.clone());
                        }
                    }
                }
                for k in &del_urls {
                    l.bookmarks.remove(k);
                }
                let del_canons: HashSet<String> =
                    del_urls.iter().map(|k| bookmark_key(k).into_owned()).collect();
                l.pending.retain(|op| {
                    !matches!(op, Pending::Bookmark { url: u, .. } if del_canons.contains(bookmark_key(u).as_ref()))
                });
                let mut seen_paths: HashSet<Option<String>> = HashSet::new();
                if let Some(ref cu) = song.canonical {
                    seen_paths.insert(v1::bookmark_path(cu).ok());
                    l.pending.push(Pending::Bookmark {
                        url: cu.clone(),
                        on: false,
                        at,
                    });
                }
                for alias in del_urls {
                    if song.canonical.as_deref() == Some(alias.as_str()) {
                        continue;
                    }
                    if let Ok(path) = v1::bookmark_path(&alias) {
                        if seen_paths.insert(Some(path)) {
                            l.pending.push(Pending::Bookmark {
                                url: alias,
                                on: false,
                                at,
                            });
                        }
                    }
                }
            });
            if let Err(e) = kept {
                return not_kept(e);
            }
            p.data_soon();
            let resp_uri = song.canonical.unwrap_or_else(|| format!("track:{tid}"));
            return Json(json!({ "uri": resp_uri, "favourite": false, "pending": true })).into_response();
        }
    }
    let raw_url = match bookmark_url(p, it) {
        Ok(u) => u,
        Err(e) => return super::source_err(e),
    };
    let url =
        if on && !it.verbatim && it.track_id.is_none() && pm_pubky::schemas::post_uri(&raw_url).is_none() {
            super::song_ids::resolve_save_target(p, &raw_url).await.url
        } else {
            raw_url
        };
    let at = pm_pubky::ids::now_micros();
    let mut need_suggested = false;
    let canon = bookmark_key(&url).into_owned();
    let kept = change(p, |l| {
        if on {
            let aliases: Vec<String> = l
                .bookmarks
                .keys()
                .filter(|k| *k != &url && bookmark_key(k).as_ref() == canon)
                .cloned()
                .collect();
            for alias in aliases {
                l.bookmarks.remove(&alias);
            }
            l.bookmarks.insert(url.clone(), at);
            if let Some(post) = pm_pubky::schemas::post_uri(&url) {
                l.not_collection_post_until.remove(&post);
            }
            l.pending.retain(
                |op| !matches!(op, Pending::Bookmark { url: u, .. } if bookmark_key(u).as_ref() == canon),
            );
            l.pending.push(Pending::Bookmark {
                url: url.clone(),
                on: true,
                at,
            });
            need_suggested = super::suggested::record_wanted_in_local(l, &url, "track");
        } else {
            let mut del_urls: BTreeSet<String> = l
                .bookmarks
                .keys()
                .filter(|k| *k == &url || bookmark_key(k).as_ref() == canon)
                .cloned()
                .collect();
            for (k, _) in l.known.values() {
                if k == &url || bookmark_key(k).as_ref() == canon {
                    del_urls.insert(k.clone());
                }
            }
            for op in &l.pending {
                if let Pending::Bookmark { url: k, .. } = op {
                    if k == &url || bookmark_key(k).as_ref() == canon {
                        del_urls.insert(k.clone());
                    }
                }
            }
            for k in &del_urls {
                l.bookmarks.remove(k);
            }
            l.pending.retain(
                |op| !matches!(op, Pending::Bookmark { url: u, .. } if bookmark_key(u).as_ref() == canon),
            );
            l.pending.push(Pending::Bookmark {
                url: url.clone(),
                on: false,
                at,
            });
            let canon_path = v1::bookmark_path(&url).ok();
            let mut seen_paths: HashSet<Option<String>> = HashSet::from([canon_path]);
            for alias in del_urls {
                if alias == url {
                    continue;
                }
                if let Ok(path) = v1::bookmark_path(&alias) {
                    if seen_paths.insert(Some(path)) {
                        l.pending.push(Pending::Bookmark {
                            url: alias,
                            on: false,
                            at,
                        });
                    }
                }
            }
        }
    });
    if let Err(e) = kept {
        return not_kept(e);
    }
    if on {
        p.names
            .remember_hint(
                &url,
                it.title.as_deref(),
                it.artist.clone(),
                it.image.clone(),
                it.site.clone(),
            )
            .await;
    }
    p.data_soon();
    if need_suggested {
        super::suggested::spawn_if_idle(p);
    }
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

#[derive(Default, Deserialize)]
pub(crate) struct Played {
    uri: Option<String>,
    track_id: Option<i64>,
    duration_ms: Option<u64>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    artist: Option<String>,
    #[serde(default)]
    album: Option<String>,
    #[serde(default)]
    image: Option<String>,
}

/// `POST /v1/library/history {uri?, track_id?, ...}`: keeps private local play history in
/// `play-history.json` (never synced) and queues a listen when the song has a canonical link.
pub(crate) async fn played(State(p): State<Arc<Phone>>, Json(b): Json<Played>) -> Response {
    let now_s = pm_pubky::ids::now_micros() / 1_000_000;
    let local_entry = if let Some(tid) = b.track_id {
        p.songs.get(tid).map(|s| {
            if let (Some(aid), Some(al)) = (s.album_id(), s.album.as_ref()) {
                let artist = s
                    .album_artist
                    .clone()
                    .or_else(|| (!s.artists.is_empty()).then(|| s.artists.join(", ")));
                LocalPlay {
                    key: format!("album:{aid}"),
                    kind: "album".into(),
                    track_id: Some(s.id),
                    album_id: Some(aid),
                    uri: s.canonical.clone(),
                    title: al.clone(),
                    artist,
                    album: Some(al.clone()),
                    image: s
                        .cover
                        .as_ref()
                        .map(|_| format!("/v1/library/albums/{aid}/cover")),
                    duration_ms: s.duration_ms.or(b.duration_ms),
                    played_at: now_s,
                }
            } else {
                LocalPlay {
                    key: format!("track:{}", s.id),
                    kind: "track".into(),
                    track_id: Some(s.id),
                    album_id: None,
                    uri: s.canonical.clone(),
                    title: s.title.clone(),
                    artist: (!s.artists.is_empty()).then(|| s.artists.join(", ")),
                    album: s.album.clone(),
                    image: None,
                    duration_ms: s.duration_ms.or(b.duration_ms),
                    played_at: now_s,
                }
            }
        })
    } else {
        b.uri.as_ref().filter(|u| !u.trim().is_empty()).map(|raw| {
            let key = canonical(raw).map(|u| u.to_url()).unwrap_or_else(|_| raw.clone());
            LocalPlay {
                key: key.clone(),
                kind: "track".into(),
                track_id: None,
                album_id: None,
                uri: Some(raw.clone()),
                title: b
                    .title
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or(key),
                artist: b.artist.clone(),
                album: b.album.clone(),
                image: b.image.clone(),
                duration_ms: b.duration_ms,
                played_at: now_s,
            }
        })
    };
    if let Some(entry) = local_entry {
        if let Err(e) = record_local_play(&p, entry) {
            tracing::warn!("phone mode: local play history not updated: {e}");
        }
    }
    let it = Item {
        uri: b.uri,
        track_id: b.track_id,
        ..Default::default()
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
    let url = uri.to_url();
    let mut need_suggested = false;
    let kept = change(&p, |l| {
        l.pending.push(Pending::Listen {
            url: url.clone(),
            service,
            duration_ms: b.duration_ms,
            at: pm_pubky::ids::now_micros(),
            id: None,
        });
        need_suggested = super::suggested::record_wanted_in_local(l, &url, "track");
    });
    if let Err(e) = kept {
        return not_kept(e);
    }
    p.data_soon();
    if need_suggested {
        super::suggested::spawn_if_idle(&p);
    }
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
        Pending::Layout { .. } => write_layout_prefs(acct, p).await,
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

/// Record a successful private collection write on `l`, keeping `priv_head`, `base`, and
/// merged `playlist` together across both complete and failed-`/pub/` outcomes.
#[allow(clippy::too_many_arguments)]
fn apply_private_written(
    l: &mut Local,
    id: &str,
    own_uri: Option<&str>,
    started_playlist: &Playlist,
    written_playlist: &Playlist,
    expected_updated: i64,
    expected_vis: &str,
    edit_id: &str,
    pub_outcome: Option<(Option<String>, bool)>,
) -> bool {
    let Some(c) = l.playlists.get_mut(id) else {
        return false;
    };
    c.priv_head = Some(edit_id.to_string());
    c.base = Some(written_playlist.clone());
    let unchanged = c.visibility == expected_vis && c.playlist.updated_at == expected_updated;
    if unchanged {
        c.playlist = written_playlist.clone();
    } else {
        c.playlist = merge_playlists(Some(started_playlist), &c.playlist, written_playlist);
    }
    let mut closed_tags = false;
    match pub_outcome {
        Some((pub_head, effective_public)) => {
            c.pub_head = pub_head;
            c.pub_retry = false;
            if unchanged {
                c.visibility = if effective_public {
                    "public".into()
                } else {
                    "private".into()
                };
                c.synced = true;
                l.pending
                    .retain(|op| !matches!(op, Pending::Collection { id: x, .. } if x == id));
                if !effective_public {
                    closed_tags = queue_close_collection_tags(l, own_uri, pm_pubky::ids::now_micros());
                }
            } else {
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
        None => {
            c.synced = false;
            c.pub_retry = true;
            if !l
                .pending
                .iter()
                .any(|op| matches!(op, Pending::Collection { id: x, .. } if x == id))
            {
                queue_collection_op(l, id.to_string(), CollectionOp::Save);
            }
        }
    }
    closed_tags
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

    if matches!(kind, CollectionOp::Visibility { public: false }) {
        // Delete /pub/ BEFORE anything is read so unreadable/failing drafts never hold it up (`a 7`, `t 3`).
        delete_collection_dir(acct, v1::Root::Pub, Visibility::Public, false, id).await?;
        let _ = change(p, |l| {
            if let Some(c) = l.playlists.get_mut(id) {
                c.pub_head = None;
            }
        });
    }

    let (rem_priv_head, rem_deleted) =
        read_remote_collection_dir(acct, v1::Root::Priv, Visibility::Private, Some(&acct.session), id)
            .await?;

    if rem_deleted {
        delete_collection_dir(acct, v1::Root::Pub, Visibility::Public, false, id).await?;
        delete_collection_dir(acct, v1::Root::Priv, Visibility::Private, true, id).await?;
        let own_uri = own_collection_uri(p, id);
        let at = pm_pubky::ids::now_micros();
        let mut closed_tags = false;
        change(p, |l| {
            l.playlists.remove(id);
            l.pending
                .retain(|op| !matches!(op, Pending::Collection { id: x, .. } if x == id));
            closed_tags = queue_close_collection_tags(l, own_uri.as_deref(), at);
        })
        .map_err(|e| WriteFailure::permanent(e.to_string()))?;
        if closed_tags {
            super::home::clear_cache();
        }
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

    if !effective_public && !matches!(kind, CollectionOp::Visibility { public: false }) {
        delete_collection_dir(acct, v1::Root::Pub, Visibility::Public, false, id).await?;
        let own_uri = own_collection_uri(p, id);
        let at = pm_pubky::ids::now_micros();
        let mut closed_tags = false;
        let _ = change(p, |l| {
            if let Some(c) = l.playlists.get_mut(id) {
                c.pub_head = None;
            }
            let re_shared = l.pending.iter().any(|op| {
                matches!(
                    op,
                    Pending::Collection {
                        id: x,
                        kind: CollectionOp::Visibility { public: true }
                    } if x == id
                )
            });
            if !re_shared && (col.visibility == "public" || col.pub_head.is_some()) {
                closed_tags = queue_close_collection_tags(l, own_uri.as_deref(), at);
            }
        });
        if closed_tags {
            super::home::clear_cache();
        }
    }

    let reuse_priv = effective_public
        && col.pub_retry
        && rem_priv_head
            .as_ref()
            .is_some_and(|rh| col.priv_head.as_deref() == Some(rh.edit_id.as_str()))
        && col.base.as_ref() == Some(&col.playlist);
    let post = v1::to_v1(&MusicContent::Playlist(col.playlist.clone()))
        .map_err(|e| WriteFailure::permanent(format!("{e:?}")))?;
    let edit_id = if reuse_priv {
        col.priv_head.clone().expect("checked above")
    } else {
        let priv_path = post
            .version_path(id, head_hint.as_deref(), v1::Root::Priv, &owner_id)
            .map_err(WriteFailure::permanent)?;
        let eid = v1::parse_version(&priv_path)
            .map(|(_, e)| e)
            .unwrap_or_else(|| id.to_string());
        acct.hs
            .write_object(&acct.session, &priv_path, &post.to_json())
            .await
            .map_err(WriteFailure::from_hs)?;
        eid
    };

    let own_uri = own_collection_uri(p, id);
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
                apply_private_written(
                    l,
                    id,
                    own_uri.as_deref(),
                    &started_playlist,
                    &written_pl,
                    expected_updated,
                    &expected_vis,
                    &edit_id,
                    None,
                );
            });
            return Err(WriteFailure::from_hs(e));
        }
        pub_head = Some(edit_id.clone());
    }

    let written_playlist = col.playlist;
    let mut closed_tags = false;
    change(p, |l| {
        closed_tags = apply_private_written(
            l,
            id,
            own_uri.as_deref(),
            &started_playlist,
            &written_playlist,
            expected_updated,
            &expected_vis,
            &edit_id,
            Some((pub_head, effective_public)),
        );
    })
    .map_err(|e| WriteFailure::permanent(e.to_string()))?;
    if closed_tags {
        super::home::clear_cache();
    }
    Ok(WriteOutcome::AlreadyHandled)
}

/// Merge remote `prefs["smart_collections"]` with local `l.smart`, `l.smart_deleted`, and
/// pending smart IDs. Missing or older remote entries stay and are queued again; tombstones
/// (`{"deleted_at": <micros>}`) beat copies that do not post-date them, and unreadable entries stay
/// byte for byte.
fn merge_smart_map(l: &mut Local, prefs: &Value) -> Result<bool, String> {
    let to_queue = pm_pubky::smart_prefs::merge_smart_map(
        pm_pubky::smart_prefs::SmartStoreMut {
            items: &mut l.smart,
            deleted: &mut l.smart_deleted,
            extra: &mut l.smart_extra,
        },
        prefs,
    )?;
    let mut queued_any = false;
    for (id, at) in to_queue {
        let already = l
            .pending
            .iter()
            .any(|op| matches!(op, Pending::Smart { id: Some(x), .. } if x == &id));
        if !already {
            queue_smart_op(l, id, at);
            queued_any = true;
        }
    }
    Ok(queued_any)
}

fn remote_prefs_object(raw: Option<Value>) -> Result<Value, String> {
    match raw {
        None => Ok(json!({ "version": 1 })),
        Some(v) if v.is_object() => Ok(v),
        Some(_) => Err("prefs.json is not a JSON object".into()),
    }
}

async fn write_smart_prefs(acct: &Account, p: &Phone) -> Result<WriteOutcome, WriteFailure> {
    let prefs = remote_prefs_object(
        acct.hs
            .read_prefs(&acct.session)
            .await
            .map_err(WriteFailure::from_hs)?,
    )
    .map_err(WriteFailure::permanent)?;
    let (prepared, at, start_rev) = {
        let mut l = load(p).map_err(|e| WriteFailure::permanent(e.to_string()))?;
        let queued_ids: Vec<String> = l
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
        let scope = if all_local {
            pm_pubky::smart_prefs::SmartWriteScope::All
        } else {
            pm_pubky::smart_prefs::SmartWriteScope::Ids(&queued_ids)
        };
        let mut next_prefs = prefs.clone();
        let now_ms = (pm_pubky::ids::now_micros() / 1000) as u64;
        let (at, _) = pm_pubky::smart_prefs::prepare_prefs_for_smart_write(
            &l.smart,
            &l.smart_deleted,
            &l.smart_extra,
            &mut next_prefs,
            scope,
            now_ms,
        )
        .map_err(WriteFailure::permanent)?;
        l.smart_synced = true;
        (next_prefs, at, l.smart_rev)
    };
    let _ = apply_if_newer(p, &prefs).map_err(WriteFailure::permanent)?;
    acct.hs
        .write_prefs(&acct.session, &prepared)
        .await
        .map_err(WriteFailure::from_hs)?;
    change(p, |l| {
        l.prefs_at = at;
        l.smart_synced = true;
        if let Err(e) = merge_smart_map(l, &prepared) {
            tracing::warn!("phone mode: merging written smart_collections failed: {e}");
        }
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
    let mut prefs = remote_prefs_object(
        acct.hs
            .read_prefs(&acct.session)
            .await
            .map_err(|e| e.to_string())?,
    )?;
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
            let _ = merge_smart_map(l, &prefs);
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
    if !prefs.is_object() {
        return Err("prefs.json is not a JSON object".into());
    }
    let applied_at = apply_if_newer(p, prefs)?;
    let need_smart = load(p).map(|l| !l.smart_synced).unwrap_or(false);
    if applied_at.is_none() && !need_smart {
        return Ok(false);
    }
    let mut merged = false;
    let mut queued_any = false;
    let mut merge_err: Option<String> = None;
    change(p, |l| {
        if applied_at.is_some() || !l.smart_synced {
            match merge_smart_map(l, prefs) {
                Ok(q) => {
                    queued_any = q;
                    l.smart_synced = true;
                    merged = true;
                }
                Err(e) => {
                    merge_err = Some(e);
                    return;
                }
            }
        }
        if let Some(at) = applied_at {
            l.prefs_at = at;
            merge_layouts(l, prefs);
        }
    })
    .map_err(|e| e.to_string())?;
    if let Some(e) = merge_err {
        return Err(e);
    }
    if queued_any {
        p.data_soon();
    }
    Ok(applied_at.is_some() || merged)
}

fn merge_layouts(l: &mut Local, prefs: &Value) {
    let mut dirty_home = false;
    let mut dirty_disc = false;
    for op in &l.pending {
        if let Pending::Layout { home, discover, .. } = op {
            if !*home && !*discover {
                dirty_home = true;
                dirty_disc = true;
            } else {
                dirty_home |= *home;
                dirty_disc |= *discover;
            }
        }
    }
    if !dirty_home {
        if let Some(v) = prefs.get("home_layout") {
            l.home_layout = if v.is_null() {
                None
            } else {
                serde_json::from_value::<LayoutPref>(v.clone())
                    .ok()
                    .filter(|x| check_layout(x).is_ok())
            };
        }
    }
    if !dirty_disc {
        if let Some(v) = prefs.get("discover_layout") {
            l.discover_layout = if v.is_null() {
                None
            } else {
                serde_json::from_value::<LayoutPref>(v.clone())
                    .ok()
                    .filter(|x| check_layout(x).is_ok())
            };
        }
    }
}

async fn write_layout_prefs(acct: &Account, p: &Phone) -> Result<WriteOutcome, WriteFailure> {
    let mut prefs = remote_prefs_object(
        acct.hs
            .read_prefs(&acct.session)
            .await
            .map_err(WriteFailure::from_hs)?,
    )
    .map_err(WriteFailure::permanent)?;
    let (start_rev, dirty_home, dirty_disc, home_layout, discover_layout) = load(p)
        .map(|l| {
            let mut dh = false;
            let mut dd = false;
            for op in &l.pending {
                if let Pending::Layout { home, discover, .. } = op {
                    if !*home && !*discover {
                        dh = true;
                        dd = true;
                    } else {
                        dh |= *home;
                        dd |= *discover;
                    }
                }
            }
            (l.layout_rev, dh, dd, l.home_layout, l.discover_layout)
        })
        .map_err(|e| WriteFailure::permanent(e.to_string()))?;
    let _ = apply_if_newer(p, &prefs).map_err(WriteFailure::permanent)?;
    let now = (pm_pubky::ids::now_micros() / 1000) as u64;
    let at = (prefs["updated_at"].as_u64().unwrap_or(0) + 1).max(now);
    if let Some(obj) = prefs.as_object_mut() {
        if dirty_home {
            match &home_layout {
                Some(l) => {
                    obj.insert("home_layout".into(), json!(l));
                }
                None => {
                    obj.remove("home_layout");
                }
            }
        }
        if dirty_disc {
            match &discover_layout {
                Some(l) => {
                    obj.insert("discover_layout".into(), json!(l));
                }
                None => {
                    obj.remove("discover_layout");
                }
            }
        }
    }
    prefs["updated_at"] = json!(at);
    acct.hs
        .write_prefs(&acct.session, &prefs)
        .await
        .map_err(WriteFailure::from_hs)?;
    change(p, |l| {
        l.prefs_at = at;
        let _ = merge_smart_map(l, &prefs);
        if l.layout_rev == start_rev {
            l.pending.retain(|op| !matches!(op, Pending::Layout { .. }));
        }
    })
    .map_err(|e| WriteFailure::permanent(e.to_string()))?;
    Ok(WriteOutcome::AlreadyHandled)
}

fn prefs_view(p: &Phone, l: &Local) -> Value {
    let applied = |v: &Option<LayoutPref>| match v {
        Some(x) => json!({ "value": x, "applies": "yours" }),
        None => json!({ "value": { "order": [], "hidden": [] }, "applies": "node default" }),
    };
    json!({
        "saved_on": if p.pubky.is_some() { "homeserver" } else { "node" },
        "home_layout": applied(&l.home_layout),
        "discover_layout": applied(&l.discover_layout),
        "play_order": { "value": super::stored_play_order(p.store.as_ref()), "applies": "yours" },
        "quality": {},
        "appearance": { "colour_from": { "value": "source", "applies": "node default" } },
    })
}

pub(crate) async fn get_prefs(State(p): State<Arc<Phone>>) -> Response {
    match load(&p) {
        Ok(l) => Json(prefs_view(&p, &l)).into_response(),
        Err(e) => super::err(axum::http::StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    }
}

fn parse_layout_update(v: &Value, key: &str) -> Result<Option<Option<LayoutPref>>, String> {
    let Some(raw) = v.get(key) else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(Some(None));
    }
    let parsed: LayoutPref = serde_json::from_value(raw.clone()).map_err(|e| format!("{key}: {e}"))?;
    check_layout(&parsed).map_err(str::to_string)?;
    Ok(Some(Some(parsed)))
}

pub(crate) async fn put_prefs(State(p): State<Arc<Phone>>, Json(raw): Json<Value>) -> Response {
    let hl = match parse_layout_update(&raw, "home_layout") {
        Ok(v) => v,
        Err(msg) => return super::err(axum::http::StatusCode::BAD_REQUEST, &msg),
    };
    let dl = match parse_layout_update(&raw, "discover_layout") {
        Ok(v) => v,
        Err(msg) => return super::err(axum::http::StatusCode::BAD_REQUEST, &msg),
    };
    let home_changed = hl.is_some();
    let disc_changed = dl.is_some();
    let mut updated = None;
    let res = change(&p, |l| {
        if let Some(ref v) = hl {
            l.home_layout = v.clone();
        }
        if let Some(ref v) = dl {
            l.discover_layout = v.clone();
        }
        if home_changed || disc_changed {
            let (prev_home, prev_disc) = l.pending.iter().fold((false, false), |acc, op| {
                if let Pending::Layout { home, discover, .. } = op {
                    if !*home && !*discover {
                        (true, true)
                    } else {
                        (acc.0 || *home, acc.1 || *discover)
                    }
                } else {
                    acc
                }
            });
            l.layout_rev = l.layout_rev.wrapping_add(1);
            let rev = l.layout_rev;
            l.pending.retain(|op| !matches!(op, Pending::Layout { .. }));
            l.pending.push(Pending::Layout {
                rev,
                home: prev_home || home_changed,
                discover: prev_disc || disc_changed,
            });
        }
        updated = Some(prefs_view(&p, l));
    });
    if let Err(e) = res {
        return not_kept(e);
    }
    p.data_soon();
    Json(updated.unwrap_or_else(|| json!({}))).into_response()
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

fn apply_bookmark_snapshot(
    l: &mut Local,
    bm_list: Vec<(String, String, i64)>,
    complete: bool,
    known_home: bool,
    not_known_yet: bool,
) -> bool {
    let mut requeue = false;
    let pending_rm: HashSet<String> = l
        .pending
        .iter()
        .filter_map(|op| match op {
            Pending::Bookmark { url, on: false, .. } => Some(bookmark_key(url).into_owned()),
            _ => None,
        })
        .collect();
    let pending_all: HashSet<String> = l
        .pending
        .iter()
        .filter_map(|op| match op {
            Pending::Bookmark { url, .. } => Some(bookmark_key(url).into_owned()),
            _ => None,
        })
        .collect();
    let listed_urls: HashSet<String> = bm_list
        .iter()
        .map(|(_, u, _)| bookmark_key(u).into_owned())
        .collect();
    let listed_files: HashSet<String> = bm_list
        .iter()
        .map(|(path, _, _)| path.rsplit('/').next().unwrap_or(path).to_string())
        .collect();
    if complete && known_home {
        l.known = bm_list
            .iter()
            .map(|(path, uri, bm_at)| {
                let file = path.rsplit('/').next().unwrap_or(path);
                (file.to_string(), (uri.clone(), *bm_at))
            })
            .collect();
        let mut b = fold_bookmarks(bm_list.into_iter().map(|(_, uri, bm_at)| (uri, bm_at)));
        for op in &l.pending {
            if let Pending::Bookmark { url, on, at: op_at } = op {
                let canon = bookmark_key(url).into_owned();
                b.retain(|k, _| bookmark_key(k).as_ref() != canon);
                if *on {
                    b.insert(canon, *op_at);
                }
            }
        }
        l.bookmarks = b;
    } else {
        if complete && not_known_yet {
            l.known.retain(|file, _| listed_files.contains(file));
        }
        for (path, uri, bm_at) in bm_list {
            let file = path.rsplit('/').next().unwrap_or(&path);
            l.known.insert(file.to_string(), (uri.clone(), bm_at));
            let canon = bookmark_key(&uri).into_owned();
            if !pending_rm.contains(&canon) {
                let mut at = bm_at;
                let aliases: Vec<String> = l
                    .bookmarks
                    .keys()
                    .filter(|k| *k == &canon || bookmark_key(k).as_ref() == canon)
                    .cloned()
                    .collect();
                for alias in aliases {
                    if let Some(prev_at) = l.bookmarks.remove(&alias) {
                        at = at.max(prev_at);
                    }
                }
                l.bookmarks.insert(canon, at);
            }
        }
        if complete && not_known_yet {
            let missing_bm = fold_bookmarks(
                l.bookmarks
                    .iter()
                    .filter(|(u, _)| {
                        let canon = bookmark_key(u).into_owned();
                        !listed_urls.contains(&canon) && !pending_all.contains(&canon)
                    })
                    .map(|(u, t)| (u.clone(), *t)),
            );
            for (url, bm_at) in missing_bm {
                let aliases: Vec<String> = l
                    .bookmarks
                    .keys()
                    .filter(|k| *k == &url || bookmark_key(k).as_ref() == url)
                    .cloned()
                    .collect();
                for alias in aliases {
                    l.bookmarks.remove(&alias);
                }
                l.bookmarks.insert(url.clone(), bm_at);
                l.pending.push(Pending::Bookmark {
                    url,
                    on: true,
                    at: bm_at,
                });
                requeue = true;
            }
        }
    }
    requeue
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum HomeCheck {
    Known { require_bm_for_tags: bool },
    NotKnownYet { remote: Option<String> },
    CantTell,
}

async fn check_home(acct: &Account, local_home: Option<&str>) -> HomeCheck {
    match acct
        .hs
        .get_bytes(
            &acct.pubky,
            pm_appdata::paths::HOME_PATH,
            Visibility::Private,
            Some(&acct.session),
        )
        .await
    {
        Ok(bytes) => {
            let parsed: Option<String> = serde_json::from_slice::<Value>(&bytes)
                .ok()
                .filter(|v| v.get("version").and_then(Value::as_u64) == Some(1))
                .and_then(|v| v.get("id").and_then(Value::as_str).map(str::to_string))
                .filter(|id| !id.is_empty());
            match parsed {
                Some(remote_id) if local_home == Some(remote_id.as_str()) => HomeCheck::Known {
                    require_bm_for_tags: false,
                },
                Some(remote_id) => HomeCheck::NotKnownYet {
                    remote: Some(remote_id),
                },
                None => HomeCheck::CantTell,
            }
        }
        Err(e) if e.is_not_found() => HomeCheck::NotKnownYet { remote: None },
        Err(e) if e.is_forbidden() => HomeCheck::Known {
            require_bm_for_tags: true,
        },
        Err(_) => HomeCheck::CantTell,
    }
}

async fn write_home_file(acct: &Account, p: &Phone) {
    let id = pm_pubky::ids::timestamp_id(pm_pubky::ids::now_micros());
    let body = json!({ "version": 1, "id": id });
    if acct
        .hs
        .write_object(&acct.session, pm_appdata::paths::HOME_PATH, &body)
        .await
        .is_ok()
    {
        let _ = change(p, |l| {
            l.home = Some(id.clone());
        });
    } else {
        let _ = change(p, |l| {
            l.home = None;
        });
    }
}

/// The pending writes, in order (one that fails holds back only the same thing while normal
/// deletes and Make-private ops continue), then `/priv/pubky.music/home.json`, collections,
/// Bookmarks, prefs.json, and tags.
pub async fn sync(p: &Phone, acct: &Account) -> Report {
    let mut r = write_pending(p, acct).await;
    // Can't be read: nothing more (write_pending said why)
    let Ok(initial) = load(p) else {
        return r;
    };
    let home_check = check_home(acct, initial.home.as_deref()).await;

    let mut requeue = false;
    let at = pm_pubky::ids::now_micros();

    if let Some(col) = sync_collections_step(p, acct).await {
        if col.closed_tags {
            requeue = true;
            super::home::clear_cache();
        }
        if col.complete {
            let mut tags_changed = false;
            let _ = change(p, |l| {
                for del_id in &col.deleted_ids {
                    l.playlists.remove(del_id);
                    l.priv_not_collections.remove(del_id);
                    l.pending
                        .retain(|op| !matches!(op, Pending::Collection { id: x, .. } if x == del_id));
                    let own_uri = own_collection_uri(p, del_id);
                    if queue_close_collection_tags(l, own_uri.as_deref(), at) {
                        requeue = true;
                        tags_changed = true;
                    }
                }
                let missing_ids: Vec<String> = l
                    .playlists
                    .iter()
                    .filter(|(id, c)| {
                        (c.synced || c.priv_head.is_some())
                            && !col.live_ids.contains(*id)
                            && !col.deleted_ids.contains(*id)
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
                        c.pub_retry = false;
                        if was_pub {
                            let own_uri = own_collection_uri(p, &mid);
                            if queue_close_collection_tags(l, own_uri.as_deref(), at) {
                                tags_changed = true;
                            }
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
                        requeue = true;
                    }
                }
                l.priv_not_collections.retain(|id, _| col.live_ids.contains(id));
            });
            if tags_changed {
                super::home::clear_cache();
            }
        }
    }

    let known = load(p).map(|l| l.known).unwrap_or_default();
    let bm_snap = acct
        .hs
        .read_v1_bookmarks_except_checked(&acct.session, &known)
        .await
        .map_err(|e| tracing::warn!("phone mode: Bookmarks not read: {e}"))
        .ok();
    let mut bm_complete = false;
    if let Some((bm_list, complete)) = bm_snap {
        let applied = change(p, |l| {
            if apply_bookmark_snapshot(
                l,
                bm_list,
                complete,
                matches!(home_check, HomeCheck::Known { .. }),
                matches!(home_check, HomeCheck::NotKnownYet { .. }),
            ) {
                requeue = true;
            }
        });
        bm_complete = complete && applied.is_ok();
    }

    match take_prefs(acct, p).await {
        Ok(t) => r.prefs_taken = t,
        Err(e) => tracing::warn!("phone mode: prefs.json not read: {e}"),
    }
    if matches!(home_check, HomeCheck::NotKnownYet { .. }) {
        let _ = change(p, |l| {
            let pending_smart: HashSet<String> = l
                .pending
                .iter()
                .filter_map(|op| match op {
                    Pending::Smart { id: Some(x), .. } => Some(x.clone()),
                    _ => None,
                })
                .collect();
            let to_queue: Vec<(String, i64)> = l
                .smart
                .iter()
                .filter(|(_, sm)| sm.rules.reach != "suggested")
                .map(|(id, sm)| (id.clone(), sm.updated_at))
                .chain(l.smart_deleted.iter().map(|(id, &del_at)| (id.clone(), del_at)))
                .filter(|(id, _)| !pending_smart.contains(id))
                .collect();
            for (id, s_at) in to_queue {
                queue_smart_op(l, id, s_at);
                requeue = true;
            }
        });
    }

    let mut tags_listing_complete = false;
    if let Some(tags) = sync_tags_step(p, acct).await {
        if tags.listing_complete {
            let mut tags_changed = false;
            let applied = change(p, |l| {
                let pending_tag_ids: HashSet<String> = l
                    .pending
                    .iter()
                    .filter_map(|op| match op {
                        Pending::Tag { id, .. } => Some(id.clone()),
                        _ => None,
                    })
                    .collect();
                for id in &tags.v1_ids {
                    l.tag_remote.insert(id.clone());
                }
                match &home_check {
                    HomeCheck::Known { require_bm_for_tags } if !*require_bm_for_tags || bm_complete => {
                        l.tag_remote.retain(|id| tags.v1_ids.contains(id));
                        let before = l.tags.len();
                        l.tags.retain(|id, t| {
                            if !t.synced || pending_tag_ids.contains(id) {
                                return true;
                            }
                            if t.path
                                .as_deref()
                                .is_some_and(|path| path.starts_with("/pub/social/v1/tags/"))
                            {
                                return tags.v1_ids.contains(id);
                            }
                            true
                        });
                        if l.tags.len() != before {
                            tags_changed = true;
                        }
                        l.tag_known
                            .retain(|id| tags.v1_ids.contains(id) || tags.all_ids.contains(id));
                        l.tag_known_posts.retain(|id, _| tags.v1_ids.contains(id));
                    }
                    HomeCheck::NotKnownYet { .. } => {
                        l.tag_remote.retain(|id| tags.v1_ids.contains(id));
                        l.tag_known
                            .retain(|id| tags.v1_ids.contains(id) || tags.all_ids.contains(id));
                        l.tag_known_posts.retain(|id, _| tags.v1_ids.contains(id));
                        let missing_tags: Vec<(String, String, String, i64)> = l
                            .tags
                            .iter()
                            .filter(|(id, t)| {
                                t.synced
                                    && !tags.v1_ids.contains(*id)
                                    && !pending_tag_ids.contains(*id)
                                    && t.path
                                        .as_deref()
                                        .is_none_or(|path| path.starts_with("/pub/social/v1/tags/"))
                            })
                            .map(|(id, t)| (id.clone(), t.uri.clone(), t.label.clone(), t.created_at))
                            .collect();
                        for (id, uri, label, t_at) in missing_tags {
                            if let Some(cid) = own_collection_id(p, &uri) {
                                if let Some(c) = l.playlists.get(&cid) {
                                    let still_public = c.visibility == "public"
                                        && !l.pending.iter().any(|op| {
                                            matches!(
                                                op,
                                                Pending::Collection {
                                                    id: x,
                                                    kind: CollectionOp::Delete
                                                        | CollectionOp::Visibility { public: false }
                                                } if x == &cid
                                            )
                                        });
                                    if !still_public {
                                        if l.tags.remove(&id).is_some() {
                                            tags_changed = true;
                                        }
                                        continue;
                                    }
                                }
                            }
                            if let Some(t) = l.tags.get_mut(&id) {
                                t.synced = false;
                                t.path = None;
                            }
                            queue_tag_op(l, id, uri, label, true, t_at, None);
                            requeue = true;
                        }
                    }
                    HomeCheck::Known { .. } | HomeCheck::CantTell => {}
                }
                if apply_pending_tag_ops(l) {
                    tags_changed = true;
                }
            });
            if tags_changed {
                super::home::clear_cache();
            }
            tags_listing_complete = applied.is_ok();
        }
    }

    if let HomeCheck::NotKnownYet { remote } = home_check {
        if bm_complete && tags_listing_complete {
            match remote {
                None => write_home_file(acct, p).await,
                Some(id) => {
                    let _ = change(p, |l| {
                        l.home = Some(id);
                    });
                }
            }
        } else {
            let _ = change(p, |l| {
                l.home = None;
            });
        }
    }

    if requeue {
        p.data_soon();
    }
    r.left = load(p).map_or(0, |l| l.pending.len());
    p.set_sync_error(r.error.clone());
    r
}

fn apply_pending_tag_ops(l: &mut Local) -> bool {
    let mut changed = false;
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
                let next = StoredTag {
                    uri: uri.clone(),
                    label: label.clone(),
                    created_at: *at,
                    synced: false,
                    path: None,
                };
                if l.tags.get(id) != Some(&next) {
                    l.tags.insert(id.clone(), next);
                    changed = true;
                }
            } else if l.tags.remove(id).is_some() {
                changed = true;
            }
        }
    }
    changed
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

struct TagSyncSnapshot {
    listing_complete: bool,
    v1_ids: HashSet<String>,
    all_ids: HashSet<String>,
}

async fn sync_tags_step(p: &Phone, acct: &Account) -> Option<TagSyncSnapshot> {
    let Ok(initial) = load(p) else {
        return None;
    };
    let known_posts = gather_known_posts(acct, &initial).await;
    let v1_listing = acct
        .hs
        .list_tree(
            &acct.pubky,
            &v1::tags_dir(),
            Visibility::Public,
            None,
            ListBounds::OWNER,
        )
        .await
        .ok()?;
    let v1_ids: HashSet<String> = v1_listing
        .entries
        .iter()
        .filter_map(|path| v1::tag_id_of(path).map(str::to_string))
        .collect();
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
    let all_ids: HashSet<String> = candidates.iter().map(|(id, _, _)| id.clone()).collect();

    let mut known: HashSet<String> = initial.tag_known.into_iter().collect();
    known.extend(initial.tags.keys().cloned());
    let skip_posts = initial.tag_known_posts;
    let cursor = initial.tag_sync_cursor.clone();
    let todo: Vec<(String, String, bool)> = candidates
        .into_iter()
        .filter(|(id, path, _)| {
            !known.contains(id)
                && skip_posts.get(id).is_none_or(|pu| known_posts.contains(pu))
                && cursor.as_deref().is_none_or(|c| path.as_str() > c)
        })
        .collect();

    const TAG_SYNC_BATCH: usize = 8;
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
        let mut resolved_ids = Vec::new();
        let mut skipped_posts: Vec<(String, String)> = Vec::new();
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
                        resolved_ids.push(id.clone());
                        added_tags.push((id, path, t.uri, t.label, t.created_at, true));
                    }
                    Some(v1::KnownTagOutcome::SkippedPost { id, post_uri, .. }) => {
                        skipped_posts.push((id, post_uri));
                    }
                    Some(v1::KnownTagOutcome::Other(id)) => {
                        resolved_ids.push(id.clone());
                        not_music.push(id);
                    }
                    None => {
                        if let Some(id) = v1::tag_id_of(&path) {
                            resolved_ids.push(id.to_string());
                            not_music.push(id.to_string());
                        }
                    }
                }
            } else {
                let id = path.rsplit('/').next().unwrap_or(&path).to_string();
                resolved_ids.push(id.clone());
                if let Some((uri, label, created_at)) = v1::parse_legacy_music_tag(&bytes) {
                    added_tags.push((id, path, uri, label, created_at, false));
                } else {
                    not_music.push(id);
                }
            }
        }
        let is_last = end == total;
        let mut tags_changed = false;
        let _ = change(p, |l| {
            for id in not_music {
                l.tag_known.insert(id.clone());
                l.tag_known_posts.remove(&id);
            }
            for id in resolved_ids {
                l.tag_known_posts.remove(&id);
            }
            for (id, post_uri) in skipped_posts {
                l.tag_known_posts.insert(id, post_uri);
            }
            for (id, path, uri, label, created_at, from_v1) in added_tags {
                l.tag_known.remove(&id);
                if from_v1 {
                    l.tag_remote.insert(id.clone());
                }
                let before = l.tags.len();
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
                if l.tags.len() != before {
                    tags_changed = true;
                }
            }
            l.tag_sync_cursor = if is_last { None } else { last_path };
            if apply_pending_tag_ops(l) {
                tags_changed = true;
            }
        });
        if tags_changed {
            super::home::clear_cache();
        }
        offset = end;
    }

    if !incomplete {
        let mut tags_changed = false;
        let _ = change(p, |l| {
            l.tag_sync_cursor = None;
            if apply_pending_tag_ops(l) {
                tags_changed = true;
            }
        });
        if tags_changed {
            super::home::clear_cache();
        }
    }
    Some(TagSyncSnapshot {
        listing_complete: v1_listing.complete,
        v1_ids,
        all_ids,
    })
}

struct ColSyncSnapshot {
    complete: bool,
    closed_tags: bool,
    live_ids: HashSet<String>,
    deleted_ids: HashSet<String>,
}

async fn sync_collections_step(p: &Phone, acct: &Account) -> Option<ColSyncSnapshot> {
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
        return None;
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
    let initial = load(p).ok()?;
    let existing = initial.playlists;
    let not_collections = initial.priv_not_collections;
    for id in &priv_deleted {
        let has_stray_pub = pub_state.as_ref().is_some_and(|(ph, _)| ph.contains_key(id));
        if has_stray_pub {
            let _ = delete_collection_dir(acct, v1::Root::Pub, Visibility::Public, false, id).await;
        }
        if priv_heads.contains_key(id) {
            let _ = delete_collection_dir(acct, v1::Root::Priv, Visibility::Private, true, id).await;
        }
    }
    let priv_ids: HashSet<String> = priv_heads
        .keys()
        .filter(|id| !priv_deleted.contains(*id))
        .cloned()
        .collect();
    let mut to_fetch: Vec<(String, v1::Head, Option<String>)> = Vec::new();
    let mut vis_updates: Vec<(String, Option<String>)> = Vec::new();

    for (id, head) in priv_heads {
        if priv_deleted.contains(&id) {
            continue;
        }
        if not_collections.get(&id).is_some_and(|e| e == &head.edit_id) {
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
        let pub_h = remote_pub.unwrap_or_else(|| existing.get(&id).and_then(|c| c.pub_head.clone()));
        to_fetch.push((id, head, pub_h));
    }

    let mut closed_tags = false;
    if !vis_updates.is_empty() {
        let at = pm_pubky::ids::now_micros();
        let _ = change(p, |l| {
            let pending_ids: HashSet<String> = l
                .pending
                .iter()
                .filter_map(|op| match op {
                    Pending::Collection { id, .. } => Some(id.clone()),
                    _ => None,
                })
                .collect();
            for (id, pub_h) in vis_updates {
                if !pending_ids.contains(&id) {
                    if let Some(c) = l.playlists.get_mut(&id) {
                        let was_pub = c.pub_head.is_some() || c.visibility == "public";
                        c.visibility = if pub_h.is_some() {
                            "public".into()
                        } else {
                            "private".into()
                        };
                        c.pub_head = pub_h.clone();
                        if was_pub && pub_h.is_none() {
                            let own_uri = own_collection_uri(p, &id);
                            if queue_close_collection_tags(l, own_uri.as_deref(), at) {
                                closed_tags = true;
                            }
                        }
                    }
                }
            }
        });
    }

    const COL_SYNC_BATCH: usize = 8;
    for chunk in to_fetch.chunks(COL_SYNC_BATCH) {
        use futures_util::StreamExt;
        let fetched_res: Vec<_> =
            futures_util::stream::iter(chunk.iter().cloned().map(|(id, head, pub_h)| async move {
                let bytes = acct
                    .hs
                    .get_bytes(&acct.pubky, &head.path, Visibility::Private, Some(&acct.session))
                    .await
                    .ok()?;
                Some((id, head, pub_h, bytes))
            }))
            .buffer_unordered(COL_SYNC_BATCH)
            .collect()
            .await;

        let mut fetched = Vec::new();
        let mut non_cols = Vec::new();
        for item in fetched_res.into_iter().flatten() {
            let (id, head, pub_h, bytes) = item;
            match v1::read_own_playlist(&bytes, &id, &head.edit_id) {
                Some(pl) => fetched.push(StoredCollection {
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
                    pub_retry: false,
                    local_sources: Default::default(),
                }),
                None => non_cols.push((id, head.edit_id)),
            }
        }
        if !fetched.is_empty() || !non_cols.is_empty() {
            let at = pm_pubky::ids::now_micros();
            let _ = change(p, |l| {
                let pending_ids: HashSet<String> = l
                    .pending
                    .iter()
                    .filter_map(|op| match op {
                        Pending::Collection { id, .. } => Some(id.clone()),
                        _ => None,
                    })
                    .collect();
                for (id, eid) in non_cols {
                    l.priv_not_collections.insert(id, eid);
                }
                for mut sc in fetched {
                    l.priv_not_collections.remove(&sc.id);
                    if !pending_ids.contains(&sc.id) && !priv_deleted.contains(&sc.id) {
                        let was_pub = l
                            .playlists
                            .get(&sc.id)
                            .is_some_and(|c| c.pub_head.is_some() || c.visibility == "public");
                        let turned_priv = was_pub && sc.pub_head.is_none();
                        if let Some(prev) = l.playlists.get(&sc.id) {
                            sc.local_sources = prev.local_sources.clone();
                        }
                        let cid = sc.id.clone();
                        l.playlists.insert(sc.id.clone(), sc);
                        if turned_priv {
                            let own_uri = own_collection_uri(p, &cid);
                            if queue_close_collection_tags(l, own_uri.as_deref(), at) {
                                closed_tags = true;
                            }
                        }
                    }
                }
            });
        }
    }

    if closed_tags {
        super::home::clear_cache();
    }
    Some(ColSyncSnapshot {
        complete: priv_complete,
        closed_tags,
        live_ids: priv_ids,
        deleted_ids: priv_deleted,
    })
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
    Layout,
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
        Pending::Layout { .. } => ThingKey::Layout,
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
    let mut skipped_after = false;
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
                skipped_after = true;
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
                        if skipped_after && matches!(op, Pending::Tag { on: true, .. }) {
                            idx = 0;
                            skipped_after = false;
                        }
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
                ..Default::default()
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
            ..Default::default()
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
                ..Default::default()
            }),
        )
        .await;
        assert_eq!(r.status(), axum::http::StatusCode::INTERNAL_SERVER_ERROR);
        assert!(prefs_changed(&p, "tidal").is_err());
        // Nothing waits to be written, nothing woke the writes, and the page's list is as it was
        assert!(load(&p).unwrap().pending.is_empty());
        let wait = std::time::Duration::from_millis(50);
        assert!(tokio::time::timeout(wait, p.data_now.notified()).await.is_err());
        assert_eq!(
            body(bookmarks(State(p.clone()), Query(Default::default())).await).await["uris"],
            json!([])
        );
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
                ..Default::default()
            }),
        )
        .await;
        assert_eq!(r.status(), axum::http::StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(std::fs::read(path(&p)).unwrap(), cut);
        let r = bookmarks(State(p.clone()), Query(Default::default())).await;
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
            ..Default::default()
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

    #[tokio::test]
    async fn private_play_history_library_home_and_layout_prefs() {
        let dir = tempfile::tempdir().unwrap();
        let p = Phone::open(super::super::Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: None,
            tidal: Default::default(),
        })
        .unwrap();
        let (_addr, task) = super::super::serve(p.clone()).await.unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let router = super::super::router(p.clone());
        let srv = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = reqwest::Client::new();
        let base = format!("http://127.0.0.1:{port}");

        // Store a phone song with no canonical URI, and record plays for both it and a streaming URI
        let part = dir.path().join("song.part");
        std::fs::copy(
            format!(
                "{}/../pm-audio/tests/fixtures/14_wasted_bits.flac",
                env!("CARGO_MANIFEST_DIR")
            ),
            &part,
        )
        .unwrap();
        let song = p
            .songs
            .store_with_duration(&part, "Local.flac", Some(120_000))
            .unwrap();

        let r = client
            .post(format!("{base}/v1/library/history"))
            .json(&json!({ "track_id": song.id }))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), reqwest::StatusCode::OK);
        // Non-canonical local play stays in play-history.json only, never queued for homeserver sync
        assert!(dir.path().join("play-history.json").is_file());
        assert!(
            load(&p).unwrap().pending.is_empty(),
            "local play without canonical URL is never synced"
        );

        let r = client
            .post(format!("{base}/v1/library/history"))
            .json(&json!({
                "uri": "tidal:track:555",
                "title": "Horizon",
                "artist": "Sefa",
                "album": "Horizon EP",
                "image": "https://img/horizon.jpg",
                "duration_ms": 210000
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), reqwest::StatusCode::OK);

        // GET /v1/library/home returns recently_played_items (newest first) + added_items
        let lh: Value = client
            .get(format!("{base}/v1/library/home?limit=12"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let played = lh["recently_played_items"]
            .as_array()
            .expect("recently_played_items");
        assert_eq!(played.len(), 2, "{lh}");
        assert_eq!(played[0]["title"], "Horizon");
        assert_eq!(played[0]["page"], "https://tidal.com/browse/track/555", "{lh}");
        assert!(!lh["added_items"].as_array().unwrap().is_empty(), "{lh}");

        // GET / PUT /v1/me/prefs manages home_layout and discover_layout locally + queues sync
        let pr: Value = client
            .get(format!("{base}/v1/me/prefs"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(pr["home_layout"]["applies"], "node default", "{pr}");
        let put: Value = client
            .put(format!("{base}/v1/me/prefs"))
            .json(&json!({
                "home_layout": { "order": ["played", "collections"], "hidden": ["yours"] },
                "discover_layout": { "order": ["svc-new", "tags"], "hidden": ["podcasts"] }
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(put["home_layout"]["applies"], "yours", "{put}");
        assert_eq!(
            put["discover_layout"]["value"]["hidden"],
            json!(["podcasts"]),
            "{put}"
        );

        // Updating ONLY discover_layout keeps home_layout dirty=false so remote home_layout survives merge
        let dir2 = tempfile::tempdir().unwrap();
        let p2 = Phone::open(super::super::Config {
            dir: dir2.path().to_path_buf(),
            cache: dir2.path().join("streams"),
            version: "test".into(),
            pubky: None,
            tidal: Default::default(),
        })
        .unwrap();
        let resp = put_prefs(
            axum::extract::State(p2.clone()),
            axum::Json(json!({ "discover_layout": { "order": ["tags"], "hidden": [] } })),
        )
        .await;
        assert_eq!(resp.status(), axum::http::StatusCode::OK);
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        let view: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(view["discover_layout"]["applies"], "yours");
        let mut loc2 = load(&p2).unwrap();
        assert!(loc2.pending.iter().any(|op| matches!(
            op,
            Pending::Layout {
                home: false,
                discover: true,
                ..
            }
        )));
        merge_layouts(
            &mut loc2,
            &json!({
                "home_layout": { "order": ["played"], "hidden": ["yours"] },
                "discover_layout": { "order": ["podcasts"], "hidden": ["tags"] }
            }),
        );
        assert_eq!(
            loc2.home_layout.as_ref().unwrap().order,
            vec!["played".to_string()],
            "remote home_layout must not be wiped when only discover_layout is dirty"
        );
        assert_eq!(
            loc2.discover_layout.as_ref().unwrap().order,
            vec!["tags".to_string()],
            "local dirty discover_layout wins during merge"
        );
        p2.close();

        task.abort();
        srv.abort();
        p.close();
    }

    #[test]
    fn took_prefs_refuses_non_object_smart_collections_without_marking_synced() {
        let dir = tempfile::tempdir().unwrap();
        let p = Phone::open(super::super::Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: None,
            tidal: Default::default(),
        })
        .unwrap();
        let bad = json!({
            "version": 1,
            "updated_at": 50,
            "smart_collections": ["future-v2"]
        });
        assert!(
            took_prefs(&p, &bad).is_err(),
            "non-object smart_collections must error instead of treating it as empty"
        );
        let l = load(&p).unwrap();
        assert!(!l.smart_synced);
        assert_eq!(l.prefs_at, 0);
        p.close();
    }

    #[test]
    fn phone_reshare_after_tombstone_beats_stale_remote_live_copy() {
        let dir = tempfile::tempdir().unwrap();
        let p = Phone::open(super::super::Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: None,
            tidal: Default::default(),
        })
        .unwrap();
        let rules: pm_pubky::smart_rules::Rules = serde_json::from_value(json!({
            "reach": "me",
            "tags": ["dub"],
        }))
        .unwrap();
        change(&p, |l| {
            l.smart_extra.insert("x".into(), json!({ "deleted_at": 500 }));
            l.smart.insert(
                "x".into(),
                pm_pubky::smart_prefs::StoredSmart {
                    id: "x".into(),
                    name: "Phone Reshared".into(),
                    rules,
                    updated_at: 600,
                },
            );
            queue_smart_op(l, "x".into(), 600);
        })
        .unwrap();

        let mut stale_prefs = json!({
            "version": 1,
            "updated_at": 1000,
            "smart_collections": {
                "x": {
                    "id": "x",
                    "name": "Stale Remote",
                    "reach": "all",
                    "tags": ["dub"],
                    "match": "any",
                    "updated_at": 200
                }
            }
        });
        assert_eq!(took_prefs(&p, &stale_prefs), Ok(true));
        let l_after_merge = load(&p).unwrap();
        assert_eq!(
            l_after_merge
                .smart
                .get("x")
                .map(|s| (s.name.as_str(), s.updated_at)),
            Some(("Phone Reshared", 600)),
            "phone re-share 600 must beat retained tombstone 500 and stale remote 200"
        );
        assert!(!l_after_merge.smart_extra.contains_key("x"));

        let now_ms = (pm_pubky::ids::now_micros() / 1000) as u64;
        pm_pubky::smart_prefs::prepare_prefs_for_smart_write(
            &l_after_merge.smart,
            &l_after_merge.smart_deleted,
            &l_after_merge.smart_extra,
            &mut stale_prefs,
            pm_pubky::smart_prefs::SmartWriteScope::Ids(&["x".into()]),
            now_ms,
        )
        .unwrap();
        assert_eq!(stale_prefs["smart_collections"]["x"]["name"], "Phone Reshared");
        assert_eq!(took_prefs(&p, &stale_prefs), Ok(true));
        let l_final = load(&p).unwrap();
        assert_eq!(l_final.smart.get("x").map(|s| s.updated_at), Some(600));
        p.close();
    }

    #[tokio::test]
    async fn normalized_phone_bookmarks_align_offline_favourites_and_toggle_cleanup() {
        let dir = tempfile::tempdir().unwrap();
        let mb_raw = "http://www.musicbrainz.org/recording/11111111-1111-4111-8111-111111111111";
        let mb_norm = "https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111";
        let isrc_raw = "http://musicbrainz.org/isrc/US-RC1-76-07839";
        let isrc_norm = "https://musicbrainz.org/isrc/USRC17607839";

        std::fs::create_dir_all(dir.path().join("music")).unwrap();
        let mk = |id: i64, title: &str, canonical: &str| super::super::songs::Song {
            id,
            file: format!("{id}.flac"),
            title: title.into(),
            artists: vec!["Artist".into()],
            album: None,
            album_artist: None,
            year: None,
            track_no: None,
            disc_no: None,
            duration_ms: Some(10_000),
            container: "flac".into(),
            format: pm_model::AudioFormat::pcm(44_100, 16, 2),
            bytes: 100,
            cover: None,
            canonical: Some(canonical.into()),
        };
        std::fs::write(
            dir.path().join("music/songs.json"),
            serde_json::to_vec(&vec![mk(1, "MB Song", mb_norm), mk(2, "ISRC Song", isrc_raw)]).unwrap(),
        )
        .unwrap();

        let p = Phone::open(super::super::Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: None,
            tidal: Default::default(),
        })
        .unwrap();
        change(&p, |l| {
            l.bookmarks.insert(mb_raw.into(), 200);
            l.bookmarks.insert(isrc_raw.into(), 100);
            l.known.insert("legacy_mb.json".into(), (mb_raw.into(), 200));
        })
        .unwrap();

        let off = body(super::super::songs::listing(State(p.clone())).await).await;
        assert_eq!(off["favourites"]["track_ids"], json!([1, 2]));

        let favs = body(bookmarks(State(p.clone()), Query(Default::default())).await).await;
        let uris: Vec<&str> = favs["uris"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(uris.contains(&mb_norm), "missing normalized MB URI in {uris:?}");
        assert!(
            uris.contains(&isrc_norm),
            "missing normalized ISRC URI in {uris:?}"
        );
        assert!(uris.contains(&"track:1"), "missing track:1 alias in {uris:?}");
        assert!(uris.contains(&"track:2"), "missing track:2 alias in {uris:?}");
        assert!(!uris.contains(&mb_raw), "raw MB alias leaked into {uris:?}");
        assert!(!uris.contains(&isrc_raw), "raw ISRC alias leaked into {uris:?}");

        // Re-adding canonical MB URL must replace alias instead of keeping two keys.
        let r = add(
            State(p.clone()),
            Json(Item {
                track_id: Some(1),
                ..Default::default()
            }),
        )
        .await;
        assert_eq!(r.status(), axum::http::StatusCode::OK);
        let stored = load(&p).unwrap();
        assert!(!stored.bookmarks.contains_key(mb_raw));
        assert!(stored.bookmarks.contains_key(mb_norm));

        // Deleting by track_id must clear stored normalized AND unnormalized alias + track:<id>.
        let r = remove(
            State(p.clone()),
            Query(Item {
                track_id: Some(1),
                ..Default::default()
            }),
        )
        .await;
        assert_eq!(r.status(), axum::http::StatusCode::OK);
        let r2 = remove(
            State(p.clone()),
            Query(Item {
                uri: Some(isrc_norm.into()),
                ..Default::default()
            }),
        )
        .await;
        assert_eq!(r2.status(), axum::http::StatusCode::OK);

        let after_off = body(super::super::songs::listing(State(p.clone())).await).await;
        assert_eq!(after_off["favourites"]["track_ids"], json!([]));
        let after_favs = body(bookmarks(State(p.clone()), Query(Default::default())).await).await;
        assert_eq!(after_favs["uris"], json!([]));
        let after_local = load(&p).unwrap();
        assert!(after_local.bookmarks.is_empty());
        assert!(
            after_local.pending.iter().any(|op| matches!(
                op,
                Pending::Bookmark { url, on: false, .. } if url == mb_raw
            )),
            "legacy alias homeserver path must also be queued for deletion"
        );
        p.close();
    }

    #[tokio::test]
    async fn believe_sync_and_post_normalization_prevent_alias_reintroduction() {
        let dir = tempfile::tempdir().unwrap();
        let mb_raw = "http://www.musicbrainz.org/recording/11111111-1111-4111-8111-111111111111";
        let mb_norm = "https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111";
        let key = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let post_raw = format!("pubky{key}/pub/social/v1/posts/0033SCZXVEPNG");
        let post_norm = format!("pubky://{key}/pub/social/v1/posts/0033SCZXVEPNG");

        std::fs::create_dir_all(dir.path().join("music")).unwrap();
        let mb_song = super::super::songs::Song {
            id: 1,
            file: "1.flac".into(),
            title: "MB Song".into(),
            artists: vec!["Artist".into()],
            album: None,
            album_artist: None,
            year: None,
            track_no: None,
            disc_no: None,
            duration_ms: Some(10_000),
            container: "flac".into(),
            format: pm_model::AudioFormat::pcm(44_100, 16, 2),
            bytes: 100,
            cover: None,
            canonical: Some(mb_norm.into()),
        };
        std::fs::write(
            dir.path().join("music/songs.json"),
            serde_json::to_vec(&vec![mb_song]).unwrap(),
        )
        .unwrap();

        let p = Phone::open(super::super::Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: Some(key.into()),
            tidal: Default::default(),
        })
        .unwrap();
        change(&p, |l| {
            l.bookmarks.insert(mb_raw.into(), 100);
            l.bookmarks.insert(post_raw.clone(), 150);
            l.known.insert("legacy_mb.json".into(), (mb_raw.into(), 100));
        })
        .unwrap();

        // GET /v1/favourites normalizes legacy post aliases as well as MB/ISRC links.
        let favs = body(bookmarks(State(p.clone()), Query(Default::default())).await).await;
        assert_eq!(favs["posts"], json!([post_norm]));
        let uris: Vec<&str> = favs["uris"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(
            !uris.contains(&post_raw.as_str()),
            "raw post alias leaked: {uris:?}"
        );

        // Simulate re-adding mb_norm locally, then write_pending clearing pending ops after writing it.
        let r = add(
            State(p.clone()),
            Json(Item {
                track_id: Some(1),
                ..Default::default()
            }),
        )
        .await;
        assert_eq!(r.status(), axum::http::StatusCode::OK);
        change(&p, |l| l.pending.clear()).unwrap();

        // A `believe` homeserver sync reads both legacy_mb.json (from l.known) and new_mb.json.
        // It must keep ONLY normalized mb_norm (newest timestamp 200) in l.bookmarks while preserving
        // legacy_mb.json in l.known so later deletes still clean both remote files.
        let mut snap = load(&p).unwrap();
        let req = apply_bookmark_snapshot(
            &mut snap,
            vec![
                (
                    "/priv/social/v1/bookmarks/legacy_mb.json".into(),
                    mb_raw.into(),
                    100,
                ),
                (
                    "/priv/social/v1/bookmarks/new_mb.json".into(),
                    mb_norm.into(),
                    200,
                ),
                (
                    "/priv/social/v1/bookmarks/post_bm.json".into(),
                    post_raw.clone(),
                    150,
                ),
            ],
            true,
            true,
            false,
        );
        assert!(!req);
        assert!(
            !snap.bookmarks.contains_key(mb_raw),
            "believe sync reintroduced legacy alias in l.bookmarks: {:?}",
            snap.bookmarks
        );
        assert_eq!(snap.bookmarks.get(mb_norm), Some(&200));
        assert!(
            !snap.bookmarks.contains_key(&post_raw),
            "believe sync kept raw post alias in l.bookmarks: {:?}",
            snap.bookmarks
        );
        assert_eq!(snap.bookmarks.get(&post_norm), Some(&150));
        assert!(snap.known.contains_key("legacy_mb.json"));

        // Persist `believe` state (preserving legacy_mb.json in l.known) and verify DELETE still
        // queues BOTH canonical and legacy remote paths.
        change(&p, |l| {
            l.bookmarks = snap.bookmarks.clone();
            l.known = snap.known.clone();
            l.pending = snap.pending.clone();
        })
        .unwrap();
        let del = remove(
            State(p.clone()),
            Query(Item {
                track_id: Some(1),
                ..Default::default()
            }),
        )
        .await;
        assert_eq!(del.status(), axum::http::StatusCode::OK);
        let final_local = load(&p).unwrap();
        assert!(!final_local.bookmarks.contains_key(mb_norm));
        assert!(!final_local.bookmarks.contains_key(mb_raw));
        let del_pending: Vec<String> = final_local
            .pending
            .iter()
            .filter_map(|op| match op {
                Pending::Bookmark { url, on: false, .. } => Some(url.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(del_pending, vec![mb_norm.to_string(), mb_raw.to_string()]);

        // A subsequent NotKnownYet sync against an empty new home queues only one normalized op per song.
        snap.bookmarks
            .insert("http://musicbrainz.org/isrc/US-RC1-76-07839".into(), 50);
        let req2 = apply_bookmark_snapshot(&mut snap, Vec::new(), true, false, true);
        assert!(req2);
        let queued_mb: Vec<&str> = snap
            .pending
            .iter()
            .filter_map(|op| match op {
                Pending::Bookmark { url, on: true, .. } if bookmark_key(url).as_ref() == mb_norm => {
                    Some(url.as_str())
                }
                _ => None,
            })
            .collect();
        assert_eq!(queued_mb, vec![mb_norm]);
        let queued_isrc: Vec<&str> = snap
            .pending
            .iter()
            .filter_map(|op| match op {
                Pending::Bookmark { url, on: true, .. }
                    if bookmark_key(url).as_ref() == "https://musicbrainz.org/isrc/USRC17607839" =>
                {
                    Some(url.as_str())
                }
                _ => None,
            })
            .collect();
        assert_eq!(queued_isrc, vec!["https://musicbrainz.org/isrc/USRC17607839"]);
        p.close();
    }
}
