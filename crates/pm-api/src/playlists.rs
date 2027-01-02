//! Collections (social v1 `collection` posts, ADR 0014): kept locally in the library and pushed to
//! the homeserver by [`crate::sync`]: always under `/priv/` (the draft), and also published under
//! `/pub/` while the collection's switch says public.
//! Items are music URLs (songs, albums, artists) or public Pubky posts; each collection has a
//! `layout` (`list`, `grid`, `visual`). A playlist is a collection of songs.
//!
//! `/v1/collections` and `/v1/playlists` are one resource: the same ids, handlers and answers
//! (`/v1/playlists` stays for the clients and Subsonic, which call them playlists). Playing a
//! collection queues its songs and the library's albums in it; artists, posts and what plays
//! nowhere here are reported in `missing`.

use crate::state::NodeState;
use crate::types::*;
use crate::{ApiError, ApiResult};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::Json;
use pm_library::{Library, MusicPostRow};
use pm_model::text::percent_decode;
use pm_model::{MusicUri, Track, TrackId};
use pm_pubky::schemas::post::TYPE_PLAYLIST;
use pm_pubky::{ItemKind, MusicContent, MusicPost, Playlist, PlaylistItem, Visibility};
use pm_zones::{Insert, ZoneId};
use std::sync::Arc;

pub(crate) fn now_micros() -> i64 {
    pm_pubky::ids::now_micros()
}

/// Store a validated post, keeping `synced_at` of an earlier row only when
/// the content is unchanged.
pub(crate) fn store(
    lib: &Library,
    post: &MusicPost,
    id: &str,
    visibility: Visibility,
) -> Result<(), ApiError> {
    let json = serde_json::to_string(&post.post).expect("post serializes");
    let (created_at, updated_at) = match &post.content {
        MusicContent::Playlist(p) => (p.created_at, p.updated_at),
        other => (other.created_micros(), other.created_micros()),
    };
    lib.upsert_music_post(&MusicPostRow {
        id: id.to_string(),
        kind: post.content.type_name().to_string(),
        visibility: match visibility {
            Visibility::Private => "private".into(),
            Visibility::Public => "public".into(),
        },
        json,
        created_at,
        updated_at,
        synced_at: None,
        deleted: false,
    })?;
    Ok(())
}

fn load(lib: &Library, id: &str) -> Result<(MusicPostRow, Playlist), ApiError> {
    let row = lib
        .get_music_post(id)?
        .filter(|r| r.kind == TYPE_PLAYLIST)
        .ok_or_else(|| ApiError::not_found(format!("no playlist {id}")))?;
    let post: pubky_app_specs::PubkyAppPost = serde_json::from_str(&row.json)
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let music = MusicPost::from_post(post, Some(id))
        .map_err(|e| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("stored playlist {id}: {e}"),
            )
        })?
        .ok_or_else(|| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("stored post {id} is not a music post"),
            )
        })?;
    let playlist = music
        .as_playlist()
        .cloned()
        .ok_or_else(|| ApiError::not_found(format!("no playlist {id}")))?;
    Ok((row, playlist))
}

/// A stored playlist by id.
pub(crate) fn load_playlist(s: &NodeState, id: &str) -> Result<Playlist, ApiError> {
    let lib = s.library.lock().expect("library poisoned");
    Ok(load(&lib, id)?.1)
}

/// A stored playlist by id with the library lock already held.
pub(crate) fn load_playlist_locked(lib: &Library, id: &str) -> Result<Playlist, ApiError> {
    Ok(load(lib, id)?.1)
}

fn summary(row: &MusicPostRow, p: &Playlist) -> PlaylistSummary {
    summary_of(
        &row.id,
        p,
        &row.visibility,
        row.synced_at.is_some_and(|s| s >= row.updated_at),
    )
}

/// A collection's summary: `visibility` is `private` or `public`; `synced` says it is on the
/// homeserver as it is.
pub(crate) fn summary_of(id: &str, p: &Playlist, visibility: &str, synced: bool) -> PlaylistSummary {
    PlaylistSummary {
        id: id.to_string(),
        name: p.name.clone(),
        description: p.description.clone(),
        image: p.image.clone(),
        items: p.items.len(),
        created_at: p.created_at,
        updated_at: p.updated_at,
        visibility: visibility.to_string(),
        synced,
        public_kept: false,
        covers: Vec::new(),
        layout: p.layout.clone().unwrap_or_else(|| "list".into()),
        tracks_only: p.is_tracks_only(),
        already_has: false,
    }
}

/// The library album an album item names, if the library has it.
fn library_album(lib: &Library, uri: &str) -> Option<pm_model::Album> {
    match MusicUri::parse(uri).ok()? {
        MusicUri::Release { mbid } => lib.album_by_release_mbid(mbid).ok().flatten(),
        _ => None,
    }
}

/// Every item with what the node knows about it.
pub(crate) fn entries(lib: &Library, p: &Playlist) -> Vec<CollectionEntry> {
    p.items
        .iter()
        .enumerate()
        .map(|(index, it)| {
            let kind = it.kind();
            let mut e = CollectionEntry {
                index,
                uri: it.uri.clone(),
                kind,
                added_at: it.added_at,
                track: None,
                album: None,
                artist: None,
                post: None,
            };
            match kind {
                Some(ItemKind::Track) => e.track = resolve(lib, it),
                Some(ItemKind::Album) => e.album = library_album(lib, &it.uri),
                Some(ItemKind::Artist) => {
                    if let Ok(MusicUri::Artist { mbid }) = MusicUri::parse(&it.uri) {
                        e.artist = lib.artist_by_mbid(mbid).ok().flatten();
                    }
                }
                Some(ItemKind::Post) => {
                    e.post = crate::shared::parse_post(&it.uri).map(|(user, id)| PostRef { user, id })
                }
                // A web page: the client shows its card (`GET /v1/cards`)
                Some(ItemKind::Link) | None => {}
            }
            e
        })
        .collect()
}

/// The first four distinct album covers among a playlist's songs in the library (its mosaic).
fn covers(lib: &Library, row_id: &str, p: &Playlist) -> Vec<String> {
    covers_with(lib, p, &local_tracks(lib, row_id))
}

/// The mosaic of a collection with these node-only songs after its items.
pub(crate) fn covers_with(lib: &Library, p: &Playlist, local: &[Track]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let albums = p
        .items
        .iter()
        .take(60)
        .filter_map(|it| match it.kind() {
            Some(ItemKind::Album) => library_album(lib, &it.uri).and_then(|a| a.id),
            _ => resolve(lib, it).and_then(|t| t.album.and_then(|a| a.id)),
        })
        .chain(local.iter().filter_map(|t| t.album.as_ref().and_then(|a| a.id)));
    for a in albums {
        let u = format!("/v1/library/albums/{a}/cover");
        if !out.contains(&u) {
            out.push(u);
            if out.len() == 4 {
                break;
            }
        }
    }
    out
}

/// A playlist's songs that are in the library, as track ids in order: its items found in the
/// library, then its node-only songs (a device keeping the playlist offline downloads these).
pub(crate) fn library_track_ids(lib: &Library, id: &str) -> Result<Vec<i64>, ApiError> {
    let (_, p) = load(lib, id)?;
    let mut out: Vec<i64> = p
        .items
        .iter()
        .filter_map(|it| resolve(lib, it))
        .chain(local_tracks(lib, id))
        .filter_map(|t| t.id.map(|i| i.0))
        .collect();
    let mut seen = std::collections::HashSet::new();
    out.retain(|i| seen.insert(*i));
    Ok(out)
}

/// Library tracks as playlist items, and the ids of those without a canonical identity: those
/// stay in the playlist on this node only (constraint 4: never in social data).
pub(crate) fn split_tracks(lib: &Library, ids: &[i64]) -> Result<(Vec<PlaylistItem>, Vec<i64>), ApiError> {
    let mut items = Vec::with_capacity(ids.len());
    let mut local = Vec::new();
    for id in ids {
        let t = lib
            .get_track(TrackId(*id))?
            .ok_or_else(|| ApiError::not_found(format!("no track {id}")))?;
        match t.publishable_uri() {
            Some(u) => items.push(PlaylistItem::new(u)),
            None => local.push(*id),
        }
    }
    Ok((items, local))
}

/// Canonical / `library:track:<id>` URIs of other tracks appearing in any collection that contains
/// `track_id` or `target_uri`.
pub(crate) fn sibling_uris_in_collections(
    lib: &Library,
    track_id: Option<i64>,
    target_uri: Option<&str>,
) -> std::collections::HashSet<String> {
    let mut out = std::collections::HashSet::new();
    let Ok(rows) = lib.list_music_posts(Some(TYPE_PLAYLIST)) else {
        return out;
    };
    let target_norm = target_uri.map(|u| u.trim().to_string());
    for row in rows {
        let Ok((_, p)) = load(lib, &row.id) else {
            continue;
        };
        let l_ids = local_ids(lib, &row.id);
        let has_target = track_id.is_some_and(|tid| l_ids.contains(&tid))
            || target_norm
                .as_deref()
                .is_some_and(|tu| p.items.iter().any(|it| it.uri == tu));
        if !has_target {
            continue;
        }
        for it in &p.items {
            if target_norm.as_deref() != Some(it.uri.as_str()) {
                out.insert(it.uri.clone());
            }
        }
        for lid in l_ids {
            if Some(lid) != track_id {
                if let Ok(Some(t)) = lib.get_track(TrackId(lid)) {
                    if let Some(pu) = t.publishable_uri() {
                        out.insert(pu.to_url());
                    }
                }
                out.insert(format!("track:{lid}"));
            }
        }
    }
    out
}

// ---- songs kept on this node only (mn-infra: Music Assistant could not add an untagged song) ----

fn local_key(id: &str) -> String {
    format!("playlist.local.{id}")
}

fn base_key(id: &str) -> String {
    format!("playlist.base.{id}")
}

/// Edit id of the private version this node last wrote or pulled for `id`.
pub(crate) fn base_id(lib: &Library, id: &str) -> Option<String> {
    lib.get_setting(&base_key(id))
        .ok()
        .flatten()
        .filter(|s| !s.is_empty())
}

pub(crate) fn set_base_id(lib: &Library, id: &str, edit_id: Option<&str>) -> Result<(), ApiError> {
    match edit_id.filter(|s| !s.is_empty()) {
        Some(eid) => lib.set_setting(&base_key(id), eid)?,
        None => {
            lib.delete_setting(&base_key(id))?;
        }
    }
    Ok(())
}

/// A playlist's node-only songs (library ids), in order.
pub(crate) fn local_ids(lib: &Library, id: &str) -> Vec<i64> {
    lib.get_setting(&local_key(id))
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_str(&v).ok())
        .unwrap_or_default()
}

pub(crate) fn set_local_ids(lib: &Library, id: &str, ids: &[i64]) -> Result<(), ApiError> {
    if ids.is_empty() {
        lib.delete_setting(&local_key(id))?;
    } else {
        lib.set_setting(
            &local_key(id),
            &serde_json::to_string(ids).expect("ids serialize"),
        )?;
    }
    Ok(())
}

/// Node-only songs identified since join the playlist proper (published with the next sync).
pub(crate) fn promote_local(lib: &Library, id: &str) -> Result<(), ApiError> {
    let ids = local_ids(lib, id);
    if ids.is_empty() {
        return Ok(());
    }
    let mut keep = Vec::new();
    let mut add = Vec::new();
    for n in &ids {
        if let Some(t) = lib.get_track(TrackId(*n))? {
            match t.publishable_uri() {
                Some(u) => add.push(PlaylistItem::new(u)),
                None => keep.push(*n),
            }
        }
    }
    if !add.is_empty() {
        let (row, mut p) = load(lib, id)?;
        p.items.extend(add);
        save_edit(lib, id, p, &row)?;
    }
    if keep.len() != ids.len() {
        set_local_ids(lib, id, &keep)?;
    }
    Ok(())
}

fn local_tracks(lib: &Library, id: &str) -> Vec<Track> {
    local_ids(lib, id)
        .into_iter()
        .filter_map(|n| lib.get_track(TrackId(n)).ok().flatten())
        .collect()
}

/// Items from URIs: music URLs, links to public Pubky posts, or web links.
pub(crate) fn parse_uris(uris: &[String]) -> Result<Vec<PlaylistItem>, ApiError> {
    let normalized: Vec<String> = uris
        .iter()
        .map(|u| pm_sources::pages::page_of_queue_uri(u.trim()).unwrap_or_else(|| u.clone()))
        .collect();
    pm_pubky::collections_util::parse_item_uris(&normalized).map_err(ApiError::bad_request)
}

/// A layout as given: `list`, `grid` or `visual`; empty means the default list.
pub(crate) fn checked_layout(layout: &str) -> Result<Option<String>, ApiError> {
    pm_pubky::collections_util::checked_layout(layout).map_err(ApiError::bad_request)
}

/// The library track for a playlist item, if any.
pub(crate) fn resolve(lib: &Library, item: &PlaylistItem) -> Option<Track> {
    let uri = MusicUri::parse(&item.uri).ok()?;
    lib.tracks_by_canonical(&uri).ok()?.into_iter().next()
}

/// A listener's own collection (personal_collections.rs) in a list.
pub(crate) fn own_summary(
    lib: &Library,
    id: &str,
    p: &Playlist,
    public: bool,
    synced: bool,
) -> PlaylistSummary {
    let mut summary = summary_of(id, p, if public { "public" } else { "private" }, synced);
    summary.covers = covers_with(lib, p, &[]);
    summary
}

/// A listener's own collection (personal_collections.rs) as the page shows one: no node-only
/// songs (those are the owner's).
pub(crate) fn detail_of(lib: &Library, id: &str, p: &Playlist, public: bool, synced: bool) -> PlaylistDetail {
    PlaylistDetail {
        summary: own_summary(lib, id, p, public, synced),
        playlist: p.clone(),
        tracks: p.items.iter().map(|it| resolve(lib, it)).collect(),
        entries: entries(lib, p),
        local_tracks: Vec::new(),
        local_list_hash: String::new(),
        already_in: 0,
    }
}

fn detail(lib: &Library, row: &MusicPostRow, p: &Playlist) -> PlaylistDetail {
    let tracks = p.items.iter().map(|it| resolve(lib, it)).collect();
    let local_tracks = local_tracks(lib, &row.id);
    let local_list_hash = if local_tracks.is_empty() {
        String::new()
    } else {
        let ids: Vec<i64> = local_tracks.iter().filter_map(|t| t.id.map(|id| id.0)).collect();
        local_list_hash(&ids)
    };
    let mut summary = summary(row, p);
    summary.items += local_tracks.len();
    summary.covers = covers(lib, &row.id, p);
    summary.public_kept = row.visibility != "public" && is_unpublish_pending(lib, &row.id);
    PlaylistDetail {
        summary,
        playlist: p.clone(),
        tracks,
        entries: entries(lib, p),
        local_tracks,
        local_list_hash,
        already_in: 0,
    }
}

fn save_edit(
    lib: &Library,
    id: &str,
    mut playlist: Playlist,
    row: &MusicPostRow,
) -> Result<PlaylistDetail, ApiError> {
    playlist.touch();
    let post = MusicPost::new(MusicContent::Playlist(playlist));
    post.validate(Some(id))
        .map_err(|e| ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, e.to_string()))?;
    let visibility = if row.visibility == "public" {
        Visibility::Public
    } else {
        Visibility::Private
    };
    store(lib, &post, id, visibility)?;
    let (row, p) = load(lib, id)?;
    Ok(detail(lib, &row, &p))
}

// ---- handlers ----

#[derive(Debug, Clone, Default, serde::Deserialize)]
pub(crate) struct ListQuery {
    #[serde(default)]
    pub has_track_id: Option<i64>,
    #[serde(default)]
    pub has_uri: Option<String>,
}

fn keys_for_song_ref(
    lib: &Library,
    track_id: Option<i64>,
    uri: Option<&str>,
) -> pm_pubky::song_identity::SongKeys {
    if let Some(tid) = track_id {
        if let Ok(Some(t)) = lib.get_track(TrackId(tid)) {
            let mut k = crate::song_identity::keys_for_entry(
                lib,
                &t.publishable_uri()
                    .map(|u| u.to_url())
                    .unwrap_or_else(|| format!("library:track:{tid}")),
                t.isrc.as_ref().map(|i| i.to_string()).as_deref(),
                t.recording_mbid.as_ref().map(|m| m.to_string()).as_deref(),
                None,
            );
            k.urls.push(format!("lib:{tid}"));
            return k;
        }
    }
    if let Some(u) = uri.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(tid) = u
            .strip_prefix("track:")
            .or_else(|| u.strip_prefix("library:track:"))
            .and_then(|s| s.parse::<i64>().ok())
        {
            return keys_for_song_ref(lib, Some(tid), None);
        }
        return crate::song_identity::keys_for_entry(lib, u, None, None, None);
    }
    Default::default()
}

fn song_keys_match(a: &pm_pubky::song_identity::SongKeys, b: &pm_pubky::song_identity::SongKeys) -> bool {
    if let (Some(ra), Some(rb)) = (&a.recording, &b.recording) {
        if ra != rb {
            return false;
        }
    }
    let sa = a.to_strings();
    let sb = b.to_strings();
    sa.iter().any(|k| sb.contains(k))
}

pub(crate) fn collection_item_keys(
    lib: &Library,
    p: &Playlist,
    local: &[i64],
) -> Vec<pm_pubky::song_identity::SongKeys> {
    let mut out = Vec::with_capacity(p.items.len() + local.len());
    for it in &p.items {
        out.push(keys_for_song_ref(lib, None, Some(&it.uri)));
    }
    for &tid in local {
        out.push(keys_for_song_ref(lib, Some(tid), None));
    }
    out
}

pub(crate) fn collection_has_song(lib: &Library, p: &Playlist, local: &[i64], q: &ListQuery) -> bool {
    if q.has_track_id.is_none() && q.has_uri.as_deref().map(str::trim).is_none_or(str::is_empty) {
        return false;
    }
    let target = keys_for_song_ref(lib, q.has_track_id, q.has_uri.as_deref());
    collection_item_keys(lib, p, local)
        .iter()
        .any(|k| song_keys_match(&target, k))
}

pub(crate) fn count_already_in(
    lib: &Library,
    existing_playlist: &Playlist,
    existing_local: &[i64],
    added_items: &[PlaylistItem],
    added_local: &[i64],
) -> usize {
    let mut pool = collection_item_keys(lib, existing_playlist, existing_local);
    let mut dupes = 0usize;
    for it in added_items {
        let k = keys_for_song_ref(lib, None, Some(&it.uri));
        if pool.iter().any(|existing| song_keys_match(&k, existing)) {
            dupes += 1;
        }
        pool.push(k);
    }
    for &tid in added_local {
        let k = keys_for_song_ref(lib, Some(tid), None);
        if pool.iter().any(|existing| song_keys_match(&k, existing)) {
            dupes += 1;
        }
        pool.push(k);
    }
    dupes
}

pub(crate) async fn list(
    State(s): State<Arc<NodeState>>,
    Query(q): Query<ListQuery>,
) -> ApiResult<Vec<PlaylistSummary>> {
    let lib = s.library.lock().expect("library poisoned");
    Ok(Json(summaries_where(&lib, |_| true, usize::MAX, Some(&q))?))
}

/// The playlists whose name contains `needle` (lowercase), at most `max`: the name is checked
/// before the song counts and covers are read (search asks on every keystroke).
pub(crate) fn summaries_named(
    lib: &Library,
    needle: &str,
    max: usize,
) -> Result<Vec<PlaylistSummary>, ApiError> {
    summaries_where(lib, |name| name.to_lowercase().contains(needle), max, None)
}

fn summaries_where(
    lib: &Library,
    keep: impl Fn(&str) -> bool,
    max: usize,
    query: Option<&ListQuery>,
) -> Result<Vec<PlaylistSummary>, ApiError> {
    let mut out = Vec::new();
    for row in lib.list_music_posts(Some(TYPE_PLAYLIST))? {
        if out.len() >= max {
            break;
        }
        if let Ok((row, p)) = load(lib, &row.id) {
            let mut sm = summary(&row, &p);
            if !keep(&sm.name) {
                continue;
            }
            let local = local_ids(lib, &row.id);
            sm.items += local.len();
            sm.covers = covers(lib, &row.id, &p);
            if let Some(q) = query {
                sm.already_has = collection_has_song(lib, &p, &local, q);
            }
            out.push(sm);
        }
    }
    Ok(out)
}

pub(crate) async fn resolve_uris_for_save(
    s: &Arc<NodeState>,
    uris: &[String],
    sources: &[Option<pm_pubky::ItemSource>],
) -> Result<Vec<PlaylistItem>, ApiError> {
    let _ = parse_uris(uris)?;
    let resolved =
        crate::song_identity::resolve_save_targets_bounded(s, uris, std::time::Duration::from_secs(4)).await;
    let mut items = Vec::with_capacity(resolved.len());
    for (idx, res) in resolved.into_iter().enumerate() {
        let mut parsed = pm_pubky::collections_util::parse_item_uris(std::slice::from_ref(&res.url))
            .map_err(ApiError::bad_request)?;
        if let Some(mut it) = parsed.pop() {
            it.source = match sources.get(idx).and_then(Clone::clone) {
                Some(s) if s.service.trim().eq_ignore_ascii_case("auto") => None,
                Some(s) => Some(s),
                None => res.pin,
            };
            items.push(it);
        }
    }
    Ok(items)
}

pub(crate) async fn create(
    State(s): State<Arc<NodeState>>,
    Json(body): Json<CreatePlaylist>,
) -> ApiResult<PlaylistDetail> {
    let mut items = resolve_uris_for_save(&s, &body.uris, &body.sources).await?;
    let lib = s.library.lock().expect("library poisoned");
    let (more, local) = split_tracks(&lib, &body.track_ids)?;
    items.extend(more);
    let mut playlist = Playlist::new(body.name, body.description, body.image, items);
    playlist.layout = match &body.layout {
        Some(l) => checked_layout(l)?,
        None => None,
    };
    playlist.original = match &body.original {
        Some(o) => Some(
            pm_pubky::schemas::post_uri(o)
                .ok_or_else(|| ApiError::bad_request(format!("{o}: not a public Pubky post")))?,
        ),
        None => None,
    };
    let post = MusicPost::new(MusicContent::Playlist(playlist));
    let id = post.create_id();
    post.validate(Some(&id))
        .map_err(|e| ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, e.to_string()))?;
    let visibility = if body.public == Some(true) {
        Visibility::Public
    } else {
        Visibility::Private
    };
    store(&lib, &post, &id, visibility)?;
    set_local_ids(&lib, &id, &local)?;
    if visibility == Visibility::Public {
        let owner = owner_z32(&s, &lib);
        set_share_pending(&lib, owner.as_deref(), &id, true)?;
    }
    let (row, p) = load(&lib, &id)?;
    let d = detail(&lib, &row, &p);
    drop(lib);
    s.notify_library();
    Ok(Json(d))
}

/// The canonical identity behind one queue entry, if it has one.
fn canonical_for_queue_uri(lib: &Library, uri: &str) -> Option<MusicUri> {
    if let Some(id) = uri
        .strip_prefix(crate::sources::TRACK_SCHEME)
        .and_then(|r| r.parse::<i64>().ok())
    {
        return lib
            .get_track(TrackId(id))
            .ok()
            .flatten()
            .and_then(|t| t.publishable_uri().cloned());
    }
    if let Ok(m) = MusicUri::parse(uri) {
        return Some(m);
    }
    if let Some(u) = pm_sources::pages::page_of_queue_uri(uri) {
        if let Ok(m) = MusicUri::parse(&u) {
            return Some(m);
        }
    }
    let path = std::path::Path::new(uri);
    if path.is_absolute() {
        let row = lib.file_by_path(path).ok().flatten()?;
        return lib
            .get_track(row.track_id)
            .ok()
            .flatten()
            .and_then(|t| t.publishable_uri().cloned());
    }
    None
}

/// Save a queue as a new private playlist. Entries without a canonical
/// identity are reported in `skipped` rather than failing the whole save.
pub(crate) async fn from_queue(
    State(s): State<Arc<NodeState>>,
    axum::Extension(caller): axum::Extension<crate::accounts::Caller>,
    Json(body): Json<PlaylistFromQueue>,
) -> Result<axum::response::Response, ApiError> {
    use axum::response::IntoResponse;
    let listener_key = (caller.role == crate::accounts::Role::Listener)
        .then_some(caller.key.as_deref())
        .flatten()
        .map(str::to_string);
    if caller.role == crate::accounts::Role::Listener && listener_key.is_none() {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "listener identity missing"));
    }
    let (entries, default_name): (Vec<(String, String)>, String) = match &body.zone {
        Some(z) => {
            if caller.role == crate::accounts::Role::Listener
                && !crate::accounts::may_use_zone(&s, &caller, z)
            {
                return Err(ApiError::new(
                    StatusCode::FORBIDDEN,
                    "the owner has not opened that zone to listeners",
                ));
            }
            let zone = s
                .zones
                .get(&ZoneId::new(z))
                .ok_or_else(|| ApiError::not_found(format!("no zone {z}")))?;
            let q = zone.queue();
            (
                q.iter().map(|it| (it.uri.clone(), it.label())).collect(),
                format!("Queue · {}", zone.name()),
            )
        }
        None => (
            body.uris.iter().map(|u| (u.clone(), u.clone())).collect(),
            "Queue".to_string(),
        ),
    };
    let (pending_remote, sync_items, local, mut skipped) = {
        let lib = s.library.lock().expect("library poisoned");
        let mut sync_items: Vec<(usize, PlaylistItem)> = Vec::new();
        let mut pending_remote: Vec<(usize, String)> = Vec::new();
        let mut skipped = Vec::new();
        let mut local = Vec::new();
        for (idx, (uri, label)) in entries.iter().enumerate() {
            let is_local =
                uri.starts_with(crate::sources::TRACK_SCHEME) || std::path::Path::new(uri).is_absolute();
            if is_local {
                match canonical_for_queue_uri(&lib, uri) {
                    Some(m) => sync_items.push((idx, PlaylistItem::new(&m))),
                    // A library song not identified yet stays in the playlist on this node (owner only).
                    None => {
                        if listener_key.is_none() {
                            if let Some(n) = uri
                                .strip_prefix(crate::sources::TRACK_SCHEME)
                                .and_then(|r| r.parse::<i64>().ok())
                                .filter(|n| lib.get_track(TrackId(*n)).ok().flatten().is_some())
                            {
                                local.push(n);
                                continue;
                            }
                        }
                        skipped.push(label.clone());
                    }
                }
            } else {
                pending_remote.push((idx, uri.clone()));
            }
        }
        (pending_remote, sync_items, local, skipped)
    };
    let mut all_indexed: Vec<(usize, PlaylistItem)> = sync_items;
    if !pending_remote.is_empty() {
        let remote_uris: Vec<String> = pending_remote.iter().map(|(_, u)| u.clone()).collect();
        let resolved = crate::song_identity::resolve_save_targets_bounded(
            &s,
            &remote_uris,
            std::time::Duration::from_secs(4),
        )
        .await;
        for ((idx, _), res) in pending_remote.into_iter().zip(resolved) {
            if let Ok(m) = MusicUri::parse(&res.url) {
                let mut it = PlaylistItem::new(&m);
                it.source = res.pin;
                all_indexed.push((idx, it));
            } else if let Some((_, label)) = entries.get(idx) {
                skipped.push(label.clone());
            }
        }
    }
    all_indexed.sort_by_key(|(idx, _)| *idx);
    let items: Vec<PlaylistItem> = all_indexed.into_iter().map(|(_, it)| it).collect();
    if items.is_empty() && local.is_empty() {
        return Err(ApiError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            format!(
                "{} in the queue {} matched to a song yet, so there is nothing to save",
                crate::plural(skipped.len() as u64, "song"),
                if skipped.len() == 1 { "is not" } else { "are not" }
            ),
        ));
    }
    let name = body.name.filter(|n| !n.trim().is_empty()).unwrap_or(default_name);
    if let Some(key) = listener_key {
        let resp = crate::personal_collections::create_with_items(&s, &key, name, items, local).await?;
        if resp.status() != StatusCode::OK {
            return Ok(resp);
        }
        let bytes = axum::body::to_bytes(resp.into_body(), 4 * 1024 * 1024)
            .await
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let d: PlaylistDetail = serde_json::from_slice(&bytes)
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        return Ok(Json(PlaylistFromQueueResult { playlist: d, skipped }).into_response());
    }
    let lib = s.library.lock().expect("library poisoned");
    let playlist = Playlist::new(name, None, None, items);
    let post = MusicPost::new(MusicContent::Playlist(playlist));
    let id = post.create_id();
    post.validate(Some(&id))
        .map_err(|e| ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, e.to_string()))?;
    store(&lib, &post, &id, Visibility::Private)?;
    set_local_ids(&lib, &id, &local)?;
    let (row, p) = load(&lib, &id)?;
    let d = detail(&lib, &row, &p);
    drop(lib);
    s.notify_library();
    Ok(Json(PlaylistFromQueueResult { playlist: d, skipped }).into_response())
}

pub(crate) async fn get(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
) -> ApiResult<PlaylistDetail> {
    let lib = s.library.lock().expect("library poisoned");
    promote_local(&lib, &id)?;
    let (row, p) = load(&lib, &id)?;
    Ok(Json(detail(&lib, &row, &p)))
}

pub(crate) async fn update(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
    Json(body): Json<UpdatePlaylist>,
) -> ApiResult<PlaylistDetail> {
    let lib = s.library.lock().expect("library poisoned");
    let (row, mut p) = load(&lib, &id)?;
    if let Some(n) = body.name {
        p.name = n;
    }
    if let Some(d) = body.description {
        p.description = Some(d).filter(|d| !d.trim().is_empty());
    }
    if let Some(i) = body.image {
        p.image = Some(i).filter(|i| !i.trim().is_empty());
    }
    if let Some(l) = body.layout {
        p.layout = checked_layout(&l)?;
    }
    if let Some(uris) = body.uris {
        p.items = pm_pubky::collections_util::replace_items_preserving(&p.items, parse_uris(&uris)?);
    }
    let d = save_edit(&lib, &id, p, &row)?;
    drop(lib);
    s.notify_library();
    Ok(Json(d))
}

pub(crate) async fn add_items(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
    Json(body): Json<AddPlaylistItems>,
) -> ApiResult<PlaylistDetail> {
    let mut items = resolve_uris_for_save(&s, &body.uris, &body.sources).await?;
    let lib = s.library.lock().expect("library poisoned");
    let (row, mut p) = load(&lib, &id)?;
    let (more, local) = split_tracks(&lib, &body.track_ids)?;
    items.extend(more);
    if items.is_empty() && local.is_empty() {
        return Err(ApiError::bad_request("nothing to add"));
    }
    let mut existing_local = local_ids(&lib, &id);
    let already_in = count_already_in(&lib, &p, &existing_local, &items, &local);
    if !local.is_empty() {
        existing_local.extend(local);
        set_local_ids(&lib, &id, &existing_local)?;
    }
    let mut d = if items.is_empty() {
        detail(&lib, &row, &p)
    } else {
        let at = body.at.unwrap_or(p.items.len()).min(p.items.len());
        p.items.splice(at..at, items);
        save_edit(&lib, &id, p, &row)?
    };
    d.already_in = already_in;
    drop(lib);
    s.notify_library();
    Ok(Json(d))
}

pub(crate) async fn remove_item(
    State(s): State<Arc<NodeState>>,
    Path((id, index)): Path<(String, usize)>,
) -> ApiResult<PlaylistDetail> {
    let lib = s.library.lock().expect("library poisoned");
    let (row, mut p) = load(&lib, &id)?;
    if index >= p.items.len() {
        return Err(ApiError::not_found(format!("no item {index}")));
    }
    p.items.remove(index);
    let d = save_edit(&lib, &id, p, &row)?;
    drop(lib);
    s.notify_library();
    Ok(Json(d))
}

/// `POST /v1/playlists/{id}/items/restore`: put back removed items (and node-only tracks) in
/// their original places with their source pins in one edit.
pub(crate) async fn restore_items(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
    Json(body): Json<RestorePlaylistItems>,
) -> ApiResult<RestorePlaylistResult> {
    if body.items.is_empty() && body.local.is_empty() {
        return Err(ApiError::bad_request("nothing to restore"));
    }
    let op_key = body
        .op_id
        .as_deref()
        .map(str::trim)
        .filter(|o| !o.is_empty())
        .map(|o| format!("owner:{id}:{o}"));
    if let Some(ref k) = op_key {
        if let Some(cached) = s.collection_restore_ops.get(k) {
            return Ok(Json(cached));
        }
    }
    let lib = s.library.lock().expect("library poisoned");
    let (row, mut p) = load(&lib, &id)?;
    let outcome = pm_pubky::collections_util::restore_items_into(&mut p, &body.items, Some(&id));
    let mut restored = outcome.restored;
    let mut already_present = outcome.already_present;
    let mut failed = outcome.failed;

    let mut local_restored = 0usize;
    if !body.local.is_empty() {
        let mut ids = local_ids(&lib, &id);
        let mut ordered: Vec<(usize, &pm_pubky::collections_util::RestoreLocalSpec)> =
            body.local.iter().enumerate().collect();
        ordered.sort_by_key(|(pos, s)| (s.index, *pos));
        let mut seen_local: std::collections::HashMap<i64, usize> = std::collections::HashMap::new();
        for (_, loc) in ordered {
            if let Some(after) = loc.after_copies {
                let handled = *seen_local.get(&loc.track_id).unwrap_or(&0);
                let cur = ids.iter().filter(|&&tid| tid == loc.track_id).count();
                if cur > after + handled {
                    already_present += 1;
                    *seen_local.entry(loc.track_id).or_default() += 1;
                    continue;
                }
            }
            if lib.get_track(TrackId(loc.track_id))?.is_none() {
                failed.push(pm_pubky::collections_util::RestoreFailureSpec {
                    kind: "local".into(),
                    uri: None,
                    track_id: Some(loc.track_id),
                    reason: "not in this library any more".into(),
                });
                continue;
            }
            let at = loc.index.min(ids.len());
            ids.insert(at, loc.track_id);
            local_restored += 1;
            restored += 1;
            *seen_local.entry(loc.track_id).or_default() += 1;
        }
        if local_restored > 0 {
            set_local_ids(&lib, &id, &ids)?;
        }
    }

    let d = if outcome.restored > 0 {
        save_edit(&lib, &id, p, &row)?
    } else if local_restored > 0 {
        promote_local(&lib, &id)?;
        let (row, p) = load(&lib, &id)?;
        detail(&lib, &row, &p)
    } else {
        detail(&lib, &row, &p)
    };
    if local_restored > 0 && outcome.restored > 0 {
        promote_local(&lib, &id)?;
    }
    let d = if local_restored > 0 && outcome.restored > 0 {
        let (row, p) = load(&lib, &id)?;
        detail(&lib, &row, &p)
    } else {
        d
    };
    drop(lib);
    if restored > 0 {
        s.notify_library();
    }
    let result = RestorePlaylistResult {
        detail: d,
        restored,
        already_present,
        failed,
    };
    if let Some(k) = op_key {
        s.collection_restore_ops.insert(k, result.clone());
    }
    Ok(Json(result))
}

/// `DELETE /v1/playlists/{id}/local/{index}`: take a node-only song out of the playlist.
pub(crate) async fn remove_local(
    State(s): State<Arc<NodeState>>,
    Path((id, index)): Path<(String, usize)>,
) -> ApiResult<PlaylistDetail> {
    let lib = s.library.lock().expect("library poisoned");
    let (row, p) = load(&lib, &id)?;
    let mut ids = local_ids(&lib, &id);
    if index >= ids.len() {
        return Err(ApiError::not_found(format!("no node-only song {index}")));
    }
    ids.remove(index);
    set_local_ids(&lib, &id, &ids)?;
    let d = detail(&lib, &row, &p);
    drop(lib);
    s.notify_library();
    Ok(Json(d))
}

/// Short FNV-1a 64-bit hash of the ordered node-only track ids, checked by `POST /local/remove`
/// so a request made against a list that changed (including retries after a lost response or
/// restart) refuses with 409 instead of deleting an unselected copy.
pub(crate) fn local_list_hash(ids: &[i64]) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for (i, id) in ids.iter().enumerate() {
        if i > 0 {
            h ^= b',' as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
        for b in id.to_string().as_bytes() {
            h ^= *b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
    }
    format!("{h:016x}")
}

/// `POST /v1/playlists/{id}/local/remove`: atomically validate the whole node-only list state
/// (`list_hash`) and every `{index, track_id}` pair under the library lock, taking those
/// node-only songs out together and returning removed entries for Undo.
pub(crate) async fn remove_local_batch(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
    Json(body): Json<RemoveLocalItems>,
) -> ApiResult<RemoveLocalResult> {
    if body.items.is_empty() {
        return Err(ApiError::bad_request("nothing to remove"));
    }
    let expected_hash = body.list_hash.trim().to_string();
    if expected_hash.is_empty() {
        return Err(ApiError::bad_request("missing list_hash"));
    }
    let mut seen_idx = std::collections::HashSet::with_capacity(body.items.len());
    for spec in &body.items {
        if !seen_idx.insert(spec.index) {
            return Err(ApiError::bad_request(format!(
                "duplicate node-only song index {}",
                spec.index
            )));
        }
    }
    let mut sorted = body.items;
    sorted.sort_by_key(|s| s.index);
    // Hold the library lock across load, list_hash validation, mutation, and detail build so
    // deleted collections return 404 and any concurrent edit or retry after a lost answer returns 409.
    let lib = s.library.lock().expect("library poisoned");
    let (row, p) = load(&lib, &id)?;
    // Match `local_tracks()` by ignoring IDs whose tracks no longer exist in the library.
    let raw_ids = local_ids(&lib, &id);
    let mut ids = Vec::with_capacity(raw_ids.len());
    let mut live_titles = Vec::with_capacity(raw_ids.len());
    for tid in raw_ids {
        if let Some(t) = lib.get_track(TrackId(tid))? {
            ids.push(tid);
            live_titles.push(if t.title.is_empty() {
                "this song".to_string()
            } else {
                t.title
            });
        }
    }
    if local_list_hash(&ids) != expected_hash {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "This collection changed elsewhere — review the songs and try again",
        ));
    }
    for spec in &sorted {
        if ids.get(spec.index) != Some(&spec.track_id) {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "This collection changed elsewhere — review the songs and try again",
            ));
        }
    }
    let titles: Vec<String> = sorted
        .iter()
        .map(|spec| live_titles[spec.index].clone())
        .collect();
    for spec in sorted.iter().rev() {
        ids.remove(spec.index);
    }
    set_local_ids(&lib, &id, &ids)?;
    let mut after_counts = std::collections::HashMap::new();
    for &tid in &ids {
        *after_counts.entry(tid).or_insert(0usize) += 1;
    }
    let removed = sorted
        .iter()
        .zip(titles)
        .map(|(spec, title)| RemovedLocalEntry {
            index: spec.index,
            track_id: spec.track_id,
            after_copies: after_counts.get(&spec.track_id).copied().unwrap_or(0),
            title,
        })
        .collect();
    let d = detail(&lib, &row, &p);
    let result = RemoveLocalResult { detail: d, removed };
    drop(lib);
    s.notify_library();
    Ok(Json(result))
}

/// `PUT /v1/playlists/{id}/items/{index}/source`: pin where this item plays from, or Auto.
pub(crate) async fn pin_source(
    State(s): State<Arc<NodeState>>,
    Path((id, index)): Path<(String, usize)>,
    Json(body): Json<PinItemSource>,
) -> ApiResult<PlaylistDetail> {
    let lib = s.library.lock().expect("library poisoned");
    let (row, mut p) = load(&lib, &id)?;
    let item = p
        .items
        .get_mut(index)
        .ok_or_else(|| ApiError::not_found(format!("no item {index}")))?;
    item.source = body
        .service
        .filter(|sv| !sv.trim().is_empty() && sv != "auto")
        .map(|service| pm_pubky::ItemSource {
            service,
            uri: body.uri.filter(|u| !u.trim().is_empty()),
        });
    let d = save_edit(&lib, &id, p, &row)?;
    drop(lib);
    s.notify_library();
    Ok(Json(d))
}

pub(crate) fn owner_z32(s: &NodeState, lib: &Library) -> Option<String> {
    s.sync_handle()
        .map(|h| crate::sync::raw_key(h.z32()).to_string())
        .or_else(|| lib.get_setting(crate::sync::OWNER_Z32_KEY).ok().flatten())
}

pub(crate) const CLOSED_DELETED_KEY: &str = "pubky.closed_deleted_collections";
const UNPUBLISH_PENDING_KEY: &str = "pubky.unpublish_pending_collections";
const SHARE_PENDING_KEY: &str = "pubky.share_pending_collections";

fn set_collection_flag(
    lib: &Library,
    key: &str,
    owner_z32: Option<&str>,
    id: &str,
    pending: bool,
) -> Result<(), ApiError> {
    let mut set: std::collections::HashSet<String> = lib
        .get_setting(key)
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    let full = owner_z32.map(|o| closed_post_uri(o, id));
    let mut changed = false;
    if pending {
        if let Some(u) = full {
            changed |= set.insert(u);
        } else {
            changed |= set.insert(id.to_string());
        }
    } else {
        changed |= set.remove(id);
        if let Some(u) = full {
            changed |= set.remove(&u);
        }
        let suffix = format!("/posts/{id}");
        let before = set.len();
        set.retain(|u| !u.ends_with(&suffix));
        changed |= set.len() != before;
    }
    if changed {
        if set.is_empty() {
            let _ = lib.delete_setting(key);
        } else {
            let mut sorted: Vec<String> = set.into_iter().collect();
            sorted.sort();
            lib.set_setting(
                key,
                &serde_json::to_string(&sorted).expect("collection flag serialize"),
            )?;
        }
    }
    Ok(())
}

fn is_collection_flag(lib: &Library, key: &str, id: &str) -> bool {
    let set: std::collections::HashSet<String> = lib
        .get_setting(key)
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    let suffix = format!("/posts/{id}");
    set.contains(id) || set.iter().any(|u| u.ends_with(&suffix))
}

pub(crate) fn set_unpublish_pending(
    lib: &Library,
    owner_z32: Option<&str>,
    id: &str,
    pending: bool,
) -> Result<(), ApiError> {
    set_collection_flag(lib, UNPUBLISH_PENDING_KEY, owner_z32, id, pending)
}

pub(crate) fn is_unpublish_pending(lib: &Library, id: &str) -> bool {
    is_collection_flag(lib, UNPUBLISH_PENDING_KEY, id)
}

pub(crate) fn set_share_pending(
    lib: &Library,
    owner_z32: Option<&str>,
    id: &str,
    pending: bool,
) -> Result<(), ApiError> {
    set_collection_flag(lib, SHARE_PENDING_KEY, owner_z32, id, pending)
}

pub(crate) fn is_share_pending(lib: &Library, id: &str) -> bool {
    is_collection_flag(lib, SHARE_PENDING_KEY, id)
}

/// Mark a playlist closed locally (from `set_visibility(false)` or Subsonic `public=false`)
/// so its address is on the closed list for tag cleanup.
pub(crate) fn note_closed_private(s: &NodeState, lib: &Library, id: &str) -> Result<(), ApiError> {
    let owner = owner_z32(s, lib);
    add_closed_deleted(lib, owner.as_deref(), id)?;
    set_share_pending(lib, owner.as_deref(), id, false)?;
    set_unpublish_pending(lib, owner.as_deref(), id, true)
}

/// Delete a collection locally (used by both `/v1/playlists/{id}` and Subsonic `deletePlaylist`),
/// keeping its address on `closed_deleted` so its public copy and own tags are cleaned.
pub(crate) fn delete_local(s: &NodeState, lib: &Library, id: &str) -> Result<(), ApiError> {
    let (row, _) = load(lib, id)?;
    let owner = owner_z32(s, lib);
    add_closed_deleted(lib, owner.as_deref(), id)?;
    set_share_pending(lib, owner.as_deref(), id, false)?;
    if row.visibility == "public" {
        set_unpublish_pending(lib, owner.as_deref(), id, true)?;
    }
    lib.delete_music_post(id, now_micros())?;
    set_local_ids(lib, id, &[])?;
    set_base_id(lib, id, None)?;
    Ok(())
}

/// Post id if `raw` addresses any public post of `owner_z32` (`/pub/social/v1/posts/<id>`,
/// `/pub/music/v1/posts/<id>`, or `/pub/pubky.app/posts/<id>`).
pub(crate) fn own_post_id(raw: &str, owner_z32: &str) -> Option<String> {
    let (key, id) = pm_pubky::schemas::post_key_and_id(raw)?;
    (key == crate::sync::raw_key(owner_z32)).then_some(id)
}

pub(crate) fn closed_post_uri(owner_z32: &str, id: &str) -> String {
    format!(
        "pubky://{}/pub/social/v1/posts/{id}",
        crate::sync::raw_key(owner_z32)
    )
}

pub(crate) fn closed_deleted(lib: &Library) -> std::collections::HashSet<String> {
    lib.get_setting(CLOSED_DELETED_KEY)
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub(crate) fn update_closed_deleted(
    lib: &Library,
    mut edit: impl FnMut(&mut std::collections::HashSet<String>) -> bool,
) -> Result<(), ApiError> {
    let mut set = closed_deleted(lib);
    if edit(&mut set) {
        if set.is_empty() {
            let _ = lib.delete_setting(CLOSED_DELETED_KEY);
        } else {
            let mut sorted: Vec<String> = set.into_iter().collect();
            sorted.sort();
            lib.set_setting(
                CLOSED_DELETED_KEY,
                &serde_json::to_string(&sorted).expect("closed_deleted serialize"),
            )?;
        }
    }
    Ok(())
}

/// Full post URIs on the closed list belonging to `owner_z32`, migrating any bare legacy post
/// ids once into full URIs without touching entries owned by other identities (`s M6`).
pub(crate) fn closed_deleted_for(
    lib: &Library,
    owner_z32: &str,
) -> Result<std::collections::HashSet<String>, ApiError> {
    let raw = crate::sync::raw_key(owner_z32);
    let mut owned = std::collections::HashSet::new();
    let mut migrate = false;
    let current = closed_deleted(lib);
    for entry in &current {
        if entry.contains("://") {
            if own_post_id(entry, raw).is_some() {
                owned.insert(entry.clone());
            }
        } else if pm_pubky::v1::micros_of(entry).is_some() {
            migrate = true;
            owned.insert(closed_post_uri(raw, entry));
        }
    }
    if migrate {
        update_closed_deleted(lib, |set| {
            let mut changed = false;
            let bare: Vec<String> = set
                .iter()
                .filter(|e| !e.contains("://") && pm_pubky::v1::micros_of(e).is_some())
                .cloned()
                .collect();
            for id in bare {
                set.remove(&id);
                set.insert(closed_post_uri(raw, &id));
                changed = true;
            }
            changed
        })?;
    }
    Ok(owned)
}

pub(crate) fn add_closed_deleted(lib: &Library, owner_z32: Option<&str>, id: &str) -> Result<(), ApiError> {
    let val = match owner_z32 {
        Some(o) => closed_post_uri(o, id),
        None => id.to_string(),
    };
    update_closed_deleted(lib, |set| set.insert(val.clone()))
}

pub(crate) fn clear_closed_deleted_id(
    lib: &Library,
    owner_z32: Option<&str>,
    id: &str,
) -> Result<(), ApiError> {
    update_closed_deleted(lib, |set| {
        let mut changed = set.remove(id);
        if let Some(o) = owner_z32 {
            if set.remove(&closed_post_uri(o, id)) {
                changed = true;
            }
        }
        changed
    })
}

pub(crate) fn retire_closed_deleted_uris(
    lib: &Library,
    owner_z32: &str,
    retire_uris: &std::collections::HashSet<String>,
) -> Result<(), ApiError> {
    update_closed_deleted(lib, |set| {
        let before = set.len();
        set.retain(|u| {
            if own_post_id(u, owner_z32).is_none() {
                return true;
            }
            !retire_uris.contains(u)
        });
        set.len() != before
    })
}

/// `PUT /v1/collections/{id}/visibility {public}`: share the collection on Pubky (the next sync
/// publishes its newest version under `/pub/social/v1/posts/`, pubky-social-specs
/// `plan_publish`) or make it private again (the next sync removes every public version). The
/// private draft and its versions always stay.
pub(crate) async fn set_visibility(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
    Json(body): Json<SetVisibility>,
) -> ApiResult<PlaylistDetail> {
    {
        let lib = s.library.lock().expect("library poisoned");
        let (prev_row, mut p) = load(&lib, &id)?;
        let was_public = !prev_row.deleted && prev_row.visibility == "public";
        p.touch();
        let post = MusicPost::new(MusicContent::Playlist(p));
        post.validate(Some(&id))
            .map_err(|e| ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, e.to_string()))?;
        let visibility = if body.public {
            Visibility::Public
        } else {
            Visibility::Private
        };
        store(&lib, &post, &id, visibility)?;
        let owner = owner_z32(&s, &lib);
        if body.public {
            clear_closed_deleted_id(&lib, owner.as_deref(), &id)?;
            set_unpublish_pending(&lib, owner.as_deref(), &id, false)?;
            set_share_pending(&lib, owner.as_deref(), &id, true)?;
        } else {
            add_closed_deleted(&lib, owner.as_deref(), &id)?;
            set_share_pending(&lib, owner.as_deref(), &id, false)?;
            if was_public {
                set_unpublish_pending(&lib, owner.as_deref(), &id, true)?;
            }
        }
    }
    if crate::sync::owner_io(&s).is_some() {
        crate::sync::sync_playlist_press(s.clone(), id.clone(), std::time::Duration::from_secs(5)).await;
    }
    let lib = s.library.lock().expect("library poisoned");
    let (row, p) = load(&lib, &id)?;
    let d = detail(&lib, &row, &p);
    drop(lib);
    s.notify_library();
    Ok(Json(d))
}

/// `PUT /v1/playlists/{id}/order {order}`: the playlist's own play order, or `null` to follow
/// the node's.
pub(crate) async fn set_order(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
    Json(body): Json<SetPlaylistOrder>,
) -> ApiResult<PlaylistDetail> {
    let order = match body.order {
        Some(o) => Some(crate::play_from::checked_order(&o)?),
        None => None,
    };
    let lib = s.library.lock().expect("library poisoned");
    let (row, mut p) = load(&lib, &id)?;
    p.source_order = order;
    let d = save_edit(&lib, &id, p, &row)?;
    drop(lib);
    s.notify_library();
    Ok(Json(d))
}

pub(crate) async fn delete(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
) -> Result<axum::response::Response, ApiError> {
    use axum::response::IntoResponse;
    {
        let lib = s.library.lock().expect("library poisoned");
        delete_local(&s, &lib, &id)?;
    }
    if crate::sync::owner_io(&s).is_some() {
        crate::sync::sync_playlist_press(s.clone(), id.clone(), std::time::Duration::from_secs(5)).await;
    }
    let public_kept = is_unpublish_pending(&s.library.lock().expect("library poisoned"), &id);
    s.notify_library();
    let mut resp = StatusCode::NO_CONTENT.into_response();
    if public_kept {
        resp.headers_mut().insert(
            axum::http::header::HeaderName::from_static("x-public-kept"),
            axum::http::HeaderValue::from_static("1"),
        );
    }
    Ok(resp)
}

/// Queue the collection into a zone, each song from where it plays (its pin, else the
/// playlist's order, else the node's; see [`crate::play_from`]) and each album in the library
/// whole. Items that play only on a Spotify device or nowhere here, artists and posts are
/// reported in `missing`.
pub(crate) async fn play(
    State(s): State<Arc<NodeState>>,
    Path(id): Path<String>,
    Json(body): Json<PlayPlaylist>,
) -> ApiResult<PlayedPlaylist> {
    let zone = s
        .zones
        .get(&ZoneId::new(&body.zone))
        .ok_or_else(|| ApiError::not_found(format!("no zone {}", body.zone)))?;
    let p = load_playlist(&s, &id)?;
    // Songs play from where they play (pins, orders); the library's albums play whole, in place
    let mut songs = p.clone();
    songs.items.retain(|i| i.kind() == Some(ItemKind::Track));
    let (_, _, resolved) = crate::play_from::resolve_playlist(&s, &songs).await;
    let mut resolved = resolved.into_iter();
    let mut items = Vec::new();
    let mut missing = Vec::new();
    for it in &p.items {
        match it.kind() {
            Some(ItemKind::Track) => match resolved.next().and_then(|r| r.queue) {
                Some(q) => items.push(q),
                None => missing.push(it.uri.clone()),
            },
            Some(ItemKind::Album) => {
                let lib = s.library.lock().expect("library poisoned");
                let tracks = library_album(&lib, &it.uri)
                    .and_then(|a| a.id)
                    .and_then(|a| lib.album_tracks(a).ok())
                    .unwrap_or_default();
                if tracks.is_empty() {
                    missing.push(it.uri.clone());
                }
                items.extend(tracks.iter().map(local_queue_item));
            }
            // An artist or a post is something to open, not to play
            _ => missing.push(it.uri.clone()),
        }
    }
    // The node-only songs after them
    for t in local_tracks(&s.library.lock().expect("library poisoned"), &id) {
        items.push(local_queue_item(&t));
    }
    if items.is_empty() {
        return Err(ApiError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "none of the playlist's items plays on this node's connected services",
        ));
    }
    // Whole or not at all, before the zone is touched
    crate::queue_room(&zone, items.len(), body.replace.unwrap_or(true))?;
    // The owner (playlists are the owner's) takes the zone back from a listener
    crate::listens::zone_changed_by(&s, &body.zone, true);
    let queued = items.len();
    queue_into(&zone, items, body.replace).await;
    Ok(Json(PlayedPlaylist { queued, missing }))
}

/// What of a listener's collection plays here: its songs and albums in the library, in order
/// (nothing through the owner's streaming accounts), and what doesn't (`missing`).
pub(crate) fn library_queue(lib: &Library, p: &Playlist) -> (Vec<pm_zones::QueueItem>, Vec<String>) {
    let mut items = Vec::new();
    let mut missing = Vec::new();
    for it in &p.items {
        let tracks = match it.kind() {
            Some(ItemKind::Track) => resolve(lib, it).into_iter().collect(),
            Some(ItemKind::Album) => library_album(lib, &it.uri)
                .and_then(|a| a.id)
                .and_then(|a| lib.album_tracks(a).ok())
                .unwrap_or_default(),
            _ => Vec::new(),
        };
        if tracks.is_empty() {
            missing.push(it.uri.clone());
        }
        items.extend(tracks.iter().map(local_queue_item));
    }
    (items, missing)
}

/// Queue `items` into `zone`: in place of its queue, started (`replace`, the default), or after it.
/// Returns once the engine has applied it (bounded), so a read right after sees the new queue.
/// The caller has asked [`crate::queue_room`] first: the queue takes only what fits.
pub(crate) async fn queue_into(
    zone: &pm_zones::Zone,
    items: Vec<pm_zones::QueueItem>,
    replace: Option<bool>,
) {
    let replace = replace.unwrap_or(true);
    if replace {
        zone.stop();
        zone.clear();
    }
    zone.enqueue(items, Insert::End);
    if replace {
        // With shuffle on it plays shuffled, the playlist's order kept as the original one (as a
        // queue replaced through `POST /v1/zones/{id}/queue`)
        zone.shuffle_replacement();
        zone.play_index(0);
    }
    crate::settle(zone).await;
}

/// A library song as a queue item.
pub(crate) fn local_queue_item(t: &Track) -> pm_zones::QueueItem {
    pm_zones::QueueItem {
        id: 0,
        uri: format!(
            "{}{}",
            crate::sources::TRACK_SCHEME,
            t.id.map(|i| i.0).unwrap_or_default()
        ),
        title: Some(t.title.clone()),
        artist: Some(
            t.artists
                .iter()
                .map(|a| a.name.as_str())
                .collect::<Vec<_>>()
                .join(", "),
        )
        .filter(|a| !a.is_empty()),
        album: t.album.as_ref().map(|a| a.title.clone()),
        album_id: t.album.as_ref().and_then(|a| a.id).map(|i| format!("lib-{i}")),
        duration_ms: t.duration_ms,
        image: None,
        limit: None,
        by: None,
        reason: None,
        ep_id: None,
        resume_ms: None,
    }
}

/// A queue item for a playlist entry that is a directly streamable service
/// file (today: `archive.org/download/<item>/<file>`), with the file name as
/// its title and the item as its album.
pub(crate) fn stream_item(uri: &str) -> Option<pm_zones::QueueItem> {
    let link = match pm_model::MusicUri::parse(uri).ok()? {
        pm_model::MusicUri::Service(l) => l,
        _ => return None,
    };
    if link.service != pm_model::ids::Service::InternetArchive
        || link.kind != pm_model::ids::ServiceLinkKind::Track
    {
        return None;
    }
    let file = link.url.rsplit('/').next().unwrap_or("");
    let title = percent_decode(file)
        .rsplit_once('.')
        .map(|(s, _)| s.to_string())
        .unwrap_or_else(|| file.to_string())
        .replace('_', " ");
    let mut q = pm_zones::QueueItem::new(link.url.clone());
    q.title = Some(title);
    q.album = link.id.clone();
    q.artist = Some("Internet Archive".into());
    Some(q)
}

#[cfg(test)]
mod stream_item_tests {
    use super::stream_item;

    #[test]
    fn archive_files_become_queue_items() {
        let q = stream_item("https://archive.org/download/cornellgem/1.%20Minglewood%20Blues.mp3").unwrap();
        assert_eq!(q.title.as_deref(), Some("1. Minglewood Blues"));
        assert_eq!(q.album.as_deref(), Some("cornellgem"));
        assert!(
            stream_item("https://archive.org/details/cornellgem").is_none(),
            "items are not playable as one file"
        );
        assert!(
            stream_item("https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69").is_none()
        );
    }

    #[test]
    fn from_queue_canonicalizes_tidal_and_qobuz_track_uris() {
        let lib = pm_library::Library::open_in_memory().unwrap();
        let tidal = super::canonical_for_queue_uri(&lib, "tidal:track:20115564");
        assert_eq!(
            tidal.as_ref().map(|u| u.to_url()).as_deref(),
            Some("https://tidal.com/track/20115564")
        );
        let qobuz = super::canonical_for_queue_uri(&lib, "qobuz:track:551");
        assert_eq!(
            qobuz.as_ref().map(|u| u.to_url()).as_deref(),
            Some("https://open.qobuz.com/track/551")
        );
    }

    #[test]
    fn local_list_hash_matches_fixed_fnv1a_vectors() {
        assert_eq!(super::local_list_hash(&[]), "cbf29ce484222325");
        assert_eq!(super::local_list_hash(&[101, 101]), "44d4616cca4b0beb");
        assert_eq!(super::local_list_hash(&[101, 102, 101]), "f71abbe06da568fa");
        let twenty: Vec<i64> = (1..=20).collect();
        assert_eq!(super::local_list_hash(&twenty), "57a248516d2644d5");
        assert_eq!(
            super::local_list_hash(&[9_007_199_254_740_993, 102]),
            "511d7f25fd93b14c"
        );
        assert_eq!(
            super::local_list_hash(&[9_007_199_254_740_992, 102]),
            "41127132d80b6467"
        );
        assert_eq!(
            super::local_list_hash(&[9_007_199_254_740_993]),
            "b28c40e58db1a4f1"
        );
    }
}
