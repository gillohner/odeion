//! Tags in phone mode: stored locally in `data.json`, queued to `/pub/social/v1/tags/`
//! on the person's homeserver, sharing validation, normalization, counting, and rename/merge
//! planning with `pm-api` via `pm_pubky::tags_util`.

use super::{data, err, home, source_err, Phone};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_pubky::discovery::MUSIC_TAG;
use pm_pubky::tags_util::{make_tag_url, normal_label, plan_rename_or_merge, summarize_tags};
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

fn entry_json(t: &data::StoredTag) -> Value {
    json!({
        "uri": t.uri,
        "label": t.label,
        "created_at": t.created_at,
        "synced": t.synced,
        "pending": false,
        "read_only": is_read_only(t),
    })
}

fn entries_for(l: &data::Local, uri: &str) -> Vec<Value> {
    let mut rows: Vec<_> = l.tags.values().filter(|t| t.uri == uri).map(entry_json).collect();
    rows.sort_by(|a, b| a["label"].as_str().cmp(&b["label"].as_str()));
    rows
}

fn entries_all(l: &data::Local) -> Vec<Value> {
    let mut rows: Vec<_> = l.tags.values().collect();
    rows.sort_by(|a, b| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| a.label.cmp(&b.label))
            .then_with(|| a.uri.cmp(&b.uri))
    });
    rows.into_iter().map(entry_json).collect()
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
        return Json(json!({ "tags": entries_all(&l), "pending": 0 })).into_response();
    }
    let uri = match data::item_url(&p, q.uri.as_deref(), q.track_id) {
        Ok(u) => u,
        Err(e) if q.track_id.is_some() && e.status == StatusCode::UNPROCESSABLE_ENTITY => {
            return Json(json!({ "uri": Value::Null, "tags": [] })).into_response();
        }
        Err(e) => return source_err(e),
    };
    Json(json!({ "uri": uri, "tags": entries_for(&l, &uri) })).into_response()
}

/// `PUT /v1/tags { uri?, track_id?, label }`.
pub(crate) async fn put(State(p): State<Arc<Phone>>, Json(body): Json<PutTag>) -> Response {
    let url = match data::item_url(&p, body.uri.as_deref(), body.track_id) {
        Ok(u) => u,
        Err(e) => return source_err(e),
    };
    if let Some(post_id) = data::own_post_id(&p, &url) {
        let l = match data::load(&p) {
            Ok(l) => l,
            Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
        };
        let col = l.playlists.get(&post_id);
        let known_collection = col.is_some() || l.bookmarks.contains_key(&url);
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
    let label = match normal_label(&body.label) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::UNPROCESSABLE_ENTITY, &e),
    };
    let (tag, id) = match make_tag_url(&url, &label) {
        Ok(x) => x,
        Err(e) => return err(StatusCode::UNPROCESSABLE_ENTITY, &e),
    };
    let mut need_suggested = false;
    if let Err(e) = data::change(&p, |l| {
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
        need_suggested = super::suggested::record_wanted_in_local(l, &url, "track");
    }) {
        return data::not_kept(e);
    }
    p.data_soon();
    if need_suggested {
        super::suggested::spawn_if_idle(&p);
    }
    let tags = data::load(&p).map(|l| entries_for(&l, &url)).unwrap_or_default();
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
    let mut only_legacy = false;
    let mut bad_label = None;
    if let Err(e) = data::change(&p, |l| {
        let matched: Vec<_> = l
            .tags
            .iter()
            .filter(|(_, t)| target_url.as_deref().is_none_or(|u| t.uri == u))
            .collect();
        let editable_have = matched
            .iter()
            .filter(|(_, t)| !is_read_only(t))
            .map(|(_, t)| t.label.as_str());
        let label = match pm_pubky::tags_util::stored_label(editable_have, asked) {
            Ok(lb) => lb,
            Err(msg) => {
                bad_label = Some(msg);
                return;
            }
        };
        let remove_ids: Vec<(String, String, String)> = l
            .tags
            .iter()
            .filter(|(_, t)| {
                !is_read_only(t) && target_url.as_deref().is_none_or(|u| t.uri == u) && t.label == label
            })
            .map(|(id, t)| (id.clone(), t.uri.clone(), t.label.clone()))
            .collect();
        if remove_ids.is_empty()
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
        p.data_soon();
    }
    let tags = target_url
        .as_deref()
        .and_then(|u| data::load(&p).ok().map(|l| entries_for(&l, u)))
        .unwrap_or_default();
    Json(json!({ "deleted": deleted, "uri": target_url, "tags": tags })).into_response()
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
    for raw in body.uris {
        if let Ok(u) = data::item_url(&p, Some(&raw), None) {
            urls.push(u);
        }
    }
    let mut tagged = 0usize;
    let mut already = 0usize;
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
                tagged += 1;
            }
        }
    }) {
        return data::not_kept(e);
    }
    if tagged > 0 {
        p.data_soon();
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
            .filter(|(_, t)| !is_read_only(t))
            .map(|(id, t)| (id.clone(), t.uri.clone(), t.label.clone()))
            .collect();
        match plan_rename_or_merge(
            snapshot
                .iter()
                .map(|(id, u, lb)| (id.as_str(), u.as_str(), lb.as_str())),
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

/// `GET /v1/tags/suggestions?uri=&track_id=`: mine -> following -> network -> suggested -> genre.
pub(crate) async fn suggestions(State(p): State<Arc<Phone>>, Query(q): Query<TagQuery>) -> Response {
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
            l.tags
                .values()
                .filter(|t| t.uri == u)
                .map(|t| t.label.clone())
                .collect()
        })
        .unwrap_or_default();
    let mine: Vec<Value> = summaries_of(&l)
        .into_iter()
        .filter(|s| !on_target.contains(&s.label))
        .take(12)
        .map(|s| json!({ "label": s.label, "count": s.count }))
        .collect();
    let mut seen: HashSet<String> = on_target;
    for m in &mine {
        if let Some(lb) = m["label"].as_str() {
            seen.insert(lb.to_string());
        }
    }
    let (mut following, mut network) = (Vec::new(), Vec::new());
    if let (Some(url), Some(viewer), Some(d)) = (target_url.as_deref(), p.pubky.as_deref(), data::discovery())
    {
        let wait = std::time::Duration::from_millis(if cfg!(test) { 500 } else { 3000 });
        let (fol, net) = tokio::time::timeout(
            wait,
            pm_pubky::discovery::suggest_reach_tags(d.nexus(), url, viewer),
        )
        .await
        .unwrap_or_default();
        let to_json = |t: pm_pubky::discovery::ReachTag| {
            json!({
                "label": t.label,
                "origin": t.origin,
                "count": t.count,
                "by": t.by,
            })
        };
        following = fol
            .into_iter()
            .filter(|t| seen.insert(t.label.clone()))
            .map(to_json)
            .collect();
        network = net
            .into_iter()
            .filter(|t| seen.insert(t.label.clone()))
            .map(to_json)
            .collect();
    }
    let suggested: Vec<Value> = target_url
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
            let artist_names: Vec<String> = p
                .songs
                .list()
                .into_iter()
                .filter(|s| q.track_id == Some(s.id) || s.canonical.as_deref() == Some(u))
                .flat_map(|s| s.artists)
                .collect();
            let artist_refs: Vec<&str> = artist_names.iter().map(String::as_str).collect();
            super::suggested::tags_for_sources_excluding(&l, &[(from, u)], &artist_refs)
                .into_iter()
                .filter(|s| seen.insert(s.label.clone()))
                .map(|s| json!({ "label": s.label, "origin": format!("suggested:{}", s.from), "count": 0, "by": [] }))
                .collect()
        })
        .unwrap_or_default();
    Json(json!({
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
    let tidal_on = super::tidal::streams(&p);
    let qobuz_on = super::qobuz::streams(&p);
    let order = super::stored_play_order(p.store.as_ref());
    let items: Vec<Value> = page
        .items
        .iter()
        .filter(|c| c.is_ok())
        .filter_map(|c| home::item_of(c, &order, tidal_on, qobuz_on))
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
