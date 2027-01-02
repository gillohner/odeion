//! A MusicBrainz `/ws/2` caching proxy, so the owner's tools can point their `base_url` at this
//! node instead of musicbrainz.org: answers are cached for a week, upstream calls are spaced one
//! second apart and carry the node's contact (MusicBrainz's terms). Read-only, GET only, on when
//! the node has a contact (discovery on), off otherwise.
//!
//! Open on the LAN; through a tunnel or a proxy it needs a sign-in, as the rest of the node does.
//! Its upstream calls take the node's MusicBrainz turn only when none of the node's own lookups
//! waits for it ([`pm_library::musicbrainz::take_spare_turn`]), at most `MAX_WAITING` (8) wait at
//! once, `MAX_PER_PEER` (2) of them from one address; more are told to come back later (503 with
//! `Retry-After`). A full cache lets its oldest answers go.

use crate::state::NodeState;
use axum::body::Body;
use axum::extract::{Path, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

const TTL: Duration = Duration::from_secs(7 * 24 * 3600);
const MAX_ENTRIES: usize = 20_000;
const MAX_BODY: usize = 4 * 1024 * 1024;
/// What the cache may hold in all (anyone on the network can fill it, one URL at a time).
const MAX_CACHE_BYTES: usize = 64 * 1024 * 1024;
/// Requests that may wait for (or hold) an upstream call at once: at one call a second, the
/// last of them waits about this many seconds.
pub(crate) const MAX_WAITING: usize = 8;
/// Of those, from one address on the LAN (`login_origin`'s buckets: an IPv6 /64 counts as
/// one), or one sign-in from outside it.
pub(crate) const MAX_PER_PEER: usize = 2;
/// What a turned-away caller is told to wait, in seconds.
const COME_BACK_S: u64 = 10;
/// The longest one request waits for a turn (the node's own lookups may hold it a while): then
/// it is told to come back, and its place in the queue is free again.
const MAX_WAIT: Duration = Duration::from_secs(30);

#[derive(Clone)]
struct Cached {
    at: Instant,
    status: u16,
    content_type: String,
    body: Arc<Vec<u8>>,
}

/// The proxy's cache and its queue, one per node ([`NodeState::mb_proxy`]).
pub struct Proxy {
    cache: tokio::sync::Mutex<HashMap<String, Cached>>,
    waiting: Arc<tokio::sync::Semaphore>,
    per_peer: std::sync::Mutex<HashMap<String, usize>>,
}

impl Default for Proxy {
    fn default() -> Self {
        Self {
            cache: Default::default(),
            waiting: Arc::new(tokio::sync::Semaphore::new(MAX_WAITING)),
            per_peer: Default::default(),
        }
    }
}

/// One address's place in the queue, given back when its request ends (or is dropped).
struct PeerSlot<'a> {
    proxy: &'a Proxy,
    peer: String,
}

impl Proxy {
    fn take_slot(&self, peer: String) -> Option<PeerSlot<'_>> {
        let mut m = self.per_peer.lock().unwrap_or_else(|e| e.into_inner());
        let n = m.entry(peer.clone()).or_default();
        if *n >= MAX_PER_PEER {
            return None;
        }
        *n += 1;
        Some(PeerSlot { proxy: self, peer })
    }
}

impl Drop for PeerSlot<'_> {
    fn drop(&mut self) {
        let mut m = self.proxy.per_peer.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(n) = m.get_mut(&self.peer) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                m.remove(&self.peer);
            }
        }
    }
}

/// 503 with `Retry-After`: the queue (or this address's share of it) is full.
fn come_back_later() -> Response {
    let mut r = (
        StatusCode::SERVICE_UNAVAILABLE,
        "the MusicBrainz proxy is busy: try again in a few seconds",
    )
        .into_response();
    r.headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from(COME_BACK_S));
    r
}

/// `GET /mb/ws/2/{*path}?…`: the same request against musicbrainz.org.
pub(crate) async fn forward(
    State(s): State<Arc<NodeState>>,
    Path(path): Path<String>,
    Query(q): Query<Vec<(String, String)>>,
    headers: HeaderMap,
    req: Request,
) -> Response {
    if s.contact().trim().is_empty() {
        return (
            StatusCode::PRECONDITION_FAILED,
            "the MusicBrainz proxy needs the node's upstream contact (sign in with Pubky Ring or set one in Settings)",
        )
            .into_response();
    }
    // Open on the LAN (the owner's tools); from anywhere else (the tunnel, a proxy) only with a
    // sign-in, sent as a header (a token in the address would go on to MusicBrainz)
    // Whose share of the queue: on the LAN the address's, from outside it the sign-in's (every
    // tunnel caller comes from one place)
    let mut share = None;
    if crate::peer::lan_peer(&req, s.is_behind_proxy()).is_none() {
        let bearer = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "));
        // (a party guest's sign-in is for its party only)
        let signed_in =
            crate::accounts::caller(&s, bearer).is_some_and(|c| c.role != crate::accounts::Role::Guest);
        if !signed_in {
            return (
                StatusCode::UNAUTHORIZED,
                "the MusicBrainz proxy needs a sign-in from outside the local network",
            )
                .into_response();
        }
        share = Some(format!(
            "sign-in {}",
            &blake3::hash(bearer.unwrap_or_default().as_bytes()).to_hex()[..16]
        ));
    }
    let peer = share.unwrap_or_else(|| crate::login_origin(&req));
    drop(req);
    let path = path.trim_start_matches('/');
    if path.is_empty()
        || path.contains("..")
        || !path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/-_.".contains(&b))
    {
        return (StatusCode::BAD_REQUEST, "bad path").into_response();
    }
    let mut q = q;
    q.retain(|(k, _)| !k.is_empty());
    if !q.iter().any(|(k, _)| k == "fmt") {
        q.push(("fmt".into(), "json".into()));
    }
    let url = url::Url::parse_with_params(
        &format!(
            "{}/{path}",
            s.mb_base.read().expect("mb lock").trim_end_matches('/')
        ),
        &q,
    )
    .map(|u| u.to_string())
    .unwrap_or_default();
    if url.is_empty() {
        return (StatusCode::BAD_REQUEST, "bad query").into_response();
    }
    let p = &s.mb_proxy;
    if let Some(c) = p.cache.lock().await.get(&url).cloned() {
        if c.at.elapsed() < TTL {
            return cached_response(&c, true);
        }
    }
    // A miss waits for an upstream call: only a few at once, and few of them from one address
    let Some(_slot) = p.take_slot(peer) else {
        return come_back_later();
    };
    let Ok(_waiting) = p.waiting.clone().try_acquire_owned() else {
        return come_back_later();
    };
    let accept = headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .filter(|a| a.contains("xml"))
        .map(|_| "application/xml")
        .unwrap_or("application/json");
    // MusicBrainz answers 503 when the IP goes over its rate; wait as it asks
    // (Retry-After, else two seconds) and try once more before passing it on.
    // One request at a time with the rest of the node, after the node's own lookups
    // (pm_library::musicbrainz::take_spare_turn)
    let mut attempt = 0;
    let resp = loop {
        attempt += 1;
        let Ok(mut turn) = tokio::time::timeout(
            MAX_WAIT,
            pm_library::musicbrainz::take_spare_turn(&url, Duration::from_secs(1)),
        )
        .await
        else {
            return come_back_later();
        };
        let r = match s
            .http_client_with_contact()
            .get(&url)
            .header(header::ACCEPT, accept)
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => return (StatusCode::BAD_GATEWAY, format!("musicbrainz: {e}")).into_response(),
        };
        if matches!(r.status().as_u16(), 503 | 429) {
            let wait = pm_library::musicbrainz::retry_after(r.headers(), Duration::from_secs(2));
            turn.back_off(wait);
            if attempt < 2 {
                tracing::debug!(%url, ?wait, "musicbrainz asked to slow down");
                drop(turn);
                continue;
            }
        }
        break r;
    };
    let status = resp.status().as_u16();
    let content_type = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/json")
        .to_string();
    // Read up to the limit, never more (a large answer is refused as it comes, not after)
    let too_large = || (StatusCode::BAD_GATEWAY, "musicbrainz: answer too large").into_response();
    if resp.content_length().is_some_and(|n| n > MAX_BODY as u64) {
        return too_large();
    }
    let mut resp = resp;
    let mut body = Vec::new();
    loop {
        match resp.chunk().await {
            Ok(Some(c)) if body.len() + c.len() <= MAX_BODY => body.extend_from_slice(&c),
            Ok(Some(_)) => return too_large(),
            Ok(None) => break,
            Err(e) => return (StatusCode::BAD_GATEWAY, format!("musicbrainz: {e}")).into_response(),
        }
    }
    let entry = Cached {
        at: Instant::now(),
        status,
        content_type,
        body: Arc::new(body),
    };
    if status == 200 || status == 404 {
        keep(
            &mut *p.cache.lock().await,
            url,
            entry.clone(),
            MAX_ENTRIES,
            MAX_CACHE_BYTES,
        );
    }
    cached_response(&entry, false)
}

/// Puts an answer in the cache: answers past their week go first, then the oldest ones until it
/// fits (the newest stay; a full cache used to be emptied at once).
fn keep(
    cache: &mut HashMap<String, Cached>,
    url: String,
    entry: Cached,
    max_entries: usize,
    max_bytes: usize,
) {
    cache.remove(&url);
    cache.retain(|_, c| c.at.elapsed() < TTL);
    let need = entry.body.len();
    let mut bytes: usize = cache.values().map(|c| c.body.len()).sum();
    if cache.len() >= max_entries || bytes + need > max_bytes {
        let mut by_age: Vec<(Instant, String)> = cache.iter().map(|(k, c)| (c.at, k.clone())).collect();
        by_age.sort();
        for (_, k) in by_age {
            if cache.len() < max_entries && bytes + need <= max_bytes {
                break;
            }
            if let Some(c) = cache.remove(&k) {
                bytes -= c.body.len();
            }
        }
    }
    cache.insert(url, entry);
}

fn cached_response(c: &Cached, hit: bool) -> Response {
    let mut r = Response::builder()
        .status(StatusCode::from_u16(c.status).unwrap_or(StatusCode::BAD_GATEWAY))
        .header(header::CONTENT_TYPE, c.content_type.clone())
        .header("X-Cache", if hit { "HIT" } else { "MISS" })
        .header(header::CACHE_CONTROL, "public, max-age=604800")
        .body(Body::from(c.body.as_ref().clone()))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
    r.headers_mut().insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        axum::http::HeaderValue::from_static("*"),
    );
    r
}

#[cfg(test)]
mod tests {
    use super::*;

    fn answer(at: Instant, len: usize) -> Cached {
        Cached {
            at,
            status: 200,
            content_type: "application/json".into(),
            body: Arc::new(vec![b'x'; len]),
        }
    }

    /// A full cache lets its oldest answers go, not every answer (it used to be cleared).
    #[test]
    fn a_full_cache_keeps_its_newest_answers() {
        let start = Instant::now();
        let at = |s: u64| start + Duration::from_secs(s);
        let mut c = HashMap::new();
        for i in 0..4u64 {
            keep(&mut c, format!("u{i}"), answer(at(i), 10), 4, 1_000);
        }
        keep(&mut c, "u4".into(), answer(at(4), 10), 4, 1_000);
        let mut kept: Vec<&String> = c.keys().collect();
        kept.sort();
        assert_eq!(kept, ["u1", "u2", "u3", "u4"], "by count: the oldest went");
        // By size: as many of the oldest as it takes
        keep(&mut c, "big".into(), answer(at(5), 985), 10, 1_000);
        let mut kept: Vec<&String> = c.keys().collect();
        kept.sort();
        assert_eq!(kept, ["big", "u4"], "by size: the oldest went first");
        // The same address again replaces its answer
        keep(&mut c, "u4".into(), answer(at(6), 5), 10, 1_000);
        assert_eq!(c.len(), 2);
        assert_eq!(c["u4"].body.len(), 5);
    }

    /// One address holds at most its share of the queue; its place comes back when it ends.
    #[test]
    fn one_address_has_a_small_share() {
        let p = Proxy::default();
        let a = p.take_slot("192.168.1.9".into());
        let b = p.take_slot("192.168.1.9".into());
        assert!(a.is_some() && b.is_some());
        assert!(p.take_slot("192.168.1.9".into()).is_none());
        assert!(p.take_slot("192.168.1.10".into()).is_some(), "another address");
        drop(a);
        assert!(p.take_slot("192.168.1.9".into()).is_some());
        drop(b);
        assert!(
            p.per_peer.lock().unwrap().is_empty(),
            "nothing is held once they ended"
        );
    }
}
