//! Shared social v1 collection (playlist) helpers used by both `pm-api` (node) and
//! `pm-offline` (phone mode).

use crate::homeserver::{ListBounds, NodeHomeserver, FETCH_AT_ONCE};
use crate::{schemas, v1, Playlist, PlaylistItem, Visibility};
use futures_util::StreamExt;
use std::collections::{HashMap, HashSet};

pub const LIST_MAX: usize = 50;
pub const READ_MAX: usize = 1000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReadError {
    NotFound(String),
    Unprocessable(String),
    BadGateway(String),
}

/// Validate and normalize collection layout (`list`, `grid`, `visual`, or `None` when empty).
pub fn checked_layout(layout: &str) -> Result<Option<String>, String> {
    let l = layout.trim().to_ascii_lowercase();
    if l.is_empty() {
        return Ok(None);
    }
    if !schemas::LAYOUTS.contains(&l.as_str()) {
        return Err(format!("layout must be one of {}", schemas::LAYOUTS.join(", ")));
    }
    Ok(Some(l))
}

/// Parse external item URIs into validated [`PlaylistItem`] values (music links, public Pubky
/// posts, or web links).
pub fn parse_item_uris(uris: &[String]) -> Result<Vec<PlaylistItem>, String> {
    uris.iter()
        .map(|u| {
            let uri = schemas::item_uri(u)
                .map_err(|e| format!("{u}: not a music link, a public Pubky post or a web link ({e})"))?;
            Ok(PlaylistItem::of(uri))
        })
        .collect()
}

/// Validate a non-empty collection title (trimmed) using the schema limit.
pub fn checked_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("Give the collection a name".into());
    }
    if trimmed.chars().count() > schemas::limits::PLAYLIST_NAME_MAX {
        return Err(format!(
            "Name must be at most {} characters",
            schemas::limits::PLAYLIST_NAME_MAX
        ));
    }
    Ok(trimmed.to_string())
}

/// Reorder playlist items in place by zero-based index permutation.
pub fn reorder_items(p: &mut Playlist, order: &[usize]) -> Result<(), String> {
    if order.len() != p.items.len() {
        return Err(format!(
            "order lists {} items, collection has {}",
            order.len(),
            p.items.len()
        ));
    }
    let mut seen = vec![false; order.len()];
    let mut reordered = Vec::with_capacity(order.len());
    for &idx in order {
        if idx >= p.items.len() || seen[idx] {
            return Err("invalid order permutation".into());
        }
        seen[idx] = true;
        reordered.push(p.items[idx].clone());
    }
    p.items = reordered;
    Ok(())
}

/// Remove item at `index` and update `updated_at`.
pub fn remove_item_at(p: &mut Playlist, index: usize, now: i64) -> Result<PlaylistItem, String> {
    if index >= p.items.len() {
        return Err(format!("no item at index {index}"));
    }
    let removed = p.items.remove(index);
    p.updated_at = now;
    Ok(removed)
}

/// A person (and maybe one post) from what someone pasted: `pubky://<key>/pub/social/v1/posts/<id>`,
/// `pubky<key>` or the bare key.
pub fn parse_link(input: &str) -> Option<(String, Option<String>)> {
    let t = input.trim();
    let rest = t.strip_prefix("pubky://").unwrap_or(t);
    let (key, path) = rest.split_once('/').unwrap_or((rest, ""));
    let key = key.strip_prefix("pubky").filter(|k| k.len() == 52).unwrap_or(key);
    if key.len() != 52 || !key.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return None;
    }
    let id = path
        .strip_prefix("pub/social/v1/posts/")
        .map(|p| p.split('/').next().unwrap_or("").to_string())
        .filter(|id| v1::micros_of(id).is_some());
    Some((key.to_ascii_lowercase(), id))
}

/// The author and id of a public post link an item holds (`pubky://<key>/pub/…/posts/<id>`).
pub fn parse_post(uri: &str) -> Option<(String, String)> {
    let rest = uri.strip_prefix("pubky://")?;
    let (key, path) = rest.split_once('/')?;
    let id = path.strip_prefix("pub/")?.rsplit_once("/posts/")?.1;
    (key.len() == 52 && v1::micros_of(id).is_some()).then(|| (key.to_string(), id.to_string()))
}

/// The author and id of a social collection post link (`pubky://<key>/pub/social/v1/posts/<id>`).
pub fn parse_social_post(uri: &str) -> Option<(String, String)> {
    let rest = uri.strip_prefix("pubky://")?;
    let (key, path) = rest.split_once('/')?;
    let id = path.strip_prefix("pub/social/v1/posts/")?;
    (!id.contains('/') && key.len() == 52 && v1::micros_of(id).is_some())
        .then(|| (key.to_string(), id.to_string()))
}

#[derive(Debug, PartialEq)]
pub struct Found<T> {
    pub list: Vec<T>,
    pub failed: usize,
    pub cut: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Unread;

pub async fn read_post_public(
    hs: &NodeHomeserver,
    key: &str,
    owner: &v1::PubkyId,
    id: &str,
    head: &v1::Head,
) -> Result<Option<(String, Playlist)>, Unread> {
    let bytes = hs
        .get_bytes(key, &head.path, Visibility::Public, None)
        .await
        .map_err(|e| {
            tracing::debug!(key, id, "a shared post couldn't be read: {e}");
            Unread
        })?;
    Ok(v1::read_public_playlist(&bytes, id, &head.edit_id, owner).map(|p| (id.to_string(), p)))
}

pub async fn gather<P, T, E, F, Fut>(mut posts: Vec<P>, complete: bool, read: F) -> Found<T>
where
    P: Clone,
    F: Fn(P) -> Fut,
    Fut: std::future::Future<Output = Result<Option<T>, E>>,
{
    let mut cut = !complete || posts.len() > READ_MAX;
    posts.truncate(READ_MAX);
    let mut list = Vec::new();
    let mut failed = 0;
    for batch in posts.chunks(FETCH_AT_ONCE) {
        let read = futures_util::future::join_all(batch.iter().cloned().map(&read)).await;
        for r in read {
            match r {
                Ok(Some(t)) => list.push(t),
                Ok(None) => {}
                Err(_) => failed += 1,
            }
        }
        if list.len() >= LIST_MAX {
            list.truncate(LIST_MAX);
            return Found {
                list,
                failed: 0,
                cut: false,
            };
        }
    }
    cut &= list.len() < LIST_MAX;
    Found { list, failed, cut }
}

pub async fn read_all_public(
    hs: &NodeHomeserver,
    key: &str,
    owner: &v1::PubkyId,
    bounds: ListBounds,
) -> Result<Found<(String, Playlist)>, ReadError> {
    let (heads, complete) = hs
        .v1_heads(key, v1::Root::Pub, v1::SOCIAL_NAMESPACE, None, bounds)
        .await
        .map_err(|e| ReadError::BadGateway(format!("their homeserver: {e}")))?;
    let mut newest: Vec<(String, v1::Head)> = heads.into_iter().collect();
    newest.sort_by(|a, b| b.1.edit_id.cmp(&a.1.edit_id));
    Ok(gather(newest, complete, |(id, head)| async move {
        read_post_public(hs, key, owner, &id, &head).await
    })
    .await)
}

pub async fn read_one_public(
    hs: &NodeHomeserver,
    key: &str,
    owner: &v1::PubkyId,
    id: &str,
    bounds: ListBounds,
) -> Result<Playlist, ReadError> {
    if v1::micros_of(id).is_none() {
        return Err(ReadError::NotFound("no shared playlist with that id".into()));
    }
    let dir = format!("{}{id}/", v1::posts_dir(v1::Root::Pub, v1::SOCIAL_NAMESPACE));
    let listing = hs
        .list_tree(key, &dir, Visibility::Public, None, bounds)
        .await
        .map_err(|e| ReadError::BadGateway(format!("their homeserver: {e}")))?;
    let heads = v1::heads(listing.entries);
    let head = heads.get(id).ok_or_else(|| {
        ReadError::NotFound("no shared playlist with that id (it may be private again)".into())
    })?;
    let bytes = hs
        .get_bytes(key, &head.path, Visibility::Public, None)
        .await
        .map_err(|e| ReadError::BadGateway(format!("their homeserver: {e}")))?;
    v1::read_public_playlist(&bytes, id, &head.edit_id, owner)
        .ok_or_else(|| ReadError::Unprocessable("that post is not a playlist this node can read".into()))
}

pub struct FollowedRead {
    pub user: String,
    pub id: String,
    pub link: String,
    pub playlist: Option<Playlist>,
    pub gone: bool,
    pub note: Option<String>,
}

pub fn followed_targets(pairs: Vec<(String, String)>) -> Vec<(String, v1::PubkyId, String, String)> {
    let mut targets = Vec::new();
    let mut seen = HashSet::new();
    for (key, id) in pairs {
        if !seen.insert((key.clone(), id.clone())) {
            continue;
        }
        let Ok(owner) = v1::PubkyId::try_from(key.as_str()) else {
            continue;
        };
        let link = format!("pubky://{key}/pub/social/v1/posts/{id}");
        targets.push((key, owner, id, link));
        if targets.len() >= LIST_MAX {
            break;
        }
    }
    targets
}

pub async fn fetch_following<F, Fut>(
    targets: Vec<(String, v1::PubkyId, String, String)>,
    fetch: F,
) -> Vec<FollowedRead>
where
    F: Fn(String, v1::PubkyId, String) -> Fut + Clone,
    Fut: std::future::Future<Output = Result<Playlist, ReadError>>,
{
    let total = targets.len();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(12);
    let mut pending_meta: Vec<(String, String, String)> = targets
        .iter()
        .map(|(k, _, id, link)| (k.clone(), id.clone(), link.clone()))
        .collect();
    let mut done: HashMap<(String, String), FollowedRead> = HashMap::with_capacity(total);

    let mut stream = futures_util::stream::iter(targets.into_iter().enumerate().map(
        |(idx, (key, owner, id, link))| {
            let fetch = fetch.clone();
            async move {
                let res = tokio::time::timeout(
                    std::time::Duration::from_secs(5),
                    fetch(key.clone(), owner, id.clone()),
                )
                .await;
                let row = match res {
                    Ok(Ok(p)) => FollowedRead {
                        user: key,
                        id,
                        link,
                        playlist: Some(p),
                        gone: false,
                        note: None,
                    },
                    Ok(Err(ReadError::NotFound(_) | ReadError::Unprocessable(_))) => FollowedRead {
                        user: key,
                        id,
                        link,
                        playlist: None,
                        gone: true,
                        note: Some("This collection isn’t shared any more.".into()),
                    },
                    Ok(Err(ReadError::BadGateway(msg))) => FollowedRead {
                        user: key,
                        id,
                        link,
                        playlist: None,
                        gone: false,
                        note: Some(msg),
                    },
                    Err(_) => FollowedRead {
                        user: key,
                        id,
                        link,
                        playlist: None,
                        gone: false,
                        note: Some("Their homeserver didn’t answer in time".into()),
                    },
                };
                (idx, row)
            }
        },
    ))
    .buffer_unordered(4);

    while let Ok(Some((_, row))) = tokio::time::timeout_at(deadline, stream.next()).await {
        done.insert((row.user.clone(), row.id.clone()), row);
    }

    pending_meta
        .drain(..)
        .map(|(user, id, link)| {
            done.remove(&(user.clone(), id.clone())).unwrap_or(FollowedRead {
                user,
                id,
                link,
                playlist: None,
                gone: false,
                note: Some("Their homeserver didn’t answer in time".into()),
            })
        })
        .collect()
}
