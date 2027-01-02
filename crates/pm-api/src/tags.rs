//! The user's music tags: social v1 tags on canonical music URLs in
//! `/pub/social/v1/tags/` (ADR 0011, 0014). Tags are public by nature, so the node writes
//! one only on an explicit action, keeps the working copy in the library's
//! `tags` table and pushes it with the sync. Nexus indexes them as resource tags and Pinakes
//! reads them, which is what Discover reads back.

use crate::accounts::{Caller, Role};
use crate::bookmarks::canonical_for;
use crate::song_identity::SavedSongs;
use crate::state::NodeState;
use crate::types::*;
use crate::{ApiError, ApiResult};
use axum::extract::{Extension, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_library::{Library, TagRow};
use pm_model::MusicUri;
use pm_pubky::song_identity::{address_rank, once_per_label};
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
pub(crate) fn target_url(lib: &Library, r: &ItemRef) -> Result<String, ApiError> {
    if let Some(post) = r.uri.as_deref().and_then(pm_pubky::schemas::post_uri) {
        return Ok(post);
    }
    Ok(canonical_for(lib, r)?.to_url())
}

pub(crate) fn all_pending(lib: &Library) -> Pending {
    pending(lib)
}

/// Pending `(track_id, label, created_at)` entries whose track still exists in `lib` and isn't
/// already present under its `publishable_uri()` in `seen_pub` (deduplicated per track).
pub(crate) fn live_pending_entries(
    lib: &Library,
    seen_pub: &HashSet<(String, String)>,
) -> Vec<(i64, String, i64)> {
    let mut out = Vec::new();
    for (tid, list) in pending(lib) {
        let Ok(Some(track)) = lib.get_track(pm_model::TrackId(tid)) else {
            continue;
        };
        let pub_url = track.publishable_uri().map(|u| u.to_url().to_ascii_lowercase());
        let mut track_seen = HashSet::new();
        for (label, created_at) in list {
            if !track_seen.insert(label.clone()) {
                continue;
            }
            if pub_url
                .as_ref()
                .is_some_and(|u| seen_pub.contains(&(u.clone(), label.clone())))
            {
                continue;
            }
            out.push((tid, label, created_at));
        }
    }
    out
}

pub(crate) fn pending_for_track(lib: &Library, track_id: i64) -> Vec<String> {
    pending(lib)
        .get(&track_id)
        .map(|list| list.iter().map(|(l, _)| l.clone()).collect())
        .unwrap_or_default()
}

fn target(r: &TagRef) -> ItemRef {
    ItemRef {
        uri: r.uri.clone(),
        track_id: r.track_id,
        album_id: r.album_id,
        artist_id: r.artist_id,
        at: None,
        verbatim: false,
    }
}

#[derive(serde::Deserialize)]
pub(crate) struct Exact {
    exact: Option<u8>,
}

/// The owner's tags on `url`, wherever the song's tags are kept.
fn rows_on(lib: &Library, url: &str) -> Result<Vec<TagRow>, ApiError> {
    let mut rows = lib.list_tags(None)?;
    let song = crate::song_identity::addresses_of(lib, url, rows.iter().map(|t| t.uri.as_str()));
    rows.retain(|t| song.has(&t.uri));
    Ok(rows)
}

/// All the owner's tags, or those on `uri`, where each label is one row.
fn rows_for(lib: &Library, owner_z32: Option<&str>, uri: Option<&str>) -> Result<Vec<TagEntry>, ApiError> {
    let rows = match uri {
        Some(url) => once_per_label(rows_on(lib, url)?, |t| &t.label, |t| address_rank(&t.uri).0),
        None => lib.list_tags(None)?,
    };
    Ok(rows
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

/// Match `asked` against `primary`, then `fallback`, else fall back to the normalized plain label.
pub(crate) fn stored_label_with_fallback<'a>(
    primary: impl Iterator<Item = &'a str>,
    fallback: impl Iterator<Item = &'a str>,
    asked: &str,
) -> Result<String, ApiError> {
    pm_pubky::tags_util::stored_label_with_fallback(primary, fallback, asked).map_err(ApiError::bad_request)
}

/// Like `pm_pubky::tags_util::source_labels`, checking `primary` then `fallback` per spelling tier.
pub(crate) fn source_labels_with_fallback<'a>(
    primary: impl Iterator<Item = &'a str>,
    fallback: impl Iterator<Item = &'a str>,
    sources: &[String],
    to: &str,
) -> Result<HashSet<String>, ApiError> {
    pm_pubky::tags_util::source_labels_with_fallback(primary, fallback, sources, to)
        .map_err(ApiError::bad_request)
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
            let seen_pub: HashSet<(String, String)> = tags
                .iter()
                .map(|t| (t.uri.to_ascii_lowercase(), t.label.clone()))
                .collect();
            for (tid, label, created_at) in live_pending_entries(&lib, &seen_pub) {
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
    Json(mut r): Json<TagRef>,
) -> Result<Response, ApiError> {
    if r.track_id.is_none() && r.album_id.is_none() && r.artist_id.is_none() {
        if let Some(u) = r
            .uri
            .as_deref()
            .filter(|u| !u.trim().is_empty())
            .map(str::to_string)
        {
            let res = crate::song_identity::resolve_save_target(&s, &u).await;
            r.uri = Some(res.url);
        }
    }
    put_resolved(s, c, r).await
}

async fn put_resolved(s: Arc<NodeState>, c: Caller, r: TagRef) -> Result<Response, ApiError> {
    let label = r.label.clone().unwrap_or_default();
    if let Some(key) = listener(&c) {
        let url = {
            let lib = s.library.lock().expect("library poisoned");
            target_url(&lib, &target(&r))?
        };
        crate::suggested_tags::mark_wanted_uri(&s, &url, key, "track", "tag", None, &[]);
        let resp = crate::personal_tags::put(&s, key, &url, &label).await?;
        if resp.status().is_success() {
            record_picker_feedback(&s, Some(key), &url, &label);
        }
        return Ok(resp);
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
            record_picker_feedback(&s, None, &format!("track:{id}"), &label);
            crate::home::invalidate_caller(&s, None, &["similar-people", "yours", "tag"]);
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
        // (kept under another address of the same song already: that tag stays the one)
        let there = rows_on(&lib, &tag.uri)?;
        if !there.iter().any(|t| t.label == tag.label && t.uri != tag.uri) {
            lib.add_tag(&id, &tag.uri, &tag.label, tag.created_at)?;
        }
        change_genres_off(&lib, |off| {
            off.items.remove(&format!("{} {}", tag.uri, tag.label));
        })?;
        (tag.uri, tag.label)
    };
    crate::home::invalidate_caller(&s, None, &["similar-people", "yours", "tag"]);
    record_picker_feedback(&s, None, &url, &label);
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
        crate::home::invalidate_caller(s, None, &["similar-people", "yours", "tag"]);
        s.notify_library();
    }
    Ok(Json(out).into_response())
}

/// `DELETE /v1/tags?...&label=` (one item, or all items with `label` when no target is given).
/// The owner's tombstones go to the homeserver with the next sync, the older folders included.
/// `exact=1`: only at the address asked with, not at the song's others (a tag moved between two).
pub(crate) async fn delete(
    State(s): State<Arc<NodeState>>,
    Extension(c): Extension<Caller>,
    Query(r): Query<TagRef>,
    Query(x): Query<Exact>,
) -> Result<Response, ApiError> {
    let exact = x.exact.is_some_and(|n| n != 0);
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
        return crate::personal_tags::delete(&s, key, target_uri.as_deref(), &asked, exact).await;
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
            let label = stored_label_with_fallback(
                editable
                    .iter()
                    .map(|t| t.label.as_str())
                    .chain(waits.values().flatten().map(|(l, _)| l.as_str())),
                all.iter().map(|t| t.label.as_str()),
                &asked,
            )?;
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
            let have = if exact {
                lib.list_tags(Some(&url))?
            } else {
                rows_on(&lib, &url)?
            };
            let label = stored_label(have.iter().map(|t| t.label.as_str()), &asked)?;
            let mut from: HashSet<&str> = HashSet::from([url.as_str()]);
            from.extend(have.iter().filter(|t| t.label == label).map(|t| t.uri.as_str()));
            for uri in &from {
                lib.remove_tag(uri, &label)?;
            }
            change_genres_off(&lib, |off| {
                off.items.extend(from.iter().map(|uri| format!("{uri} {label}")));
            })?;
            (url, label, None, 0)
        }
    };
    crate::home::invalidate_caller(&s, None, &["similar-people", "yours", "tag"]);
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

/// Apply an approved batch of proposed `(uri/track_id, label)` pairs using the exact single-tag
/// path (`put`). Skips tags already on that item and returns ONLY the newly added pairs so Undo
/// never removes pre-existing tags.
pub(crate) async fn batch_apply(
    s: &Arc<NodeState>,
    c: &Caller,
    pairs: &[pm_pubky::ai::TagBatchPair],
) -> Result<Response, ApiError> {
    if pairs.is_empty() {
        return Err(ApiError::bad_request("at least one tag pair is required"));
    }
    if pairs.len() > pm_pubky::ai::AI_MAX_BATCH_PAIRS {
        return Err(ApiError::bad_request(format!(
            "at most {} tag pairs per batch",
            pm_pubky::ai::AI_MAX_BATCH_PAIRS
        )));
    }

    let mut parsed_pairs = Vec::with_capacity(pairs.len());
    let mut remote_uris = Vec::new();
    for pair in pairs {
        let (uri, track_id) = pm_pubky::ai::parse_synthetic_track_uri(pair.uri.as_deref(), pair.track_id);
        if uri.is_none() && track_id.is_none() {
            return Err(ApiError::bad_request("each pair needs uri or track_id"));
        }
        let label = normal_label(&pair.label)?;
        if track_id.is_none() {
            if let Some(u) = uri.as_deref() {
                remote_uris.push(u.to_string());
            }
        }
        parsed_pairs.push((uri, track_id, label));
    }
    let resolved_remote = crate::song_identity::resolve_save_targets_bounded(
        s,
        &remote_uris,
        std::time::Duration::from_secs(4),
    )
    .await;
    let mut remote_iter = resolved_remote.into_iter();
    let mut normalized = Vec::with_capacity(parsed_pairs.len());
    for (mut uri, track_id, label) in parsed_pairs {
        if track_id.is_none() && uri.is_some() {
            if let Some(res) = remote_iter.next() {
                uri = Some(res.url);
            }
        }
        normalized.push((uri, track_id, label));
    }

    let mut added: Vec<pm_pubky::ai::TagBatchPair> = Vec::new();
    let mut skipped_existing = 0usize;

    if let Some(key) = listener(c) {
        let resolved = {
            let lib = s.library.lock().expect("library poisoned");
            let mut out = Vec::with_capacity(normalized.len());
            for (uri_opt, track_id_opt, label) in normalized {
                let url = target_url(
                    &lib,
                    &ItemRef {
                        uri: uri_opt,
                        track_id: track_id_opt,
                        album_id: None,
                        artist_id: None,
                        at: None,
                        verbatim: false,
                    },
                )?;
                out.push((url, label));
            }
            out
        };

        let existing_rows = crate::personal_tags::all_tags(s, key).await?;
        let mut have: HashSet<(String, String)> = {
            let lib = s.library.lock().expect("library poisoned");
            let saved = SavedSongs::read(&lib, existing_rows.iter().map(|t| t.uri.as_str()));
            let mut have = HashSet::new();
            for url in resolved.iter().map(|(u, _)| u).collect::<HashSet<_>>() {
                let song = saved.addresses_of(&lib, url);
                have.extend(existing_rows.iter().filter(|t| song.has(&t.uri)).map(|t| {
                    let l = pm_pubky::tags_util::normal_label(&t.label).unwrap_or_else(|_| t.label.clone());
                    (url.clone(), l)
                }));
            }
            have
        };

        for (url, label) in resolved {
            if !have.insert((url.clone(), label.clone())) {
                skipped_existing += 1;
                continue;
            }
            let resp = match put_resolved(
                s.clone(),
                c.clone(),
                TagRef {
                    uri: Some(url.clone()),
                    track_id: None,
                    album_id: None,
                    artist_id: None,
                    label: Some(label.clone()),
                    include_pending: None,
                },
            )
            .await
            {
                Ok(r) => r,
                Err(e) => {
                    if !added.is_empty() {
                        if let Err(ue) = batch_undo(s, c, &added).await {
                            tracing::warn!("batch tag rollback failed: {}", ue.message);
                        }
                    }
                    return Err(e);
                }
            };
            if !resp.status().is_success() {
                if !added.is_empty() {
                    if let Err(ue) = batch_undo(s, c, &added).await {
                        tracing::warn!("batch tag rollback failed: {}", ue.message);
                    }
                }
                return Ok(resp);
            }
            added.push(pm_pubky::ai::TagBatchPair {
                uri: Some(url),
                track_id: None,
                label,
            });
        }
    } else {
        let resolved = {
            let lib = s.library.lock().expect("library poisoned");
            let waits = pending(&lib);
            let tags = lib.list_tags(None)?;
            let saved = SavedSongs::read(&lib, tags.iter().map(|t| t.uri.as_str()));
            let mut out = Vec::with_capacity(normalized.len());
            let mut seen: HashSet<(Option<i64>, Option<String>, String)> = HashSet::new();
            for (uri_opt, track_id_opt, label) in normalized {
                let r = TagRef {
                    uri: uri_opt,
                    track_id: track_id_opt,
                    album_id: None,
                    artist_id: None,
                    label: Some(label.clone()),
                    include_pending: None,
                };
                let (canon_uri, eff_tid, already) = if let Some(id) = unmatched_track(&lib, &r)? {
                    let exists = waits
                        .get(&id)
                        .is_some_and(|list| list.iter().any(|(l, _)| *l == label));
                    (None, Some(id), exists)
                } else {
                    let url = target_url(&lib, &target(&r))?;
                    let song = saved.addresses_of(&lib, &url);
                    let exists = tags.iter().any(|t| t.label == label && song.has(&t.uri));
                    (Some(url), None, exists)
                };
                let dedup_key = if canon_uri.is_some() {
                    (None, canon_uri.clone(), label.clone())
                } else {
                    (eff_tid, None, label.clone())
                };
                let skip = already || !seen.insert(dedup_key);
                out.push((canon_uri, eff_tid, label, skip));
            }
            out
        };

        for (canon_uri, eff_tid, label, skip) in resolved {
            if skip {
                skipped_existing += 1;
                continue;
            }
            let resp = match put_resolved(
                s.clone(),
                c.clone(),
                TagRef {
                    uri: canon_uri.clone(),
                    track_id: eff_tid,
                    album_id: None,
                    artist_id: None,
                    label: Some(label.clone()),
                    include_pending: None,
                },
            )
            .await
            {
                Ok(r) => r,
                Err(e) => {
                    if !added.is_empty() {
                        if let Err(ue) = batch_undo(s, c, &added).await {
                            tracing::warn!("batch tag rollback failed: {}", ue.message);
                        }
                    }
                    return Err(e);
                }
            };
            if !resp.status().is_success() {
                if !added.is_empty() {
                    if let Err(ue) = batch_undo(s, c, &added).await {
                        tracing::warn!("batch tag rollback failed: {}", ue.message);
                    }
                }
                return Ok(resp);
            }
            added.push(pm_pubky::ai::TagBatchPair {
                uri: canon_uri,
                track_id: eff_tid,
                label,
            });
        }
    }

    Ok(Json(pm_pubky::ai::TagBatchApplyResponse {
        added,
        skipped_existing,
    })
    .into_response())
}

/// Remove ONLY the pairs that were newly added by a previous `batch_apply` response.
pub(crate) async fn batch_undo(
    s: &Arc<NodeState>,
    c: &Caller,
    pairs: &[pm_pubky::ai::TagBatchPair],
) -> Result<pm_pubky::ai::TagBatchUndoResponse, ApiError> {
    if pairs.len() > pm_pubky::ai::AI_MAX_BATCH_PAIRS {
        return Err(ApiError::bad_request(format!(
            "at most {} tag pairs per undo",
            pm_pubky::ai::AI_MAX_BATCH_PAIRS
        )));
    }
    let mut validated = Vec::with_capacity(pairs.len());
    for pair in pairs {
        let (uri, track_id) = pm_pubky::ai::parse_synthetic_track_uri(pair.uri.as_deref(), pair.track_id);
        if uri.is_none() && track_id.is_none() {
            return Err(ApiError::bad_request("each pair needs uri or track_id"));
        }
        validated.push((
            uri.clone(),
            if uri.is_some() { None } else { track_id },
            pair.label.as_str(),
        ));
    }
    let mut removed = 0usize;
    for (uri, track_id, raw_label) in validated {
        let label = match normal_label(raw_label) {
            Ok(l) => l,
            Err(_) => continue,
        };
        let query = TagRef {
            uri,
            track_id,
            album_id: None,
            artist_id: None,
            label: Some(label),
            include_pending: None,
        };
        let all = Query(Exact { exact: None });
        match delete(State(s.clone()), Extension(c.clone()), Query(query), all).await {
            Ok(resp) if resp.status().is_success() => {
                removed += 1;
            }
            Ok(resp) => {
                if matches!(resp.status(), StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) {
                    return Err(ApiError::new(
                        resp.status(),
                        "not allowed to remove tags for this account",
                    ));
                }
            }
            Err(e) => {
                if !matches!(
                    e.status,
                    StatusCode::BAD_REQUEST | StatusCode::NOT_FOUND | StatusCode::UNPROCESSABLE_ENTITY
                ) {
                    return Err(e);
                }
            }
        }
    }
    Ok(pm_pubky::ai::TagBatchUndoResponse { removed })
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
        let from = source_labels_with_fallback(
            editable
                .iter()
                .map(|t| t.label.as_str())
                .chain(waits.values().flatten().map(|(l, _)| l.as_str())),
            all.iter().map(|t| t.label.as_str()),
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
        crate::home::invalidate_caller(s, None, &["similar-people", "yours", "tag"]);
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

/// How long the suggestions wait for what followed and network people tagged.
const NEXUS_WAIT: std::time::Duration = std::time::Duration::from_millis(if cfg!(test) { 500 } else { 3000 });

type PickerShownMap = std::sync::Mutex<HashMap<(String, String), (std::time::Instant, Vec<String>)>>;

fn recent_picker_shown() -> &'static PickerShownMap {
    static M: std::sync::OnceLock<PickerShownMap> = std::sync::OnceLock::new();
    M.get_or_init(Default::default)
}

fn feedback_setting_key(listener_key: Option<&str>) -> String {
    match listener_key {
        Some(k) => format!("person.{k}.tags.picker_feedback"),
        None => "tags.picker_feedback".into(),
    }
}

fn load_feedback(
    lib: &Library,
    listener_key: Option<&str>,
) -> HashMap<String, pm_pubky::tag_ranking::AffinityStats> {
    lib.get_setting(&feedback_setting_key(listener_key))
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn record_picker_feedback(s: &NodeState, listener_key: Option<&str>, target_url: &str, chosen_label: &str) {
    let who = listener_key.unwrap_or("").to_string();
    let shown = {
        let mut g = recent_picker_shown().lock().expect("picker shown poisoned");
        g.retain(|_, (at, _)| at.elapsed() < std::time::Duration::from_secs(1800));
        g.remove(&(who, target_url.to_string()))
            .map(|(_, labels)| labels)
            .unwrap_or_default()
    };
    let lib = s.library.lock().expect("library poisoned");
    let mut fb = load_feedback(&lib, listener_key);
    pm_pubky::tag_ranking::record_feedback(&mut fb, chosen_label, &shown);
    if let Ok(json) = serde_json::to_string(&fb) {
        let _ = lib.set_setting(&feedback_setting_key(listener_key), &json);
    }
}

/// `GET /v1/tags/suggestions?uri=|track_id=|album_id=|artist_id=`:
/// Scores tags from this item, its album/artist, your similar songs, catalogue tags, and file
/// genres (privately learning what you take vs pass over), returning at most 8 in `ranked` plus
/// the grouped compatibility fields.
pub(crate) async fn suggestions(
    State(s): State<Arc<NodeState>>,
    Extension(c): Extension<Caller>,
    Query(r): Query<TagRef>,
) -> ApiResult<TagSuggestions> {
    use pm_pubky::tag_ranking::{rank_suggestions, EvidenceKind, Origin as RankOrigin, RankInput, Signal};

    let listener_key = listener(&c).map(str::to_string);
    let has_target = r.uri.is_some() || r.track_id.is_some() || r.album_id.is_some() || r.artist_id.is_some();

    struct NodeSugCtx {
        canonical_url: Option<String>,
        fallback_key: Option<String>,
        file_genres: Vec<String>,
        artist_names: Vec<String>,
        album_uris: Vec<String>,
        artist_uris: Vec<String>,
        same_album_uris: HashSet<String>,
        same_artist_uris: HashSet<String>,
        same_collection_uris: HashSet<String>,
        owner_counts: HashMap<String, usize>,
        owner_applied: HashSet<String>,
        owner_tags_by_uri: HashMap<String, Vec<String>>,
        feedback: HashMap<String, pm_pubky::tag_ranking::AffinityStats>,
    }

    let ctx = {
        let lib_lock = s.library.clone();
        let r_clone = r.clone();
        let listener_c = listener_key.clone();
        tokio::task::spawn_blocking(move || {
            let lib = lib_lock.lock().expect("library poisoned");
            let canonical_url = if has_target {
                target_url(&lib, &target(&r_clone)).ok()
            } else {
                None
            };
            let fallback_key = canonical_url
                .clone()
                .or_else(|| r_clone.track_id.map(|tid| format!("track:{tid}")));
            let mut file_genres: Vec<String> = Vec::new();
            let mut artist_names: Vec<String> = Vec::new();
            let mut album_uris: Vec<String> = Vec::new();
            let mut artist_uris: Vec<String> = Vec::new();
            let mut same_album_uris: HashSet<String> = HashSet::new();
            let mut same_artist_uris: HashSet<String> = HashSet::new();
            let mut seen_artist_ids: HashSet<i64> = HashSet::new();
            let mut seen_album_ids: HashSet<i64> = HashSet::new();

            let mut collect_track_ctx = |tr: &pm_model::Track, skip_id: Option<i64>| {
                file_genres.extend(tr.genres.iter().cloned());
                for a in &tr.artists {
                    if !artist_names.contains(&a.name) {
                        artist_names.push(a.name.clone());
                    }
                    if let Some(mbid) = a.mbid {
                        let au = format!("https://musicbrainz.org/artist/{mbid}");
                        if !artist_uris.contains(&au) {
                            artist_uris.push(au);
                        }
                    }
                    if let Some(aid) = a.id {
                        if seen_artist_ids.insert(aid) {
                            if let Ok(ts) = lib.artist_tracks(aid) {
                                for other in ts {
                                    if other.id.map(|i| i.0) == skip_id {
                                        continue;
                                    }
                                    if let Some(tid) = other.id.map(|i| i.0) {
                                        same_artist_uris.insert(format!("track:{tid}"));
                                    }
                                    if let Some(pu) = other.publishable_uri() {
                                        same_artist_uris.insert(pu.to_url());
                                    }
                                }
                            }
                        }
                    }
                }
                if let Some(al) = &tr.album {
                    if let Some(rm) = al.release_mbid {
                        let u = format!("https://musicbrainz.org/release/{rm}");
                        if !album_uris.contains(&u) {
                            album_uris.push(u);
                        }
                    }
                    if let Some(rg) = al.release_group_mbid {
                        let u = format!("https://musicbrainz.org/release-group/{rg}");
                        if !album_uris.contains(&u) {
                            album_uris.push(u);
                        }
                    }
                    if let Some(aid) = al.id {
                        if seen_album_ids.insert(aid) {
                            if let Ok(ts) = lib.album_tracks(aid) {
                                for other in ts {
                                    if other.id.map(|i| i.0) == skip_id {
                                        continue;
                                    }
                                    if let Some(tid) = other.id.map(|i| i.0) {
                                        same_album_uris.insert(format!("track:{tid}"));
                                    }
                                    if let Some(pu) = other.publishable_uri() {
                                        same_album_uris.insert(pu.to_url());
                                    }
                                }
                            }
                        }
                    }
                }
            };

            let mut resolved_track_id = r_clone.track_id;
            if let Some(tid) = r_clone.track_id {
                if let Ok(Some(t)) = lib.get_track(pm_model::TrackId(tid)) {
                    collect_track_ctx(&t, Some(tid));
                }
            } else if let Some(aid) = r_clone.album_id {
                if let Ok(ts) = lib.album_tracks(aid) {
                    for t in ts {
                        collect_track_ctx(&t, None);
                    }
                }
                if let Ok(Some(al)) = lib.get_album(aid) {
                    if let Some(aa) = al.album_artist {
                        artist_names.push(aa);
                    }
                    if let Some(rm) = al.release_mbid {
                        album_uris.push(format!("https://musicbrainz.org/release/{rm}"));
                    }
                    if let Some(rg) = al.release_group_mbid {
                        album_uris.push(format!("https://musicbrainz.org/release-group/{rg}"));
                    }
                }
            } else if let Some(arid) = r_clone.artist_id {
                if let Ok(ts) = lib.artist_tracks(arid) {
                    for t in ts {
                        collect_track_ctx(&t, None);
                    }
                }
            } else if let Some(u) = canonical_url.as_deref() {
                if let Ok(mu) = pm_model::MusicUri::parse(u) {
                    match mu {
                        pm_model::MusicUri::Recording { .. }
                        | pm_model::MusicUri::Isrc { .. }
                        | pm_model::MusicUri::Service(_) => {
                            if let Ok(ts) = lib.tracks_by_canonical(&mu) {
                                for t in ts {
                                    if resolved_track_id.is_none() {
                                        resolved_track_id = t.id.map(|i| i.0);
                                    }
                                    collect_track_ctx(&t, t.id.map(|i| i.0));
                                }
                            }
                        }
                        pm_model::MusicUri::Release { mbid } | pm_model::MusicUri::ReleaseGroup { mbid } => {
                            let al = if matches!(mu, pm_model::MusicUri::Release { .. }) {
                                lib.album_by_release_mbid(mbid).ok().flatten()
                            } else {
                                lib.album_by_release_group_mbid(mbid).ok().flatten()
                            };
                            if let Some(al) = al {
                                if let Some(aid) = al.id {
                                    if let Ok(ts) = lib.album_tracks(aid) {
                                        for t in ts {
                                            collect_track_ctx(&t, None);
                                        }
                                    }
                                }
                                if let Some(aa) = al.album_artist {
                                    artist_names.push(aa);
                                }
                                if let Some(rm) = al.release_mbid {
                                    album_uris.push(format!("https://musicbrainz.org/release/{rm}"));
                                }
                                if let Some(rg) = al.release_group_mbid {
                                    album_uris.push(format!("https://musicbrainz.org/release-group/{rg}"));
                                }
                            }
                        }
                        pm_model::MusicUri::Artist { mbid } => {
                            if let Ok(Some(ar)) = lib.artist_by_mbid(mbid) {
                                if let Ok(ts) = lib.artist_tracks(ar.id) {
                                    for t in ts {
                                        collect_track_ctx(&t, None);
                                    }
                                }
                                artist_names.push(ar.name);
                            }
                        }
                    }
                }
            }

            let same_collection_uris = if listener_c.is_none() {
                crate::playlists::sibling_uris_in_collections(
                    &lib,
                    resolved_track_id,
                    canonical_url.as_deref(),
                )
            } else {
                HashSet::new()
            };

            let mut owner_counts: HashMap<String, usize> = HashMap::new();
            let mut owner_applied: HashSet<String> = HashSet::new();
            let mut owner_tags_by_uri: HashMap<String, Vec<String>> = HashMap::new();
            if listener_c.is_none() {
                let rows = lib.list_tags(None)?;
                let song = canonical_url.as_deref().map(|u| {
                    crate::song_identity::addresses_of(&lib, u, rows.iter().map(|t| t.uri.as_str()))
                });
                for row in rows {
                    *owner_counts.entry(row.label.clone()).or_default() += 1;
                    owner_tags_by_uri
                        .entry(row.uri.clone())
                        .or_default()
                        .push(row.label.clone());
                    if song.as_ref().is_some_and(|a| a.has(&row.uri)) {
                        owner_applied.insert(row.label);
                    }
                }
                for (tid, list) in pending(&lib) {
                    let tk = format!("track:{tid}");
                    for (l, _) in list {
                        *owner_counts.entry(l.clone()).or_default() += 1;
                        owner_tags_by_uri.entry(tk.clone()).or_default().push(l.clone());
                        if resolved_track_id == Some(tid) {
                            owner_applied.insert(l);
                        }
                    }
                }
            }
            let feedback = load_feedback(&lib, listener_c.as_deref());
            Ok::<_, pm_library::LibraryError>(NodeSugCtx {
                canonical_url,
                fallback_key,
                file_genres,
                artist_names,
                album_uris,
                artist_uris,
                same_album_uris,
                same_artist_uris,
                same_collection_uris,
                owner_counts,
                owner_applied,
                owner_tags_by_uri,
                feedback,
            })
        })
        .await
        .map_err(|e| ApiError::new(axum::http::StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??
    };

    let same_collection_uris = if let Some(key) = listener_key.as_deref() {
        crate::personal_collections::sibling_uris_in_collections(&s, key, ctx.canonical_url.as_deref())
    } else {
        ctx.same_collection_uris
    };

    let (mine_counts, applied, tags_by_uri) = if let Some(key) = listener_key.as_deref() {
        let entries = crate::personal_tags::all_tags(&s, key).await?;
        let song = ctx.canonical_url.as_deref().map(|u| {
            let lib = s.library.lock().expect("library poisoned");
            crate::song_identity::addresses_of(&lib, u, entries.iter().map(|t| t.uri.as_str()))
        });
        let mut counts: HashMap<String, usize> = HashMap::new();
        let mut app: HashSet<String> = HashSet::new();
        let mut by_u: HashMap<String, Vec<String>> = HashMap::new();
        for e in entries {
            *counts.entry(e.label.clone()).or_default() += 1;
            by_u.entry(e.uri.clone()).or_default().push(e.label.clone());
            if song.as_ref().is_some_and(|a| a.has(&e.uri)) {
                app.insert(e.label);
            }
        }
        (counts, app, by_u)
    } else {
        (ctx.owner_counts, ctx.owner_applied, ctx.owner_tags_by_uri)
    };

    let mut mine: Vec<TagSuggestion> = mine_counts
        .iter()
        .filter(|(l, _)| !applied.contains(*l))
        .map(|(label, count)| TagSuggestion {
            label: label.clone(),
            origin: "mine".into(),
            count: *count,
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
        .as_deref()
        .map(|k| k.trim_start_matches("pubky").to_string())
        .or_else(|| {
            s.sync_handle()
                .map(|h| h.z32().trim_start_matches("pubky").to_string())
        })
        .or_else(|| {
            s.test_owner_z32()
                .map(|k| k.trim_start_matches("pubky").to_string())
        });

    let mut reach_items: Vec<pm_pubky::discovery::SourcedReachTag> = Vec::new();
    let mut following: Vec<TagSuggestion> = Vec::new();
    let mut network: Vec<TagSuggestion> = Vec::new();
    if let (Some(url), Some(viewer), Some(d)) =
        (ctx.canonical_url.as_deref(), viewer.as_deref(), s.discovery())
    {
        let mut targets: Vec<(&'static str, &str)> = vec![("song", url)];
        for u in ctx.album_uris.iter().take(2) {
            if u != url {
                targets.push(("album", u.as_str()));
            }
        }
        for u in ctx.artist_uris.iter().take(2) {
            if u != url {
                targets.push(("artist", u.as_str()));
            }
        }
        reach_items = tokio::time::timeout(
            NEXUS_WAIT,
            pm_pubky::discovery::suggest_reach_tags_for(d.nexus(), &targets, viewer),
        )
        .await
        .unwrap_or_default();
        for it in &reach_items {
            if it.from != "song" {
                continue;
            }
            if !seen_labels.insert(it.tag.label.clone()) {
                continue;
            }
            let sug = TagSuggestion {
                label: it.tag.label.clone(),
                origin: it.tag.origin.into(),
                count: it.tag.count,
                by: it.tag.by.clone(),
            };
            if it.tag.origin == "following" {
                following.push(sug);
            } else {
                network.push(sug);
            }
        }
    }

    let mut cat_seed_labels: Vec<String> = ctx.file_genres.clone();
    let (raw_suggested, cat_uris) = {
        let lib_lock = s.library.clone();
        let r_clone = r.clone();
        let mut genres_c = cat_seed_labels.clone();
        tokio::task::spawn_blocking(move || {
            let lib = lib_lock.lock().expect("library poisoned");
            let sugs = crate::suggested_tags::suggested_for_ref(&lib, &r_clone).unwrap_or_default();
            for st in &sugs {
                if !genres_c.contains(&st.label) {
                    genres_c.push(st.label.clone());
                }
            }
            let overlap = lib
                .uris_sharing_suggested_labels(&genres_c, 200)
                .unwrap_or_default();
            (sugs, overlap)
        })
        .await
        .unwrap_or_default()
    };
    let _ = &mut cat_seed_labels;

    let mut suggested: Vec<TagSuggestion> = Vec::new();
    for st in &raw_suggested {
        if seen_labels.insert(st.label.clone()) {
            suggested.push(TagSuggestion {
                label: st.label.clone(),
                origin: format!("suggested:{}", st.from),
                count: 0,
                by: Vec::new(),
            });
        }
    }

    let mut genres: Vec<TagSuggestion> = Vec::new();
    for raw in &ctx.file_genres {
        if let Ok(lbl) = normal_label(raw) {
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

    // Build unified scoring signals cleanly from all collected sources.
    let mut signals: Vec<Signal> = Vec::new();
    for u in &ctx.album_uris {
        if let Some(ls) = tags_by_uri.get(u) {
            for l in ls {
                signals.push(Signal {
                    raw_label: l.clone(),
                    kind: EvidenceKind::OwnAlbum,
                    hits: 1,
                    count: 1,
                    by: Vec::new(),
                    custom_weight: None,
                });
            }
        }
    }
    for u in &ctx.artist_uris {
        if let Some(ls) = tags_by_uri.get(u) {
            for l in ls {
                signals.push(Signal {
                    raw_label: l.clone(),
                    kind: EvidenceKind::OwnArtist,
                    hits: 1,
                    count: 1,
                    by: Vec::new(),
                    custom_weight: None,
                });
            }
        }
    }
    let add_uri_hits = |uris: &HashSet<String>, kind: EvidenceKind, out: &mut Vec<Signal>| {
        let mut counts: HashMap<String, usize> = HashMap::new();
        for u in uris {
            if let Some(ls) = tags_by_uri.get(u) {
                for l in ls {
                    *counts.entry(l.clone()).or_default() += 1;
                }
            }
        }
        for (l, hits) in counts {
            out.push(Signal {
                raw_label: l,
                kind,
                hits,
                count: hits,
                by: Vec::new(),
                custom_weight: None,
            });
        }
    };
    add_uri_hits(&ctx.same_album_uris, EvidenceKind::OwnSameAlbum, &mut signals);
    add_uri_hits(&ctx.same_artist_uris, EvidenceKind::OwnSameArtist, &mut signals);
    add_uri_hits(
        &same_collection_uris,
        EvidenceKind::OwnSameCollection,
        &mut signals,
    );

    let mut cat_label_overlap: HashMap<String, usize> = HashMap::new();
    for (cu, hits) in cat_uris {
        if ctx.canonical_url.as_deref() == Some(cu.as_str()) {
            continue;
        }
        if let Some(ls) = tags_by_uri.get(&cu) {
            for l in ls {
                *cat_label_overlap.entry(l.clone()).or_default() += hits;
            }
        }
    }
    for (l, overlap) in cat_label_overlap {
        let tot = mine_counts.get(&l).copied().unwrap_or(1) as f64;
        let lift = 3.8 * (overlap as f64).ln_1p().min(2.0) / (tot + 3.0).ln();
        signals.push(Signal {
            raw_label: l,
            kind: EvidenceKind::OwnSameCatalogue,
            hits: overlap,
            count: overlap,
            by: Vec::new(),
            custom_weight: Some(lift),
        });
    }
    for it in reach_items {
        let kind = match (it.tag.origin, it.from) {
            ("following", "album") => EvidenceKind::FollowingAlbum,
            ("following", "artist") => EvidenceKind::FollowingArtist,
            ("following", _) => EvidenceKind::FollowingSong,
            (_, "album") => EvidenceKind::NetworkAlbum,
            (_, "artist") => EvidenceKind::NetworkArtist,
            _ => EvidenceKind::NetworkSong,
        };
        signals.push(Signal {
            raw_label: it.tag.label,
            kind,
            hits: it.tag.count,
            count: it.tag.count,
            by: it.tag.by,
            custom_weight: None,
        });
    }
    for st in &raw_suggested {
        let kind = match st.from.as_str() {
            "album" => EvidenceKind::SuggestedAlbum,
            "artist" => EvidenceKind::SuggestedArtist,
            _ => EvidenceKind::SuggestedSong,
        };
        signals.push(Signal {
            raw_label: st.label.clone(),
            kind,
            hits: 1,
            count: 0,
            by: Vec::new(),
            custom_weight: None,
        });
    }
    for g in &ctx.file_genres {
        signals.push(Signal {
            raw_label: g.clone(),
            kind: EvidenceKind::FileGenre,
            hits: 1,
            count: 0,
            by: Vec::new(),
            custom_weight: None,
        });
    }

    let artist_refs: Vec<&str> = ctx.artist_names.iter().map(String::as_str).collect();
    let ranked_items = rank_suggestions(RankInput {
        applied: &applied,
        mine_counts: &mine_counts,
        artist_names: &artist_refs,
        feedback: &ctx.feedback,
        signals,
    });
    let ranked: Vec<TagSuggestion> = ranked_items
        .into_iter()
        .map(|rt| TagSuggestion {
            label: rt.label,
            origin: match rt.origin {
                RankOrigin::Mine => "mine".into(),
                RankOrigin::Following => "following".into(),
                RankOrigin::Network => "network".into(),
                RankOrigin::Suggested => "suggested".into(),
                RankOrigin::Genre => "genre".into(),
            },
            count: rt.count,
            by: rt.by,
        })
        .collect();

    if let Some(target_key) = ctx.fallback_key {
        let shown: Vec<String> = ranked.iter().map(|t| t.label.clone()).collect();
        let mut g = recent_picker_shown().lock().expect("picker shown poisoned");
        g.retain(|_, (at, _)| at.elapsed() < std::time::Duration::from_secs(1800));
        if g.len() >= 256 {
            g.clear();
        }
        g.insert(
            (listener_key.unwrap_or_default(), target_key),
            (std::time::Instant::now(), shown),
        );
    }

    Ok(Json(TagSuggestions {
        ranked,
        mine,
        following,
        network,
        suggested,
        genres,
    }))
}

#[cfg(test)]
mod ranking_tests {
    use super::*;
    use pm_library::suggested_tags::PinakesCardWrite;
    use serde_json::json;

    #[tokio::test]
    async fn node_picker_ranks_similarity_spelling_noise_cap_and_learns_privately() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let rec1 = pm_model::Mbid::parse("11111111-1111-4111-8111-111111111111").unwrap();
        let rec2 = pm_model::Mbid::parse("22222222-2222-4222-8222-222222222222").unwrap();
        let rec3 = pm_model::Mbid::parse("33333333-3333-4333-8333-333333333333").unwrap();
        let rec4 = pm_model::Mbid::parse("44444444-4444-4444-8444-444444444444").unwrap();
        let rel_alb = pm_model::Mbid::parse("aaaaaaaa-1111-4111-8111-111111111111").unwrap();
        let art_mb = pm_model::Mbid::parse("bbbbbbbb-1111-4111-8111-111111111111").unwrap();

        let (tid1, tid4, u1) = {
            let lib = s.library.lock().unwrap();
            let make_song = |path: &str,
                             title: &str,
                             art: &str,
                             art_m: Option<pm_model::Mbid>,
                             alb: Option<&str>,
                             rm: Option<pm_model::Mbid>,
                             rec: pm_model::Mbid,
                             gens: Vec<String>| {
                let mut t = crate::tests::untagged_track(std::path::PathBuf::from(path), title, art);
                if let Some(m) = art_m {
                    t.artists[0].mbid = Some(m);
                }
                if let Some(an) = alb {
                    t.album = Some(pm_model::Album {
                        id: None,
                        title: an.into(),
                        album_artist: Some(art.into()),
                        year: Some(2022),
                        release_mbid: rm,
                        release_group_mbid: None,
                        upc: None,
                        total_discs: None,
                    });
                }
                t.recording_mbid = Some(rec);
                t.canonical = Some((
                    pm_model::MusicUri::Recording { mbid: rec },
                    pm_model::Confidence::TaggedMbid,
                ));
                t.genres = gens;
                (
                    lib.upsert_track(&t).unwrap().0,
                    format!("https://musicbrainz.org/recording/{rec}"),
                )
            };

            let (tid1, u1) = make_song(
                "/m/t1.flac",
                "Target Song",
                "Aphex Twin",
                Some(art_mb),
                Some("Ambient Works"),
                Some(rel_alb),
                rec1,
                vec!["Drum and Bass".into(), "2024".into()],
            );
            let (_, u2) = make_song(
                "/m/t2.flac",
                "Same Artist",
                "Aphex Twin",
                Some(art_mb),
                None,
                None,
                rec2,
                vec![],
            );
            let (_, u3) = make_song(
                "/m/t3.flac",
                "Same Album",
                "Aphex Twin",
                Some(art_mb),
                Some("Ambient Works"),
                Some(rel_alb),
                rec3,
                vec![],
            );
            let (tid4, u4) = make_song(
                "/m/t4.flac",
                "Collection Friend",
                "Other Artist",
                None,
                None,
                None,
                rec4,
                vec![],
            );

            // Personal vocabulary + noise distractors ("favorites" x 10), user prefers spelling "dnb"
            lib.add_tag(
                "fav-1",
                "https://musicbrainz.org/recording/99999999-1111-4111-8111-111111111101",
                "favorites",
                1,
            )
            .unwrap();
            for n in 2..=10 {
                lib.add_tag(
                    &format!("fav-{n}"),
                    &format!(
                        "https://musicbrainz.org/recording/99999999-1111-4111-8111-1111111111{:02}",
                        n
                    ),
                    "favorites",
                    n as i64,
                )
                .unwrap();
            }
            lib.add_tag("t-dnb-1", &u4, "dnb", 11).unwrap();
            lib.add_tag("t-deep", &u4, "deep", 12).unwrap();
            lib.add_tag("t-warm", &u3, "warm", 13).unwrap();
            lib.add_tag("t-idm", &u2, "idm", 14).unwrap();
            lib.add_tag(
                "t-alb",
                &format!("https://musicbrainz.org/release/{rel_alb}"),
                "acid",
                15,
            )
            .unwrap();

            // Pinakes card on target + u4 for suggested & catalogue overlap
            lib.upsert_pinakes_card(&PinakesCardWrite {
                uri: u1.clone(),
                kind: "track".into(),
                mbid: Some(rec1.to_string()),
                isrcs: vec![],
                labels: vec![
                    "drum-and-bass".into(),
                    "seen-live".into(),
                    "Aphex Twin".into(),
                    "breakbeat".into(),
                ],
                genres: vec![],
                credits: vec![],
                status: "ok".into(),
                fetched_at: 10,
                next_retry_at: 1000,
            })
            .unwrap();
            lib.upsert_pinakes_card(&PinakesCardWrite {
                uri: u4.clone(),
                kind: "track".into(),
                mbid: Some(rec4.to_string()),
                isrcs: vec![],
                labels: vec!["drum-and-bass".into()],
                genres: vec![],
                credits: vec![],
                status: "ok".into(),
                fetched_at: 10,
                next_retry_at: 1000,
            })
            .unwrap();

            (tid1, tid4, u1)
        };

        // Put target and u4 into a shared collection -> "deep" gets same-collection signal
        let _ = crate::playlists::create(
            State(s.clone()),
            Json(CreatePlaylist {
                name: "Night Mix".into(),
                description: None,
                image: None,
                uris: vec![],
                track_ids: vec![tid1, tid4],
                sources: vec![],
                layout: None,
                public: Some(false),
                original: None,
            }),
        )
        .await
        .unwrap();

        let owner = Caller {
            role: Role::Owner,
            key: None,
        };
        let q: TagRef = serde_json::from_value(json!({"track_id": tid1})).unwrap();
        let Json(sug_val) = suggestions(State(s.clone()), Extension(owner.clone()), Query(q))
            .await
            .unwrap();
        let sug = serde_json::to_value(sug_val).unwrap();
        let ranked: Vec<&str> = sug["ranked"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x["label"].as_str().unwrap())
            .collect();

        // Also query by canonical ?uri=... for the same library track -> must resolve album/artist/collection context.
        let q_uri: TagRef = serde_json::from_value(json!({"uri": u1})).unwrap();
        let Json(sug_uri_val) = suggestions(State(s.clone()), Extension(owner.clone()), Query(q_uri))
            .await
            .unwrap();
        let sug_uri = serde_json::to_value(sug_uri_val).unwrap();
        assert_eq!(
            sug_uri["ranked"], sug["ranked"],
            "?uri= lookup for a library track must yield identical ranked context"
        );
        assert!(ranked.len() <= 8, "at most 8 chips: {ranked:?}");
        assert!(ranked.contains(&"dnb"), "user spelling dnb must win: {ranked:?}");
        assert!(
            !ranked.contains(&"drum-and-bass"),
            "no spelling duplicate: {ranked:?}"
        );
        assert!(
            !ranked.contains(&"2024") && !ranked.contains(&"seen-live") && !ranked.contains(&"aphex-twin"),
            "noise dropped: {ranked:?}"
        );
        assert!(
            ranked.contains(&"warm")
                && ranked.contains(&"idm")
                && ranked.contains(&"deep")
                && ranked.contains(&"acid"),
            "album/artist/collection signals included: {ranked:?}"
        );
        let fav_pos = ranked.iter().position(|x| *x == "favorites").unwrap_or(99);
        assert!(
            ranked.iter().position(|x| *x == "warm").unwrap() < fav_pos
                && ranked.iter().position(|x| *x == "idm").unwrap() < fav_pos
                && ranked.iter().position(|x| *x == "dnb").unwrap() < fav_pos,
            "relevant tags rank ahead of unrelated high-count distractor: {ranked:?}"
        );

        // Private learning: pick "breakbeat" from suggestions on PUT /v1/tags -> updates private affinity,
        // never published anywhere, and boosts breakbeat on subsequent runs while passed tags step back.
        let put_body: TagRef =
            serde_json::from_value(json!({"track_id": tid1, "label": "breakbeat"})).unwrap();
        let resp_put = put(State(s.clone()), Extension(owner), Json(put_body))
            .await
            .unwrap();
        assert_eq!(resp_put.status(), StatusCode::OK);
        {
            let lib = s.library.lock().unwrap();
            let raw = lib.get_setting("tags.picker_feedback").unwrap().unwrap();
            let fb: HashMap<String, pm_pubky::tag_ranking::AffinityStats> =
                serde_json::from_str(&raw).unwrap();
            assert_eq!(fb.get("breakbeat").map(|x| x.taken), Some(1), "{fb:?}");
            assert!(
                fb.get("warm").is_some_and(|x| x.passed >= 1),
                "shown but unpicked tags record passed count privately: {fb:?}"
            );
            assert!(!u1.is_empty());
        }
    }

    #[tokio::test]
    async fn empty_ranked_always_serializes_array_and_unmatched_collection_siblings_use_track_key() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let (tid1, tid2) = {
            let lib = s.library.lock().unwrap();
            let mut t1 =
                crate::tests::untagged_track(std::path::PathBuf::from("/m/n1.flac"), "N1", "Artist One");
            t1.genres = vec!["2024".into()];
            let mut t2 =
                crate::tests::untagged_track(std::path::PathBuf::from("/m/n2.flac"), "N2", "Artist Two");
            t2.genres = vec!["2024".into()];
            (lib.upsert_track(&t1).unwrap().0, lib.upsert_track(&t2).unwrap().0)
        };
        let owner = Caller {
            role: Role::Owner,
            key: None,
        };
        // Before any non-noise tags exist, all suggestions are filtered out -> "ranked": [] must still serialize!
        let q: TagRef = serde_json::from_value(json!({"track_id": tid1})).unwrap();
        let Json(sug_val) = suggestions(State(s.clone()), Extension(owner.clone()), Query(q.clone()))
            .await
            .unwrap();
        let sug_json = serde_json::to_value(&sug_val).unwrap();
        assert_eq!(
            sug_json.get("ranked"),
            Some(&json!([])),
            "empty ranked array must still serialize explicitly: {sug_json}"
        );

        // Put both unmatched tracks into a collection and tag tid2 -> tid1 gets "dub" via "track:{tid2}"!
        let _ = crate::playlists::create(
            State(s.clone()),
            Json(CreatePlaylist {
                name: "Local Mix".into(),
                description: None,
                image: None,
                uris: vec![],
                track_ids: vec![tid1, tid2],
                sources: vec![],
                layout: None,
                public: Some(false),
                original: None,
            }),
        )
        .await
        .unwrap();
        let put_body: TagRef = serde_json::from_value(json!({"track_id": tid2, "label": "dub"})).unwrap();
        let _ = put(State(s.clone()), Extension(owner.clone()), Json(put_body))
            .await
            .unwrap();

        let Json(after_val) = suggestions(State(s), Extension(owner), Query(q)).await.unwrap();
        let after_json = serde_json::to_value(&after_val).unwrap();
        assert_eq!(
            after_json["ranked"][0]["label"].as_str(),
            Some("dub"),
            "unmatched sibling track in collection must contribute track:{{id}} signal: {after_json}"
        );
    }

    #[tokio::test]
    async fn bulk_delete_counts_kept_legacy_label_on_stays_post_when_no_editable_match() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let other_key = "bdcw5rdyfxswnpnxnmepn5com3xm83rfazphcfp9zkxxqsow6ycy";
        let post_id = pm_pubky::ids::timestamp_id(1_792_551_002_000_000);
        let stays_post = format!("pubky://{other_key}/pub/social/v1/posts/{post_id}");
        let ed_uri = "https://musicbrainz.org/recording/44444444-4444-4444-8444-444444444444";
        {
            let lib = s.library.lock().unwrap();
            lib.add_tag("t-stay", &stays_post, "#chill", 10).unwrap();
            lib.add_tag("t-ed", ed_uri, "chill", 11).unwrap();
        }
        let owner = Caller {
            role: Role::Owner,
            key: None,
        };
        let q: TagRef = serde_json::from_value(json!({"label": "#chill"})).unwrap();
        let resp = delete(
            State(s.clone()),
            Extension(owner),
            Query(q),
            Query(Exact { exact: None }),
        )
        .await
        .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["removed"], 0, "{body}");
        assert_eq!(body["kept"], 1, "{body}");
        assert_eq!(body["label"], "#chill", "{body}");
        assert!(
            !s.library
                .lock()
                .unwrap()
                .list_tags(Some(ed_uri))
                .unwrap()
                .is_empty(),
            "editable normalized `chill` tag must not be deleted when deleting `#chill`"
        );
    }
}
