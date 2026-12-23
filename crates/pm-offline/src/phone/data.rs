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
    },
    Collection {
        id: String,
    },
    Smart,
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
    #[serde(default)]
    pub playlists: BTreeMap<String, StoredCollection>,
    #[serde(default)]
    pub smart: BTreeMap<String, StoredSmart>,
    #[serde(default)]
    pub smart_rev: u64,
    #[serde(default)]
    pub following: BTreeMap<String, bool>,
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
    let urls: Vec<&String> = urls.into_iter().map(|(u, _)| u).collect();
    Json(json!({ "tracks": [], "albums": [], "artists": [], "posts": [], "other": urls, "uris": urls }))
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
        } else {
            l.bookmarks.remove(&url);
        }
        l.pending.push(Pending::Bookmark {
            url: url.clone(),
            on,
            at,
        });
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

/// Makes one pending write on the homeserver (`history`: where listens go). Returns `Ok(true)`
/// when the pending item is settled and may be dequeued, or `Ok(false)` if local state changed
/// concurrently and the operation must run again.
async fn write(acct: &Account, p: &Phone, op: &Pending, history: History) -> Result<bool, String> {
    match op {
        Pending::Bookmark { url, on: true, at } => {
            let (bm, path) = v1::bookmark_of(url, *at)?;
            acct.hs
                .write_object(&acct.session, &path, &bm)
                .await
                .map_err(|e| e.to_string())?;
            Ok(true)
        }
        Pending::Bookmark { url, on: false, .. } => {
            let path = v1::bookmark_path(url)?;
            match acct.hs.delete(&acct.session, &path).await {
                // Not there (never written, or removed elsewhere): done, as on a node
                Err(e) if e.is_not_found() => Ok(true),
                r => r.map(|()| true).map_err(|e| e.to_string()),
            }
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
                History::Off => return Ok(true),
                History::Private => v1::Root::Priv,
                History::Public => v1::Root::Pub,
            };
            let uri = pm_model::MusicUri::parse(url).map_err(|e| e.to_string())?;
            let source = match service {
                Some(name) => pm_pubky::ActivitySource::Service { name: name.clone() },
                None => pm_pubky::ActivitySource::Unknown,
            };
            let mut a = pm_pubky::Activity::new(&uri, source, *duration_ms);
            a.played_at = *at;
            let post = v1::to_v1(&pm_pubky::MusicContent::Activity(a)).map_err(|e| format!("{e:?}"))?;
            let id = id.clone().unwrap_or_else(|| pm_pubky::ids::timestamp_id(*at));
            let path = post.version_path(&id, None, root, &owner(acct)?)?;
            acct.hs
                .write_object(&acct.session, &path, &post.to_json())
                .await
                .map_err(|e| e.to_string())?;
            Ok(true)
        }
        Pending::Quality { source } => write_prefs(acct, p, source).await.map(|_| true),
        Pending::Tag {
            id,
            uri,
            label,
            on: true,
            at,
        } => {
            let (tag, computed, path) =
                pm_pubky::v1::music_tag(uri, label, *at).map_err(|e| e.to_string())?;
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
                .map_err(|e| e.to_string())?;
            let _ = change(p, |l| {
                l.tag_known.remove(id);
                if let Some(st) = l.tags.get_mut(id) {
                    st.synced = true;
                    st.path = Some(path.clone());
                }
            });
            Ok(true)
        }
        Pending::Tag { id, on: false, .. } => {
            let path = pm_pubky::tags_util::v1_tag_path(id);
            match acct.hs.delete(&acct.session, &path).await {
                Err(e) if e.is_not_found() => {}
                r => r.map_err(|e| e.to_string())?,
            }
            let _ = change(p, |l| {
                l.tag_known.remove(id);
            });
            Ok(true)
        }
        Pending::Collection { id } => write_collection(acct, p, id).await,
        Pending::Smart => write_smart_prefs(acct, p).await,
        Pending::Follow { id, on } => write_follow(acct, id, *on).await.map(|()| true),
    }
}

async fn delete_collection_dir(
    acct: &Account,
    root: v1::Root,
    vis: Visibility,
    with_session: bool,
    id: &str,
) -> Result<(), String> {
    let sess = with_session.then_some(&acct.session);
    let dir = format!("{}{id}/", v1::posts_dir(root, v1::SOCIAL_NAMESPACE));
    let listing = match acct
        .hs
        .list_tree(&acct.pubky, &dir, vis, sess, ListBounds::OWNER)
        .await
    {
        Ok(l) => l,
        Err(e) if e.is_not_found() => return Ok(()),
        Err(e) => return Err(e.to_string()),
    };
    for path in listing.entries {
        if let Err(e) = acct.hs.delete(&acct.session, &path).await {
            if !e.is_not_found() {
                return Err(e.to_string());
            }
        }
    }
    Ok(())
}

async fn write_collection(acct: &Account, p: &Phone, id: &str) -> Result<bool, String> {
    let local = load(p).map_err(|e| e.to_string())?;
    let entry = local.playlists.get(id).cloned();
    let owner_id = owner(acct)?;
    if let Some(col) = entry {
        let expected_updated = col.playlist.updated_at;
        let expected_vis = col.visibility.clone();
        let post = v1::to_v1(&MusicContent::Playlist(col.playlist.clone())).map_err(|e| format!("{e:?}"))?;
        let head_hint = col.priv_head.as_deref();
        let priv_path = post.version_path(id, head_hint, v1::Root::Priv, &owner_id)?;
        let edit_id = v1::parse_version(&priv_path)
            .map(|(_, e)| e)
            .unwrap_or_else(|| id.to_string());
        acct.hs
            .write_object(&acct.session, &priv_path, &post.to_json())
            .await
            .map_err(|e| e.to_string())?;
        let mut pub_head = None;
        if col.visibility == "public" {
            let (pub_path, pub_body) = match &post {
                v1::V1Post::Social(s) => v1::publish_plan(s, id, &edit_id, &owner_id)?,
                v1::V1Post::Music(_) => (
                    post.version_path(id, Some(&edit_id), v1::Root::Pub, &owner_id)?,
                    post.to_json(),
                ),
            };
            acct.hs
                .write_object(&acct.session, &pub_path, &pub_body)
                .await
                .map_err(|e| e.to_string())?;
            pub_head = Some(edit_id.clone());
        } else {
            delete_collection_dir(acct, v1::Root::Pub, Visibility::Public, false, id).await?;
        }
        let mut unchanged = false;
        change(p, |l| {
            if let Some(c) = l.playlists.get_mut(id) {
                c.priv_head = Some(edit_id);
                unchanged = c.visibility == expected_vis && c.playlist.updated_at == expected_updated;
                if unchanged {
                    c.pub_head = pub_head;
                    c.synced = true;
                }
            }
        })
        .map_err(|e| e.to_string())?;
        Ok(unchanged)
    } else {
        delete_collection_dir(acct, v1::Root::Pub, Visibility::Public, false, id).await?;
        delete_collection_dir(acct, v1::Root::Priv, Visibility::Private, true, id).await?;
        let still_gone = load(p).map(|l| !l.playlists.contains_key(id)).unwrap_or(false);
        Ok(still_gone)
    }
}

async fn write_smart_prefs(acct: &Account, p: &Phone) -> Result<bool, String> {
    let (smart_val, start_rev) = {
        let l = load(p).map_err(|e| e.to_string())?;
        (
            serde_json::to_value(&l.smart).map_err(|e| e.to_string())?,
            l.smart_rev,
        )
    };
    let mut prefs = acct
        .hs
        .read_prefs(&acct.session)
        .await
        .map_err(|e| e.to_string())?
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({ "version": 1 }));
    // Apply any newer remote quality change before moving prefs_at past it
    let _ = apply_if_newer(p, &prefs)?;
    let now = (pm_pubky::ids::now_micros() / 1000) as u64;
    let at = (prefs["updated_at"].as_u64().unwrap_or(0) + 1).max(now);
    prefs["smart_collections"] = smart_val;
    prefs["updated_at"] = json!(at);
    acct.hs
        .write_prefs(&acct.session, &prefs)
        .await
        .map_err(|e| e.to_string())?;
    let mut same_rev = false;
    change(p, |l| {
        l.prefs_at = at;
        same_rev = l.smart_rev == start_rev;
    })
    .map_err(|e| e.to_string())?;
    Ok(same_rev)
}

async fn write_follow(acct: &Account, id: &str, on: bool) -> Result<(), String> {
    acct.hs
        .write_follow(&acct.session, id, on)
        .await
        .map_err(|e| e.to_string())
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
    let remote = apply_if_newer(p, &prefs)?;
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
        l.prefs_at = at;
        if let Some((_, Some(sm))) = remote {
            if !l.pending.iter().any(|op| matches!(op, Pending::Smart)) {
                l.smart = sm;
            }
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
    let Some((at, smart_update)) = apply_if_newer(p, prefs)? else {
        return Ok(false);
    };
    change(p, |l| {
        l.prefs_at = at;
        if let Some(sm) = smart_update {
            if !l.pending.iter().any(|op| matches!(op, Pending::Smart)) {
                l.smart = sm;
            }
        }
    })
    .map_err(|e| e.to_string())?;
    Ok(true)
}

/// The qualities in `prefs` applied here when it is newer than what the phone last took or wrote
/// (`Some`: its `updated_at` and any remote `smart_collections` snapshot to store atomically with
/// `prefs_at`). An error when what the phone keeps can't be read or the qualities can't be saved:
/// then nothing changed.
#[allow(clippy::type_complexity)]
fn apply_if_newer(
    p: &Phone,
    prefs: &Value,
) -> Result<Option<(u64, Option<BTreeMap<String, StoredSmart>>)>, String> {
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
    let smart_update = parse_remote_smart(&l, prefs);
    Ok(Some((at, smart_update)))
}

fn parse_remote_smart(l: &Local, prefs: &Value) -> Option<BTreeMap<String, StoredSmart>> {
    if l.pending.iter().any(|op| matches!(op, Pending::Smart)) {
        return None;
    }
    let obj = prefs.get("smart_collections")?.as_object()?;
    serde_json::from_value(Value::Object(obj.clone())).ok()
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
}

/// The pending writes, in order (one that fails stops the rest until the next sync), then the
/// Bookmarks as the homeserver has them (with what is still pending on top), then prefs.json.
pub async fn sync(p: &Phone, acct: &Account) -> Report {
    let mut r = write_pending(p, acct).await;
    // Can't be read: nothing more (write_pending said why)
    let Ok(known) = load(p).map(|l| l.known) else {
        return r;
    };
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
    sync_collections(p, acct).await;
    r.left = load(p).map_or(0, |l| l.pending.len());
    r
}

async fn sync_tags(p: &Phone, acct: &Account) {
    let Ok(known) = load(p).map(|l| {
        let mut k: HashSet<String> = l.tag_known.into_iter().collect();
        k.extend(l.tags.keys().cloned());
        k
    }) else {
        return;
    };
    let Ok(remote) = acct.hs.read_music_tags_in(&acct.pubky, &known, true, true).await else {
        return;
    };
    let v1_present: Option<HashSet<String>> = match acct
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
        Ok(listing) if listing.complete => Some(
            listing
                .entries
                .iter()
                .filter_map(|path| v1::tag_id_of(path).map(str::to_string))
                .collect(),
        ),
        _ => None,
    };
    let _ = change(p, |l| {
        for id in remote.not_music {
            l.tag_known.insert(id);
        }
        // Only non-music tag IDs belong in tag_known; remove any active music tag IDs so
        // remote deletes / re-tags can be observed cleanly on future passes.
        for rt in remote.tags {
            l.tag_known.remove(&rt.id);
            let entry = l.tags.entry(rt.id).or_insert(StoredTag {
                uri: rt.uri,
                label: rt.label,
                created_at: rt.created_at,
                synced: true,
                path: Some(rt.path.clone()),
            });
            if entry.path.is_none() {
                entry.path = Some(rt.path);
            }
        }
        let pending_ids: HashSet<String> = l
            .pending
            .iter()
            .filter_map(|op| match op {
                Pending::Tag { id, .. } => Some(id.clone()),
                _ => None,
            })
            .collect();
        if let Some(present) = &v1_present {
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
        let ops = l.pending.clone();
        for op in &ops {
            if let Pending::Tag {
                id,
                uri,
                label,
                on,
                at,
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
    });
}

async fn sync_collections(p: &Phone, acct: &Account) {
    let Ok((priv_heads, priv_complete)) = acct
        .hs
        .v1_heads(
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
    let mut fetched = Vec::new();
    let mut vis_updates: Vec<(String, Option<String>)> = Vec::new();
    let priv_ids: HashSet<String> = priv_heads.keys().cloned().collect();
    for (id, head) in priv_heads {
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
    let has_prunable = priv_complete && existing.iter().any(|(id, c)| c.synced && !priv_ids.contains(id));
    if fetched.is_empty() && vis_updates.is_empty() && !has_prunable {
        return;
    }
    let _ = change(p, |l| {
        let pending_ids: HashSet<String> = l
            .pending
            .iter()
            .filter_map(|op| match op {
                Pending::Collection { id } => Some(id.clone()),
                _ => None,
            })
            .collect();
        if priv_complete {
            l.playlists
                .retain(|id, c| !c.synced || pending_ids.contains(id) || priv_ids.contains(id));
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
            if !pending_ids.contains(&sc.id) {
                l.playlists.insert(sc.id.clone(), sc);
            }
        }
    });
}

/// The waiting writes, in order (one that fails stops the rest until the next sync). When what
/// the phone keeps can't be read, none (logged).
pub async fn write_pending(p: &Phone, acct: &Account) -> Report {
    let mut r = Report::default();
    // Read once a pass, when a listen waits
    let mut history = None;
    loop {
        let next = match load(p) {
            Ok(l) => l.pending.first().cloned(),
            Err(e) => {
                tracing::warn!("phone mode: nothing is written to the homeserver: {e}");
                break;
            }
        };
        let Some(mut op) = next else { break };
        // A listen gets its id now, its write time, kept should this try fail
        if let Pending::Listen { id: None, .. } = &op {
            let new = pm_pubky::ids::timestamp_id(pm_pubky::ids::now_micros());
            // Never written without its id kept (a retry must land on the same post)
            if change(p, |l| {
                if let Some(Pending::Listen { id, .. }) = l.pending.first_mut() {
                    id.get_or_insert(new);
                }
            })
            .is_err()
            {
                break;
            }
            match load(p).ok().and_then(|l| l.pending.first().cloned()) {
                Some(o) => op = o,
                None => break,
            }
        }
        if matches!(op, Pending::Listen { .. }) && history.is_none() {
            match read_history(acct).await {
                Ok(h) => history = Some(h),
                Err(e) => {
                    tracing::warn!("phone mode: a write waits for the homeserver: {e}");
                    break;
                }
            }
        }
        let wrote = match &op {
            Pending::Quality { source } => write_prefs(acct, p, source).await.map(|q| (true, Some(q))),
            _ => write(acct, p, &op, history.unwrap_or(History::Private))
                .await
                .map(|settled| (settled, None)),
        };
        match wrote {
            Ok((settled, quality_wrote)) => {
                // A quality set here meanwhile isn't written yet: its entry stays, and goes again
                let _one = quality_wrote
                    .as_ref()
                    .map(|_| p.quality_lock.lock().unwrap_or_else(|e| e.into_inner()));
                let done = match (&op, &quality_wrote) {
                    (Pending::Quality { source }, Some(q)) => quality_done(p, source, q),
                    _ => settled,
                };
                // Not kept: written again next time (the same path, the same content)
                if change(p, |l| {
                    if done && l.pending.first() == Some(&op) {
                        l.pending.remove(0);
                    }
                })
                .is_err()
                {
                    break;
                }
                r.written += 1;
            }
            Err(e) => {
                tracing::warn!("phone mode: a write waits for the homeserver: {e}");
                break;
            }
        }
    }
    r.left = load(p).map_or(0, |l| l.pending.len());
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
            playlists: Default::default(),
            smart: Default::default(),
            smart_rev: 0,
            following: Default::default(),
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

        // When Pending::Smart is waiting locally, a newer remote smart snapshot does not overwrite it
        change(&p, |l| l.pending.push(Pending::Smart)).unwrap();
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
