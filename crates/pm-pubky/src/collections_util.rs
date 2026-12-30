//! Shared social v1 collection (playlist) helpers used by both `pm-api` (node) and
//! `pm-offline` (phone mode).

use crate::homeserver::{ListBounds, NodeHomeserver, FETCH_AT_ONCE};
use crate::schemas::{self, Validatable};
use crate::{v1, ItemSource, Playlist, PlaylistItem, Visibility};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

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

/// Replace `old` items with `next` (parsed from an edited URI list), preserving `added_at` and
/// `source` pins for matching URIs (each copy consumes one prior entry).
pub fn replace_items_preserving(old: &[PlaylistItem], next: Vec<PlaylistItem>) -> Vec<PlaylistItem> {
    let mut prevs = old.to_vec();
    next.into_iter()
        .map(|mut it| {
            if let Some(k) = prevs.iter().position(|o| o.uri == it.uri) {
                let prev = prevs.remove(k);
                it.added_at = prev.added_at;
                it.source = prev.source;
            }
            it
        })
        .collect()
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RestoreItemSpec {
    pub index: usize,
    pub uri: String,
    #[serde(default)]
    pub added_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<ItemSource>,
    #[serde(default)]
    pub after_copies: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RestoreLocalSpec {
    pub index: usize,
    pub track_id: i64,
    #[serde(default)]
    pub after_copies: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RestoreFailureSpec {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub track_id: Option<i64>,
    pub reason: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RestoreOutcome {
    pub restored: usize,
    pub already_present: usize,
    pub failed: Vec<RestoreFailureSpec>,
}

/// Bounded in-memory idempotency cache for collection Undo restore operations (5-minute TTL,
/// at most 64 recent entries) so retrying after a lost HTTP response never inserts duplicates.
#[derive(Debug)]
pub struct RestoreOpCache<T> {
    inner: Mutex<VecDeque<(String, Instant, T)>>,
}

impl<T> Default for RestoreOpCache<T> {
    fn default() -> Self {
        Self {
            inner: Mutex::new(VecDeque::new()),
        }
    }
}

impl<T: Clone> RestoreOpCache<T> {
    const TTL: Duration = Duration::from_secs(300);
    const MAX: usize = 64;

    pub fn get(&self, key: &str) -> Option<T> {
        let mut q = self.inner.lock().expect("restore op cache poisoned");
        let now = Instant::now();
        q.retain(|(_, at, _)| now.duration_since(*at) < Self::TTL);
        q.iter().find(|(k, _, _)| k == key).map(|(_, _, v)| v.clone())
    }

    pub fn insert(&self, key: String, val: T) {
        let mut q = self.inner.lock().expect("restore op cache poisoned");
        let now = Instant::now();
        q.retain(|(k, at, _)| k != &key && now.duration_since(*at) < Self::TTL);
        while q.len() >= Self::MAX {
            q.pop_front();
        }
        q.push_back((key, now, val));
    }
}

/// Restore previously removed items into `p` in ascending index order, preserving `added_at`
/// and `source` pins, skipping items already put back according to `after_copies`, and reporting
/// any item that fails validation or exceeds capacity without failing the rest.
pub fn restore_items_into(p: &mut Playlist, specs: &[RestoreItemSpec], id: Option<&str>) -> RestoreOutcome {
    let mut ordered: Vec<(usize, &RestoreItemSpec)> = specs.iter().enumerate().collect();
    ordered.sort_by_key(|(pos, s)| (s.index, *pos));
    let mut seen_uris: HashMap<String, usize> = HashMap::new();
    let mut out = RestoreOutcome::default();
    for (_, spec) in ordered {
        let canon = match schemas::item_uri(&spec.uri) {
            Ok(u) => u,
            Err(e) => {
                out.failed.push(RestoreFailureSpec {
                    kind: "item".into(),
                    uri: Some(spec.uri.clone()),
                    track_id: None,
                    reason: e.to_string(),
                });
                continue;
            }
        };
        if let Some(after) = spec.after_copies {
            let handled = *seen_uris.get(&canon).unwrap_or(&0);
            let cur = p.items.iter().filter(|it| it.uri == canon).count();
            if cur > after + handled {
                out.already_present += 1;
                *seen_uris.entry(canon).or_default() += 1;
                continue;
            }
        }
        if p.items.len() >= schemas::limits::PLAYLIST_ITEMS_MAX {
            out.failed.push(RestoreFailureSpec {
                kind: "item".into(),
                uri: Some(canon),
                track_id: None,
                reason: format!(
                    "collection is full ({} items max)",
                    schemas::limits::PLAYLIST_ITEMS_MAX
                ),
            });
            continue;
        }
        let source = spec
            .source
            .as_ref()
            .filter(|s| !s.service.trim().is_empty() && !s.service.trim().eq_ignore_ascii_case("auto"))
            .map(|s| ItemSource {
                service: s.service.trim().to_ascii_lowercase(),
                uri: s
                    .uri
                    .as_ref()
                    .map(|u| u.trim().to_string())
                    .filter(|u| !u.is_empty()),
            });
        let item = PlaylistItem {
            uri: canon.clone(),
            added_at: spec
                .added_at
                .filter(|&a| a > 0)
                .unwrap_or_else(crate::ids::now_micros),
            source,
        };
        let mut candidate = p.clone();
        let at = spec.index.min(candidate.items.len());
        candidate.items.insert(at, item);
        candidate = candidate.sanitize();
        candidate.touch();
        if let Err(e) = candidate.validate(id) {
            out.failed.push(RestoreFailureSpec {
                kind: "item".into(),
                uri: Some(canon),
                track_id: None,
                reason: e.to_string(),
            });
            continue;
        }
        *p = candidate;
        out.restored += 1;
        *seen_uris.entry(canon).or_default() += 1;
    }
    out
}

fn strip_prefix_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    s.get(..prefix.len())
        .filter(|head| head.eq_ignore_ascii_case(prefix))
        .map(|_| &s[prefix.len()..])
}

/// A person (and maybe one post) from what someone pasted: `pubky://<key>/pub/social/v1/posts/<id>`,
/// `pubky<key>`, `pk:<key>`, `https://pubky.app/profile/<key>`, `https://pubky.app/post/<key>/<id>`,
/// or the bare key.
pub fn parse_link(input: &str) -> Option<(String, Option<String>)> {
    let t = input.trim();
    let is_key = |k: &str| {
        k.len() == 52
            && k.bytes()
                .all(|b| b"ybndrfg8ejkmcpqxot1uwisza345h769".contains(&b.to_ascii_lowercase()))
    };
    if let Some(after_scheme) = strip_prefix_ci(t, "https://").or_else(|| strip_prefix_ci(t, "http://")) {
        let rest = strip_prefix_ci(after_scheme, "www.").unwrap_or(after_scheme);
        if let Some(profile_rest) = strip_prefix_ci(rest, "pubky.app/profile/") {
            let key = profile_rest.split(['/', '?', '#']).next().unwrap_or("");
            return is_key(key).then(|| (key.to_ascii_lowercase(), None));
        }
        let post_rest = strip_prefix_ci(rest, "pubky.app/post/")?;
        let before_q = post_rest.split(['?', '#']).next().unwrap_or("");
        let (key, after_key) = before_q.split_once('/')?;
        let id = after_key.trim_end_matches('/');
        return (!id.contains('/') && is_key(key) && v1::micros_of(id).is_some())
            .then(|| (key.to_ascii_lowercase(), Some(id.to_string())));
    }
    if let Some(after_pk) = strip_prefix_ci(t, "pk:") {
        let before_q = after_pk.split(['?', '#']).next().unwrap_or("");
        let (key, path) = before_q.split_once('/').unwrap_or((before_q, ""));
        if !is_key(key) {
            return None;
        }
        if path.is_empty() {
            return Some((key.to_ascii_lowercase(), None));
        }
        let id = path
            .strip_prefix("pub/social/v1/posts/")
            .map(|p| p.split('/').next().unwrap_or("").to_string())
            .filter(|id| v1::micros_of(id).is_some())?;
        return Some((key.to_ascii_lowercase(), Some(id)));
    }
    let rest = strip_prefix_ci(t, "pubky://").unwrap_or(t);
    let (raw_key, path) = rest.split_once('/').unwrap_or((rest, ""));
    let key = strip_prefix_ci(raw_key, "pubky")
        .filter(|k| k.len() == 52)
        .unwrap_or(raw_key);
    if !is_key(key) {
        return None;
    }
    let id = path
        .strip_prefix("pub/social/v1/posts/")
        .map(|p| p.split(['/', '?', '#']).next().unwrap_or("").to_string())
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
    pub unchecked: bool,
    pub not_collection: bool,
    pub note: Option<String>,
}

pub fn followed_targets(pairs: Vec<(String, String)>) -> Vec<(String, v1::PubkyId, String, String)> {
    followed_targets_limited(pairs, LIST_MAX, usize::MAX)
}

pub fn followed_targets_limited(
    pairs: Vec<(String, String)>,
    max_total: usize,
    max_per_author: usize,
) -> Vec<(String, v1::PubkyId, String, String)> {
    let mut targets = Vec::new();
    let mut seen = HashSet::new();
    let mut per_author: HashMap<String, usize> = HashMap::new();
    for (key, id) in pairs {
        if !seen.insert((key.clone(), id.clone())) {
            continue;
        }
        let n = per_author.get(&key).copied().unwrap_or(0);
        if n >= max_per_author {
            continue;
        }
        let Ok(owner) = v1::PubkyId::try_from(key.as_str()) else {
            continue;
        };
        per_author.insert(key.clone(), n + 1);
        let link = format!("pubky://{key}/pub/social/v1/posts/{id}");
        targets.push((key, owner, id, link));
        if targets.len() >= max_total {
            break;
        }
    }
    targets
}

pub async fn fetch_following_inner<F, Fut>(
    targets: Vec<(String, v1::PubkyId, String, String)>,
    deadline: tokio::time::Instant,
    fetch: F,
) -> Vec<FollowedRead>
where
    F: Fn(String, v1::PubkyId, String) -> Fut + Clone + Send + Sync + 'static,
    Fut: std::future::Future<Output = Result<Playlist, ReadError>> + Send + 'static,
{
    let pending_meta: Vec<(String, String, String)> = targets
        .iter()
        .map(|(k, _, id, link)| (k.clone(), id.clone(), link.clone()))
        .collect();
    let mut done: HashMap<(String, String), Option<FollowedRead>> =
        HashMap::with_capacity(pending_meta.len());

    let mut by_author: Vec<Vec<(String, v1::PubkyId, String, String)>> = Vec::new();
    let mut author_idx: HashMap<String, usize> = HashMap::new();
    for item in targets {
        if let Some(&pos) = author_idx.get(&item.0) {
            by_author[pos].push(item);
        } else {
            author_idx.insert(item.0.clone(), by_author.len());
            by_author.push(vec![item]);
        }
    }

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let eval_one = |res: Result<Result<Playlist, ReadError>, tokio::time::error::Elapsed>,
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
                    not_collection: false,
                    note: None,
                }),
                false,
                true,
            ),
            Ok(Err(ReadError::NotFound(_))) => (
                (key.clone(), id.clone()),
                Some(FollowedRead {
                    user: key,
                    id,
                    link,
                    playlist: None,
                    gone: true,
                    unchecked: false,
                    not_collection: false,
                    note: Some("This collection isn’t shared any more.".into()),
                }),
                false,
                false,
            ),
            Ok(Err(ReadError::Unprocessable(_))) => (
                (key.clone(), id.clone()),
                Some(FollowedRead {
                    user: key,
                    id,
                    link,
                    playlist: None,
                    gone: false,
                    unchecked: false,
                    not_collection: true,
                    note: None,
                }),
                false,
                false,
            ),
            Ok(Err(ReadError::BadGateway(msg))) => {
                tracing::debug!(user = %key, id = %id, "followed collection read failed: {msg}");
                (
                    (key.clone(), id.clone()),
                    Some(FollowedRead {
                        user: key,
                        id,
                        link,
                        playlist: None,
                        gone: false,
                        unchecked: false,
                        not_collection: false,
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
                    not_collection: false,
                    note: Some("Their homeserver didn’t answer in time".into()),
                }),
                true,
                false,
            ),
        }
    };

    let worker = futures_util::stream::iter(by_author.into_iter().map(move |group| {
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
    .buffer_unordered(4)
    .collect::<()>();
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
                    not_collection: false,
                    note: Some("Not checked yet".into()),
                }),
            },
        )
        .collect()
}

pub async fn fetch_following<F, Fut>(
    targets: Vec<(String, v1::PubkyId, String, String)>,
    fetch: F,
) -> Vec<FollowedRead>
where
    F: Fn(String, v1::PubkyId, String) -> Fut + Clone + Send + Sync + 'static,
    Fut: std::future::Future<Output = Result<Playlist, ReadError>> + Send + 'static,
{
    fetch_following_inner(
        targets,
        tokio::time::Instant::now() + std::time::Duration::from_secs(12),
        fetch,
    )
    .await
}

/// Homeserver operations required by [`delete_collection`].
pub trait CollectionDeleteIo {
    type Error;
    fn delete_path(&mut self, path: String) -> futures_util::future::BoxFuture<'_, Result<(), Self::Error>>;
    fn write_mark(
        &mut self,
        path: String,
        body: serde_json::Value,
    ) -> futures_util::future::BoxFuture<'_, Result<(), Self::Error>>;
    fn is_full(&self, err: &Self::Error) -> bool;
}

/// Delete a collection across public and private roots while leaving a private deletion mark
/// (`/priv/social/v1/posts/{id}/deleted.json`) so other devices never recreate it when missing.
///
/// Order: public files, deletion mark, private versions. Only when the homeserver refuses the
/// mark for lack of room (`io.is_full(&err)`): private versions first, mark right after. The delete
/// is done only when the mark is there.
pub async fn delete_collection<Io: CollectionDeleteIo>(
    io: &mut Io,
    id: &str,
    pub_paths: Vec<String>,
    priv_paths: Vec<String>,
) -> Result<(), Io::Error> {
    let mark_path = v1::deleted_mark_path(id);
    let mark_body = serde_json::json!({ "deleted_at": crate::ids::now_micros() });
    for p in pub_paths {
        io.delete_path(p).await?;
    }
    let priv_paths: Vec<String> = priv_paths
        .into_iter()
        .filter(|p| p != &mark_path && v1::deleted_mark_id(p).is_none())
        .collect();
    match io.write_mark(mark_path.clone(), mark_body.clone()).await {
        Ok(()) => {
            for p in priv_paths {
                io.delete_path(p).await?;
            }
            Ok(())
        }
        Err(e) if io.is_full(&e) => {
            for p in priv_paths {
                io.delete_path(p).await?;
            }
            io.write_mark(mark_path, mark_body).await
        }
        Err(e) => Err(e),
    }
}

fn pick_field<T: PartialEq + Clone>(base: Option<&T>, loc: &T, rem: &T, rem_newer: bool) -> T {
    match base {
        Some(b) => {
            let loc_changed = loc != b;
            let rem_changed = rem != b;
            if rem_changed && (!loc_changed || rem_newer) {
                rem.clone()
            } else {
                loc.clone()
            }
        }
        None => {
            if rem_newer {
                rem.clone()
            } else {
                loc.clone()
            }
        }
    }
}

fn indexed_items(items: &[PlaylistItem]) -> Vec<((String, usize), &PlaylistItem)> {
    let mut counts: HashMap<&str, usize> = HashMap::new();
    let mut out = Vec::with_capacity(items.len());
    for it in items {
        let idx = counts.entry(it.uri.as_str()).or_insert(0);
        let key = (it.uri.clone(), *idx);
        *idx += 1;
        out.push((key, it));
    }
    out
}

/// Three-way merge between `local` and `remote` relative to an optional `base`. Without `base`,
/// joins both lists so nothing is lost.
pub fn merge_playlists(base: Option<&Playlist>, local: &Playlist, remote: &Playlist) -> Playlist {
    let rem_newer = remote.updated_at > local.updated_at;
    let mut merged = if rem_newer { remote.clone() } else { local.clone() };
    merged.name = pick_field(base.map(|b| &b.name), &local.name, &remote.name, rem_newer);
    merged.description = pick_field(
        base.map(|b| &b.description),
        &local.description,
        &remote.description,
        rem_newer,
    );
    merged.image = pick_field(base.map(|b| &b.image), &local.image, &remote.image, rem_newer);
    merged.layout = pick_field(base.map(|b| &b.layout), &local.layout, &remote.layout, rem_newer);
    merged.source_order = pick_field(
        base.map(|b| &b.source_order),
        &local.source_order,
        &remote.source_order,
        rem_newer,
    );
    merged.original = local.original.clone().or_else(|| remote.original.clone());
    if local.created_at > 0 && (remote.created_at <= 0 || local.created_at <= remote.created_at) {
        merged.created_at = local.created_at;
    }

    let base_keys = base.map(|b| indexed_items(&b.items)).unwrap_or_default();
    let local_keys = indexed_items(&local.items);
    let remote_keys = indexed_items(&remote.items);

    let base_map: HashMap<&(String, usize), &PlaylistItem> =
        base_keys.iter().map(|(k, it)| (k, *it)).collect();
    let local_map: HashMap<&(String, usize), &PlaylistItem> =
        local_keys.iter().map(|(k, it)| (k, *it)).collect();
    let remote_map: HashMap<&(String, usize), &PlaylistItem> =
        remote_keys.iter().map(|(k, it)| (k, *it)).collect();

    let mut surviving: HashSet<(String, usize)> = HashSet::new();
    for (k, _) in &local_keys {
        if !(base_map.contains_key(k) && !remote_map.contains_key(k)) {
            surviving.insert(k.clone());
        }
    }
    for (k, _) in &remote_keys {
        if !(base_map.contains_key(k) && !local_map.contains_key(k)) {
            surviving.insert(k.clone());
        }
    }

    let base_seq: Vec<&(String, usize)> = base_keys
        .iter()
        .map(|(k, _)| k)
        .filter(|k| surviving.contains(*k))
        .collect();
    let local_base_seq: Vec<&(String, usize)> = local_keys
        .iter()
        .map(|(k, _)| k)
        .filter(|k| base_map.contains_key(k) && surviving.contains(*k))
        .collect();
    let remote_base_seq: Vec<&(String, usize)> = remote_keys
        .iter()
        .map(|(k, _)| k)
        .filter(|k| base_map.contains_key(k) && surviving.contains(*k))
        .collect();

    let local_reordered = base.is_some() && local_base_seq != base_seq;
    let remote_reordered = base.is_some() && remote_base_seq != base_seq;
    let take_remote_order = remote_reordered && (!local_reordered || rem_newer);

    let pick_item = |k: &(String, usize)| -> PlaylistItem {
        match (base_map.get(k), local_map.get(k), remote_map.get(k)) {
            (Some(b), Some(l), Some(r)) => {
                let mut out = (*l).clone();
                let rem_src_changed = r.source != b.source;
                let loc_src_changed = l.source != b.source;
                if rem_src_changed && (!loc_src_changed || rem_newer) {
                    out.source = r.source.clone();
                }
                if r.added_at != b.added_at && (l.added_at == b.added_at || rem_newer) {
                    out.added_at = r.added_at;
                }
                out
            }
            (_, Some(l), Some(r)) => {
                let mut out = (*l).clone();
                if (rem_newer && r.source.is_some()) || l.source.is_none() {
                    out.source = r.source.clone();
                }
                out
            }
            (_, Some(l), None) => (*l).clone(),
            (_, None, Some(r)) => (*r).clone(),
            _ => unreachable!("key comes from local_keys or remote_keys"),
        }
    };

    let mut items = Vec::with_capacity(surviving.len());
    if take_remote_order {
        for (k, _) in &remote_keys {
            if surviving.contains(k) {
                items.push(pick_item(k));
            }
        }
        for (k, _) in &local_keys {
            if surviving.contains(k) && !remote_map.contains_key(k) {
                items.push(pick_item(k));
            }
        }
    } else {
        for (k, _) in &local_keys {
            if surviving.contains(k) {
                items.push(pick_item(k));
            }
        }
        for (k, _) in &remote_keys {
            if surviving.contains(k) && !local_map.contains_key(k) {
                items.push(pick_item(k));
            }
        }
    }

    merged.items = items;
    merged.updated_at = local
        .updated_at
        .max(remote.updated_at)
        .max(crate::ids::now_micros());
    merged
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    struct TestDelIo {
        log: Arc<Mutex<Vec<String>>>,
        full: Arc<std::sync::atomic::AtomicBool>,
    }

    impl CollectionDeleteIo for TestDelIo {
        type Error = String;

        fn delete_path(
            &mut self,
            path: String,
        ) -> futures_util::future::BoxFuture<'_, Result<(), Self::Error>> {
            Box::pin(async move {
                self.log.lock().unwrap().push(format!("del:{path}"));
                if path.starts_with("/priv/") {
                    self.full.store(false, std::sync::atomic::Ordering::SeqCst);
                }
                Ok(())
            })
        }

        fn write_mark(
            &mut self,
            path: String,
            _body: serde_json::Value,
        ) -> futures_util::future::BoxFuture<'_, Result<(), Self::Error>> {
            Box::pin(async move {
                if self.full.load(std::sync::atomic::Ordering::SeqCst) {
                    self.log.lock().unwrap().push("mark:507".into());
                    return Err("507".into());
                }
                self.log.lock().unwrap().push(format!("mark:{path}"));
                Ok(())
            })
        }

        fn is_full(&self, err: &Self::Error) -> bool {
            err == "507"
        }
    }

    #[tokio::test]
    async fn delete_collection_writes_mark_before_private_and_falls_back_on_full() {
        let id = "0035WKVKQDHSM";
        let pub_p = vec![format!("/pub/social/v1/posts/{id}/{id}.json")];
        let priv_p = vec![
            format!("/priv/social/v1/posts/{id}/{id}.json"),
            v1::deleted_mark_path(id),
        ];

        // Normal order: pub -> mark -> priv (never deleting deleted.json)
        let mut io1 = TestDelIo {
            log: Default::default(),
            full: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        };
        delete_collection(&mut io1, id, pub_p.clone(), priv_p.clone())
            .await
            .unwrap();
        assert_eq!(
            *io1.log.lock().unwrap(),
            vec![
                format!("del:/pub/social/v1/posts/{id}/{id}.json"),
                format!("mark:/priv/social/v1/posts/{id}/deleted.json"),
                format!("del:/priv/social/v1/posts/{id}/{id}.json"),
            ]
        );

        // Full (507) order: pub -> mark(507) -> priv -> mark(ok)
        let mut io2 = TestDelIo {
            log: Default::default(),
            full: Arc::new(std::sync::atomic::AtomicBool::new(true)),
        };
        delete_collection(&mut io2, id, pub_p, priv_p).await.unwrap();
        assert_eq!(
            *io2.log.lock().unwrap(),
            vec![
                format!("del:/pub/social/v1/posts/{id}/{id}.json"),
                "mark:507".to_string(),
                format!("del:/priv/social/v1/posts/{id}/{id}.json"),
                format!("mark:/priv/social/v1/posts/{id}/deleted.json"),
            ]
        );
    }

    #[test]
    fn restore_items_into_keeps_order_pins_and_skips_already_present() {
        let u1 = "https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111".to_string();
        let u2 = "https://musicbrainz.org/recording/22222222-2222-4222-8222-222222222222".to_string();
        let u3 = "https://musicbrainz.org/recording/33333333-3333-4333-8333-333333333333".to_string();
        let u4 = "https://musicbrainz.org/recording/44444444-4444-4444-8444-444444444444".to_string();
        let mut p = Playlist::new(
            "Test",
            None,
            None,
            vec![PlaylistItem::of(u2.clone()), PlaylistItem::of(u4.clone())],
        );
        let pin = ItemSource {
            service: "tidal".into(),
            uri: Some("https://tidal.com/track/42".into()),
        };
        let specs = vec![
            RestoreItemSpec {
                index: 2,
                uri: u3.clone(),
                added_at: Some(12345),
                source: Some(pin.clone()),
                after_copies: Some(0),
            },
            RestoreItemSpec {
                index: 0,
                uri: u1.clone(),
                added_at: Some(12340),
                source: None,
                after_copies: Some(0),
            },
        ];
        let out = restore_items_into(&mut p, &specs, None);
        assert_eq!(out.restored, 2);
        assert_eq!(out.already_present, 0);
        assert!(out.failed.is_empty());
        assert_eq!(
            p.items.iter().map(|i| i.uri.as_str()).collect::<Vec<_>>(),
            vec![u1.as_str(), u2.as_str(), u3.as_str(), u4.as_str()]
        );
        assert_eq!(p.items[2].added_at, 12345);
        assert_eq!(p.items[2].source.as_ref(), Some(&pin));

        // Second restore with after_copies=0 sees u1 already present
        let out2 = restore_items_into(&mut p, &specs[1..], None);
        assert_eq!(out2.restored, 0);
        assert_eq!(out2.already_present, 1);
    }
}
