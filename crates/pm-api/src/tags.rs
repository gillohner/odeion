//! The user's music tags: social v1 tags on canonical music URLs in
//! `/pub/social/v1/tags/` (ADR 0011, 0014). Tags are public by nature, so the node writes
//! one only on an explicit action, keeps the working copy in the library's
//! `tags` table and pushes it with the sync. Nexus indexes them as resource tags and Pinakes
//! reads them, which is what Discover reads back.

use crate::accounts::{Caller, Role};
use crate::bookmarks::canonical_for;
use crate::state::NodeState;
use crate::types::*;
use crate::{ApiError, ApiResult};
use axum::extract::{Extension, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_library::{Library, TagRow};
use pm_model::MusicUri;
use pubky_social_specs::PubkySocialTag;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

/// Trim and lowercase a label, then validate it as a social v1 tag for any valid URL; returns
/// the tag object (with the normalized label) and its id (the hash of `url:label`).
pub(crate) fn make_tag_url(url: &str, label: &str) -> Result<(PubkySocialTag, String), ApiError> {
    pm_pubky::tags_util::make_tag_url(url, label)
        .map_err(|e| ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, e))
}

/// Trim and lowercase a label, then validate it as a social v1 tag; returns the tag object
/// (with the normalized label) and its id (the hash of `uri:label`).
pub(crate) fn make_tag(uri: &MusicUri, label: &str) -> Result<(PubkySocialTag, String), ApiError> {
    make_tag_url(&uri.to_url(), label)
}

/// The taggable URL for an item reference: either a public Pubky post URI (e.g. a shared
/// collection) or a canonical music URL from the library/lookup.
fn target_url(lib: &Library, r: &ItemRef) -> Result<String, ApiError> {
    if let Some(post) = r.uri.as_deref().and_then(pm_pubky::schemas::post_uri) {
        return Ok(post);
    }
    Ok(canonical_for(lib, r)?.to_url())
}

fn target(r: &TagRef) -> ItemRef {
    ItemRef {
        uri: r.uri.clone(),
        track_id: r.track_id,
        album_id: r.album_id,
        artist_id: r.artist_id,
        at: None,
    }
}

fn rows_for(lib: &Library, owner_z32: Option<&str>, uri: Option<&str>) -> Result<Vec<TagEntry>, ApiError> {
    Ok(lib
        .list_tags(uri)?
        .into_iter()
        .map(|t: TagRow| {
            let stays = !is_bulk_editable_uri(lib, owner_z32, &t.uri);
            TagEntry {
                uri: t.uri,
                label: t.label,
                created_at: t.created_at,
                synced: t.synced_at.is_some(),
                pending: false,
                stays,
            }
        })
        .collect())
}

// ---- tags on songs not matched yet: ordinary Pubky tags, published once matched ----

/// `{track id: [(label, created_at)]}`.
const PENDING_KEY: &str = "tags.pending";

type Pending = std::collections::BTreeMap<i64, Vec<(String, i64)>>;

fn pending(lib: &Library) -> Pending {
    lib.get_setting(PENDING_KEY)
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_str(&v).ok())
        .unwrap_or_default()
}

fn store_pending(lib: &Library, p: &Pending) -> Result<(), ApiError> {
    if p.is_empty() {
        lib.delete_setting(PENDING_KEY)?;
    } else {
        lib.set_setting(
            PENDING_KEY,
            &serde_json::to_string(p).expect("pending serializes"),
        )?;
    }
    Ok(())
}

/// The library song a reference names when it has no identity yet.
fn unmatched_track(lib: &Library, r: &TagRef) -> Result<Option<i64>, ApiError> {
    if r.uri.as_deref().is_some_and(|u| !u.trim().is_empty()) {
        return Ok(None);
    }
    let Some(id) = r.track_id else { return Ok(None) };
    let t = lib
        .get_track(pm_model::TrackId(id))?
        .ok_or_else(|| ApiError::not_found(format!("track {id}")))?;
    Ok(t.publishable_uri().is_none().then_some(id))
}

/// A label as pubky.app keeps it (lowercase, trimmed, validated).
pub(crate) fn normal_label(label: &str) -> Result<String, ApiError> {
    pm_pubky::tags_util::normal_label(label).map_err(|e| ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, e))
}

/// The label a person means among those they `have`: as written, else in small letters, else
/// without a leading `#` (other apps, and older versions, may have kept one).
pub(crate) fn stored_label<'a>(have: impl Iterator<Item = &'a str>, asked: &str) -> Result<String, ApiError> {
    pm_pubky::tags_util::stored_label(have, asked).map_err(ApiError::bad_request)
}

/// The labels a rename or merge into `to` takes the place of.
pub(crate) fn source_labels<'a>(
    have: impl Iterator<Item = &'a str>,
    sources: &[String],
    to: &str,
) -> Result<HashSet<String>, ApiError> {
    pm_pubky::tags_util::source_labels(have, sources, to).map_err(ApiError::bad_request)
}

fn listener(c: &Caller) -> Option<&str> {
    (c.role == Role::Listener).then_some(c.key.as_deref()).flatten()
}

/// Labels waiting on unmatched library tracks, keyed by `track_id`.
pub(crate) fn pending_labels(lib: &Library) -> std::collections::HashMap<i64, Vec<String>> {
    pending(lib)
        .into_iter()
        .map(|(id, list)| (id, list.into_iter().map(|(l, _)| l).collect()))
        .collect()
}

/// Pending tags whose song has been matched since become ordinary tags (pushed by the sync).
pub(crate) fn promote_pending(lib: &Library) -> Result<usize, ApiError> {
    let mut p = pending(lib);
    if p.is_empty() {
        return Ok(0);
    }
    let mut done = 0;
    let ids: Vec<i64> = p.keys().copied().collect();
    for id in ids {
        match lib.get_track(pm_model::TrackId(id))? {
            None => {
                p.remove(&id);
            }
            Some(t) => {
                if let Some(uri) = t.publishable_uri() {
                    for (label, _) in p.remove(&id).unwrap_or_default() {
                        let (tag, tid) = make_tag(uri, &label)?;
                        lib.add_tag(&tid, &tag.uri, &tag.label, tag.created_at)?;
                        done += 1;
                    }
                }
            }
        }
    }
    store_pending(lib, &p)?;
    Ok(done)
}

// ---- the files' genres as Pubky tags (opt-in) ----

/// "Publish my files' genres as tags" (off by default; public, like the Roon import).
pub const GENRE_TAGS_KEY: &str = "tags.publish_genres";

pub(crate) fn genre_tags_on(lib: &Library) -> bool {
    lib.get_setting(GENRE_TAGS_KEY)
        .ok()
        .flatten()
        .is_some_and(|v| v == "1")
}

/// The genre tags the owner took off or renamed while their genres are published: not made again.
/// Switching the option off and on starts anew.
#[derive(Debug, Default, serde::Serialize, serde::Deserialize)]
struct GenresOff {
    /// Everywhere (a label renamed, merged or removed as a whole).
    #[serde(default)]
    labels: HashSet<String>,
    /// On one item, as `uri label`.
    #[serde(default)]
    items: HashSet<String>,
}

pub(crate) const GENRES_OFF_KEY: &str = "tags.genres_off";

fn genres_off(lib: &Library) -> GenresOff {
    lib.get_setting(GENRES_OFF_KEY)
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_str(&v).ok())
        .unwrap_or_default()
}

fn change_genres_off(lib: &Library, change: impl FnOnce(&mut GenresOff)) -> Result<(), ApiError> {
    if genre_tags_on(lib) {
        let mut off = genres_off(lib);
        change(&mut off);
        lib.set_setting(
            GENRES_OFF_KEY,
            &serde_json::to_string(&off).expect("labels serialize"),
        )?;
    }
    Ok(())
}

/// Tag every matched song with its files' genres (once each; idempotent). Returns how many
/// tags were added.
pub(crate) fn publish_genres(lib: &Library) -> Result<usize, ApiError> {
    let off = genres_off(lib);
    let existing: std::collections::HashSet<(String, String)> = lib
        .list_tags(None)?
        .into_iter()
        .map(|t| (t.uri, t.label))
        .collect();
    let mut added = 0;
    let mut after = None;
    loop {
        let page = lib.list_tracks(after, 1000)?;
        if page.is_empty() {
            break;
        }
        after = page.last().and_then(|t| t.id);
        for t in page {
            let Some(uri) = t.publishable_uri() else { continue };
            let url = uri.to_url();
            for g in &t.genres {
                let Ok((tag, id)) = make_tag(uri, g) else { continue };
                if existing.contains(&(url.clone(), tag.label.clone()))
                    || off.labels.contains(&tag.label)
                    || off.items.contains(&format!("{url} {}", tag.label))
                {
                    continue;
                }
                lib.add_tag(&id, &tag.uri, &tag.label, tag.created_at)?;
                added += 1;
            }
        }
    }
    Ok(added)
}

/// Before each sync: pending tags of songs matched since, and (when switched on) new genre tags.
pub(crate) fn before_sync(lib: &Library) {
    if let Err(e) = promote_pending(lib) {
        tracing::warn!("pending tags: {}", e.message);
    }
    if genre_tags_on(lib) {
        if let Err(e) = publish_genres(lib) {
            tracing::warn!("genre tags: {}", e.message);
        }
    }
}

/// `GET /v1/tags` (all of mine) or `?uri=|track_id=|album_id=|artist_id=` (one object).
pub(crate) async fn list(
    State(s): State<Arc<NodeState>>,
    Extension(c): Extension<Caller>,
    Query(r): Query<TagRef>,
) -> Result<Response, ApiError> {
    let has_target = r.uri.is_some() || r.track_id.is_some() || r.album_id.is_some() || r.artist_id.is_some();
    if let Some(key) = listener(&c) {
        let filter_uri = if !has_target {
            None
        } else {
            let lib = s.library.lock().expect("library poisoned");
            match target_url(&lib, &target(&r)) {
                Ok(u) => Some(u),
                Err(e) if e.status == StatusCode::UNPROCESSABLE_ENTITY => {
                    return Ok(Json(Tags {
                        uri: None,
                        tags: Vec::new(),
                        needs_match: true,
                        homeserver: None,
                    })
                    .into_response())
                }
                Err(e) => return Err(e),
            }
        };
        let res = crate::personal_tags::list(&s, key, filter_uri.as_deref()).await?;
        return Ok(res.into_response());
    }
    let lib = s.library.lock().expect("library poisoned");
    let owner = crate::playlists::owner_z32(&s, &lib);
    if !has_target {
        let mut tags = rows_for(&lib, owner.as_deref(), None)?;
        if r.include_pending.unwrap_or(false) {
            for (tid, list) in pending(&lib) {
                for (label, created_at) in list {
                    tags.push(TagEntry {
                        uri: format!("track:{tid}"),
                        label,
                        created_at,
                        synced: false,
                        pending: true,
                        stays: false,
                    });
                }
            }
        }
        return Ok(Json(Tags {
            uri: None,
            tags,
            ..Default::default()
        })
        .into_response());
    }
    promote_pending(&lib)?;
    if let Some(id) = unmatched_track(&lib, &r)? {
        let tags = pending(&lib)
            .remove(&id)
            .unwrap_or_default()
            .into_iter()
            .map(|(label, created_at)| TagEntry {
                uri: format!("track:{id}"),
                label,
                created_at,
                synced: false,
                pending: true,
                stays: false,
            })
            .collect();
        return Ok(Json(Tags {
            uri: None,
            tags,
            ..Default::default()
        })
        .into_response());
    }
    // An item with no identity yet (an album or artist without a MusicBrainz id) has no tags yet
    let url = match target_url(&lib, &target(&r)) {
        Ok(u) => u,
        Err(e) if e.status == StatusCode::UNPROCESSABLE_ENTITY => {
            return Ok(Json(Tags {
                uri: None,
                tags: Vec::new(),
                needs_match: true,
                homeserver: None,
            })
            .into_response())
        }
        Err(e) => return Err(e),
    };
    Ok(Json(Tags {
        tags: rows_for(&lib, owner.as_deref(), Some(&url))?,
        uri: Some(url),
        ..Default::default()
    })
    .into_response())
}

/// `PUT /v1/tags {uri|track_id|album_id|artist_id, label}`.
pub(crate) async fn put(
    State(s): State<Arc<NodeState>>,
    Extension(c): Extension<Caller>,
    Json(r): Json<TagRef>,
) -> Result<Response, ApiError> {
    let label = r.label.clone().unwrap_or_default();
    if let Some(key) = listener(&c) {
        let url = {
            let lib = s.library.lock().expect("library poisoned");
            target_url(&lib, &target(&r))?
        };
        crate::suggested_tags::mark_wanted_uri(&s, &url, key, "track", "tag", None, &[]);
        return crate::personal_tags::put(&s, key, &url, &label).await;
    }
    let (url, post_id_opt, known_collection, local_public) = {
        let lib = s.library.lock().expect("library poisoned");
        // A song not matched yet: the tag waits and is published once it is
        if let Some(id) = unmatched_track(&lib, &r)? {
            let label = normal_label(&label)?;
            let mut p = pending(&lib);
            let list = p.entry(id).or_default();
            if !list.iter().any(|(l, _)| *l == label) {
                list.push((label.clone(), crate::playlists::now_micros()));
            }
            store_pending(&lib, &p)?;
            drop(lib);
            crate::home::invalidate_caller(&s, None, &["similar-people", "yours"]);
            s.notify_library();
            return Ok(Json(TagChanged {
                uri: format!("track:{id}"),
                label,
                tagged: true,
                removed: None,
                kept: 0,
            })
            .into_response());
        }
        let url = target_url(&lib, &target(&r))?;
        let pid =
            crate::playlists::owner_z32(&s, &lib).and_then(|me| crate::playlists::own_post_id(&url, &me));
        let (known_collection, local_public) = match &pid {
            Some(id) => {
                let post = lib.get_music_post(id)?;
                let local_col = post
                    .as_ref()
                    .is_some_and(|row| !row.deleted && row.kind == pm_pubky::schemas::post::TYPE_PLAYLIST);
                let local_pub = post.as_ref().is_some_and(|row| {
                    !row.deleted
                        && row.kind == pm_pubky::schemas::post::TYPE_PLAYLIST
                        && row.visibility == "public"
                });
                (
                    local_col || crate::bookmarks::known_collections(&lib).contains(&url),
                    local_pub,
                )
            }
            None => (false, false),
        };
        (url, pid, known_collection, local_public)
    };
    if let Some(post_id) = post_id_opt {
        if !known_collection {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "make this collection public before tagging it",
            ));
        }
        let public_state = match crate::sync::owner_io(&s) {
            Some(io) => io.has_public_post(&post_id).await,
            None => pm_pubky::homeserver::PublicPostState::Unknown,
        };
        match public_state {
            pm_pubky::homeserver::PublicPostState::Yes => {}
            pm_pubky::homeserver::PublicPostState::No => {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    if local_public {
                        "this collection’s public copy isn’t on your homeserver yet; wait a moment and try again"
                    } else {
                        "make this collection public before tagging it"
                    },
                ));
            }
            pm_pubky::homeserver::PublicPostState::Unknown => {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "your homeserver didn’t answer to confirm this collection is public; try again",
                ));
            }
        }
    }
    let (url, label) = {
        let lib = s.library.lock().expect("library poisoned");
        let (tag, id) = make_tag_url(&url, &normal_label(&label)?)?;
        lib.add_tag(&id, &tag.uri, &tag.label, tag.created_at)?;
        change_genres_off(&lib, |off| {
            off.items.remove(&format!("{} {}", tag.uri, tag.label));
        })?;
        (tag.uri, tag.label)
    };
    crate::home::invalidate_caller(&s, None, &["similar-people", "yours"]);
    if let Some(tid) = r.track_id {
        crate::suggested_tags::mark_wanted_track_id(&s, tid, "", "tag");
    } else {
        crate::suggested_tags::mark_wanted_uri(&s, &url, "", "track", "tag", None, &[]);
    }
    s.notify_library();
    Ok(Json(TagChanged {
        uri: url,
        label,
        tagged: true,
        removed: None,
        kept: 0,
    })
    .into_response())
}

/// `POST /v1/tags/bulk {label, album_id?|artist_id?}`: tag every track in
/// scope that has a publishable identity. One social v1 tag per canonical
/// URL, pushed by the sync; Pinakes then joins each to its group across
/// services (`also_on`). An explicit action, never automatic (ADR 0011).
pub(crate) async fn bulk(
    State(s): State<Arc<NodeState>>,
    Extension(c): Extension<Caller>,
    Json(r): Json<BulkTag>,
) -> Result<Response, ApiError> {
    let label = normal_label(&r.label)?;
    if listener(&c).is_some() && r.album_id.is_none() && r.artist_id.is_none() {
        return Err(ApiError::bad_request("album_id or artist_id is required"));
    }
    let tracks = {
        let lib = s.library.lock().expect("library poisoned");
        if let Some(a) = r.album_id {
            lib.album_tracks(a)?
        } else if let Some(ar) = r.artist_id {
            lib.artist_tracks(ar)?
        } else {
            let mut v = Vec::new();
            let mut after = None;
            loop {
                let page = lib.list_tracks(after, 1000)?;
                if page.is_empty() {
                    break;
                }
                after = page.last().and_then(|t| t.id);
                v.extend(page);
            }
            v
        }
    };
    tag_tracks(&s, &c, tracks, label, false).await
}

/// `POST /v1/tags/tracks {label, track_ids}`: one label on the songs picked. A route of its own: a
/// node from before it answers 404, while its `/tags/bulk` would not know `track_ids` and take
/// their absence for the whole library.
pub(crate) async fn tracks(
    State(s): State<Arc<NodeState>>,
    Extension(c): Extension<Caller>,
    Json(r): Json<TrackTag>,
) -> Result<Response, ApiError> {
    let label = normal_label(&r.label)?;
    if r.track_ids.is_empty() || r.track_ids.len() > 2000 {
        return Err(ApiError::bad_request("1 to 2000 track_ids per request"));
    }
    let tracks = {
        let lib = s.library.lock().expect("library poisoned");
        let mut seen = HashSet::with_capacity(r.track_ids.len());
        let mut v = Vec::with_capacity(r.track_ids.len());
        for &id in r.track_ids.iter().filter(|id| seen.insert(**id)) {
            v.extend(lib.get_track(pm_model::TrackId(id))?);
        }
        v
    };
    tag_tracks(&s, &c, tracks, label, true).await
}

/// (`keep`: a song of the owner's not matched yet keeps the tag until it is, as with one song; not
/// when a whole album, artist or library is asked for)
async fn tag_tracks(
    s: &Arc<NodeState>,
    c: &Caller,
    tracks: Vec<pm_model::Track>,
    label: String,
    keep: bool,
) -> Result<Response, ApiError> {
    if let Some(key) = listener(c) {
        return crate::personal_tags::bulk(s, key, tracks, &label).await;
    }
    let mut out = BulkTagged {
        label: label.clone(),
        ..Default::default()
    };
    {
        let lib = s.library.lock().expect("library poisoned");
        let existing: HashSet<String> = lib
            .list_tags(None)?
            .into_iter()
            .filter(|t| t.label == label)
            .map(|t| t.uri)
            .collect();
        let mut done: HashSet<String> = HashSet::new();
        let mut waits = pending(&lib);
        for t in tracks {
            let Some(uri) = t.publishable_uri() else {
                match t.id.filter(|_| keep) {
                    Some(id) => {
                        let list = waits.entry(id.0).or_default();
                        if !list.iter().any(|(l, _)| *l == label) {
                            list.push((label.clone(), crate::playlists::now_micros()));
                        }
                        out.waiting_match += 1;
                    }
                    None => out.skipped_no_identity += 1,
                }
                continue;
            };
            let url = uri.to_url();
            if !done.insert(url.clone()) {
                continue;
            }
            if existing.contains(&url) {
                out.already += 1;
                continue;
            }
            let (tag, id) = make_tag(uri, &label)?;
            lib.add_tag(&id, &tag.uri, &tag.label, tag.created_at)?;
            out.tagged += 1;
        }
        if out.waiting_match > 0 {
            store_pending(&lib, &waits)?;
        }
    }
    if out.tagged + out.waiting_match > 0 {
        crate::home::invalidate_caller(s, None, &["similar-people", "yours"]);
        s.notify_library();
    }
    Ok(Json(out).into_response())
}

/// `DELETE /v1/tags?...&label=` (one item, or all items with `label` when no target is given).
/// The owner's tombstones go to the homeserver with the next sync, the older folders included.
pub(crate) async fn delete(
    State(s): State<Arc<NodeState>>,
    Extension(c): Extension<Caller>,
    Query(r): Query<TagRef>,
) -> Result<Response, ApiError> {
    let asked = r.label.clone().unwrap_or_default();
    if asked.trim().trim_start_matches('#').is_empty() {
        return Err(ApiError::bad_request("label is required"));
    }
    let has_target = r.uri.is_some() || r.track_id.is_some() || r.album_id.is_some() || r.artist_id.is_some();
    if let Some(key) = listener(&c) {
        let target_uri = if has_target {
            let lib = s.library.lock().expect("library poisoned");
            Some(target_url(&lib, &target(&r))?)
        } else {
            None
        };
        return crate::personal_tags::delete(&s, key, target_uri.as_deref(), &asked).await;
    }
    let (uri, label, removed, kept) = {
        let lib = s.library.lock().expect("library poisoned");
        let waits = pending(&lib);
        if !has_target {
            let all = lib.list_tags(None)?;
            let owner = crate::playlists::owner_z32(&s, &lib);
            let editable: Vec<&TagRow> = all
                .iter()
                .filter(|t| is_bulk_editable_uri(&lib, owner.as_deref(), &t.uri))
                .collect();
            let label = stored_label(
                editable
                    .iter()
                    .map(|t| t.label.as_str())
                    .chain(waits.values().flatten().map(|(l, _)| l.as_str())),
                &asked,
            )
            .or_else(|_| stored_label(all.iter().map(|t| t.label.as_str()), &asked))?;
            let kept = all
                .iter()
                .filter(|t| t.label == label && !is_bulk_editable_uri(&lib, owner.as_deref(), &t.uri))
                .map(|t| t.uri.as_str())
                .collect::<HashSet<_>>()
                .len();
            let mut removed = 0usize;
            for row in editable.into_iter().filter(|t| t.label == label) {
                if lib.remove_tag(&row.uri, &row.label)? {
                    removed += 1;
                }
            }
            removed += drop_pending(&lib, waits, |_, l| l == label)?;
            change_genres_off(&lib, |off| {
                off.labels.insert(label.clone());
            })?;
            (String::new(), label, Some(removed), kept)
        } else if let Some(id) = unmatched_track(&lib, &r)? {
            let have = waits.get(&id).into_iter().flatten().map(|(l, _)| l.as_str());
            let label = stored_label(have, &asked)?;
            drop_pending(&lib, waits, |t, l| t == id && l == label)?;
            (format!("track:{id}"), label, None, 0)
        } else {
            let url = target_url(&lib, &target(&r))?;
            let have = lib.list_tags(Some(&url))?;
            let label = stored_label(have.iter().map(|t| t.label.as_str()), &asked)?;
            lib.remove_tag(&url, &label)?;
            change_genres_off(&lib, |off| {
                off.items.insert(format!("{url} {label}"));
            })?;
            (url, label, None, 0)
        }
    };
    crate::home::invalidate_caller(&s, None, &["similar-people", "yours"]);
    s.notify_library();
    Ok(Json(TagChanged {
        uri,
        label,
        tagged: false,
        removed,
        kept,
    })
    .into_response())
}

/// Takes the waiting tags `gone(track, label)` out; how many there were.
fn drop_pending(lib: &Library, mut p: Pending, gone: impl Fn(i64, &str) -> bool) -> Result<usize, ApiError> {
    let mut n = 0;
    for (id, list) in p.iter_mut() {
        let had = list.len();
        list.retain(|(l, _)| !gone(*id, l));
        n += had - list.len();
    }
    p.retain(|_, list| !list.is_empty());
    if n > 0 {
        store_pending(lib, &p)?;
    }
    Ok(n)
}

/// Leave tags on public posts that are not known collections untouched in bulk Rename, Merge,
/// and Remove everywhere (`FIX-collections-1315-r3.md` Rule 7 / `t 8`).
fn is_bulk_editable_uri(lib: &Library, owner_z32: Option<&str>, uri: &str) -> bool {
    if pm_pubky::schemas::post_uri(uri).is_none() {
        return true;
    }
    if crate::bookmarks::known_collections(lib).contains(uri) {
        return true;
    }
    owner_z32
        .and_then(|me| crate::playlists::own_post_id(uri, me))
        .is_some_and(|pid| {
            lib.get_music_post(&pid)
                .ok()
                .flatten()
                .is_some_and(|r| !r.deleted && r.kind == pm_pubky::schemas::post::TYPE_PLAYLIST)
        })
}

/// Renames or merges the owner's tags here, all new ones before any old one goes; the next sync
/// carries it to the homeserver in the same order.
fn owner_rename_or_merge(s: &NodeState, sources: &[String], to: &str) -> ApiResult<TagEditReport> {
    let to_label = normal_label(to)?;
    let mut out = TagEditReport {
        to: to_label.clone(),
        ..Default::default()
    };
    {
        let lib = s.library.lock().expect("library poisoned");
        let all = lib.list_tags(None)?;
        let owner = crate::playlists::owner_z32(s, &lib);
        let editable: Vec<&TagRow> = all
            .iter()
            .filter(|t| is_bulk_editable_uri(&lib, owner.as_deref(), &t.uri))
            .collect();
        let mut waits = pending(&lib);
        let from = source_labels(
            editable
                .iter()
                .map(|t| t.label.as_str())
                .chain(waits.values().flatten().map(|(l, _)| l.as_str())),
            sources,
            &to_label,
        )?;
        let old: Vec<&TagRow> = editable.into_iter().filter(|t| from.contains(&t.label)).collect();
        let mut have: HashSet<&str> = all
            .iter()
            .filter(|t| t.label == to_label)
            .map(|t| t.uri.as_str())
            .collect();
        let mut built = Vec::new();
        for row in &old {
            if have.insert(&row.uri) {
                let valid_url = MusicUri::parse(&row.uri)
                    .map(|u| u.to_url())
                    .ok()
                    .or_else(|| pm_pubky::schemas::post_uri(&row.uri))
                    .ok_or_else(|| ApiError::bad_request(format!("{}: unsupported tag target", row.uri)))?;
                built.push(make_tag_url(&valid_url, &to_label)?);
            }
        }
        for (tag, id) in built {
            lib.add_tag(&id, &tag.uri, &tag.label, tag.created_at)?;
            out.added += 1;
        }
        for list in waits.values_mut() {
            if list.iter().any(|(l, _)| from.contains(l)) {
                out.updated += 1;
                if !list.iter().any(|(l, _)| *l == to_label) {
                    list.push((to_label.clone(), crate::playlists::now_micros()));
                }
            }
        }
        out.updated += old.iter().map(|t| &t.uri).collect::<HashSet<_>>().len();
        for row in old {
            out.removed += usize::from(lib.remove_tag(&row.uri, &row.label)?);
        }
        out.removed += drop_pending(&lib, waits, |_, l| from.contains(l))?;
        change_genres_off(&lib, |off| off.labels.extend(from))?;
    }
    if out.updated > 0 {
        crate::home::invalidate_caller(s, None, &["similar-people", "yours"]);
        s.notify_library();
    }
    Ok(Json(out))
}

/// `POST /v1/tags/rename { from, to }`.
pub(crate) async fn rename(
    State(s): State<Arc<NodeState>>,
    Extension(c): Extension<Caller>,
    Json(body): Json<TagRename>,
) -> Result<Response, ApiError> {
    if body.from.trim().is_empty() {
        return Err(ApiError::bad_request("from is required"));
    }
    if let Some(key) = listener(&c) {
        return crate::personal_tags::rename_or_merge(&s, key, &[body.from], &body.to).await;
    }
    Ok(owner_rename_or_merge(&s, &[body.from], &body.to)?.into_response())
}

/// `POST /v1/tags/merge { sources, to }`.
pub(crate) async fn merge(
    State(s): State<Arc<NodeState>>,
    Extension(c): Extension<Caller>,
    Json(body): Json<TagMerge>,
) -> Result<Response, ApiError> {
    if body.sources.is_empty() || body.sources.len() > 20 {
        return Err(ApiError::bad_request("1 to 20 source tags"));
    }
    if let Some(key) = listener(&c) {
        return crate::personal_tags::rename_or_merge(&s, key, &body.sources, &body.to).await;
    }
    Ok(owner_rename_or_merge(&s, &body.sources, &body.to)?.into_response())
}

/// How long the suggestions wait for what followed people tagged.
const NEXUS_WAIT: std::time::Duration = std::time::Duration::from_millis(if cfg!(test) { 500 } else { 3000 });

/// The labels people `viewer` follows put on `url`, the most used first. (Nexus's own
/// `relationship` on a tag says whether the viewer used it, not whether they follow someone who did.)
async fn followed_tags(s: &NodeState, url: &str, viewer: &str) -> Vec<TagSuggestion> {
    let Some(d) = s.discovery() else {
        return Vec::new();
    };
    let nexus = d.nexus();
    let views = nexus
        .resources_by_uris(&[url.to_string()], Some(viewer))
        .await
        .unwrap_or_default();
    let tags = views.into_iter().next().map(|v| v.tags).unwrap_or_default();
    let mut people: Vec<String> = tags.iter().flat_map(|t| t.taggers.iter().cloned()).collect();
    people.sort();
    people.dedup();
    people.retain(|p| p != viewer);
    people.truncate(500);
    let followed: HashSet<String> = nexus
        .users_by_ids(&people, Some(viewer))
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|u| u.relationship.as_ref().is_some_and(|r| r.following))
        .map(|u| u.details.id)
        .collect();
    let mut out: Vec<TagSuggestion> = Vec::new();
    for t in tags {
        let by: Vec<String> = t.taggers.into_iter().filter(|k| followed.contains(k)).collect();
        let Some(label) = normal_label(&t.label).ok().filter(|_| !by.is_empty()) else {
            continue;
        };
        out.push(TagSuggestion {
            label,
            origin: "following".into(),
            count: by.len(),
            by: by.into_iter().take(3).collect(),
        });
    }
    out.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.label.cmp(&b.label)));
    out
}

/// `GET /v1/tags/suggestions?uri=|track_id=|album_id=|artist_id=`:
/// Suggests in order: your own tags -> tags people you follow put on it -> the file's genres.
pub(crate) async fn suggestions(
    State(s): State<Arc<NodeState>>,
    Extension(c): Extension<Caller>,
    Query(r): Query<TagRef>,
) -> ApiResult<TagSuggestions> {
    let listener_key = listener(&c).map(str::to_string);
    let has_target = r.uri.is_some() || r.track_id.is_some() || r.album_id.is_some() || r.artist_id.is_some();

    let (canonical_url, file_genres, owner_mine, owner_applied) = {
        let lib_lock = s.library.clone();
        let r_clone = r.clone();
        let is_listener = listener_key.is_some();
        tokio::task::spawn_blocking(move || {
            let lib = lib_lock.lock().expect("library poisoned");
            let canonical_url = if has_target {
                target_url(&lib, &target(&r_clone)).ok()
            } else {
                None
            };
            let mut raw_genres: Vec<String> = Vec::new();
            if let Some(tid) = r_clone.track_id {
                if let Ok(Some(t)) = lib.get_track(pm_model::TrackId(tid)) {
                    raw_genres.extend(t.genres);
                }
            } else if let Some(aid) = r_clone.album_id {
                if let Ok(ts) = lib.album_tracks(aid) {
                    for t in ts {
                        raw_genres.extend(t.genres);
                    }
                }
            } else if let Some(arid) = r_clone.artist_id {
                if let Ok(ts) = lib.artist_tracks(arid) {
                    for t in ts {
                        raw_genres.extend(t.genres);
                    }
                }
            }

            let mut owner_counts: HashMap<String, usize> = HashMap::new();
            let mut owner_applied: HashSet<String> = HashSet::new();
            if !is_listener {
                for row in lib.list_tags(None)? {
                    *owner_counts.entry(row.label.clone()).or_default() += 1;
                    if canonical_url.as_deref() == Some(row.uri.as_str()) {
                        owner_applied.insert(row.label);
                    }
                }
                if let Some(tid) = r_clone.track_id {
                    if let Some(list) = pending(&lib).get(&tid) {
                        for (l, _) in list {
                            owner_applied.insert(l.clone());
                        }
                    }
                }
            }
            Ok::<_, pm_library::LibraryError>((canonical_url, raw_genres, owner_counts, owner_applied))
        })
        .await
        .map_err(|e| ApiError::new(axum::http::StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??
    };

    let (mine_counts, applied) = if let Some(key) = listener_key.as_deref() {
        let entries = crate::personal_tags::all_tags(&s, key).await?;
        let mut counts: HashMap<String, usize> = HashMap::new();
        let mut app: HashSet<String> = HashSet::new();
        for e in entries {
            *counts.entry(e.label.clone()).or_default() += 1;
            if canonical_url.as_deref() == Some(e.uri.as_str()) {
                app.insert(e.label);
            }
        }
        (counts, app)
    } else {
        (owner_mine, owner_applied)
    };

    let mut mine: Vec<TagSuggestion> = mine_counts
        .into_iter()
        .filter(|(l, _)| !applied.contains(l))
        .map(|(label, count)| TagSuggestion {
            label,
            origin: "mine".into(),
            count,
            by: Vec::new(),
        })
        .collect();
    mine.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.label.cmp(&b.label)));
    mine.truncate(30);

    let mut seen_labels: HashSet<String> = applied.clone();
    for m in &mine {
        seen_labels.insert(m.label.clone());
    }

    let viewer = listener_key
        .map(|k| k.trim_start_matches("pubky").to_string())
        .or_else(|| {
            s.sync_handle()
                .map(|h| h.z32().trim_start_matches("pubky").to_string())
        });
    let mut following: Vec<TagSuggestion> = Vec::new();
    if let (Some(url), Some(viewer)) = (canonical_url.as_deref(), viewer.as_deref()) {
        // (Nexus slow or away: the other two groups don't wait for it)
        following = tokio::time::timeout(NEXUS_WAIT, followed_tags(&s, url, viewer))
            .await
            .unwrap_or_default();
        following.retain(|t| seen_labels.insert(t.label.clone()));
    }

    let raw_suggested = {
        let lib_lock = s.library.clone();
        let r_clone = r.clone();
        tokio::task::spawn_blocking(move || {
            let lib = lib_lock.lock().expect("library poisoned");
            crate::suggested_tags::suggested_for_ref(&lib, &r_clone).unwrap_or_default()
        })
        .await
        .unwrap_or_default()
    };
    let mut suggested: Vec<TagSuggestion> = Vec::new();
    for st in raw_suggested {
        if seen_labels.insert(st.label.clone()) {
            suggested.push(TagSuggestion {
                label: st.label,
                origin: format!("suggested:{}", st.from),
                count: 0,
                by: Vec::new(),
            });
        }
    }

    let mut genres: Vec<TagSuggestion> = Vec::new();
    for raw in file_genres {
        if let Ok(lbl) = normal_label(&raw) {
            if seen_labels.insert(lbl.clone()) {
                genres.push(TagSuggestion {
                    label: lbl,
                    origin: "genre".into(),
                    count: 0,
                    by: Vec::new(),
                });
            }
        }
    }

    Ok(Json(TagSuggestions {
        mine,
        following,
        suggested,
        genres,
    }))
}
