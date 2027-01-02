//! Getting a Pinakes card for any music link (steward, owner bug "Pinakes
//! has not seen this link").
//!
//! `GET /v1/resources/by-uri` only knows links someone tagged. For any other
//! link the node asks Pinakes to read it now (`POST /v1/resolve`): the card
//! comes back at once (`ok`) or as `pending` while Pinakes reads the page.
//! Resolves are paced under Pinakes' 30 a minute per IP, cached, and the same
//! link is never resolved twice at the same time. Callers show the
//! provider's own data meanwhile and ask again later.

use crate::state::NodeState;
use futures_util::future::{BoxFuture, FutureExt, Shared};
use pm_pubky::pinakes::{PinakesError, ResourceDetail};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Pinakes allows 30 resolves a minute per IP; stay under it.
pub const RESOLVE_INTERVAL: Duration = Duration::from_millis(2100);
/// A card is kept this long before it is asked for again.
const FOUND_TTL: Duration = Duration::from_secs(3600);
/// A pending or unknown link is not resolved again sooner than this.
pub const RETRY_AFTER: Duration = Duration::from_secs(20);
/// Minimum and maximum negative backoff honored from a server's `Retry-After` header.
const MIN_ERROR_RETRY_AFTER: Duration = Duration::from_secs(1);
const MAX_ERROR_RETRY_AFTER: Duration = Duration::from_secs(300);
/// Maximum number of entries kept in each negative `by-uri` cache.
const MAX_BY_URI_MISSES: usize = 4096;
/// Re-check a newly resolved `ok` card with no `also_on` links at most this many times
/// (`retry_after`, then `3 * retry_after`) before keeping it for [`FOUND_TTL`], so delayed
/// cross-service matches appear soon without hammering Pinakes for links with no matches.
const EMPTY_ALSO_ON_RETRIES: u32 = 2;

#[derive(Debug, Clone, PartialEq)]
pub enum Card {
    /// Pinakes has the card.
    Found(Box<ResourceDetail>),
    /// Pinakes is reading the link; the pending card when it sent one.
    Reading(Option<Box<ResourceDetail>>),
    /// Pinakes cannot read this link (or is unreachable).
    Unknown,
}

type Inflight = Shared<BoxFuture<'static, Card>>;
type LookupInflight = Shared<BoxFuture<'static, LookupOutcome>>;

#[derive(Clone)]
enum LookupOutcome {
    Card(Card),
    NotFound,
    Error,
}

struct CacheEntry {
    at: Instant,
    backoff_until: Option<Instant>,
    card: Card,
    empty_also_on_hits: u32,
    ingested: bool,
}

#[derive(Default)]
struct ReaderCache {
    epoch: u64,
    map: HashMap<String, CacheEntry>,
    by_uri_misses: HashMap<String, Instant>,
    by_uri_errors: HashMap<String, Instant>,
}

fn insert_bounded_deadline(map: &mut HashMap<String, Instant>, uri: String, until: Instant, now: Instant) {
    map.retain(|_, exp| *exp > now);
    if !map.contains_key(&uri) && map.len() >= MAX_BY_URI_MISSES {
        if let Some(oldest) = map.iter().min_by_key(|(_, exp)| **exp).map(|(k, _)| k.clone()) {
            map.remove(&oldest);
        }
    }
    map.entry(uri)
        .and_modify(|cur| *cur = (*cur).max(until))
        .or_insert(until);
}

fn bounded_error_backoff(retry_after: Option<Duration>, default_retry: Duration) -> Duration {
    match retry_after {
        Some(d) => d.clamp(MIN_ERROR_RETRY_AFTER.min(default_retry), MAX_ERROR_RETRY_AFTER),
        None => default_retry,
    }
}

fn pinakes_error_retry_after(err: &PinakesError) -> Option<Duration> {
    match err {
        PinakesError::RateLimited { retry_after } | PinakesError::ServiceUnavailable { retry_after } => {
            *retry_after
        }
        _ => None,
    }
}

fn discovery_error_retry_after(err: &pm_pubky::discovery::DiscoveryError) -> Option<Duration> {
    match err {
        pm_pubky::discovery::DiscoveryError::Pinakes(e) => pinakes_error_retry_after(e),
        _ => None,
    }
}

impl ReaderCache {
    fn preserve_found(&mut self, uri: &str, backoff: Option<Duration>) -> Option<Card> {
        let entry = self.map.get_mut(uri)?;
        if !matches!(entry.card, Card::Found(_)) {
            return None;
        }
        let now = Instant::now();
        entry.at = now;
        if let Some(b) = backoff {
            let until = now + b;
            entry.backoff_until = Some(entry.backoff_until.map_or(until, |cur| cur.max(until)));
        }
        Some(entry.card.clone())
    }
}

pub struct PinakesReader {
    /// How long a pending or unknown answer stands (tests shorten it).
    pub retry_after: Mutex<Duration>,
    cache: Mutex<ReaderCache>,
    by_uri_inflight: Mutex<HashMap<(u64, String), LookupInflight>>,
    inflight: Mutex<HashMap<(u64, String), Inflight>>,
    last_resolve: tokio::sync::Mutex<Option<Instant>>,
}

impl Default for PinakesReader {
    fn default() -> Self {
        Self {
            retry_after: Mutex::new(RETRY_AFTER),
            cache: Default::default(),
            by_uri_inflight: Default::default(),
            inflight: Default::default(),
            last_resolve: Default::default(),
        }
    }
}

fn entry_ttl(entry: &CacheEntry, retry: Duration) -> Duration {
    match &entry.card {
        Card::Found(r) => {
            if !r.also_on().is_empty() || entry.empty_also_on_hits > EMPTY_ALSO_ON_RETRIES {
                FOUND_TTL
            } else if entry.empty_also_on_hits <= 1 {
                retry
            } else {
                retry.saturating_mul(3).min(FOUND_TTL)
            }
        }
        Card::Reading(_) | Card::Unknown => retry,
    }
}

fn card_from_resource(r: ResourceDetail) -> Card {
    if r.card.is_ok() {
        Card::Found(Box::new(r))
    } else {
        Card::Reading(Some(Box::new(r)))
    }
}

impl PinakesReader {
    pub(crate) fn cached(&self, uri: &str, current_epoch: u64) -> Option<Card> {
        let retry = *self.retry_after.lock().expect("reader retry");
        let c = self.cache.lock().expect("reader cache");
        if c.epoch != current_epoch {
            return None;
        }
        let e = c.map.get(uri)?;
        let ttl = entry_ttl(e, retry);
        let valid = e.at.elapsed() < ttl || e.backoff_until.is_some_and(|until| Instant::now() < until);
        valid.then(|| e.card.clone())
    }

    pub(crate) fn remember(&self, uri: &str, card: &Card, start_epoch: u64) -> Card {
        self.remember_with_backoff(uri, card, start_epoch, None)
    }

    fn remember_with_backoff(
        &self,
        uri: &str,
        card: &Card,
        start_epoch: u64,
        backoff: Option<Duration>,
    ) -> Card {
        let retry = *self.retry_after.lock().expect("reader retry");
        let mut c = self.cache.lock().expect("reader cache");
        if c.epoch != start_epoch {
            return card.clone();
        }
        if !matches!(card, Card::Found(_)) {
            if let Some(kept) = c.preserve_found(uri, backoff) {
                return kept;
            }
        }
        let empty_also_on_hits = match card {
            Card::Found(r) if r.also_on().is_empty() => match c.map.get(uri) {
                Some(prev) if matches!(&prev.card, Card::Found(pr) if pr.also_on().is_empty()) => {
                    if prev.at.elapsed() < entry_ttl(prev, retry) {
                        prev.empty_also_on_hits
                    } else {
                        prev.empty_also_on_hits.saturating_add(1)
                    }
                }
                _ => 1,
            },
            _ => 0,
        };
        let now = Instant::now();
        c.map.insert(
            uri.to_string(),
            CacheEntry {
                at: now,
                backoff_until: backoff.map(|b| now + b),
                card: card.clone(),
                empty_also_on_hits,
                ingested: false,
            },
        );
        if matches!(card, Card::Found(_)) {
            c.by_uri_misses.remove(uri);
            c.by_uri_errors.remove(uri);
        }
        card.clone()
    }

    pub(crate) fn ingest_once(&self, s: &NodeState, uri: &str, card: &Card, start_epoch: u64) {
        if !matches!(card, Card::Found(_) | Card::Reading(Some(_))) {
            return;
        }
        let should_ingest = {
            let mut c = self.cache.lock().expect("reader cache");
            if c.epoch != start_epoch {
                false
            } else if let Some(entry) = c.map.get_mut(uri) {
                if entry.ingested {
                    false
                } else {
                    entry.ingested = true;
                    true
                }
            } else {
                true
            }
        };
        if should_ingest {
            crate::suggested_tags::ingest_reader_card(s, uri, card, start_epoch);
        }
    }

    fn recent_by_uri_miss(&self, uri: &str, current_epoch: u64) -> bool {
        let c = self.cache.lock().expect("reader cache");
        c.epoch == current_epoch && c.by_uri_misses.get(uri).is_some_and(|exp| Instant::now() < *exp)
    }

    fn note_by_uri_miss(&self, uri: &str, start_epoch: u64) {
        let retry = *self.retry_after.lock().expect("reader retry");
        let mut c = self.cache.lock().expect("reader cache");
        if c.epoch == start_epoch {
            let now = Instant::now();
            insert_bounded_deadline(&mut c.by_uri_misses, uri.to_string(), now + retry, now);
        }
    }

    fn recent_by_uri_error(&self, uri: &str, current_epoch: u64) -> bool {
        let c = self.cache.lock().expect("reader cache");
        c.epoch == current_epoch && c.by_uri_errors.get(uri).is_some_and(|exp| Instant::now() < *exp)
    }

    pub(crate) fn note_by_uri_error(&self, uri: &str, start_epoch: u64, retry_after: Option<Duration>) {
        let _ = self.note_by_uri_error_or_preserve(uri, start_epoch, retry_after);
    }

    fn note_by_uri_error_or_preserve(
        &self,
        uri: &str,
        start_epoch: u64,
        retry_after: Option<Duration>,
    ) -> Option<Card> {
        let retry = *self.retry_after.lock().expect("reader retry");
        let backoff = bounded_error_backoff(retry_after, retry);
        let mut c = self.cache.lock().expect("reader cache");
        if c.epoch != start_epoch {
            return None;
        }
        if let Some(kept) = c.preserve_found(uri, Some(backoff)) {
            return Some(kept);
        }
        let now = Instant::now();
        insert_bounded_deadline(&mut c.by_uri_errors, uri.to_string(), now + backoff, now);
        None
    }

    fn preserve_found_and_backoff(&self, uri: &str, start_epoch: u64) -> Option<Card> {
        let mut c = self.cache.lock().expect("reader cache");
        if c.epoch != start_epoch {
            return None;
        }
        c.preserve_found(uri, None)
    }

    pub fn clear(&self, new_epoch: u64) {
        let mut c = self.cache.lock().expect("reader cache");
        c.epoch = new_epoch;
        c.map.clear();
        c.by_uri_misses.clear();
        c.by_uri_errors.clear();
    }

    /// Wait for the next resolve slot.
    async fn pace(&self) {
        let mut last = self.last_resolve.lock().await;
        if let Some(t) = *last {
            let e = t.elapsed();
            if e < RESOLVE_INTERVAL {
                tokio::time::sleep(RESOLVE_INTERVAL - e).await;
            }
        }
        *last = Some(Instant::now());
    }
}

#[derive(Clone, Copy)]
enum InflightSlot {
    ByUri,
    Resolve,
}

/// A read's place in an inflight map, given up when the read ends.
struct Place(std::sync::Arc<NodeState>, InflightSlot, (u64, String));

impl Drop for Place {
    fn drop(&mut self) {
        match self.1 {
            InflightSlot::ByUri => {
                if let Ok(mut inflight) = self.0.pinakes_reader.by_uri_inflight.lock() {
                    inflight.remove(&self.2);
                }
            }
            InflightSlot::Resolve => {
                if let Ok(mut inflight) = self.0.pinakes_reader.inflight.lock() {
                    inflight.remove(&self.2);
                }
            }
        }
    }
}

/// Ask Pinakes `by-uri` once at a time per `(epoch, link)` so concurrent refreshes share one
/// lookup and one retry-counter update without joining stale pre-reconnect lookups.
async fn lookup_by_uri(s: &std::sync::Arc<NodeState>, start_epoch: u64, uri: &str) -> LookupOutcome {
    let key = (start_epoch, uri.to_string());
    let fut = {
        let mut inflight = s
            .pinakes_reader
            .by_uri_inflight
            .lock()
            .expect("reader by-uri inflight");
        if let Some(f) = inflight.get(&key) {
            f.clone()
        } else {
            let st = s.clone();
            let u = uri.to_string();
            let k = key.clone();
            let lookup = tokio::spawn(async move {
                let _place = Place(st.clone(), InflightSlot::ByUri, k);
                let (cur_epoch, maybe_d) = st.discovery_snapshot();
                if cur_epoch != start_epoch {
                    return LookupOutcome::Error;
                }
                let Some(d) = maybe_d else {
                    return LookupOutcome::Error;
                };
                match d.resource_for_once(&u).await {
                    Ok(Some(r)) => {
                        if st.pinakes_epoch() != start_epoch {
                            return LookupOutcome::Error;
                        }
                        let c = card_from_resource(r);
                        let kept = st.pinakes_reader.remember(&u, &c, start_epoch);
                        LookupOutcome::Card(kept)
                    }
                    Ok(None) => {
                        if st.pinakes_epoch() != start_epoch {
                            return LookupOutcome::Error;
                        }
                        match st.pinakes_reader.preserve_found_and_backoff(&u, start_epoch) {
                            Some(kept) => LookupOutcome::Card(kept),
                            None => LookupOutcome::NotFound,
                        }
                    }
                    Err(e) => {
                        tracing::debug!(uri = %u, "pinakes by-uri: {e}");
                        let retry_after = discovery_error_retry_after(&e);
                        match st
                            .pinakes_reader
                            .note_by_uri_error_or_preserve(&u, start_epoch, retry_after)
                        {
                            Some(kept) => LookupOutcome::Card(kept),
                            None => LookupOutcome::Error,
                        }
                    }
                }
            });
            let f: LookupInflight = async move { lookup.await.unwrap_or(LookupOutcome::Error) }
                .boxed()
                .shared();
            inflight.insert(key, f.clone());
            f
        }
    };
    fut.await
}

async fn cached_or_by_uri(s: &std::sync::Arc<NodeState>, uri: &str) -> Result<(Card, u64), u64> {
    let start_epoch = s.pinakes_epoch();
    if crate::activity::is_search_link(uri) {
        return Ok((Card::Unknown, start_epoch));
    }
    if let Some(c) = s.pinakes_reader.cached(uri, start_epoch) {
        return Ok((c, start_epoch));
    }
    if s.pinakes_reader.recent_by_uri_error(uri, start_epoch) {
        return Ok((Card::Unknown, start_epoch));
    }
    match lookup_by_uri(s, start_epoch, uri).await {
        LookupOutcome::Card(c) => Ok((c, start_epoch)),
        LookupOutcome::NotFound => Err(start_epoch),
        LookupOutcome::Error => Ok((Card::Unknown, start_epoch)),
    }
}

/// Like [`card`], without automatically persisting `song_identity` or `suggested_tags` links so
/// callers that require recording validation can inspect the card before calling `ingest_once`.
pub(crate) async fn card_without_ingest(s: &std::sync::Arc<NodeState>, uri: &str) -> (Card, u64) {
    let uri = uri.trim().to_string();
    match cached_or_by_uri(s, &uri).await {
        Ok(res) => res,
        Err(_) => resolve_raw(s, &uri).await,
    }
}

/// Like [`card_by_uri`], without automatically persisting `song_identity` or `suggested_tags` links.
pub(crate) async fn card_by_uri_without_ingest(s: &std::sync::Arc<NodeState>, uri: &str) -> (Card, u64) {
    let uri = uri.trim();
    let start_epoch = s.pinakes_epoch();
    if crate::activity::is_search_link(uri) {
        return (Card::Unknown, start_epoch);
    }
    if let Some(c) = s.pinakes_reader.cached(uri, start_epoch) {
        return (c, start_epoch);
    }
    if s.pinakes_reader.recent_by_uri_miss(uri, start_epoch)
        || s.pinakes_reader.recent_by_uri_error(uri, start_epoch)
    {
        return (Card::Unknown, start_epoch);
    }
    match lookup_by_uri(s, start_epoch, uri).await {
        LookupOutcome::Card(c) => (c, start_epoch),
        LookupOutcome::NotFound => {
            s.pinakes_reader.note_by_uri_miss(uri, start_epoch);
            (Card::Unknown, start_epoch)
        }
        LookupOutcome::Error => (Card::Unknown, start_epoch),
    }
}

/// The card for `uri`: cached, else by-uri, else a (paced, deduplicated)
/// resolve. Never an error: an unreachable Pinakes is `Unknown`.
pub async fn card(s: &std::sync::Arc<NodeState>, uri: &str) -> Card {
    let uri = uri.trim().to_string();
    let (c, epoch) = card_without_ingest(s, &uri).await;
    s.pinakes_reader.ingest_once(s, &uri, &c, epoch);
    c
}

/// Cached card or existing Pinakes `by-uri` entry without triggering a resolve.
#[cfg(test)]
pub(crate) async fn card_by_uri(s: &std::sync::Arc<NodeState>, uri: &str) -> Card {
    let uri = uri.trim();
    let (c, epoch) = card_by_uri_without_ingest(s, uri).await;
    s.pinakes_reader.ingest_once(s, uri, &c, epoch);
    c
}

/// A link's card without waiting for Pinakes to read it: the cache, else what Pinakes already
/// has (by-uri); a link it hasn't read yet is read in the background and answers
/// [`Card::Reading`] now (the page asks again). `GET /v1/cards` uses it, so a playlist of unread
/// links never holds the browser's connections while the reads wait their turn.
pub async fn card_now(s: &std::sync::Arc<NodeState>, uri: &str) -> Card {
    let uri = uri.trim().to_string();
    match cached_or_by_uri(s, &uri).await {
        Ok((c, epoch)) => {
            s.pinakes_reader.ingest_once(s, &uri, &c, epoch);
            c
        }
        Err(start_epoch) => {
            if s.discovery().is_some() {
                let st = s.clone();
                tokio::spawn(async move {
                    if st.pinakes_epoch() == start_epoch
                        && st.pinakes_reader.cached(&uri, start_epoch).is_none()
                        && !st.pinakes_reader.recent_by_uri_error(&uri, start_epoch)
                    {
                        resolve(&st, &uri).await;
                    }
                });
            }
            Card::Reading(None)
        }
    }
}

async fn resolve_raw(s: &std::sync::Arc<NodeState>, uri: &str) -> (Card, u64) {
    let start_epoch = s.pinakes_epoch();
    if crate::activity::is_search_link(uri) {
        return (Card::Unknown, start_epoch);
    }
    if s.pinakes_reader.recent_by_uri_error(uri, start_epoch) {
        return (
            s.pinakes_reader.cached(uri, start_epoch).unwrap_or(Card::Unknown),
            start_epoch,
        );
    }
    let key = (start_epoch, uri.to_string());
    let fut = {
        let mut inflight = s.pinakes_reader.inflight.lock().expect("reader inflight");
        if let Some(f) = inflight.get(&key) {
            f.clone()
        } else {
            let st = s.clone();
            let u = uri.to_string();
            let k = key.clone();
            // On a task of its own: a caller that goes away (a page's request dropped midway)
            // stops asking, and a read nobody asks for would stand still where it is, with its
            // turn in `pace` taken and its place in `inflight`, and every later read behind it
            let read = tokio::spawn(async move {
                // (its place is given up when the read ends, however it ends)
                let _place = Place(st.clone(), InflightSlot::Resolve, k);
                let (cur_epoch, maybe_d) = st.discovery_snapshot();
                if cur_epoch != start_epoch {
                    return Card::Unknown;
                }
                let mut error_retry_after: Option<Option<Duration>> = None;
                let raw = match maybe_d {
                    None => Card::Unknown,
                    Some(d) => {
                        st.pinakes_reader.pace().await;
                        if st.pinakes_epoch() != start_epoch {
                            return Card::Unknown;
                        }
                        match d.pinakes().resolve_once(&u).await {
                            Ok(r) => card_from_resource(r),
                            Err(PinakesError::Pending(r)) => Card::Reading(Some(r)),
                            Err(e) => {
                                tracing::debug!(uri = %u, "pinakes resolve: {e}");
                                error_retry_after = Some(pinakes_error_retry_after(&e));
                                Card::Unknown
                            }
                        }
                    }
                };
                if st.pinakes_epoch() == start_epoch {
                    if let Some(retry_after) = error_retry_after {
                        let retry = *st.pinakes_reader.retry_after.lock().expect("reader retry");
                        let backoff = bounded_error_backoff(retry_after, retry);
                        st.pinakes_reader.note_by_uri_error(&u, start_epoch, retry_after);
                        st.pinakes_reader
                            .remember_with_backoff(&u, &raw, start_epoch, Some(backoff))
                    } else {
                        st.pinakes_reader.remember(&u, &raw, start_epoch)
                    }
                } else {
                    raw
                }
            });
            let f: Inflight = async move { read.await.unwrap_or(Card::Unknown) }
                .boxed()
                .shared();
            inflight.insert(key, f.clone());
            f
        }
    };
    (fut.await, start_epoch)
}

/// Ask Pinakes to read `uri`, once at a time per `(epoch, link)`. Never an import's search link:
/// its words are a private playlist's.
pub async fn resolve(s: &std::sync::Arc<NodeState>, uri: &str) -> Card {
    let uri = uri.trim();
    let (c, epoch) = resolve_raw(s, uri).await;
    s.pinakes_reader.ingest_once(s, uri, &c, epoch);
    c
}

/// Resolve links in the background (rows that are not in Pinakes yet), so
/// the next look finds their cards. Checks cache and `by-uri` first so already-resolved links do
/// not consume the paced resolve budget, and skips links with a live error deadline so `by-uri`
/// errors back off without falling through to `POST /v1/resolve`.
pub fn resolve_later(s: &std::sync::Arc<NodeState>, uris: Vec<String>) {
    if uris.is_empty() || s.discovery().is_none() {
        return;
    }
    let st = s.clone();
    tokio::spawn(async move {
        for raw_u in uris {
            let u = raw_u.trim();
            let epoch = st.pinakes_epoch();
            if st.pinakes_reader.cached(u, epoch).is_none()
                && !st.pinakes_reader.recent_by_uri_error(u, epoch)
            {
                card(&st, u).await;
            }
        }
    });
}

/// A link's card as `GET /v1/cards` answers it: what a collection shows for an item it doesn't
/// play (a web page, a post, an album the library hasn't got), TASK-pinakes-social-ux.md B3.
#[derive(Debug, serde::Serialize, PartialEq)]
pub struct CardView {
    pub uri: String,
    /// `found`, `reading` (Pinakes is reading the page: ask again shortly) or `unknown`.
    pub status: &'static str,
    /// The schema.org type Pinakes gives it (`Article`, `VideoObject`, `MusicAlbum`, …).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Only ever an http(s) address.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub site: Option<String>,
}

#[derive(Debug, serde::Deserialize)]
pub struct CardQuery {
    pub uri: String,
}

/// `GET /v1/cards?uri=`: the Pinakes card for any link (cached, read on demand, never an error).
pub(crate) async fn get_card(
    axum::extract::State(s): axum::extract::State<std::sync::Arc<NodeState>>,
    axum::extract::Query(q): axum::extract::Query<CardQuery>,
) -> crate::ApiResult<CardView> {
    let uri = q.uri.trim().to_string();
    if uri.is_empty() {
        return Err(crate::ApiError::bad_request("uri is required"));
    }
    // An import's search link holds a private playlist's words: never asked of Pinakes
    if crate::activity::is_search_link(&uri) {
        return Ok(axum::Json(CardView {
            uri,
            status: "unknown",
            kind: None,
            name: None,
            description: None,
            image: None,
            site: None,
        }));
    }
    let web = |u: Option<String>| u.filter(|u| u.starts_with("https://") || u.starts_with("http://"));
    let view = |status, r: Option<Box<ResourceDetail>>| {
        let c = r.map(|r| r.card);
        CardView {
            uri: uri.clone(),
            status,
            kind: c.as_ref().and_then(|c| c.type_.clone()),
            name: c.as_ref().and_then(|c| c.name.clone()),
            description: c.as_ref().and_then(|c| c.description.clone()),
            image: web(c.as_ref().and_then(|c| c.image.clone())),
            site: c.and_then(|c| c.site),
        }
    };
    Ok(axum::Json(match card_now(&s, &uri).await {
        Card::Found(r) => view("found", Some(r)),
        Card::Reading(r) => view("reading", r),
        Card::Unknown => view("unknown", None),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::extract::{Query, Request};
    use axum::http::{header, StatusCode};
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use http_body_util::BodyExt;
    use serde_json::{json, Value};
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    use std::sync::Arc;
    use tower::ServiceExt;

    #[tokio::test]
    async fn fresh_ok_card_without_also_on_refreshes_briefly_then_settles() {
        let fixture = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../pm-pubky/tests/fixtures/pinakes/music/card-deezer-album-cut-to-the-feeling.json"
        ))
        .unwrap();
        let full_card: Value = serde_json::from_str(&fixture).unwrap();
        let mut empty_card = full_card.clone();
        empty_card["also_on"] = json!([]);

        let empty_uri = "https://www.deezer.com/album/41839661";
        let linkless_uri = "https://tidal.com/album/58990510";

        let by_uri_delayed = Arc::new(AtomicUsize::new(0));
        let resolves_delayed = Arc::new(AtomicUsize::new(0));
        let by_uri_linkless = Arc::new(AtomicUsize::new(0));
        let resolves_linkless = Arc::new(AtomicUsize::new(0));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mock = Router::new()
            .route(
                "/v1/resources/by-uri",
                get({
                    let by_uri_delayed = by_uri_delayed.clone();
                    let by_uri_linkless = by_uri_linkless.clone();
                    let full_card = full_card.clone();
                    let empty_card = empty_card.clone();
                    move |Query(q): Query<HashMap<String, String>>| {
                        let uri = q.get("uri").cloned().unwrap_or_default();
                        let by_uri_delayed = by_uri_delayed.clone();
                        let by_uri_linkless = by_uri_linkless.clone();
                        let full_card = full_card.clone();
                        let empty_card = empty_card.clone();
                        async move {
                            if uri == empty_uri {
                                let n = by_uri_delayed.fetch_add(1, SeqCst);
                                return match n {
                                    0 => (StatusCode::NOT_FOUND, r#"{"error":"not found"}"#.to_string()),
                                    1 => (StatusCode::OK, empty_card.to_string()),
                                    _ => (StatusCode::OK, full_card.to_string()),
                                };
                            }
                            if uri == linkless_uri {
                                let n = by_uri_linkless.fetch_add(1, SeqCst);
                                return match n {
                                    0 => (StatusCode::NOT_FOUND, r#"{"error":"not found"}"#.to_string()),
                                    _ => {
                                        let mut v = empty_card;
                                        v["uri"] = json!(linkless_uri);
                                        (StatusCode::OK, v.to_string())
                                    }
                                };
                            }
                            (StatusCode::NOT_FOUND, r#"{"error":"not found"}"#.to_string())
                        }
                    }
                }),
            )
            .route(
                "/v1/resolve",
                post({
                    let resolves_delayed = resolves_delayed.clone();
                    let resolves_linkless = resolves_linkless.clone();
                    let empty_card = empty_card.clone();
                    move |Json(body): Json<Value>| {
                        let resolves_delayed = resolves_delayed.clone();
                        let resolves_linkless = resolves_linkless.clone();
                        let empty_card = empty_card.clone();
                        async move {
                            let uri = body["uri"].as_str().unwrap_or_default();
                            if uri == empty_uri {
                                resolves_delayed.fetch_add(1, SeqCst);
                                (
                                    StatusCode::OK,
                                    [(header::CONTENT_TYPE, "application/json")],
                                    empty_card.to_string(),
                                )
                            } else {
                                resolves_linkless.fetch_add(1, SeqCst);
                                let mut v = empty_card;
                                v["uri"] = json!(linkless_uri);
                                (
                                    StatusCode::OK,
                                    [(header::CONTENT_TYPE, "application/json")],
                                    v.to_string(),
                                )
                            }
                        }
                    }
                }),
            );
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let pubky = pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s = crate::tests::state_with(dir.path(), None, pubky).await;
        let app = crate::router(s.clone());

        let get_item = || async {
            let resp = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri("/v1/discover/item?uri=https%3A%2F%2Fwww.deezer.com%2Falbum%2F41839661")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            let raw = resp.into_body().collect().await.unwrap().to_bytes();
            serde_json::from_slice::<Value>(&raw).unwrap()
        };

        // Use non-zero retry_after (120 ms -> backoff tier 360 ms) to verify both the short
        // first retry window and the longer 3 * retry_after second window, plus FOUND_TTL settle.
        *s.pinakes_reader.retry_after.lock().unwrap() = Duration::from_millis(120);

        // Initial resolve returns ok with empty `also_on`; immediate re-ask stays cached.
        let first = get_item().await;
        assert!(first["item"]["also_on"].as_array().unwrap().is_empty(), "{first}");
        let second = get_item().await;
        assert!(second["item"]["also_on"].as_array().unwrap().is_empty());
        assert_eq!(by_uri_delayed.load(SeqCst), 1);
        assert_eq!(resolves_delayed.load(SeqCst), 1);

        // Wait past retry_after (120 ms): retry #1 sees still-empty and enters 3 * retry_after (360 ms).
        tokio::time::sleep(Duration::from_millis(150)).await;
        let mid = get_item().await;
        assert!(mid["item"]["also_on"].as_array().unwrap().is_empty());
        assert_eq!(by_uri_delayed.load(SeqCst), 2);

        // Halfway through 3 * retry_after (180 ms < 360 ms), entry MUST still be cached!
        tokio::time::sleep(Duration::from_millis(180)).await;
        let still_mid = get_item().await;
        assert!(still_mid["item"]["also_on"].as_array().unwrap().is_empty());
        assert_eq!(
            by_uri_delayed.load(SeqCst),
            2,
            "must stay in 3 * retry_after tier"
        );

        // Once 3 * retry_after has elapsed (180 + 220 = 400 ms > 360 ms), delayed `also_on` arrives.
        tokio::time::sleep(Duration::from_millis(220)).await;
        let filled = get_item().await;
        assert!(
            !filled["item"]["also_on"].as_array().unwrap().is_empty(),
            "delayed also_on must appear once short TTL refreshes: {filled}"
        );
        assert_eq!(by_uri_delayed.load(SeqCst), 3);
        assert_eq!(resolves_delayed.load(SeqCst), 1);

        // Once `also_on` is present, it is cached for FOUND_TTL even past 3 * retry_after.
        tokio::time::sleep(Duration::from_millis(400)).await;
        let settled = get_item().await;
        assert!(!settled["item"]["also_on"].as_array().unwrap().is_empty());
        assert_eq!(by_uri_delayed.load(SeqCst), 3);

        // A link that truly never gains `also_on` refreshes across 120 ms and 360 ms, then settles into FOUND_TTL.
        let initial = card(&s, linkless_uri).await;
        assert!(matches!(initial, Card::Found(ref r) if r.also_on().is_empty()));
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(matches!(card(&s, linkless_uri).await, Card::Found(ref r) if r.also_on().is_empty()));
        assert_eq!(by_uri_linkless.load(SeqCst), 2);
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert!(matches!(card(&s, linkless_uri).await, Card::Found(ref r) if r.also_on().is_empty()));
        assert_eq!(by_uri_linkless.load(SeqCst), 3);

        // Even past another 3 * retry_after, settled linkless card stays in FOUND_TTL.
        tokio::time::sleep(Duration::from_millis(420)).await;
        for _ in 0..4 {
            assert!(matches!(card(&s, linkless_uri).await, Card::Found(ref r) if r.also_on().is_empty()));
        }
        assert_eq!(resolves_linkless.load(SeqCst), 1);
        assert_eq!(
            by_uri_linkless.load(SeqCst),
            1 + EMPTY_ALSO_ON_RETRIES as usize,
            "linkless card must settle into FOUND_TTL without hammering Pinakes"
        );
    }

    #[tokio::test]
    async fn empty_also_on_coalesces_concurrent_calls_and_preserves_found_on_failures() {
        let fixture = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../pm-pubky/tests/fixtures/pinakes/music/card-deezer-album-cut-to-the-feeling.json"
        ))
        .unwrap();
        let full_card: Value = serde_json::from_str(&fixture).unwrap();
        let mut empty_card = full_card.clone();
        empty_card["also_on"] = json!([]);
        let mut pending_card = empty_card.clone();
        pending_card["status"] = json!("pending");

        let target_uri = "https://tidal.com/album/77777777";
        let pending_uri = "https://tidal.com/album/88888888";
        let cold_fail_uri = "https://tidal.com/album/99999999";
        let epoch_uri = "https://tidal.com/album/10101010";
        let by_uri_calls = Arc::new(AtomicUsize::new(0));
        let cold_by_uri_calls = Arc::new(AtomicUsize::new(0));
        let cold_resolves = Arc::new(AtomicUsize::new(0));
        let resolves = Arc::new(AtomicUsize::new(0));
        let mode = Arc::new(std::sync::Mutex::new("empty"));
        let arrived = Arc::new(tokio::sync::Semaphore::new(0));
        let release_gate = Arc::new(tokio::sync::Semaphore::new(0));
        let gate_next = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let slow_arrived = Arc::new(tokio::sync::Semaphore::new(0));
        let slow_release = Arc::new(tokio::sync::Semaphore::new(0));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mock = Router::new()
            .route(
                "/v1/resources/by-uri",
                get({
                    let by_uri_calls = by_uri_calls.clone();
                    let cold_by_uri_calls = cold_by_uri_calls.clone();
                    let full_card = full_card.clone();
                    let empty_card = empty_card.clone();
                    let pending_card = pending_card.clone();
                    let mode = mode.clone();
                    let arrived = arrived.clone();
                    let release_gate = release_gate.clone();
                    let gate_next = gate_next.clone();
                    let slow_arrived = slow_arrived.clone();
                    let slow_release = slow_release.clone();
                    move |Query(q): Query<HashMap<String, String>>| {
                        let uri = q.get("uri").cloned().unwrap_or_default();
                        let by_uri_calls = by_uri_calls.clone();
                        let cold_by_uri_calls = cold_by_uri_calls.clone();
                        let full_card = full_card.clone();
                        let empty_card = empty_card.clone();
                        let pending_card = pending_card.clone();
                        let mode = mode.clone();
                        let arrived = arrived.clone();
                        let release_gate = release_gate.clone();
                        let gate_next = gate_next.clone();
                        let slow_arrived = slow_arrived.clone();
                        let slow_release = slow_release.clone();
                        async move {
                            if uri == pending_uri {
                                let mut v = pending_card;
                                v["uri"] = json!(pending_uri);
                                return (StatusCode::OK, v.to_string());
                            }
                            if uri == cold_fail_uri {
                                cold_by_uri_calls.fetch_add(1, SeqCst);
                                return (StatusCode::BAD_GATEWAY, r#"{"error":"upstream"}"#.to_string());
                            }
                            if uri == epoch_uri {
                                slow_arrived.add_permits(1);
                                let _ = slow_release.acquire().await;
                                return (
                                    StatusCode::BAD_GATEWAY,
                                    r#"{"error":"slow old server"}"#.to_string(),
                                );
                            }
                            by_uri_calls.fetch_add(1, SeqCst);
                            if gate_next.swap(false, SeqCst) {
                                arrived.add_permits(1);
                                let _ = release_gate.acquire().await;
                            }
                            let cur = *mode.lock().unwrap();
                            match cur {
                                "empty" => {
                                    let mut v = empty_card;
                                    v["uri"] = json!(target_uri);
                                    (StatusCode::OK, v.to_string())
                                }
                                "502" => (StatusCode::BAD_GATEWAY, r#"{"error":"upstream"}"#.to_string()),
                                "404" => (StatusCode::NOT_FOUND, r#"{"error":"not found"}"#.to_string()),
                                "full" => {
                                    let mut v = full_card;
                                    v["uri"] = json!(target_uri);
                                    (StatusCode::OK, v.to_string())
                                }
                                _ => unreachable!(),
                            }
                        }
                    }
                }),
            )
            .route(
                "/v1/resolve",
                post({
                    let resolves = resolves.clone();
                    let cold_resolves = cold_resolves.clone();
                    move |Json(body): Json<Value>| {
                        let uri = body["uri"].as_str().unwrap_or_default().to_string();
                        let resolves = resolves.clone();
                        let cold_resolves = cold_resolves.clone();
                        async move {
                            if uri == cold_fail_uri {
                                cold_resolves.fetch_add(1, SeqCst);
                            } else {
                                resolves.fetch_add(1, SeqCst);
                            }
                            (
                                StatusCode::BAD_GATEWAY,
                                [(header::CONTENT_TYPE, "application/json")],
                                r#"{"error":"resolve failed"}"#.to_string(),
                            )
                        }
                    }
                }),
            );
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

        // Healthy second Pinakes server to prove epoch switch does not join stale in-flight lookups.
        let b_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let b_port = b_listener.local_addr().unwrap().port();
        let b_mock = Router::new().route(
            "/v1/resources/by-uri",
            get({
                let full_card = full_card.clone();
                move || {
                    let mut v = full_card.clone();
                    v["uri"] = json!(epoch_uri);
                    async move { (StatusCode::OK, v.to_string()) }
                }
            }),
        );
        tokio::spawn(async move { axum::serve(b_listener, b_mock).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let pubky = pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s = crate::tests::state_with(dir.path(), None, pubky).await;
        *s.pinakes_reader.retry_after.lock().unwrap() = Duration::from_millis(120);

        // Pending `by-uri` answer becomes `Card::Reading` and does not enter `FOUND_TTL`.
        assert!(matches!(card_now(&s, pending_uri).await, Card::Reading(Some(_))));

        // Seed `Found(empty)` (`empty_also_on_hits = 1`), then let the 120 ms TTL expire.
        assert!(matches!(card(&s, target_uri).await, Card::Found(ref r) if r.also_on().is_empty()));
        assert_eq!(by_uri_calls.load(SeqCst), 1);
        tokio::time::sleep(Duration::from_millis(150)).await;

        // Two concurrent `card` and `card_now` refreshes must coalesce into ONE `by-uri` lookup
        // and advance `empty_also_on_hits` once (entering 360 ms backoff, not settling early).
        gate_next.store(true, SeqCst);
        let s1 = s.clone();
        let s2 = s.clone();
        let f1 = tokio::spawn(async move { card(&s1, target_uri).await });
        tokio::time::timeout(Duration::from_secs(3), arrived.acquire())
            .await
            .expect("first caller must reach mock handler")
            .unwrap()
            .forget();
        let f2 = tokio::spawn(async move { card_now(&s2, target_uri).await });
        tokio::time::sleep(Duration::from_millis(20)).await;
        release_gate.add_permits(1);
        assert!(matches!(f1.await.unwrap(), Card::Found(_)));
        assert!(matches!(f2.await.unwrap(), Card::Found(_)));
        assert_eq!(
            by_uri_calls.load(SeqCst),
            2,
            "concurrent by-uri lookups must coalesce"
        );

        // `resolve_later` after short-TTL expiry must check `by-uri` cleanly without calling `/v1/resolve`.
        tokio::time::sleep(Duration::from_millis(400)).await;
        *mode.lock().unwrap() = "502";
        resolve_later(&s, vec![target_uri.to_string()]);
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(
            resolves.load(SeqCst),
            0,
            "resolve_later must check by-uri for known Found entry"
        );
        // Preserved `Found` card is returned and backed off for retry window (zero hammering).
        for _ in 0..3 {
            assert!(matches!(card(&s, target_uri).await, Card::Found(_)));
        }
        assert_eq!(
            by_uri_calls.load(SeqCst),
            3,
            "502 must preserve Found and back off"
        );

        // Cold `by-uri` 502 in `resolve_later` records an error deadline and skips `POST /v1/resolve`
        // so duplicate URIs and immediate re-runs back off instead of repeating `by-uri`.
        *s.pinakes_reader.retry_after.lock().unwrap() = Duration::from_secs(2);
        resolve_later(&s, vec![cold_fail_uri.to_string(), cold_fail_uri.to_string()]);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while !s
            .pinakes_reader
            .recent_by_uri_error(cold_fail_uri, s.pinakes_epoch())
        {
            assert!(
                tokio::time::Instant::now() < deadline,
                "resolve_later did not record error deadline after cold by-uri failure"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        resolve_later(&s, vec![cold_fail_uri.to_string()]);
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(cold_by_uri_calls.load(SeqCst), 1);
        assert_eq!(cold_resolves.load(SeqCst), 0);
        *s.pinakes_reader.retry_after.lock().unwrap() = Duration::from_millis(120);

        // An `Ok(None)` (`404`) from `by-uri` preserves `Found` without calling `/v1/resolve`,
        // and a direct `resolve()` failure (`502` -> `Card::Unknown`) also preserves `Found`.
        tokio::time::sleep(Duration::from_millis(400)).await;
        *mode.lock().unwrap() = "404";
        assert!(matches!(card(&s, target_uri).await, Card::Found(_)));
        assert_eq!(by_uri_calls.load(SeqCst), 4);
        assert_eq!(resolves.load(SeqCst), 0);
        assert!(matches!(resolve(&s, target_uri).await, Card::Found(_)));
        assert_eq!(resolves.load(SeqCst), 1);

        // Once Pinakes recovers with populated `also_on`, the delayed matches appear cleanly.
        tokio::time::sleep(Duration::from_millis(400)).await;
        *mode.lock().unwrap() = "full";
        match card(&s, target_uri).await {
            Card::Found(r) => assert!(!r.also_on().is_empty()),
            other => panic!("expected recovered Found card, got {other:?}"),
        }
        assert_eq!(by_uri_calls.load(SeqCst), 5);

        // Switching Pinakes epoch while a `by-uri` lookup is in flight must not block or leak
        // the old epoch's `Unknown` onto the new healthy server.
        let s_old = s.clone();
        let old_req = tokio::spawn(async move { card(&s_old, epoch_uri).await });
        tokio::time::timeout(Duration::from_secs(3), slow_arrived.acquire())
            .await
            .expect("slow old-epoch request must hit server A")
            .unwrap()
            .forget();
        s.set_pinakes_base(&format!("http://127.0.0.1:{b_port}")).unwrap();
        let new_resp = tokio::time::timeout(Duration::from_secs(2), card(&s, epoch_uri))
            .await
            .expect("new-epoch lookup must query server B without waiting on server A");
        assert!(matches!(new_resp, Card::Found(_)));
        slow_release.add_permits(1);
        assert_eq!(old_req.await.unwrap(), Card::Unknown);
    }

    #[tokio::test]
    async fn miss_and_error_caches_prune_expired_and_stay_bounded() {
        let dir = tempfile::tempdir().unwrap();
        let pubky = pm_pubky::config::PmPubkyConfig {
            pinakes_base: "http://127.0.0.1:1".into(),
            nexus_base: "http://127.0.0.1:1".into(),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s = crate::tests::state_with(dir.path(), None, pubky).await;
        let epoch = s.pinakes_epoch();
        let reader = &s.pinakes_reader;
        *reader.retry_after.lock().unwrap() = Duration::from_secs(20);
        let now = Instant::now();
        {
            let mut c = reader.cache.lock().unwrap();
            c.by_uri_misses.insert(
                "https://musicbrainz.org/isrc/EXPIRED00001".into(),
                now - Duration::from_secs(1),
            );
            c.by_uri_errors.insert(
                "https://musicbrainz.org/isrc/EXPIRED00002".into(),
                now - Duration::from_secs(1),
            );
        }
        for i in 0..(MAX_BY_URI_MISSES + 25) {
            let u = format!("https://musicbrainz.org/isrc/USBND{i:07}");
            reader.note_by_uri_miss(&u, epoch);
            reader.note_by_uri_error(&u, epoch, Some(Duration::from_secs(20 + i as u64)));
        }
        {
            let c = reader.cache.lock().unwrap();
            assert!(!c
                .by_uri_misses
                .contains_key("https://musicbrainz.org/isrc/EXPIRED00001"));
            assert!(!c
                .by_uri_errors
                .contains_key("https://musicbrainz.org/isrc/EXPIRED00002"));
            assert_eq!(c.by_uri_misses.len(), MAX_BY_URI_MISSES);
            assert_eq!(c.by_uri_errors.len(), MAX_BY_URI_MISSES);
            assert!(
                !c.by_uri_errors
                    .contains_key("https://musicbrainz.org/isrc/USBND0000000"),
                "earliest-expiring error entry must be evicted at capacity"
            );
        }
        assert_eq!(
            bounded_error_backoff(Some(Duration::ZERO), RETRY_AFTER),
            MIN_ERROR_RETRY_AFTER
        );
        assert_eq!(
            bounded_error_backoff(Some(Duration::from_secs(86_400)), RETRY_AFTER),
            MAX_ERROR_RETRY_AFTER
        );
        assert_eq!(bounded_error_backoff(None, RETRY_AFTER), RETRY_AFTER);
    }

    #[tokio::test]
    async fn resolve_429_and_503_back_off_with_single_attempt() {
        let by_uri_calls = Arc::new(AtomicUsize::new(0));
        let resolve_429_calls = Arc::new(AtomicUsize::new(0));
        let resolve_503_calls = Arc::new(AtomicUsize::new(0));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mock = Router::new()
            .route(
                "/v1/resources/by-uri",
                get({
                    let by_uri_calls = by_uri_calls.clone();
                    move || {
                        let by_uri_calls = by_uri_calls.clone();
                        async move {
                            by_uri_calls.fetch_add(1, SeqCst);
                            (StatusCode::NOT_FOUND, r#"{"error":"not found"}"#)
                        }
                    }
                }),
            )
            .route(
                "/v1/resolve",
                post({
                    let resolve_429_calls = resolve_429_calls.clone();
                    let resolve_503_calls = resolve_503_calls.clone();
                    move |Json(body): Json<Value>| {
                        let resolve_429_calls = resolve_429_calls.clone();
                        let resolve_503_calls = resolve_503_calls.clone();
                        async move {
                            let uri = body["uri"].as_str().unwrap_or("");
                            if uri.ends_with("429") {
                                resolve_429_calls.fetch_add(1, SeqCst);
                                (
                                    StatusCode::TOO_MANY_REQUESTS,
                                    [(header::RETRY_AFTER, "2")],
                                    r#"{"error":"rate limited"}"#,
                                )
                            } else {
                                resolve_503_calls.fetch_add(1, SeqCst);
                                (
                                    StatusCode::SERVICE_UNAVAILABLE,
                                    [(header::RETRY_AFTER, "2")],
                                    r#"{"error":"unavailable"}"#,
                                )
                            }
                        }
                    }
                }),
            );
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let pubky = pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s = crate::tests::state_with(dir.path(), None, pubky).await;
        *s.pinakes_reader.retry_after.lock().unwrap() = Duration::from_millis(50);

        for uri in [
            "https://musicbrainz.org/isrc/USRES0000429",
            "https://musicbrainz.org/isrc/USRES0000503",
        ] {
            assert_eq!(card(&s, uri).await, Card::Unknown);
            tokio::time::sleep(Duration::from_millis(120)).await;
            assert_eq!(card(&s, uri).await, Card::Unknown);
            assert_eq!(card_by_uri(&s, uri).await, Card::Unknown);
        }
        assert_eq!(by_uri_calls.load(SeqCst), 2);
        assert_eq!(resolve_429_calls.load(SeqCst), 1);
        assert_eq!(resolve_503_calls.load(SeqCst), 1);
    }

    #[tokio::test]
    async fn resolve_later_skips_resolve_after_by_uri_429_and_503() {
        let by_uri_calls = Arc::new(AtomicUsize::new(0));
        let resolve_calls = Arc::new(AtomicUsize::new(0));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mock = Router::new()
            .route(
                "/v1/resources/by-uri",
                get({
                    let by_uri_calls = by_uri_calls.clone();
                    move |Query(q): Query<HashMap<String, String>>| {
                        let by_uri_calls = by_uri_calls.clone();
                        async move {
                            by_uri_calls.fetch_add(1, SeqCst);
                            let uri = q.get("uri").map(String::as_str).unwrap_or("");
                            if uri.ends_with("429") {
                                (
                                    StatusCode::TOO_MANY_REQUESTS,
                                    [(header::RETRY_AFTER, "2")],
                                    r#"{"error":"rate limited"}"#,
                                )
                            } else {
                                (
                                    StatusCode::SERVICE_UNAVAILABLE,
                                    [(header::RETRY_AFTER, "2")],
                                    r#"{"error":"unavailable"}"#,
                                )
                            }
                        }
                    }
                }),
            )
            .route(
                "/v1/resolve",
                post({
                    let resolve_calls = resolve_calls.clone();
                    move || {
                        let resolve_calls = resolve_calls.clone();
                        async move {
                            resolve_calls.fetch_add(1, SeqCst);
                            (StatusCode::OK, r#"{"id":"x","uri":"x","status":"ok"}"#)
                        }
                    }
                }),
            );
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let pubky = pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s = crate::tests::state_with(dir.path(), None, pubky).await;
        *s.pinakes_reader.retry_after.lock().unwrap() = Duration::from_millis(50);

        let uri_429 = "https://musicbrainz.org/isrc/USRLT0000429";
        let uri_503 = "https://musicbrainz.org/isrc/USRLT0000503";
        resolve_later(&s, vec![uri_429.into(), uri_503.into()]);
        let epoch = s.pinakes_epoch();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while by_uri_calls.load(SeqCst) < 2
            || (!(s.pinakes_reader.recent_by_uri_error(uri_429, epoch)
                && s.pinakes_reader.recent_by_uri_error(uri_503, epoch))
                && resolve_calls.load(SeqCst) == 0)
        {
            assert!(
                tokio::time::Instant::now() < deadline,
                "resolve_later did not finish by-uri calls"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(by_uri_calls.load(SeqCst), 2);
        assert_eq!(
            resolve_calls.load(SeqCst),
            0,
            "resolve_later must not fall back to POST /v1/resolve after by-uri 429/503"
        );
        assert!(s.pinakes_reader.recent_by_uri_error(uri_429, epoch));
        assert!(s.pinakes_reader.recent_by_uri_error(uri_503, epoch));

        // Repeated resolve_later, direct resolve(), and card_now() must also skip during error deadline.
        resolve_later(&s, vec![uri_429.into(), uri_503.into()]);
        assert_eq!(resolve(&s, uri_429).await, Card::Unknown);
        assert_eq!(card_now(&s, uri_503).await, Card::Unknown);
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(by_uri_calls.load(SeqCst), 2);
        assert_eq!(resolve_calls.load(SeqCst), 0);
    }
}
