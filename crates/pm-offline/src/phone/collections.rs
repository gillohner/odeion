//! Collections, shared collections, profiles, and Follow in phone mode, using `pm_pubky` shared
//! readers, parsers, validators, and homeserver sync (`data.json`).

use super::{data, err, item, qobuz, songs, tidal, Phone};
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
        "covers": covers,
        "layout": col.playlist.layout.clone().unwrap_or_else(|| "list".into()),
        "tracks_only": col.playlist.is_tracks_only(),
    })
}

fn song_by_canonical(p: &Phone) -> HashMap<String, songs::Song> {
    p.songs
        .list()
        .into_iter()
        .filter_map(|s| s.canonical.clone().map(|u| (u, s)))
        .collect()
}

fn detail_json(p: &Phone, col: &data::StoredCollection) -> Value {
    let all = p.songs.list();
    let by_url: HashMap<String, &songs::Song> = all
        .iter()
        .filter_map(|s| s.canonical.as_ref().map(|u| (u.clone(), s)))
        .collect();
    let summary = summary_json(col, &by_url);
    let mut tracks = Vec::with_capacity(col.playlist.items.len());
    let mut entries = Vec::with_capacity(col.playlist.items.len());
    for (index, it) in col.playlist.items.iter().enumerate() {
        let kind = it.kind();
        let tr = by_url.get(&it.uri).map(|s| s.track());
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

fn resolve_inputs(p: &Phone, uris: &[String], track_ids: &[i64]) -> Result<Vec<PlaylistItem>, Box<Response>> {
    let mut items = parse_item_uris(uris).map_err(|e| Box::new(err(StatusCode::BAD_REQUEST, &e)))?;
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

/// `POST /v1/playlists` (and `/v1/collections`).
pub(crate) async fn create(State(p): State<Arc<Phone>>, Json(b): Json<CreatePlaylist>) -> Response {
    let name = match checked_name(&b.name) {
        Ok(n) => n,
        Err(e) => return err(StatusCode::BAD_REQUEST, &e),
    };
    let layout = match b.layout.as_deref().map(checked_layout).transpose() {
        Ok(l) => l.flatten(),
        Err(e) => return err(StatusCode::BAD_REQUEST, &e),
    };
    let items = match resolve_inputs(&p, &b.uris, &b.track_ids) {
        Ok(i) => i,
        Err(r) => return *r,
    };
    let now = pm_pubky::ids::now_micros();
    let id = pm_pubky::ids::timestamp_id(now);
    let mut pl = Playlist::new(
        name,
        b.description.filter(|d| !d.trim().is_empty()),
        b.image.filter(|i| !i.trim().is_empty()),
        items,
    )
    .sanitize();
    pl.created_at = now;
    pl.updated_at = now;
    pl.layout = layout;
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
    };
    let detail = detail_json(&p, &col);
    if let Err(e) = data::change(&p, |l| {
        l.playlists.insert(id.clone(), col);
        l.pending.push(data::Pending::Collection { id: id.clone() });
    }) {
        return data::not_kept(e);
    }
    p.data_soon();
    Json(detail).into_response()
}

/// `POST /v1/playlists/from-queue`.
pub(crate) async fn from_queue(State(p): State<Arc<Phone>>, Json(b): Json<FromQueue>) -> Response {
    let name = match checked_name(&b.name) {
        Ok(n) => n,
        Err(e) => return err(StatusCode::BAD_REQUEST, &e),
    };
    let mut items = Vec::new();
    let mut skipped = Vec::new();
    let by_id: HashMap<i64, songs::Song> = p.songs.list().into_iter().map(|s| (s.id, s)).collect();
    for raw in b.uris {
        if let Some(tid) = raw.strip_prefix("track:").and_then(|s| s.parse::<i64>().ok()) {
            if let Some(s) = by_id.get(&tid) {
                if let Some(c) = &s.canonical {
                    if let Ok(mu) = pm_model::MusicUri::parse(c) {
                        items.push(PlaylistItem::new(&mu));
                        continue;
                    }
                }
            }
            skipped.push(raw);
        } else if let Ok(mut parsed) = parse_item_uris(std::slice::from_ref(&raw)) {
            if let Some(it) = parsed.pop() {
                items.push(it);
            } else {
                skipped.push(raw);
            }
        } else {
            skipped.push(raw);
        }
    }
    let now = pm_pubky::ids::now_micros();
    let id = pm_pubky::ids::timestamp_id(now);
    let mut pl = Playlist::new(name, None, None, items);
    pl.created_at = now;
    pl.updated_at = now;
    let col = data::StoredCollection {
        id: id.clone(),
        playlist: pl,
        visibility: "private".into(),
        synced: false,
        priv_head: None,
        pub_head: None,
    };
    let detail = detail_json(&p, &col);
    if let Err(e) = data::change(&p, |l| {
        l.playlists.insert(id.clone(), col);
        l.pending.push(data::Pending::Collection { id: id.clone() });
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
    let Some(col) = l.playlists.get(&id) else {
        return err(StatusCode::NOT_FOUND, &format!("no collection {id}"));
    };
    Json(detail_json(&p, col)).into_response()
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
    let parsed_uris = match b.uris.as_deref().map(parse_item_uris).transpose() {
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
            next.items = uris;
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
        l.pending.push(data::Pending::Collection { id: id.clone() });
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
    let mut removed = false;
    if let Err(e) = data::change(&p, |l| {
        if l.playlists.remove(&id).is_some() {
            removed = true;
            l.pending.push(data::Pending::Collection { id: id.clone() });
        }
    }) {
        return data::not_kept(e);
    }
    if !removed {
        return err(StatusCode::NOT_FOUND, &format!("no collection {id}"));
    }
    p.data_soon();
    StatusCode::NO_CONTENT.into_response()
}

/// `PUT /v1/playlists/{id}/visibility { public }`.
pub(crate) async fn visibility(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
    Json(b): Json<VisibilityBody>,
) -> Response {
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
        updated = Some(col.clone());
        l.pending.push(data::Pending::Collection { id: id.clone() });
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
    if let Err(e) = data::change(&p, |l| {
        let Some(col) = l.playlists.get_mut(&id) else {
            return;
        };
        col.playlist.items.extend(items);
        col.playlist.updated_at = pm_pubky::ids::now_micros();
        col.synced = false;
        updated = Some(col.clone());
        l.pending.push(data::Pending::Collection { id: id.clone() });
    }) {
        return data::not_kept(e);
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
        l.pending.push(data::Pending::Collection { id: id.clone() });
    }) {
        return data::not_kept(e);
    }
    if let Some((st, msg)) = err_msg {
        return err(st, &msg);
    }
    p.data_soon();
    Json(detail_json(&p, &updated.expect("updated"))).into_response()
}

fn play_from_items(p: &Phone, items: &[PlaylistItem]) -> Value {
    let tidal_on = tidal::streams(p);
    let qobuz_on = qobuz::streams(p);
    let by_url = song_by_canonical(p);
    let mut out = Vec::with_capacity(items.len());
    for (index, it) in items.iter().enumerate() {
        if let Some(s) = by_url.get(&it.uri) {
            out.push(json!({
                "index": index,
                "uri": it.uri,
                "title": s.title,
                "artist": s.artists.join(", "),
                "duration_ms": s.duration_ms,
                "track_id": s.id,
                "plays_from": { "service": "library", "label": "This phone" },
                "sources": [],
            }));
            continue;
        }
        if let Some((svc, "track", sid)) = item::service_item_of_url(&it.uri) {
            let on = (svc == "tidal" && tidal_on) || (svc == "qobuz" && qobuz_on);
            out.push(json!({
                "index": index,
                "uri": it.uri,
                "stream_uri": on.then(|| format!("{svc}:track:{sid}")),
                "plays_from": on.then(|| json!({ "service": svc, "label": svc.to_uppercase() })),
                "reason": (!on).then(|| format!("Connect {} in Sources to play", svc.to_uppercase())),
                "sources": [],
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
    json!({
        "order": {
            "order": ["library", "tidal", "qobuz"],
            "services": [
                { "id": "library", "name": "This phone", "connected": true },
                { "id": "tidal", "name": "TIDAL", "connected": tidal_on },
                { "id": "qobuz", "name": "Qobuz", "connected": qobuz_on },
            ]
        },
        "own_order": false,
        "items": out,
    })
}

/// `GET /v1/playlists/{id}/play-from`.
pub(crate) async fn play_from(State(p): State<Arc<Phone>>, Path(id): Path<String>) -> Response {
    let l = match data::load(&p) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let Some(col) = l.playlists.get(&id) else {
        return err(StatusCode::NOT_FOUND, &format!("no collection {id}"));
    };
    Json(play_from_items(&p, &col.playlist.items)).into_response()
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
    let reads = fetch_following(targets, |k, owner, id| async move {
        read_one_public(hs, &k, &owner, &id, ListBounds::SHARED).await
    })
    .await;
    let out: Vec<Value> = reads
        .into_iter()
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
                "note": r.note,
            }),
        })
        .collect();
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
    let Some(hs) = data::homeserver() else {
        return err(StatusCode::SERVICE_UNAVAILABLE, "Pubky unavailable");
    };
    let pl = match read_one_public(hs, &key, &owner, &id, ListBounds::SHARED).await {
        Ok(pl) => pl,
        Err(e) => return read_err_resp(e),
    };
    let play_from = play_from_items(&p, &pl.items);
    let entries: Vec<Value> = pl
        .items
        .iter()
        .map(|it| json!({ "kind": it.kind(), "uri": it.uri }))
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
    let col = data::StoredCollection {
        id: new_id.clone(),
        playlist: pl,
        visibility: "private".into(),
        synced: false,
        priv_head: None,
        pub_head: None,
    };
    let detail = detail_json(&p, &col);
    if let Err(e) = data::change(&p, |l| {
        l.playlists.insert(new_id.clone(), col);
        l.pending.push(data::Pending::Collection { id: new_id.clone() });
    }) {
        return data::not_kept(e);
    }
    p.data_soon();
    Json(detail).into_response()
}

fn valid_z32(id: &str) -> bool {
    v1::PubkyId::try_from(id).is_ok()
}

/// `GET /v1/profiles/{id}`.
pub(crate) async fn profile(State(p): State<Arc<Phone>>, Path(id): Path<String>) -> Response {
    if !valid_z32(&id) {
        return err(StatusCode::BAD_REQUEST, "not a Pubky key");
    }
    let me_key = p.pubky.as_deref();
    let following_local = data::load(&p).ok().and_then(|l| l.following.get(&id).copied());
    let view = if let Some(d) = data::discovery() {
        tokio::time::timeout(
            std::time::Duration::from_secs(4),
            d.nexus().users_by_ids(std::slice::from_ref(&id), me_key),
        )
        .await
        .ok()
        .and_then(|r| r.ok())
        .and_then(|mut list| list.pop())
    } else {
        None
    };
    let known = view.is_some();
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
    if let Some(hs) = data::homeserver() {
        if let Ok(Ok(rt)) =
            tokio::time::timeout(std::time::Duration::from_secs(4), hs.read_music_tags(&id)).await
        {
            for t in rt.tags {
                *tag_counts.entry(t.label).or_insert(0) += 1;
            }
        }
    }
    let mut tags: Vec<(String, usize)> = tag_counts.into_iter().collect();
    tags.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    Json(json!({
        "id": id,
        "name": name,
        "avatar": Value::Null,
        "you": me_key == Some(id.as_str()),
        "following": following,
        "followed_by": view.as_ref().and_then(|u| u.relationship.as_ref()).is_some_and(|r| r.followed_by),
        "followers": followers,
        "following_count": following_count,
        "bio": bio,
        "links": [],
        "tags": tags,
        "tagged": [],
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
    if let Err(e) = data::change(p, |l| {
        l.following.insert(id.to_string(), on);
        l.pending.push(data::Pending::Follow {
            id: id.to_string(),
            on,
        });
    }) {
        return data::not_kept(e);
    }
    p.data_soon();
    Json(json!({ "id": id, "following": on })).into_response()
}
