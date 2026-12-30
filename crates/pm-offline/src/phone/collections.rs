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

fn collection_covers(
    p: &Phone,
    local: super::song_ids::LocalSnapshot<'_>,
    items: &[PlaylistItem],
    local_sources: &std::collections::BTreeMap<String, String>,
    song_map: &HashMap<String, &songs::Song>,
    svc_meta: Option<&HashMap<String, SvcTrackMeta>>,
) -> Vec<String> {
    let order = super::visible_play_order(p, super::stored_play_order(p.store.as_ref()));
    let active = p.active_sources();
    let mut covers = Vec::new();
    for it in items.iter().take(60) {
        let cover = song_map
            .get(&it.uri)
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
    song_map: &HashMap<String, &songs::Song>,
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
    let by_url: HashMap<String, &songs::Song> = all
        .iter()
        .filter_map(|s| s.canonical.as_ref().map(|u| (u.clone(), s)))
        .collect();
    let local_res = data::load(p);
    let local_snap = super::song_ids::LocalSnapshot::from_result(&local_res);
    let order = super::visible_play_order(p, super::stored_play_order(p.store.as_ref()));
    let active = p.active_sources();
    let summary = summary_json(p, local_snap, col, &by_url, Some(svc_meta));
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
    let by_url: HashMap<String, &songs::Song> = all
        .iter()
        .filter_map(|s| s.canonical.as_ref().map(|u| (u.clone(), s)))
        .collect();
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
    p.data_soon();
    Json(detail_json(&p, &updated.expect("updated"))).into_response()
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

async fn resolve_uri_isrcs_pair(
    p: Arc<Phone>,
    uri: String,
    pin_uri: Option<String>,
    allow_pinakes: bool,
) -> (String, Vec<String>) {
    let mut isrcs =
        super::song_ids::resolve_uri_isrcs(&p, &uri, allow_pinakes, std::time::Duration::from_secs(3)).await;
    if isrcs.is_empty() {
        if let Some(pu) = pin_uri.as_deref() {
            isrcs =
                super::song_ids::resolve_uri_isrcs(&p, pu, allow_pinakes, std::time::Duration::from_secs(2))
                    .await;
        }
    }
    (uri, isrcs)
}

async fn search_isrc_pair(
    p: Arc<Phone>,
    local: super::song_ids::OwnedLocalSnapshot,
    isrc: String,
    svc_is_qobuz: bool,
    rec: Option<String>,
    timeout: std::time::Duration,
) -> ((String, bool), Option<IsrcSearchOutcome>) {
    let mb_deadline = tokio::time::Instant::now() + timeout.min(std::time::Duration::from_secs(2));
    if !p.isrc_cache.is_ambiguous_isrc_in(local.as_ref(), &isrc) {
        super::song_ids::ensure_isrc_recs_until(&p, local.as_ref(), &isrc, mb_deadline).await;
    }
    if !p
        .isrc_cache
        .can_search_isrc_on_network(local.as_ref(), &isrc, rec.as_deref())
    {
        return ((isrc, svc_is_qobuz), None);
    }
    let outcome = if svc_is_qobuz {
        super::song_ids::search_qobuz_by_isrc(&p, &isrc, timeout).await
    } else {
        super::song_ids::search_tidal_by_isrc(&p, &isrc, timeout).await
    };
    ((isrc, svc_is_qobuz), Some(outcome))
}

fn schedule_isrc_searches(
    p: &Arc<Phone>,
    local: super::song_ids::OwnedLocalSnapshot,
    unfinished: Vec<(String, bool, Option<String>)>,
) -> bool {
    use futures_util::StreamExt;
    const BG_SEARCH_LIMIT: usize = 16;
    const BG_SEARCH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(8);

    let mut work: Vec<(String, bool, Option<String>)> = Vec::new();
    let mut seen: std::collections::HashSet<(String, bool)> = std::collections::HashSet::new();
    let mut any_inflight = false;

    for (raw_i, svc_is_qobuz, rec) in unfinished {
        let Some(norm_i) = pm_pubky::song_identity::validated_isrc(&raw_i) else {
            continue;
        };
        let svc = if svc_is_qobuz { "qobuz" } else { "tidal" };
        if !p.is_source_active(svc)
            || !p
                .isrc_cache
                .can_search_isrc_on_network(local.as_ref(), &norm_i, rec.as_deref())
            || p.isrc_cache
                .cached_service_hit_for_song(local.as_ref(), &norm_i, svc, rec.as_deref())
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
        let local_ref = &local;
        futures_util::stream::iter(work)
            .for_each_concurrent(4, |(isrc, svc_is_qobuz, rec)| async move {
                let svc = if svc_is_qobuz { "qobuz" } else { "tidal" };
                let out = search_isrc_pair(
                    p_ref.clone(),
                    local_ref.clone(),
                    isrc.clone(),
                    svc_is_qobuz,
                    rec,
                    BG_SEARCH_TIMEOUT,
                )
                .await
                .1;
                let ok = !matches!(out, Some(IsrcSearchOutcome::Unfinished));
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
    initial_local: super::song_ids::OwnedLocalSnapshot,
) -> Value {
    use futures_util::StreamExt;
    const PLAY_FROM_BUDGET: std::time::Duration = std::time::Duration::from_secs(4);
    const MAX_ISRC_LOOKUPS: usize = 16;

    let deadline = tokio::time::Instant::now() + PLAY_FROM_BUDGET;
    let active = p.active_sources();
    let stored = super::visible_play_order(p, super::stored_play_order(p.store.as_ref()));
    let mut full_order = vec!["library".to_string()];
    for o in &stored {
        if !full_order.contains(o) {
            full_order.push(o.clone());
        }
    }
    let hyd_budget = deadline
        .saturating_duration_since(tokio::time::Instant::now())
        .min(std::time::Duration::from_secs(2));
    let svc_meta = hydrate_service_tracks_bounded(p, items, local_sources, 50, hyd_budget).await;
    let all_songs = p.songs.list();
    let mut pending = super::song_ids::schedule_song_probes(p, all_songs.clone());
    let mut l = initial_local;

    let mut matched_songs: Vec<Option<super::songs::Song>> = Vec::with_capacity(items.len());
    let mut item_recordings: Vec<Option<String>> = Vec::with_capacity(items.len());
    let mut to_resolve: Vec<(String, Option<String>)> = Vec::new();
    let mut resolve_seen: std::collections::HashSet<(String, Option<String>)> =
        std::collections::HashSet::new();
    let mut deferred_uris: Vec<String> = Vec::new();

    for it in items {
        let item_keys = super::song_ids::keys_for_uri(p, l.as_ref(), &it.uri, None);
        item_recordings.push(item_keys.recording.clone());
        let matched_song = all_songs
            .iter()
            .find(|s| super::song_ids::local_song_matches_uri(p, l.as_ref(), s, &it.uri))
            .cloned();
        if matched_song.is_none() {
            let item_svc = item_service_track(p, it, local_sources).map(|(svc, _, _)| svc);
            let need_q = active.qobuz && item_svc != Some("qobuz");
            let need_t = active.tidal && item_svc != Some("tidal");
            let is_direct_isrc = matches!(
                pm_model::ids::MusicUri::parse(it.uri.trim()),
                Ok(pm_model::ids::MusicUri::Isrc { .. })
            );
            let is_rec = matches!(
                pm_model::ids::MusicUri::parse(it.uri.trim()),
                Ok(pm_model::ids::MusicUri::Recording { .. })
            );
            let has_cached_isrcs = is_direct_isrc
                || if is_rec {
                    p.isrc_cache.has_full_recording_isrcs(&it.uri)
                        && !p.isrc_cache.isrcs_for_recording(&it.uri).is_empty()
                } else {
                    p.isrc_cache.isrc_of(&it.uri).is_some()
                };
            let pin_uri = it.source.as_ref().and_then(|s| s.uri.clone());
            if (need_q || need_t)
                && !has_cached_isrcs
                && !p.isrc_cache.is_no_isrc_checked(&it.uri)
                && resolve_seen.insert((it.uri.clone(), pin_uri.clone()))
            {
                if to_resolve.len() < MAX_ISRC_LOOKUPS {
                    to_resolve.push((it.uri.clone(), pin_uri));
                } else {
                    deferred_uris.push(it.uri.clone());
                }
            }
        }
        matched_songs.push(matched_song);
    }

    let mut resolved_isrc_map: HashMap<String, Vec<String>> = HashMap::new();
    let rem_resolve = deadline.saturating_duration_since(tokio::time::Instant::now());
    let did_resolve_await = !to_resolve.is_empty() && !rem_resolve.is_zero();
    if did_resolve_await {
        if let Ok(results) = tokio::time::timeout(rem_resolve, async {
            futures_util::stream::iter(to_resolve.clone())
                .map(|(uri, pin_uri)| resolve_uri_isrcs_pair(p.clone(), uri, pin_uri, allow_pinakes))
                .buffer_unordered(6)
                .collect::<Vec<_>>()
                .await
        })
        .await
        {
            for (u, res) in results {
                let entry = resolved_isrc_map.entry(u).or_default();
                for i in res {
                    if !entry.contains(&i) {
                        entry.push(i);
                    }
                }
            }
        }
        for (u, _) in to_resolve {
            let found_any = resolved_isrc_map.get(&u).is_some_and(|v| !v.is_empty())
                || p.isrc_cache.isrc_of(&u).is_some()
                || !p.isrc_cache.isrcs_for_recording(&u).is_empty();
            if !found_any && !p.isrc_cache.is_no_isrc_checked(&u) {
                deferred_uris.push(u);
            }
        }
    } else {
        deferred_uris.extend(to_resolve.into_iter().map(|(u, _)| u));
    }

    let mut isrc_svc_cache: HashMap<(String, bool), Option<(String, pm_model::SourceMeta)>> = HashMap::new();
    let mut search_pairs: Vec<(String, bool, Option<String>)> = Vec::new();
    let mut search_seen: std::collections::HashSet<(String, bool)> = std::collections::HashSet::new();
    let mut unfinished_searches: Vec<(String, bool, Option<String>)> = Vec::new();
    let mut item_isrcs: Vec<Vec<String>> = Vec::with_capacity(items.len());
    let make_item_id = |it: &PlaylistItem, rec: &Option<String>, isrcs: &[String]| {
        let pinned_track = item_service_track(p, it, local_sources)
            .and_then(|(svc, kind, sid)| (kind == "track").then(|| (svc, sid, item_service_url(p, it, svc))));
        super::song_ids::SongIdentity {
            recording: rec.clone(),
            isrcs: isrcs.to_vec(),
            uris: vec![it.uri.clone()],
            pinned_track,
            ..Default::default()
        }
    };
    for (idx, it) in items.iter().enumerate() {
        let mut isrcs = resolved_isrc_map.get(&it.uri).cloned().unwrap_or_default();
        if isrcs.is_empty() {
            if let Ok(pm_model::ids::MusicUri::Recording { .. }) =
                pm_model::ids::MusicUri::parse(it.uri.trim())
            {
                isrcs = p.isrc_cache.isrcs_for_recording(&it.uri);
            } else if let Some(i) = p.isrc_cache.isrc_of(&it.uri) {
                isrcs = vec![i];
            }
        }
        if isrcs.is_empty() {
            if let Some(pin_uri) = it.source.as_ref().and_then(|s| s.uri.as_deref()) {
                if super::song_ids::uri_compatible_with_recording(
                    p,
                    l.as_ref(),
                    pin_uri,
                    item_recordings[idx].as_deref(),
                ) {
                    if let Some(i) = p.isrc_cache.isrc_of(pin_uri) {
                        isrcs = vec![i];
                    }
                }
            }
        }
        if matched_songs[idx].is_none() {
            let item_id = make_item_id(it, &item_recordings[idx], &isrcs);
            let cached_res = super::song_ids::resolve_song_cached(p, l.as_ref(), &item_id, &stored, active);
            let rec = item_recordings[idx].as_deref();
            for i in cached_res.isrcs.iter().take(3) {
                for svc_name in &stored {
                    let target: Option<bool> = match svc_name.as_str() {
                        "qobuz"
                            if active.qobuz
                                && !cached_res
                                    .sources
                                    .iter()
                                    .any(|s| s.service == "qobuz" && s.available) =>
                        {
                            Some(true)
                        }
                        "tidal"
                            if active.tidal
                                && !cached_res
                                    .sources
                                    .iter()
                                    .any(|s| s.service == "tidal" && s.available) =>
                        {
                            Some(false)
                        }
                        _ => None,
                    };
                    if let Some(t_qobuz) = target {
                        if !p.isrc_cache.can_search_isrc_on_network(l.as_ref(), i, rec) {
                            continue;
                        }
                        if search_seen.insert((i.clone(), t_qobuz)) {
                            if p.isrc_cache.is_isrc_search_empty(i, svc_name) {
                                isrc_svc_cache.insert((i.clone(), t_qobuz), None);
                            } else if p.isrc_cache.is_isrc_search_inflight(i, svc_name) {
                                unfinished_searches.push((i.clone(), t_qobuz, item_recordings[idx].clone()));
                            } else if p.isrc_cache.is_isrc_search_in_cooldown(i, svc_name) {
                                isrc_svc_cache.insert((i.clone(), t_qobuz), None);
                            } else if search_pairs.len() < MAX_ISRC_LOOKUPS {
                                search_pairs.push((i.clone(), t_qobuz, item_recordings[idx].clone()));
                            } else {
                                unfinished_searches.push((i.clone(), t_qobuz, item_recordings[idx].clone()));
                            }
                        }
                    }
                }
            }
        }
        item_isrcs.push(isrcs);
    }

    let rem_search = deadline.saturating_duration_since(tokio::time::Instant::now());
    if !search_pairs.is_empty() && !rem_search.is_zero() {
        type CompletedMap = std::sync::Mutex<HashMap<(String, bool), Option<IsrcSearchOutcome>>>;
        let completed: Arc<CompletedMap> = Arc::new(std::sync::Mutex::new(HashMap::new()));
        let per_call_timeout = std::time::Duration::from_secs(3);
        let l_clone = l.clone();
        let _ = tokio::time::timeout(rem_search, async {
            let completed_ref = &completed;
            let l_ref = &l_clone;
            futures_util::stream::iter(search_pairs.clone())
                .map(|(isrc, svc_is_qobuz, rec)| {
                    search_isrc_pair(
                        p.clone(),
                        l_ref.clone(),
                        isrc,
                        svc_is_qobuz,
                        rec,
                        per_call_timeout,
                    )
                })
                .buffer_unordered(6)
                .for_each(|(k, v)| async move {
                    completed_ref
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .insert(k, v);
                })
                .await;
        })
        .await;
        let fresh_l = super::song_ids::OwnedLocalSnapshot::from_result(data::load(p));
        if matches!(l, super::song_ids::OwnedLocalSnapshot::Ready(_)) {
            l = fresh_l;
        }
        // Recompute derived identities and local song matches after awaiting so a singleton ISRC
        // transitioning to `[A, B]` or an unreadable `data.json` never keeps pre-await identity.
        for (idx, it) in items.iter().enumerate() {
            item_recordings[idx] = super::song_ids::keys_for_uri(p, l.as_ref(), &it.uri, None).recording;
            matched_songs[idx] = all_songs
                .iter()
                .find(|s| super::song_ids::local_song_matches_uri(p, l.as_ref(), s, &it.uri))
                .cloned();
            let mut fresh_isrcs = resolved_isrc_map.get(&it.uri).cloned().unwrap_or_default();
            if fresh_isrcs.is_empty() {
                if let Ok(pm_model::ids::MusicUri::Recording { .. }) =
                    pm_model::MusicUri::parse(it.uri.trim())
                {
                    fresh_isrcs = p.isrc_cache.isrcs_for_recording(&it.uri);
                } else if let Some(i) = p.isrc_cache.isrc_of(&it.uri) {
                    fresh_isrcs = vec![i];
                }
            }
            if fresh_isrcs.is_empty() {
                if let Some(pin_uri) = it.source.as_ref().and_then(|s| s.uri.as_deref()) {
                    if super::song_ids::uri_compatible_with_recording(
                        p,
                        l.as_ref(),
                        pin_uri,
                        item_recordings[idx].as_deref(),
                    ) {
                        if let Some(i) = p.isrc_cache.isrc_of(pin_uri) {
                            fresh_isrcs = vec![i];
                        }
                    }
                }
            }
            item_isrcs[idx] = fresh_isrcs;
        }
        let mut map = completed.lock().unwrap_or_else(|e| e.into_inner());
        for (isrc, svc_is_qobuz, _) in search_pairs {
            let fresh_rec = items
                .iter()
                .enumerate()
                .filter(|(idx, _)| item_isrcs[*idx].iter().any(|i| i == &isrc))
                .find_map(|(idx, _)| item_recordings[idx].clone());
            let pair = (isrc, svc_is_qobuz);
            match map.remove(&pair) {
                Some(Some(IsrcSearchOutcome::Found(sid, sm))) => {
                    if p.isrc_cache
                        .can_search_isrc_on_network(l.as_ref(), &pair.0, fresh_rec.as_deref())
                    {
                        isrc_svc_cache.insert(pair, Some((sid, *sm)));
                    }
                }
                Some(Some(IsrcSearchOutcome::Empty)) => {
                    if p.isrc_cache
                        .can_search_isrc_on_network(l.as_ref(), &pair.0, fresh_rec.as_deref())
                    {
                        isrc_svc_cache.insert(pair, None);
                    }
                }
                Some(None) => {}
                Some(Some(IsrcSearchOutcome::Unfinished)) | None => {
                    unfinished_searches.push((pair.0, pair.1, fresh_rec));
                }
            }
        }
    } else {
        if did_resolve_await {
            let fresh_l = super::song_ids::OwnedLocalSnapshot::from_result(data::load(p));
            if matches!(l, super::song_ids::OwnedLocalSnapshot::Ready(_)) {
                l = fresh_l;
            }
            for (idx, it) in items.iter().enumerate() {
                item_recordings[idx] = super::song_ids::keys_for_uri(p, l.as_ref(), &it.uri, None).recording;
                matched_songs[idx] = all_songs
                    .iter()
                    .find(|s| super::song_ids::local_song_matches_uri(p, l.as_ref(), s, &it.uri))
                    .cloned();
            }
        }
        unfinished_searches.extend(search_pairs);
    }

    if super::song_ids::schedule_links(p, deferred_uris, allow_pinakes) {
        pending = true;
    }
    if schedule_isrc_searches(p, l.clone(), unfinished_searches) {
        pending = true;
    }

    // Refresh active sources after async hydration/ISRC waits so a source switched off
    // mid-request is never returned as playable in `sources` or `plays_from`.
    let active = p.active_sources();

    let mut out = Vec::with_capacity(items.len());
    for (index, it) in items.iter().enumerate() {
        let matched_song = matched_songs[index].as_ref();
        let item_id = make_item_id(it, &item_recordings[index], &item_isrcs[index]);
        let resolved = super::song_ids::resolve_song_cached(p, l.as_ref(), &item_id, &stored, active);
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
        for sm in resolved.sources {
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

        let rec = item_recordings[index].as_deref();
        for target_svc in &stored {
            if target_svc == "qobuz"
                && active.qobuz
                && !sources.iter().any(|s| s.service == "qobuz" && s.available)
            {
                if let Some(sm) = item_isrcs[index].iter().take(3).find_map(|isrc| {
                    p.isrc_cache
                        .can_search_isrc_on_network(l.as_ref(), isrc, rec)
                        .then(|| {
                            isrc_svc_cache
                                .get(&(isrc.clone(), true))
                                .and_then(|v| v.as_ref())
                                .map(|(_, sm)| sm.clone())
                        })
                        .flatten()
                }) {
                    super::song_ids::merge_source_meta(&mut sources, sm);
                }
            } else if target_svc == "tidal"
                && active.tidal
                && !sources.iter().any(|s| s.service == "tidal" && s.available)
            {
                if let Some(sm) = item_isrcs[index].iter().take(3).find_map(|isrc| {
                    p.isrc_cache
                        .can_search_isrc_on_network(l.as_ref(), isrc, rec)
                        .then(|| {
                            isrc_svc_cache
                                .get(&(isrc.clone(), false))
                                .and_then(|v| v.as_ref())
                                .map(|(_, sm)| sm.clone())
                        })
                        .flatten()
                }) {
                    super::song_ids::merge_source_meta(&mut sources, sm);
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
            } else {
                let checked_empty = |is_q: bool| {
                    !item_isrcs[index].is_empty()
                        && item_isrcs[index]
                            .iter()
                            .take(3)
                            .all(|isrc| matches!(isrc_svc_cache.get(&(isrc.clone(), is_q)), Some(None)))
                };
                let searched_tidal = active.tidal && checked_empty(false);
                let searched_qobuz = active.qobuz && checked_empty(true);
                if searched_tidal || searched_qobuz {
                    super::song_ids::not_found_on_services_reason(searched_tidal, searched_qobuz)
                } else {
                    "No connected source has this song".to_string()
                }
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
    Json(
        play_from_resolved(
            &p,
            &col.playlist.items,
            &col.local_sources,
            false,
            super::song_ids::OwnedLocalSnapshot::Ready(Arc::new(l)),
        )
        .await,
    )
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

fn update_not_collection_posts(p: &Phone, updates: &[(String, bool)]) {
    if updates.is_empty() {
        return;
    }
    let Ok(cur) = data::load(p) else {
        return;
    };
    if !updates
        .iter()
        .any(|(link, is_not)| cur.not_collection_posts.contains(link) != *is_not)
    {
        return;
    }
    let _ = data::change(p, |l| {
        for (link, is_not) in updates {
            if *is_not {
                l.not_collection_posts.insert(link.clone());
            } else {
                l.not_collection_posts.remove(link);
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
    let pairs: Vec<(String, String)> = l
        .bookmarks
        .keys()
        .filter_map(|raw| parse_social_post(raw))
        .collect();
    let targets = followed_targets(pairs);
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
    let by_url: HashMap<String, &songs::Song> = all
        .iter()
        .filter_map(|s| s.canonical.as_ref().map(|u| (u.clone(), s)))
        .collect();
    let no_local = std::collections::BTreeMap::new();
    let mut out: Vec<Value> = reads
        .into_iter()
        .filter(|r| !r.not_collection)
        .map(|r| match r.playlist {
            Some(pl) => {
                let local_res = data::load(&p);
                let covers = collection_covers(
                    &p,
                    super::song_ids::LocalSnapshot::from_result(&local_res),
                    &pl.items,
                    &no_local,
                    &by_url,
                    None,
                );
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
    out.sort_by_key(|v| v["unchecked"].as_bool().unwrap_or(false));
    Json(out).into_response()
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
            let by_url: HashMap<String, &songs::Song> = all
                .iter()
                .filter_map(|s| s.canonical.as_ref().map(|u| (u.clone(), s)))
                .collect();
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
    let local_snap = super::song_ids::OwnedLocalSnapshot::from_result(data::load(&p));
    let play_from = play_from_resolved(&p, &pl.items, &no_local, true, local_snap).await;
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
    let local_snap = super::song_ids::OwnedLocalSnapshot::from_result(data::load(&p));
    Json(play_from_resolved(&p, &pl.items, &no_local, true, local_snap).await).into_response()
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
