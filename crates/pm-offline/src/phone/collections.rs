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
    #[serde(default)]
    sources: Vec<Option<pm_pubky::ItemSource>>,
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
    #[serde(default)]
    sources: Vec<Option<pm_pubky::ItemSource>>,
}

#[derive(Deserialize)]
pub(crate) struct RestoreItems {
    #[serde(default)]
    items: Vec<collections_util::RestoreItemSpec>,
    #[serde(default)]
    local: Vec<collections_util::RestoreLocalSpec>,
    #[serde(default)]
    op_id: Option<String>,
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

#[derive(Deserialize, Default)]
pub(crate) struct ListQuery {
    has_track_id: Option<i64>,
    has_uri: Option<String>,
}

fn song_keys_compat(a: &pm_pubky::song_identity::SongKeys, b: &pm_pubky::song_identity::SongKeys) -> bool {
    if let (Some(ra), Some(rb)) = (&a.recording, &b.recording) {
        if ra != rb {
            return false;
        }
    }
    let sa = a.to_strings();
    let sb = b.to_strings();
    sa.iter().any(|k| sb.contains(k))
}

fn keys_for_ref(
    p: &Phone,
    l: super::song_ids::LocalSnapshot<'_>,
    track_id: Option<i64>,
    uri: Option<&str>,
) -> pm_pubky::song_identity::SongKeys {
    if let Some(tid) = track_id {
        if let Some(s) = p.songs.get(tid) {
            let mut k = super::song_ids::keys_for_song(p, &s);
            k.urls.push(format!("track:{tid}"));
            return k;
        }
    }
    if let Some(raw) = uri.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(tid) = raw
            .strip_prefix("track:")
            .or_else(|| raw.strip_prefix("library:track:"))
            .and_then(|s| s.parse::<i64>().ok())
        {
            return keys_for_ref(p, l, Some(tid), None);
        }
        return super::song_ids::keys_for_uri(p, l, raw, None);
    }
    Default::default()
}

fn collection_has_song(
    p: &Phone,
    l: super::song_ids::LocalSnapshot<'_>,
    pl: &Playlist,
    q: &ListQuery,
) -> bool {
    if q.has_track_id.is_none() && q.has_uri.as_deref().map(str::trim).is_none_or(str::is_empty) {
        return false;
    }
    let target = keys_for_ref(p, l, q.has_track_id, q.has_uri.as_deref());
    pl.items.iter().any(|it| {
        let k = super::song_ids::keys_for_uri(p, l, &it.uri, None);
        song_keys_compat(&target, &k)
    })
}

use super::song_ids::{songs_by_canonical_url, unique_song_by_url};

fn collection_covers(
    p: &Phone,
    local: super::song_ids::LocalSnapshot<'_>,
    items: &[PlaylistItem],
    local_sources: &std::collections::BTreeMap<String, String>,
    song_map: &HashMap<String, Vec<&songs::Song>>,
    svc_meta: Option<&HashMap<String, SvcTrackMeta>>,
) -> Vec<String> {
    let order = super::visible_play_order(p, super::stored_play_order(p.store.as_ref()));
    let active = p.active_sources();
    let mut covers = Vec::new();
    for it in items.iter().take(60) {
        let cover = unique_song_by_url(song_map, &it.uri)
            .and_then(|s| s.cover.is_some().then(|| s.album_id()).flatten())
            .map(|aid| format!("/v1/library/albums/{aid}/cover"))
            .or_else(|| {
                svc_meta.and_then(|m| item_svc_meta(p, it, local_sources, m).and_then(|x| x.image.clone()))
            })
            .or_else(|| {
                let item_keys = super::song_ids::keys_for_uri(p, local, &it.uri, None);
                let pinned_track = item_service_track(p, it, local_sources).and_then(|(svc, kind, sid)| {
                    (kind == "track").then(|| (svc, sid, item_service_url(p, it, svc)))
                });
                let res = super::song_ids::resolve_song_cached(
                    p,
                    local,
                    &super::song_ids::SongIdentity {
                        recording: item_keys.recording,
                        isrcs: item_keys.isrcs,
                        uris: vec![it.uri.clone()],
                        pinned_track,
                        ..Default::default()
                    },
                    &order,
                    active,
                );
                res.winner().and_then(|w| w.image.clone()).or(res.meta.image)
            });
        if let Some(u) = cover.filter(|u| !u.trim().is_empty()) {
            if !covers.contains(&u) {
                covers.push(u);
                if covers.len() == 4 {
                    break;
                }
            }
        }
    }
    covers
}

fn summary_json(
    p: &Phone,
    local: super::song_ids::LocalSnapshot<'_>,
    col: &data::StoredCollection,
    song_map: &HashMap<String, Vec<&songs::Song>>,
    svc_meta: Option<&HashMap<String, SvcTrackMeta>>,
) -> Value {
    let covers = collection_covers(
        p,
        local,
        &col.playlist.items,
        &col.local_sources,
        song_map,
        svc_meta,
    );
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
    if let Some(pin) = it.source.as_ref() {
        if let Some(hit) = pin.uri.as_deref().and_then(item::service_item_of_url) {
            if hit.0 == pin.service {
                return Some(hit);
            }
        }
    }
    let local = local_sources
        .get(&it.uri)
        .and_then(|u| item::parse_server_track_uri(u))?;
    match it.source.as_ref() {
        Some(pin) if pin.service != local.0 => None,
        _ => Some(local),
    }
}

fn item_service_url(p: &Phone, it: &PlaylistItem, svc: &str) -> Option<String> {
    item::service_item_for_phone_url(p, &it.uri)
        .filter(|(s, _, _)| *s == svc)
        .map(|_| it.uri.clone())
        .or_else(|| {
            it.source
                .as_ref()
                .filter(|pin| pin.service == svc)
                .and_then(|pin| pin.uri.clone())
                .filter(|u| item::service_item_for_phone_url(p, u).is_some())
        })
}

fn svc_track_key(svc: &str, sid: &str) -> String {
    format!("{svc}:{sid}")
}

fn item_svc_meta<'a>(
    p: &Phone,
    it: &PlaylistItem,
    local_sources: &std::collections::BTreeMap<String, String>,
    svc_meta: &'a HashMap<String, SvcTrackMeta>,
) -> Option<&'a SvcTrackMeta> {
    let (svc, "track", sid) = item_service_track(p, it, local_sources)? else {
        return None;
    };
    svc_meta.get(&svc_track_key(svc, &sid))
}

fn hydrate_service_tracks_cached_only(
    p: &Phone,
    items: &[PlaylistItem],
    local_sources: &std::collections::BTreeMap<String, String>,
) -> HashMap<String, SvcTrackMeta> {
    let mut out = HashMap::new();
    for it in items {
        if let Some((svc, "track", sid)) = item_service_track(p, it, local_sources) {
            let key = svc_track_key(svc, &sid);
            if let std::collections::hash_map::Entry::Vacant(e) = out.entry(key) {
                if let Some(meta) = item::cached_service_track_now_for(p, svc, &sid) {
                    e.insert(meta);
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
            let key = svc_track_key(svc, &sid);
            (p.is_source_active(svc)
                && !out.contains_key(&key)
                && !item::recently_failed_service_track_for(p, svc, &sid)
                && seen.insert(key.clone()))
            .then(|| (key, svc.to_string(), sid))
        })
        .take(max_lookups)
        .collect();
    if unique.is_empty() {
        return out;
    }
    let _ = tokio::time::timeout(budget, async {
        let mut stream = futures_util::stream::iter(unique)
            .map(|(key, svc, sid)| {
                let p = p.clone();
                async move {
                    let meta = item::cached_service_track(&p, &svc, &sid).await;
                    (key, meta)
                }
            })
            .buffer_unordered(8);
        while let Some((key, meta)) = stream.next().await {
            if let Some(m) = meta {
                out.insert(key, m);
            }
        }
    })
    .await;
    out
}

fn detail_json_with_meta(
    p: &Phone,
    col: &data::StoredCollection,
    svc_meta: &HashMap<String, SvcTrackMeta>,
) -> Value {
    let all = p.songs.list();
    let by_url = songs_by_canonical_url(&all);
    let local_res = data::load(p);
    let local_snap = super::song_ids::LocalSnapshot::from_result(&local_res);
    let order = super::visible_play_order(p, super::stored_play_order(p.store.as_ref()));
    let active = p.active_sources();
    let summary = summary_json(p, local_snap, col, &by_url, Some(svc_meta));
    let mut tracks = Vec::with_capacity(col.playlist.items.len());
    let mut entries = Vec::with_capacity(col.playlist.items.len());
    for (index, it) in col.playlist.items.iter().enumerate() {
        let kind = it.kind();
        let tr = unique_song_by_url(&by_url, &it.uri)
            .map(|s| {
                let mut v = s.track();
                if v["duration_ms"].as_u64() == Some(0) {
                    v["duration_ms"] = Value::Null;
                }
                v
            })
            .or_else(|| {
                let item_keys = super::song_ids::keys_for_uri(p, local_snap, &it.uri, None);
                let svc_hit = item_svc_meta(p, it, &col.local_sources, svc_meta).filter(|_| {
                    it.source
                        .as_ref()
                        .and_then(|src| src.uri.as_deref())
                        .is_none_or(|su| {
                            super::song_ids::uri_compatible_with_recording(
                                p,
                                local_snap,
                                su,
                                item_keys.recording.as_deref(),
                            )
                        })
                });
                if let Some(m) = svc_hit {
                    return Some(json!({
                        "title": m.title,
                        "artist": m.artist,
                        "image": m.image,
                        "duration_ms": m.duration_ms,
                        "album": m.album,
                        "album_id": m.album_id,
                    }));
                }
                let pinned_track = item_service_track(p, it, &col.local_sources).and_then(|(svc, k, sid)| {
                    (k == "track").then(|| (svc, sid, item_service_url(p, it, svc)))
                });
                let res = super::song_ids::resolve_song_cached(
                    p,
                    local_snap,
                    &super::song_ids::SongIdentity {
                        recording: item_keys.recording,
                        isrcs: item_keys.isrcs,
                        uris: vec![it.uri.clone()],
                        pinned_track,
                        ..Default::default()
                    },
                    &order,
                    active,
                );
                let win = res.winner().cloned();
                let title = win.as_ref().and_then(|w| w.title.clone()).or(res.meta.title);
                let artist = win.as_ref().and_then(|w| w.artist.clone()).or(res.meta.artist);
                let image = win.as_ref().and_then(|w| w.image.clone()).or(res.meta.image);
                let duration_ms = win.as_ref().and_then(|w| w.duration_ms).or(res.meta.duration_ms);
                let album = win.as_ref().and_then(|w| w.album.clone()).or(res.meta.album);
                let album_id = win
                    .as_ref()
                    .and_then(|w| w.album_id.clone())
                    .or(res.meta.album_id);
                (title.is_some() || artist.is_some() || image.is_some()).then(|| {
                    json!({
                        "title": title,
                        "artist": artist,
                        "image": image,
                        "duration_ms": duration_ms,
                        "album": album,
                        "album_id": album_id,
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
    let svc_meta = hydrate_service_tracks_cached_only(p, &col.playlist.items, &col.local_sources);
    detail_json_with_meta(p, col, &svc_meta)
}

fn resolve_inputs(
    p: &Phone,
    uris: &[String],
    track_ids: &[i64],
    sources: &[Option<pm_pubky::ItemSource>],
) -> Result<Vec<PlaylistItem>, Box<Response>> {
    let normalized: Vec<String> = uris
        .iter()
        .map(|u| item::song_page(u.trim()).unwrap_or_else(|| data::normalize_collection_uri(u)))
        .collect();
    let mut items = parse_item_uris(&normalized).map_err(|e| Box::new(err(StatusCode::BAD_REQUEST, &e)))?;
    for (idx, it) in items.iter_mut().enumerate() {
        if let Some(Some(src)) = sources.get(idx) {
            it.source = Some(src.clone());
        }
    }
    for id in track_ids {
        let url = data::item_url(p, None, Some(*id)).map_err(|e| Box::new(super::source_err(e)))?;
        let mu = pm_model::MusicUri::parse(&url)
            .map_err(|e| Box::new(err(StatusCode::BAD_REQUEST, &e.to_string())))?;
        items.push(PlaylistItem::new(&mu));
    }
    Ok(items)
}

/// `GET /v1/playlists` (and `/v1/collections`).
pub(crate) async fn list(State(p): State<Arc<Phone>>, Query(q): Query<ListQuery>) -> Response {
    let l = match data::load(&p) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let all = p.songs.list();
    let by_url = songs_by_canonical_url(&all);
    let mut cols: Vec<&data::StoredCollection> = l.playlists.values().collect();
    cols.sort_by_key(|a| std::cmp::Reverse(a.playlist.updated_at));
    let out: Vec<Value> = cols
        .into_iter()
        .map(|c| {
            let snap = super::song_ids::LocalSnapshot::Ready(&l);
            let mut v = summary_json(&p, snap, c, &by_url, None);
            if collection_has_song(&p, snap, &c.playlist, &q) {
                v["already_has"] = json!(true);
            }
            v
        })
        .collect();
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

async fn resolve_inputs_for_save(
    p: &Arc<Phone>,
    uris: &[String],
    track_ids: &[i64],
    sources: &[Option<pm_pubky::ItemSource>],
) -> Result<Vec<PlaylistItem>, Box<Response>> {
    let normalized: Vec<String> = uris
        .iter()
        .map(|u| item::song_page(u.trim()).unwrap_or_else(|| data::normalize_collection_uri(u)))
        .collect();
    // Validate syntax up-front so bad URIs still fail 400 immediately before any network lookup.
    let _ = parse_item_uris(&normalized).map_err(|e| Box::new(err(StatusCode::BAD_REQUEST, &e)))?;
    let resolved =
        super::song_ids::resolve_save_targets_bounded(p, &normalized, std::time::Duration::from_secs(4))
            .await;
    let mut items = Vec::with_capacity(resolved.len() + track_ids.len());
    for (idx, res) in resolved.into_iter().enumerate() {
        let mut parsed = parse_item_uris(std::slice::from_ref(&res.url))
            .map_err(|e| Box::new(err(StatusCode::BAD_REQUEST, &e)))?;
        if let Some(mut it) = parsed.pop() {
            it.source = match sources.get(idx).and_then(Clone::clone) {
                Some(s) if s.service.trim().eq_ignore_ascii_case("auto") => None,
                Some(s) => Some(s),
                None => res.pin,
            };
            items.push(it);
        }
    }
    for id in track_ids {
        let url = data::item_url(p, None, Some(*id)).map_err(|e| Box::new(super::source_err(e)))?;
        let mu = pm_model::MusicUri::parse(&url)
            .map_err(|e| Box::new(err(StatusCode::BAD_REQUEST, &e.to_string())))?;
        items.push(PlaylistItem::new(&mu));
    }
    Ok(items)
}

/// `POST /v1/playlists` (and `/v1/collections`).
pub(crate) async fn create(State(p): State<Arc<Phone>>, Json(b): Json<CreatePlaylist>) -> Response {
    let items = match resolve_inputs_for_save(&p, &b.uris, &b.track_ids, &b.sources).await {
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
    let mut items = resolve_inputs(p, uris, &[], &[])?;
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
    let mut indexed_local = Vec::new();
    let mut pending_remote: Vec<(usize, String, String)> = Vec::new();
    let mut skipped_by_idx: Vec<(usize, String)> = Vec::new();
    for (idx, raw) in b.uris.into_iter().enumerate() {
        let track_id = raw.strip_prefix("track:").and_then(|s| s.parse::<i64>().ok());
        if let Some(tid) = track_id {
            if let Ok(url) = data::item_url(&p, None, Some(tid)) {
                if let Ok(mu) = pm_model::MusicUri::parse(&url) {
                    indexed_local.push((idx, PlaylistItem::new(&mu)));
                    continue;
                }
            }
        } else if let Some(url) = data::item_url(&p, Some(&raw), None)
            .ok()
            .filter(|u| !u.starts_with("pubky://"))
        {
            pending_remote.push((idx, raw, url));
            continue;
        }
        skipped_by_idx.push((idx, raw));
    }
    if !pending_remote.is_empty() {
        let urls: Vec<String> = pending_remote.iter().map(|(_, _, u)| u.clone()).collect();
        let resolved =
            super::song_ids::resolve_save_targets_bounded(&p, &urls, std::time::Duration::from_secs(4)).await;
        for ((idx, raw, _), res) in pending_remote.into_iter().zip(resolved) {
            if let Ok(mu) = pm_model::MusicUri::parse(&res.url) {
                let mut it = PlaylistItem::new(&mu);
                it.source = res.pin;
                indexed_local.push((idx, it));
            } else {
                skipped_by_idx.push((idx, raw));
            }
        }
    }
    indexed_local.sort_by_key(|(idx, _)| *idx);
    skipped_by_idx.sort_by_key(|(idx, _)| *idx);
    let items: Vec<PlaylistItem> = indexed_local.into_iter().map(|(_, it)| it).collect();
    let skipped: Vec<String> = skipped_by_idx.into_iter().map(|(_, r)| r).collect();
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
    if col.visibility == "public" {
        super::home::clear_cache_for(&p);
    }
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
    super::home::clear_cache_for(&p);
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
    super::home::clear_cache_for(&p);
    p.data_soon();
    Json(detail_json(&p, &col)).into_response()
}

/// `POST /v1/playlists/{id}/items`.
pub(crate) async fn add_items(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
    Json(b): Json<AddItems>,
) -> Response {
    let items = match resolve_inputs_for_save(&p, &b.uris, &b.track_ids, &b.sources).await {
        Ok(i) => i,
        Err(r) => return *r,
    };
    if items.is_empty() {
        return err(StatusCode::BAD_REQUEST, "nothing to add");
    }
    let mut updated = None;
    let mut bad_playlist = None;
    let mut already_in = 0usize;
    if let Err(e) = data::try_change(&p, |l| {
        let Some(existing) = l.playlists.get(&id) else {
            return Ok(());
        };
        let snap = super::song_ids::LocalSnapshot::Ready(l);
        let mut pool_keys: Vec<pm_pubky::song_identity::SongKeys> = existing
            .playlist
            .items
            .iter()
            .map(|it| super::song_ids::keys_for_uri(&p, snap, &it.uri, None))
            .collect();
        let mut dupes = 0usize;
        for it in &items {
            let k = super::song_ids::keys_for_uri(&p, snap, &it.uri, None);
            if pool_keys.iter().any(|ek| song_keys_compat(&k, ek)) {
                dupes += 1;
            }
            pool_keys.push(k);
        }
        already_in = dupes;
        let mut next = existing.playlist.clone();
        next.items.extend(items);
        next.updated_at = pm_pubky::ids::now_micros();
        next = next.sanitize();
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
    if col.visibility == "public" {
        super::home::clear_cache_for(&p);
    }
    p.data_soon();
    let mut resp = detail_json(&p, &col);
    if already_in > 0 {
        resp["already_in"] = json!(already_in);
    }
    Json(resp).into_response()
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
    let col = updated.expect("updated");
    if col.visibility == "public" {
        super::home::clear_cache_for(&p);
    }
    p.data_soon();
    Json(detail_json(&p, &col)).into_response()
}

/// `POST /v1/playlists/{id}/items/restore`.
pub(crate) async fn restore_items(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
    Json(b): Json<RestoreItems>,
) -> Response {
    if b.items.is_empty() && b.local.is_empty() {
        return err(StatusCode::BAD_REQUEST, "nothing to restore");
    }
    let op_key = b
        .op_id
        .as_deref()
        .map(str::trim)
        .filter(|o| !o.is_empty())
        .map(|o| format!("{id}:{o}"));
    if let Some(ref k) = op_key {
        if let Some(cached) = p.collection_restore_ops.get(k) {
            return Json(cached).into_response();
        }
    }
    let mut updated = None;
    let mut outcome = collections_util::RestoreOutcome::default();
    if let Err(e) = data::try_change(&p, |l| {
        let Some(existing) = l.playlists.get(&id) else {
            return Ok(());
        };
        let mut next = existing.playlist.clone();
        outcome = collections_util::restore_items_into(&mut next, &b.items, Some(&id));
        for loc in &b.local {
            outcome.failed.push(collections_util::RestoreFailureSpec {
                kind: "local".into(),
                uri: None,
                track_id: Some(loc.track_id),
                reason: "node-only songs are not kept on this phone".into(),
            });
        }
        if outcome.restored > 0 {
            let col = l.playlists.get_mut(&id).expect("checked above");
            col.playlist = next;
            col.synced = false;
            updated = Some(col.clone());
            data::queue_collection_op(l, id.clone(), data::CollectionOp::Save);
        } else {
            updated = Some(existing.clone());
        }
        Ok(())
    }) {
        return data::not_kept(e);
    }
    let Some(col) = updated else {
        return err(StatusCode::NOT_FOUND, &format!("no collection {id}"));
    };
    if outcome.restored > 0 {
        if col.visibility == "public" {
            super::home::clear_cache_for(&p);
        }
        p.data_soon();
    }
    let svc_meta = hydrate_service_tracks_cached_only(&p, &col.playlist.items, &col.local_sources);
    let mut resp = detail_json_with_meta(&p, &col, &svc_meta);
    resp["restored"] = json!(outcome.restored);
    resp["already_present"] = json!(outcome.already_present);
    if !outcome.failed.is_empty() {
        resp["failed"] = json!(outcome.failed);
    }
    if let Some(k) = op_key {
        p.collection_restore_ops.insert(k, resp.clone());
    }
    Json(resp).into_response()
}

use super::song_ids::IsrcSearchOutcome;

fn schedule_isrc_searches(p: &Arc<Phone>, unfinished: Vec<(String, bool, Option<String>)>) -> bool {
    use futures_util::StreamExt;
    const BG_SEARCH_LIMIT: usize = 16;
    const BG_SEARCH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(8);

    let mut work: Vec<(String, bool, Option<String>)> = Vec::new();
    let mut seen: std::collections::HashSet<(String, bool)> = std::collections::HashSet::new();
    let mut any_inflight = false;
    let l_res = data::load(p);
    let local = super::song_ids::LocalSnapshot::from_result(&l_res);

    for (raw_i, svc_is_qobuz, rec) in unfinished {
        let Some(norm_i) = pm_pubky::song_identity::validated_isrc(&raw_i) else {
            continue;
        };
        let svc = if svc_is_qobuz { "qobuz" } else { "tidal" };
        if !p.is_source_active(svc)
            || !p
                .isrc_cache
                .can_search_isrc_on_network(local, &norm_i, rec.as_deref())
            || p.isrc_cache
                .cached_service_hit_for_song(local, &norm_i, svc, rec.as_deref())
                .is_some()
            || p.isrc_cache.is_isrc_search_empty(&norm_i, svc)
        {
            continue;
        }
        if !seen.insert((norm_i.clone(), svc_is_qobuz)) {
            continue;
        }
        if p.isrc_cache.is_isrc_search_inflight(&norm_i, svc) {
            any_inflight = true;
            continue;
        }
        if p.isrc_cache.is_isrc_search_in_cooldown(&norm_i, svc) {
            continue;
        }
        if work.len() < BG_SEARCH_LIMIT && p.isrc_cache.try_start_isrc_search(&norm_i, svc) {
            work.push((norm_i, svc_is_qobuz, rec));
        }
    }

    if work.is_empty() {
        return any_inflight;
    }

    let p = p.clone();
    tokio::spawn(async move {
        let p_ref = &p;
        futures_util::stream::iter(work)
            .for_each_concurrent(4, |(isrc, svc_is_qobuz, rec)| async move {
                let svc = if svc_is_qobuz { "qobuz" } else { "tidal" };
                let mb_deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
                let pre_l = data::load(p_ref);
                if !p_ref
                    .isrc_cache
                    .is_ambiguous_isrc_in(super::song_ids::LocalSnapshot::from_result(&pre_l), &isrc)
                {
                    super::song_ids::fetch_isrc_recs_until(p_ref, &isrc, mb_deadline).await;
                }
                let post_l = data::load(p_ref);
                let ok = if p_ref.isrc_cache.can_search_isrc_on_network(
                    super::song_ids::LocalSnapshot::from_result(&post_l),
                    &isrc,
                    rec.as_deref(),
                ) {
                    let out = if svc_is_qobuz {
                        super::song_ids::search_qobuz_by_isrc(p_ref, &isrc, BG_SEARCH_TIMEOUT).await
                    } else {
                        super::song_ids::search_tidal_by_isrc(p_ref, &isrc, BG_SEARCH_TIMEOUT).await
                    };
                    !matches!(out, IsrcSearchOutcome::Unfinished)
                } else {
                    true
                };
                p_ref.isrc_cache.finish_isrc_search(&isrc, svc, ok);
            })
            .await;
    });
    true
}

async fn play_from_resolved(
    p: &Arc<Phone>,
    items: &[PlaylistItem],
    local_sources: &std::collections::BTreeMap<String, String>,
    allow_pinakes: bool,
) -> Value {
    use futures_util::StreamExt;
    const PLAY_FROM_BUDGET: std::time::Duration = std::time::Duration::from_secs(4);
    const MAX_ISRC_LOOKUPS: usize = 16;

    let deadline = tokio::time::Instant::now() + PLAY_FROM_BUDGET;
    let hyd_budget = deadline
        .saturating_duration_since(tokio::time::Instant::now())
        .min(std::time::Duration::from_secs(2));
    let svc_meta = hydrate_service_tracks_bounded(p, items, local_sources, 50, hyd_budget).await;
    let all_songs = p.songs.list();
    let stored = super::visible_play_order(p, super::stored_play_order(p.store.as_ref()));
    let mut full_order = vec!["library".to_string()];
    for o in &stored {
        if !full_order.contains(o) {
            full_order.push(o.clone());
        }
    }
    let mut pending = super::song_ids::schedule_song_probes(p, all_songs.clone());

    let make_item_id = |it: &PlaylistItem| {
        let pinned_track = item_service_track(p, it, local_sources)
            .and_then(|(svc, kind, sid)| (kind == "track").then(|| (svc, sid, item_service_url(p, it, svc))));
        super::song_ids::SongIdentity {
            uris: vec![it.uri.clone()],
            pinned_track,
            pin_uri: it.source.as_ref().and_then(|s| s.uri.clone()),
            resolve_link_isrcs: true,
            respect_search_cooldown: true,
            ..Default::default()
        }
    };

    let l0_res = data::load(p);
    let l0 = super::song_ids::LocalSnapshot::from_result(&l0_res);
    let mut to_resolve: Vec<(usize, super::song_ids::SongIdentity)> = Vec::new();
    let mut deferred_uris: Vec<String> = Vec::new();
    for (idx, it) in items.iter().enumerate() {
        if all_songs
            .iter()
            .any(|s| super::song_ids::local_song_matches_uri(p, l0, s, &it.uri))
        {
            continue;
        }
        if to_resolve.len() < MAX_ISRC_LOOKUPS {
            to_resolve.push((idx, make_item_id(it)));
        } else {
            deferred_uris.push(it.uri.clone());
        }
    }

    let mut resolved_map: HashMap<usize, super::song_ids::ResolvedSong> = HashMap::new();
    let mut unfinished_links = deferred_uris;
    let mut unfinished_searches: Vec<(String, bool, Option<String>)> = Vec::new();
    if !to_resolve.is_empty() {
        let results: Vec<(usize, super::song_ids::ResolvedSong)> = futures_util::stream::iter(to_resolve)
            .map(|(idx, id)| {
                let p_ref = p.clone();
                let stored_ref = stored.clone();
                async move {
                    let item_deadline =
                        (tokio::time::Instant::now() + std::time::Duration::from_secs(3)).min(deadline);
                    let r = super::song_ids::resolve_song_until(
                        &p_ref,
                        &id,
                        &stored_ref,
                        allow_pinakes,
                        item_deadline,
                    )
                    .await;
                    (idx, r)
                }
            })
            .buffer_unordered(6)
            .collect()
            .await;
        for (idx, res) in results {
            for u in &res.unfinished_links {
                if !unfinished_links.contains(u) {
                    unfinished_links.push(u.clone());
                }
            }
            for s in &res.unfinished_svcs {
                unfinished_searches.push(s.clone());
            }
            resolved_map.insert(idx, res);
        }
    }

    if super::song_ids::schedule_links(p, unfinished_links, allow_pinakes) {
        pending = true;
    }
    if schedule_isrc_searches(p, unfinished_searches) {
        pending = true;
    }

    // Refresh active sources and `data.json` after async hydration/resolution so no stale
    // snapshot or switched-off source is ever emitted.
    let active = p.active_sources();
    let local_res = data::load(p);
    let local_snap = super::song_ids::LocalSnapshot::from_result(&local_res);

    let mut out = Vec::with_capacity(items.len());
    for (index, it) in items.iter().enumerate() {
        let matched_song = all_songs
            .iter()
            .find(|s| super::song_ids::local_song_matches_uri(p, local_snap, s, &it.uri));
        let item_id = make_item_id(it);
        let mut resolved = super::song_ids::resolve_song_cached(p, local_snap, &item_id, &stored, active);
        if let Some(prev) = resolved_map
            .remove(&index)
            .filter(|_| !local_snap.is_unreadable() && !p.isrc_cache.is_unreadable())
        {
            resolved.searched_tidal |= prev.searched_tidal;
            resolved.searched_qobuz |= prev.searched_qobuz;
        }
        let mut sources: Vec<pm_model::SourceMeta> = Vec::new();

        if let Some(s) = matched_song {
            sources.push(pm_model::SourceMeta {
                service: "library".into(),
                name: "This phone".into(),
                url: s.canonical.clone(),
                label: "This phone".into(),
                mode: "full".into(),
                available: true,
                stream_uri: Some(format!("track:{}", s.id)),
                track_id: Some(s.id),
                title: Some(s.title.clone()),
                artist: (!s.artists.is_empty()).then(|| s.artists.join(", ")),
                album: s.album.clone(),
                album_id: s.album_id().map(|a| format!("lib-{a}")),
                image: s
                    .cover
                    .is_some()
                    .then(|| s.album_id().map(|a| format!("/v1/library/albums/{a}/cover")))
                    .flatten(),
                duration_ms: s.duration_ms.filter(|&d| d > 0),
                year: s.year,
            });
        }
        for sm in resolved.sources.iter().cloned() {
            super::song_ids::merge_source_meta(&mut sources, sm);
        }
        if let Some((svc, "track", sid)) = item_service_track(p, it, local_sources) {
            if let Some(meta) = svc_meta.get(&svc_track_key(svc, &sid)) {
                let expected_stream = item::playable_uri(svc, "track", &sid);
                if let Some(cur) = sources.iter_mut().find(|s| {
                    s.service == svc
                        && s.available == active.has(svc)
                        && (s.stream_uri.is_none() || s.stream_uri == expected_stream)
                }) {
                    if cur.title.is_none() {
                        cur.title = Some(meta.title.clone());
                    }
                    if cur.artist.is_none() {
                        cur.artist = meta.artist.clone();
                    }
                    if cur.album.is_none() {
                        cur.album = meta.album.clone();
                    }
                    if cur.album_id.is_none() {
                        cur.album_id = meta.album_id.clone();
                    }
                    if cur.image.is_none() {
                        cur.image = meta.image.clone();
                    }
                    if cur.duration_ms.is_none() {
                        cur.duration_ms = meta.duration_ms;
                    }
                }
            }
        }

        super::song_ids::sort_sources_by_play_order(&mut sources, &full_order);
        let (win_idx, by_pin) = if let Some(pin) = it.source.as_ref() {
            if let Some(pin_i) = sources
                .iter()
                .position(|s| {
                    s.available
                        && s.service == pin.service
                        && pin.uri.as_deref().is_none_or(|u| s.url.as_deref() == Some(u))
                })
                .or_else(|| {
                    sources
                        .iter()
                        .position(|s| s.available && s.service == pin.service)
                })
            {
                (Some(pin_i), true)
            } else {
                (pm_model::pick_winner(&sources, &full_order), false)
            }
        } else {
            (pm_model::pick_winner(&sources, &full_order), false)
        };
        let pin_unavailable = it.source.is_some() && !by_pin;
        let win = win_idx.map(|i| sources[i].clone());
        let plays_from = win.as_ref().map(|w| {
            json!({
                "service": w.service,
                "label": w.label,
                "url": w.url,
                "mode": w.mode,
            })
        });
        let reason = win.is_none().then(|| {
            if let Some(pin) = it
                .source
                .as_ref()
                .filter(|pin| sources.iter().any(|s| s.service == pin.service && !s.available))
            {
                item::unplayable_reason(p, &pin.service)
            } else if let Some(first_unconn) = sources.iter().find(|s| !s.available) {
                item::unplayable_reason(p, &first_unconn.service)
            } else if resolved.searched_tidal || resolved.searched_qobuz {
                super::song_ids::not_found_on_services_reason(
                    resolved.searched_tidal,
                    resolved.searched_qobuz,
                )
            } else {
                "No connected source has this song".to_string()
            }
        });
        let sources_json: Vec<Value> = sources
            .iter()
            .enumerate()
            .map(|(i, s)| {
                let mut v = json!(s);
                v["chosen"] = json!(win_idx == Some(i));
                v
            })
            .collect();
        out.push(json!({
            "index": index,
            "uri": it.uri,
            "title": win.as_ref().and_then(|w| w.title.clone()).or_else(|| sources.first().and_then(|s| s.title.clone())).or_else(|| resolved.meta.title.clone()),
            "artist": win.as_ref().and_then(|w| w.artist.clone()).or_else(|| sources.first().and_then(|s| s.artist.clone())).or_else(|| resolved.meta.artist.clone()),
            "album": win.as_ref().and_then(|w| w.album.clone()).or_else(|| sources.first().and_then(|s| s.album.clone())).or_else(|| resolved.meta.album.clone()),
            "album_id": win.as_ref().and_then(|w| w.album_id.clone()).or_else(|| sources.first().and_then(|s| s.album_id.clone())).or_else(|| resolved.meta.album_id.clone()),
            "duration_ms": win.as_ref().and_then(|w| w.duration_ms).or_else(|| sources.first().and_then(|s| s.duration_ms)).or(resolved.meta.duration_ms),
            "image": win.as_ref().and_then(|w| w.image.clone()).or_else(|| sources.first().and_then(|s| s.image.clone())).or_else(|| resolved.meta.image.clone()),
            "track_id": win.as_ref().and_then(|w| w.track_id),
            "stream_uri": win.as_ref().and_then(|w| w.stream_uri.clone()),
            "plays_from": plays_from,
            "pin": it.source,
            "pin_unavailable": pin_unavailable,
            "reason": reason,
            "sources": sources_json,
        }));
    }
    let mut services = vec![json!({ "id": "library", "name": "This phone", "connected": true })];
    for id in &stored {
        services.push(json!({
            "id": id,
            "name": item::label(id),
            "connected": active.has(id),
        }));
    }
    let mut body = json!({
        "order": {
            "order": full_order,
            "services": services,
        },
        "own_order": false,
        "items": out,
    });
    if pending {
        body["identity_pending"] = json!(true);
    }
    body
}

/// `GET /v1/playlists/{id}/play-from`.
pub(crate) async fn play_from(State(p): State<Arc<Phone>>, Path(id): Path<String>) -> Response {
    let l = match data::load(&p) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let Some(col) = l.playlists.get(&id).cloned() else {
        return err(StatusCode::NOT_FOUND, &format!("no collection {id}"));
    };
    Json(play_from_resolved(&p, &col.playlist.items, &col.local_sources, false).await).into_response()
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

const NOT_COLLECTION_TTL_SECS: i64 = 86_400;

fn update_not_collection_posts(p: &Phone, updates: &[(String, bool)]) {
    if updates.is_empty() {
        return;
    }
    let Ok(cur) = data::load(p) else {
        return;
    };
    let now = pm_sources::now_unix();
    let until = now + NOT_COLLECTION_TTL_SECS;
    if !updates.iter().any(|(link, is_not)| {
        cur.not_collection_posts.contains(link) != *is_not
            || (*is_not
                && cur
                    .not_collection_post_until
                    .get(link)
                    .copied()
                    .is_none_or(|u| u <= now))
    }) {
        return;
    }
    let _ = data::change(p, |l| {
        for (link, is_not) in updates {
            if *is_not {
                l.not_collection_posts.insert(link.clone());
                l.not_collection_post_until.insert(link.clone(), until);
            } else {
                l.not_collection_posts.remove(link);
                l.not_collection_post_until.remove(link);
            }
        }
    });
}

async fn read_shared_collection(
    p: &Phone,
    hs: &pm_pubky::homeserver::NodeHomeserver,
    key: &str,
    owner: &v1::PubkyId,
    id: &str,
) -> Result<Playlist, ReadError> {
    let raw = format!("pubky://{key}/pub/social/v1/posts/{id}");
    let canonical = pm_pubky::schemas::post_uri(&raw).unwrap_or(raw);
    match read_one_public(hs, key, owner, id, ListBounds::SHARED).await {
        Ok(pl) => {
            update_not_collection_posts(p, &[(canonical, false)]);
            Ok(pl)
        }
        Err(e) => {
            if matches!(e, ReadError::Unprocessable(_)) {
                update_not_collection_posts(p, &[(canonical, true)]);
            }
            Err(e)
        }
    }
}

/// `GET /v1/shared/following`.
pub(crate) async fn following(State(p): State<Arc<Phone>>) -> Response {
    let l = match data::load(&p) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let has_hs = p.test_homeserver().is_some() || data::homeserver().is_some();
    if !has_hs {
        return Json(json!([])).into_response();
    }
    let now = pm_sources::now_unix();
    let mut seen = std::collections::HashSet::new();
    let mut pairs = Vec::new();
    let mut entries: Vec<(&String, i64)> = l.bookmarks.iter().map(|(raw, at)| (raw, *at)).collect();
    entries.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(b.0)));
    for (raw, _) in entries {
        let Some((key, id)) = parse_social_post(raw) else {
            continue;
        };
        if v1::PubkyId::try_from(key.as_str()).is_err() {
            continue;
        }
        if !seen.insert((key.clone(), id.clone())) {
            continue;
        }
        let link = format!("pubky://{key}/pub/social/v1/posts/{id}");
        if l.not_collection_posts.contains(&link)
            && l.not_collection_post_until
                .get(&link)
                .copied()
                .is_some_and(|until| until > now)
        {
            continue;
        }
        pairs.push((key, id));
    }
    let candidate_count = pairs.len();
    let targets = followed_targets(pairs);
    let unchecked_bookmarks = candidate_count.saturating_sub(targets.len());
    let reads = fetch_following(targets, {
        let p = p.clone();
        move |k, owner, id| {
            let p = p.clone();
            async move {
                let Some(hs) = p.test_homeserver().or(data::homeserver()) else {
                    return Err(ReadError::BadGateway("Pubky unavailable".into()));
                };
                read_one_public(hs, &k, &owner, &id, ListBounds::SHARED).await
            }
        }
    })
    .await;
    let status_updates: Vec<(String, bool)> = reads
        .iter()
        .filter_map(|r| {
            let link = pm_pubky::schemas::post_uri(&r.link).unwrap_or_else(|| r.link.clone());
            if r.not_collection {
                Some((link, true))
            } else if r.playlist.is_some() {
                Some((link, false))
            } else {
                None
            }
        })
        .collect();
    update_not_collection_posts(&p, &status_updates);
    let all = p.songs.list();
    let by_url = songs_by_canonical_url(&all);
    let no_local = std::collections::BTreeMap::new();
    let local_snap = super::song_ids::LocalSnapshot::Ready(&l);
    let mut out: Vec<Value> = reads
        .into_iter()
        .filter(|r| !r.not_collection)
        .map(|r| match r.playlist {
            Some(pl) => {
                let covers = collection_covers(&p, local_snap, &pl.items, &no_local, &by_url, None);
                json!({
                    "user": r.user,
                    "id": r.id,
                    "link": r.link,
                    "name": pl.name,
                    "description": pl.description,
                    "items": pl.items.len(),
                    "updated_at": pl.updated_at,
                    "layout": pl.layout.as_deref().unwrap_or("list"),
                    "tracks_only": pl.is_tracks_only(),
                    "covers": covers,
                    "gone": false,
                    "unchecked": false,
                    "note": Value::Null,
                })
            }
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
    out.sort_by(|a, b| {
        a["unchecked"]
            .as_bool()
            .unwrap_or(false)
            .cmp(&b["unchecked"].as_bool().unwrap_or(false))
            .then_with(|| {
                b["updated_at"]
                    .as_i64()
                    .unwrap_or(0)
                    .cmp(&a["updated_at"].as_i64().unwrap_or(0))
            })
            .then_with(|| {
                a["name"]
                    .as_str()
                    .unwrap_or("")
                    .cmp(b["name"].as_str().unwrap_or(""))
            })
    });
    let mut resp = Json(out).into_response();
    if unchecked_bookmarks > 0 {
        if let Ok(v) = HeaderValue::from_str(&unchecked_bookmarks.to_string()) {
            resp.headers_mut().insert(
                axum::http::header::HeaderName::from_static("x-unchecked-bookmarks"),
                v,
            );
        }
    }
    resp
}

/// `GET /v1/shared/{user}/playlists` (and `/collections`).
pub(crate) async fn list_shared(State(p): State<Arc<Phone>>, Path(user): Path<String>) -> Response {
    let Some((key, _)) = parse_link(&user) else {
        return err(StatusCode::BAD_REQUEST, "not a Pubky key");
    };
    let Ok(owner) = v1::PubkyId::try_from(key.as_str()) else {
        return err(StatusCode::BAD_REQUEST, "invalid Pubky key");
    };
    let Some(hs) = p.test_homeserver().or(data::homeserver()) else {
        return err(StatusCode::SERVICE_UNAVAILABLE, "Pubky unavailable");
    };
    match read_all_public(hs, &key, &owner, ListBounds::SHARED).await {
        Ok(found) => {
            if found.list.is_empty() && found.failed > 0 {
                return err(StatusCode::BAD_GATEWAY, "their homeserver didn't answer");
            }
            let partial = found.failed > 0 || found.cut;
            let all = p.songs.list();
            let by_url = songs_by_canonical_url(&all);
            let no_local = std::collections::BTreeMap::new();
            let local_res = data::load(&p);
            let local_snap = super::song_ids::LocalSnapshot::from_result(&local_res);
            let body: Vec<Value> = found
                .list
                .into_iter()
                .map(|(id, pl)| {
                    let covers = collection_covers(&p, local_snap, &pl.items, &no_local, &by_url, None);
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
                        "covers": covers,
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
    let pl = match read_shared_collection(&p, hs, &key, &owner, &id).await {
        Ok(pl) => pl,
        Err(e) => return read_err_resp(e),
    };
    let no_local = std::collections::BTreeMap::new();
    let play_from = play_from_resolved(&p, &pl.items, &no_local, true).await;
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
    let Some((key, _)) = parse_link(&user) else {
        return err(StatusCode::BAD_REQUEST, "not a Pubky key");
    };
    let Ok(owner) = v1::PubkyId::try_from(key.as_str()) else {
        return err(StatusCode::BAD_REQUEST, "invalid Pubky key");
    };
    let Some(hs) = p.test_homeserver().or(data::homeserver()) else {
        return err(StatusCode::SERVICE_UNAVAILABLE, "Pubky unavailable");
    };
    let pl = match read_shared_collection(&p, hs, &key, &owner, &id).await {
        Ok(pl) => pl,
        Err(e) => return read_err_resp(e),
    };
    let no_local = std::collections::BTreeMap::new();
    Json(play_from_resolved(&p, &pl.items, &no_local, true).await).into_response()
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
    let Some(hs) = p.test_homeserver().or(data::homeserver()) else {
        return err(StatusCode::SERVICE_UNAVAILABLE, "Pubky unavailable");
    };
    let mut pl = match read_shared_collection(&p, hs, &key, &owner, &id).await {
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

fn card_kind_of_type(t: Option<&str>) -> Option<&'static str> {
    Some(match t? {
        "MusicRecording" | "MusicComposition" => "song",
        "MusicAlbum" | "MusicRelease" => "album",
        "MusicGroup" | "Person" => "artist",
        "MusicPlaylist" => "playlist",
        "PodcastSeries" | "PodcastEpisode" => "podcast",
        "MusicEvent" => "concert",
        _ => return None,
    })
}

fn pinakes_card_hit(
    p: &Phone,
    snap: super::song_ids::LocalSnapshot<'_>,
    c: &pm_pubky::pinakes::Card,
    by_url: &HashMap<String, Vec<&songs::Song>>,
    order: &[String],
    active: super::ActiveSources,
) -> Option<pm_sources::search::SearchHit> {
    if !c.is_ok() {
        return None;
    }
    let kind = card_kind_of_type(c.type_.as_deref())?;
    let mut keys = Vec::new();
    if let Some(g) = &c.group {
        keys.push(format!("g:{}", g.id));
    }
    let title = c
        .name
        .clone()
        .unwrap_or_else(|| format!("Untitled on {}", c.site.clone().unwrap_or_default()));
    let subtitle = if kind == "concert" {
        c.start.clone().map(|st| st.get(..10).unwrap_or(&st).to_string())
    } else {
        c.artist_hint().or_else(|| c.site.clone())
    };
    let (card_keys, compat_also_on) = if kind == "song" {
        super::song_ids::card_compat(p, snap, c)
    } else {
        (
            pm_pubky::song_identity::SongKeys::default(),
            c.also_on.iter().map(|a| a.uri.as_str()).collect(),
        )
    };
    if kind == "song" {
        let local_match = super::song_ids::card_local_match_urls(c, &card_keys, &compat_also_on)
            .into_iter()
            .find_map(|u| {
                let s = unique_song_by_url(by_url, u)?;
                super::song_ids::song_matches_card_url(p, snap, s, c, &card_keys, u).then_some(s)
            });
        if let Some(s) = local_match {
            return Some(pm_sources::search::SearchHit {
                kind: "song".into(),
                title: s.title.clone(),
                subtitle: (!s.artists.is_empty()).then(|| s.artists.join(", ")).or(subtitle),
                image: s
                    .cover
                    .is_some()
                    .then(|| s.album_id())
                    .flatten()
                    .map(|a| format!("/v1/library/albums/{a}/cover"))
                    .or_else(|| c.image.clone()),
                id: format!("lib-{}", s.id),
                track_id: Some(s.id),
                album: s.album.clone(),
                album_id: s.album_id().map(|a| format!("lib-{a}")),
                duration_ms: s.duration_ms.filter(|&d| d > 0),
                year: s.year,
                page: s.canonical.clone().or_else(|| Some(c.uri.clone())),
                keys,
                site: c.site.clone(),
                ..Default::default()
            });
        }
    }
    let active_link = matches!(kind, "song" | "album" | "artist")
        .then(|| {
            let want = if kind == "song" { "track" } else { kind };
            std::iter::once(c.uri.as_str())
                .chain(compat_also_on.iter().copied())
                .filter_map(|u| {
                    let (svc, skind, sid) = item::service_item_of_url(u)?;
                    (active.has(svc) && skind == want).then(|| (svc, skind, sid, u.to_string()))
                })
                .min_by_key(|(svc, _, _, _)| order.iter().position(|o| o == svc).unwrap_or(usize::MAX))
        })
        .flatten();
    let (id, uri, page, site) = if let Some((svc, skind, sid, chosen_url)) = active_link {
        let site = if chosen_url == c.uri {
            c.site.clone()
        } else {
            url::Url::parse(&chosen_url)
                .ok()
                .and_then(|u| u.host_str().map(|h| h.trim_start_matches("www.").to_string()))
                .or_else(|| c.site.clone())
        };
        (
            pm_sources::pages::page_id(&chosen_url),
            item::playable_uri(svc, skind, &sid),
            Some(chosen_url),
            site,
        )
    } else {
        (
            pm_sources::pages::page_id(&c.uri),
            pm_sources::pages::service_link(&c.uri)
                .and_then(|(svc, skind, sid)| item::playable_uri(svc, skind, &sid)),
            Some(c.uri.clone()),
            c.site.clone(),
        )
    };
    Some(pm_sources::search::SearchHit {
        kind: kind.into(),
        title,
        subtitle,
        image: c.image.clone(),
        id,
        uri,
        page,
        keys,
        site,
        ..Default::default()
    })
}

fn clean_pinakes_err(err: &pm_pubky::pinakes::PinakesError) -> String {
    if matches!(err, pm_pubky::pinakes::PinakesError::RateLimited { .. }) {
        "Pubky is busy (429). Wait a minute.".into()
    } else if matches!(
        err,
        pm_pubky::pinakes::PinakesError::Transport(e) if e.is_timeout()
    ) {
        "Pubky did not answer in time.".into()
    } else {
        "Pubky did not answer.".into()
    }
}

fn pinakes_client(p: &Phone, disc: Option<&pm_pubky::Discovery>) -> Option<pm_pubky::PinakesClient> {
    let (_, base) = p.pinakes_snapshot();
    if base != pm_pubky::config::DEFAULT_PINAKES_BASE {
        return super::suggested::pinakes_client_for_base(&base);
    }
    disc.map(|d| d.pinakes().clone()).or_else(|| {
        if cfg!(test) {
            None
        } else {
            super::suggested::pinakes_client_for_base(&base)
        }
    })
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
    let mut tags: Vec<(String, i64)> = Vec::new();
    let mut tagged: Vec<pm_sources::search::SearchHit> = Vec::new();
    let mut tagged_error: Option<String> = None;

    let disc = data::discovery();
    let pinakes = pinakes_client(&p, disc.as_deref());
    let (view, nexus_ok) = if disc.is_some() || pinakes.is_some() {
        let search_q = pm_pubky::pinakes::SearchQuery {
            author: Some(id.clone()),
            collapse: Some("group".into()),
            facet: Some("tags".into()),
            sort: Some("recent".into()),
            limit: Some(40),
            ..Default::default()
        };
        let nexus_fut = async {
            match disc.as_ref() {
                Some(d) => Some(
                    tokio::time::timeout(
                        std::time::Duration::from_secs(4),
                        d.nexus()
                            .users_by_ids(std::slice::from_ref(&id), me_raw.as_deref()),
                    )
                    .await,
                ),
                None => None,
            }
        };
        let pinakes_fut = async {
            match pinakes.as_ref() {
                Some(c) => {
                    Some(tokio::time::timeout(std::time::Duration::from_secs(5), c.search(&search_q)).await)
                }
                None => None,
            }
        };
        let (nexus_res, pinakes_res) = tokio::join!(nexus_fut, pinakes_fut);
        match pinakes_res {
            Some(Ok(Ok(r))) => {
                tags = r
                    .facets
                    .as_ref()
                    .map(|f| f.tags.iter().map(|t| (t.label.clone(), t.count)).collect())
                    .unwrap_or_default();
                let all_songs = p.songs.list();
                let by_url = songs_by_canonical_url(&all_songs);
                let order = super::visible_play_order(&p, super::stored_play_order(p.store.as_ref()));
                let active = p.active_sources();
                let local_res = data::load(&p);
                let snap = super::song_ids::LocalSnapshot::from_result(&local_res);
                tagged = r
                    .items
                    .iter()
                    .filter_map(|c| pinakes_card_hit(&p, snap, c, &by_url, &order, active))
                    .collect();
            }
            Some(Ok(Err(e))) => {
                tracing::warn!("phone person tagged lookup: {e}");
                tagged_error = Some(clean_pinakes_err(&e));
            }
            Some(Err(_)) => tagged_error = Some("Pubky did not answer in time.".into()),
            None => tagged_error = Some("Pubky did not answer.".into()),
        }
        match nexus_res {
            Some(Ok(Ok(mut list))) => (list.pop(), true),
            _ => (None, false),
        }
    } else {
        let mut tag_counts: HashMap<String, i64> = HashMap::new();
        if let Some(hs) = p.test_homeserver().or(data::homeserver()) {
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
        let mut sorted: Vec<(String, i64)> = tag_counts.into_iter().collect();
        sorted.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        tags = sorted;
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
        .filter(|b| !b.trim().is_empty());
    let status = view
        .as_ref()
        .and_then(|u| u.details.status.clone())
        .filter(|s| !s.trim().is_empty());
    let links: Vec<pm_pubky::nexus::UserLink> = view
        .as_ref()
        .map(|u| {
            u.details
                .links
                .iter()
                .filter(|l| l.url.starts_with("http://") || l.url.starts_with("https://"))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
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
        "status": status,
        "links": links,
        "tags": tags,
        "tagged": tagged,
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
    super::home::clear_cache_for(p);
    p.data_soon();
    Json(json!({ "id": id, "following": on })).into_response()
}

#[cfg(test)]
mod tests {
    use super::super::{data, Config, Phone, TidalConf};
    use super::profile;
    use axum::body::to_bytes;
    use axum::extract::{Path, Query, State};
    use axum::http::StatusCode;
    use axum::response::IntoResponse;
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use pm_sources::SessionStore;
    use serde_json::{json, Value};
    use std::collections::HashMap;
    use std::sync::Arc;

    async fn read_json(resp: axum::response::Response) -> (StatusCode, Value) {
        let st = resp.status();
        let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        (st, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    #[tokio::test]
    async fn phone_profile_loads_pinakes_tagged_items_tags_status_and_links() {
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const BOB: &str = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
        const LOCAL_REC: &str = "https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111";
        const SHARED_URI: &str =
            "pubky://o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy/pub/social/v1/posts/0035WKVKQDHSC";

        let mock = Router::new()
            .route(
                "/nexus/v0/stream/users/by_ids",
                post(|| async {
                    Json(json!([{
                        "details": {
                            "id": BOB,
                            "name": "Bob",
                            "bio": "Deep ambient",
                            "status": "Spinning records",
                            "links": [
                                {"title": "Site", "url": "https://example.org/bob"},
                                {"title": "Bad", "url": "javascript:alert(1)"},
                                {"title": "BadHttp", "url": "httpfoo:bar"}
                            ]
                        },
                        "counts": {"followers": 12, "following": 4},
                        "relationship": {"following": true, "followed_by": false}
                    }]))
                }),
            )
            .route(
                "/v1/search",
                get(|Query(q): Query<HashMap<String, String>>| async move {
                    assert_eq!(q.get("author").map(String::as_str), Some(BOB));
                    assert_eq!(q.get("facet").map(String::as_str), Some("tags"));
                    assert_eq!(q.get("sort").map(String::as_str), Some("recent"));
                    Json(json!({
                        "items": [
                            {
                                "id": "c-local",
                                "uri": LOCAL_REC,
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Local Match",
                                "site": "musicbrainz.org",
                                "artists": ["Local Artist"]
                            },
                            {
                                "id": "c-local-also",
                                "uri": "https://open.spotify.com/track/sp-local",
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Local Via Also On",
                                "site": "open.spotify.com",
                                "artists": ["Local Artist"],
                                "also_on": [
                                    {"uri": LOCAL_REC, "site": "musicbrainz.org"}
                                ]
                            },
                            {
                                "id": "c-stream",
                                "uri": "https://open.spotify.com/track/sp1",
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Cross Song",
                                "site": "open.spotify.com",
                                "artists": ["Stream Artist"],
                                "also_on": [
                                    {"uri": "https://tidal.com/browse/track/9988", "site": "tidal.com"}
                                ]
                            },
                            {
                                "id": "c-album",
                                "uri": "https://musicbrainz.org/release-group/22222222-2222-4222-8222-222222222222",
                                "status": "ok",
                                "type": "MusicAlbum",
                                "name": "Cross Album",
                                "site": "musicbrainz.org",
                                "artists": ["Album Artist"],
                                "also_on": [
                                    {"uri": "https://tidal.com/browse/album/555", "site": "tidal.com"}
                                ]
                            },
                            {
                                "id": "c-shared",
                                "uri": SHARED_URI,
                                "status": "ok",
                                "type": "MusicPlaylist",
                                "name": "Night Mix",
                                "site": "pubky.app"
                            }
                        ],
                        "facets": {
                            "tags": [
                                {"label": "ambient", "count": 4},
                                {"label": "dub", "count": 2}
                            ]
                        }
                    }))
                }),
            );

        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(l, mock).await.unwrap() });
        let base = format!("http://127.0.0.1:{port}");

        let disc = Arc::new(pm_pubky::Discovery::new(
            pm_pubky::PinakesClient::new(&pm_pubky::PmPubkyConfig {
                pinakes_base: base.clone(),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
            pm_pubky::NexusClient::new(&pm_pubky::PmPubkyConfig {
                nexus_base: format!("{base}/nexus"),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
        ));

        let dir = tempfile::tempdir().unwrap();
        let music_dir = dir.path().join("data/music");
        std::fs::create_dir_all(&music_dir).unwrap();
        std::fs::write(
            music_dir.join("songs.json"),
            serde_json::to_vec(&vec![json!({
                "id": 7,
                "file": "7-local.flac",
                "title": "Local Match",
                "artists": ["Local Artist"],
                "album": "Local Album",
                "album_artist": "Local Artist",
                "year": 2024,
                "container": "flac",
                "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                "bytes": 1234,
                "canonical": LOCAL_REC
            })])
            .unwrap(),
        )
        .unwrap();

        let p = Phone::new(Config {
            dir: dir.path().join("data"),
            cache: dir.path().join("cache"),
            version: "0".into(),
            pubky: Some(ME.into()),
            tidal: TidalConf {
                auth_base: "http://127.0.0.1:9".into(),
                login_base: "http://127.0.0.1:9".into(),
                v1_base: "http://127.0.0.1:9".into(),
                browser: None,
                device: None,
            },
        })
        .unwrap();

        let st = pm_sources::tidal::full::ModeState {
            enabled: true,
            session: Some(pm_sources::tidal::full::Session {
                access_token: "AT".into(),
                expires_at: pm_sources::now_unix() + 3600,
                country: "CH".into(),
                user_id: Some("phone-acct".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let sv = serde_json::to_string(&st).unwrap();
        p.store
            .update(pm_sources::tidal::full::STATE_KEY, &mut |_| Some(sv.clone()));

        data::TEST_DISCOVERY
            .scope(disc, async {
                let (status, pg) = read_json(profile(State(p), Path(BOB.into())).await).await;
                assert_eq!(status, StatusCode::OK, "{pg}");
                assert_eq!(pg["status"], "Spinning records", "{pg}");
                assert_eq!(
                    pg["links"],
                    json!([{"title": "Site", "url": "https://example.org/bob"}]),
                    "{pg}"
                );
                assert_eq!(pg["tags"], json!([["ambient", 4], ["dub", 2]]), "{pg}");
                assert!(pg["tagged_error"].is_null(), "{pg}");
                let tagged = pg["tagged"].as_array().expect("tagged array");
                assert_eq!(tagged.len(), 5, "{pg}");

                assert_eq!(tagged[0]["kind"], "song");
                assert_eq!(tagged[0]["id"], "lib-7");
                assert_eq!(tagged[0]["track_id"], 7);
                assert_eq!(tagged[0]["page"], LOCAL_REC);

                assert_eq!(tagged[1]["kind"], "song");
                assert_eq!(tagged[1]["id"], "lib-7");
                assert_eq!(tagged[1]["track_id"], 7);
                assert_eq!(tagged[1]["page"], LOCAL_REC);

                assert_eq!(tagged[2]["kind"], "song");
                assert_eq!(tagged[2]["id"], "tidal-9988");
                assert_eq!(tagged[2]["uri"], "tidal:track:9988");
                assert_eq!(tagged[2]["page"], "https://tidal.com/browse/track/9988");

                assert_eq!(tagged[3]["kind"], "album");
                assert_eq!(tagged[3]["id"], "tidal-555");
                assert_eq!(tagged[3]["page"], "https://tidal.com/browse/album/555");

                assert_eq!(tagged[4]["kind"], "playlist");
                assert_eq!(tagged[4]["page"], SHARED_URI);
            })
            .await;
    }

    #[tokio::test]
    async fn phone_profile_reports_pinakes_error() {
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const BOB: &str = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";

        let mock = Router::new()
            .route(
                "/nexus/v0/stream/users/by_ids",
                post(|| async {
                    Json(json!([{
                        "details": {"id": BOB, "name": "Bob", "links": []},
                        "counts": {"followers": 1, "following": 1}
                    }]))
                }),
            )
            .route(
                "/v1/search",
                get(|| async {
                    (StatusCode::BAD_GATEWAY, "check settings or contact upstream").into_response()
                }),
            );

        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(l, mock).await.unwrap() });
        let base = format!("http://127.0.0.1:{port}");

        let disc = Arc::new(pm_pubky::Discovery::new(
            pm_pubky::PinakesClient::new(&pm_pubky::PmPubkyConfig {
                pinakes_base: base.clone(),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
            pm_pubky::NexusClient::new(&pm_pubky::PmPubkyConfig {
                nexus_base: format!("{base}/nexus"),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
        ));

        let dir = tempfile::tempdir().unwrap();
        let music_dir = dir.path().join("data/music");
        std::fs::create_dir_all(&music_dir).unwrap();
        std::fs::write(
            music_dir.join("songs.json"),
            serde_json::to_vec(&vec![json!({
                "id": 9,
                "file": "9-local.flac",
                "title": "Wrong Local Song",
                "artists": ["Local Artist"],
                "album": "Local Album",
                "album_artist": "Local Artist",
                "year": 2024,
                "container": "flac",
                "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                "bytes": 1234,
                "canonical": "https://tidal.com/browse/track/8889"
            })])
            .unwrap(),
        )
        .unwrap();
        let p = Phone::new(Config {
            dir: dir.path().join("data"),
            cache: dir.path().join("cache"),
            version: "0".into(),
            pubky: Some(ME.into()),
            tidal: TidalConf {
                auth_base: "http://127.0.0.1:9".into(),
                login_base: "http://127.0.0.1:9".into(),
                v1_base: "http://127.0.0.1:9".into(),
                browser: None,
                device: None,
            },
        })
        .unwrap();

        data::TEST_DISCOVERY
            .scope(disc, async {
                let (status, pg) = read_json(profile(State(p), Path(BOB.into())).await).await;
                assert_eq!(status, StatusCode::OK, "{pg}");
                assert_eq!(pg["known"], true, "{pg}");
                assert_eq!(pg["name"], "Bob", "{pg}");
                assert_eq!(pg["tagged"], json!([]));
                assert_eq!(pg["tags"], json!([]));
                let err = pg["tagged_error"].as_str().expect("tagged_error");
                assert_eq!(err, "Pubky did not answer.");
            })
            .await;
    }

    #[tokio::test]
    async fn phone_profile_skips_ambiguous_also_on_and_multi_recording_aliases() {
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const BOB: &str = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
        const REC_1: &str = "https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111";
        const REC_2: &str = "https://musicbrainz.org/recording/22222222-2222-4222-8222-222222222222";
        const REC_3: &str = "https://musicbrainz.org/recording/33333333-3333-4333-8333-333333333333";
        const REC_4: &str = "https://musicbrainz.org/recording/44444444-4444-4444-8444-444444444444";

        let mock = Router::new()
            .route(
                "/nexus/v0/stream/users/by_ids",
                post(|| async {
                    Json(json!([{
                        "details": {"id": BOB, "name": "Bob", "links": []},
                        "counts": {"followers": 1, "following": 1}
                    }]))
                }),
            )
            .route(
                "/v1/search",
                get(|| async {
                    Json(json!({
                        "items": [
                            {
                                "id": "c-multi",
                                "uri": "https://open.spotify.com/track/sp-multi",
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Original Mix",
                                "site": "open.spotify.com",
                                "artists": ["Artist A"],
                                "recordings": [REC_1, REC_2],
                                "also_on": [
                                    {"uri": REC_1, "site": "musicbrainz.org"},
                                    {"uri": REC_2, "site": "musicbrainz.org"},
                                    {"uri": "https://tidal.com/browse/track/8888", "site": "tidal.com"}
                                ]
                            },
                            {
                                "id": "c-ambig-isrc",
                                "uri": "https://open.spotify.com/track/sp-ambig",
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Ambig ISRC Song",
                                "site": "open.spotify.com",
                                "artists": ["Artist B"],
                                "isrc": "USAMB2400001",
                                "also_on": [
                                    {"uri": "https://tidal.com/browse/track/7777", "site": "tidal.com"}
                                ]
                            },
                            {
                                "id": "c-multi-rec",
                                "uri": REC_3,
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Multi With Rec Primary",
                                "site": "musicbrainz.org",
                                "artists": ["Artist C"],
                                "also_on": [
                                    {"uri": REC_4, "site": "musicbrainz.org"},
                                    {"uri": "https://tidal.com/browse/track/6666", "site": "tidal.com"}
                                ]
                            },
                            {
                                "id": "c-recordings-urls-only",
                                "uri": "https://open.spotify.com/track/sp-recurl",
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Recordings URLs Only",
                                "site": "open.spotify.com",
                                "artists": ["Artist D"],
                                "recordings": [REC_1, REC_2],
                                "also_on": [
                                    {"uri": "https://tidal.com/browse/track/8889", "site": "tidal.com"}
                                ]
                            }
                        ]
                    }))
                }),
            );

        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(l, mock).await.unwrap() });
        let base = format!("http://127.0.0.1:{port}");

        let disc = Arc::new(pm_pubky::Discovery::new(
            pm_pubky::PinakesClient::new(&pm_pubky::PmPubkyConfig {
                pinakes_base: base.clone(),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
            pm_pubky::NexusClient::new(&pm_pubky::PmPubkyConfig {
                nexus_base: format!("{base}/nexus"),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
        ));

        let dir = tempfile::tempdir().unwrap();
        let music_dir = dir.path().join("data/music");
        std::fs::create_dir_all(&music_dir).unwrap();
        std::fs::write(
            music_dir.join("songs.json"),
            serde_json::to_vec(&vec![json!({
                "id": 9,
                "file": "9-local.flac",
                "title": "Wrong Local Song",
                "artists": ["Local Artist"],
                "album": "Local Album",
                "album_artist": "Local Artist",
                "year": 2024,
                "container": "flac",
                "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                "bytes": 1234,
                "canonical": "https://tidal.com/browse/track/8889"
            })])
            .unwrap(),
        )
        .unwrap();
        let p = Phone::new(Config {
            dir: dir.path().join("data"),
            cache: dir.path().join("cache"),
            version: "0".into(),
            pubky: Some(ME.into()),
            tidal: TidalConf {
                auth_base: "http://127.0.0.1:9".into(),
                login_base: "http://127.0.0.1:9".into(),
                v1_base: "http://127.0.0.1:9".into(),
                browser: None,
                device: None,
            },
        })
        .unwrap();

        p.isrc_cache.save_isrc_recs(
            "USAMB2400001",
            &[
                "11111111-1111-4111-8111-111111111111".into(),
                "22222222-2222-4222-8222-222222222222".into(),
            ],
        );

        let st = pm_sources::tidal::full::ModeState {
            enabled: true,
            session: Some(pm_sources::tidal::full::Session {
                access_token: "AT".into(),
                expires_at: pm_sources::now_unix() + 3600,
                country: "CH".into(),
                user_id: Some("phone-acct".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let sv = serde_json::to_string(&st).unwrap();
        p.store
            .update(pm_sources::tidal::full::STATE_KEY, &mut |_| Some(sv.clone()));

        data::TEST_DISCOVERY
            .scope(disc, async {
                let (status, pg) = read_json(profile(State(p), Path(BOB.into())).await).await;
                assert_eq!(status, StatusCode::OK, "{pg}");
                let tagged = pg["tagged"].as_array().expect("tagged array");
                assert_eq!(tagged.len(), 4, "{pg}");

                assert!(
                    tagged[0]["uri"].is_null(),
                    "multi-recording card must not adopt unverified TIDAL also_on link: {}",
                    tagged[0]
                );
                assert_eq!(tagged[0]["page"], "https://open.spotify.com/track/sp-multi");

                assert!(
                    tagged[1]["uri"].is_null(),
                    "ambiguous-ISRC card must not adopt unverified TIDAL also_on link: {}",
                    tagged[1]
                );
                assert_eq!(tagged[1]["page"], "https://open.spotify.com/track/sp-ambig");

                assert!(
                    tagged[2]["uri"].is_null(),
                    "multi-recording card with primary MBID must not adopt unverified TIDAL also_on link: {}",
                    tagged[2]
                );
                assert_eq!(tagged[2]["page"], REC_3);

                assert!(
                    tagged[3]["uri"].is_null() && tagged[3]["track_id"].is_null(),
                    "recordings-URLs-only multi-recording card must not adopt local_match or active_link from unverified also_on: {}",
                    tagged[3]
                );
                assert_eq!(tagged[3]["page"], "https://open.spotify.com/track/sp-recurl");
            })
            .await;
    }

    #[tokio::test]
    async fn phone_profile_uses_configured_pinakes_base() {
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const BOB: &str = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";

        let custom_mock = Router::new().route(
            "/v1/search",
            get(|| async {
                Json(json!({
                    "items": [{
                        "id": "c-custom",
                        "uri": "https://musicbrainz.org/recording/55555555-5555-4555-8555-555555555555",
                        "status": "ok",
                        "type": "MusicRecording",
                        "name": "Custom Pinakes Song",
                        "site": "musicbrainz.org",
                        "artists": ["Custom Artist"]
                    }],
                    "facets": { "tags": [{"label": "custom-tag", "count": 3}] }
                }))
            }),
        );
        let custom_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let custom_port = custom_l.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(custom_l, custom_mock).await.unwrap() });
        let custom_base = format!("http://127.0.0.1:{custom_port}");

        let disc_mock = Router::new()
            .route(
                "/nexus/v0/stream/users/by_ids",
                post(|| async {
                    Json(json!([{
                        "details": {"id": BOB, "name": "Bob", "links": []},
                        "counts": {"followers": 2, "following": 1}
                    }]))
                }),
            )
            .route(
                "/v1/search",
                get(|| async { (StatusCode::INTERNAL_SERVER_ERROR, "decoy pinakes").into_response() }),
            );
        let disc_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let disc_port = disc_l.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(disc_l, disc_mock).await.unwrap() });
        let disc_base = format!("http://127.0.0.1:{disc_port}");

        let disc = Arc::new(pm_pubky::Discovery::new(
            pm_pubky::PinakesClient::new(&pm_pubky::PmPubkyConfig {
                pinakes_base: disc_base.clone(),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
            pm_pubky::NexusClient::new(&pm_pubky::PmPubkyConfig {
                nexus_base: format!("{disc_base}/nexus"),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
        ));

        let dir = tempfile::tempdir().unwrap();
        let p = Phone::new(Config {
            dir: dir.path().join("data"),
            cache: dir.path().join("cache"),
            version: "0".into(),
            pubky: Some(ME.into()),
            tidal: TidalConf {
                auth_base: "http://127.0.0.1:9".into(),
                login_base: "http://127.0.0.1:9".into(),
                v1_base: "http://127.0.0.1:9".into(),
                browser: None,
                device: None,
            },
        })
        .unwrap();
        p.set_pinakes_base(&custom_base);

        data::TEST_DISCOVERY
            .scope(disc, async {
                let (status, pg) = read_json(profile(State(p.clone()), Path(BOB.into())).await).await;
                assert_eq!(status, StatusCode::OK, "{pg}");
                assert_eq!(pg["name"], "Bob", "{pg}");
                assert_eq!(pg["tags"], json!([["custom-tag", 3]]), "{pg}");
                assert_eq!(pg["tagged"][0]["title"], "Custom Pinakes Song", "{pg}");
                assert!(pg["tagged_error"].is_null(), "{pg}");
            })
            .await;

        let (status, pg_no_disc) = read_json(profile(State(p), Path(BOB.into())).await).await;
        assert_eq!(status, StatusCode::OK, "{pg_no_disc}");
        assert_eq!(pg_no_disc["tags"], json!([["custom-tag", 3]]), "{pg_no_disc}");
        assert_eq!(
            pg_no_disc["tagged"][0]["title"], "Custom Pinakes Song",
            "{pg_no_disc}"
        );
    }

    #[tokio::test]
    async fn phone_profile_matches_local_song_across_http_www_and_hyphenated_isrc() {
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const BOB: &str = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";

        let mock = Router::new()
            .route(
                "/nexus/v0/stream/users/by_ids",
                post(|| async {
                    Json(json!([{
                        "details": {"id": BOB, "name": "Bob", "links": []},
                        "counts": {"followers": 1, "following": 1}
                    }]))
                }),
            )
            .route(
                "/v1/search",
                get(|| async {
                    Json(json!({
                        "items": [
                            {
                                "id": "c-www",
                                "uri": "http://www.open.spotify.com/track/spnorm?si=share1",
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Spotify Norm",
                                "site": "open.spotify.com",
                                "artists": ["Artist One"]
                            },
                            {
                                "id": "c-isrc",
                                "uri": "https://tidal.com/browse/track/999001",
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "ISRC Hyphen",
                                "site": "tidal.com",
                                "artists": ["Artist Two"],
                                "also_on": [
                                    {"uri": "http://musicbrainz.org/isrc/US-ABC-12-34567", "site": "musicbrainz.org"}
                                ]
                            }
                        ]
                    }))
                }),
            );

        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(l, mock).await.unwrap() });
        let base = format!("http://127.0.0.1:{port}");

        let disc = Arc::new(pm_pubky::Discovery::new(
            pm_pubky::PinakesClient::new(&pm_pubky::PmPubkyConfig {
                pinakes_base: base.clone(),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
            pm_pubky::NexusClient::new(&pm_pubky::PmPubkyConfig {
                nexus_base: format!("{base}/nexus"),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
        ));

        let dir = tempfile::tempdir().unwrap();
        let music_dir = dir.path().join("data/music");
        std::fs::create_dir_all(&music_dir).unwrap();
        std::fs::write(
            music_dir.join("songs.json"),
            serde_json::to_vec(&vec![
                json!({
                    "id": 1,
                    "file": "1-sp.flac",
                    "title": "Spotify Norm",
                    "artists": ["Artist One"],
                    "album": "Album One",
                    "album_artist": "Artist One",
                    "year": 2024,
                    "container": "flac",
                    "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                    "bytes": 1234,
                    "canonical": "https://open.spotify.com/track/spnorm"
                }),
                json!({
                    "id": 2,
                    "file": "2-isrc.flac",
                    "title": "ISRC Hyphen",
                    "artists": ["Artist Two"],
                    "album": "Album Two",
                    "album_artist": "Artist Two",
                    "year": 2024,
                    "container": "flac",
                    "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                    "bytes": 1234,
                    "canonical": "https://musicbrainz.org/isrc/USABC1234567"
                }),
            ])
            .unwrap(),
        )
        .unwrap();

        let p = Phone::new(Config {
            dir: dir.path().join("data"),
            cache: dir.path().join("cache"),
            version: "0".into(),
            pubky: Some(ME.into()),
            tidal: TidalConf {
                auth_base: "http://127.0.0.1:9".into(),
                login_base: "http://127.0.0.1:9".into(),
                v1_base: "http://127.0.0.1:9".into(),
                browser: None,
                device: None,
            },
        })
        .unwrap();

        data::TEST_DISCOVERY
            .scope(disc, async {
                let (status, pg) = read_json(profile(State(p), Path(BOB.into())).await).await;
                assert_eq!(status, StatusCode::OK, "{pg}");
                let tagged = pg["tagged"].as_array().expect("tagged array");
                assert_eq!(tagged.len(), 2, "{pg}");

                assert_eq!(tagged[0]["id"], "lib-1", "{pg}");
                assert_eq!(tagged[0]["track_id"], 1, "{pg}");
                assert_eq!(tagged[1]["id"], "lib-2", "{pg}");
                assert_eq!(tagged[1]["track_id"], 2, "{pg}");
            })
            .await;
    }

    #[tokio::test]
    async fn phone_profile_skips_ambiguous_primary_isrc_and_duplicate_canonical_songs() {
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const BOB: &str = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
        const REC_A: &str = "11111111-1111-4111-8111-111111111111";
        const REC_B: &str = "22222222-2222-4222-8222-222222222222";
        const REC_C: &str = "33333333-3333-4333-8333-333333333333";

        let mock = Router::new()
            .route(
                "/nexus/v0/stream/users/by_ids",
                post(|| async {
                    Json(json!([{
                        "details": {"id": BOB, "name": "Bob", "links": []},
                        "counts": {"followers": 1, "following": 1}
                    }]))
                }),
            )
            .route(
                "/v1/search",
                get(|| async {
                    Json(json!({
                        "items": [
                            {
                                "id": "c-ambig-primary",
                                "uri": "http://musicbrainz.org/isrc/US-AMB-24-00001",
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Ambiguous Primary ISRC",
                                "site": "musicbrainz.org",
                                "artists": ["Artist One"]
                            },
                            {
                                "id": "c-dup-local",
                                "uri": "http://musicbrainz.org/isrc/US-DUP-24-00002",
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Shared Canonical Local",
                                "site": "musicbrainz.org",
                                "artists": ["Artist Two"]
                            },
                            {
                                "id": "c-multi-rec",
                                "uri": "http://musicbrainz.org/isrc/US-MLT-24-00003",
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Multi Recording Card",
                                "site": "musicbrainz.org",
                                "artists": ["Artist Three"],
                                "also_on": [
                                    {"uri": format!("https://musicbrainz.org/recording/{REC_B}"), "site": "musicbrainz.org"},
                                    {"uri": format!("https://musicbrainz.org/recording/{REC_C}"), "site": "musicbrainz.org"}
                                ]
                            }
                        ]
                    }))
                }),
            );

        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(l, mock).await.unwrap() });
        let base = format!("http://127.0.0.1:{port}");

        let disc = Arc::new(pm_pubky::Discovery::new(
            pm_pubky::PinakesClient::new(&pm_pubky::PmPubkyConfig {
                pinakes_base: base.clone(),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
            pm_pubky::NexusClient::new(&pm_pubky::PmPubkyConfig {
                nexus_base: format!("{base}/nexus"),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
        ));

        let dir = tempfile::tempdir().unwrap();
        let music_dir = dir.path().join("data/music");
        std::fs::create_dir_all(&music_dir).unwrap();
        std::fs::write(
            music_dir.join("songs.json"),
            serde_json::to_vec(&vec![
                json!({
                    "id": 1,
                    "file": "1-ambig.flac",
                    "title": "Ambiguous Local Song",
                    "artists": ["Artist One"],
                    "album": "Album One",
                    "album_artist": "Artist One",
                    "year": 2024,
                    "container": "flac",
                    "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                    "bytes": 1234,
                    "canonical": "https://musicbrainz.org/isrc/USAMB2400001"
                }),
                json!({
                    "id": 2,
                    "file": "2-dup-a.flac",
                    "title": "Dup Local A",
                    "artists": ["Artist Two"],
                    "album": "Album Two",
                    "album_artist": "Artist Two",
                    "year": 2024,
                    "container": "flac",
                    "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                    "bytes": 1234,
                    "canonical": "https://musicbrainz.org/isrc/USDUP2400002"
                }),
                json!({
                    "id": 3,
                    "file": "3-dup-b.flac",
                    "title": "Dup Local B",
                    "artists": ["Artist Two"],
                    "album": "Album Two B",
                    "album_artist": "Artist Two",
                    "year": 2024,
                    "container": "flac",
                    "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                    "bytes": 1234,
                    "canonical": "https://musicbrainz.org/isrc/USDUP2400002"
                }),
                json!({
                    "id": 4,
                    "file": "4-multi.flac",
                    "title": "Multi Rec Local",
                    "artists": ["Artist Three"],
                    "album": "Album Three",
                    "album_artist": "Artist Three",
                    "year": 2024,
                    "container": "flac",
                    "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                    "bytes": 1234,
                    "canonical": "https://musicbrainz.org/isrc/USMLT2400003"
                }),
            ])
            .unwrap(),
        )
        .unwrap();

        let p = Phone::new(Config {
            dir: dir.path().join("data"),
            cache: dir.path().join("cache"),
            version: "0".into(),
            pubky: Some(ME.into()),
            tidal: TidalConf {
                auth_base: "http://127.0.0.1:9".into(),
                login_base: "http://127.0.0.1:9".into(),
                v1_base: "http://127.0.0.1:9".into(),
                browser: None,
                device: None,
            },
        })
        .unwrap();
        p.isrc_cache
            .save_isrc_recs("USAMB2400001", &[REC_A.into(), REC_B.into()]);

        data::TEST_DISCOVERY
            .scope(disc, async {
                let (status, pg) = read_json(profile(State(p), Path(BOB.into())).await).await;
                assert_eq!(status, StatusCode::OK, "{pg}");
                let tagged = pg["tagged"].as_array().expect("tagged array");
                assert_eq!(tagged.len(), 3, "{pg}");
                for row in tagged {
                    assert!(
                        row["track_id"].is_null(),
                        "ambiguous/multi/duplicate ISRC must not bind a local track_id: {row}"
                    );
                }
            })
            .await;
    }

    #[tokio::test]
    async fn phone_collections_and_profile_preserve_case_sensitive_track_ids() {
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const BOB: &str = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";

        let mock = Router::new()
            .route(
                "/nexus/v0/stream/users/by_ids",
                post(|| async {
                    Json(json!([{
                        "details": {"id": BOB, "name": "Bob", "links": []},
                        "counts": {"followers": 1, "following": 1}
                    }]))
                }),
            )
            .route(
                "/v1/search",
                get(|| async {
                    Json(json!({
                        "items": [
                            {
                                "id": "c-upper",
                                "uri": "http://www.open.spotify.com/track/AbCdEf",
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Case Upper",
                                "site": "open.spotify.com",
                                "artists": ["Artist A"]
                            },
                            {
                                "id": "c-lower",
                                "uri": "https://open.spotify.com/track/abcdef",
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Case Lower",
                                "site": "open.spotify.com",
                                "artists": ["Artist B"]
                            },
                            {
                                "id": "c-unparsed-match",
                                "uri": "HTTP://Example.COM/Track/XyZ",
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Right Case Unparsed",
                                "site": "example.com",
                                "artists": ["Artist C"]
                            },
                            {
                                "id": "c-unparsed-mismatch",
                                "uri": "HTTP://Example.COM/Track/xyz",
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Wrong Case Unparsed",
                                "site": "example.com",
                                "artists": ["Artist C"]
                            }
                        ]
                    }))
                }),
            );

        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(l, mock).await.unwrap() });
        let base = format!("http://127.0.0.1:{port}");

        let disc = Arc::new(pm_pubky::Discovery::new(
            pm_pubky::PinakesClient::new(&pm_pubky::PmPubkyConfig {
                pinakes_base: base.clone(),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
            pm_pubky::NexusClient::new(&pm_pubky::PmPubkyConfig {
                nexus_base: format!("{base}/nexus"),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
        ));

        let dir = tempfile::tempdir().unwrap();
        let music_dir = dir.path().join("data/music");
        std::fs::create_dir_all(&music_dir).unwrap();
        std::fs::write(
            music_dir.join("songs.json"),
            serde_json::to_vec(&vec![
                json!({
                    "id": 10,
                    "file": "10-upper.flac",
                    "title": "Case Upper",
                    "artists": ["Artist A"],
                    "album": "Album A",
                    "album_artist": "Artist A",
                    "year": 2024,
                    "container": "flac",
                    "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                    "bytes": 1234,
                    "canonical": "https://open.spotify.com/track/AbCdEf"
                }),
                json!({
                    "id": 11,
                    "file": "11-lower.flac",
                    "title": "Case Lower",
                    "artists": ["Artist B"],
                    "album": "Album B",
                    "album_artist": "Artist B",
                    "year": 2024,
                    "container": "flac",
                    "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                    "bytes": 1234,
                    "canonical": "https://open.spotify.com/track/abcdef"
                }),
                json!({
                    "id": 12,
                    "file": "12-unparsed.flac",
                    "title": "Unparsed Mixed",
                    "artists": ["Artist C"],
                    "album": "Album C",
                    "album_artist": "Artist C",
                    "year": 2024,
                    "container": "flac",
                    "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                    "bytes": 1234,
                    "canonical": "https://example.com/Track/XyZ"
                }),
                json!({
                    "id": 13,
                    "file": "13-unparsed-http.flac",
                    "title": "Unparsed HTTP",
                    "artists": ["Artist D"],
                    "album": "Album D",
                    "album_artist": "Artist D",
                    "year": 2024,
                    "container": "flac",
                    "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                    "bytes": 1234,
                    "canonical": "http://example.com/Track/XyZ"
                }),
            ])
            .unwrap(),
        )
        .unwrap();

        let p = Phone::new(Config {
            dir: dir.path().join("data"),
            cache: dir.path().join("cache"),
            version: "0".into(),
            pubky: Some(ME.into()),
            tidal: TidalConf {
                auth_base: "http://127.0.0.1:9".into(),
                login_base: "http://127.0.0.1:9".into(),
                v1_base: "http://127.0.0.1:9".into(),
                browser: None,
                device: None,
            },
        })
        .unwrap();

        data::TEST_DISCOVERY
            .scope(disc, async {
                let (status, pg) = read_json(profile(State(p.clone()), Path(BOB.into())).await).await;
                assert_eq!(status, StatusCode::OK, "{pg}");
                let tagged = pg["tagged"].as_array().expect("tagged array");
                assert_eq!(tagged.len(), 4, "{pg}");
                assert_eq!(tagged[0]["track_id"], 10, "{pg}");
                assert_eq!(tagged[1]["track_id"], 11, "{pg}");
                assert_eq!(tagged[2]["track_id"], 13, "{pg}");
                assert!(
                    tagged[3]["track_id"].is_null(),
                    "case-mismatched unparsed URL must not match local song: {}",
                    tagged[3]
                );
            })
            .await;

        let saved = super::save_collection_items(
            &p,
            "Case Mix".into(),
            None,
            None,
            None,
            vec![
                pm_pubky::PlaylistItem::new(
                    &pm_model::MusicUri::parse("https://open.spotify.com/track/AbCdEf").unwrap(),
                ),
                pm_pubky::PlaylistItem::new(
                    &pm_model::MusicUri::parse("https://open.spotify.com/track/abcdef").unwrap(),
                ),
                pm_pubky::PlaylistItem::new(
                    &pm_model::MusicUri::parse("https://open.spotify.com/track/aBcDeF").unwrap(),
                ),
            ],
        )
        .unwrap();
        let col_id = saved["summary"]["id"].as_str().unwrap().to_string();
        let (st, detail) = read_json(super::get(State(p), Path(col_id)).await).await;
        assert_eq!(st, StatusCode::OK, "{detail}");
        let tracks = detail["tracks"].as_array().expect("tracks");
        assert_eq!(tracks[0]["id"], 10, "{detail}");
        assert_eq!(tracks[1]["id"], 11, "{detail}");
        assert!(
            tracks[2].is_null(),
            "case-mismatched Spotify ID must not adopt local track: {detail}"
        );
    }

    async fn spawn_new_collections_home_env(
        alice: String,
        me: String,
    ) -> (
        tempfile::TempDir,
        Arc<Phone>,
        Arc<pm_pubky::Discovery>,
        Arc<std::sync::atomic::AtomicUsize>,
        tokio::task::JoinHandle<()>,
    ) {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let hits = Arc::new(AtomicUsize::new(0));
        let hits_c = hits.clone();
        let alice_c = alice.clone();
        let alice_u = alice.clone();
        let col_id = pm_pubky::ids::timestamp_id(1_790_000_000_000_000);
        let mock = Router::new()
            .route(
                "/nexus/v0/stream/posts",
                get(move |Query(q): Query<HashMap<String, String>>| {
                    let hits = hits_c.clone();
                    let alice = alice_c.clone();
                    let col_id = col_id.clone();
                    async move {
                        let skip: u32 = q.get("skip").and_then(|s| s.parse().ok()).unwrap_or(0);
                        if skip > 0 {
                            return Json(json!([]));
                        }
                        let n = hits.fetch_add(1, Ordering::SeqCst);
                        let content = json!({
                            "name": format!("Fresh v{n}"),
                            "items": [{ "uri": "https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111" }]
                        })
                        .to_string();
                        Json(json!([{
                            "details": {
                                "id": col_id,
                                "author": alice,
                                "uri": format!("pubky://{alice}/pub/social/v1/posts/{col_id}"),
                                "content": content,
                                "indexed_at": 1_790_000_000_000i64
                            }
                        }]))
                    }
                }),
            )
            .route(
                "/nexus/v0/stream/users/by_ids",
                post(move |Json(body): Json<Value>| {
                    let alice = alice_u.clone();
                    async move {
                        let ids = body["user_ids"].as_array().cloned().unwrap_or_default();
                        let out: Vec<Value> = ids
                            .into_iter()
                            .filter_map(|v| v.as_str().map(str::to_string))
                            .filter(|id| id == &alice)
                            .map(|id| {
                                json!({
                                    "details": { "id": id, "name": "Alice", "links": [] },
                                    "relationship": { "following": false, "followed_by": false },
                                    "counts": { "followers": 1, "following": 0 }
                                })
                            })
                            .collect();
                        Json(json!(out))
                    }
                }),
            )
            .route(
                "/v1/resources/lookup",
                post(|| async { Json(json!([])) }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            axum::serve(listener, mock).await.unwrap();
        });
        let base = format!("http://{addr}");
        let disc = Arc::new(pm_pubky::Discovery::new(
            pm_pubky::PinakesClient::new(&pm_pubky::PmPubkyConfig {
                pinakes_base: base.clone(),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
            pm_pubky::NexusClient::new(&pm_pubky::PmPubkyConfig {
                nexus_base: format!("{base}/nexus"),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
        ));
        let dir = tempfile::tempdir().unwrap();
        let p = Phone::new(Config {
            dir: dir.path().join("data"),
            cache: dir.path().join("cache"),
            version: "0".into(),
            pubky: Some(me),
            tidal: TidalConf {
                auth_base: "http://127.0.0.1:9".into(),
                login_base: "http://127.0.0.1:9".into(),
                v1_base: "http://127.0.0.1:9".into(),
                browser: None,
                device: None,
            },
        })
        .unwrap();
        (dir, p, disc, hits, task)
    }

    #[tokio::test]
    async fn public_collection_item_edits_clear_home_new_collections_cache() {
        use std::sync::atomic::Ordering;

        let alice = pubky::Keypair::random().public_key().z32();
        let me = pubky::Keypair::random().public_key().z32();
        let (_dir, p, disc, hits, srv) = spawn_new_collections_home_env(alice, me.clone()).await;
        let dir2 = tempfile::tempdir().unwrap();
        let p2 = Phone::new(Config {
            dir: dir2.path().join("data"),
            cache: dir2.path().join("cache"),
            version: "0".into(),
            pubky: Some(me),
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
        let pub_saved = super::save_collection_items(
            &p,
            "Public Mix".into(),
            None,
            None,
            None,
            vec![pm_pubky::PlaylistItem::new(
                &pm_model::MusicUri::parse(u1).unwrap(),
            )],
        )
        .unwrap();
        let pub_id = pub_saved["summary"]["id"].as_str().unwrap().to_string();
        data::change(&p, |l| {
            l.playlists.get_mut(&pub_id).unwrap().visibility = "public".into();
        })
        .unwrap();

        let priv_saved = super::save_collection_items(
            &p,
            "Private Mix".into(),
            None,
            None,
            None,
            vec![pm_pubky::PlaylistItem::new(
                &pm_model::MusicUri::parse(u1).unwrap(),
            )],
        )
        .unwrap();
        let priv_id = priv_saved["summary"]["id"].as_str().unwrap().to_string();

        data::TEST_DISCOVERY
            .scope(disc, async {
                let read_home_for = |phone: Arc<Phone>| async move {
                    read_json(
                        super::super::home::section(
                            State(phone),
                            Path("new-collections".into()),
                            Query(super::super::home::HomeQuery::default()),
                        )
                        .await,
                    )
                    .await
                };
                let read_home = || read_home_for(p.clone());

                let (st0, v0) = read_home().await;
                assert_eq!(st0, StatusCode::OK, "{v0}");
                assert_eq!(v0["collections"][0]["name"], "Fresh v0", "{v0}");
                assert_eq!(hits.load(Ordering::SeqCst), 1);

                // Populate second Phone instance's cache independently.
                let (st_p2, v_p2) = read_home_for(p2.clone()).await;
                assert_eq!(st_p2, StatusCode::OK, "{v_p2}");
                assert_eq!(v_p2["collections"][0]["name"], "Fresh v1", "{v_p2}");
                assert_eq!(hits.load(Ordering::SeqCst), 2);

                // Repeat read serves the cached response.
                let (_, v0_cached) = read_home().await;
                assert_eq!(v0_cached["collections"][0]["name"], "Fresh v0");
                assert_eq!(hits.load(Ordering::SeqCst), 2);

                // Private collection edit must leave the cached Home view intact.
                let (st_priv, _) = read_json(
                    super::add_items(
                        State(p.clone()),
                        Path(priv_id),
                        Json(super::AddItems {
                            uris: vec![u2.into()],
                            track_ids: vec![],
                            sources: Vec::new(),
                        }),
                    )
                    .await,
                )
                .await;
                assert_eq!(st_priv, StatusCode::OK);
                let (_, v0_after_priv) = read_home().await;
                assert_eq!(v0_after_priv["collections"][0]["name"], "Fresh v0");
                assert_eq!(hits.load(Ordering::SeqCst), 2);

                // Public add_items clears p's cache and refreshes /v1/home/new-collections without evicting p2.
                let (st_add, _) = read_json(
                    super::add_items(
                        State(p.clone()),
                        Path(pub_id.clone()),
                        Json(super::AddItems {
                            uris: vec![u2.into()],
                            track_ids: vec![],
                            sources: Vec::new(),
                        }),
                    )
                    .await,
                )
                .await;
                assert_eq!(st_add, StatusCode::OK);
                let (_, v1) = read_home().await;
                assert_eq!(v1["collections"][0]["name"], "Fresh v2", "{v1}");
                assert_eq!(hits.load(Ordering::SeqCst), 3);
                let (_, v_p2_still_cached) = read_home_for(p2.clone()).await;
                assert_eq!(v_p2_still_cached["collections"][0]["name"], "Fresh v1");
                assert_eq!(
                    hits.load(Ordering::SeqCst),
                    3,
                    "mutating p must not evict p2's home cache"
                );

                // Public remove_item clears cache and refreshes /v1/home/new-collections.
                let (st_rm, _) =
                    read_json(super::remove_item(State(p.clone()), Path((pub_id.clone(), 1))).await).await;
                assert_eq!(st_rm, StatusCode::OK);
                let (_, v2) = read_home().await;
                assert_eq!(v2["collections"][0]["name"], "Fresh v3", "{v2}");
                assert_eq!(hits.load(Ordering::SeqCst), 4);

                // Public restore_items clears cache and refreshes /v1/home/new-collections.
                let (st_rst, _) = read_json(
                    super::restore_items(
                        State(p.clone()),
                        Path(pub_id),
                        Json(super::RestoreItems {
                            op_id: Some("rst-home-1".into()),
                            items: vec![pm_pubky::collections_util::RestoreItemSpec {
                                index: 1,
                                uri: u2.into(),
                                added_at: None,
                                source: None,
                                after_copies: None,
                            }],
                            local: vec![],
                        }),
                    )
                    .await,
                )
                .await;
                assert_eq!(st_rst, StatusCode::OK);
                let (_, v3) = read_home().await;
                assert_eq!(v3["collections"][0]["name"], "Fresh v4", "{v3}");
                assert_eq!(hits.load(Ordering::SeqCst), 5);
            })
            .await;

        srv.abort();
    }

    #[tokio::test]
    async fn phone_follow_and_unfollow_refresh_cached_home_new_collections() {
        use std::sync::atomic::Ordering;

        let alice = pubky::Keypair::random().public_key().z32();
        let me = pubky::Keypair::random().public_key().z32();
        let (_dir, p, disc, hits, srv) = spawn_new_collections_home_env(alice.clone(), me).await;

        data::TEST_DISCOVERY
            .scope(disc, async {
                let read_home = || {
                    let p = p.clone();
                    async move {
                        read_json(
                            super::super::home::section(
                                State(p),
                                Path("new-collections".into()),
                                Query(super::super::home::HomeQuery::default()),
                            )
                            .await,
                        )
                        .await
                    }
                };

                let (st0, v0) = read_home().await;
                assert_eq!(st0, StatusCode::OK, "{v0}");
                assert_eq!(v0["collections"][0]["owner"]["following"], false, "{v0}");
                assert_eq!(hits.load(Ordering::SeqCst), 1);

                let (_, v0_cached) = read_home().await;
                assert_eq!(v0_cached["collections"][0]["owner"]["following"], false);
                assert_eq!(hits.load(Ordering::SeqCst), 1);

                let (st_fol, fol_v) =
                    read_json(super::follow(State(p.clone()), Path(alice.clone())).await).await;
                assert_eq!(st_fol, StatusCode::OK, "{fol_v}");
                assert_eq!(fol_v["following"], true);

                let (_, v1) = read_home().await;
                assert_eq!(
                    hits.load(Ordering::SeqCst),
                    2,
                    "follow must clear cached Home view"
                );
                assert_eq!(v1["collections"][0]["owner"]["following"], true, "{v1}");

                let (st_unfol, unfol_v) =
                    read_json(super::unfollow(State(p.clone()), Path(alice)).await).await;
                assert_eq!(st_unfol, StatusCode::OK, "{unfol_v}");
                assert_eq!(unfol_v["following"], false);

                let (_, v2) = read_home().await;
                assert_eq!(
                    hits.load(Ordering::SeqCst),
                    3,
                    "unfollow must clear cached Home view"
                );
                assert_eq!(v2["collections"][0]["owner"]["following"], false, "{v2}");
            })
            .await;

        srv.abort();
    }
}
