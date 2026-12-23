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
    label: Option<String>,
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

fn entry_json(t: &data::StoredTag) -> Value {
    json!({
        "uri": t.uri,
        "label": t.label,
        "created_at": t.created_at,
        "synced": t.synced,
        "pending": false,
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
    let (tag, id) = match make_tag_url(&url, &body.label) {
        Ok(x) => x,
        Err(e) => return err(StatusCode::UNPROCESSABLE_ENTITY, &e),
    };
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
        l.pending.push(data::Pending::Tag {
            id: id.clone(),
            uri: tag.uri.clone(),
            label: tag.label.clone(),
            on: true,
            at: tag.created_at,
        });
    }) {
        return data::not_kept(e);
    }
    p.data_soon();
    let tags = data::load(&p).map(|l| entries_for(&l, &url)).unwrap_or_default();
    Json(json!({ "uri": url, "tags": tags, "synced": false })).into_response()
}

/// `DELETE /v1/tags?uri=&track_id=&label=`.
pub(crate) async fn delete(State(p): State<Arc<Phone>>, Query(q): Query<TagQuery>) -> Response {
    let has_target = q.track_id.is_some() || q.uri.as_deref().is_some_and(|u| !u.trim().is_empty());
    let target_url = if has_target {
        match data::item_url(&p, q.uri.as_deref(), q.track_id) {
            Ok(u) => Some(u),
            Err(e) => return source_err(e),
        }
    } else {
        None
    };
    let label = q
        .label
        .as_deref()
        .map(|s| s.trim().trim_start_matches('#').to_lowercase())
        .filter(|s| !s.is_empty());
    let Some(label) = label else {
        return err(StatusCode::BAD_REQUEST, "label is required");
    };
    let mut deleted = 0usize;
    if let Err(e) = data::change(&p, |l| {
        let remove_ids: Vec<(String, String, String)> = l
            .tags
            .iter()
            .filter(|(_, t)| target_url.as_deref().is_none_or(|u| t.uri == u) && t.label == label)
            .map(|(id, t)| (id.clone(), t.uri.clone(), t.label.clone()))
            .collect();
        for (id, uri, lb) in remove_ids {
            if l.tags.remove(&id).is_some() {
                deleted += 1;
            }
            l.pending.push(data::Pending::Tag {
                id,
                uri,
                label: lb,
                on: false,
                at: pm_pubky::ids::now_micros(),
            });
        }
    }) {
        return data::not_kept(e);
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
                l.pending.push(data::Pending::Tag {
                    id,
                    uri: tag.uri,
                    label: tag.label,
                    on: true,
                    at: tag.created_at,
                });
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
                for (uri, new_id, tag) in plan.adds {
                    updated_uris.insert(uri.clone());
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
                    l.pending.push(data::Pending::Tag {
                        id: new_id,
                        uri,
                        label: tag.label,
                        on: true,
                        at: tag.created_at,
                    });
                    added += 1;
                }
                for old_id in plan.deletes {
                    if let Some(removed) = l.tags.remove(&old_id) {
                        updated_uris.insert(removed.uri.clone());
                        removed_count += 1;
                        l.pending.push(data::Pending::Tag {
                            id: old_id,
                            uri: removed.uri,
                            label: removed.label,
                            on: false,
                            at: pm_pubky::ids::now_micros(),
                        });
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

/// `GET /v1/tags/suggestions?uri=&track_id=`: mine -> following -> genre.
pub(crate) async fn suggestions(State(p): State<Arc<Phone>>, Query(q): Query<TagQuery>) -> Response {
    let l = match data::load(&p) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let on_target: HashSet<String> = data::item_url(&p, q.uri.as_deref(), q.track_id)
        .ok()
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
    Json(json!({ "mine": mine, "following": [], "genres": [] })).into_response()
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
        limit: Some(q.limit.unwrap_or(24).clamp(1, 60)),
        ..Default::default()
    };
    let Ok(Ok(page)) = tokio::time::timeout(std::time::Duration::from_secs(4), d.pinakes().search(&sq)).await
    else {
        return Json(json!({ "tag": norm, "items": [] })).into_response();
    };
    let tidal_on = super::tidal::streams(&p);
    let qobuz_on = super::qobuz::streams(&p);
    let items: Vec<Value> = page
        .items
        .iter()
        .filter(|c| c.is_ok())
        .filter_map(|c| home::item_of(c, tidal_on, qobuz_on))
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
    tags.sort_by(|a, b| b[1].as_u64().cmp(&a[1].as_u64()));
    Json(json!({ "tags": tags })).into_response()
}
