//! Collections other people share on Pubky (`/pub/social/v1/posts/`, published by any v1 client):
//! list someone's, open one (its items joined to this library, or where each song plays from on
//! this node), play it, or save a private copy. Their data is hostile input:
//! [`pm_pubky::v1::read_public_playlist`] validates it.
//!
//! They are read from the person's homeserver directly, by their key.
// TODO(nexus): list them from our Nexus fork once it indexes collections (a query instead of one
// request per collection), and keep the homeserver read for opening one.

use crate::state::NodeState;
use crate::types::*;
use crate::{ApiError, ApiResult};
use axum::extract::{Extension, Path, Query, State};
use axum::http::StatusCode;
use axum::Json;
use pm_pubky::collections_util::{self as util, Found, ReadError};
pub use pm_pubky::collections_util::{parse_link, parse_post, parse_social_post, LIST_MAX};
use pm_pubky::homeserver::{ListBounds, NodeHomeserver};
use pm_pubky::{v1, Playlist, Visibility};
use serde::Serialize;
use std::sync::Arc;

/// A test-sized shared listing: this many entries when not 0 (the pages follow), so a test
/// needs a few hundred posts, not thousands.
pub static SHARED_ENTRIES_FOR_TESTS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// How far someone else's homeserver is listed: their newest posts ([`ListBounds::SHARED`]).
fn bounds() -> ListBounds {
    let b = ListBounds::SHARED;
    match SHARED_ENTRIES_FOR_TESTS.load(std::sync::atomic::Ordering::Relaxed) {
        0 => b,
        n => ListBounds {
            max_entries: n,
            max_pages: n.div_ceil(pm_pubky::homeserver::LIST_LIMIT as usize),
            ..b
        },
    }
}

fn read_err(e: ReadError) -> ApiError {
    match e {
        ReadError::NotFound(m) => ApiError::not_found(m),
        ReadError::Unprocessable(m) => ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, m),
        ReadError::BadGateway(m) => ApiError::new(StatusCode::BAD_GATEWAY, m),
    }
}

fn homeserver(s: &NodeState) -> Result<NodeHomeserver, ApiError> {
    match s.sync_handle() {
        Some(h) => Ok(h.homeserver().clone()),
        None => s
            .homeserver()
            .map_err(|e| ApiError::new(StatusCode::BAD_GATEWAY, e.to_string())),
    }
}

fn user_of(raw: &str) -> Result<(String, v1::PubkyId), ApiError> {
    let (key, _) = parse_link(raw).ok_or_else(|| ApiError::bad_request("not a Pubky key or link"))?;
    let owner =
        v1::PubkyId::try_from(key.as_str()).map_err(|e| ApiError::bad_request(format!("{key}: {e}")))?;
    Ok((key, owner))
}

/// Someone's shared collections, newest edit first: their newest public posts (the listing is
/// bounded, [`ListBounds::SHARED`]) are read newest edit first,
/// [`pm_pubky::homeserver::FETCH_AT_ONCE`] at a time, until [`LIST_MAX`] collections are found
/// or [`READ_MAX`] posts were read.
async fn read_all(
    s: &NodeState,
    key: &str,
    owner: &v1::PubkyId,
) -> Result<Found<(String, Playlist)>, ApiError> {
    let hs = homeserver(s)?;
    util::read_all_public(&hs, key, owner, bounds())
        .await
        .map_err(read_err)
}

#[cfg(test)]
async fn gather<P, T, E, F, Fut>(posts: Vec<P>, complete: bool, read: F) -> Found<T>
where
    P: Clone,
    F: Fn(P) -> Fut,
    Fut: std::future::Future<Output = Result<Option<T>, E>>,
{
    util::gather(posts, complete, read).await
}

/// The answer to a listing of someone's collections. Nothing found while posts couldn't be read
/// is an error (their homeserver didn't answer), not "no shared playlists"; collections found
/// while some posts couldn't be read, or the listing was cut, carry `x-partial: 1`, so the page
/// says the list may miss some.
fn answer<T: serde::Serialize>(found: Found<T>) -> Result<axum::response::Response, ApiError> {
    use axum::response::IntoResponse;
    if found.list.is_empty() && found.failed > 0 {
        return Err(ApiError::new(
            StatusCode::BAD_GATEWAY,
            format!(
                "their homeserver: {} of their posts couldn't be read, so their shared playlists can't be listed",
                found.failed
            ),
        ));
    }
    let partial = found.failed > 0 || found.cut;
    let mut r = Json(found.list).into_response();
    if partial {
        r.headers_mut()
            .insert(PARTIAL, axum::http::HeaderValue::from_static("1"));
    }
    Ok(r)
}

/// Set on a listing that may miss some collections ([`answer`]).
const PARTIAL: &str = "x-partial";

#[cfg(test)]
tokio::task_local! {
    pub(crate) static MOCK_READ_ONE_WAIT: (String, std::sync::Arc<tokio::sync::Notify>);
    pub(crate) static TEST_FETCH_DEADLINE: std::time::Duration;
}

/// One post by id: only that post's folder (`{posts_dir}{id}/`, its versions) is listed, so a
/// post older than the newest ones the bounded account listing keeps still opens.
async fn read_one(s: &NodeState, key: &str, owner: &v1::PubkyId, id: &str) -> Result<Playlist, ApiError> {
    if v1::micros_of(id).is_none() {
        return Err(ApiError::not_found("no shared playlist with that id"));
    }
    #[cfg(test)]
    let hook = { s.following_read_hook.lock().expect("following_read_hook").clone() };
    #[cfg(test)]
    if let Some(hook) = hook {
        return hook(key.to_string(), id.to_string()).await;
    }
    #[cfg(test)]
    if let Ok((wait_key, notify)) = MOCK_READ_ONE_WAIT.try_with(|v| v.clone()) {
        if key == wait_key {
            notify.notified().await;
        }
    }
    #[cfg(test)]
    if let Ok(mock) = MOCK_READ_ONE.try_with(|f| f.clone()) {
        return mock(key, id);
    }
    let hs = homeserver(s)?;
    let dir = format!("{}{id}/", v1::posts_dir(v1::Root::Pub, v1::SOCIAL_NAMESPACE));
    let listing = hs
        .list_tree(key, &dir, Visibility::Public, None, bounds())
        .await
        .map_err(|e| ApiError::new(StatusCode::BAD_GATEWAY, format!("their homeserver: {e}")))?;
    let heads = v1::heads(listing.entries);
    let head = heads
        .get(id)
        .ok_or_else(|| ApiError::not_found("no shared playlist with that id (it may be private again)"))?;
    let bytes = hs
        .get_bytes(key, &head.path, Visibility::Public, None)
        .await
        .map_err(|e| ApiError::new(StatusCode::BAD_GATEWAY, format!("their homeserver: {e}")))?;
    v1::read_public_playlist(&bytes, id, &head.edit_id, owner).ok_or_else(|| {
        let msg = if v1::is_other_social_post_kind(&bytes) {
            "that post is not a music collection"
        } else {
            "that post is not a playlist this node can read"
        };
        ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, msg)
    })
}

#[cfg(test)]
tokio::task_local! {
    pub(crate) static MOCK_READ_ONE: std::sync::Arc<
        dyn Fn(&str, &str) -> Result<Playlist, ApiError> + Send + Sync,
    >;
}

/// A public collection's name, for "In collections" on item pages: one read of the author's
/// homeserver; `None` when it can't be read (the row then names the author).
pub(crate) async fn collection_name(s: &NodeState, key: &str, id: &str) -> Option<String> {
    let (key, owner) = user_of(key).ok()?;
    read_one(s, &key, &owner, id).await.ok().map(|p| p.name)
}

fn summary(key: &str, id: &str, p: &Playlist) -> SharedPlaylistSummary {
    SharedPlaylistSummary {
        user: key.to_string(),
        id: id.to_string(),
        link: format!("pubky://{key}/pub/social/v1/posts/{id}"),
        name: p.name.clone(),
        description: p.description.clone(),
        items: p.items.len(),
        updated_at: p.updated_at,
        layout: p.layout.clone().unwrap_or_else(|| "list".into()),
        tracks_only: p.is_tracks_only(),
    }
}

async fn record_collection_marks(
    s: &NodeState,
    caller: &crate::accounts::Caller,
    add_known: &[String],
    add_not: &[(String, i64)],
) {
    if add_known.is_empty() && add_not.is_empty() {
        return;
    }
    if caller.role == crate::accounts::Role::Listener {
        if let Some(key) = caller.key.as_deref() {
            let _ = crate::personal::mark_collection_marks(s, key, add_known, add_not);
        }
    } else if caller.role == crate::accounts::Role::Owner {
        let lib = s.library.lock().expect("library poisoned");
        let _ = crate::bookmarks::mark_known_collections(&lib, add_known, None);
        let _ = crate::bookmarks::mark_not_collections_timed(&lib, add_not, None);
    }
}

async fn record_known_collections(s: &NodeState, caller: &crate::accounts::Caller, add: &[String]) {
    record_collection_marks(s, caller, add, &[]).await;
}

/// `GET /v1/shared/{user}/collections` (and `/playlists`, the same list): someone's public
/// collections, newest edit first.
pub(crate) async fn list_collections(
    State(s): State<Arc<NodeState>>,
    axum::Extension(caller): axum::Extension<crate::accounts::Caller>,
    Path(user): Path<String>,
) -> Result<axum::response::Response, ApiError> {
    list(State(s), axum::Extension(caller), Path(user)).await
}

/// `GET /v1/shared/{user}/collections/{id}`: one public collection, every item joined to this
/// library.
pub(crate) async fn get_collection(
    State(s): State<Arc<NodeState>>,
    axum::Extension(caller): axum::Extension<crate::accounts::Caller>,
    Path((user, id)): Path<(String, String)>,
) -> ApiResult<SharedCollection> {
    let (key, owner) = user_of(&user)?;
    let p = read_one(&s, &key, &owner, &id).await?;
    let s_ref = summary(&key, &id, &p);
    record_known_collections(&s, &caller, std::slice::from_ref(&s_ref.link)).await;
    let entries = crate::playlists::entries(&s.library.lock().expect("library poisoned"), &p);
    Ok(Json(SharedCollection {
        summary: s_ref,
        entries,
    }))
}

/// A followed shared collection (private bookmark of its `pubky://` link), read live so
/// changes on the author's homeserver show automatically.
#[derive(Debug, Clone, Serialize)]
pub struct FollowedCollection {
    pub user: String,
    pub id: String,
    pub link: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub items: usize,
    pub covers: Vec<String>,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub gone: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unchecked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// Read public social collection posts (`(user_z32, post_id)` pairs), bounded to 5s per homeserver
/// and 12s overall, capping both total reads and collections read per author, joined to local library covers.
pub(crate) async fn fetch_post_collections_limited(
    s: &Arc<NodeState>,
    pairs: Vec<(String, String)>,
    max_total: usize,
    max_per_author: usize,
) -> Vec<FollowedCollection> {
    let targets = util::followed_targets_limited(pairs, max_total, max_per_author);
    let s_fetch = s.clone();
    let reads = fetch_following(targets, Vec::new(), move |key, owner, id| {
        let s = s_fetch.clone();
        async move { read_one(&s, &key, &owner, &id).await }
    })
    .await;
    let lib = s.library.lock().expect("library poisoned");
    build_followed(&lib, reads)
}

fn deserialize_flag<'de, D>(de: D) -> Result<bool, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw: Option<String> = serde::Deserialize::deserialize(de)?;
    Ok(matches!(
        raw.as_deref().map(str::trim),
        Some("1" | "true" | "TRUE" | "yes" | "")
    ))
}

#[derive(Debug, Default, serde::Deserialize)]
pub(crate) struct FollowingQuery {
    #[serde(default, deserialize_with = "deserialize_flag")]
    pub fresh: bool,
}

const FOLLOWING_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(30);
const UNCHECKED_BOOKMARKS: &str = "x-unchecked-bookmarks";

#[derive(Debug, Clone)]
pub(crate) struct FollowingCacheEntry {
    pub at: std::time::Instant,
    pub rows: Vec<FollowedCollection>,
    pub unchecked_bookmarks: usize,
}

fn following_answer(rows: Vec<FollowedCollection>, unchecked_bookmarks: usize) -> axum::response::Response {
    use axum::response::IntoResponse;
    let mut r = Json(rows).into_response();
    if unchecked_bookmarks > 0 {
        if let Ok(v) = axum::http::HeaderValue::from_str(&unchecked_bookmarks.to_string()) {
            r.headers_mut().insert(UNCHECKED_BOOKMARKS, v);
        }
    }
    r
}

pub(crate) fn invalidate_following_cache(s: &NodeState, listener_key: Option<&str>) {
    let k = match listener_key {
        Some(key) => format!("listener:{}", key.trim_start_matches("pubky")),
        None => "owner".to_string(),
    };
    let mut guard = s.following_cache.lock().expect("following cache");
    let entry = guard.entry(k).or_insert((0, None));
    entry.0 = entry.0.wrapping_add(1);
    entry.1 = None;
}

/// `GET /v1/shared/following`: the caller's followed collections (private bookmarks of
/// `pubky://.../posts/<id>` links), read live from each author's homeserver.
type FollowingTarget = (String, v1::PubkyId, String, String);

/// Put the reserved unread bookmarks FIRST in `targets` ahead of known collections so an
/// earlier author's cut or deadline cannot starve uninspected bookmarks (`l 2`).
fn prioritize_following_targets(
    known_targets: &mut Vec<FollowingTarget>,
    unknown_targets: &mut Vec<FollowingTarget>,
) -> (Vec<FollowingTarget>, Vec<FollowingTarget>, Vec<FollowingTarget>) {
    const UNKNOWN_RESERVE: usize = 10;
    let unknown_reserved = unknown_targets.len().min(UNKNOWN_RESERVE);
    let mut picked_unknown: Vec<FollowingTarget> = unknown_targets.drain(..unknown_reserved).collect();
    let known_cap = LIST_MAX.saturating_sub(picked_unknown.len());
    let rest_known = if known_targets.len() > known_cap {
        known_targets.split_off(known_cap)
    } else {
        Vec::new()
    };
    let picked_known = std::mem::take(known_targets);
    let room = LIST_MAX.saturating_sub(picked_unknown.len() + picked_known.len());
    picked_unknown.extend(unknown_targets.drain(..).take(room));
    (picked_known, picked_unknown, rest_known)
}

pub(crate) async fn following(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<crate::accounts::Caller>,
    Query(q): Query<FollowingQuery>,
) -> Result<axum::response::Response, ApiError> {
    if caller.role == crate::accounts::Role::Listener && caller.key.is_none() {
        return Ok(following_answer(Vec::new(), 0));
    }
    let cache_key = match caller.key.as_deref() {
        Some(k) if caller.role == crate::accounts::Role::Listener => {
            format!("listener:{}", k.trim_start_matches("pubky"))
        }
        _ => "owner".to_string(),
    };
    let start_gen = {
        let guard = s.following_cache.lock().expect("following cache");
        if let Some((gen_no, cached)) = guard.get(&cache_key) {
            if !q.fresh {
                if let Some(entry) = cached {
                    if entry.at.elapsed() < FOLLOWING_CACHE_TTL {
                        return Ok(following_answer(entry.rows.clone(), entry.unchecked_bookmarks));
                    }
                }
            }
            *gen_no
        } else {
            0
        }
    };

    let (posts, known_cols, not_cols, tried_map) = if caller.role == crate::accounts::Role::Listener {
        let Some(k) = caller.key.as_deref() else {
            return Ok(following_answer(Vec::new(), 0));
        };
        let (uris, _) = crate::personal::bookmark_uris(&s, k).await?;
        let mut out = Vec::new();
        for u in uris {
            if pm_pubky::schemas::post_uri(&u).is_some() {
                out.push(u);
            }
        }
        let known = crate::personal::bookmarked_known_collections(&s, k);
        let not_c = crate::personal::bookmarked_not_collections(&s, k);
        let tried = crate::personal::bookmarked_unknown_tried(&s, k);
        (out, known, not_c, tried)
    } else {
        let lib = s.library.lock().expect("library poisoned");
        let posts = crate::bookmarks::collect(&lib)?.posts;
        let known = crate::bookmarks::known_collections(&lib);
        let not_c = crate::bookmarks::not_collections(&lib);
        let tried = crate::bookmarks::unknown_tried(&lib);
        (posts, known, not_c, tried)
    };

    let mut known_targets: Vec<(String, v1::PubkyId, String, String)> = Vec::new();
    let mut unknown_targets: Vec<(String, v1::PubkyId, String, String)> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for raw in posts {
        let Some((key, id)) = parse_social_post(&raw) else {
            continue;
        };
        if !seen.insert((key.clone(), id.clone())) {
            continue;
        }
        let Ok(owner) = v1::PubkyId::try_from(key.as_str()) else {
            continue;
        };
        let link = format!("pubky://{key}/pub/social/v1/posts/{id}");
        if not_cols.contains(&link) {
            continue;
        }
        if known_cols.contains(&link) {
            known_targets.push((key, owner, id, link));
        } else {
            unknown_targets.push((key, owner, id, link));
        }
    }

    // Prioritize unknown bookmarks that haven't been tried lately so persistent failures/404s
    // never starve newer unknown collections across calls (`l M2`).
    unknown_targets.sort_by_key(|(_, _, _, link)| tried_map.get(link).copied().unwrap_or(0));
    let total_unknown = unknown_targets.len();

    // Reserve 10 of the 50 read slots FIRST for unread bookmarks so 50 known collections or an
    // earlier author's cut/12 s deadline never starves uninspected collections (`l 2`, `s M2`).
    const UNREADABLE_OR_404_TTL_SECS: i64 = 86_400;

    let mut active_post_links: std::collections::HashSet<String> =
        known_targets.iter().map(|t| t.3.clone()).collect();
    active_post_links.extend(unknown_targets.iter().map(|t| t.3.clone()));

    let (picked_known, picked_unknown, rest_known) =
        prioritize_following_targets(&mut known_targets, &mut unknown_targets);

    let s_fetch = s.clone();
    let fetched = fetch_following(picked_known, picked_unknown, move |key, owner, id| {
        let s = s_fetch.clone();
        async move { read_one(&s, &key, &owner, &id).await }
    })
    .await;

    let mut newly_confirmed = Vec::new();
    let mut newly_rejected: Vec<(String, i64)> = Vec::new();
    let mut tried_links = Vec::new();
    let mut answered_unknown = 0usize;
    let mut reads = Vec::with_capacity(fetched.len() + rest_known.len());
    for mut r in fetched {
        let is_known = known_cols.contains(&r.link);
        if !is_known && !r.unchecked {
            tried_links.push(r.link.clone());
        }
        if r.playlist.is_some() && !is_known {
            answered_unknown += 1;
            newly_confirmed.push(r.link.clone());
            reads.push(r);
        } else if let Some(ttl) = r.not_collection_ttl {
            if is_known {
                // Known collection returned 422 (e.g. newer version): keep visible with note (`l L4 b`).
                r.note = Some("This collection uses a newer version this node can’t read yet".into());
                reads.push(r);
            } else {
                answered_unknown += 1;
                newly_rejected.push((r.link, ttl));
            }
        } else if is_known {
            reads.push(r);
        } else if r.gone {
            answered_unknown += 1;
            newly_rejected.push((r.link, UNREADABLE_OR_404_TTL_SECS));
        }
        // Unknown bookmarked posts that failed or timed out without a definite answer stay out
        // and count toward `x-unchecked-bookmarks` below (`l M2`).
    }
    let unchecked_bookmarks = total_unknown.saturating_sub(answered_unknown);
    record_collection_marks(&s, &caller, &newly_confirmed, &newly_rejected).await;
    if caller.role == crate::accounts::Role::Listener {
        if let Some(k) = caller.key.as_deref() {
            crate::personal::record_bookmarked_unknown_tried(&s, k, &tried_links, Some(&active_post_links));
        }
    } else if caller.role == crate::accounts::Role::Owner {
        let lib = s.library.lock().expect("library poisoned");
        let _ = crate::bookmarks::record_unknown_tried(&lib, &tried_links, Some(&active_post_links));
    }
    for (user, _, id, link) in rest_known {
        reads.push(FollowedRead {
            user,
            id,
            link,
            playlist: None,
            gone: false,
            unchecked: true,
            not_collection_ttl: None,
            note: Some("Not checked yet".into()),
        });
    }

    let mut out = {
        let lib = s.library.lock().expect("library poisoned");
        build_followed(&lib, reads)
    };
    out.sort_by(|a, b| {
        a.unchecked
            .cmp(&b.unchecked)
            .then_with(|| b.updated_at.cmp(&a.updated_at))
            .then_with(|| a.name.cmp(&b.name))
    });
    {
        let mut guard = s.following_cache.lock().expect("following cache");
        let entry = guard.entry(cache_key).or_insert((0, None));
        if entry.0 == start_gen {
            entry.1 = Some(FollowingCacheEntry {
                at: std::time::Instant::now(),
                rows: out.clone(),
                unchecked_bookmarks,
            });
        }
    }
    Ok(following_answer(out, unchecked_bookmarks))
}

struct FollowedRead {
    user: String,
    id: String,
    link: String,
    playlist: Option<Playlist>,
    gone: bool,
    unchecked: bool,
    not_collection_ttl: Option<i64>,
    note: Option<String>,
}

async fn fetch_following_inner<F, Fut>(
    known_targets: Vec<FollowingTarget>,
    unknown_targets: Vec<FollowingTarget>,
    deadline: tokio::time::Instant,
    fetch: F,
) -> Vec<FollowedRead>
where
    F: Fn(String, v1::PubkyId, String) -> Fut + Clone + Send + Sync + 'static,
    Fut: std::future::Future<Output = Result<Playlist, ApiError>> + Send + 'static,
{
    use futures_util::StreamExt;
    let pending_meta: Vec<(String, String, String)> = unknown_targets
        .iter()
        .chain(known_targets.iter())
        .map(|(k, _, id, link)| (k.clone(), id.clone(), link.clone()))
        .collect();
    let mut done: std::collections::HashMap<(String, String), Option<FollowedRead>> =
        std::collections::HashMap::with_capacity(pending_meta.len());

    let group_by_author = |items: Vec<FollowingTarget>| -> Vec<Vec<FollowingTarget>> {
        let mut by_author: Vec<Vec<FollowingTarget>> = Vec::new();
        let mut author_idx: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
        for item in items {
            if let Some(&pos) = author_idx.get(&item.0) {
                by_author[pos].push(item);
            } else {
                author_idx.insert(item.0.clone(), by_author.len());
                by_author.push(vec![item]);
            }
        }
        by_author
    };

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let eval_one = |res: Result<Result<Playlist, ApiError>, tokio::time::error::Elapsed>,
                    key: String,
                    id: String,
                    link: String|
     -> ((String, String), Option<FollowedRead>, bool, bool) {
        match res {
            Ok(Ok(p)) => (
                (key.clone(), id.clone()),
                Some(FollowedRead {
                    user: key,
                    id,
                    link,
                    playlist: Some(p),
                    gone: false,
                    unchecked: false,
                    not_collection_ttl: None,
                    note: None,
                }),
                false,
                true,
            ),
            Ok(Err(e)) if e.status == StatusCode::NOT_FOUND => (
                (key.clone(), id.clone()),
                Some(FollowedRead {
                    user: key,
                    id,
                    link,
                    playlist: None,
                    gone: true,
                    unchecked: false,
                    not_collection_ttl: None,
                    note: Some("This collection isn’t shared any more.".into()),
                }),
                false,
                false,
            ),
            Ok(Err(e)) if e.status == StatusCode::UNPROCESSABLE_ENTITY => (
                (key.clone(), id.clone()),
                Some(FollowedRead {
                    user: key,
                    id,
                    link,
                    playlist: None,
                    gone: false,
                    unchecked: false,
                    not_collection_ttl: Some(if e.message.contains("not a music collection") {
                        7 * 86_400
                    } else {
                        86_400
                    }),
                    note: None,
                }),
                false,
                false,
            ),
            Ok(Err(e)) => {
                tracing::debug!(user = %key, id = %id, "followed collection read failed: {}", e.message);
                (
                    (key.clone(), id.clone()),
                    Some(FollowedRead {
                        user: key,
                        id,
                        link,
                        playlist: None,
                        gone: false,
                        unchecked: false,
                        not_collection_ttl: None,
                        note: Some("Their homeserver didn’t answer".into()),
                    }),
                    true,
                    false,
                )
            }
            Err(_) => (
                (key.clone(), id.clone()),
                Some(FollowedRead {
                    user: key,
                    id,
                    link,
                    playlist: None,
                    gone: false,
                    unchecked: false,
                    not_collection_ttl: None,
                    note: Some("Their homeserver didn’t answer in time".into()),
                }),
                true,
                false,
            ),
        }
    };

    // Run known collections and unknown bookmarks on separate pools under one shared deadline so
    // hanging/slow unknown homeservers never take known reads' slots, and slow known reads never
    // starve unread bookmarks (`l` fixed mix).
    let run_pool = |items: Vec<FollowingTarget>, max_authors: usize| {
        let fetch = fetch.clone();
        let tx = tx.clone();
        let by_author = group_by_author(items);
        async move {
            futures_util::stream::iter(by_author.into_iter().map(move |group| {
                let fetch = fetch.clone();
                let tx = tx.clone();
                async move {
                    let mut iter = group.into_iter();
                    let mut verified_live = false;
                    while let Some((key, owner, id, link)) = iter.next() {
                        if !verified_live {
                            let res = tokio::time::timeout(
                                std::time::Duration::from_secs(5),
                                fetch(key.clone(), owner, id.clone()),
                            )
                            .await;
                            let (k, row, stop_author, got_live) = eval_one(res, key, id, link);
                            let _ = tx.send((k, row));
                            if stop_author {
                                break;
                            }
                            verified_live = got_live;
                        } else {
                            let mut batch_items = vec![(key, owner, id, link)];
                            batch_items.extend(iter.by_ref().take(3));
                            let futs = batch_items.into_iter().map(|(key, owner, id, link)| {
                                let fetch = fetch.clone();
                                async move {
                                    let res = tokio::time::timeout(
                                        std::time::Duration::from_secs(5),
                                        fetch(key.clone(), owner, id.clone()),
                                    )
                                    .await;
                                    eval_one(res, key, id, link)
                                }
                            });
                            let mut stream = futures_util::stream::iter(futs).buffer_unordered(4);
                            let mut stop_author = false;
                            while let Some((k, row, stop, _)) = stream.next().await {
                                let _ = tx.send((k, row));
                                if stop {
                                    stop_author = true;
                                }
                            }
                            if stop_author {
                                break;
                            }
                        }
                    }
                }
            }))
            .buffer_unordered(max_authors)
            .collect::<()>()
            .await
        }
    };

    let worker = async move {
        tokio::join!(run_pool(known_targets, 3), run_pool(unknown_targets, 1));
    };
    tokio::pin!(worker);

    loop {
        tokio::select! {
            _ = &mut worker => {
                while let Ok((k, row)) = rx.try_recv() {
                    done.insert(k, row);
                }
                break;
            }
            msg = tokio::time::timeout_at(deadline, rx.recv()) => {
                match msg {
                    Ok(Some((k, row))) => {
                        done.insert(k, row);
                    }
                    _ => break,
                }
            }
        }
    }

    pending_meta
        .into_iter()
        .filter_map(
            |(user, id, link)| match done.remove(&(user.clone(), id.clone())) {
                Some(Some(r)) => Some(r),
                Some(None) => None,
                None => Some(FollowedRead {
                    user,
                    id,
                    link,
                    playlist: None,
                    gone: false,
                    unchecked: true,
                    not_collection_ttl: None,
                    note: Some("Not checked yet".into()),
                }),
            },
        )
        .collect()
}

async fn fetch_following<F, Fut>(
    known_targets: Vec<FollowingTarget>,
    unknown_targets: Vec<FollowingTarget>,
    fetch: F,
) -> Vec<FollowedRead>
where
    F: Fn(String, v1::PubkyId, String) -> Fut + Clone + Send + Sync + 'static,
    Fut: std::future::Future<Output = Result<Playlist, ApiError>> + Send + 'static,
{
    #[cfg(test)]
    let limit = TEST_FETCH_DEADLINE
        .try_with(|d| *d)
        .unwrap_or_else(|_| std::time::Duration::from_secs(12));
    #[cfg(not(test))]
    let limit = std::time::Duration::from_secs(12);
    fetch_following_inner(
        known_targets,
        unknown_targets,
        tokio::time::Instant::now() + limit,
        fetch,
    )
    .await
}

fn build_followed(lib: &pm_library::Library, reads: Vec<FollowedRead>) -> Vec<FollowedCollection> {
    let mut out = Vec::with_capacity(reads.len());
    for r in reads {
        if r.not_collection_ttl.is_some() && r.note.is_none() {
            continue;
        }
        match r.playlist {
            Some(p) => {
                let covers = crate::playlists::covers_with(lib, &p, &[]);
                let sm = summary(&r.user, &r.id, &p);
                out.push(FollowedCollection {
                    user: r.user,
                    id: r.id,
                    link: r.link,
                    name: sm.name,
                    description: sm.description,
                    items: sm.items,
                    covers,
                    updated_at: sm.updated_at,
                    gone: false,
                    unchecked: false,
                    note: None,
                });
            }
            None => {
                let short: String = r.user.chars().take(8).collect();
                out.push(FollowedCollection {
                    user: r.user,
                    id: r.id,
                    link: r.link,
                    name: if r.gone {
                        "Unavailable collection".into()
                    } else {
                        format!("Collection by {short}…")
                    },
                    description: None,
                    items: 0,
                    covers: Vec::new(),
                    updated_at: 0,
                    gone: r.gone,
                    unchecked: r.unchecked,
                    note: r.note,
                });
            }
        }
    }
    out
}

/// `GET /v1/shared/resolve?link=`: who (and which playlist) a pasted link names.
pub(crate) async fn resolve(Query(q): Query<SharedLink>) -> ApiResult<SharedTarget> {
    let (user, id) =
        parse_link(&q.link).ok_or_else(|| ApiError::bad_request("paste a pubky:// link or a Pubky key"))?;
    Ok(Json(SharedTarget { user, id }))
}

/// `GET /v1/shared/{user}/playlists`: `[SharedPlaylistSummary]`, with `x-partial: 1` when it may
/// miss some ([`answer`]).
pub(crate) async fn list(
    State(s): State<Arc<NodeState>>,
    axum::Extension(caller): axum::Extension<crate::accounts::Caller>,
    Path(user): Path<String>,
) -> Result<axum::response::Response, ApiError> {
    let (key, owner) = user_of(&user)?;
    let found = read_all(&s, &key, &owner).await?;
    let summaries: Vec<SharedPlaylistSummary> =
        found.list.iter().map(|(id, p)| summary(&key, id, p)).collect();
    let links: Vec<String> = summaries.iter().map(|sum| sum.link.clone()).collect();
    record_known_collections(&s, &caller, &links).await;
    answer(Found {
        list: summaries,
        failed: found.failed,
        cut: found.cut,
    })
}

/// `GET /v1/shared/{user}/playlists/{id}`: the playlist and where each song plays from here.
pub(crate) async fn get(
    State(s): State<Arc<NodeState>>,
    axum::Extension(caller): axum::Extension<crate::accounts::Caller>,
    Path((user, id)): Path<(String, String)>,
) -> ApiResult<SharedPlaylist> {
    let (key, owner) = user_of(&user)?;
    let p = read_one(&s, &key, &owner, &id).await?;
    let s_ref = summary(&key, &id, &p);
    record_known_collections(&s, &caller, std::slice::from_ref(&s_ref.link)).await;
    let (order, own_order, items) = crate::play_from::resolve_playlist(&s, &p).await;
    let acc = crate::discover::service_access(&s);
    let entries = crate::playlists::entries(&s.library.lock().expect("library poisoned"), &p);
    Ok(Json(SharedPlaylist {
        entries,
        summary: s_ref,
        play_from: PlaylistPlayFrom {
            order: crate::play_from::play_order_of(order, &acc),
            own_order,
            items: items.into_iter().map(|r| r.view).collect(),
        },
    }))
}

/// `POST /v1/shared/{user}/collections/{id}/duplicate` (and `/playlists/{id}/copy`, the older
/// name): a private collection of your own with the same items, pins, order and layout, which
/// records the original in `ext.music.original`. To keep the original itself (and its changes),
/// bookmark its link instead: `PUT /v1/bookmarks {uri: "pubky://…/posts/<id>"}`.
pub(crate) async fn duplicate(
    State(s): State<Arc<NodeState>>,
    axum::Extension(caller): axum::Extension<crate::accounts::Caller>,
    Path((user, id)): Path<(String, String)>,
) -> Result<axum::response::Response, ApiError> {
    use axum::response::IntoResponse;
    let (key, owner) = user_of(&user)?;
    let p = read_one(&s, &key, &owner, &id).await?;
    let link = format!("pubky://{key}/pub/social/v1/posts/{id}");
    record_known_collections(&s, &caller, std::slice::from_ref(&link)).await;
    let body = CreatePlaylist {
        name: p.name.clone(),
        description: p.description.clone(),
        image: None,
        uris: p.items.iter().map(|i| i.uri.clone()).collect(),
        track_ids: Vec::new(),
        sources: p.items.iter().map(|i| i.source.clone()).collect(),
        layout: p.layout.clone(),
        public: None,
        original: Some(format!("pubky://{key}/pub/social/v1/posts/{id}")),
    };
    let source_order = p.source_order.as_deref().and_then(crate::play_from::known_order);
    if caller.role == crate::accounts::Role::Listener {
        return crate::personal_collections::create_duplicate(s, caller, body, source_order).await;
    }
    let Json(d) = crate::playlists::create(State(s.clone()), Json(body)).await?;
    if let Some(order) = source_order {
        let Json(d) = crate::playlists::set_order(
            State(s.clone()),
            Path(d.summary.id.clone()),
            Json(SetPlaylistOrder { order: Some(order) }),
        )
        .await?;
        return Ok(Json(d).into_response());
    }
    Ok(Json(d).into_response())
}

#[cfg(test)]
mod tests {
    use super::{answer, gather, parse_link, Found, LIST_MAX, PARTIAL};
    use axum::http::StatusCode;

    const KEY: &str = "zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o";

    #[test]
    fn post_items_name_their_author() {
        assert_eq!(
            super::parse_social_post(&format!("pubky://{KEY}/pub/social/v1/posts/0035WKVKQDHSM")),
            Some((KEY.into(), "0035WKVKQDHSM".into()))
        );
        assert_eq!(
            super::parse_social_post(&format!("pubky://{KEY}/pub/music/v1/posts/0035WKVKQDHSM")),
            None
        );
        assert_eq!(
            super::parse_post(&format!("pubky://{KEY}/pub/social/v1/posts/0035WKVKQDHSM")),
            Some((KEY.into(), "0035WKVKQDHSM".into()))
        );
        assert_eq!(
            super::parse_post(&format!("pubky://{KEY}/pub/music/v1/posts/0035WKVKQDHSM")),
            Some((KEY.into(), "0035WKVKQDHSM".into()))
        );
        assert_eq!(
            super::parse_post(&format!("pubky://{KEY}/priv/social/v1/posts/0035WKVKQDHSM")),
            None
        );
        assert_eq!(
            super::parse_social_post(&format!("pubky://{KEY}/priv/social/v1/posts/0035WKVKQDHSM")),
            None
        );
        assert_eq!(
            super::parse_social_post("https://musicbrainz.org/release/x"),
            None
        );
    }

    #[tokio::test]
    async fn fetch_following_keeps_reads_completed_before_deadline_even_from_same_author() {
        use pm_pubky::schemas::Playlist;
        use pm_pubky::v1::PubkyId;
        let owner = PubkyId::try_from(KEY).unwrap();
        let p1 = (
            KEY.to_string(),
            owner.clone(),
            "0035WKVKQDHSM".to_string(),
            format!("pubky://{KEY}/pub/social/v1/posts/0035WKVKQDHSM"),
        );
        let p2 = (
            KEY.to_string(),
            owner,
            "0035WKVKQDHZN".to_string(),
            format!("pubky://{KEY}/pub/social/v1/posts/0035WKVKQDHZN"),
        );
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(80);
        let out = super::fetch_following_inner(vec![p1, p2], Vec::new(), deadline, |_, _, id| async move {
            if id == "0035WKVKQDHZN" {
                tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            }
            Ok(Playlist::new("Fast", None, None, vec![]))
        })
        .await;
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].playlist.as_ref().map(|p| p.name.as_str()), Some("Fast"));
        assert!(out[0].note.is_none());
        assert!(out[1].unchecked, "timed-out second item stays unchecked");
        assert!(!out[0].unchecked, "first finished item must not be discarded");
    }

    #[test]
    fn links_name_a_person_and_maybe_a_playlist() {
        assert_eq!(parse_link(KEY), Some((KEY.into(), None)));
        assert_eq!(parse_link(&format!("pubky{KEY}")), Some((KEY.into(), None)));
        assert_eq!(
            parse_link(&format!(" pubky://{KEY}/pub/social/v1/posts/0035WKVKQDHSM ")),
            Some((KEY.into(), Some("0035WKVKQDHSM".into())))
        );
        assert_eq!(
            parse_link(&format!(
                "pubky://{KEY}/pub/social/v1/posts/0035WKVKQDHSM/0035WKVKQDHSM.json"
            )),
            Some((KEY.into(), Some("0035WKVKQDHSM".into())))
        );
        assert_eq!(
            parse_link(&format!("pubky://{KEY}/pub/social/v1/posts/nope")),
            Some((KEY.into(), None))
        );
        assert_eq!(parse_link("https://example.com"), None);
        assert_eq!(parse_link("short"), None);
        assert_eq!(
            parse_link(&format!("https://pubky.app/profile/{KEY}")),
            Some((KEY.into(), None))
        );
        assert_eq!(
            parse_link(&format!("https://www.pubky.app/profile/{KEY}/")),
            Some((KEY.into(), None))
        );
        assert_eq!(
            parse_link(&format!("https://PUBKY.APP/profile/{KEY}?tab=posts#top")),
            Some((KEY.into(), None))
        );
        assert_eq!(parse_link(&format!("pk:{KEY}")), Some((KEY.into(), None)));
        assert_eq!(parse_link(&format!("PK:{KEY}/")), Some((KEY.into(), None)));
        assert_eq!(parse_link(&format!("Pubky{KEY}")), Some((KEY.into(), None)));
        assert_eq!(
            parse_link(&format!("PUBKY://{KEY}/pub/social/v1/posts/0035WKVKQDHSM")),
            Some((KEY.into(), Some("0035WKVKQDHSM".into())))
        );
        assert_eq!(
            parse_link(&format!("pk:{KEY}/pub/social/v1/posts/0035WKVKQDHSM")),
            Some((KEY.into(), Some("0035WKVKQDHSM".into())))
        );
        assert_eq!(
            parse_link(&format!(
                "PK:{KEY}/pub/social/v1/posts/0035WKVKQDHSM?from=share#top"
            )),
            Some((KEY.into(), Some("0035WKVKQDHSM".into())))
        );
        assert_eq!(
            parse_link(&format!("https://pubky.app/post/{KEY}/0035WKVKQDHSM")),
            Some((KEY.into(), Some("0035WKVKQDHSM".into())))
        );
        assert_eq!(
            parse_link(&format!("https://www.pubky.app/post/{KEY}/0035WKVKQDHSM/")),
            Some((KEY.into(), Some("0035WKVKQDHSM".into())))
        );
        assert_eq!(
            parse_link(&format!(
                "https://PUBKY.APP/post/{KEY}/0035WKVKQDHSM?from=share#top"
            )),
            Some((KEY.into(), Some("0035WKVKQDHSM".into())))
        );
        assert_eq!(parse_link(&format!("https://evilpubky.app/profile/{KEY}")), None);
        assert_eq!(
            parse_link(&format!("https://evilpubky.app/post/{KEY}/0035WKVKQDHSM")),
            None
        );
        assert_eq!(
            parse_link(&format!("https://pubky.app/post/{KEY}/0035WKVKQDHSM/extra")),
            None
        );
        assert_eq!(parse_link(&format!("https://pubky.app/post/{KEY}/nope")), None);
        assert_eq!(parse_link(&format!("https://pubky.app/post/{KEY}")), None);
        assert_eq!(parse_link(&format!("https://pubky.app/profile/{KEY}extra")), None);
        assert_eq!(parse_link(&format!("pk:{KEY}/extra")), None);
        assert_eq!(
            parse_link(&format!("pk:{KEY}?tab=posts")),
            Some((KEY.into(), None))
        );
        assert_eq!(parse_link(&format!("PK:{KEY}#top")), Some((KEY.into(), None)));
        assert_eq!(parse_link(&format!("pk:{KEY}/?x=1")), Some((KEY.into(), None)));
        for bad_ch in ['0', '2', 'l', 'v'] {
            let bad = format!("{}{bad_ch}", &KEY[..51]);
            assert_eq!(parse_link(&bad), None, "should reject {bad_ch}");
            assert_eq!(parse_link(&format!("pk:{bad}")), None);
            assert_eq!(parse_link(&format!("pubky://{bad}")), None);
            assert_eq!(parse_link(&format!("https://pubky.app/profile/{bad}")), None);
        }
    }

    /// Posts read: a collection, something else, or one that couldn't be read.
    async fn read_one_of(p: (usize, char)) -> Result<Option<usize>, ()> {
        match p.1 {
            'c' => Ok(Some(p.0)),
            'o' => Ok(None),
            _ => Err(()),
        }
    }

    fn posts(kinds: &str) -> Vec<(usize, char)> {
        kinds.chars().enumerate().collect()
    }

    #[tokio::test]
    async fn a_listing_that_couldnt_read_every_post_says_so() {
        // Whole, every post read: no flag, even with none found
        let f = gather(posts("coc"), true, read_one_of).await;
        assert_eq!(
            f,
            Found {
                list: vec![0, 2],
                failed: 0,
                cut: false
            }
        );
        let r = answer(f).unwrap();
        assert!(r.headers().get(PARTIAL).is_none());
        let r = answer(gather(posts("oo"), true, read_one_of).await).unwrap();
        assert!(r.headers().get(PARTIAL).is_none());
        // Some couldn't be read: what was found, flagged
        let f = gather(posts("cxo"), true, read_one_of).await;
        assert_eq!(
            f,
            Found {
                list: vec![0],
                failed: 1,
                cut: false
            }
        );
        assert_eq!(answer(f).unwrap().headers()[PARTIAL], "1");
        // None could be read: an error, not "no shared playlists"
        let e = answer(gather(posts("xx"), true, read_one_of).await).unwrap_err();
        assert_eq!(e.status, StatusCode::BAD_GATEWAY);
        assert!(e.message.contains("2 of their posts"), "{}", e.message);
        // ...also when the others weren't collections
        assert!(answer(gather(posts("oxo"), true, read_one_of).await).is_err());
        // A cut listing: flagged, with or without any found
        let f = gather(posts("co"), false, read_one_of).await;
        assert!(f.cut);
        assert_eq!(answer(f).unwrap().headers()[PARTIAL], "1");
        assert_eq!(
            answer(gather(posts("oo"), false, read_one_of).await)
                .unwrap()
                .headers()[PARTIAL],
            "1"
        );
        // Enough collections found: nothing missed matters
        let many = "c".repeat(LIST_MAX) + "xx";
        let f = gather(posts(&many), false, read_one_of).await;
        assert_eq!((f.list.len(), f.failed, f.cut), (LIST_MAX, 0, false));
        assert!(answer(f).unwrap().headers().get(PARTIAL).is_none());
    }

    #[tokio::test]
    async fn followed_collections_reflect_live_updates_and_gone_or_offline_states() {
        let dir = tempfile::tempdir().unwrap();
        let lib = pm_library::Library::open(&dir.path().join("lib.sqlite")).unwrap();
        let owner = super::v1::PubkyId::try_from(KEY).unwrap();
        let live_id = "0035WKVKQDHSM";
        let gone_id = "0035WKVKQDHSN";
        let offline_id = "0035WKVKQDHSP";
        let targets = vec![
            (
                KEY.to_string(),
                owner.clone(),
                live_id.to_string(),
                format!("pubky://{KEY}/pub/social/v1/posts/{live_id}"),
            ),
            (
                KEY.to_string(),
                owner.clone(),
                gone_id.to_string(),
                format!("pubky://{KEY}/pub/social/v1/posts/{gone_id}"),
            ),
            (
                KEY.to_string(),
                owner,
                offline_id.to_string(),
                format!("pubky://{KEY}/pub/social/v1/posts/{offline_id}"),
            ),
        ];

        let reads = super::fetch_following(targets.clone(), Vec::new(), |_k, _o, id| async move {
            match id.as_str() {
                "0035WKVKQDHSM" => {
                    let mut p = pm_pubky::schemas::Playlist::new(
                        "Live Mix v2",
                        Some("Updated live".into()),
                        None,
                        Vec::new(),
                    );
                    p.updated_at = 42;
                    Ok(p)
                }
                "0035WKVKQDHSN" => Err(super::ApiError::not_found("missing")),
                _ => Err(super::ApiError::new(
                    StatusCode::BAD_GATEWAY,
                    "their homeserver: unreachable",
                )),
            }
        })
        .await;
        let out = super::build_followed(&lib, reads);
        assert_eq!(out.len(), 3);
        assert_eq!(out[0].name, "Live Mix v2");
        assert_eq!(out[0].updated_at, 42);
        assert!(!out[0].gone);
        assert_eq!(out[0].note, None);

        assert_eq!(out[1].name, "Unavailable collection");
        assert!(out[1].gone);
        assert!(out[1].note.is_some());

        assert!(out[2].name.starts_with("Collection by "));
        assert!(!out[2].gone);
        assert_eq!(out[2].note.as_deref(), Some("Their homeserver didn’t answer"));
    }

    #[tokio::test]
    async fn followed_collections_drop_422_stop_failing_author_and_isolate_other_authors() {
        let dir = tempfile::tempdir().unwrap();
        let lib = pm_library::Library::open(&dir.path().join("lib.sqlite")).unwrap();
        let other_key = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
        let owner_a = super::v1::PubkyId::try_from(KEY).unwrap();
        let owner_b = super::v1::PubkyId::try_from(other_key).unwrap();
        let calls = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));

        let targets = vec![
            (
                KEY.to_string(),
                owner_a.clone(),
                "0035WKVKQDHSM".to_string(),
                format!("pubky://{KEY}/pub/social/v1/posts/0035WKVKQDHSM"),
            ),
            (
                KEY.to_string(),
                owner_a.clone(),
                "0035WKVKQDHSN".to_string(),
                format!("pubky://{KEY}/pub/social/v1/posts/0035WKVKQDHSN"),
            ),
            (
                KEY.to_string(),
                owner_a,
                "0035WKVKQDHSP".to_string(),
                format!("pubky://{KEY}/pub/social/v1/posts/0035WKVKQDHSP"),
            ),
            (
                other_key.to_string(),
                owner_b,
                "0035WKVKQDHSQ".to_string(),
                format!("pubky://{other_key}/pub/social/v1/posts/0035WKVKQDHSQ"),
            ),
        ];

        let reads = super::fetch_following(targets, Vec::new(), {
            let calls = calls.clone();
            move |_k, _o, id| {
                let calls = calls.clone();
                async move {
                    calls.lock().unwrap().push(id.clone());
                    match id.as_str() {
                        // Ordinary note / non-collection post (422): excluded without stopping author A
                        "0035WKVKQDHSM" => Err(super::ApiError::new(
                            StatusCode::UNPROCESSABLE_ENTITY,
                            "not a collection",
                        )),
                        // First error on author A stops remaining reads for author A
                        "0035WKVKQDHSN" => Err(super::ApiError::new(StatusCode::BAD_GATEWAY, "down")),
                        // Should never be fetched because author A already stopped
                        "0035WKVKQDHSP" => panic!("skipped after author A's failure"),
                        // Author B proceeds normally
                        "0035WKVKQDHSQ" => Ok(pm_pubky::schemas::Playlist::new(
                            "Author B Live",
                            None,
                            None,
                            Vec::new(),
                        )),
                        _ => unreachable!(),
                    }
                }
            }
        })
        .await;

        assert!(
            !calls.lock().unwrap().iter().any(|id| id == "0035WKVKQDHSP"),
            "author A stopped after first error: {:?}",
            *calls.lock().unwrap()
        );
        let out = super::build_followed(&lib, reads);
        assert_eq!(out.len(), 3, "422 dropped cleanly");
        assert_eq!(out[0].id, "0035WKVKQDHSN");
        assert_eq!(out[0].note.as_deref(), Some("Their homeserver didn’t answer"));
        assert!(!out[0].unchecked);
        assert_eq!(out[1].id, "0035WKVKQDHSP");
        assert!(out[1].unchecked);
        assert_eq!(out[1].note.as_deref(), Some("Not checked yet"));
        assert_eq!(out[2].id, "0035WKVKQDHSQ");
        assert_eq!(out[2].name, "Author B Live");
        assert!(!out[2].unchecked);
    }

    #[tokio::test]
    async fn following_cache_is_invalidated_per_viewer() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let lkey = "b".repeat(52);
        {
            let mut cache = s.following_cache.lock().unwrap();
            let entry = super::FollowingCacheEntry {
                at: std::time::Instant::now(),
                rows: Vec::new(),
                unchecked_bookmarks: 0,
            };
            cache.insert("owner".into(), (0, Some(entry.clone())));
            cache.insert(format!("listener:{lkey}"), (0, Some(entry)));
        }
        super::invalidate_following_cache(&s, None);
        assert!(s.following_cache.lock().unwrap()["owner"].1.is_none());
        assert!(s
            .following_cache
            .lock()
            .unwrap()
            .get(&format!("listener:{lkey}"))
            .unwrap()
            .1
            .is_some());

        super::invalidate_following_cache(&s, Some(&lkey));
        assert!(s.following_cache.lock().unwrap()[&format!("listener:{lkey}")]
            .1
            .is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn following_reads_a_fixed_mix_without_the_internet() {
        use axum::body::Body;
        use axum::http::{Request, StatusCode};
        use std::sync::Arc;
        use tower::ServiceExt;

        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let author_a = KEY;
        let author_b = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let owner_a = super::v1::PubkyId::try_from(author_a).unwrap();
        let owner_b = super::v1::PubkyId::try_from(author_b).unwrap();

        let unread_id = pm_pubky::ids::timestamp_id(1_792_552_000_000_000);
        let unread_link = format!("pubky://{author_b}/pub/social/v1/posts/{unread_id}");
        let mut known_targets = Vec::new();
        for i in 0..50usize {
            let kid = pm_pubky::ids::timestamp_id(1_792_552_100_000_000 + i as i64 * 1000);
            known_targets.push((
                author_a.to_string(),
                owner_a.clone(),
                kid.clone(),
                format!("pubky://{author_a}/pub/social/v1/posts/{kid}"),
            ));
        }
        let mut unknown_targets = vec![(
            author_b.to_string(),
            owner_b,
            unread_id.clone(),
            unread_link.clone(),
        )];
        let (picked_known, picked_unknown, rest) =
            super::prioritize_following_targets(&mut known_targets, &mut unknown_targets);
        assert_eq!(picked_known.len() + picked_unknown.len(), super::LIST_MAX);
        assert_eq!(rest.len(), 1);
        assert_eq!(picked_unknown[0].3, unread_link);
        assert!(unknown_targets.is_empty());

        // 1. 60 unknown bookmarks (no real network): 49 valid on author A + 1 failing on author B
        //    -> 49 confirmed known, 1 tried failing, 11 left unchecked (`x-unchecked-bookmarks` = 11),
        //    and `unknown_tried` records ONLY the tried failing link (never unchecked ones).
        let fail_id = pm_pubky::ids::timestamp_id(1_792_552_249_000_000);
        {
            let lib = s.library.lock().unwrap();
            for i in 0..49i64 {
                let id = pm_pubky::ids::timestamp_id(1_792_552_200_000_000 + i * 1000);
                let link = format!("pubky://{author_a}/pub/social/v1/posts/{id}");
                lib.add_bookmark(&format!("bm-u-{i}"), &link, 1000 - i).unwrap();
            }
            let fail_link = format!("pubky://{author_b}/pub/social/v1/posts/{fail_id}");
            lib.add_bookmark("bm-u-49", &fail_link, 1000 - 49).unwrap();
            for i in 50..60i64 {
                let id = pm_pubky::ids::timestamp_id(1_792_552_200_000_000 + i * 1000);
                let link = format!("pubky://{author_a}/pub/social/v1/posts/{id}");
                lib.add_bookmark(&format!("bm-u-{i}"), &link, 1000 - i).unwrap();
            }
        }
        let err_target = fail_id.clone();
        *s.following_read_hook.lock().unwrap() = Some(Arc::new(move |_key, id| {
            let err_target = err_target.clone();
            Box::pin(async move {
                if id == err_target {
                    Err(super::ApiError::new(StatusCode::BAD_GATEWAY, "temporary offline"))
                } else {
                    Ok(pm_pubky::Playlist::new(format!("U {id}"), None, None, vec![]))
                }
            })
        }));
        let app = crate::router(s.clone());
        let resp = app
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/v1/shared/following?fresh=1")
                    .header("authorization", "Bearer owner-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()
                .get("x-unchecked-bookmarks")
                .and_then(|v| v.to_str().ok()),
            Some("11"),
            "60 unknown minus 49 confirmed = 11 unchecked"
        );
        let saved_tried = crate::bookmarks::unknown_tried(&s.library.lock().unwrap());
        assert_eq!(
            saved_tried.len(),
            50,
            "all 50 checked unknowns recorded as tried, none of the 10 unchecked ones: {saved_tried:?}"
        );
        assert!(saved_tried.keys().any(|k| k.ends_with(&fail_id)));
        let unchecked_link_50 = format!(
            "pubky://{author_a}/pub/social/v1/posts/{}",
            pm_pubky::ids::timestamp_id(1_792_552_200_000_000 + 50 * 1000)
        );
        assert!(
            !saved_tried.contains_key(&unchecked_link_50),
            "unchecked bookmark never stamped tried"
        );

        // 2. 10 hanging unread bookmarks across distinct authors + 20 fast known collections -> all 20 knowns are read cleanly.
        let s2_dir = tempfile::tempdir().unwrap();
        let s2 = crate::tests::state(s2_dir.path(), None).await;
        let mut hang_ids = std::collections::HashSet::new();
        let mut fast_known_links = Vec::new();
        const Z32_CH: &[u8] = b"ybndrfg8ejkmcpqxot1uwisza345h769";
        {
            let lib = s2.library.lock().unwrap();
            for (i, &ch) in Z32_CH.iter().enumerate().take(10) {
                let mut distinct_author = author_b.as_bytes().to_vec();
                distinct_author[0] = ch;
                let a_str = std::str::from_utf8(&distinct_author).unwrap();
                let id = pm_pubky::ids::timestamp_id(1_792_553_000_000_000 + i as i64 * 1000);
                let link = format!("pubky://{a_str}/pub/social/v1/posts/{id}");
                hang_ids.insert(id);
                lib.add_bookmark(&format!("bm-h-{i}"), &link, i as i64 + 1)
                    .unwrap();
            }
            let mut known_authors = vec![author_a.to_string()];
            let mut second_known = author_a.as_bytes().to_vec();
            second_known[0] = Z32_CH[15];
            known_authors.push(String::from_utf8(second_known).unwrap());
            for i in 0..20usize {
                let ka = &known_authors[i % 2];
                let id = pm_pubky::ids::timestamp_id(1_792_553_100_000_000 + i as i64 * 1000);
                let link = format!("pubky://{ka}/pub/social/v1/posts/{id}");
                fast_known_links.push(link.clone());
                lib.add_bookmark(&format!("bm-k-{i}"), &link, 100 + i as i64)
                    .unwrap();
            }
            crate::bookmarks::mark_known_collections(&lib, &fast_known_links, None).unwrap();
        }
        let hang_ids_ref = Arc::new(hang_ids);
        *s2.following_read_hook.lock().unwrap() = Some(Arc::new(move |_key, id| {
            let hang_ids_ref = hang_ids_ref.clone();
            Box::pin(async move {
                if hang_ids_ref.contains(&id) {
                    std::future::pending::<Result<pm_pubky::Playlist, super::ApiError>>().await
                } else {
                    tokio::time::sleep(std::time::Duration::from_millis(2500)).await;
                    Ok(pm_pubky::Playlist::new(format!("Known {id}"), None, None, vec![]))
                }
            })
        }));
        let app2 = crate::router(s2.clone());
        let resp2 = app2
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/v1/shared/following?fresh=1")
                    .header("authorization", "Bearer owner-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp2.status(), StatusCode::OK);
        let body2 = axum::body::to_bytes(resp2.into_body(), usize::MAX).await.unwrap();
        let rows2: Vec<serde_json::Value> = serde_json::from_slice(&body2).unwrap();
        let read_known_2 = rows2
            .iter()
            .filter(|r| {
                r["unchecked"] != true
                    && r["note"].is_null()
                    && r["name"].as_str().is_some_and(|n| n.starts_with("Known "))
            })
            .count();
        assert_eq!(
            read_known_2, 20,
            "10 hanging unread must not block 20 known: {rows2:?}"
        );

        // 3. 40 slow known collections + 1 fast unread -> the unread collection still completes and is promoted!
        let s3_dir = tempfile::tempdir().unwrap();
        let s3 = crate::tests::state(s3_dir.path(), None).await;
        let fast_unread_id = pm_pubky::ids::timestamp_id(1_792_554_000_000_000);
        let fast_unread_link = format!("pubky://{author_b}/pub/social/v1/posts/{fast_unread_id}");
        {
            let lib = s3.library.lock().unwrap();
            let mut slow_links = Vec::with_capacity(40);
            for i in 0..40i64 {
                let id = pm_pubky::ids::timestamp_id(1_792_554_100_000_000 + i * 1000);
                let link = format!("pubky://{author_a}/pub/social/v1/posts/{id}");
                slow_links.push(link.clone());
                lib.add_bookmark(&format!("bm-s-{i}"), &link, i + 1).unwrap();
            }
            crate::bookmarks::mark_known_collections(&lib, &slow_links, None).unwrap();
            lib.add_bookmark("bm-fast-u", &fast_unread_link, 999).unwrap();
        }
        let target_fast_id = fast_unread_id.clone();
        *s3.following_read_hook.lock().unwrap() = Some(Arc::new(move |_key, id| {
            let target_fast_id = target_fast_id.clone();
            Box::pin(async move {
                if id == target_fast_id {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                    Ok(pm_pubky::Playlist::new("Fast Unread", None, None, vec![]))
                } else {
                    tokio::time::sleep(std::time::Duration::from_secs(4)).await;
                    Ok(pm_pubky::Playlist::new(format!("Slow {id}"), None, None, vec![]))
                }
            })
        }));
        let app3 = crate::router(s3.clone());
        let resp3 = app3
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/v1/shared/following?fresh=1")
                    .header("authorization", "Bearer owner-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp3.status(), StatusCode::OK);
        let body3 = axum::body::to_bytes(resp3.into_body(), usize::MAX).await.unwrap();
        let rows3: Vec<serde_json::Value> = serde_json::from_slice(&body3).unwrap();
        assert!(
            rows3
                .iter()
                .any(|r| r["name"] == "Fast Unread" && r["unchecked"] != true && r["note"].is_null()),
            "1 fast unread completes despite 40 slow known: {rows3:?}"
        );

        // 4. Unread author whose first read fails and who has a second unread bookmark -> second gets NO tried time (`!r.unchecked`).
        let s4_dir = tempfile::tempdir().unwrap();
        let s4 = crate::tests::state(s4_dir.path(), None).await;
        let author_c = "cgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        let fail_c1_id = pm_pubky::ids::timestamp_id(1_792_555_001_000_000);
        let skip_c2_id = pm_pubky::ids::timestamp_id(1_792_555_002_000_000);
        let fail_c1_link = format!("pubky://{author_c}/pub/social/v1/posts/{fail_c1_id}");
        let skip_c2_link = format!("pubky://{author_c}/pub/social/v1/posts/{skip_c2_id}");
        {
            let lib = s4.library.lock().unwrap();
            lib.add_bookmark("bm-c1", &fail_c1_link, 500).unwrap();
            lib.add_bookmark("bm-c2", &skip_c2_link, 400).unwrap();
        }
        let fc1 = fail_c1_id.clone();
        *s4.following_read_hook.lock().unwrap() = Some(Arc::new(move |_key, id| {
            let fc1 = fc1.clone();
            Box::pin(async move {
                if id == fc1 {
                    Err(super::ApiError::new(StatusCode::BAD_GATEWAY, "c1 offline"))
                } else {
                    Ok(pm_pubky::Playlist::new("C2 Unread", None, None, vec![]))
                }
            })
        }));
        let app4 = crate::router(s4.clone());
        let resp4 = app4
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/v1/shared/following?fresh=1")
                    .header("authorization", "Bearer owner-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp4.status(), StatusCode::OK);
        assert_eq!(
            resp4
                .headers()
                .get("x-unchecked-bookmarks")
                .and_then(|v| v.to_str().ok()),
            Some("2"),
            "failing + skipped unknown bookmarks both remain unchecked"
        );
        let body4 = axum::body::to_bytes(resp4.into_body(), usize::MAX).await.unwrap();
        let rows4: Vec<serde_json::Value> = serde_json::from_slice(&body4).unwrap();
        assert!(rows4.is_empty(), "unknown bookmarks stay out of rows: {rows4:?}");
        let tried4 = crate::bookmarks::unknown_tried(&s4.library.lock().unwrap());
        assert!(
            tried4.contains_key(&fail_c1_link),
            "first tried failure stamped: {tried4:?}"
        );
        assert!(
            !tried4.contains_key(&skip_c2_link),
            "unchecked second bookmark must NOT get tried time: {tried4:?}"
        );
    }

    struct MemPersonal(std::sync::Mutex<std::collections::BTreeMap<String, Vec<u8>>>);
    #[async_trait::async_trait]
    impl crate::personal::PersonalHomeserver for MemPersonal {
        fn connected(&self, _key: &str) -> bool {
            true
        }
        async fn disconnect(&self, _key: &str) -> Result<(), String> {
            Ok(())
        }
        async fn bookmarks(
            &self,
            _key: &str,
            _known: &[(String, i64)],
        ) -> Result<Vec<(String, i64)>, crate::personal::PersonalError> {
            Ok(Vec::new())
        }
        async fn put_bookmark(
            &self,
            _key: &str,
            _uri: &str,
            _created_at: i64,
        ) -> Result<(), crate::personal::PersonalError> {
            Ok(())
        }
        async fn delete_bookmark(
            &self,
            _key: &str,
            _uri: &str,
        ) -> Result<(), crate::personal::PersonalError> {
            Ok(())
        }
        async fn list(
            &self,
            key: &str,
            dir: &str,
            _expected: bool,
        ) -> Result<Vec<String>, crate::personal::PersonalError> {
            let prefix = format!("{key}:{dir}");
            let strip = format!("{key}:");
            Ok(self
                .0
                .lock()
                .unwrap()
                .keys()
                .filter(|k| k.starts_with(&prefix))
                .map(|k| k.trim_start_matches(&strip).to_string())
                .collect())
        }
        async fn read(
            &self,
            key: &str,
            path: &str,
        ) -> Result<Option<Vec<u8>>, crate::personal::PersonalError> {
            Ok(self.0.lock().unwrap().get(&format!("{key}:{path}")).cloned())
        }
        async fn write(
            &self,
            key: &str,
            path: &str,
            body: &serde_json::Value,
        ) -> Result<(), crate::personal::PersonalError> {
            self.0
                .lock()
                .unwrap()
                .insert(format!("{key}:{path}"), serde_json::to_vec(body).unwrap());
            Ok(())
        }
        async fn remove(&self, key: &str, path: &str) -> Result<(), crate::personal::PersonalError> {
            self.0.lock().unwrap().remove(&format!("{key}:{path}"));
            Ok(())
        }
    }

    #[tokio::test]
    async fn listener_duplicates_shared_collection_to_personal_without_touching_owner() {
        use axum::body::Body;
        use axum::http::Request;
        use tower::ServiceExt;

        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), Some("owner-secret")).await;
        s.set_personal_homeserver(std::sync::Arc::new(MemPersonal(std::sync::Mutex::new(
            Default::default(),
        ))));
        let ann = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        s.library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people": [{"key": ann, "access": "music", "music_enabled": true, "added_at": 0}]}).to_string(),
            )
            .unwrap();
        let ann_tok = crate::accounts::mint(&s, ann).unwrap();
        let shared_id = "0035WKVKQDHSM";
        let song = pm_model::MusicUri::parse("https://tidal.com/track/42").unwrap();
        *s.following_read_hook.lock().unwrap() = Some(std::sync::Arc::new(move |key, id| {
            let song = song.clone();
            Box::pin(async move {
                assert_eq!(key, KEY);
                assert_eq!(id, shared_id);
                let mut pl = pm_pubky::Playlist::new(
                    "Shared Picks",
                    None,
                    None,
                    vec![pm_pubky::PlaylistItem::new(&song)],
                );
                pl.source_order = Some(vec![
                    "qobuz".into(),
                    "tidal".into(),
                    "library".into(),
                    "spotify".into(),
                    "jamendo".into(),
                ]);
                Ok(pl)
            })
        }));

        let app = crate::router(s.clone());
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/v1/shared/{KEY}/collections/{shared_id}/duplicate"))
                    .header("authorization", format!("Bearer {ann_tok}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["summary"]["name"].as_str(), Some("Shared Picks"), "{v}");
        assert_eq!(
            v["playlist"]["source_order"],
            serde_json::json!(["qobuz", "tidal", "library", "spotify", "jamendo"]),
            "listener duplicate must preserve the shared collection's source_order: {v}"
        );

        let owner_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/v1/playlists")
                    .header("authorization", "Bearer owner-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let owner_body = axum::body::to_bytes(owner_resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(owner_body.as_ref(), b"[]");

        let ann_resp = app
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/v1/playlists")
                    .header("authorization", format!("Bearer {ann_tok}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let ann_body = axum::body::to_bytes(ann_resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let ann_lists: serde_json::Value = serde_json::from_slice(&ann_body).unwrap();
        assert_eq!(ann_lists.as_array().map(Vec::len), Some(1), "{ann_lists}");
        assert_eq!(ann_lists[0]["name"].as_str(), Some("Shared Picks"));
    }

    #[tokio::test]
    async fn duplicate_drops_unknown_services_from_source_order_for_listener_and_owner() {
        use axum::body::Body;
        use axum::http::Request;
        use tower::ServiceExt;

        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), Some("owner-secret")).await;
        s.set_personal_homeserver(std::sync::Arc::new(MemPersonal(std::sync::Mutex::new(
            Default::default(),
        ))));
        let ann = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        s.library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people": [{"key": ann, "access": "music", "music_enabled": true, "added_at": 0}]}).to_string(),
            )
            .unwrap();
        let ann_tok = crate::accounts::mint(&s, ann).unwrap();
        let shared_id = "0035WKVKQDHSM";
        let song = pm_model::MusicUri::parse("https://tidal.com/track/42").unwrap();
        let order_to_serve = std::sync::Arc::new(std::sync::Mutex::new(vec![
            "tidal".to_string(),
            "future-service".to_string(),
        ]));
        let order_hook = order_to_serve.clone();
        *s.following_read_hook.lock().unwrap() = Some(std::sync::Arc::new(move |_key, _id| {
            let song = song.clone();
            let order = order_hook.lock().unwrap().clone();
            Box::pin(async move {
                let mut pl = pm_pubky::Playlist::new(
                    "Mixed Services",
                    None,
                    None,
                    vec![pm_pubky::PlaylistItem::new(&song)],
                );
                pl.source_order = Some(order);
                Ok(pl)
            })
        }));

        let app = crate::router(s);
        // Listener duplicate with ["tidal", "future-service"] -> drops unknown, keeps tidal first.
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/v1/shared/{KEY}/collections/{shared_id}/duplicate"))
                    .header("authorization", format!("Bearer {ann_tok}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let v: serde_json::Value =
            serde_json::from_slice(&axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(v["playlist"]["source_order"][0], "tidal");
        assert!(
            !v["playlist"]["source_order"]
                .as_array()
                .unwrap()
                .iter()
                .any(|x| x == "future-service"),
            "{v}"
        );

        // Owner duplicate with ["tidal", "future-service"] -> drops unknown too.
        let owner_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/v1/shared/{KEY}/collections/{shared_id}/duplicate"))
                    .header("authorization", "Bearer owner-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(owner_resp.status(), StatusCode::OK);
        let ov: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(owner_resp.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(ov["playlist"]["source_order"][0], "tidal");

        // All-unknown source_order -> succeeds without setting a pinned source_order.
        *order_to_serve.lock().unwrap() = vec!["future-service".to_string()];
        let all_unknown = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/v1/shared/{KEY}/collections/{shared_id}/duplicate"))
                    .header("authorization", format!("Bearer {ann_tok}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(all_unknown.status(), StatusCode::OK);
        let av: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(all_unknown.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();
        assert!(av["playlist"].get("source_order").is_none() || av["playlist"]["source_order"].is_null());
    }
}
