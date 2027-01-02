//! Tags in phone mode: stored locally in `data.json`, queued to `/pub/social/v1/tags/`
//! on the person's homeserver, sharing validation, normalization, counting, and rename/merge
//! planning with `pm-api` via `pm_pubky::tags_util`.

use super::song_ids::addresses_of;
use super::{data, err, home, source_err, Phone};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_pubky::discovery::MUSIC_TAG;
use pm_pubky::song_identity::{address_rank, once_per_label, SongAddresses};
use pm_pubky::tags_util::{make_tag_url, normal_label, plan_rename_or_merge_with_fallback, summarize_tags};
use pm_pubky::SearchQuery;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

#[derive(Deserialize, Default)]
pub(crate) struct TagQuery {
    uri: Option<String>,
    track_id: Option<i64>,
    album_id: Option<String>,
    artist_id: Option<String>,
    label: Option<String>,
    /// Removing: only at the address asked with, not at the song's others (a tag moved between two)
    exact: Option<u8>,
}

fn unsupported_target(q: &TagQuery) -> Option<Response> {
    if q.album_id.is_some() || q.artist_id.is_some() {
        return Some(err(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Album and artist tags need an Odeion node",
        ));
    }
    None
}

#[derive(Deserialize)]
pub(crate) struct PutTag {
    uri: Option<String>,
    track_id: Option<i64>,
    label: String,
}

#[derive(Deserialize)]
pub(crate) struct BulkTag {
    #[serde(default)]
    track_ids: Vec<i64>,
    #[serde(default)]
    uris: Vec<String>,
    label: String,
}

#[derive(Deserialize)]
pub(crate) struct RenameBody {
    from: String,
    to: String,
}

#[derive(Deserialize)]
pub(crate) struct MergeBody {
    sources: Vec<String>,
    to: String,
}

#[derive(Deserialize, Default)]
pub(crate) struct SuggestPrefix {
    prefix: Option<String>,
}

#[derive(Deserialize, Default)]
pub(crate) struct DiscoverTagQuery {
    limit: Option<usize>,
    tags: Option<String>,
}

fn is_read_only(t: &data::StoredTag) -> bool {
    t.path
        .as_deref()
        .is_some_and(|p| !p.starts_with("/pub/social/v1/tags/"))
}

fn is_known_collection_post(p: &Phone, l: &data::Local, post_u: &str) -> bool {
    if let Some(pid) = data::own_post_id(p, post_u) {
        return l.playlists.get(&pid).is_some_and(|c| c.visibility == "public");
    }
    if l.not_collection_posts.contains(post_u) {
        return false;
    }
    l.bookmarks
        .keys()
        .any(|k| data::bookmark_key(k).as_ref() == post_u)
}

fn is_bulk_editable_uri(p: &Phone, l: &data::Local, uri: &str) -> bool {
    let Some(post_u) = pm_pubky::schemas::post_uri(uri) else {
        return true;
    };
    is_known_collection_post(p, l, &post_u)
}

fn entry_json(p: &Phone, l: &data::Local, t: &data::StoredTag) -> Value {
    json!({
        "uri": t.uri,
        "label": t.label,
        "created_at": t.created_at,
        "synced": t.synced,
        "pending": false,
        "read_only": is_read_only(t),
        "stays": !is_bulk_editable_uri(p, l, &t.uri),
    })
}

/// The person's tags on `uri`, wherever the song's tags are kept: one row per label, the one that
/// can be changed here before an older read-only one.
fn entries_for(p: &Phone, l: &data::Local, uri: &str) -> Vec<Value> {
    let song = addresses_of(p, l, uri);
    let mut rows: Vec<_> = l.tags.values().filter(|t| song.has(&t.uri)).collect();
    rows.sort_by(|a, b| (&a.label, &a.uri).cmp(&(&b.label, &b.uri)));
    once_per_label(rows, |t| &t.label, |t| (is_read_only(t), address_rank(&t.uri).0))
        .into_iter()
        .map(|t| entry_json(p, l, t))
        .collect()
}

/// Whether the song has this tag under another of its addresses, so that no second one is made.
fn tagged_elsewhere(p: &Phone, l: &data::Local, url: &str, label: &str) -> bool {
    let song = addresses_of(p, l, url);
    let mut with = l.tags.values().filter(|t| t.label == label && !is_read_only(t));
    with.any(|t| t.uri != url && song.has(&t.uri))
}

fn entries_all(p: &Phone, l: &data::Local) -> Vec<Value> {
    let mut rows: Vec<_> = l.tags.values().collect();
    rows.sort_by(|a, b| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| a.label.cmp(&b.label))
            .then_with(|| a.uri.cmp(&b.uri))
    });
    rows.into_iter().map(|t| entry_json(p, l, t)).collect()
}

fn summaries_of(l: &data::Local) -> Vec<pm_pubky::tags_util::TagSummary> {
    summarize_tags(l.tags.values().map(|t| (t.label.as_str(), t.created_at)))
}

/// `GET /v1/tags`: all individual tag entries (no target) or tags on a target (`?uri=` / `?track_id=`).
pub(crate) async fn list(State(p): State<Arc<Phone>>, Query(q): Query<TagQuery>) -> Response {
    if let Some(r) = unsupported_target(&q) {
        return r;
    }
    let l = match data::load(&p) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let has_target = q.track_id.is_some() || q.uri.as_deref().is_some_and(|u| !u.trim().is_empty());
    if !has_target {
        return Json(json!({ "tags": entries_all(&p, &l), "pending": 0 })).into_response();
    }
    let uri = match data::item_url(&p, q.uri.as_deref(), q.track_id) {
        Ok(u) => u,
        Err(e) if q.track_id.is_some() && e.status == StatusCode::UNPROCESSABLE_ENTITY => {
            return Json(json!({ "uri": Value::Null, "tags": [] })).into_response();
        }
        Err(e) => return source_err(e),
    };
    Json(json!({ "uri": uri, "tags": entries_for(&p, &l, &uri) })).into_response()
}

/// `PUT /v1/tags { uri?, track_id?, label }`.
pub(crate) async fn put(State(p): State<Arc<Phone>>, Json(body): Json<PutTag>) -> Response {
    let raw_url = match data::item_url(&p, body.uri.as_deref(), body.track_id) {
        Ok(u) => u,
        Err(e) => return source_err(e),
    };
    let url = if body.track_id.is_none()
        && pm_pubky::schemas::post_uri(&raw_url).is_none()
        && data::own_post_id(&p, &raw_url).is_none()
    {
        super::song_ids::resolve_save_target(&p, &raw_url).await.url
    } else {
        raw_url
    };
    put_resolved(&p, url, body.label).await
}

async fn put_resolved(p: &Arc<Phone>, url: String, raw_label: String) -> Response {
    if let Some(post_id) = data::own_post_id(p, &url) {
        let l = match data::load(p) {
            Ok(l) => l,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
        };
        let col = l.playlists.get(&post_id);
        let known_collection = col.is_some()
            || (!l.priv_not_collections.contains_key(&post_id)
                && !l.not_collection_posts.contains(&url)
                && l.bookmarks.keys().any(|k| data::bookmark_key(k).as_ref() == url));
        if !known_collection {
            return err(
                StatusCode::CONFLICT,
                "make this collection public before tagging it",
            );
        }
        if let Some(col) = col {
            if col.visibility != "public" {
                return err(
                    StatusCode::CONFLICT,
                    "make this collection public before tagging it",
                );
            }
            if col.pub_head.is_none() {
                return err(
                    StatusCode::CONFLICT,
                    "this collection\u{2019}s public copy isn\u{2019}t on your homeserver yet; wait a moment and try again",
                );
            }
            if let Some(acct) = p.account().await {
                match acct.hs.has_public_post(&acct.session, &post_id).await {
                    pm_pubky::homeserver::PublicPostState::Yes => {}
                    pm_pubky::homeserver::PublicPostState::No => {
                        return err(
                            StatusCode::CONFLICT,
                            "this collection\u{2019}s public copy isn\u{2019}t on your homeserver yet; wait a moment and try again",
                        );
                    }
                    pm_pubky::homeserver::PublicPostState::Unknown => {
                        return err(
                            StatusCode::CONFLICT,
                            "your homeserver didn\u{2019}t answer to confirm this collection is public; try again",
                        );
                    }
                }
            }
        }
    }
    let label = match normal_label(&raw_label) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::UNPROCESSABLE_ENTITY, &e),
    };
    let (tag, id) = match make_tag_url(&url, &label) {
        Ok(x) => x,
        Err(e) => return err(StatusCode::UNPROCESSABLE_ENTITY, &e),
    };
    let mut need_suggested = false;
    let shown_for_target = take_phone_shown(&url);
    if let Err(e) = data::change(p, |l| {
        if tagged_elsewhere(p, l, &url, &tag.label) {
            return;
        }
        l.tags.insert(
            id.clone(),
            data::StoredTag {
                uri: tag.uri.clone(),
                label: tag.label.clone(),
                created_at: tag.created_at,
                synced: false,
                path: None,
            },
        );
        data::queue_tag_op(
            l,
            id.clone(),
            tag.uri.clone(),
            tag.label.clone(),
            true,
            tag.created_at,
            None,
        );
        let mut fb: HashMap<String, pm_pubky::tag_ranking::AffinityStats> = l
            .tag_feedback
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        pm_pubky::tag_ranking::record_feedback(&mut fb, &tag.label, &shown_for_target);
        l.tag_feedback = fb.into_iter().collect();
        need_suggested = super::suggested::record_wanted_in_local(l, &url, "track");
    }) {
        return data::not_kept(e);
    }
    home::clear_cache_for(p);
    p.data_soon();
    if need_suggested {
        super::suggested::spawn_if_idle(p);
    }
    let tags = data::load(p)
        .map(|l| entries_for(p, &l, &url))
        .unwrap_or_default();
    Json(json!({ "uri": url, "tags": tags, "synced": false })).into_response()
}

/// `DELETE /v1/tags?uri=&track_id=&label=`.
pub(crate) async fn delete(State(p): State<Arc<Phone>>, Query(q): Query<TagQuery>) -> Response {
    if let Some(r) = unsupported_target(&q) {
        return r;
    }
    let has_target = q.track_id.is_some() || q.uri.as_deref().is_some_and(|u| !u.trim().is_empty());
    let target_url = if has_target {
        match data::item_url(&p, q.uri.as_deref(), q.track_id) {
            Ok(u) => Some(u),
            Err(e) => return source_err(e),
        }
    } else {
        None
    };
    let Some(asked) = q.label.as_deref().filter(|s| !s.trim().is_empty()) else {
        return err(StatusCode::BAD_REQUEST, "label is required");
    };
    let mut deleted = 0usize;
    let mut kept = 0usize;
    let mut only_legacy = false;
    let mut bad_label = None;
    if let Err(e) = data::change(&p, |l| {
        // (all the song's addresses: the tag goes wherever it is kept)
        let exact = q.exact.is_some_and(|n| n != 0);
        let song = target_url.as_deref().map(|u| {
            if exact {
                SongAddresses::only(u)
            } else {
                addresses_of(&p, l, u)
            }
        });
        let matched: Vec<_> = l
            .tags
            .iter()
            .filter(|(_, t)| song.as_ref().is_none_or(|a| a.has(&t.uri)))
            .collect();
        let editable_have = matched
            .iter()
            .filter(|(_, t)| {
                !is_read_only(t) && (target_url.is_some() || is_bulk_editable_uri(&p, l, &t.uri))
            })
            .map(|(_, t)| t.label.as_str());
        let non_readonly_have = matched
            .iter()
            .filter(|(_, t)| !is_read_only(t))
            .map(|(_, t)| t.label.as_str());
        let label =
            match pm_pubky::tags_util::stored_label_with_fallback(editable_have, non_readonly_have, asked) {
                Ok(lb) => lb,
                Err(msg) => {
                    bad_label = Some(msg);
                    return;
                }
            };
        if target_url.is_none() {
            kept = l
                .tags
                .values()
                .filter(|t| t.label == label && !is_read_only(t) && !is_bulk_editable_uri(&p, l, &t.uri))
                .map(|t| t.uri.as_str())
                .collect::<HashSet<_>>()
                .len();
        }
        let remove_ids: Vec<(String, String, String)> = l
            .tags
            .iter()
            .filter(|(_, t)| {
                !is_read_only(t)
                    && song
                        .as_ref()
                        .map_or_else(|| is_bulk_editable_uri(&p, l, &t.uri), |a| a.has(&t.uri))
                    && t.label == label
            })
            .map(|(id, t)| (id.clone(), t.uri.clone(), t.label.clone()))
            .collect();
        if remove_ids.is_empty()
            && kept == 0
            && matched.iter().any(|(_, t)| {
                is_read_only(t)
                    && t.label
                        .trim_start_matches('#')
                        .eq_ignore_ascii_case(asked.trim().trim_start_matches('#'))
            })
        {
            only_legacy = true;
            return;
        }
        for (id, uri, lb) in remove_ids {
            if l.tags.remove(&id).is_some() {
                deleted += 1;
            }
            data::queue_tag_op(l, id, uri, lb, false, pm_pubky::ids::now_micros(), None);
        }
    }) {
        return data::not_kept(e);
    }
    if let Some(msg) = bad_label {
        return err(StatusCode::BAD_REQUEST, &msg);
    }
    if only_legacy {
        return err(
            StatusCode::BAD_REQUEST,
            "Older Pubky tags are read-only on this phone; remove them on a node or in pubky.app",
        );
    }
    if deleted > 0 {
        home::clear_cache_for(&p);
        p.data_soon();
    }
    let tags = target_url
        .as_deref()
        .and_then(|u| data::load(&p).ok().map(|l| entries_for(&p, &l, u)))
        .unwrap_or_default();
    let mut resp = json!({ "deleted": deleted, "uri": target_url, "tags": tags, "kept": kept });
    if target_url.is_none() {
        resp["removed"] = json!(deleted);
    }
    Json(resp).into_response()
}

/// Apply an approved batch of proposed `(uri/track_id, label)` pairs via `put`.
/// Skips tags already present and returns ONLY the newly added pairs.
pub(crate) async fn batch_apply(p: &Arc<Phone>, pairs: &[pm_pubky::ai::TagBatchPair]) -> Response {
    if pairs.is_empty() {
        return err(StatusCode::BAD_REQUEST, "at least one tag pair is required");
    }
    if pairs.len() > pm_pubky::ai::AI_MAX_BATCH_PAIRS {
        return err(
            StatusCode::BAD_REQUEST,
            &format!("at most {} tag pairs per batch", pm_pubky::ai::AI_MAX_BATCH_PAIRS),
        );
    }

    let mut parsed_pairs = Vec::with_capacity(pairs.len());
    let mut raw_urls = Vec::with_capacity(pairs.len());
    for pair in pairs {
        let (uri, track_id) = pm_pubky::ai::parse_synthetic_track_uri(pair.uri.as_deref(), pair.track_id);
        let url = match data::item_url(p, uri.as_deref(), track_id) {
            Ok(u) => u,
            Err(e) => return source_err(e),
        };
        let label = match normal_label(&pair.label) {
            Ok(l) => l,
            Err(e) => return err(StatusCode::UNPROCESSABLE_ENTITY, &e),
        };
        raw_urls.push(url);
        parsed_pairs.push(label);
    }
    let resolved_urls =
        super::song_ids::resolve_save_targets_bounded(p, &raw_urls, std::time::Duration::from_secs(4)).await;
    let normalized: Vec<(String, String)> = resolved_urls
        .into_iter()
        .zip(parsed_pairs)
        .map(|(res, label)| (res.url, label))
        .collect();

    let local = match data::load(p) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let mut have: HashSet<(String, String)> = local
        .tags
        .values()
        .map(|t| {
            let l = normal_label(&t.label).unwrap_or_else(|_| t.label.clone());
            (t.uri.clone(), l)
        })
        .collect();

    let mut added: Vec<pm_pubky::ai::TagBatchPair> = Vec::new();
    let mut skipped_existing = 0usize;

    for (url, label) in normalized {
        if !have.insert((url.clone(), label.clone())) || tagged_elsewhere(p, &local, &url, &label) {
            skipped_existing += 1;
            continue;
        }
        let resp = put_resolved(p, url.clone(), label.clone()).await;
        if !resp.status().is_success() {
            if !added.is_empty() {
                let _ = undo_pairs(p, &added).await;
            }
            return resp;
        }
        added.push(pm_pubky::ai::TagBatchPair {
            uri: Some(url),
            track_id: None,
            label,
        });
    }

    Json(pm_pubky::ai::TagBatchApplyResponse {
        added,
        skipped_existing,
    })
    .into_response()
}

async fn undo_pairs(p: &Arc<Phone>, pairs: &[pm_pubky::ai::TagBatchPair]) -> Result<usize, Box<Response>> {
    let mut validated = Vec::with_capacity(pairs.len());
    for pair in pairs {
        let (uri, track_id) = pm_pubky::ai::parse_synthetic_track_uri(pair.uri.as_deref(), pair.track_id);
        if uri.is_none() && track_id.is_none() {
            return Err(Box::new(err(
                StatusCode::BAD_REQUEST,
                "each pair needs uri or track_id",
            )));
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
        let resp = delete(
            State(p.clone()),
            Query(TagQuery {
                uri,
                track_id,
                album_id: None,
                artist_id: None,
                label: Some(label),
                exact: None,
            }),
        )
        .await;
        let status = resp.status();
        if status.is_success() {
            if let Ok(bytes) = axum::body::to_bytes(resp.into_body(), 64 * 1024).await {
                if let Ok(v) = serde_json::from_slice::<Value>(&bytes) {
                    removed += v["deleted"].as_u64().unwrap_or(0) as usize;
                    continue;
                }
            }
            removed += 1;
        } else if !matches!(
            status,
            StatusCode::BAD_REQUEST | StatusCode::NOT_FOUND | StatusCode::UNPROCESSABLE_ENTITY
        ) {
            return Err(Box::new(resp));
        }
    }
    Ok(removed)
}

/// Undo ONLY the `(uri, label)` pairs newly added by a previous `batch_apply` response.
pub(crate) async fn batch_undo(p: &Arc<Phone>, pairs: &[pm_pubky::ai::TagBatchPair]) -> Response {
    if pairs.len() > pm_pubky::ai::AI_MAX_BATCH_PAIRS {
        return err(
            StatusCode::BAD_REQUEST,
            &format!("at most {} tag pairs per undo", pm_pubky::ai::AI_MAX_BATCH_PAIRS),
        );
    }

    match undo_pairs(p, pairs).await {
        Ok(removed) => Json(pm_pubky::ai::TagBatchUndoResponse { removed }).into_response(),
        Err(resp) => *resp,
    }
}

/// `POST /v1/tags/tracks { label, track_ids }`.
pub(crate) async fn tracks(State(p): State<Arc<Phone>>, Json(body): Json<BulkTag>) -> Response {
    if body.track_ids.is_empty() || body.track_ids.len() > 2000 {
        return err(StatusCode::BAD_REQUEST, "1 to 2000 track_ids per request");
    }
    bulk(
        State(p),
        Json(BulkTag {
            track_ids: body.track_ids,
            uris: Vec::new(),
            label: body.label,
        }),
    )
    .await
}

/// `POST /v1/tags/bulk`.
pub(crate) async fn bulk(State(p): State<Arc<Phone>>, Json(body): Json<BulkTag>) -> Response {
    let label = match normal_label(&body.label) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::UNPROCESSABLE_ENTITY, &e),
    };
    let mut urls = Vec::new();
    let mut skipped_no_identity = 0usize;
    for id in body.track_ids {
        match data::item_url(&p, None, Some(id)) {
            Ok(u) => urls.push(u),
            Err(e) if e.status == StatusCode::UNPROCESSABLE_ENTITY => skipped_no_identity += 1,
            Err(_) => skipped_no_identity += 1,
        }
    }
    let raw_urls: Vec<String> = body
        .uris
        .iter()
        .filter_map(|raw| data::item_url(&p, Some(raw), None).ok())
        .collect();
    if !raw_urls.is_empty() {
        let resolved =
            super::song_ids::resolve_save_targets_bounded(&p, &raw_urls, std::time::Duration::from_secs(4))
                .await;
        urls.extend(resolved.into_iter().map(|r| r.url));
    }
    let mut tagged = 0usize;
    let mut already = 0usize;
    let mut need_suggested = false;
    if let Err(e) = data::change(&p, |l| {
        let existing: HashSet<String> = l
            .tags
            .values()
            .filter(|t| t.label == label)
            .map(|t| t.uri.clone())
            .collect();
        let mut seen = HashSet::new();
        for url in urls {
            if !seen.insert(url.clone()) {
                continue;
            }
            if let Some(post_id) = data::own_post_id(&p, &url) {
                let ok = l
                    .playlists
                    .get(&post_id)
                    .is_some_and(|c| c.visibility == "public" && c.pub_head.is_some());
                if !ok {
                    continue;
                }
            } else if pm_pubky::schemas::post_uri(&url).is_some_and(|u| l.not_collection_posts.contains(&u)) {
                continue;
            }
            if existing.contains(&url) {
                already += 1;
                continue;
            }
            if let Ok((tag, id)) = make_tag_url(&url, &label) {
                l.tags.insert(
                    id.clone(),
                    data::StoredTag {
                        uri: tag.uri.clone(),
                        label: tag.label.clone(),
                        created_at: tag.created_at,
                        synced: false,
                        path: None,
                    },
                );
                data::queue_tag_op(l, id, tag.uri, tag.label, true, tag.created_at, None);
                if pm_pubky::schemas::post_uri(&url).is_none() {
                    need_suggested |= super::suggested::record_wanted_in_local(l, &url, "track");
                }
                tagged += 1;
            }
        }
    }) {
        return data::not_kept(e);
    }
    if tagged > 0 {
        home::clear_cache_for(&p);
        p.data_soon();
    }
    if need_suggested {
        super::suggested::spawn_if_idle(&p);
    }
    Json(json!({
        "label": label,
        "tagged": tagged,
        "already": already,
        "skipped_no_identity": skipped_no_identity,
    }))
    .into_response()
}

fn run_rename_merge(p: &Phone, from: &[String], to: &str) -> Response {
    let to_label = match normal_label(to) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::UNPROCESSABLE_ENTITY, &e),
    };
    let mut updated_uris = HashSet::new();
    let mut added = 0usize;
    let mut removed_count = 0usize;
    let mut plan_err = None;
    if let Err(e) = data::change(p, |l| {
        let snapshot: Vec<(String, String, String)> = l
            .tags
            .iter()
            .filter(|(_, t)| !is_read_only(t) && is_bulk_editable_uri(p, l, &t.uri))
            .map(|(id, t)| (id.clone(), t.uri.clone(), t.label.clone()))
            .collect();
        let fallback_labels: Vec<String> = l.tags.values().map(|t| t.label.clone()).collect();
        match plan_rename_or_merge_with_fallback(
            snapshot
                .iter()
                .map(|(id, u, lb)| (id.as_str(), u.as_str(), lb.as_str())),
            fallback_labels.iter().map(String::as_str),
            from,
            &to_label,
        ) {
            Ok(plan) => {
                let mut added_by_uri = HashMap::new();
                for (uri, new_id, tag) in plan.adds {
                    updated_uris.insert(uri.clone());
                    added_by_uri.insert(uri.clone(), new_id.clone());
                    l.tags.insert(
                        new_id.clone(),
                        data::StoredTag {
                            uri: uri.clone(),
                            label: tag.label.clone(),
                            created_at: tag.created_at,
                            synced: false,
                            path: None,
                        },
                    );
                    data::queue_tag_op(l, new_id, uri, tag.label, true, tag.created_at, None);
                    added += 1;
                }
                for old_id in plan.deletes {
                    if let Some(removed) = l.tags.remove(&old_id) {
                        updated_uris.insert(removed.uri.clone());
                        removed_count += 1;
                        let after = added_by_uri.get(&removed.uri).cloned().or_else(|| {
                            l.tags
                                .iter()
                                .find(|(_, t)| t.uri == removed.uri && t.label == to_label)
                                .filter(|(tid, t)| {
                                    !t.synced
                                        || l.pending.iter().any(|op| {
                                            matches!(op, data::Pending::Tag { id: x, on: true, .. } if x == *tid)
                                        })
                                })
                                .map(|(tid, _)| tid.clone())
                        });
                        data::queue_tag_op(
                            l,
                            old_id,
                            removed.uri,
                            removed.label,
                            false,
                            pm_pubky::ids::now_micros(),
                            after,
                        );
                    }
                }
            }
            Err(e) => {
                plan_err = Some(e);
            }
        }
    }) {
        return data::not_kept(e);
    }
    if let Some(msg) = plan_err {
        return err(StatusCode::UNPROCESSABLE_ENTITY, &msg);
    }
    if added > 0 || removed_count > 0 {
        home::clear_cache_for(p);
        p.data_soon();
    }
    Json(json!({
        "to": to_label,
        "updated": updated_uris.len(),
        "added": added,
        "removed": removed_count,
    }))
    .into_response()
}

/// `POST /v1/tags/rename { from, to }`.
pub(crate) async fn rename(State(p): State<Arc<Phone>>, Json(b): Json<RenameBody>) -> Response {
    if b.from.trim().is_empty() {
        return err(StatusCode::BAD_REQUEST, "from is required");
    }
    if normal_label(&b.from).is_err() || normal_label(&b.to).is_err() {
        return err(StatusCode::UNPROCESSABLE_ENTITY, "invalid tag label");
    }
    run_rename_merge(&p, &[b.from], &b.to)
}

/// `POST /v1/tags/merge { sources, to }`.
pub(crate) async fn merge(State(p): State<Arc<Phone>>, Json(b): Json<MergeBody>) -> Response {
    if b.sources.is_empty() || normal_label(&b.to).is_err() {
        return err(StatusCode::UNPROCESSABLE_ENTITY, "invalid tag label");
    }
    for f in &b.sources {
        if normal_label(f).is_err() {
            return err(StatusCode::UNPROCESSABLE_ENTITY, "invalid tag label");
        }
    }
    run_rename_merge(&p, &b.sources, &b.to)
}

type PhoneShownMap = std::sync::Mutex<HashMap<String, (std::time::Instant, Vec<String>)>>;

fn recent_phone_shown() -> &'static PhoneShownMap {
    static M: std::sync::OnceLock<PhoneShownMap> = std::sync::OnceLock::new();
    M.get_or_init(Default::default)
}

fn take_phone_shown(url: &str) -> Vec<String> {
    let mut g = recent_phone_shown().lock().expect("phone shown poisoned");
    g.retain(|_, (at, _)| at.elapsed() < std::time::Duration::from_secs(1800));
    g.remove(url).map(|(_, ls)| ls).unwrap_or_default()
}

/// `GET /v1/tags/suggestions?uri=&track_id=`: scores tags from this item, its album/artist,
/// your similar songs on this phone, and catalogue tags (privately learning what you take vs pass
/// over), returning at most 8 in `ranked` plus the grouped compatibility fields.
pub(crate) async fn suggestions(State(p): State<Arc<Phone>>, Query(q): Query<TagQuery>) -> Response {
    use pm_pubky::tag_ranking::{rank_suggestions, EvidenceKind, Origin as RankOrigin, RankInput, Signal};

    if let Some(r) = unsupported_target(&q) {
        return r;
    }
    let l = match data::load(&p) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let target_url = data::item_url(&p, q.uri.as_deref(), q.track_id).ok();
    let on_target: HashSet<String> = target_url
        .as_deref()
        .map(|u| {
            let song = addresses_of(&p, &l, u);
            l.tags
                .values()
                .filter(|t| song.has(&t.uri))
                .map(|t| t.label.clone())
                .collect()
        })
        .unwrap_or_default();
    let mut mine_counts: HashMap<String, usize> = HashMap::new();
    let mut tags_by_uri: HashMap<String, Vec<String>> = HashMap::new();
    for t in l.tags.values() {
        *mine_counts.entry(t.label.clone()).or_default() += 1;
        tags_by_uri
            .entry(t.uri.clone())
            .or_default()
            .push(t.label.clone());
    }
    let mine: Vec<Value> = summaries_of(&l)
        .into_iter()
        .filter(|s| !on_target.contains(&s.label))
        .take(12)
        .map(|s| json!({ "label": s.label, "count": s.count }))
        .collect();
    let mut seen: HashSet<String> = on_target.clone();
    for m in &mine {
        if let Some(lb) = m["label"].as_str() {
            seen.insert(lb.to_string());
        }
    }

    let all_songs = p.songs.list();
    let target_song = all_songs.iter().find(|s| {
        q.track_id == Some(s.id)
            || target_url
                .as_deref()
                .is_some_and(|u| s.canonical.as_deref() == Some(u))
    });
    let artist_names: Vec<String> = target_song.map(|s| s.artists.clone()).unwrap_or_default();
    let mut same_album_uris: HashSet<String> = HashSet::new();
    let mut same_artist_uris: HashSet<String> = HashSet::new();
    if let Some(ts) = target_song {
        let target_album_id = ts.album_id();
        let target_artists: HashSet<String> = ts.artists.iter().map(|a| a.trim().to_lowercase()).collect();
        for other in &all_songs {
            if other.id == ts.id {
                continue;
            }
            let u = other
                .canonical
                .clone()
                .unwrap_or_else(|| format!("track:{}", other.id));
            if target_album_id.is_some() && other.album_id() == target_album_id {
                same_album_uris.insert(u.clone());
            }
            if other
                .artists
                .iter()
                .any(|a| target_artists.contains(&a.trim().to_lowercase()))
            {
                same_artist_uris.insert(u);
            }
        }
    }
    let mut same_collection_uris: HashSet<String> = HashSet::new();
    for c in l.playlists.values() {
        let has_t = target_url
            .as_deref()
            .is_some_and(|tu| c.playlist.items.iter().any(|it| it.uri == tu));
        if has_t {
            for it in &c.playlist.items {
                if target_url.as_deref() != Some(it.uri.as_str()) {
                    same_collection_uris.insert(it.uri.clone());
                }
            }
        }
    }

    let mut reach_items: Vec<pm_pubky::discovery::SourcedReachTag> = Vec::new();
    let (mut following, mut network) = (Vec::new(), Vec::new());
    if let (Some(url), Some(viewer), Some(d)) = (target_url.as_deref(), p.pubky.as_deref(), data::discovery())
    {
        let wait = std::time::Duration::from_millis(if cfg!(test) { 500 } else { 3000 });
        reach_items = tokio::time::timeout(
            wait,
            pm_pubky::discovery::suggest_reach_tags_for(d.nexus(), &[("song", url)], viewer),
        )
        .await
        .unwrap_or_default();
        let to_json = |t: &pm_pubky::discovery::ReachTag| {
            json!({
                "label": t.label,
                "origin": t.origin,
                "count": t.count,
                "by": t.by,
            })
        };
        for it in &reach_items {
            if !seen.insert(it.tag.label.clone()) {
                continue;
            }
            if it.tag.origin == "following" {
                following.push(to_json(&it.tag));
            } else {
                network.push(to_json(&it.tag));
            }
        }
    }

    let raw_suggested: Vec<super::suggested::PhoneSuggestedTag> = target_url
        .as_deref()
        .map(|u| {
            let from = match pm_pubky::tags_util::kind_of_music_uri(u, "track") {
                "artist" => "artist",
                "album" => "album",
                _ => match super::item::service_item_of_url(u).map(|(_, k, _)| k) {
                    Some("album") => "album",
                    Some("artist") => "artist",
                    _ => "song",
                },
            };
            let artist_refs: Vec<&str> = artist_names.iter().map(String::as_str).collect();
            super::suggested::tags_for_sources_excluding(&l, &[(from, u)], &artist_refs)
        })
        .unwrap_or_default();
    let suggested: Vec<Value> = raw_suggested
        .iter()
        .filter(|s| seen.insert(s.label.clone()))
        .map(|s| json!({ "label": s.label, "origin": format!("suggested:{}", s.from), "count": 0, "by": [] }))
        .collect();

    let mut signals: Vec<Signal> = Vec::new();
    let add_uri_hits = |uris: &HashSet<String>, kind: EvidenceKind, out: &mut Vec<Signal>| {
        let mut counts: HashMap<String, usize> = HashMap::new();
        for u in uris {
            if let Some(ls) = tags_by_uri.get(u) {
                for l in ls {
                    *counts.entry(l.clone()).or_default() += 1;
                }
            }
        }
        for (lb, hits) in counts {
            out.push(Signal {
                raw_label: lb,
                kind,
                hits,
                count: hits,
                by: Vec::new(),
                custom_weight: None,
            });
        }
    };
    add_uri_hits(&same_album_uris, EvidenceKind::OwnSameAlbum, &mut signals);
    add_uri_hits(&same_artist_uris, EvidenceKind::OwnSameArtist, &mut signals);
    add_uri_hits(
        &same_collection_uris,
        EvidenceKind::OwnSameCollection,
        &mut signals,
    );

    // Catalogue co-occurrence from cached suggested labels on this phone
    let target_cat: HashSet<String> = raw_suggested.iter().map(|s| s.label.clone()).collect();
    if !target_cat.is_empty() {
        let mut overlap_by_user_label: HashMap<String, usize> = HashMap::new();
        for (cu, cached) in &l.suggested_cache {
            if target_url.as_deref() == Some(cu.as_str()) {
                continue;
            }
            let hits = cached
                .labels
                .iter()
                .chain(cached.genres.iter())
                .filter(|c| target_cat.contains(*c))
                .count();
            if hits > 0 {
                if let Some(ls) = tags_by_uri.get(cu) {
                    for lb in ls {
                        *overlap_by_user_label.entry(lb.clone()).or_default() += hits;
                    }
                }
            }
        }
        for (lb, overlap) in overlap_by_user_label {
            let tot = mine_counts.get(&lb).copied().unwrap_or(1) as f64;
            let lift = 3.8 * (overlap as f64).ln_1p().min(2.0) / (tot + 3.0).ln();
            signals.push(Signal {
                raw_label: lb,
                kind: EvidenceKind::OwnSameCatalogue,
                hits: overlap,
                count: overlap,
                by: Vec::new(),
                custom_weight: Some(lift),
            });
        }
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

    let fb: HashMap<String, pm_pubky::tag_ranking::AffinityStats> = l
        .tag_feedback
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let artist_refs: Vec<&str> = artist_names.iter().map(String::as_str).collect();
    let ranked_items = rank_suggestions(RankInput {
        applied: &on_target,
        mine_counts: &mine_counts,
        artist_names: &artist_refs,
        feedback: &fb,
        signals,
    });
    if let Some(u) = target_url {
        let shown: Vec<String> = ranked_items.iter().map(|r| r.label.clone()).collect();
        let mut g = recent_phone_shown().lock().expect("phone shown poisoned");
        g.retain(|_, (at, _)| at.elapsed() < std::time::Duration::from_secs(1800));
        if g.len() >= 256 {
            g.clear();
        }
        g.insert(u, (std::time::Instant::now(), shown));
    }
    let ranked: Vec<Value> = ranked_items
        .into_iter()
        .map(|rt| {
            json!({
                "label": rt.label,
                "origin": match rt.origin {
                    RankOrigin::Mine => "mine",
                    RankOrigin::Following => "following",
                    RankOrigin::Network => "network",
                    RankOrigin::Suggested => "suggested",
                    RankOrigin::Genre => "genre",
                },
                "count": rt.count,
                "by": rt.by,
            })
        })
        .collect();

    Json(json!({
        "ranked": ranked,
        "mine": mine,
        "following": following,
        "network": network,
        "suggested": suggested,
        "genres": []
    }))
    .into_response()
}

/// `GET /v1/search/tags?prefix=`.
pub(crate) async fn search_tags(State(p): State<Arc<Phone>>, Query(q): Query<SuggestPrefix>) -> Response {
    let prefix = q
        .prefix
        .unwrap_or_default()
        .trim()
        .trim_start_matches('#')
        .to_lowercase();
    if prefix.is_empty() {
        return Json(json!({ "mine": [], "others": [] })).into_response();
    }
    let l = match data::load(&p) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let mine: Vec<Value> = summaries_of(&l)
        .into_iter()
        .filter(|s| s.label.starts_with(&prefix))
        .take(8)
        .map(|s| json!({ "label": s.label, "count": s.count }))
        .collect();
    let mine_labels: HashSet<String> = mine
        .iter()
        .filter_map(|v| v["label"].as_str().map(str::to_string))
        .collect();
    let others: Vec<String> = match data::discovery() {
        Some(d) => tokio::time::timeout(
            std::time::Duration::from_secs(2),
            d.nexus().tags_by_prefix(&prefix, 8),
        )
        .await
        .ok()
        .and_then(|r| r.ok())
        .unwrap_or_default()
        .into_iter()
        .filter(|lbl| !mine_labels.contains(lbl))
        .collect(),
        None => Vec::new(),
    };
    Json(json!({ "mine": mine, "others": others })).into_response()
}

/// `GET /v1/discover/tag/{label}`.
pub(crate) async fn discover_tag(
    State(p): State<Arc<Phone>>,
    Path(label): Path<String>,
    Query(q): Query<DiscoverTagQuery>,
) -> Response {
    let Ok(norm) = normal_label(&label) else {
        return err(StatusCode::UNPROCESSABLE_ENTITY, "invalid tag");
    };
    let Some(d) = data::discovery() else {
        return Json(json!({ "tag": norm, "items": [] })).into_response();
    };
    let sq = SearchQuery {
        tags: Some(format!("{MUSIC_TAG},{norm}")),
        match_: Some("all".into()),
        limit: Some(q.limit.unwrap_or(24).clamp(1, 60)),
        ..Default::default()
    };
    let Ok(Ok(page)) = tokio::time::timeout(std::time::Duration::from_secs(4), d.pinakes().search(&sq)).await
    else {
        return Json(json!({ "tag": norm, "items": [] })).into_response();
    };
    let active = p.active_sources();
    let order = super::stored_play_order(p.store.as_ref());
    let items: Vec<Value> = page
        .items
        .iter()
        .filter(|c| c.is_ok())
        .filter_map(|c| home::item_of(c, &order, active))
        .collect();
    Json(json!({ "tag": norm, "items": items })).into_response()
}

/// `GET /v1/discover/co-tags?tags=a,b`.
pub(crate) async fn co_tags(State(_p): State<Arc<Phone>>, Query(q): Query<DiscoverTagQuery>) -> Response {
    let Some(d) = data::discovery() else {
        return Json(json!({ "tags": [] })).into_response();
    };
    let selected: Vec<String> = q
        .tags
        .unwrap_or_default()
        .split(',')
        .filter_map(|t| normal_label(t).ok())
        .collect();
    let mut joined = vec![MUSIC_TAG.to_string()];
    joined.extend(selected.iter().cloned());
    let sq = SearchQuery {
        tags: Some(joined.join(",")),
        match_: Some("all".into()),
        facet: Some("tags".into()),
        limit: Some(20),
        ..Default::default()
    };
    let mut counts: HashMap<String, i64> = HashMap::new();
    if let Ok(Ok(page)) =
        tokio::time::timeout(std::time::Duration::from_secs(3), d.pinakes().search(&sq)).await
    {
        for f in page.facets.unwrap_or_default().tags {
            if f.label != MUSIC_TAG && !selected.contains(&f.label) {
                counts.insert(f.label, f.count);
            }
        }
    }
    let mut tags: Vec<Value> = counts.into_iter().map(|(l, c)| json!([l, c])).collect();
    tags.sort_by(|a, b| {
        b[1].as_i64()
            .cmp(&a[1].as_i64())
            .then_with(|| a[0].as_str().cmp(&b[0].as_str()))
    });
    Json(json!({ "tags": tags })).into_response()
}

/// `GET /v1/discover/uri?uri=|track_id=`.
pub(crate) async fn discover_uri(State(p): State<Arc<Phone>>, Query(q): Query<TagQuery>) -> Response {
    if let Some(r) = unsupported_target(&q) {
        return r;
    }
    let url = match data::item_url(&p, q.uri.as_deref(), q.track_id) {
        Ok(u) => u,
        Err(e) if q.track_id.is_some() && e.status == StatusCode::UNPROCESSABLE_ENTITY => {
            return Json(
                json!({ "uri": Value::Null, "indexed": false, "tags": [], "taggers": 0, "faces": {} }),
            )
            .into_response();
        }
        Err(e) => return source_err(e),
    };
    let Some(d) = data::discovery() else {
        return err(StatusCode::BAD_GATEWAY, "Pubky unavailable on this phone");
    };
    match tokio::time::timeout(std::time::Duration::from_secs(3), d.nexus().resource_by_uri(&url)).await {
        Ok(Ok(view)) => {
            let mut tags: Vec<(String, u64)> = view
                .tags
                .iter()
                .map(|t| (t.label.clone(), t.taggers_count.max(t.taggers.len() as u64)))
                .collect();
            tags.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            let faces: std::collections::BTreeMap<String, Vec<String>> = view
                .tags
                .iter()
                .map(|t| (t.label.clone(), t.taggers.iter().take(6).cloned().collect()))
                .collect();
            Json(json!({
                "uri": url,
                "indexed": true,
                "taggers": view.distinct_taggers() as u64,
                "faces": faces,
                "tags": tags,
            }))
            .into_response()
        }
        Ok(Err(pm_pubky::nexus::NexusError::NotFound)) => {
            Json(json!({ "uri": url, "indexed": false, "tags": [], "taggers": 0, "faces": {} }))
                .into_response()
        }
        Ok(Err(e)) => err(StatusCode::BAD_GATEWAY, &format!("Pubky did not answer: {e}")),
        Err(_) => err(StatusCode::BAD_GATEWAY, "Pubky timed out"),
    }
}

#[cfg(test)]
mod phone_ranking_tests {
    use super::super::{data, Config, Phone, TidalConf};
    use super::{put, suggestions, PutTag, TagQuery};
    use axum::{body::to_bytes, extract::Query, extract::State, http::StatusCode, response::Response, Json};
    use serde_json::{json, Value};

    async fn read_json(resp: Response) -> (StatusCode, Value) {
        let st = resp.status();
        let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        (st, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    #[tokio::test]
    async fn phone_picker_ranks_by_similarity_uses_user_spelling_drops_noise_and_learns_privately() {
        let dir = tempfile::tempdir().unwrap();
        let music_dir = dir.path().join("data/music");
        std::fs::create_dir_all(&music_dir).unwrap();
        let u1 = "https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111";
        let u2 = "https://musicbrainz.org/recording/22222222-2222-4222-8222-222222222222";
        let u3 = "https://musicbrainz.org/recording/33333333-3333-4333-8333-333333333333";
        let u4 = "https://musicbrainz.org/recording/44444444-4444-4444-8444-444444444444";

        let make_song_json = |id: i64, title: &str, artist: &str, album: Option<&str>, canon: &str| {
            json!({
                "id": id,
                "file": format!("{id}-t.flac"),
                "title": title,
                "artists": [artist],
                "album": album,
                "album_artist": album.map(|_| artist),
                "year": 2023,
                "container": "flac",
                "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                "bytes": 1000,
                "canonical": canon,
            })
        };
        std::fs::write(
            music_dir.join("songs.json"),
            serde_json::to_vec(&vec![
                make_song_json(1, "Target", "Aphex Twin", Some("Selected Works"), u1),
                make_song_json(2, "Same Artist", "Aphex Twin", None, u2),
                make_song_json(3, "Same Album", "Aphex Twin", Some("Selected Works"), u3),
                make_song_json(4, "Col Peer", "Other", None, u4),
            ])
            .unwrap(),
        )
        .unwrap();

        let p = Phone::new(Config {
            dir: dir.path().join("data"),
            cache: dir.path().join("cache"),
            version: "0".into(),
            pubky: None,
            tidal: TidalConf {
                auth_base: "http://127.0.0.1:9".into(),
                login_base: "http://127.0.0.1:9".into(),
                v1_base: "http://127.0.0.1:9".into(),
                browser: None,
                device: None,
            },
        })
        .unwrap();

        data::change(&p, |l| {
            for n in 1..=8 {
                l.tags.insert(
                    format!("fav-{n}"),
                    data::StoredTag {
                        uri: format!("https://tidal.com/track/{n}"),
                        label: "favorites".into(),
                        created_at: n,
                        synced: false,
                        path: None,
                    },
                );
            }
            l.tags.insert(
                "dnb-1".into(),
                data::StoredTag {
                    uri: u4.into(),
                    label: "dnb".into(),
                    created_at: 10,
                    synced: false,
                    path: None,
                },
            );
            l.tags.insert(
                "deep-1".into(),
                data::StoredTag {
                    uri: u4.into(),
                    label: "deep".into(),
                    created_at: 11,
                    synced: false,
                    path: None,
                },
            );
            l.tags.insert(
                "warm-1".into(),
                data::StoredTag {
                    uri: u3.into(),
                    label: "warm".into(),
                    created_at: 12,
                    synced: false,
                    path: None,
                },
            );
            l.tags.insert(
                "idm-1".into(),
                data::StoredTag {
                    uri: u2.into(),
                    label: "idm".into(),
                    created_at: 13,
                    synced: false,
                    path: None,
                },
            );
            let pl = pm_pubky::schemas::Playlist::new(
                "Late",
                None,
                None,
                vec![
                    pm_pubky::schemas::PlaylistItem::new(&pm_model::MusicUri::parse(u1).unwrap()),
                    pm_pubky::schemas::PlaylistItem::new(&pm_model::MusicUri::parse(u4).unwrap()),
                ],
            );
            l.playlists.insert(
                "c1".into(),
                data::StoredCollection {
                    id: "c1".into(),
                    playlist: pl,
                    visibility: "private".into(),
                    synced: false,
                    priv_head: None,
                    pub_head: None,
                    base: None,
                    pub_retry: false,
                    local_sources: Default::default(),
                },
            );
            l.suggested_cache.insert(
                u1.into(),
                data::StoredSuggested {
                    uri: u1.into(),
                    kind: "track".into(),
                    labels: vec![
                        "drum-and-bass".into(),
                        "seen-live".into(),
                        "Aphex Twin".into(),
                        "breakbeat".into(),
                    ],
                    artist_names: vec!["Aphex Twin".into()],
                    status: "ok".into(),
                    fetched_at: 10,
                    next_retry_at: 1000,
                    ..Default::default()
                },
            );
            l.suggested_cache.insert(
                u4.into(),
                data::StoredSuggested {
                    uri: u4.into(),
                    kind: "track".into(),
                    labels: vec!["drum-and-bass".into()],
                    artist_names: vec!["Other".into()],
                    status: "ok".into(),
                    fetched_at: 10,
                    next_retry_at: 1000,
                    ..Default::default()
                },
            );
        })
        .unwrap();

        let (st, sug) = read_json(
            suggestions(
                State(p.clone()),
                Query(TagQuery {
                    uri: None,
                    track_id: Some(1),
                    album_id: None,
                    artist_id: None,
                    label: None,
                    exact: None,
                }),
            )
            .await,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{sug}");
        let ranked: Vec<&str> = sug["ranked"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x["label"].as_str().unwrap())
            .collect();
        assert!(ranked.len() <= 8, "{ranked:?}");
        assert!(
            ranked.contains(&"dnb") && !ranked.contains(&"drum-and-bass"),
            "user spelling dnb wins: {ranked:?}"
        );
        assert!(
            !ranked.contains(&"seen-live") && !ranked.contains(&"aphex-twin"),
            "noise dropped: {ranked:?}"
        );
        assert!(
            ranked.contains(&"warm") && ranked.contains(&"idm") && ranked.contains(&"deep"),
            "{ranked:?}"
        );

        let (st_put, _) = read_json(
            put(
                State(p.clone()),
                Json(PutTag {
                    uri: None,
                    track_id: Some(1),
                    label: "breakbeat".into(),
                }),
            )
            .await,
        )
        .await;
        assert_eq!(st_put, StatusCode::OK);
        let loaded = data::load(&p).unwrap();
        assert_eq!(loaded.tag_feedback.get("breakbeat").map(|x| x.taken), Some(1));
        assert!(loaded.tag_feedback.get("warm").is_some_and(|x| x.passed >= 1));
    }

    #[tokio::test]
    async fn bookmarked_private_own_collection_and_non_collection_stay_protected() {
        let dir = tempfile::tempdir().unwrap();
        let own_key = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
        let p = Phone::new(Config {
            dir: dir.path().join("data"),
            cache: dir.path().join("cache"),
            version: "0".into(),
            pubky: Some(own_key.into()),
            tidal: TidalConf {
                auth_base: "http://127.0.0.1:9".into(),
                login_base: "http://127.0.0.1:9".into(),
                v1_base: "http://127.0.0.1:9".into(),
                browser: None,
                device: None,
            },
        })
        .unwrap();
        let now = pm_pubky::ids::now_micros();
        let priv_id = pm_pubky::ids::timestamp_id(now - 30_000);
        let not_id = pm_pubky::ids::timestamp_id(now - 20_000);
        let pub_id = pm_pubky::ids::timestamp_id(now - 10_000);
        let priv_col = format!("pubky://{own_key}/pub/social/v1/posts/{priv_id}");
        let own_non_col = format!("pubky://{own_key}/pub/social/v1/posts/{not_id}");
        let pub_col = format!("pubky://{own_key}/pub/social/v1/posts/{pub_id}");
        data::change(&p, |l| {
            let pl = pm_pubky::schemas::Playlist::new("Mixed", None, None, vec![]);
            l.playlists.insert(
                priv_id.clone(),
                data::StoredCollection {
                    id: priv_id.clone(),
                    playlist: pl.clone(),
                    visibility: "private".into(),
                    synced: false,
                    priv_head: None,
                    pub_head: None,
                    base: None,
                    pub_retry: false,
                    local_sources: Default::default(),
                },
            );
            l.playlists.insert(
                pub_id.clone(),
                data::StoredCollection {
                    id: pub_id.clone(),
                    playlist: pl,
                    visibility: "public".into(),
                    synced: true,
                    priv_head: None,
                    pub_head: Some("edit1".into()),
                    base: None,
                    pub_retry: false,
                    local_sources: Default::default(),
                },
            );
            l.priv_not_collections.insert(not_id.clone(), "edit1".into());
            l.bookmarks.insert(priv_col.clone(), 1);
            l.bookmarks.insert(own_non_col.clone(), 2);
            for (idx, u) in [priv_col.as_str(), own_non_col.as_str(), pub_col.as_str()]
                .iter()
                .enumerate()
            {
                l.tags.insert(
                    format!("t-{idx}"),
                    data::StoredTag {
                        uri: (*u).to_string(),
                        label: "dub".into(),
                        created_at: idx as i64 + 1,
                        synced: false,
                        path: None,
                    },
                );
            }
        })
        .unwrap();

        let remote_other_key = "bdcw5rdyfxswnpnxnmepn5com3xm83rfazphcfp9zkxxqsow6ycy";
        let remote_not_id = pm_pubky::ids::timestamp_id(now - 5_000);
        let remote_non_col = format!("pubky://{remote_other_key}/pub/social/v1/posts/{remote_not_id}");
        data::change(&p, |l| {
            l.not_collection_posts.insert(remote_non_col.clone());
            l.bookmarks.insert(remote_non_col.clone(), 3);
        })
        .unwrap();

        let l = data::load(&p).unwrap();
        assert!(super::is_known_collection_post(&p, &l, &pub_col));
        assert!(!super::is_known_collection_post(&p, &l, &priv_col));
        assert!(!super::is_known_collection_post(&p, &l, &own_non_col));
        assert!(!super::is_known_collection_post(&p, &l, &remote_non_col));
    }

    #[tokio::test]
    async fn bulk_tags_record_wanted_songs_for_suggested_resolution() {
        let dir = tempfile::tempdir().unwrap();
        let p = Phone::new(Config {
            dir: dir.path().join("data"),
            cache: dir.path().join("cache"),
            version: "0".into(),
            pubky: None,
            tidal: TidalConf {
                auth_base: "http://127.0.0.1:9".into(),
                login_base: "http://127.0.0.1:9".into(),
                v1_base: "http://127.0.0.1:9".into(),
                browser: None,
                device: None,
            },
        })
        .unwrap();
        let u1 = "https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111";
        let u2 = "https://musicbrainz.org/recording/22222222-2222-4222-8222-222222222222";
        let (st, resp) = read_json(
            super::bulk(
                State(p.clone()),
                Json(super::BulkTag {
                    track_ids: Vec::new(),
                    uris: vec![u1.into(), u2.into()],
                    label: "ambient".into(),
                }),
            )
            .await,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{resp}");
        assert_eq!(resp["tagged"], 2);
        let loaded = data::load(&p).unwrap();
        assert!(
            loaded.suggested_wanted.contains_key(u1) && loaded.suggested_wanted.contains_key(u2),
            "bulk-tagged songs must be recorded in suggested_wanted like single-tagged songs: {:?}",
            loaded.suggested_wanted
        );
    }

    #[tokio::test]
    async fn bulk_delete_counts_kept_legacy_label_on_stays_post_when_no_editable_match() {
        let dir = tempfile::tempdir().unwrap();
        let p = Phone::new(Config {
            dir: dir.path().join("data"),
            cache: dir.path().join("cache"),
            version: "0".into(),
            pubky: None,
            tidal: TidalConf {
                auth_base: "http://127.0.0.1:9".into(),
                login_base: "http://127.0.0.1:9".into(),
                v1_base: "http://127.0.0.1:9".into(),
                browser: None,
                device: None,
            },
        })
        .unwrap();
        let other_key = "bdcw5rdyfxswnpnxnmepn5com3xm83rfazphcfp9zkxxqsow6ycy";
        let post_id = pm_pubky::ids::timestamp_id(pm_pubky::ids::now_micros() - 5_000);
        let stays_post = format!("pubky://{other_key}/pub/social/v1/posts/{post_id}");
        let (tag, tid) = super::make_tag_url(&stays_post, "#chill").unwrap();
        assert_eq!(tag.label, "#chill");
        let (ed_tag, ed_tid) = super::make_tag_url(
            "https://musicbrainz.org/recording/44444444-4444-4444-8444-444444444444",
            "chill",
        )
        .unwrap();
        data::change(&p, |l| {
            l.not_collection_posts.insert(stays_post.clone());
            l.tags.insert(
                tid,
                data::StoredTag {
                    uri: tag.uri,
                    label: tag.label,
                    created_at: tag.created_at,
                    synced: true,
                    path: Some("/pub/social/v1/tags/tag1.json".into()),
                },
            );
            // Normalized `chill` on an editable song must not shadow exact `#chill` on the stays post.
            l.tags.insert(
                ed_tid.clone(),
                data::StoredTag {
                    uri: ed_tag.uri,
                    label: ed_tag.label,
                    created_at: ed_tag.created_at,
                    synced: true,
                    path: Some("/pub/social/v1/tags/tag2.json".into()),
                },
            );
            // Also keep a read-only legacy tag with the same spelling to verify `kept == 1` stops `only_legacy`.
            l.tags.insert(
                "ro-legacy".into(),
                data::StoredTag {
                    uri: "https://musicbrainz.org/recording/33333333-3333-4333-8333-333333333333".into(),
                    label: "#chill".into(),
                    created_at: 1,
                    synced: true,
                    path: Some("/pub/pubky.app/tags/old.json".into()),
                },
            );
        })
        .unwrap();

        let (st, resp) = read_json(
            super::delete(
                State(p.clone()),
                Query(TagQuery {
                    uri: None,
                    track_id: None,
                    album_id: None,
                    artist_id: None,
                    label: Some("#chill".into()),
                    exact: None,
                }),
            )
            .await,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{resp}");
        assert_eq!(resp["deleted"], 0, "{resp}");
        assert_eq!(resp["removed"], 0, "{resp}");
        assert_eq!(resp["kept"], 1, "{resp}");
        assert!(
            data::load(&p).unwrap().tags.contains_key(&ed_tid),
            "editable normalized `chill` tag must not be deleted when deleting `#chill`"
        );
    }
}
