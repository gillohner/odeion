//! Podcasts on the node: delegates RSS parsing, show search, and views to `pm_sources::podcasts`,
//! keeping node-side storage, background zone position tracking, and gPodder sync hooks.

use crate::accounts::{Caller, Who};
use crate::state::NodeState;
use crate::streaming::StreamingService;
use crate::types::*;
use crate::{ApiError, ApiResult};
use axum::extract::{Extension, Path, Query, State};
use axum::http::StatusCode;
use axum::Json;
use futures_util::stream::{FuturesUnordered, StreamExt};
use pm_zones::{Insert, QueueItem, Zone, ZoneId};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
#[cfg(test)]
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

pub use pm_sources::podcasts::{
    episode_id, episode_view, feed_from_show_id, feed_id, find_episode, hit_from_show, is_valid_episode_id,
    item_from_feed, newest_episodes, now_unix as now, parse_duration, parse_feed, show_id, shows_from_itunes,
    shows_from_pinakes, summary, upsert_progress, Episode, EpisodeView, Episodes, Feed, FeedView, Link,
    Progress, Show, Subscription, Subscriptions, DEFAULT_ITUNES, FEEDS_SETTING as FEEDS, FEED_MAX,
    MAX_UNSUBSCRIBED_PROGRESS, PROGRESS_EVERY, PROGRESS_SETTING as PROGRESS, REFRESH_EVERY, SOURCE_ID,
};

pub(crate) const MAX_GLOBAL_FEED_FETCHES: usize = 8;
pub(crate) const MAX_LISTENER_FEED_FETCHES: usize = 2;
const FEED_FETCH_RETRY_AFTER_SECS: u64 = 5;
const REFRESH_DEADLINE: Duration = Duration::from_secs(120);
const MAX_REFRESH_CONCURRENT: usize = 4;

type InFlightTx = tokio::sync::watch::Sender<Option<Result<Feed, ApiError>>>;
type InFlightRx = tokio::sync::watch::Receiver<Option<Result<Feed, ApiError>>>;
type InFlightKey = (bool, String);

struct GateInner {
    in_flight: HashMap<InFlightKey, (u64, InFlightRx)>,
    by_listener: HashMap<String, usize>,
}

/// Global/per-listener concurrency limit and in-flight URL coalescing for podcast feed HTTP fetches.
pub(crate) struct FeedFetchGate {
    global: Arc<tokio::sync::Semaphore>,
    next_id: AtomicU64,
    #[cfg(test)]
    waiters: AtomicUsize,
    inner: std::sync::Mutex<GateInner>,
}

impl Default for FeedFetchGate {
    fn default() -> Self {
        Self {
            global: Arc::new(tokio::sync::Semaphore::new(MAX_GLOBAL_FEED_FETCHES)),
            next_id: AtomicU64::new(1),
            #[cfg(test)]
            waiters: AtomicUsize::new(0),
            inner: std::sync::Mutex::new(GateInner {
                in_flight: HashMap::new(),
                by_listener: HashMap::new(),
            }),
        }
    }
}

impl FeedFetchGate {
    #[cfg(test)]
    pub(crate) fn waiters(&self) -> usize {
        self.waiters.load(Ordering::SeqCst)
    }
}

enum FetchClaim<'a> {
    Leader(FetchSlot<'a>),
    Wait(InFlightRx),
}

struct FetchSlot<'a> {
    gate: &'a FeedFetchGate,
    id: u64,
    key: InFlightKey,
    listener_key: Option<String>,
    tx: InFlightTx,
    completed: bool,
    _permit: tokio::sync::OwnedSemaphorePermit,
}

impl FetchSlot<'_> {
    fn finish(mut self, res: Result<Feed, ApiError>) -> Result<Feed, ApiError> {
        {
            let mut inner = self.gate.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner
                .in_flight
                .get(&self.key)
                .is_some_and(|(id, _)| *id == self.id)
            {
                inner.in_flight.remove(&self.key);
            }
        }
        self.completed = true;
        let _ = self.tx.send(Some(res.clone()));
        res
    }
}

impl Drop for FetchSlot<'_> {
    fn drop(&mut self) {
        let mut inner = self.gate.inner.lock().unwrap_or_else(|e| e.into_inner());
        if !self.completed {
            if inner
                .in_flight
                .get(&self.key)
                .is_some_and(|(id, _)| *id == self.id)
            {
                inner.in_flight.remove(&self.key);
            }
            let _ = self.tx.send(Some(Err(ApiError::new(
                StatusCode::BAD_GATEWAY,
                "podcast feed fetch cancelled",
            ))));
        }
        if let Some(ref k) = self.listener_key {
            match inner.by_listener.get_mut(k) {
                Some(n) if *n > 1 => *n -= 1,
                Some(_) => {
                    inner.by_listener.remove(k);
                }
                None => {}
            }
        }
    }
}

impl FeedFetchGate {
    fn claim(&self, who: &Who, norm_url: String) -> Result<FetchClaim<'_>, ApiError> {
        let key = (who.is_owner(), norm_url);
        let listener_key = match who {
            Who::Listener(k) => Some(k.clone()),
            _ => None,
        };
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, rx)) = inner.in_flight.get(&key) {
            #[cfg(test)]
            self.waiters.fetch_add(1, Ordering::SeqCst);
            return Ok(FetchClaim::Wait(rx.clone()));
        }
        let permit = self.global.clone().try_acquire_owned().map_err(|_| {
            ApiError::too_many_requests(
                "too many podcast feed fetches in progress; try again shortly",
                FEED_FETCH_RETRY_AFTER_SECS,
            )
        })?;
        if let Some(ref k) = listener_key {
            if inner.by_listener.get(k).copied().unwrap_or(0) >= MAX_LISTENER_FEED_FETCHES {
                return Err(ApiError::too_many_requests(
                    "too many concurrent podcast feed requests",
                    FEED_FETCH_RETRY_AFTER_SECS,
                ));
            }
            *inner.by_listener.entry(k.clone()).or_insert(0) += 1;
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = tokio::sync::watch::channel(None);
        inner.in_flight.insert(key.clone(), (id, rx));
        Ok(FetchClaim::Leader(FetchSlot {
            gate: self,
            id,
            key,
            listener_key,
            tx,
            completed: false,
            _permit: permit,
        }))
    }
}

pub(crate) fn documents() -> std::sync::MutexGuard<'static, ()> {
    static L: std::sync::Mutex<()> = std::sync::Mutex::new(());
    L.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn load<T: for<'de> Deserialize<'de> + Default>(s: &NodeState, key: &str) -> T {
    let lib = s.library.lock().expect("library poisoned");
    lib.get_setting(key)
        .ok()
        .flatten()
        .and_then(|j| serde_json::from_str(&j).ok())
        .unwrap_or_default()
}

pub(crate) fn store<T: Serialize>(s: &NodeState, key: &str, v: &T) -> Result<(), ApiError> {
    let lib = s.library.lock().expect("library poisoned");
    lib.set_setting(key, &serde_json::to_string(v).expect("serialize"))?;
    Ok(())
}

fn who_of(caller: &Caller) -> Result<Who, ApiError> {
    match Who::of(caller).own() {
        Who::Nobody => Err(crate::accounts::refused("sign in to keep podcasts")),
        w => Ok(w),
    }
}

pub(crate) fn load_of<T: for<'de> Deserialize<'de> + Default>(s: &NodeState, who: &Who, base: &str) -> T {
    let lib = s.library.lock().expect("library poisoned");
    who.get(&lib, base)
        .and_then(|j| serde_json::from_str(&j).ok())
        .unwrap_or_default()
}

pub(crate) fn store_of<T: Serialize>(s: &NodeState, who: &Who, base: &str, v: &T) -> Result<(), ApiError> {
    let lib = s.library.lock().expect("library poisoned");
    who.put(&lib, base, Some(&serde_json::to_string(v).expect("serialize")))
}

pub(crate) fn feeds(s: &NodeState) -> Vec<Feed> {
    feeds_of(s, &Who::Owner)
}

pub(crate) fn feeds_of(s: &NodeState, who: &Who) -> Vec<Feed> {
    load_of(s, who, FEEDS)
}

pub(crate) fn progress(s: &NodeState) -> HashMap<String, Progress> {
    progress_of(s, &Who::Owner)
}

pub(crate) fn progress_of(s: &NodeState, who: &Who) -> HashMap<String, Progress> {
    load_of(s, who, PROGRESS)
}

pub(crate) async fn fetch_feed(s: &NodeState, url: &str) -> Result<Feed, ApiError> {
    fetch_feed_for(s, &Who::Owner, url).await
}

/// Fetch and parse a feed; non-owners (`Who::Listener`) are restricted to public HTTP(S) origins
/// and guarded redirects/DNS to block SSRF against LAN or node loopback addresses.
pub(crate) async fn fetch_feed_for(s: &NodeState, who: &Who, url: &str) -> Result<Feed, ApiError> {
    let raw = url.trim().to_string();
    if who.is_owner() {
        url::Url::parse(&raw)
            .ok()
            .filter(|u| matches!(u.scheme(), "http" | "https") && u.host().is_some())
            .ok_or_else(|| ApiError::bad_request("a feed URL starts with http:// or https://"))?;
    } else {
        pm_sources::guarded::parse_public_http_url(&raw, &s.test_allow)?;
    }
    match s.feed_fetch_gate.claim(who, raw.clone())? {
        FetchClaim::Wait(mut rx) => rx
            .wait_for(|v| v.is_some())
            .await
            .ok()
            .and_then(|r| r.as_ref().cloned())
            .unwrap_or_else(|| {
                Err(ApiError::new(
                    StatusCode::BAD_GATEWAY,
                    "podcast feed fetch cancelled",
                ))
            }),
        FetchClaim::Leader(slot) => {
            let res = if who.is_owner() {
                pm_sources::podcasts::fetch_feed(&s.http_client(), &raw).await
            } else {
                let client =
                    pm_sources::guarded::async_client(Some(Duration::from_secs(30)), s.test_allow.clone());
                pm_sources::podcasts::fetch_feed(&client, &raw).await
            }
            .map_err(ApiError::from);
            slot.finish(res)
        }
    }
}

async fn resolve_feed_for(s: &NodeState, who: &Who, list: &[Feed], raw_id: &str) -> Result<Feed, ApiError> {
    let id = raw_id
        .strip_prefix("album:")
        .or_else(|| raw_id.strip_prefix("show:"))
        .unwrap_or(raw_id);
    if let Some(f) = list.iter().find(|f| f.id == id || show_id(&f.url) == id) {
        return Ok(f.clone());
    }
    let url = feed_from_show_id(id).ok_or_else(|| ApiError::not_found(format!("no podcast {id}")))?;
    if let Some(f) = list.iter().find(|f| f.url == url) {
        return Ok(f.clone());
    }
    fetch_feed_for(s, who, &url).await
}

pub async fn search_shows(s: &NodeState, term: &str, limit: u32) -> Result<Vec<Show>, ApiError> {
    let who = crate::accounts::asking().own();
    search_shows_for(s, &who, term, limit).await
}

pub(crate) async fn search_shows_for(
    s: &NodeState,
    who: &Who,
    term: &str,
    limit: u32,
) -> Result<Vec<Show>, ApiError> {
    let subscribed: Vec<String> = feeds_of(s, who).into_iter().map(|f| f.url).collect();
    Ok(pm_sources::podcasts::search_shows_with_clients(
        &s.http_client_with_contact(),
        &s.http_client(),
        &s.pinakes_base(),
        DEFAULT_ITUNES,
        term,
        limit,
        &subscribed,
    )
    .await?)
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct SearchQuery {
    pub q: String,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Shows {
    pub shows: Vec<Show>,
}

pub(crate) async fn search(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
    Query(q): Query<SearchQuery>,
) -> ApiResult<Shows> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let who = Who::of(&caller).own();
    let term = q.q.trim();
    if term.is_empty() {
        return Err(ApiError::bad_request("q is required"));
    }
    Ok(Json(Shows {
        shows: search_shows_for(&s, &who, term, q.limit.unwrap_or(20).clamp(1, 50)).await?,
    }))
}

pub(crate) async fn subscriptions(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
) -> ApiResult<Subscriptions> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let who = who_of(&caller)?;
    let prog = progress_of(&s, &who);
    Ok(Json(Subscriptions {
        subscriptions: feeds_of(&s, &who).iter().map(|f| summary(f, &prog)).collect(),
    }))
}

#[derive(Debug, Clone, Deserialize)]
pub struct Subscribe {
    pub feed: String,
}

pub(crate) async fn subscribe(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
    Json(b): Json<Subscribe>,
) -> ApiResult<Subscription> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let who = who_of(&caller)?;
    let url = feed_from_show_id(&b.feed).unwrap_or_else(|| b.feed.trim().to_string());
    let f = fetch_feed_for(&s, &who, &url).await?;
    {
        let _docs = documents();
        let mut all = feeds_of(&s, &who);
        all.retain(|x| x.id != f.id);
        all.insert(0, f.clone());
        store_of(&s, &who, FEEDS, &all)?;
        if who.is_owner() {
            crate::gpodder::note_subscribed(&s, &f.url);
        }
    }
    tracing::info!(feed = %f.url, episodes = f.episodes.len(), owner = who.is_owner(), "podcast subscribed");
    Ok(Json(summary(&f, &progress_of(&s, &who))))
}

pub(crate) async fn unsubscribe(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
) -> ApiResult<Subscriptions> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let who = who_of(&caller)?;
    let all = {
        let _docs = documents();
        let mut all = feeds_of(&s, &who);
        let Some(gone) = all.iter().position(|f| f.id == id).map(|i| all.remove(i)) else {
            return Err(ApiError::not_found(format!("no subscription {id}")));
        };
        store_of(&s, &who, FEEDS, &all)?;
        if who.is_owner() {
            crate::gpodder::note_unsubscribed(&s, &gone.url);
        }
        all
    };
    let prog = progress_of(&s, &who);
    Ok(Json(Subscriptions {
        subscriptions: all.iter().map(|f| summary(f, &prog)).collect(),
    }))
}

pub(crate) async fn subscription(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
) -> ApiResult<FeedView> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let who = who_of(&caller)?;
    let f = feeds_of(&s, &who)
        .into_iter()
        .find(|f| f.id == id)
        .ok_or_else(|| ApiError::not_found(format!("no subscription {id}")))?;
    let prog = progress_of(&s, &who);
    Ok(Json(FeedView {
        subscription: summary(&f, &prog),
        description: f.description.clone(),
        link: f.link.clone(),
        items: f.episodes.iter().map(|e| episode_view(&f, e, &prog)).collect(),
    }))
}

/// `GET /v1/podcasts/shows/{id}`: show details and episodes for owner or listener (`id` may be a
/// subscribed feed id or a `feed:<b64u(url)>` show id).
pub(crate) async fn show(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
) -> ApiResult<serde_json::Value> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let who = who_of(&caller)?;
    let list = feeds_of(&s, &who);
    let f = resolve_feed_for(&s, &who, &list, &id).await?;
    Ok(Json(pm_sources::podcasts::item_json(
        &f,
        &list,
        &progress_of(&s, &who),
        |e| e.url.clone(),
    )))
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct NewQuery {
    #[serde(default)]
    pub limit: Option<u32>,
}

pub(crate) async fn newest(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
    Query(q): Query<NewQuery>,
) -> ApiResult<Episodes> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let who = who_of(&caller)?;
    let prog = progress_of(&s, &who);
    let episodes = newest_episodes(
        &feeds_of(&s, &who),
        &prog,
        q.limit.unwrap_or(20).clamp(1, 100) as usize,
    );
    Ok(Json(Episodes { episodes }))
}

pub(crate) async fn refresh_route(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
) -> ApiResult<Subscriptions> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let who = who_of(&caller)?;
    refresh_for(&s, &who).await;
    let prog = progress_of(&s, &who);
    Ok(Json(Subscriptions {
        subscriptions: feeds_of(&s, &who).iter().map(|f| summary(f, &prog)).collect(),
    }))
}

pub async fn refresh_all(s: &NodeState) {
    refresh_all_within(s, REFRESH_DEADLINE).await;
}

pub(crate) async fn refresh_all_within(s: &NodeState, deadline: Duration) {
    let whos = {
        let lib = s.library.lock().expect("library poisoned");
        let mut list = vec![Who::Owner];
        for k in crate::people::listed_keys(&lib).unwrap_or_default() {
            if crate::people::listed_for_music(&lib, &k) {
                list.push(Who::Listener(k));
            }
        }
        list
    };
    refresh_jobs(s, whos, deadline, 1).await;
}

pub(crate) async fn refresh_for(s: &NodeState, who: &Who) {
    refresh_jobs(s, vec![who.clone()], REFRESH_DEADLINE, MAX_LISTENER_FEED_FETCHES).await;
}

async fn refresh_jobs(s: &NodeState, whos: Vec<Who>, deadline: Duration, max_per_listener: usize) {
    struct Target {
        who: Who,
        feeds: Vec<Feed>,
        fresh: Vec<Option<Feed>>,
    }
    let mut targets: Vec<Target> = whos
        .into_iter()
        .filter_map(|who| {
            let feeds = feeds_of(s, &who);
            (!feeds.is_empty()).then(|| {
                let len = feeds.len();
                Target {
                    who,
                    feeds,
                    fresh: vec![None; len],
                }
            })
        })
        .collect();
    if targets.is_empty() {
        return;
    }
    let max_feeds = targets.iter().map(|t| t.feeds.len()).max().unwrap_or(0);
    let mut queue: VecDeque<(usize, usize)> = VecDeque::new();
    for f_idx in 0..max_feeds {
        for (u_idx, t) in targets.iter().enumerate() {
            if f_idx < t.feeds.len() {
                queue.push_back((u_idx, f_idx));
            }
        }
    }
    let mut active_per_target = vec![0usize; targets.len()];
    let mut in_flight = FuturesUnordered::new();
    let timer = tokio::time::sleep(deadline);
    tokio::pin!(timer);

    loop {
        while in_flight.len() < MAX_REFRESH_CONCURRENT {
            let next_pos = queue.iter().position(|(u_idx, _)| {
                let limit = if targets[*u_idx].who.is_owner() {
                    MAX_REFRESH_CONCURRENT
                } else {
                    max_per_listener
                };
                active_per_target[*u_idx] < limit
            });
            let Some(pos) = next_pos else { break };
            let (u_idx, f_idx) = queue.remove(pos).expect("position came from queue");
            active_per_target[u_idx] += 1;
            let who = targets[u_idx].who.clone();
            let url = targets[u_idx].feeds[f_idx].url.clone();
            in_flight.push(async move {
                let res = fetch_feed_for(s, &who, &url).await;
                (u_idx, f_idx, res)
            });
        }
        if in_flight.is_empty() {
            break;
        }
        tokio::select! {
            _ = &mut timer => break,
            Some((u_idx, f_idx, res)) = in_flight.next() => {
                active_per_target[u_idx] -= 1;
                match res {
                    Ok(n) => targets[u_idx].fresh[f_idx] = Some(n),
                    Err(e) => {
                        tracing::info!(
                            feed = %targets[u_idx].feeds[f_idx].url,
                            "podcast refresh failed: {}",
                            e.message
                        );
                    }
                }
            }
        }
    }
    drop(in_flight);

    let _docs = documents();
    for t in targets {
        if t.fresh.iter().all(Option::is_none) {
            continue;
        }
        if let Who::Listener(k) = &t.who {
            let lib = s.library.lock().expect("library poisoned");
            if !crate::people::listed_for_music(&lib, k) {
                continue;
            }
        }
        let mut fresh: Vec<Feed> = t
            .feeds
            .into_iter()
            .zip(t.fresh)
            .map(|(old, new)| new.unwrap_or(old))
            .collect();
        let now_list = feeds_of(s, &t.who);
        fresh.retain(|f| now_list.iter().any(|n| n.id == f.id));
        for f in now_list {
            if !fresh.iter().any(|x| x.id == f.id) {
                fresh.push(f);
            }
        }
        if let Err(e) = store_of(s, &t.who, FEEDS, &fresh) {
            tracing::warn!("podcast refresh not saved: {}", e.message);
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct PlayEpisode {
    pub zone: String,
    pub episode: String,
    #[serde(default)]
    pub restart: bool,
}

fn queue_item(f: &Feed, e: &Episode) -> QueueItem {
    let mut item = QueueItem::new(e.url.clone());
    item.title = Some(e.title.clone());
    item.artist = Some(f.author.clone().unwrap_or_else(|| f.title.clone()));
    item.album = Some(f.title.clone());
    item.duration_ms = e.duration_ms;
    item.image = e.image.clone().or_else(|| f.image.clone());
    item.ep_id = Some(e.id.clone());
    item
}

pub(crate) async fn play(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
    Json(b): Json<PlayEpisode>,
) -> ApiResult<Enqueued> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let who = who_of(&caller)?;
    if !crate::accounts::may_use_zone(&s, &caller, &b.zone) {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            crate::accounts::zone_refusal(&s, &b.zone).unwrap_or("zone not open to listeners"),
        ));
    }
    let zone = s
        .zones
        .get(&ZoneId::new(&b.zone))
        .ok_or_else(|| ApiError::not_found(format!("no zone {}", b.zone)))?;
    record_zone_position(&s, &zone);
    let (f, e) = find_episode(&feeds_of(&s, &who), &b.episode)
        .ok_or_else(|| ApiError::not_found(format!("no episode {}", b.episode)))?;
    let resume = if b.restart {
        0
    } else {
        progress_of(&s, &who)
            .get(&e.id)
            .filter(|p| !p.played)
            .map(|p| p.position_ms)
            .unwrap_or(0)
    };
    let mut qi = queue_item(&f, &e);
    qi.by = who.by();
    qi.resume_ms = (resume > 5_000).then_some(resume);
    crate::accounts::check_item(&caller, &mut qi)?;
    zone.stop();
    zone.clear();
    let ids = zone.enqueue(vec![qi], Insert::End);
    zone.play_index(0);
    Ok(Json(Enqueued { ids }))
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct SetProgress {
    #[serde(default)]
    pub position_ms: Option<u64>,
    #[serde(default)]
    pub played: Option<bool>,
    #[serde(default)]
    pub writer: Option<String>,
    #[serde(default)]
    pub seq: Option<u64>,
}

pub(crate) async fn set_progress(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
    Json(b): Json<SetProgress>,
) -> ApiResult<Progress> {
    crate::streaming::ensure_on(&s, SOURCE_ID)?;
    let who = who_of(&caller)?;
    if !is_valid_episode_id(&id) {
        return Err(ApiError::not_found(format!("no episode {id}")));
    }
    let _docs = documents();
    let feeds_list = feeds_of(&s, &who);
    let mut prog = progress_of(&s, &who);
    let (out, changed) = upsert_progress(
        &mut prog,
        &feeds_list,
        id,
        b.position_ms,
        b.played,
        None,
        b.writer.as_deref(),
        b.seq,
        now(),
    );
    if changed {
        store_of(&s, &who, PROGRESS, &prog)?;
    }
    Ok(Json(out))
}

pub fn spawn_background(s: &Arc<NodeState>) {
    let weak_pos = Arc::downgrade(s);
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(PROGRESS_EVERY);
        loop {
            tick.tick().await;
            let Some(s) = weak_pos.upgrade() else { return };
            if !s.source_enabled(SOURCE_ID) {
                continue;
            }
            record_positions(&s);
        }
    });
    let weak_ref = Arc::downgrade(s);
    tokio::spawn(async move {
        let mut tick = tokio::time::interval_at(tokio::time::Instant::now() + REFRESH_EVERY, REFRESH_EVERY);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            let Some(s) = weak_ref.upgrade() else { return };
            if !s.source_enabled(SOURCE_ID) {
                continue;
            }
            refresh_all(&s).await;
        }
    });
}

struct PlayingSnapshot {
    who: Who,
    ep_id: Option<String>,
    uri: String,
    pos: u64,
    dur: Option<u64>,
}

/// Persist the current podcast episode position for a single zone before stop/pause/seek/track-change.
pub(crate) fn record_zone_position(s: &NodeState, zone: &Zone) {
    if !s.source_enabled(SOURCE_ID) {
        return;
    }
    let Some(np) = zone.state().now_playing else {
        return;
    };
    let who = {
        let lib = s.library.lock().expect("library poisoned");
        Who::of_item_in(&np.item, &lib).own()
    };
    if matches!(who, Who::Nobody) {
        return;
    }
    let _docs = documents();
    record_snapshots(
        s,
        vec![PlayingSnapshot {
            who,
            ep_id: np.item.ep_id,
            uri: np.item.uri,
            pos: np.position_ms,
            dur: np.duration_ms.or(np.item.duration_ms),
        }],
    );
}

fn record_positions(s: &NodeState) {
    let _docs = documents();
    let snaps: Vec<PlayingSnapshot> = {
        let lib = s.library.lock().expect("library poisoned");
        s.zones
            .list()
            .into_iter()
            .filter_map(|z| {
                let np = z.now_playing?;
                let who = Who::of_item_in(&np.item, &lib).own();
                if matches!(who, Who::Nobody) {
                    return None;
                }
                Some(PlayingSnapshot {
                    who,
                    ep_id: np.item.ep_id,
                    uri: np.item.uri,
                    pos: np.position_ms,
                    dur: np.duration_ms.or(np.item.duration_ms),
                })
            })
            .collect()
    };
    if snaps.is_empty() {
        return;
    }
    record_snapshots(s, snaps);
}

fn record_snapshots(s: &NodeState, snaps: Vec<PlayingSnapshot>) {
    let mut by_who: Vec<(Who, Vec<PlayingSnapshot>)> = Vec::new();
    for sn in snaps {
        if let Some((_, list)) = by_who.iter_mut().find(|(w, _)| *w == sn.who) {
            list.push(sn);
        } else {
            by_who.push((sn.who.clone(), vec![sn]));
        }
    }
    for (who, list) in by_who {
        let all = feeds_of(s, &who);
        let mut prog = progress_of(s, &who);
        let mut changed = false;
        for sn in list {
            let found = sn
                .ep_id
                .as_deref()
                .and_then(|eid| all.iter().flat_map(|f| f.episodes.iter()).find(|e| e.id == eid))
                .or_else(|| {
                    all.iter()
                        .flat_map(|f| f.episodes.iter())
                        .find(|e| e.url == sn.uri)
                });
            let (ep_id, ep_dur) = match found {
                Some(e) => (e.id.clone(), e.duration_ms),
                None => match sn.ep_id.as_deref().filter(|eid| is_valid_episode_id(eid)) {
                    Some(eid) => (eid.to_string(), None),
                    None => continue,
                },
            };
            let (_, entry_changed) = upsert_progress(
                &mut prog,
                &all,
                ep_id,
                Some(sn.pos),
                None,
                sn.dur.or(ep_dur),
                None,
                None,
                now(),
            );
            changed |= entry_changed;
        }
        if changed {
            if let Err(e) = store_of(s, &who, PROGRESS, &prog) {
                tracing::debug!("podcast progress not saved: {}", e.message);
            }
        }
    }
}

pub struct Podcasts;

#[async_trait::async_trait]
impl StreamingService for Podcasts {
    fn id(&self) -> &'static str {
        SOURCE_ID
    }

    fn features(&self) -> &'static [&'static str] {
        &["search", "play"]
    }

    fn info(&self, s: &NodeState) -> SourceInfo {
        let n = feeds(s).len();
        SourceInfo {
            id: SOURCE_ID.into(),
            name: "Podcasts".into(),
            description: if n == 0 {
                "Any podcast with an RSS feed: search, subscribe, resume where you left off; no account"
                    .into()
            } else {
                format!(
                    "{n} subscription{}; any podcast with an RSS feed, no account",
                    if n == 1 { "" } else { "s" }
                )
            },
            status: "ready".into(),
        }
    }

    async fn search(&self, s: &NodeState, term: &str, limit: u32) -> Result<Vec<SourceHit>, ApiError> {
        let who = crate::accounts::asking().own();
        Ok(search_shows_for(s, &who, term, limit)
            .await?
            .into_iter()
            .map(hit_from_show)
            .collect())
    }

    async fn item(&self, s: &NodeState, id: &str) -> Result<SourceItem, ApiError> {
        let who = crate::accounts::asking().own();
        let f = resolve_feed_for(s, &who, &feeds_of(s, &who), id).await?;
        Ok(item_from_feed(&f))
    }

    async fn item_json(&self, s: &NodeState, id: &str) -> Result<serde_json::Value, ApiError> {
        let who = crate::accounts::asking().own();
        let list = feeds_of(s, &who);
        let f = resolve_feed_for(s, &who, &list, id).await?;
        Ok(pm_sources::podcasts::item_json(
            &f,
            &list,
            &progress_of(s, &who),
            |e| e.url.clone(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::StatusCode;

    const FEED: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel>
  <title>Test &amp; Show</title>
  <link>https://show.example/</link>
  <description><![CDATA[<p>A <b>show</b> about things.</p>]]></description>
  <itunes:author>Jane Host</itunes:author>
  <itunes:image href="https://show.example/cover.jpg"/>
  <item>
    <title>Episode 1</title>
    <guid isPermaLink="false">ep-1</guid>
    <pubDate>Mon, 05 Oct 2026 08:00:00 +0000</pubDate>
    <enclosure url="https://cdn.example/ep1.mp3" length="123" type="audio/mpeg"/>
    <itunes:duration>1:02:03</itunes:duration>
  </item>
  <item>
    <title>Episode 2</title>
    <guid>ep-2</guid>
    <pubDate>Mon, 12 Oct 2026 08:00:00 +0000</pubDate>
    <enclosure url="https://cdn.example/ep2.m4a" type="audio/mp4"/>
    <itunes:duration>2730</itunes:duration>
    <itunes:image href="https://show.example/ep2.jpg"/>
    <description>Second &lt;i&gt;one&lt;/i&gt;</description>
  </item>
  <item><title>No audio</title><guid>x</guid></item>
</channel></rss>"#;

    #[test]
    fn rss_feeds_parse() {
        let f = parse_feed("https://show.example/feed.xml", FEED).unwrap();
        assert_eq!(f.title, "Test & Show");
        assert_eq!(f.episodes.len(), 2);
        assert_eq!(f.episodes[0].title, "Episode 2");
        assert_eq!(f.episodes[1].duration_ms, Some(3_723_000));
        assert_eq!(
            f.episodes[1].id,
            episode_id(&feed_id("https://show.example/feed.xml"), "ep-1")
        );
        assert!(parse_feed("https://x", "<html><body>no</body></html>").is_err());
    }

    #[test]
    fn search_results_become_shows_with_feeds() {
        let pinakes = serde_json::json!({"items": [
            {"uri": "https://podcasts.apple.com/us/podcast/x/id1", "type": "PodcastSeries", "name": "Show X", "site": "Apple Podcasts",
             "image": "https://img/x.jpg", "group": {"id": "g1"},
             "also_on": [{"uri": "https://feeds.example/x.xml", "site": "feeds.example"}]},
            {"uri": "https://podcasts.apple.com/us/podcast/y/id2", "type": "PodcastSeries", "name": "No feed", "group": {"id": "g2"}, "also_on": []}
        ]});
        let shows = shows_from_pinakes(&pinakes);
        assert_eq!(shows.len(), 1);
        assert_eq!(shows[0].feed, "https://feeds.example/x.xml");
        assert_eq!(parse_duration("45:30"), Some(2_730_000));
        assert_eq!(parse_duration(""), None);
    }

    fn serve_once(answer: String) -> String {
        use std::io::{Read, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/feed.xml", l.local_addr().unwrap());
        std::thread::spawn(move || {
            for c in l.incoming() {
                let Ok(mut c) = c else { return };
                let mut req = [0u8; 4096];
                let _ = c.read(&mut req);
                let _ = c.write_all(answer.as_bytes());
            }
        });
        url
    }

    #[tokio::test]
    async fn a_feed_longer_than_the_limit_is_not_read() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), Some("fixture-owner")).await;
        let url = serve_once(format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            FEED_MAX + 1
        ));
        let e = fetch_feed(&s, &url).await.unwrap_err();
        assert_eq!(e.status, StatusCode::BAD_GATEWAY);
        assert!(e.message.contains("longer than 32768 KiB"), "{}", e.message);
        let url = serve_once(format!("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{FEED}"));
        let f = fetch_feed(&s, &url).await.unwrap();
        assert_eq!(f.title, "Test & Show");
    }

    #[tokio::test]
    async fn node_podcast_source_item_carries_subscription_and_episode_state() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), Some("fixture-owner")).await;
        let url = serve_once(format!("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{FEED}"));
        let feed = parse_feed(&url, FEED).unwrap();
        let feed_id_val = feed.id.clone();
        let ep_id_val = feed.episodes[0].id.clone();
        store(&s, FEEDS, &vec![feed]).unwrap();
        let mut prog = HashMap::new();
        prog.insert(
            ep_id_val.clone(),
            Progress {
                position_ms: 42_000,
                played: false,
                updated: 1,
                ..Default::default()
            },
        );
        store(&s, PROGRESS, &prog).unwrap();

        let item = crate::accounts::ASKING
            .scope(Who::Owner, Podcasts.item_json(&s, &feed_id_val))
            .await
            .unwrap();
        assert_eq!(item["subscribed"], true);
        assert_eq!(item["feed_id"], feed_id_val);
        assert_eq!(item["feed_url"], url);
        assert_eq!(item["tracks"][0]["ep_id"], ep_id_val);
        assert_eq!(item["tracks"][0]["position_ms"], 42_000);
        assert_eq!(item["tracks"][0]["played"], false);
    }

    #[tokio::test]
    async fn refresh_preserves_id_and_updates_non_canonical_subscription() {
        use std::io::{Read, Write};
        use std::sync::atomic::{AtomicUsize, Ordering};

        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), Some("fixture-owner")).await;

        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_bg = hits.clone();
        std::thread::spawn(move || {
            for c in l.incoming() {
                let Ok(mut c) = c else { return };
                let mut req = [0u8; 4096];
                let _ = c.read(&mut req);
                hits_bg.fetch_add(1, Ordering::SeqCst);
                let answer = format!("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{FEED}");
                let _ = c.write_all(answer.as_bytes());
            }
        });

        let old_url = format!("http://127.000.000.001:{}/./feed.xml", addr.port());
        let mut old_feed = parse_feed(&old_url, FEED).unwrap();
        old_feed.refreshed = 100;
        old_feed.episodes.retain(|e| e.title == "Episode 1");
        let old_id = old_feed.id.clone();
        let old_ep1 = old_feed.episodes[0].id.clone();
        store(&s, FEEDS, &vec![old_feed]).unwrap();
        let mut prog = HashMap::new();
        prog.insert(
            old_ep1.clone(),
            Progress {
                position_ms: 60_000,
                played: false,
                updated: 200,
                ..Default::default()
            },
        );
        store(&s, PROGRESS, &prog).unwrap();

        refresh_all(&s).await;
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        let stored = feeds(&s);
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].id, old_id, "feed id must stay stable across refresh");
        assert_eq!(
            stored[0].url, old_url,
            "stored feed url spelling must stay stable"
        );
        assert!(stored[0].refreshed > 100, "refreshed timestamp must update");
        assert_eq!(stored[0].episodes.len(), 2, "new episode must be stored in place");
        let item = crate::accounts::ASKING
            .scope(Who::Owner, Podcasts.item_json(&s, &old_id))
            .await
            .unwrap();
        assert_eq!(item["tracks"][1]["ep_id"], old_ep1);
        assert_eq!(item["tracks"][1]["position_ms"], 60_000);
    }

    async fn route_call(
        app: &axum::Router,
        method: &str,
        uri: &str,
        token: &str,
        body: Option<serde_json::Value>,
    ) -> (StatusCode, serde_json::Value) {
        use axum::body::Body;
        use http_body_util::BodyExt;
        use tower::ServiceExt;
        let has_body = body.is_some();
        let req_body = body
            .map(|v| Body::from(v.to_string()))
            .unwrap_or_else(Body::empty);
        let mut req = axum::http::Request::builder()
            .method(method)
            .uri(uri)
            .header("authorization", format!("Bearer {token}"));
        if has_body {
            req = req.header("content-type", "application/json");
        }
        let resp = app.clone().oneshot(req.body(req_body).unwrap()).await.unwrap();
        let st = resp.status();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let json = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
        (st, json)
    }

    #[tokio::test]
    async fn listener_podcast_subscriptions_progress_and_zones_are_isolated() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), Some("owner-tok")).await;
        let key_a = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        let key_b = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
        let roster = serde_json::json!({"people": [
            {"key": key_a, "name": "Alice", "access": "music", "music_enabled": true, "added_at": 0},
            {"key": key_b, "name": "Bob", "access": "music", "music_enabled": true, "added_at": 0},
        ]});
        {
            let lib = s.library.lock().unwrap();
            lib.set_setting("people", &roster.to_string()).unwrap();
        }
        let tok_a = crate::accounts::mint(&s, key_a).unwrap();
        let tok_b = crate::accounts::mint(&s, key_b).unwrap();

        let url_owner = serve_once(format!("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{FEED}"));
        let url_a = serve_once(format!(
            "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{}",
            FEED.replace("Test &amp; Show", "Alice Pod")
                .replace("ep-2", "alice-ep-2")
        ));
        s.test_allow.allow_origin(&url_a);

        let app = crate::router(s.clone());

        // Owner subscribes to url_owner.
        let (st, sub_o) = route_call(
            &app,
            "POST",
            "/v1/podcasts/subscriptions",
            "owner-tok",
            Some(serde_json::json!({"feed": url_owner})),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{sub_o}");
        let owner_feed_id = sub_o["id"].as_str().unwrap().to_string();

        // Listener A does NOT see owner's subscription or newest episodes.
        let (st, subs_a) = route_call(&app, "GET", "/v1/podcasts/subscriptions", &tok_a, None).await;
        assert_eq!(st, StatusCode::OK, "{subs_a}");
        assert_eq!(subs_a["subscriptions"].as_array().unwrap().len(), 0);
        let (st, new_a) = route_call(&app, "GET", "/v1/podcasts/new", &tok_a, None).await;
        assert_eq!(st, StatusCode::OK, "{new_a}");
        assert_eq!(new_a["episodes"].as_array().unwrap().len(), 0);
        let (st, _) = route_call(
            &app,
            "GET",
            &format!("/v1/podcasts/subscriptions/{owner_feed_id}"),
            &tok_a,
            None,
        )
        .await;
        assert_eq!(st, StatusCode::NOT_FOUND);
        let (st, _) = route_call(
            &app,
            "DELETE",
            &format!("/v1/podcasts/subscriptions/{owner_feed_id}"),
            &tok_a,
            None,
        )
        .await;
        assert_eq!(st, StatusCode::NOT_FOUND);

        // Listener A is blocked from subscribing to non-allowlisted loopback / LAN URLs (SSRF guard).
        let unallowed_url = serve_once(format!("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{FEED}"));
        let (st, bad) = route_call(
            &app,
            "POST",
            "/v1/podcasts/subscriptions",
            &tok_a,
            Some(serde_json::json!({"feed": unallowed_url})),
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{bad}");

        // Listener A subscribes to their own allowlisted feed; Listener B and Owner stay unaffected.
        let (st, sub_a) = route_call(
            &app,
            "POST",
            "/v1/podcasts/subscriptions",
            &tok_a,
            Some(serde_json::json!({"feed": url_a})),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{sub_a}");
        let a_feed_id = sub_a["id"].as_str().unwrap().to_string();
        assert_eq!(sub_a["title"], "Alice Pod");

        let (st, subs_b) = route_call(&app, "GET", "/v1/podcasts/subscriptions", &tok_b, None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(subs_b["subscriptions"].as_array().unwrap().len(), 0);
        let (st, subs_o) = route_call(&app, "GET", "/v1/podcasts/subscriptions", "owner-tok", None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(subs_o["subscriptions"].as_array().unwrap().len(), 1);
        assert_eq!(subs_o["subscriptions"][0]["id"], owner_feed_id);

        // Listener A sets episode progress; Show view reflects it only for A, not Owner or B.
        let (st, show_a) = route_call(
            &app,
            "GET",
            &format!("/v1/podcasts/shows/{a_feed_id}"),
            &tok_a,
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{show_a}");
        assert_eq!(show_a["subscribed"], true);
        let ep_a = show_a["tracks"][0]["ep_id"].as_str().unwrap().to_string();

        let (st, pr) = route_call(
            &app,
            "PUT",
            &format!("/v1/podcasts/progress/{ep_a}"),
            &tok_a,
            Some(serde_json::json!({"position_ms": 65_000})),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{pr}");
        assert_eq!(pr["position_ms"], 65_000);

        // Opening show as B via feed:... sees subscribed=false and position_ms=0.
        let a_show_feed_id = show_id(&url_a);
        let (st, show_b) = route_call(
            &app,
            "GET",
            &format!("/v1/podcasts/shows/{a_show_feed_id}"),
            &tok_b,
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{show_b}");
        assert_eq!(show_b["subscribed"], false);
        assert_eq!(show_b["tracks"][0]["position_ms"], 0);

        // gPodder stays owner-only.
        let (st, _) = route_call(&app, "GET", "/v1/podcasts/gpodder", &tok_a, None).await;
        assert_eq!(st, StatusCode::FORBIDDEN);
        let (st, _) = route_call(&app, "POST", "/v1/podcasts/gpodder/sync", &tok_a, None).await;
        assert_eq!(st, StatusCode::FORBIDDEN);

        // record_snapshots attributes zone playback by QueueItem.by without leaking to Owner.
        let owner_ep_id = feeds_of(&s, &Who::Owner)[0].episodes[0].id.clone();
        record_snapshots(
            &s,
            vec![PlayingSnapshot {
                who: Who::Listener(key_a.into()),
                ep_id: Some(ep_a.clone()),
                uri: "https://cdn.example/alice-ep-2.m4a".into(),
                pos: 91_000,
                dur: Some(600_000),
            }],
        );
        assert_eq!(
            progress_of(&s, &Who::Listener(key_a.into()))[&ep_a].position_ms,
            91_000
        );
        assert!(!progress_of(&s, &Who::Owner).contains_key(&ep_a));
        assert!(!progress_of(&s, &Who::Owner).contains_key(&owner_ep_id));

        // Zone refusal blocks listener play on closed zone.
        let out = Arc::new(pm_zones::outputs::NullOutput::new());
        s.outputs.register(out.clone());
        s.zones.create("Kitchen", out);
        let (st, _) = route_call(
            &app,
            "PUT",
            "/v1/people/zones",
            "owner-tok",
            Some(serde_json::json!({"zones": [], "none": true})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let (st, deny) = route_call(
            &app,
            "POST",
            "/v1/podcasts/play",
            &tok_a,
            Some(serde_json::json!({"zone": "kitchen", "episode": ep_a})),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{deny}");

        // Deleting listener A cleans up their podcasts storage (`person.<key>.podcasts.*`).
        let (st, _) = route_call(&app, "DELETE", &format!("/v1/people/{key_a}"), "owner-tok", None).await;
        assert!(st == StatusCode::OK || st == StatusCode::NO_CONTENT, "{st}");
        assert!(feeds_of(&s, &Who::Listener(key_a.into())).is_empty());
        assert!(progress_of(&s, &Who::Listener(key_a.into())).is_empty());
    }

    #[tokio::test]
    async fn pinakes_podcast_series_feed_link_extracts_show_id_and_keys() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), Some("fixture-owner")).await;
        let c: pm_pubky::pinakes::Card = serde_json::from_value(serde_json::json!({
            "id": "p1",
            "status": "ok",
            "uri": "https://podcasts.apple.com/us/podcast/show/id1",
            "type": "PodcastSeries",
            "name": "Feed Show",
            "site": "Apple Podcasts",
            "also_on": [{"uri": "https://feeds.example/show.xml", "site": "RSS"}]
        }))
        .unwrap();
        let hit = crate::search::card_hit(&c).unwrap();
        assert_eq!(hit.kind, "podcast");
        assert_eq!(hit.feed_url.as_deref(), Some("https://feeds.example/show.xml"));
        assert_eq!(hit.id, show_id("https://feeds.example/show.xml"));
        assert!(hit.keys.contains(&format!("pod:{}", hit.id)));

        let acc = crate::discover::service_access(&s);
        let lib = pm_library::Library::open_in_memory().unwrap();
        let ditem = crate::discover::card_item(&acc, &lib, &c);
        assert_eq!(ditem.feed_url.as_deref(), Some("https://feeds.example/show.xml"));

        let rd: pm_pubky::pinakes::ResourceDetail = serde_json::from_value(serde_json::json!({
            "id": "p1",
            "status": "ok",
            "uri": "https://podcasts.apple.com/us/podcast/show/id1",
            "type": "PodcastSeries",
            "name": "Feed Show",
            "site": "Apple Podcasts",
            "also_on": [{"uri": "https://feeds.example/show.xml", "site": "RSS"}]
        }))
        .unwrap();
        let (det, _) = crate::discover::detail_item(&s, &rd);
        assert_eq!(det.feed_url.as_deref(), Some("https://feeds.example/show.xml"));

        // Turning Podcasts off suppresses in-app show links on Search, Discover cards, and Discover detail items.
        s.set_source_enabled("podcasts", false).unwrap();
        let off_hit = crate::search::card_hit_with(&c, false).unwrap();
        assert_eq!(off_hit.feed_url, None);
        assert!(!off_hit.keys.iter().any(|k| k.starts_with("pod:")));
        let acc_off = crate::discover::service_access(&s);
        let ditem_off = crate::discover::card_item(&acc_off, &lib, &c);
        assert_eq!(ditem_off.feed_url, None);
        let (det_off, _) = crate::discover::detail_item(&s, &rd);
        assert_eq!(det_off.feed_url, None);
    }

    async fn route_call_headers(
        app: &axum::Router,
        method: &str,
        uri: &str,
        token: &str,
        body: Option<serde_json::Value>,
    ) -> (StatusCode, axum::http::HeaderMap, serde_json::Value) {
        use axum::body::Body;
        use http_body_util::BodyExt;
        use tower::ServiceExt;
        let has_body = body.is_some();
        let req_body = body
            .map(|v| Body::from(v.to_string()))
            .unwrap_or_else(Body::empty);
        let mut req = axum::http::Request::builder()
            .method(method)
            .uri(uri)
            .header("authorization", format!("Bearer {token}"));
        if has_body {
            req = req.header("content-type", "application/json");
        }
        let resp = app.clone().oneshot(req.body(req_body).unwrap()).await.unwrap();
        let st = resp.status();
        let headers = resp.headers().clone();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let json = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
        (st, headers, json)
    }

    async fn wait_until<F: FnMut() -> bool>(what: &str, mut cond: F) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while !cond() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for {what}"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    async fn gated_feed_server(
        body: String,
    ) -> (
        String,
        Arc<std::sync::atomic::AtomicUsize>,
        tokio::sync::watch::Sender<bool>,
    ) {
        use axum::routing::get;
        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (tx, rx) = tokio::sync::watch::channel(false);
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/feed.xml", l.local_addr().unwrap());
        let h = hits.clone();
        let r = rx.clone();
        let router = axum::Router::new().route(
            "/feed.xml",
            get(move || {
                let h = h.clone();
                let mut r = r.clone();
                let b = body.clone();
                async move {
                    h.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let _ = r.wait_for(|open| *open).await;
                    ([(axum::http::header::CONTENT_TYPE, "application/rss+xml")], b)
                }
            }),
        );
        tokio::spawn(async move {
            let _ = axum::serve(l, router).await;
        });
        (url, hits, tx)
    }

    #[tokio::test]
    async fn unsubscribed_progress_evicts_oldest_on_zone_snapshots_and_put() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), Some("owner-tok")).await;
        let app = crate::router(s.clone());
        let url = "https://show.example/feed.xml";
        let feed = parse_feed(url, FEED).unwrap();
        let sub_ep = feed.episodes[0].id.clone();
        store(&s, FEEDS, &vec![feed]).unwrap();

        let mut prog = HashMap::new();
        prog.insert(
            sub_ep.clone(),
            Progress {
                position_ms: 42_000,
                played: false,
                updated: 1,
                ..Default::default()
            },
        );
        for i in 0..MAX_UNSUBSCRIBED_PROGRESS {
            prog.insert(
                format!("unsub-ep-{i:04}"),
                Progress {
                    position_ms: 5_000 + i as u64,
                    played: false,
                    updated: (100 + i) as i64,
                    ..Default::default()
                },
            );
        }
        store(&s, PROGRESS, &prog).unwrap();

        // Snapshot insertion for a 2001st unsubscribed episode must evict oldest unsubscribed,
        // never subscribed progress.
        let snap_ep = "unsub-ep-snap-2001".to_string();
        record_snapshots(
            &s,
            vec![PlayingSnapshot {
                who: Who::Owner,
                ep_id: Some(snap_ep.clone()),
                uri: "https://cdn.example/unsub-snap.mp3".into(),
                pos: 21_000,
                dur: Some(100_000),
            }],
        );
        let after_snap = progress_of(&s, &Who::Owner);
        assert!(after_snap.contains_key(&sub_ep));
        assert!(after_snap.contains_key(&snap_ep));
        assert!(!after_snap.contains_key("unsub-ep-0000"));
        assert_eq!(after_snap.len(), MAX_UNSUBSCRIBED_PROGRESS + 1);

        // HTTP PUT for another unsubscribed episode also enforces the cap cleanly.
        let (st, _) = route_call(
            &app,
            "PUT",
            "/v1/podcasts/progress/unsub-ep-put-2002",
            "owner-tok",
            Some(serde_json::json!({"position_ms": 33_000})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let after_put = progress_of(&s, &Who::Owner);
        assert!(after_put.contains_key(&sub_ep));
        assert!(after_put.contains_key("unsub-ep-put-2002"));
        assert!(!after_put.contains_key("unsub-ep-0001"));
        assert_eq!(after_put.len(), MAX_UNSUBSCRIBED_PROGRESS + 1);
    }

    #[tokio::test]
    async fn writer_sequence_rejects_stale_progress_updates() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), Some("owner-tok")).await;
        let app = crate::router(s.clone());
        let ep_id = "writer-seq-ep-1";

        let (st, newer) = route_call(
            &app,
            "PUT",
            &format!("/v1/podcasts/progress/{ep_id}"),
            "owner-tok",
            Some(serde_json::json!({"position_ms": 80_000, "writer": "tab-1", "seq": 2})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(newer["position_ms"], 80_000);

        // Delayed lower sequence from the same writer is rejected.
        let (st, stale) = route_call(
            &app,
            "PUT",
            &format!("/v1/podcasts/progress/{ep_id}"),
            "owner-tok",
            Some(serde_json::json!({"position_ms": 15_000, "writer": "tab-1", "seq": 1})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(stale["position_ms"], 80_000);

        // Higher sequence from the same writer or any sequence from a new writer succeeds.
        let (st, next) = route_call(
            &app,
            "PUT",
            &format!("/v1/podcasts/progress/{ep_id}"),
            "owner-tok",
            Some(serde_json::json!({"position_ms": 95_000, "writer": "tab-1", "seq": 3})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(next["position_ms"], 95_000);

        let (st, other) = route_call(
            &app,
            "PUT",
            &format!("/v1/podcasts/progress/{ep_id}"),
            "owner-tok",
            Some(serde_json::json!({"position_ms": 12_000, "writer": "tab-2", "seq": 1})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(other["position_ms"], 12_000);
    }

    #[tokio::test]
    async fn listener_feed_fetches_coalesce_and_enforce_limits() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), Some("owner-tok")).await;
        let key_a = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        let roster = serde_json::json!({"people": [
            {"key": key_a, "name": "Alice", "access": "music", "music_enabled": true, "added_at": 0},
        ]});
        {
            let lib = s.library.lock().unwrap();
            lib.set_setting("people", &roster.to_string()).unwrap();
        }
        let tok_a = crate::accounts::mint(&s, key_a).unwrap();
        let app = crate::router(s.clone());

        // Listener SSRF guard rejects non-allowlisted loopback show lookup cleanly.
        let (st, _) = route_call(
            &app,
            "GET",
            &format!("/v1/podcasts/shows/{}", show_id("http://127.0.0.1:9/private.xml")),
            &tok_a,
            None,
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST);

        let mut servers = Vec::new();
        for i in 0..9 {
            let (url, hits, release) =
                gated_feed_server(FEED.replace("Test &amp; Show", &format!("Show {i}"))).await;
            s.test_allow.allow_origin(&url);
            servers.push((url, hits, release));
        }

        // Identical concurrent URL fetches coalesce onto one upstream HTTP request.
        let sid0 = show_id(&servers[0].0);
        let path0 = format!("/v1/podcasts/shows/{sid0}");
        let a1 = tokio::spawn({
            let app = app.clone();
            let tok = tok_a.clone();
            let path = path0.clone();
            async move { route_call(&app, "GET", &path, &tok, None).await }
        });
        let a2 = tokio::spawn({
            let app = app.clone();
            let tok = tok_a.clone();
            let path = path0.clone();
            async move { route_call(&app, "GET", &path, &tok, None).await }
        });
        wait_until("coalesced waiter to join in-flight fetch", || {
            servers[0].1.load(std::sync::atomic::Ordering::SeqCst) >= 1 && s.feed_fetch_gate.waiters() >= 1
        })
        .await;
        let _ = servers[0].2.send(true);
        let (r1, r2) = tokio::join!(a1, a2);
        let ((st1, v1), (st2, v2)) = (r1.unwrap(), r2.unwrap());
        assert_eq!(st1, StatusCode::OK, "{v1}");
        assert_eq!(st2, StatusCode::OK, "{v2}");
        assert_eq!(s.feed_fetch_gate.waiters(), 1);
        assert_eq!(servers[0].1.load(std::sync::atomic::Ordering::SeqCst), 1);

        // Reset gate 0 and hold 2 distinct slow fetches for Listener A: the 3rd gets 429 + Retry-After.
        let (u0, h0, rel0) = gated_feed_server(FEED.to_string()).await;
        s.test_allow.allow_origin(&u0);
        let req0 = tokio::spawn({
            let app = app.clone();
            let tok = tok_a.clone();
            let path = format!("/v1/podcasts/shows/{}", show_id(&u0));
            async move { route_call(&app, "GET", &path, &tok, None).await }
        });
        let req1 = tokio::spawn({
            let app = app.clone();
            let tok = tok_a.clone();
            let path = format!("/v1/podcasts/shows/{}", show_id(&servers[1].0));
            async move { route_call(&app, "GET", &path, &tok, None).await }
        });
        wait_until("listener slow fetches active", || {
            h0.load(std::sync::atomic::Ordering::SeqCst) >= 1
                && servers[1].1.load(std::sync::atomic::Ordering::SeqCst) >= 1
        })
        .await;

        let (st3, hdr3, err3) = route_call_headers(
            &app,
            "GET",
            &format!("/v1/podcasts/shows/{}", show_id(&servers[2].0)),
            &tok_a,
            None,
        )
        .await;
        assert_eq!(st3, StatusCode::TOO_MANY_REQUESTS, "{err3}");
        assert!(hdr3.contains_key(axum::http::header::RETRY_AFTER));
        assert_eq!(servers[2].1.load(std::sync::atomic::Ordering::SeqCst), 0);

        // Global semaphore saturates at MAX_GLOBAL_FEED_FETCHES (2 used by listener + 6 by owner = 8).
        let mut owner_reqs = Vec::new();
        for (url, hits, _) in &servers[3..9] {
            let app = app.clone();
            let path = format!("/v1/podcasts/shows/{}", show_id(url));
            owner_reqs.push(tokio::spawn(async move {
                route_call(&app, "GET", &path, "owner-tok", None).await
            }));
            wait_until("owner slow fetch active", || {
                hits.load(std::sync::atomic::Ordering::SeqCst) >= 1
            })
            .await;
        }
        let (st_global, hdr_global, err_global) = route_call_headers(
            &app,
            "GET",
            &format!("/v1/podcasts/shows/{}", show_id(&servers[2].0)),
            "owner-tok",
            None,
        )
        .await;
        assert_eq!(st_global, StatusCode::TOO_MANY_REQUESTS, "{err_global}");
        assert!(hdr_global.contains_key(axum::http::header::RETRY_AFTER));

        // Releasing all gated fetches restores availability without leaking slots.
        let _ = rel0.send(true);
        for (_, _, rel) in &servers {
            let _ = rel.send(true);
        }
        assert_eq!(req0.await.unwrap().0, StatusCode::OK);
        assert_eq!(req1.await.unwrap().0, StatusCode::OK);
        for t in owner_reqs {
            assert_eq!(t.await.unwrap().0, StatusCode::OK);
        }
        let (st_after, v_after) = route_call(
            &app,
            "GET",
            &format!("/v1/podcasts/shows/{}", show_id(&servers[2].0)),
            &tok_a,
            None,
        )
        .await;
        assert_eq!(st_after, StatusCode::OK, "{v_after}");
    }

    #[tokio::test]
    async fn slow_refresh_does_not_block_progress_recording_and_skips_revoked_listeners() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), Some("owner-tok")).await;
        let key_active = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        let key_revoked = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
        let roster = serde_json::json!({"people": [
            {"key": key_active, "name": "Alice", "access": "music", "music_enabled": true, "added_at": 0},
            {"key": key_revoked, "name": "Revoked", "access": "music", "music_enabled": true, "added_at": 0},
        ]});
        {
            let lib = s.library.lock().unwrap();
            lib.set_setting("people", &roster.to_string()).unwrap();
        }

        let (slow_url, slow_hits, _slow_release) = gated_feed_server(FEED.to_string()).await;
        let (revoked_url, revoked_hits, revoked_release) = gated_feed_server(FEED.to_string()).await;
        let _ = revoked_release.send(true);
        let fast_url = serve_once(format!(
            "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{}",
            FEED.replace("Test &amp; Show", "Owner Refreshed")
        ));
        s.test_allow.allow_origin(&slow_url);
        s.test_allow.allow_origin(&revoked_url);

        let mut owner_old = parse_feed(&fast_url, FEED).unwrap();
        owner_old.title = "Owner Old".into();
        store_of(&s, &Who::Owner, FEEDS, &vec![owner_old]).unwrap();
        store_of(
            &s,
            &Who::Listener(key_active.into()),
            FEEDS,
            &vec![parse_feed(&slow_url, FEED).unwrap()],
        )
        .unwrap();
        let mut revoked_feed = parse_feed(&revoked_url, FEED).unwrap();
        revoked_feed.title = "Should Not Fetch".into();
        store_of(&s, &Who::Listener(key_revoked.into()), FEEDS, &vec![revoked_feed]).unwrap();
        {
            let revoked_roster = serde_json::json!({"people": [
                {"key": key_active, "name": "Alice", "access": "music", "music_enabled": true, "added_at": 0},
                {"key": key_revoked, "name": "Revoked", "access": "music", "music_enabled": false, "added_at": 0},
            ]});
            let lib = s.library.lock().unwrap();
            lib.set_setting("people", &revoked_roster.to_string()).unwrap();
        }

        let t0 = std::time::Instant::now();
        let (_, ()) = tokio::join!(refresh_all_within(&s, Duration::from_millis(500)), async {
            wait_until("slow refresh fetch started", || {
                slow_hits.load(std::sync::atomic::Ordering::SeqCst) >= 1
            })
            .await;
            // Position recording proceeds immediately while refresh waits on slow feed.
            record_positions(&s);
        });
        assert!(t0.elapsed() < Duration::from_secs(2));
        assert_eq!(revoked_hits.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert_eq!(feeds_of(&s, &Who::Owner)[0].title, "Owner Refreshed");
    }

    #[tokio::test]
    async fn record_zone_position_saves_before_queue_replace_and_clear() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), Some("owner-tok")).await;
        let out = Arc::new(pm_zones::outputs::NullOutput::realtime());
        let zone = s.zones.create("Kitchen", out);
        let flac = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../pm-audio/tests/fixtures/60_mono_audio.flac"
        ))
        .unwrap();
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let media_url = format!("http://{}/ep.flac", l.local_addr().unwrap());
        let media_router = axum::Router::new().route(
            "/ep.flac",
            axum::routing::get(move |headers: axum::http::HeaderMap| {
                let flac = flac.clone();
                async move {
                    if let Some(range) = headers
                        .get(axum::http::header::RANGE)
                        .and_then(|v| v.to_str().ok())
                        .and_then(|s| s.strip_prefix("bytes="))
                    {
                        let (a, b) = range.split_once('-').unwrap_or(("0", ""));
                        let start: usize = a.parse().unwrap_or(0).min(flac.len().saturating_sub(1));
                        let end: usize = b.parse::<usize>().unwrap_or(flac.len() - 1).min(flac.len() - 1);
                        let chunk = flac[start..=end].to_vec();
                        return axum::response::Response::builder()
                            .status(StatusCode::PARTIAL_CONTENT)
                            .header(axum::http::header::CONTENT_TYPE, "audio/flac")
                            .header(axum::http::header::ACCEPT_RANGES, "bytes")
                            .header(
                                axum::http::header::CONTENT_RANGE,
                                format!("bytes {start}-{end}/{}", flac.len()),
                            )
                            .body(axum::body::Body::from(chunk))
                            .unwrap();
                    }
                    axum::response::Response::builder()
                        .status(StatusCode::OK)
                        .header(axum::http::header::CONTENT_TYPE, "audio/flac")
                        .header(axum::http::header::ACCEPT_RANGES, "bytes")
                        .body(axum::body::Body::from(flac))
                        .unwrap()
                }
            }),
        );
        tokio::spawn(async move {
            let _ = axum::serve(l, media_router).await;
        });

        let app = crate::router(s.clone());
        let ep_clear = "zone-clear-save-ep-1";
        let mut qi = QueueItem::new(media_url.clone());
        qi.ep_id = Some(ep_clear.into());
        zone.enqueue(vec![qi], Insert::End);
        zone.play_index(0);
        let mut w = zone.watch();
        tokio::time::timeout(
            Duration::from_secs(6),
            w.wait_for(|st| st.now_playing.as_ref().is_some_and(|np| np.position_ms >= 800)),
        )
        .await
        .unwrap()
        .unwrap();
        zone.pause();
        let _ = tokio::time::timeout(Duration::from_secs(2), zone.wait_acked()).await;

        let (st, _) = route_call(&app, "DELETE", "/v1/zones/kitchen/queue", "owner-tok", None).await;
        assert_eq!(st, StatusCode::NO_CONTENT);
        assert!(progress_of(&s, &Who::Owner)[ep_clear].position_ms >= 800);

        // Replacing queue via POST /v1/zones/{id}/queue { replace: true } also persists position.
        let ep_replace = "zone-replace-save-ep-2";
        let mut qi2 = QueueItem::new(media_url.clone());
        qi2.ep_id = Some(ep_replace.into());
        zone.enqueue(vec![qi2], Insert::End);
        zone.play_index(0);
        let mut w2 = zone.watch();
        tokio::time::timeout(
            Duration::from_secs(6),
            w2.wait_for(|st| st.now_playing.as_ref().is_some_and(|np| np.position_ms >= 800)),
        )
        .await
        .unwrap()
        .unwrap();
        zone.pause();
        let _ = tokio::time::timeout(Duration::from_secs(2), zone.wait_acked()).await;

        let (st, _) = route_call(
            &app,
            "POST",
            "/v1/zones/kitchen/queue",
            "owner-tok",
            Some(serde_json::json!({"items": [{"uri": media_url}], "replace": true, "play": false})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert!(progress_of(&s, &Who::Owner)[ep_replace].position_ms >= 800);
    }

    #[tokio::test]
    async fn podcast_feed_request_carries_no_contact() {
        use std::io::{Read, Write};

        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), Some("fixture-owner")).await;
        s.set_contact("owner@example.org").unwrap();

        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/feed.xml", l.local_addr().unwrap());
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            if let Ok((mut c, _)) = l.accept() {
                let mut req = [0u8; 4096];
                let n = c.read(&mut req).unwrap_or(0);
                let _ = tx.send(String::from_utf8_lossy(&req[..n]).into_owned());
                let answer = format!("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{FEED}");
                let _ = c.write_all(answer.as_bytes());
            }
        });

        let feed = fetch_feed(&s, &url).await.unwrap();
        assert_eq!(feed.title, "Test & Show");
        let raw = rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap();
        let ua = raw
            .lines()
            .find(|l| l.to_ascii_lowercase().starts_with("user-agent:"))
            .expect("User-Agent header sent");
        assert!(ua.to_ascii_lowercase().contains("pubky-music-node/"), "{ua}");
        assert!(
            !ua.contains("owner@example.org"),
            "contact leaked to podcast host: {ua}"
        );
    }

    #[tokio::test]
    async fn podcast_search_sends_contact_to_pinakes_only() {
        use std::io::{Read, Write};

        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), Some("fixture-owner")).await;
        s.set_contact("owner@example.org").unwrap();

        let accept_once = |body: &'static str| {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}", l.local_addr().unwrap());
            let (tx, rx) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                if let Ok((mut c, _)) = l.accept() {
                    let mut req = [0u8; 4096];
                    let n = c.read(&mut req).unwrap_or(0);
                    let _ = tx.send(String::from_utf8_lossy(&req[..n]).into_owned());
                    let answer = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{body}"
                    );
                    let _ = c.write_all(answer.as_bytes());
                }
            });
            (url, rx)
        };

        let (pinakes_url, pinakes_rx) = accept_once(r#"{"items":[]}"#);
        let (itunes_url, itunes_rx) = accept_once(r#"{"results":[]}"#);

        let shows = pm_sources::podcasts::search_shows_with_clients(
            &s.http_client_with_contact(),
            &s.http_client(),
            &pinakes_url,
            &itunes_url,
            "ambient",
            10,
            &[],
        )
        .await
        .unwrap();
        assert!(shows.is_empty());

        let pinakes_req = pinakes_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .unwrap();
        let pinakes_ua = pinakes_req
            .lines()
            .find(|l| l.to_ascii_lowercase().starts_with("user-agent:"))
            .unwrap();
        assert!(pinakes_ua.contains("owner@example.org"), "{pinakes_ua}");

        let itunes_req = itunes_rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap();
        let itunes_ua = itunes_req
            .lines()
            .find(|l| l.to_ascii_lowercase().starts_with("user-agent:"))
            .unwrap();
        assert!(
            itunes_ua.to_ascii_lowercase().contains("pubky-music-node/"),
            "{itunes_ua}"
        );
        assert!(
            !itunes_ua.contains("owner@example.org"),
            "contact leaked to iTunes: {itunes_ua}"
        );
    }
}
