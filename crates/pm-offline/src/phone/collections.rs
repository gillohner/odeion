//! Collections, shared collections, profiles, and Follow in phone mode, using `pm_pubky` shared
//! readers, parsers, validators, and homeserver sync (`data.json`).

use super::{data, err, item, songs, Phone};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_pubky::collections_util::{
    self, checked_layout, checked_name, fetch_following, followed_targets, parse_item_uris, parse_link,
    parse_social_post, read_all_public, read_one_public, ReadError,
};
use pm_pubky::homeserver::ListBounds;
use pm_pubky::schemas::Validatable;
use pm_pubky::{v1, Playlist, PlaylistItem};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;

#[derive(Deserialize)]
pub(crate) struct CreatePlaylist {
    name: String,
    description: Option<String>,
    image: Option<String>,
    layout: Option<String>,
    #[serde(default)]
    uris: Vec<String>,
    #[serde(default)]
    track_ids: Vec<i64>,
}

#[derive(Deserialize)]
pub(crate) struct UpdatePlaylist {
    name: Option<String>,
    description: Option<String>,
    image: Option<String>,
    layout: Option<String>,
    uris: Option<Vec<String>>,
}

#[derive(Deserialize)]
pub(crate) struct AddItems {
    #[serde(default)]
    uris: Vec<String>,
    #[serde(default)]
    track_ids: Vec<i64>,
}

#[derive(Deserialize)]
pub(crate) struct VisibilityBody {
    public: bool,
}

#[derive(Deserialize)]
pub(crate) struct FromQueue {
    name: String,
    #[serde(default)]
    uris: Vec<String>,
}

#[derive(Deserialize, Default)]
pub(crate) struct ResolveQuery {
    link: Option<String>,
}

fn summary_json(col: &data::StoredCollection, song_map: &HashMap<String, &songs::Song>) -> Value {
    let mut covers = Vec::new();
    for it in col.playlist.items.iter().take(60) {
        if let Some(s) = song_map.get(&it.uri) {
            if s.cover.is_some() {
                if let Some(aid) = s.album_id() {
                    let u = format!("/v1/library/albums/{aid}/cover");
                    if !covers.contains(&u) {
                        covers.push(u);
                        if covers.len() == 4 {
                            break;
                        }
                    }
                }
            }
        }
    }
    json!({
        "id": col.id,
        "name": col.playlist.name,
        "description": col.playlist.description,
        "image": col.playlist.image,
        "items": col.playlist.items.len(),
        "created_at": col.playlist.created_at,
        "updated_at": col.playlist.updated_at,
        "visibility": col.visibility,
        "synced": col.synced,
        "public_kept": col.visibility != "public" && col.pub_head.is_some(),
        "covers": covers,
        "layout": col.playlist.layout.clone().unwrap_or_else(|| "list".into()),
        "tracks_only": col.playlist.is_tracks_only(),
    })
}

type SvcTrackMeta = item::SvcTrackMeta;

fn item_service_track(
    p: &Phone,
    it: &PlaylistItem,
    local_sources: &std::collections::BTreeMap<String, String>,
) -> Option<(&'static str, &'static str, String)> {
    if let Some(hit) = item::service_item_for_phone_url(p, &it.uri) {
        return Some(hit);
    }
    let local = local_sources
        .get(&it.uri)
        .and_then(|u| item::parse_server_track_uri(u))?;
    match it.source.as_ref() {
        Some(pin) if pin.service != local.0 => None,
        _ => Some(local),
    }
}

fn hydrate_service_tracks_cached_only(
    p: &Phone,
    items: &[PlaylistItem],
    local_sources: &std::collections::BTreeMap<String, String>,
) -> HashMap<String, SvcTrackMeta> {
    let mut out = HashMap::new();
    for it in items {
        if let Some((svc, "track", sid)) = item_service_track(p, it, local_sources) {
            if !out.contains_key(&it.uri) {
                if let Some(meta) = item::cached_service_track_now_for(p, svc, &sid) {
                    out.insert(it.uri.clone(), meta);
                }
            }
        }
    }
    out
}

async fn hydrate_service_tracks_bounded(
    p: &Arc<Phone>,
    items: &[PlaylistItem],
    local_sources: &std::collections::BTreeMap<String, String>,
    max_lookups: usize,
    budget: std::time::Duration,
    yt_gen: Option<u64>,
) -> HashMap<String, SvcTrackMeta> {
    use futures_util::StreamExt;
    let mut out = hydrate_service_tracks_cached_only(p, items, local_sources);
    let mut seen = std::collections::HashSet::new();
    let unique: Vec<(String, String, String)> = items
        .iter()
        .filter_map(|it| {
            let (svc, "track", sid) = item_service_track(p, it, local_sources)? else {
                return None;
            };
            (p.is_source_active(svc)
                && (svc != "youtube" || p.is_youtube_open_gen(yt_gen))
                && !out.contains_key(&it.uri)
                && !item::recently_failed_service_track_for(p, svc, &sid)
                && seen.insert(it.uri.clone()))
            .then(|| (it.uri.clone(), svc.to_string(), sid))
        })
        .take(max_lookups)
        .collect();
    if unique.is_empty() {
        return out;
    }
    let _ = tokio::time::timeout(budget, async {
        let mut stream = futures_util::stream::iter(unique)
            .map(|(uri, svc, sid)| {
                let p = p.clone();
                async move {
                    let meta = item::cached_service_track_with_gen(&p, &svc, &sid, yt_gen).await;
                    (uri, meta)
                }
            })
            .buffer_unordered(8);
        while let Some((uri, meta)) = stream.next().await {
            if let Some(m) = meta {
                out.insert(uri, m);
            }
        }
    })
    .await;
    out
}

fn song_by_canonical(p: &Phone) -> HashMap<String, songs::Song> {
    p.songs
        .list()
        .into_iter()
        .filter_map(|s| s.canonical.clone().map(|u| (u, s)))
        .collect()
}

fn detail_json_with_meta(
    p: &Phone,
    col: &data::StoredCollection,
    svc_meta: &HashMap<String, SvcTrackMeta>,
) -> Value {
    let all = p.songs.list();
    let by_url: HashMap<String, &songs::Song> = all
        .iter()
        .filter_map(|s| s.canonical.as_ref().map(|u| (u.clone(), s)))
        .collect();
    let mut summary = summary_json(col, &by_url);
    if summary["covers"].as_array().is_some_and(Vec::is_empty) {
        let mut svc_covers = Vec::new();
        for it in col.playlist.items.iter().take(60) {
            if let Some(img) = svc_meta.get(&it.uri).and_then(|m| m.image.as_ref()) {
                if !svc_covers.contains(img) {
                    svc_covers.push(img.clone());
                    if svc_covers.len() == 4 {
                        break;
                    }
                }
            }
        }
        if !svc_covers.is_empty() {
            summary["covers"] = json!(svc_covers);
        }
    }
    let mut tracks = Vec::with_capacity(col.playlist.items.len());
    let mut entries = Vec::with_capacity(col.playlist.items.len());
    for (index, it) in col.playlist.items.iter().enumerate() {
        let kind = it.kind();
        let tr = by_url
            .get(&it.uri)
            .map(|s| {
                let mut v = s.track();
                if v["duration_ms"].as_u64() == Some(0) {
                    v["duration_ms"] = Value::Null;
                }
                v
            })
            .or_else(|| {
                svc_meta.get(&it.uri).map(|m| {
                    json!({
                        "title": m.title,
                        "artist": m.artist,
                        "image": m.image,
                        "duration_ms": m.duration_ms,
                        "album": m.album,
                        "album_id": m.album_id,
                    })
                })
            });
        entries.push(json!({
            "index": index,
            "uri": it.uri,
            "kind": kind,
            "added_at": it.added_at,
            "track": tr,
        }));
        tracks.push(tr.unwrap_or(Value::Null));
    }
    json!({
        "summary": summary,
        "playlist": col.playlist,
        "tracks": tracks,
        "entries": entries,
        "local_tracks": [],
    })
}

fn detail_json(p: &Phone, col: &data::StoredCollection) -> Value {
    detail_json_with_meta(p, col, &HashMap::new())
}

fn resolve_inputs(p: &Phone, uris: &[String], track_ids: &[i64]) -> Result<Vec<PlaylistItem>, Box<Response>> {
    let normalized: Vec<String> = uris
        .iter()
        .map(|u| item::song_page(u.trim()).unwrap_or_else(|| data::normalize_collection_uri(u)))
        .collect();
    let mut items = parse_item_uris(&normalized).map_err(|e| Box::new(err(StatusCode::BAD_REQUEST, &e)))?;
    for id in track_ids {
        let url = data::item_url(p, None, Some(*id)).map_err(|e| Box::new(super::source_err(e)))?;
        let mu = pm_model::MusicUri::parse(&url)
            .map_err(|e| Box::new(err(StatusCode::BAD_REQUEST, &e.to_string())))?;
        items.push(PlaylistItem::new(&mu));
    }
    Ok(items)
}

/// `GET /v1/playlists` (and `/v1/collections`).
pub(crate) async fn list(State(p): State<Arc<Phone>>) -> Response {
    let l = match data::load(&p) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let all = p.songs.list();
    let by_url: HashMap<String, &songs::Song> = all
        .iter()
        .filter_map(|s| s.canonical.as_ref().map(|u| (u.clone(), s)))
        .collect();
    let mut cols: Vec<&data::StoredCollection> = l.playlists.values().collect();
    cols.sort_by_key(|a| std::cmp::Reverse(a.playlist.updated_at));
    let out: Vec<Value> = cols.into_iter().map(|c| summary_json(c, &by_url)).collect();
    Json(out).into_response()
}

pub(crate) fn save_collection_items(
    p: &Phone,
    name: String,
    description: Option<String>,
    image: Option<String>,
    layout: Option<String>,
    items: Vec<PlaylistItem>,
) -> Result<Value, Box<Response>> {
    save_collection_with_local_sources(p, name, description, image, layout, items, Default::default())
}

fn save_collection_with_local_sources(
    p: &Phone,
    name: String,
    description: Option<String>,
    image: Option<String>,
    layout: Option<String>,
    items: Vec<PlaylistItem>,
    local_sources: std::collections::BTreeMap<String, String>,
) -> Result<Value, Box<Response>> {
    let name = checked_name(&name).map_err(|e| Box::new(err(StatusCode::BAD_REQUEST, &e)))?;
    let layout = layout
        .as_deref()
        .map(checked_layout)
        .transpose()
        .map_err(|e| Box::new(err(StatusCode::BAD_REQUEST, &e)))?
        .flatten();
    let now = pm_pubky::ids::now_micros();
    let id = pm_pubky::ids::timestamp_id(now);
    let mut pl = Playlist::new(
        name,
        description.filter(|d| !d.trim().is_empty()),
        image.filter(|i| !i.trim().is_empty()),
        items,
    )
    .sanitize();
    pl.created_at = now;
    pl.updated_at = now;
    pl.layout = layout;
    if let Err(e) = pl.validate(Some(&id)) {
        return Err(Box::new(err(StatusCode::BAD_REQUEST, &e.to_string())));
    }
    let col = data::StoredCollection {
        id: id.clone(),
        playlist: pl,
        visibility: "private".into(),
        synced: false,
        priv_head: None,
        pub_head: None,
        base: None,
        pub_retry: false,
        local_sources,
    };
    let detail = detail_json(p, &col);
    if let Err(e) = data::change(p, |l| {
        l.playlists.insert(id.clone(), col);
        data::queue_collection_op(l, id.clone(), data::CollectionOp::Save);
    }) {
        return Err(Box::new(data::not_kept(e)));
    }
    p.data_soon();
    Ok(detail)
}

/// `POST /v1/playlists` (and `/v1/collections`).
pub(crate) async fn create(State(p): State<Arc<Phone>>, Json(b): Json<CreatePlaylist>) -> Response {
    let items = match resolve_inputs(&p, &b.uris, &b.track_ids) {
        Ok(i) => i,
        Err(r) => return *r,
    };
    match save_collection_items(&p, b.name, b.description, b.image, b.layout, items) {
        Ok(detail) => Json(detail).into_response(),
        Err(r) => *r,
    }
}

/// Import canonical URIs (from OpenSubsonic or Jellyfin playlists) as a private phone collection,
/// keeping `service` on `PlaylistItem.source` and native stream URIs in phone-local `local_sources`.
pub(crate) fn create_imported(
    p: &Phone,
    name: String,
    description: Option<String>,
    uris: &[String],
    sources: &[Option<String>],
) -> Result<Value, Box<Response>> {
    let mut items = resolve_inputs(p, uris, &[])?;
    let mut local_sources = std::collections::BTreeMap::new();
    for (it, src) in items.iter_mut().zip(sources.iter()) {
        if let Some(raw_src) = src.as_deref() {
            if let Some((svc, _, _)) = item::parse_server_track_uri(raw_src) {
                it.source = Some(pm_pubky::ItemSource {
                    service: svc.to_string(),
                    uri: None,
                });
                local_sources.insert(it.uri.clone(), raw_src.to_string());
            }
        }
    }
    save_collection_with_local_sources(p, name, description, None, None, items, local_sources)
}

/// `POST /v1/playlists/from-queue`.
pub(crate) async fn from_queue(State(p): State<Arc<Phone>>, Json(b): Json<FromQueue>) -> Response {
    let name = match checked_name(&b.name) {
        Ok(n) => n,
        Err(e) => return err(StatusCode::BAD_REQUEST, &e),
    };
    let mut items = Vec::new();
    let mut skipped = Vec::new();
    for raw in b.uris {
        let track_id = raw.strip_prefix("track:").and_then(|s| s.parse::<i64>().ok());
        let resolved = if let Some(tid) = track_id {
            data::item_url(&p, None, Some(tid)).ok()
        } else {
            data::item_url(&p, Some(&raw), None)
                .ok()
                .filter(|u| !u.starts_with("pubky://"))
        };
        if let Some(url) = resolved {
            if let Ok(mu) = pm_model::MusicUri::parse(&url) {
                items.push(PlaylistItem::new(&mu));
                continue;
            }
        }
        skipped.push(raw);
    }
    if items.is_empty() {
        return err(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Nothing from the queue can be kept in a collection yet",
        );
    }
    let now = pm_pubky::ids::now_micros();
    let id = pm_pubky::ids::timestamp_id(now);
    let mut pl = Playlist::new(name, None, None, items);
    pl.created_at = now;
    pl.updated_at = now;
    if let Err(e) = pl.validate(Some(&id)) {
        return err(StatusCode::BAD_REQUEST, &e.to_string());
    }
    let col = data::StoredCollection {
        id: id.clone(),
        playlist: pl,
        visibility: "private".into(),
        synced: false,
        priv_head: None,
        pub_head: None,
        base: None,
        pub_retry: false,
        local_sources: Default::default(),
    };
    let detail = detail_json(&p, &col);
    if let Err(e) = data::change(&p, |l| {
        l.playlists.insert(id.clone(), col);
        data::queue_collection_op(l, id.clone(), data::CollectionOp::Save);
    }) {
        return data::not_kept(e);
    }
    p.data_soon();
    Json(json!({ "playlist": detail, "skipped": skipped })).into_response()
}

/// `GET /v1/playlists/{id}`.
pub(crate) async fn get(State(p): State<Arc<Phone>>, Path(id): Path<String>) -> Response {
    let l = match data::load(&p) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let Some(col) = l.playlists.get(&id).cloned() else {
        return err(StatusCode::NOT_FOUND, &format!("no collection {id}"));
    };
    let svc_meta = hydrate_service_tracks_cached_only(&p, &col.playlist.items, &col.local_sources);
    Json(detail_json_with_meta(&p, &col, &svc_meta)).into_response()
}

/// `PUT /v1/playlists/{id}`.
pub(crate) async fn update(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
    Json(b): Json<UpdatePlaylist>,
) -> Response {
    let validated_name = match b.name.as_deref().map(checked_name).transpose() {
        Ok(n) => n,
        Err(e) => return err(StatusCode::BAD_REQUEST, &e),
    };
    let layout = match b.layout.as_deref().map(checked_layout).transpose() {
        Ok(l) => l,
        Err(e) => return err(StatusCode::BAD_REQUEST, &e),
    };
    let normalized_uris: Option<Vec<String>> = b
        .uris
        .as_ref()
        .map(|us| us.iter().map(|u| data::normalize_collection_uri(u)).collect());
    let parsed_uris = match normalized_uris.as_deref().map(parse_item_uris).transpose() {
        Ok(u) => u,
        Err(e) => return err(StatusCode::BAD_REQUEST, &e),
    };
    let mut updated = None;
    let mut bad_playlist = None;
    if let Err(e) = data::try_change(&p, |l| {
        let Some(existing) = l.playlists.get(&id) else {
            return Ok(());
        };
        let mut next = existing.playlist.clone();
        if let Some(n) = validated_name {
            next.name = n;
        }
        if let Some(d) = b.description {
            next.description = Some(d).filter(|s| !s.trim().is_empty());
        }
        if let Some(img) = b.image {
            next.image = Some(img).filter(|s| !s.trim().is_empty());
        }
        if let Some(lay) = layout {
            next.layout = lay;
        }
        if let Some(uris) = parsed_uris {
            next.items = collections_util::replace_items_preserving(&next.items, uris);
        }
        next = next.sanitize();
        next.updated_at = pm_pubky::ids::now_micros();
        if let Err(msg) = next.validate(Some(&id)) {
            bad_playlist = Some(msg.to_string());
            return Err(());
        }
        let col = l.playlists.get_mut(&id).expect("checked above");
        col.playlist = next;
        col.synced = false;
        updated = Some(col.clone());
        data::queue_collection_op(l, id.clone(), data::CollectionOp::Save);
        Ok(())
    }) {
        return data::not_kept(e);
    }
    if let Some(msg) = bad_playlist {
        return err(StatusCode::BAD_REQUEST, &msg);
    }
    let Some(col) = updated else {
        return err(StatusCode::NOT_FOUND, &format!("no collection {id}"));
    };
    p.data_soon();
    Json(detail_json(&p, &col)).into_response()
}

/// `DELETE /v1/playlists/{id}`.
pub(crate) async fn delete(State(p): State<Arc<Phone>>, Path(id): Path<String>) -> Response {
    let own_uri = data::own_collection_uri(&p, &id);
    let mut removed = false;
    let mut public_kept = false;
    if let Err(e) = data::change(&p, |l| {
        if let Some(col) = l.playlists.remove(&id) {
            removed = true;
            public_kept = col.pub_head.is_some();
            data::queue_collection_op(l, id.clone(), data::CollectionOp::Delete);
            data::queue_close_collection_tags(l, own_uri.as_deref(), pm_pubky::ids::now_micros());
        }
    }) {
        return data::not_kept(e);
    }
    if !removed {
        return err(StatusCode::NOT_FOUND, &format!("no collection {id}"));
    }
    p.data_soon();
    let mut resp = StatusCode::NO_CONTENT.into_response();
    if public_kept {
        resp.headers_mut().insert(
            axum::http::header::HeaderName::from_static("x-public-kept"),
            HeaderValue::from_static("1"),
        );
    }
    resp
}

/// `PUT /v1/playlists/{id}/visibility { public }`.
pub(crate) async fn visibility(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
    Json(b): Json<VisibilityBody>,
) -> Response {
    let own_uri = data::own_collection_uri(&p, &id);
    let mut updated = None;
    if let Err(e) = data::change(&p, |l| {
        let Some(col) = l.playlists.get_mut(&id) else {
            return;
        };
        col.visibility = if b.public {
            "public".into()
        } else {
            "private".into()
        };
        col.synced = false;
        if !b.public {
            col.pub_retry = false;
        }
        updated = Some(col.clone());
        data::queue_collection_op(l, id.clone(), data::CollectionOp::Visibility { public: b.public });
        if !b.public {
            data::queue_close_collection_tags(l, own_uri.as_deref(), pm_pubky::ids::now_micros());
        }
    }) {
        return data::not_kept(e);
    }
    let Some(col) = updated else {
        return err(StatusCode::NOT_FOUND, &format!("no collection {id}"));
    };
    p.data_soon();
    Json(detail_json(&p, &col)).into_response()
}

/// `POST /v1/playlists/{id}/items`.
pub(crate) async fn add_items(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
    Json(b): Json<AddItems>,
) -> Response {
    let items = match resolve_inputs(&p, &b.uris, &b.track_ids) {
        Ok(i) => i,
        Err(r) => return *r,
    };
    if items.is_empty() {
        return err(StatusCode::BAD_REQUEST, "nothing to add");
    }
    let mut updated = None;
    let mut bad_playlist = None;
    if let Err(e) = data::try_change(&p, |l| {
        let Some(existing) = l.playlists.get(&id) else {
            return Ok(());
        };
        let mut next = existing.playlist.clone();
        next.items.extend(items);
        next.updated_at = pm_pubky::ids::now_micros();
        if let Err(msg) = next.validate(Some(&id)) {
            bad_playlist = Some(msg.to_string());
            return Err(());
        }
        let col = l.playlists.get_mut(&id).expect("checked above");
        col.playlist = next;
        col.synced = false;
        updated = Some(col.clone());
        data::queue_collection_op(l, id.clone(), data::CollectionOp::Save);
        Ok(())
    }) {
        return data::not_kept(e);
    }
    if let Some(msg) = bad_playlist {
        return err(StatusCode::BAD_REQUEST, &msg);
    }
    let Some(col) = updated else {
        return err(StatusCode::NOT_FOUND, &format!("no collection {id}"));
    };
    p.data_soon();
    Json(detail_json(&p, &col)).into_response()
}

/// `DELETE /v1/playlists/{id}/items/{index}`.
pub(crate) async fn remove_item(
    State(p): State<Arc<Phone>>,
    Path((id, index)): Path<(String, usize)>,
) -> Response {
    let mut updated = None;
    let mut err_msg = None;
    if let Err(e) = data::change(&p, |l| {
        let Some(col) = l.playlists.get_mut(&id) else {
            err_msg = Some((StatusCode::NOT_FOUND, format!("no collection {id}")));
            return;
        };
        if let Err(e) =
            collections_util::remove_item_at(&mut col.playlist, index, pm_pubky::ids::now_micros())
        {
            err_msg = Some((StatusCode::NOT_FOUND, e));
            return;
        }
        col.synced = false;
        updated = Some(col.clone());
        data::queue_collection_op(l, id.clone(), data::CollectionOp::Save);
    }) {
        return data::not_kept(e);
    }
    if let Some((st, msg)) = err_msg {
        return err(st, &msg);
    }
    p.data_soon();
    Json(detail_json(&p, &updated.expect("updated"))).into_response()
}

fn play_from_items_with_meta(
    p: &Phone,
    items: &[PlaylistItem],
    svc_meta: &HashMap<String, SvcTrackMeta>,
    local_sources: &std::collections::BTreeMap<String, String>,
) -> Value {
    let active = p.active_sources();
    let by_url = song_by_canonical(p);
    let mut out = Vec::with_capacity(items.len());
    for (index, it) in items.iter().enumerate() {
        if let Some(s) = by_url.get(&it.uri) {
            let alb_id = s.album_id().map(|a| format!("lib-{a}"));
            out.push(json!({
                "index": index,
                "uri": it.uri,
                "title": s.title,
                "artist": s.artists.join(", "),
                "album": s.album,
                "album_id": alb_id,
                "duration_ms": s.duration_ms.filter(|&d| d > 0),
                "image": s.cover.is_some().then(|| s.album_id().map(|a| format!("/v1/library/albums/{a}/cover"))).flatten(),
                "track_id": s.id,
                "plays_from": { "service": "library", "label": "This phone" },
                "sources": [],
            }));
            continue;
        }
        if let Some((svc, "track", sid)) = item_service_track(p, it, local_sources) {
            let on = active.has(svc);
            let meta = svc_meta.get(&it.uri);
            let label = item::label(svc);
            let pin_unavailable = it.source.as_ref().is_some_and(|s| s.service == svc && !on);
            out.push(json!({
                "index": index,
                "uri": it.uri,
                "title": meta.map(|m| m.title.clone()),
                "artist": meta.and_then(|m| m.artist.clone()),
                "album": meta.and_then(|m| m.album.clone()),
                "album_id": meta.and_then(|m| m.album_id.clone()),
                "image": meta.and_then(|m| m.image.clone()),
                "duration_ms": meta.and_then(|m| m.duration_ms),
                "stream_uri": on.then(|| item::playable_uri(svc, "track", &sid)).flatten(),
                "plays_from": on.then(|| json!({ "service": svc, "label": label })),
                "pin": it.source,
                "pin_unavailable": pin_unavailable,
                "reason": (!on).then(|| item::unplayable_reason(p, svc)),
                "sources": [{
                    "service": svc,
                    "name": label,
                    "url": Value::Null,
                    "label": label,
                    "mode": "full",
                    "available": on,
                    "chosen": on,
                }],
            }));
            continue;
        }
        out.push(json!({
            "index": index,
            "uri": it.uri,
            "plays_from": Value::Null,
            "sources": [],
        }));
    }
    let stored = super::visible_play_order(p, super::stored_play_order(p.store.as_ref()));
    let mut order = vec!["library".to_string()];
    let mut services = vec![json!({ "id": "library", "name": "This phone", "connected": true })];
    for id in stored {
        services.push(json!({
            "id": id,
            "name": item::label(&id),
            "connected": active.has(&id),
        }));
        order.push(id);
    }
    json!({
        "order": {
            "order": order,
            "services": services,
        },
        "own_order": false,
        "items": out,
    })
}

/// `GET /v1/playlists/{id}/play-from`.
pub(crate) async fn play_from(State(p): State<Arc<Phone>>, Path(id): Path<String>) -> Response {
    let yt_gen = p.youtube_open_gen();
    let l = match data::load(&p) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let Some(col) = l.playlists.get(&id) else {
        return err(StatusCode::NOT_FOUND, &format!("no collection {id}"));
    };
    let svc_meta = hydrate_service_tracks_bounded(
        &p,
        &col.playlist.items,
        &col.local_sources,
        50,
        std::time::Duration::from_secs(4),
        yt_gen,
    )
    .await;
    Json(play_from_items_with_meta(
        &p,
        &col.playlist.items,
        &svc_meta,
        &col.local_sources,
    ))
    .into_response()
}

/// `GET /v1/shared/resolve?link=...`.
pub(crate) async fn resolve_shared(Query(q): Query<ResolveQuery>) -> Response {
    let Some((user, id)) = q.link.as_deref().and_then(parse_link) else {
        return err(StatusCode::BAD_REQUEST, "not a Pubky key or collection link");
    };
    Json(json!({ "user": user, "id": id })).into_response()
}

fn read_err_resp(e: ReadError) -> Response {
    match e {
        ReadError::NotFound(m) => err(StatusCode::NOT_FOUND, &m),
        ReadError::Unprocessable(m) => err(StatusCode::UNPROCESSABLE_ENTITY, &m),
        ReadError::BadGateway(m) => err(StatusCode::BAD_GATEWAY, &m),
    }
}

/// `GET /v1/shared/following`.
pub(crate) async fn following(State(p): State<Arc<Phone>>) -> Response {
    let l = match data::load(&p) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let Some(hs) = data::homeserver() else {
        return Json(json!([])).into_response();
    };
    let pairs: Vec<(String, String)> = l
        .bookmarks
        .keys()
        .filter_map(|raw| parse_social_post(raw))
        .collect();
    let targets = followed_targets(pairs);
    let reads = fetch_following(targets, move |k, owner, id| async move {
        read_one_public(hs, &k, &owner, &id, ListBounds::SHARED).await
    })
    .await;
    let mut out: Vec<Value> = reads
        .into_iter()
        .filter(|r| !r.not_collection)
        .map(|r| match r.playlist {
            Some(pl) => json!({
                "user": r.user,
                "id": r.id,
                "link": r.link,
                "name": pl.name,
                "description": pl.description,
                "items": pl.items.len(),
                "updated_at": pl.updated_at,
                "layout": pl.layout.as_deref().unwrap_or("list"),
                "tracks_only": pl.is_tracks_only(),
                "covers": [],
                "gone": false,
                "unchecked": false,
                "note": Value::Null,
            }),
            None => json!({
                "user": r.user,
                "id": r.id,
                "link": r.link,
                "name": r.id,
                "items": 0,
                "updated_at": 0,
                "layout": "list",
                "tracks_only": false,
                "covers": [],
                "gone": r.gone,
                "unchecked": r.unchecked,
                "note": r.note,
            }),
        })
        .collect();
    out.sort_by_key(|v| v["unchecked"].as_bool().unwrap_or(false));
    Json(out).into_response()
}

/// `GET /v1/shared/{user}/playlists` (and `/collections`).
pub(crate) async fn list_shared(Path(user): Path<String>) -> Response {
    let Some((key, _)) = parse_link(&user) else {
        return err(StatusCode::BAD_REQUEST, "not a Pubky key");
    };
    let Ok(owner) = v1::PubkyId::try_from(key.as_str()) else {
        return err(StatusCode::BAD_REQUEST, "invalid Pubky key");
    };
    let Some(hs) = data::homeserver() else {
        return err(StatusCode::SERVICE_UNAVAILABLE, "Pubky unavailable");
    };
    match read_all_public(hs, &key, &owner, ListBounds::SHARED).await {
        Ok(found) => {
            if found.list.is_empty() && found.failed > 0 {
                return err(StatusCode::BAD_GATEWAY, "their homeserver didn't answer");
            }
            let partial = found.failed > 0 || found.cut;
            let body: Vec<Value> = found
                .list
                .into_iter()
                .map(|(id, pl)| {
                    json!({
                        "user": key,
                        "id": id,
                        "link": format!("pubky://{key}/pub/social/v1/posts/{id}"),
                        "name": pl.name,
                        "description": pl.description,
                        "items": pl.items.len(),
                        "updated_at": pl.updated_at,
                        "layout": pl.layout.clone().unwrap_or_else(|| "list".into()),
                        "tracks_only": pl.is_tracks_only(),
                        "covers": [],
                    })
                })
                .collect();
            let mut resp = Json(body).into_response();
            if partial {
                resp.headers_mut()
                    .insert("x-partial", HeaderValue::from_static("1"));
            }
            resp
        }
        Err(e) => read_err_resp(e),
    }
}

/// `GET /v1/shared/{user}/playlists/{id}` (and `/collections/{id}`).
pub(crate) async fn get_shared(
    State(p): State<Arc<Phone>>,
    Path((user, id)): Path<(String, String)>,
) -> Response {
    let Some((key, _)) = parse_link(&user) else {
        return err(StatusCode::BAD_REQUEST, "not a Pubky key");
    };
    let Ok(owner) = v1::PubkyId::try_from(key.as_str()) else {
        return err(StatusCode::BAD_REQUEST, "invalid Pubky key");
    };
    let Some(hs) = p.test_homeserver().or(data::homeserver()) else {
        return err(StatusCode::SERVICE_UNAVAILABLE, "Pubky unavailable");
    };
    let pl = match read_one_public(hs, &key, &owner, &id, ListBounds::SHARED).await {
        Ok(pl) => pl,
        Err(e) => return read_err_resp(e),
    };
    let no_local = std::collections::BTreeMap::new();
    let svc_meta = hydrate_service_tracks_cached_only(&p, &pl.items, &no_local);
    let play_from = play_from_items_with_meta(&p, &pl.items, &svc_meta, &no_local);
    let entries: Vec<Value> = pl
        .items
        .iter()
        .enumerate()
        .map(|(idx, it)| {
            let pf = &play_from["items"][idx];
            let tr = if pf["title"].is_string() {
                Some(json!({
                    "title": pf["title"],
                    "artist": pf["artist"],
                    "image": pf["image"],
                    "duration_ms": pf["duration_ms"],
                }))
            } else {
                None
            };
            json!({ "kind": it.kind(), "uri": it.uri, "track": tr })
        })
        .collect();
    Json(json!({
        "summary": {
            "user": key,
            "id": id,
            "link": format!("pubky://{key}/pub/social/v1/posts/{id}"),
            "name": pl.name,
            "description": pl.description,
            "items": pl.items.len(),
            "updated_at": pl.updated_at,
            "layout": pl.layout.clone().unwrap_or_else(|| "list".into()),
            "tracks_only": pl.is_tracks_only(),
        },
        "entries": entries,
        "play_from": play_from,
    }))
    .into_response()
}

/// `GET /v1/shared/{user}/playlists/{id}/play-from` (and `/collections/{id}/play-from`).
pub(crate) async fn shared_play_from(
    State(p): State<Arc<Phone>>,
    Path((user, id)): Path<(String, String)>,
) -> Response {
    let yt_gen = p.youtube_open_gen();
    let Some((key, _)) = parse_link(&user) else {
        return err(StatusCode::BAD_REQUEST, "not a Pubky key");
    };
    let Ok(owner) = v1::PubkyId::try_from(key.as_str()) else {
        return err(StatusCode::BAD_REQUEST, "invalid Pubky key");
    };
    let Some(hs) = p.test_homeserver().or(data::homeserver()) else {
        return err(StatusCode::SERVICE_UNAVAILABLE, "Pubky unavailable");
    };
    let pl = match read_one_public(hs, &key, &owner, &id, ListBounds::SHARED).await {
        Ok(pl) => pl,
        Err(e) => return read_err_resp(e),
    };
    let no_local = std::collections::BTreeMap::new();
    let svc_meta = hydrate_service_tracks_bounded(
        &p,
        &pl.items,
        &no_local,
        50,
        std::time::Duration::from_secs(4),
        yt_gen,
    )
    .await;
    Json(play_from_items_with_meta(&p, &pl.items, &svc_meta, &no_local)).into_response()
}

/// `POST /v1/shared/{user}/collections/{id}/duplicate`.
pub(crate) async fn duplicate(
    State(p): State<Arc<Phone>>,
    Path((user, id)): Path<(String, String)>,
) -> Response {
    let Some((key, _)) = parse_link(&user) else {
        return err(StatusCode::BAD_REQUEST, "not a Pubky key");
    };
    let Ok(owner) = v1::PubkyId::try_from(key.as_str()) else {
        return err(StatusCode::BAD_REQUEST, "invalid Pubky key");
    };
    let Some(hs) = data::homeserver() else {
        return err(StatusCode::SERVICE_UNAVAILABLE, "Pubky unavailable");
    };
    let mut pl = match read_one_public(hs, &key, &owner, &id, ListBounds::SHARED).await {
        Ok(pl) => pl,
        Err(e) => return read_err_resp(e),
    };
    let now = pm_pubky::ids::now_micros();
    let new_id = pm_pubky::ids::timestamp_id(now);
    pl.created_at = now;
    pl.updated_at = now;
    pl.original = Some(format!("pubky://{key}/pub/social/v1/posts/{id}"));
    if let Err(e) = pl.validate(Some(&new_id)) {
        return err(StatusCode::BAD_REQUEST, &e.to_string());
    }
    let col = data::StoredCollection {
        id: new_id.clone(),
        playlist: pl,
        visibility: "private".into(),
        synced: false,
        priv_head: None,
        pub_head: None,
        base: None,
        pub_retry: false,
        local_sources: Default::default(),
    };
    let detail = detail_json(&p, &col);
    if let Err(e) = data::change(&p, |l| {
        l.playlists.insert(new_id.clone(), col);
        data::queue_collection_op(l, new_id.clone(), data::CollectionOp::Save);
    }) {
        return data::not_kept(e);
    }
    p.data_soon();
    Json(detail).into_response()
}

fn valid_z32(id: &str) -> bool {
    v1::PubkyId::try_from(id).is_ok()
}

#[derive(Deserialize, Default)]
pub(crate) struct ProfilesQuery {
    ids: Option<String>,
}

/// `GET /v1/profiles?ids=...`: batch profile cards for tagger face chips on item pages.
pub(crate) async fn profiles_batch(State(p): State<Arc<Phone>>, Query(q): Query<ProfilesQuery>) -> Response {
    let mut ids: Vec<String> = Vec::new();
    for raw in q.ids.unwrap_or_default().split(',') {
        let id = raw.trim().to_ascii_lowercase();
        if valid_z32(&id) && !ids.contains(&id) {
            ids.push(id);
            if ids.len() >= 50 {
                break;
            }
        }
    }
    if ids.is_empty() {
        return Json(json!([])).into_response();
    }
    let me_raw = p
        .pubky
        .as_deref()
        .map(|k| k.trim().strip_prefix("pubky").unwrap_or(k).to_ascii_lowercase());
    let now_secs = pm_pubky::ids::now_micros() / 1_000_000;
    let local_follow: HashMap<String, bool> = data::load(&p)
        .ok()
        .map(|l| {
            l.following
                .iter()
                .filter(|(k, f)| {
                    now_secs.saturating_sub(f.at) <= 3600
                        || l.follow_aside.contains_key(*k)
                        || l.pending
                            .iter()
                            .any(|op| matches!(op, data::Pending::Follow { id: x, .. } if x == *k))
                })
                .map(|(k, f)| (k.clone(), f.on))
                .collect()
        })
        .unwrap_or_default();
    let (views, nexus_ok) = if let Some(d) = data::discovery() {
        match tokio::time::timeout(
            std::time::Duration::from_secs(4),
            d.nexus().users_by_ids(&ids, me_raw.as_deref()),
        )
        .await
        {
            Ok(Ok(list)) => {
                let by_id: HashMap<String, _> = list.into_iter().map(|u| (u.details.id.clone(), u)).collect();
                (by_id, true)
            }
            _ => (HashMap::new(), false),
        }
    } else {
        (HashMap::new(), false)
    };
    let cards: Vec<Value> = ids
        .into_iter()
        .map(|id| {
            let v = views.get(&id);
            let local = local_follow.get(&id).copied();
            let follow_known = local.is_some() || nexus_ok;
            let following = local
                .or_else(|| {
                    nexus_ok
                        .then(|| v.and_then(|u| u.relationship.as_ref()).map(|r| r.following))
                        .flatten()
                })
                .unwrap_or(false);
            let name = v
                .map(|u| u.details.name.trim().to_string())
                .filter(|n| !n.is_empty())
                .unwrap_or_else(|| format!("{}…{}", &id[..4], &id[id.len() - 4..]));
            json!({
                "id": id,
                "name": name,
                "avatar": Value::Null,
                "you": me_raw.as_deref() == Some(id.as_str()),
                "following": following,
                "known": v.is_some(),
                "follow_known": follow_known,
            })
        })
        .collect();
    Json(cards).into_response()
}

/// `GET /v1/profiles/{id}`.
pub(crate) async fn profile(State(p): State<Arc<Phone>>, Path(id): Path<String>) -> Response {
    let id = id.trim().to_ascii_lowercase();
    if !valid_z32(&id) {
        return err(StatusCode::BAD_REQUEST, "not a Pubky key");
    }
    let me_raw = p
        .pubky
        .as_deref()
        .map(|k| k.trim().strip_prefix("pubky").unwrap_or(k).to_ascii_lowercase());
    let now_secs = pm_pubky::ids::now_micros() / 1_000_000;
    let following_local = data::load(&p).ok().and_then(|l| {
        let pending = l.follow_aside.contains_key(&id)
            || l.pending
                .iter()
                .any(|op| matches!(op, data::Pending::Follow { id: x, .. } if x == &id));
        l.following
            .get(&id)
            .filter(|f| pending || now_secs.saturating_sub(f.at) <= 3600)
            .map(|f| f.on)
    });
    let (view, nexus_ok) = if let Some(d) = data::discovery() {
        match tokio::time::timeout(
            std::time::Duration::from_secs(4),
            d.nexus()
                .users_by_ids(std::slice::from_ref(&id), me_raw.as_deref()),
        )
        .await
        {
            Ok(Ok(mut list)) => (list.pop(), true),
            _ => (None, false),
        }
    } else {
        (None, false)
    };
    let known = view.is_some();
    let follow_known = following_local.is_some() || nexus_ok;
    let name = view
        .as_ref()
        .map(|u| u.details.name.trim().to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| format!("{}…{}", &id[..4], &id[id.len() - 4..]));
    let following = following_local
        .or_else(|| {
            view.as_ref()
                .and_then(|u| u.relationship.as_ref())
                .map(|r| r.following)
        })
        .unwrap_or(false);
    let followers = view.as_ref().map(|u| u.counts.followers).unwrap_or(0);
    let following_count = view.as_ref().map(|u| u.counts.following).unwrap_or(0);
    let bio = view
        .as_ref()
        .and_then(|u| u.details.bio.clone())
        .filter(|b| !b.is_empty());
    let mut tag_counts: HashMap<String, usize> = HashMap::new();
    let mut tagged_error: Option<String> = None;
    if let Some(hs) = data::homeserver() {
        match tokio::time::timeout(std::time::Duration::from_secs(4), hs.read_music_tags(&id)).await {
            Ok(Ok(rt)) => {
                for t in rt.tags {
                    *tag_counts.entry(t.label).or_insert(0) += 1;
                }
                if rt.incomplete {
                    tagged_error = Some(
                        rt.first_error
                            .unwrap_or_else(|| "Some tags could not be loaded".into()),
                    );
                }
            }
            Ok(Err(e)) => tagged_error = Some(format!("Could not load their tags: {e}")),
            Err(_) => tagged_error = Some("Their homeserver took too long to answer".into()),
        }
    } else {
        tagged_error = Some("Pubky unavailable on this phone".into());
    }
    let mut tags: Vec<(String, usize)> = tag_counts.into_iter().collect();
    tags.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    Json(json!({
        "id": id,
        "name": name,
        "avatar": Value::Null,
        "you": me_raw.as_deref() == Some(id.as_str()),
        "following": following,
        "follow_known": follow_known,
        "followed_by": view.as_ref().and_then(|u| u.relationship.as_ref()).is_some_and(|r| r.followed_by),
        "followers": followers,
        "following_count": following_count,
        "bio": bio,
        "links": [],
        "tags": tags,
        "tagged": [],
        "tagged_error": tagged_error,
        "known": known,
        "profile_url": format!("https://pubky.app/profile/{id}"),
    }))
    .into_response()
}

/// `PUT` / `DELETE /v1/profiles/{id}/follow`.
pub(crate) async fn follow(State(p): State<Arc<Phone>>, Path(id): Path<String>) -> Response {
    set_follow(&p, &id, true).await
}

pub(crate) async fn unfollow(State(p): State<Arc<Phone>>, Path(id): Path<String>) -> Response {
    set_follow(&p, &id, false).await
}

async fn set_follow(p: &Phone, id: &str, on: bool) -> Response {
    if !valid_z32(id) {
        return err(StatusCode::BAD_REQUEST, "that isn't a Pubky key");
    }
    if p.pubky.as_deref() == Some(id) {
        return err(StatusCode::BAD_REQUEST, "that's you");
    }
    let missing_follow_cap = p
        .missing_caps
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .any(|c| c.contains("follows"));
    if missing_follow_cap && on {
        return err(
            StatusCode::PRECONDITION_FAILED,
            "Sign in with Pubky again to allow updating follows from this phone",
        );
    }
    let at = pm_pubky::ids::now_micros() / 1_000_000;
    let mut refused_412 = false;
    if let Err(e) = data::try_change(p, |l| {
        if missing_follow_cap && !on {
            let waiting_follow = l.follow_aside.contains_key(id)
                || l.pending
                    .iter()
                    .any(|op| matches!(op, data::Pending::Follow { id: x, on: true } if x == id));
            if !waiting_follow {
                refused_412 = true;
                return Err(());
            }
        }
        l.follow_aside.remove(id);
        l.following.insert(id.to_string(), data::FollowEntry { on, at });
        data::queue_follow_op(l, id.to_string(), on);
        Ok(())
    }) {
        return data::not_kept(e);
    }
    if refused_412 {
        return err(
            StatusCode::PRECONDITION_FAILED,
            "Sign in with Pubky again to allow updating follows from this phone",
        );
    }
    p.data_soon();
    Json(json!({ "id": id, "following": on })).into_response()
}
