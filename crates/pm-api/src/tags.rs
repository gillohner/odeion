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
use pubky_social_specs::traits::HasIdPath;
use pubky_social_specs::PubkySocialTag;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

/// Trim and lowercase a label, then validate it as a social v1 tag for any valid URL; returns
/// the tag object (with the normalized label) and its id (the hash of `url:label`).
pub(crate) fn make_tag_url(url: &str, label: &str) -> Result<(PubkySocialTag, String), ApiError> {
    let label = label.trim().to_lowercase();
    let (tag, id, _) = pm_pubky::v1::music_tag(url, &label, pm_pubky::ids::now_micros())
        .map_err(|e| ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, e))?;
    Ok((tag, id))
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

fn rows_for(lib: &Library, uri: Option<&str>) -> Result<Vec<TagEntry>, ApiError> {
    Ok(lib
        .list_tags(uri)?
        .into_iter()
        .map(|t: TagRow| TagEntry {
            uri: t.uri,
            label: t.label,
            created_at: t.created_at,
            synced: t.synced_at.is_some(),
            pending: false,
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
    let label = label.trim().trim_start_matches('#');
    let probe = MusicUri::parse("https://musicbrainz.org/recording/00000000-0000-0000-0000-000000000000")
        .expect("valid");
    Ok(make_tag(&probe, label)?.0.label)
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

/// Tag every matched song with its files' genres (once each; idempotent). Returns how many
/// tags were added.
pub(crate) fn publish_genres(lib: &Library) -> Result<usize, ApiError> {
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
                if existing.contains(&(url.clone(), tag.label.clone())) {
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
    if !has_target {
        let mut tags = rows_for(&lib, None)?;
        if r.include_pending.unwrap_or(false) {
            for (tid, list) in pending(&lib) {
                for (label, created_at) in list {
                    tags.push(TagEntry {
                        uri: format!("track:{tid}"),
                        label,
                        created_at,
                        synced: false,
                        pending: true,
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
        tags: rows_for(&lib, Some(&url))?,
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
        return crate::personal_tags::put(&s, key, &url, &label).await;
    }
    let (url, label) = {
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
            s.notify_library();
            return Ok(Json(TagChanged {
                uri: format!("track:{id}"),
                label,
                tagged: true,
            })
            .into_response());
        }
        let target = target_url(&lib, &target(&r))?;
        let (tag, id) = make_tag_url(&target, &label)?;
        lib.add_tag(&id, &tag.uri, &tag.label, tag.created_at)?;
        (tag.uri, tag.label)
    };
    s.notify_library();
    Ok(Json(TagChanged {
        uri: url,
        label,
        tagged: true,
    })
    .into_response())
}

/// `POST /v1/tags/bulk {label, track_ids?|album_id?|artist_id?}`: tag every track in
/// scope that has a publishable identity. One social v1 tag per canonical
/// URL, pushed by the sync; Pinakes then joins each to its group across
/// services (`also_on`). An explicit action, never automatic (ADR 0011).
pub(crate) async fn bulk(
    State(s): State<Arc<NodeState>>,
    Extension(c): Extension<Caller>,
    Json(r): Json<BulkTag>,
) -> Result<Response, ApiError> {
    let label = normal_label(&r.label)?;
    let tracks = {
        let lib = s.library.lock().expect("library poisoned");
        if let Some(ids) = &r.track_ids {
            if ids.is_empty() {
                return Err(ApiError::bad_request("track_ids cannot be empty"));
            }
            if ids.len() > 2000 {
                return Err(ApiError::bad_request("at most 2000 track_ids per request"));
            }
            let mut seen = HashSet::with_capacity(ids.len());
            let mut v = Vec::with_capacity(ids.len());
            for &id in ids {
                if seen.insert(id) {
                    if let Some(t) = lib.get_track(pm_model::TrackId(id))? {
                        v.push(t);
                    }
                }
            }
            v
        } else if let Some(a) = r.album_id {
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
    if let Some(key) = listener(&c) {
        return crate::personal_tags::bulk(&s, key, tracks, &label).await;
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
        for t in tracks {
            let Some(uri) = t.publishable_uri() else {
                out.skipped_no_identity += 1;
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
    }
    if out.tagged > 0 {
        s.notify_library();
    }
    Ok(Json(out).into_response())
}

async fn owner_delete_ids_on_homeserver(s: &NodeState, ids: Vec<String>) {
    let Some(sync) = s.sync_handle() else {
        return;
    };
    let now = pm_pubky::ids::now_micros();
    for id in ids {
        let path = pubky_social_specs::PubkySocialTag::create_path(&id);
        if sync.delete_quietly(&path).await.is_ok() {
            let lib = s.library.lock().expect("library poisoned");
            let _ = lib.mark_tag_pushed(&id, true, now);
        }
    }
}

/// `DELETE /v1/tags?...&label=` (one item, or all items with `label` when no target is given).
pub(crate) async fn delete(
    State(s): State<Arc<NodeState>>,
    Extension(c): Extension<Caller>,
    Query(r): Query<TagRef>,
) -> Result<Response, ApiError> {
    let label = r
        .label
        .clone()
        .unwrap_or_default()
        .trim()
        .trim_start_matches('#')
        .to_lowercase();
    if label.is_empty() {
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
        return crate::personal_tags::delete(&s, key, target_uri.as_deref(), &label).await;
    }
    let (url, removed_ids) = {
        let lib = s.library.lock().expect("library poisoned");
        if !has_target {
            let matches: Vec<TagRow> = lib
                .list_tags(None)?
                .into_iter()
                .filter(|t| t.label == label)
                .collect();
            let mut ids = Vec::with_capacity(matches.len());
            for row in matches {
                if lib.remove_tag(&row.uri, &row.label)? {
                    ids.push(row.id);
                }
            }
            let mut p = pending(&lib);
            let mut changed_pending = false;
            for list in p.values_mut() {
                let n = list.len();
                list.retain(|(l, _)| *l != label);
                if list.len() != n {
                    changed_pending = true;
                }
            }
            p.retain(|_, list| !list.is_empty());
            if changed_pending {
                store_pending(&lib, &p)?;
            }
            (String::new(), ids)
        } else if let Some(id) = unmatched_track(&lib, &r)? {
            let mut p = pending(&lib);
            if let Some(list) = p.get_mut(&id) {
                list.retain(|(l, _)| *l != label);
                if list.is_empty() {
                    p.remove(&id);
                }
            }
            store_pending(&lib, &p)?;
            drop(lib);
            s.notify_library();
            return Ok(Json(TagChanged {
                uri: format!("track:{id}"),
                label,
                tagged: false,
            })
            .into_response());
        } else {
            let url = target_url(&lib, &target(&r))?;
            let matching_id = lib
                .list_tags(Some(&url))?
                .into_iter()
                .find(|t| t.label == label)
                .map(|t| t.id);
            lib.remove_tag(&url, &label)?;
            (url, matching_id.into_iter().collect())
        }
    };
    owner_delete_ids_on_homeserver(&s, removed_ids).await;
    s.notify_library();
    Ok(Json(TagChanged {
        uri: url,
        label,
        tagged: false,
    })
    .into_response())
}

async fn owner_rename_or_merge(s: &Arc<NodeState>, sources: &[String], to: &str) -> ApiResult<TagEditReport> {
    let to_label = normal_label(to)?;
    let from_set: HashSet<String> = sources
        .iter()
        .map(|x| x.trim().trim_start_matches('#').to_lowercase())
        .filter(|x| !x.is_empty())
        .collect();
    if from_set.is_empty() {
        return Err(ApiError::bad_request("at least one source tag is required"));
    }

    let (old_rows, need_uris, pending_matches) = {
        let lib = s.library.lock().expect("library poisoned");
        let all = lib.list_tags(None)?;
        let old_rows: Vec<TagRow> = all
            .iter()
            .filter(|t| from_set.contains(&t.label) && t.label != to_label)
            .cloned()
            .collect();
        let existing_to: HashSet<String> = all
            .iter()
            .filter(|t| t.label == to_label)
            .map(|t| t.uri.clone())
            .collect();
        let mut need_uris = Vec::new();
        let mut seen = HashSet::new();
        for row in &old_rows {
            if !existing_to.contains(&row.uri) && seen.insert(row.uri.clone()) {
                need_uris.push(row.uri.clone());
            }
        }
        let p = pending(&lib);
        let pending_matches: Vec<i64> = p
            .iter()
            .filter(|(_, list)| list.iter().any(|(l, _)| from_set.contains(l) && l != &to_label))
            .map(|(id, _)| *id)
            .collect();
        (old_rows, need_uris, pending_matches)
    };

    if old_rows.is_empty() && pending_matches.is_empty() {
        return Ok(Json(TagEditReport {
            to: to_label,
            updated: 0,
            added: 0,
            removed: 0,
        }));
    }

    // 1. Build and write ALL new tags FIRST (and push to owner's homeserver if signed in); if any
    // write fails, stop before removing a single old tag so nothing can be lost.
    let mut built = Vec::with_capacity(need_uris.len());
    for uri in &need_uris {
        let valid_url = MusicUri::parse(uri)
            .map(|u| u.to_url())
            .ok()
            .or_else(|| pm_pubky::schemas::post_uri(uri))
            .ok_or_else(|| ApiError::bad_request(format!("{uri}: unsupported tag target")))?;
        let (tag, id) = make_tag_url(&valid_url, &to_label)?;
        built.push((tag, id));
    }

    let sync = s.sync_handle();
    if let Some(sync) = &sync {
        let now = pm_pubky::ids::now_micros();
        for (tag, id) in &built {
            let path = pubky_social_specs::PubkySocialTag::create_path(id);
            if let Err(e) = sync.write_object(&path, tag).await {
                return Err(ApiError::new(
                    StatusCode::BAD_GATEWAY,
                    format!("couldn't write new tag on homeserver: {e}"),
                ));
            }
            let lib = s.library.lock().expect("library poisoned");
            lib.add_tag(id, &tag.uri, &tag.label, tag.created_at)?;
            lib.mark_tag_synced(id, now)?;
        }
    } else {
        let lib = s.library.lock().expect("library poisoned");
        for (tag, id) in &built {
            lib.add_tag(id, &tag.uri, &tag.label, tag.created_at)?;
        }
    }

    if !pending_matches.is_empty() {
        let lib = s.library.lock().expect("library poisoned");
        let mut p = pending(&lib);
        let now = crate::playlists::now_micros();
        for tid in &pending_matches {
            if let Some(list) = p.get_mut(tid) {
                if !list.iter().any(|(l, _)| l == &to_label) {
                    list.push((to_label.clone(), now));
                }
            }
        }
        store_pending(&lib, &p)?;
    }

    // 2. Only AFTER all new writes succeed: remove the old tags locally and on the homeserver.
    let mut removed = 0usize;
    let mut old_ids = Vec::with_capacity(old_rows.len());
    {
        let lib = s.library.lock().expect("library poisoned");
        for row in &old_rows {
            if lib.remove_tag(&row.uri, &row.label)? {
                removed += 1;
                old_ids.push(row.id.clone());
            }
        }
        if !pending_matches.is_empty() {
            let mut p = pending(&lib);
            for tid in &pending_matches {
                if let Some(list) = p.get_mut(tid) {
                    let before = list.len();
                    list.retain(|(l, _)| !(from_set.contains(l) && l != &to_label));
                    removed += before.saturating_sub(list.len());
                }
            }
            p.retain(|_, list| !list.is_empty());
            store_pending(&lib, &p)?;
        }
    }
    owner_delete_ids_on_homeserver(s, old_ids).await;
    s.notify_library();
    Ok(Json(TagEditReport {
        to: to_label,
        updated: old_rows.len() + pending_matches.len(),
        added: built.len(),
        removed,
    }))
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
    Ok(owner_rename_or_merge(&s, &[body.from], &body.to)
        .await?
        .into_response())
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
    Ok(owner_rename_or_merge(&s, &body.sources, &body.to)
        .await?
        .into_response())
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
        let lib = s.library.lock().expect("library poisoned");
        let canonical_url = if has_target {
            target_url(&lib, &target(&r)).ok()
        } else {
            None
        };
        let mut raw_genres: Vec<String> = Vec::new();
        if let Some(tid) = r.track_id {
            if let Ok(Some(t)) = lib.get_track(pm_model::TrackId(tid)) {
                raw_genres.extend(t.genres);
            }
        } else if let Some(aid) = r.album_id {
            if let Ok(ts) = lib.album_tracks(aid) {
                for t in ts {
                    raw_genres.extend(t.genres);
                }
            }
        } else if let Some(arid) = r.artist_id {
            if let Ok(ts) = lib.artist_tracks(arid) {
                for t in ts {
                    raw_genres.extend(t.genres);
                }
            }
        }

        let mut owner_counts: HashMap<String, usize> = HashMap::new();
        let mut owner_applied: HashSet<String> = HashSet::new();
        if listener_key.is_none() {
            for row in lib.list_tags(None)? {
                *owner_counts.entry(row.label.clone()).or_default() += 1;
                if canonical_url.as_deref() == Some(row.uri.as_str()) {
                    owner_applied.insert(row.label);
                }
            }
            if let Some(tid) = r.track_id {
                if let Some(list) = pending(&lib).get(&tid) {
                    for (l, _) in list {
                        owner_applied.insert(l.clone());
                    }
                }
            }
        }
        (canonical_url, raw_genres, owner_counts, owner_applied)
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

    let mut following: Vec<TagSuggestion> = Vec::new();
    let viewer = listener_key
        .map(|k| k.trim_start_matches("pubky").to_string())
        .or_else(|| {
            s.sync_handle()
                .map(|h| h.z32().trim_start_matches("pubky").to_string())
        });
    if let (Some(url), Some(viewer), Some(d)) = (canonical_url.as_deref(), viewer.as_deref(), s.discovery()) {
        if let Ok(views) = d
            .nexus()
            .resources_by_uris(&[url.to_string()], Some(viewer))
            .await
        {
            if let Some(rv) = views.into_iter().next() {
                for tv in rv.tags {
                    if !tv.relationship {
                        continue;
                    }
                    let Ok(lbl) = normal_label(&tv.label) else {
                        continue;
                    };
                    if !seen_labels.insert(lbl.clone()) {
                        continue;
                    }
                    following.push(TagSuggestion {
                        label: lbl,
                        origin: "following".into(),
                        count: tv.taggers_count as usize,
                        by: tv.taggers.into_iter().take(3).collect(),
                    });
                }
            }
        }
    }
    following.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.label.cmp(&b.label)));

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
        genres,
    }))
}
