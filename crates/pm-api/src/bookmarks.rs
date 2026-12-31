//! Bookmarks (called favourites or hearts before 2026-10-26): social v1 bookmarks of canonical
//! music URLs (ADR 0010, 0014), kept locally in the library and pushed to the user's private
//! homeserver folder (`/priv/social/v1/bookmarks/`) by the sync. A track, album or artist without
//! a canonical identity is bookmarked **on this node only** (never synced; constraint 4) and
//! becomes an ordinary bookmark once it is identified. Albums and artists without an id answer
//! 422 with the reason.
//!
//! A public Pubky post can be bookmarked too, by its `pubky://…/posts/<id>` link: someone's
//! collection, say (answers list those in `posts`).
//!
//! `/v1/bookmarks` is the API; `/v1/favourites` answers the same for one release (deprecated).

use crate::accounts::{Caller, Role};
use crate::state::NodeState;
use crate::types::*;
use crate::{ApiError, ApiResult};
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_library::{BookmarkRow, Library};
use pm_model::{MusicUri, TrackId};
use pm_pubky::Bookmark;
use std::sync::Arc;

/// The canonical URL an item reference points at (a bookmark, a tag or a review target).
pub(crate) fn canonical_for(lib: &Library, r: &ItemRef) -> Result<MusicUri, ApiError> {
    if let Some(uri) = r.uri.as_deref().filter(|u| !u.trim().is_empty()) {
        return MusicUri::parse(uri).map_err(|e| ApiError::bad_request(format!("{uri}: {e}")));
    }
    if let Some(id) = r.track_id {
        let t = lib
            .get_track(TrackId(id))?
            .ok_or_else(|| ApiError::not_found(format!("track {id}")))?;
        return t.publishable_uri().cloned().ok_or_else(|| {
            ApiError::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                format!("“{}” is not matched to a song yet", t.title),
            )
        });
    }
    if let Some(id) = r.album_id {
        let a = lib
            .get_album(id)?
            .ok_or_else(|| ApiError::not_found(format!("album {id}")))?;
        // Its tags' release, else the one its identified songs agree on
        let release = match a.release_mbid {
            Some(m) => Some(m),
            None => lib.agreed_release(id)?,
        };
        return release.map(|mbid| MusicUri::Release { mbid }).ok_or_else(|| {
            ApiError::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                format!("“{}” has no MusicBrainz release id yet", a.title),
            )
        });
    }
    if let Some(id) = r.artist_id {
        let a = lib
            .get_artist(id)?
            .ok_or_else(|| ApiError::not_found(format!("artist {id}")))?;
        return a.mbid.map(|mbid| MusicUri::Artist { mbid }).ok_or_else(|| {
            ApiError::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                format!("“{}” has no MusicBrainz artist id yet", a.name),
            )
        });
    }
    Err(ApiError::bad_request(
        "give one of uri, track_id, album_id, artist_id",
    ))
}

/// Library songs without a MusicBrainz id or ISRC, bookmarked on this node only (mn-infra:
/// Music Assistant's `star` failed on every other song of an untagged library). Albums and
/// artists MusicBrainz doesn't know yet are kept the same way (second review: bookmarking such an
/// album failed with "no MusicBrainz release id"). Library migration 15 renamed the keys from
/// `favourites.local*`.
const LOCAL_KEY: &str = "bookmarks.local";
const LOCAL_ALBUMS: &str = "bookmarks.local.albums";
const LOCAL_ARTISTS: &str = "bookmarks.local.artists";

fn local_of(lib: &Library, key: &str) -> Vec<i64> {
    lib.get_setting(key)
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_str(&v).ok())
        .unwrap_or_default()
}

pub(crate) fn local_ids(lib: &Library) -> Vec<i64> {
    local_of(lib, LOCAL_KEY)
}

/// How many bookmarks are kept on this node only (songs, albums and artists without an identity).
pub(crate) fn local_count(lib: &Library) -> u64 {
    [LOCAL_KEY, LOCAL_ALBUMS, LOCAL_ARTISTS]
        .iter()
        .map(|k| local_of(lib, k).len() as u64)
        .sum()
}

fn store_of(lib: &Library, key: &str, ids: &[i64]) -> Result<(), ApiError> {
    if ids.is_empty() {
        lib.delete_setting(key)?;
    } else {
        lib.set_setting(key, &serde_json::to_string(ids).expect("ids serialize"))?;
    }
    Ok(())
}

fn store_local(lib: &Library, ids: &[i64]) -> Result<(), ApiError> {
    store_of(lib, LOCAL_KEY, ids)
}

/// What a reference names when it has no identity yet: `(setting key, page key prefix, id)`.
fn unidentified(lib: &Library, r: &ItemRef) -> Result<Option<(&'static str, &'static str, i64)>, ApiError> {
    if r.uri.as_deref().is_some_and(|u| !u.trim().is_empty()) {
        return Ok(None);
    }
    if let Some(id) = r.track_id {
        let t = lib
            .get_track(TrackId(id))?
            .ok_or_else(|| ApiError::not_found(format!("track {id}")))?;
        return Ok(t.publishable_uri().is_none().then_some((LOCAL_KEY, "track", id)));
    }
    if let Some(id) = r.album_id {
        let a = lib
            .get_album(id)?
            .ok_or_else(|| ApiError::not_found(format!("album {id}")))?;
        return Ok(a.release_mbid.is_none().then_some((LOCAL_ALBUMS, "album", id)));
    }
    if let Some(id) = r.artist_id {
        let a = lib
            .get_artist(id)?
            .ok_or_else(|| ApiError::not_found(format!("artist {id}")))?;
        return Ok(a.mbid.is_none().then_some((LOCAL_ARTISTS, "artist", id)));
    }
    Ok(None)
}

/// Bookmark or unbookmark: a published bookmark, or (a song, album or artist not identified yet)
/// one kept on this node. Returns the key the page checks (`uri`, or `track:<id>`, `album:<id>`,
/// `artist:<id>` for a node-only one).
pub(crate) fn set(lib: &Library, r: &ItemRef, on: bool) -> Result<String, ApiError> {
    // A public Pubky post (someone's collection): bookmarked by its link
    if let Some(post) = r.uri.as_deref().and_then(pm_pubky::schemas::post_uri) {
        if on {
            add_uri(lib, &post)?;
        } else {
            lib.remove_bookmark(&post)?;
        }
        return Ok(post);
    }
    if let Some((key, kind, id)) = unidentified(lib, r)? {
        let mut ids = local_of(lib, key);
        ids.retain(|x| *x != id);
        if on {
            ids.push(id);
        }
        store_of(lib, key, &ids)?;
        return Ok(format!("{kind}:{id}"));
    }
    let uri = canonical_for(lib, r)?;
    if on {
        add(lib, uri.clone())?;
    } else {
        lib.remove_bookmark(&uri.to_url())?;
        // It may have been a node-only bookmark before it was identified
        for (key, id) in [
            (LOCAL_KEY, r.track_id),
            (LOCAL_ALBUMS, r.album_id),
            (LOCAL_ARTISTS, r.artist_id),
        ] {
            let Some(id) = id else { continue };
            let mut ids = local_of(lib, key);
            let n = ids.len();
            ids.retain(|x| *x != id);
            if ids.len() != n {
                store_of(lib, key, &ids)?;
            }
        }
    }
    Ok(uri.to_url())
}

/// [`set`] for a change a device made at `at` (Unix seconds) and sends later (an offline
/// bookmark). For a published bookmark, a clear older than the bookmark the node has is skipped
/// (the song was bookmarked again since), and a new bookmark keeps the time it was made.
/// Node-only bookmarks and bookmarks of posts have no time: the last change to arrive wins.
/// Returns the key and whether it is bookmarked now.
pub(crate) fn set_at(
    lib: &Library,
    r: &ItemRef,
    on: bool,
    at: Option<i64>,
) -> Result<(String, bool), ApiError> {
    let is_post = r.uri.as_deref().and_then(pm_pubky::schemas::post_uri).is_some();
    if let Some(at) = at.filter(|_| !is_post) {
        if unidentified(lib, r)?.is_none() {
            let uri = canonical_for(lib, r)?;
            let url = uri.to_url();
            let live = lib.bookmark_by_uri(&url)?.filter(|f| !f.deleted);
            match (on, live) {
                // Bookmarked after the second the clear was made in (within it, the clear wins)
                (false, Some(f)) if f.created_at >= at.saturating_add(1).saturating_mul(1_000_000) => {
                    return Ok((url, true))
                }
                (true, None) => {
                    let f = Bookmark {
                        created_at: at.clamp(0, pm_library::db::now_unix()) * 1_000_000,
                        ..Bookmark::new(uri)
                    };
                    lib.add_bookmark(&f.id, &url, f.created_at)?;
                    return Ok((url, true));
                }
                _ => {}
            }
        }
    }
    Ok((set(lib, r, on)?, on))
}

/// Node-only bookmarks identified since become ordinary ones (synced with the next sync).
fn promote_local(lib: &Library) -> Result<(), ApiError> {
    let ids = local_ids(lib);
    if ids.is_empty() {
        return Ok(());
    }
    let mut keep = Vec::new();
    for id in &ids {
        if let Some(t) = lib.get_track(TrackId(*id))? {
            match t.publishable_uri() {
                Some(u) => {
                    if lib.bookmark_by_uri(&u.to_url())?.is_none() {
                        add(lib, u.clone())?;
                    }
                }
                None => keep.push(*id),
            }
        }
    }
    if keep.len() != ids.len() {
        store_local(lib, &keep)?;
    }
    for (key, album) in [(LOCAL_ALBUMS, true), (LOCAL_ARTISTS, false)] {
        let ids = local_of(lib, key);
        if ids.is_empty() {
            continue;
        }
        let mut keep = Vec::new();
        for id in &ids {
            let uri = if album {
                match lib.get_album(*id)? {
                    Some(a) => a.release_mbid.map(|mbid| MusicUri::Release { mbid }),
                    None => continue,
                }
            } else {
                match lib.get_artist(*id)? {
                    Some(a) => a.mbid.map(|mbid| MusicUri::Artist { mbid }),
                    None => continue,
                }
            };
            match uri {
                Some(u) => {
                    if lib.bookmark_by_uri(&u.to_url())?.is_none() {
                        add(lib, u)?;
                    }
                }
                None => keep.push(*id),
            }
        }
        if keep.len() != ids.len() {
            store_of(lib, key, &keep)?;
        }
    }
    Ok(())
}

pub(crate) fn add(lib: &Library, uri: MusicUri) -> Result<BookmarkRow, pm_library::LibraryError> {
    let f = Bookmark::new(uri);
    lib.add_bookmark(&f.id, &f.uri.to_url(), f.created_at)
}

/// Bookmark a public post by its stored link ([`pm_pubky::schemas::post_uri`]).
fn add_uri(lib: &Library, uri: &str) -> Result<BookmarkRow, pm_library::LibraryError> {
    lib.add_bookmark(&Bookmark::id_of(uri), uri, pm_pubky::ids::now_micros())
}

/// Every bookmark, joined to the library where it is present.
pub(crate) fn collect(lib: &Library) -> Result<Bookmarks, ApiError> {
    collect_with(lib, None, &[])
}

fn collect_with(
    lib: &Library,
    acc: Option<&crate::discover::ServiceAccess>,
    order: &[String],
) -> Result<Bookmarks, ApiError> {
    promote_local(lib)?;
    let mut out = Bookmarks::default();
    for id in local_ids(lib) {
        if let Some(t) = lib.get_track(TrackId(id))? {
            out.uris.push(format!("track:{id}"));
            out.tracks.push(t);
        }
    }
    for id in local_of(lib, LOCAL_ALBUMS) {
        if let Some(a) = lib.get_album(id)? {
            out.uris.push(format!("album:{id}"));
            out.albums.push(a);
        }
    }
    for id in local_of(lib, LOCAL_ARTISTS) {
        if let Some(a) = lib.get_artist(id)? {
            out.uris.push(format!("artist:{id}"));
            out.artists.push(a);
        }
    }
    join_with(
        lib,
        acc,
        order,
        lib.list_bookmarks()?.into_iter().map(|r| r.uri),
        &mut out,
    )?;
    Ok(out)
}

/// Bookmarked URIs (their stored form) joined to the library where it has them: songs, albums
/// Bookmarked URIs (their stored form) joined to the library where it has them: songs, albums
/// and artists; posts and the rest merged by exact song identity and play order.
pub(crate) fn join(
    lib: &Library,
    uris: impl Iterator<Item = String>,
    out: &mut Bookmarks,
) -> Result<(), ApiError> {
    let order = crate::play_from::global_order(lib);
    join_with(lib, None, &order, uris, out)
}

/// Bookmarked URIs (their stored form) joined to the library where it has them: songs, albums
/// and artists; posts and the rest merged by exact song identity and play order.
fn join_with(
    lib: &Library,
    acc: Option<&crate::discover::ServiceAccess>,
    order: &[String],
    uris: impl Iterator<Item = String>,
    out: &mut Bookmarks,
) -> Result<(), ApiError> {
    use pm_pubky::song_identity::{IdentityGrouper, SongKeys};

    struct PendingSong {
        uris: Vec<String>,
        lib_track: Option<pm_model::Track>,
    }

    let mut pending_songs: Vec<(SongKeys, PendingSong)> = Vec::new();
    let lib_pos = order.iter().position(|s| s == "library").unwrap_or(usize::MIN);
    for stored in uris {
        out.uris.push(stored.clone());
        let Ok(uri) = MusicUri::parse(&stored) else {
            if pm_pubky::schemas::post_uri(&stored).is_some() {
                out.posts.push(stored);
            } else {
                let mut k = SongKeys::default();
                k.add_url(&stored);
                pending_songs.push((
                    k,
                    PendingSong {
                        uris: vec![stored],
                        lib_track: None,
                    },
                ));
            }
            continue;
        };
        match &uri {
            MusicUri::Recording { .. } | MusicUri::Isrc { .. } | MusicUri::Service(_) => {
                let matched_track = crate::song_identity::matching_library_tracks(lib, &stored, None)
                    .into_iter()
                    .next();
                let mut k = crate::song_identity::keys_for_entry(lib, &stored, None, None, None);
                if let Some(tid) = matched_track.as_ref().and_then(|t| t.id) {
                    let tk = format!("lib:{}", tid.0);
                    if !k.svcs.contains(&tk) {
                        k.svcs.push(tk);
                    }
                }
                pending_songs.push((
                    k,
                    PendingSong {
                        uris: vec![stored],
                        lib_track: matched_track,
                    },
                ));
            }
            MusicUri::Release { mbid } => match lib.album_by_release_mbid(*mbid)? {
                Some(a) => out.albums.push(a),
                None => out.other.push(stored),
            },
            MusicUri::Artist { mbid } => match lib.artist_by_mbid(*mbid)? {
                Some(a) => out.artists.push(a),
                None => out.other.push(stored),
            },
            MusicUri::ReleaseGroup { .. } => out.other.push(stored),
        }
    }

    if !pending_songs.is_empty() {
        let mut grouper: IdentityGrouper<PendingSong> = IdentityGrouper::new();
        for (k, ps) in pending_songs {
            grouper.insert_with(&k, ps, |kept, mut inc| {
                for u in inc.uris.drain(..) {
                    if !kept.uris.contains(&u) {
                        kept.uris.push(u);
                    }
                }
                if kept.lib_track.is_none() {
                    kept.lib_track = inc.lib_track;
                }
            });
        }
        let rank_url = |u: &str| -> (usize, usize) {
            if let Some(a) = acc {
                if let Some(l) = crate::discover::service_link(u, false) {
                    let tier = match crate::discover::access(a, l.service) {
                        crate::discover::Access::Full => 0usize,
                        crate::discover::Access::External => 1usize,
                        _ => 2usize,
                    };
                    let pos = order.iter().position(|o| o == l.service).unwrap_or(usize::MAX);
                    return (tier, pos);
                }
            }
            (3, usize::MAX)
        };
        let rank_entry = |u: &str, has_lib: bool| -> (usize, usize) {
            if let Some(a) = acc {
                if let Some(l) = crate::discover::service_link(u, false) {
                    let access = crate::discover::access(a, l.service);
                    let tier = match access {
                        crate::discover::Access::Full => 0usize,
                        crate::discover::Access::External => 1usize,
                        _ => 2usize,
                    };
                    let pos = order.iter().position(|o| o == l.service).unwrap_or(usize::MAX);
                    if has_lib && (!matches!(access, crate::discover::Access::Full) || pos >= lib_pos) {
                        return (0, lib_pos);
                    }
                    return (tier, pos);
                }
            }
            if has_lib {
                (0, lib_pos)
            } else {
                (3, usize::MAX)
            }
        };
        for mut g in grouper.finish() {
            let mut ranked = g.uris.clone();
            ranked.sort_by_key(|u| rank_url(u));
            let best_url = ranked.into_iter().next().unwrap_or_default();
            if best_url.is_empty() {
                continue;
            }
            let lib_wins = if let Some(t) = &g.lib_track {
                let (best_tier, best_pos) = rank_entry(&best_url, true);
                let lib_key = (0usize, lib_pos);
                let service_beats_lib = best_tier == 0
                    && best_pos < lib_pos
                    && crate::discover::service_link(&best_url, false).is_some_and(|l| {
                        acc.is_some_and(|a| {
                            crate::discover::access(a, l.service) == crate::discover::Access::Full
                        })
                    });
                if !service_beats_lib || best_key_is_lib(lib_key, (best_tier, best_pos)) {
                    let tid = t.id.map(|i| i.0);
                    if !tid.is_some_and(|id| out.tracks.iter().any(|x| x.id.map(|i| i.0) == Some(id))) {
                        out.tracks.push(t.clone());
                    }
                    if let Some(id) = tid {
                        let group_uris = {
                            let mut u = g.uris.clone();
                            u.sort();
                            u.dedup();
                            u
                        };
                        if group_uris.len() > 1 {
                            out.groups.insert(format!("track:{id}"), group_uris);
                        }
                    }
                    true
                } else {
                    false
                }
            } else {
                false
            };
            if lib_wins {
                continue;
            }
            g.uris.sort();
            g.uris.dedup();
            if g.uris.len() > 1 {
                out.groups.insert(best_url.clone(), g.uris);
            }
            if !out.other.contains(&best_url) {
                out.other.push(best_url);
            }
        }
    }
    Ok(())
}

fn best_key_is_lib(lib_key: (usize, usize), other_key: (usize, usize)) -> bool {
    lib_key <= other_key
}

/// Library track ids matching any track URI in `uris`.
pub(crate) fn join_track_ids(
    lib: &Library,
    uris: &[String],
) -> Result<std::collections::HashSet<i64>, ApiError> {
    let mut ids = std::collections::HashSet::new();
    for raw in uris {
        let Ok(uri) = MusicUri::parse(raw) else {
            continue;
        };
        if matches!(
            uri,
            MusicUri::Recording { .. } | MusicUri::Isrc { .. } | MusicUri::Service(_)
        ) {
            for t in crate::song_identity::matching_library_tracks(lib, raw, None) {
                if let Some(id) = t.id {
                    ids.insert(id.0);
                }
            }
        }
    }
    Ok(ids)
}

/// What a listener's bookmark keeps: a post's link or the canonical URL. A song, album or artist
/// not identified yet can't be one (node-only bookmarks belong to the owner's library): 422.
fn listener_uri(lib: &Library, r: &ItemRef) -> Result<String, ApiError> {
    if let Some(post) = r.uri.as_deref().and_then(pm_pubky::schemas::post_uri) {
        return Ok(post);
    }
    Ok(canonical_for(lib, r)?.to_url())
}

/// A listener's caller key, when the request is a listener's.
fn listener(c: &Caller) -> Option<&str> {
    (c.role == Role::Listener).then_some(c.key.as_deref()).flatten()
}

/// `GET /v1/bookmarks` (and the deprecated `/v1/favourites`): the caller's own. A listener's
/// come from their homeserver (personal.rs), with `homeserver` saying where they stand.
#[derive(Debug, Default, serde::Deserialize)]
pub(crate) struct BookmarksQuery {
    #[serde(default)]
    merge: Option<String>,
}

/// `GET /v1/bookmarks` and `GET /v1/favourites` (`?merge=1` coalesces duplicate entries).
pub(crate) async fn list(
    State(s): State<Arc<NodeState>>,
    axum::Extension(c): axum::Extension<Caller>,
    Query(q): Query<BookmarksQuery>,
) -> ApiResult<Bookmarks> {
    let merge = matches!(q.merge.as_deref(), Some("1" | "true"));
    let acc = crate::discover::service_access(&s);
    if let Some(key) = listener(&c) {
        let (uris, state) = crate::personal::bookmark_uris(&s, key).await?;
        let mut out = {
            let lib = s.library.lock().expect("library poisoned");
            let order = crate::play_from::global_order(&lib);
            let mut out = Bookmarks::default();
            if merge {
                join_with(&lib, Some(&acc), &order, uris.into_iter(), &mut out)?;
            } else {
                join_with(&lib, None, &order, uris.into_iter(), &mut out)?;
                // Legacy unmerged view: expand any grouped `other` rows individually so old apps can delete each.
                for (w, members) in std::mem::take(&mut out.groups) {
                    if w.starts_with("track:") {
                        continue;
                    }
                    for m in members {
                        if !out.other.contains(&m) {
                            out.other.push(m);
                        }
                    }
                }
            }
            out.homeserver = Some(state);
            out
        };
        let sched: Vec<String> = out
            .uris
            .iter()
            .filter(|u| u.starts_with("http"))
            .cloned()
            .collect();
        out.identity_pending = crate::song_identity::schedule_missing(&s, sched, false);
        return Ok(Json(out));
    }
    let mut out = {
        let lib = s.library.lock().expect("library poisoned");
        let order = crate::play_from::global_order(&lib);
        let mut out = collect_with(&lib, merge.then_some(&acc), &order)?;
        if !merge {
            for (w, members) in std::mem::take(&mut out.groups) {
                if w.starts_with("track:") {
                    continue;
                }
                for m in members {
                    if !out.other.contains(&m) {
                        out.other.push(m);
                    }
                }
            }
        }
        out
    };
    let sched: Vec<String> = out
        .uris
        .iter()
        .filter(|u| u.starts_with("http"))
        .cloned()
        .collect();
    out.identity_pending = crate::song_identity::schedule_missing(&s, sched, false);
    Ok(Json(out))
}

/// `PUT /v1/bookmarks {uri | track_id | album_id | artist_id}`.
pub(crate) async fn put(
    State(s): State<Arc<NodeState>>,
    axum::Extension(c): axum::Extension<Caller>,
    Json(r): Json<ItemRef>,
) -> Result<Response, ApiError> {
    change(&s, &c, &r, true).await
}

/// `DELETE /v1/bookmarks?uri=|track_id=|album_id=|artist_id=`.
pub(crate) async fn delete(
    State(s): State<Arc<NodeState>>,
    axum::Extension(c): axum::Extension<Caller>,
    Query(r): Query<ItemRef>,
) -> Result<Response, ApiError> {
    change(&s, &c, &r, false).await
}

/// A bookmark set or cleared: on the owner's (the library, then their sync), or on a
/// listener's own homeserver.
async fn change(s: &Arc<NodeState>, c: &Caller, r: &ItemRef, on: bool) -> Result<Response, ApiError> {
    let resolved_ref =
        if on && !r.verbatim && r.track_id.is_none() && r.album_id.is_none() && r.artist_id.is_none() {
            if let Some(u) = r.uri.as_deref().filter(|u| !u.trim().is_empty()) {
                let res = crate::song_identity::resolve_save_target(s, u).await;
                Some(ItemRef {
                    uri: Some(res.url),
                    ..r.clone()
                })
            } else {
                None
            }
        } else {
            None
        };
    let r = resolved_ref.as_ref().unwrap_or(r);
    if let Some(key) = listener(c) {
        let uri = listener_uri(&s.library.lock().expect("library poisoned"), r)?;
        if on {
            crate::suggested_tags::mark_wanted_uri(s, &uri, key, "track", "bookmark", None, &[]);
        }
        return crate::personal::set_bookmark(s, key, uri, on, r.at).await;
    }
    let (uri, on) = {
        let lib = s.library.lock().expect("library poisoned");
        let res = set_at(&lib, r, on, r.at)?;
        if res.1 {
            if let Some(post) = pm_pubky::schemas::post_uri(&res.0) {
                let _ = clear_not_collection(&lib, &post);
            }
        }
        res
    };
    if on {
        if let Some(tid) = r.track_id {
            crate::suggested_tags::mark_wanted_track_id(s, tid, "", "bookmark");
        } else {
            crate::suggested_tags::mark_wanted_uri(s, &uri, "", "track", "bookmark", None, &[]);
        }
    }
    crate::shared::invalidate_following_cache(s, None);
    crate::home::invalidate_caller(s, None, &["following", "trending-songs", "new"]);
    s.notify_library();
    Ok(Json(BookmarkChanged::new(uri, on)).into_response())
}

const KNOWN_COLLECTIONS_KEY: &str = "bookmarks.known_collections";
const NOT_COLLECTIONS_KEY: &str = "bookmarks.not_collections";
const KNOWN_RECENT_KEY: &str = "bookmarks.known_recent";
const UNKNOWN_TRIED_KEY: &str = "bookmarks.unknown_tried";
const RECENT_GRACE_SECS: i64 = 300;
const DAY_SECS: i64 = 86_400;

#[derive(serde::Deserialize)]
#[serde(untagged)]
enum StoredNotCols {
    Timed(std::collections::HashMap<String, i64>),
    Legacy(Vec<String>),
}

fn load_not_collections_map(lib: &pm_library::Library) -> std::collections::HashMap<String, i64> {
    let now = pm_library::db::now_unix();
    match lib
        .get_setting(NOT_COLLECTIONS_KEY)
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str::<StoredNotCols>(&s).ok())
    {
        Some(StoredNotCols::Timed(m)) => m,
        Some(StoredNotCols::Legacy(v)) => {
            let map: std::collections::HashMap<String, i64> =
                v.into_iter().map(|u| (u, now + DAY_SECS)).collect();
            let _ = save_not_collections_map(lib, &map);
            map
        }
        None => Default::default(),
    }
}

pub(crate) fn clear_not_collection(lib: &pm_library::Library, uri: &str) -> Result<(), ApiError> {
    let mut map = load_not_collections_map(lib);
    if map.remove(uri).is_some() {
        save_not_collections_map(lib, &map)?;
    }
    Ok(())
}

fn save_not_collections_map(
    lib: &pm_library::Library,
    map: &std::collections::HashMap<String, i64>,
) -> Result<(), ApiError> {
    if map.is_empty() {
        let _ = lib.delete_setting(NOT_COLLECTIONS_KEY);
    } else {
        lib.set_setting(
            NOT_COLLECTIONS_KEY,
            &serde_json::to_string(map).expect("not_collections serialize"),
        )?;
    }
    Ok(())
}

fn load_time_map(lib: &pm_library::Library, key: &str) -> std::collections::HashMap<String, i64> {
    lib.get_setting(key)
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_time_map(
    lib: &pm_library::Library,
    key: &str,
    map: &std::collections::HashMap<String, i64>,
) -> Result<(), ApiError> {
    if map.is_empty() {
        let _ = lib.delete_setting(key);
    } else {
        lib.set_setting(key, &serde_json::to_string(map).expect("time map serialize"))?;
    }
    Ok(())
}

/// Public post URIs that this node has confirmed (by reading them) to be music collections.
pub(crate) fn known_collections(lib: &pm_library::Library) -> std::collections::HashSet<String> {
    lib.get_setting(KNOWN_COLLECTIONS_KEY)
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

/// Public post URIs confirmed NOT to be music collections (or temporarily skipped after 404/unreadable)
/// whose retry deadline has not yet passed (`s M6` / `l L4`).
pub(crate) fn not_collections(lib: &pm_library::Library) -> std::collections::HashSet<String> {
    let now = pm_library::db::now_unix();
    load_not_collections_map(lib)
        .into_iter()
        .filter_map(|(u, until)| (until > now).then_some(u))
        .collect()
}

pub(crate) fn unknown_tried(lib: &pm_library::Library) -> std::collections::HashMap<String, i64> {
    load_time_map(lib, UNKNOWN_TRIED_KEY)
}

pub(crate) fn record_unknown_tried(
    lib: &pm_library::Library,
    tried: &[String],
    active_bookmarks: Option<&std::collections::HashSet<String>>,
) -> Result<(), ApiError> {
    let now = pm_library::db::now_unix();
    let mut map = load_time_map(lib, UNKNOWN_TRIED_KEY);
    let before = map.len();
    for u in tried {
        map.insert(u.clone(), now);
    }
    if let Some(active) = active_bookmarks {
        map.retain(|u, _| active.contains(u));
    }
    if !tried.is_empty() || map.len() != before {
        save_time_map(lib, UNKNOWN_TRIED_KEY, &map)?;
    }
    Ok(())
}

fn save_uri_set(
    lib: &pm_library::Library,
    key: &str,
    set: &std::collections::HashSet<String>,
) -> Result<(), ApiError> {
    if set.is_empty() {
        let _ = lib.delete_setting(key);
    } else {
        let mut list: Vec<&String> = set.iter().collect();
        list.sort();
        lib.set_setting(key, &serde_json::to_string(&list).expect("uri set serialize"))?;
    }
    Ok(())
}

/// Record newly confirmed public collection post URIs on the owner's node, optionally pruning
/// any entries no longer in `active_bookmarks` (keeping recent confirmations for 5 min so an
/// overlapping bookmark sync cannot erase them before Follow lands).
pub(crate) fn mark_known_collections(
    lib: &pm_library::Library,
    add: &[String],
    active_bookmarks: Option<&std::collections::HashSet<String>>,
) -> Result<(), ApiError> {
    let now = pm_library::db::now_unix();
    let mut set = known_collections(lib);
    let mut recent = load_time_map(lib, KNOWN_RECENT_KEY);
    let recent_before = recent.len();
    recent.retain(|_, until| *until > now);
    let mut changed = false;
    for u in add {
        if set.insert(u.clone()) {
            changed = true;
        }
        recent.insert(u.clone(), now + RECENT_GRACE_SECS);
    }
    if let Some(active) = active_bookmarks {
        let before = set.len();
        set.retain(|u| active.contains(u) || recent.get(u).is_some_and(|until| *until > now));
        if set.len() != before {
            changed = true;
        }
    }
    if !add.is_empty() || recent.len() != recent_before {
        save_time_map(lib, KNOWN_RECENT_KEY, &recent)?;
    }
    if changed {
        save_uri_set(lib, KNOWN_COLLECTIONS_KEY, &set)?;
    }
    if !add.is_empty() || active_bookmarks.is_some() {
        let mut not_cols = load_not_collections_map(lib);
        let before = not_cols.len();
        for u in add {
            not_cols.remove(u);
        }
        if let Some(active) = active_bookmarks {
            not_cols.retain(|u, until| active.contains(u) && *until > now);
        }
        if not_cols.len() != before {
            save_not_collections_map(lib, &not_cols)?;
        }
    }
    Ok(())
}

/// Record bookmarked posts temporarily skipped by `/shared/following` with their retry timestamp
/// (7 days for another post kind, 1 day for unreadable/404; nothing for timeouts/5xx, `s M6`).
pub(crate) fn mark_not_collections_timed(
    lib: &pm_library::Library,
    add: &[(String, i64)],
    active_bookmarks: Option<&std::collections::HashSet<String>>,
) -> Result<(), ApiError> {
    if add.is_empty() && active_bookmarks.is_none() {
        return Ok(());
    }
    let now = pm_library::db::now_unix();
    let known = known_collections(lib);
    let mut not_cols = load_not_collections_map(lib);
    let before = not_cols.len();
    not_cols.retain(|_, until| *until > now);
    let mut updated = not_cols.len() != before;
    for (u, ttl_secs) in add {
        if !known.contains(u) {
            let until = now + (*ttl_secs).max(0);
            if not_cols.get(u).copied() != Some(until) {
                not_cols.insert(u.clone(), until);
                updated = true;
            }
        }
    }
    if let Some(active) = active_bookmarks {
        let n = not_cols.len();
        not_cols.retain(|u, until| active.contains(u) && *until > now);
        updated |= not_cols.len() != n;
    }
    if updated {
        save_not_collections_map(lib, &not_cols)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_for_unmatched_track_has_no_question_mark_hint() {
        let lib = Library::open_in_memory().unwrap();
        let t = crate::tests::untagged_track(
            std::path::PathBuf::from("/music/unmatched.flac"),
            "Unmatched Tune",
            "Artist",
        );
        let tid = lib.upsert_track(&t).unwrap().0;
        let err = canonical_for(
            &lib,
            &ItemRef {
                uri: None,
                track_id: Some(tid),
                album_id: None,
                artist_id: None,
                at: None,
                verbatim: false,
            },
        )
        .unwrap_err();
        assert_eq!(err.status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(err.message, "“Unmatched Tune” is not matched to a song yet");
        assert!(
            !err.message.contains("press the ?"),
            "stale ? hint in: {}",
            err.message
        );
    }

    #[test]
    fn join_track_ids_matches_service_and_isrc_uris_via_song_identity() {
        let lib = Library::open_in_memory().unwrap();
        let mbid: pm_model::Mbid = "41111111-1111-4111-8111-111111111101".parse().unwrap();
        let mut t1 = crate::tests::untagged_track(
            std::path::PathBuf::from("/music/song-a.flac"),
            "Matched Song",
            "Artist",
        );
        t1.isrc = Some("GBLST0000099".parse().unwrap());
        t1.recording_mbid = Some(mbid);
        let id1 = lib.upsert_track(&t1).unwrap().0;

        let mut t2 = crate::tests::untagged_track(
            std::path::PathBuf::from("/music/song-b.flac"),
            "Matched Song",
            "Artist",
        );
        t2.isrc = Some("GBLST0000099".parse().unwrap());
        t2.recording_mbid = Some(mbid);
        let id2 = lib.upsert_track(&t2).unwrap().0;

        crate::song_identity::save_link_identity(
            &lib,
            "https://tidal.com/track/909",
            Some("GBLST0000099"),
            None,
            None,
        );
        let matched = join_track_ids(
            &lib,
            &[
                "https://tidal.com/track/909".to_string(),
                "https://musicbrainz.org/isrc/GBLST0000099".to_string(),
            ],
        )
        .unwrap();
        assert!(
            matched.contains(&id1),
            "must include first library file: {matched:?}"
        );
        assert!(
            matched.contains(&id2),
            "must include second library file: {matched:?}"
        );
    }
}
