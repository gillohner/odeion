//! An HTTP resource as a byte stream symphonia can read and seek: a seek far from where the
//! body is drops it, and the next read asks for the rest from there (`Range: bytes=<pos>-`). A
//! body that breaks off (a mobile link) is asked for again where it broke, a few times. A server
//! that doesn't take ranges is read from the start only, and the decoder cannot seek it.

use reqwest::header::{ACCEPT_RANGES, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, RANGE};
use reqwest::{Client, Response, StatusCode};
use std::io::{Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;

/// The header that says an ask is for the next song, opened while one plays (`1`).
pub const AHEAD_HEADER: &str = "x-pm-ahead";
pub const PLAYER_HEADER: &str = "x-pm-player";
pub const SEQ_HEADER: &str = "x-pm-seq";

/// Cancellation token shared between [`AppPlayer`] / `pm_zones` and in-flight [`RangeReader`] HTTP calls.
#[derive(Clone, Default)]
pub struct Cancel(Arc<CancelInner>);

impl std::fmt::Debug for Cancel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Cancel")
            .field("cancelled", &self.is_cancelled())
            .finish()
    }
}

#[derive(Default)]
struct CancelInner {
    flag: AtomicBool,
    notify: tokio::sync::Notify,
}

impl Cancel {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.0.flag.store(true, Ordering::SeqCst);
        self.0.notify.notify_waiters();
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.flag.load(Ordering::SeqCst)
    }

    async fn cancelled(&self) {
        loop {
            if self.is_cancelled() {
                return;
            }
            let n = self.0.notify.notified();
            if self.is_cancelled() {
                return;
            }
            n.await;
        }
    }
}

fn http_rt() -> &'static tokio::runtime::Runtime {
    static RT: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RT.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .expect("range reader tokio runtime")
    })
}

static ZONE_WAKE: OnceLock<tokio::sync::Notify> = OnceLock::new();

pub(crate) fn wake_zone_opens() {
    if let Some(n) = ZONE_WAKE.get() {
        n.notify_waiters();
    }
}

/// Whose ask it is: said again with every later ask of the same stream (a seek, a part read on after
/// a break), so the node and the phone know it for the choice it belongs to. A newer choice by hand
/// has a higher `seq` and ends the others; one asked for again never does.
#[derive(Clone, Default)]
pub struct OpenMeta {
    pub player: Option<String>,
    pub seq: Option<u64>,
    pub cancel: Option<Cancel>,
}

impl OpenMeta {
    fn on(&self, mut req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        if let Some(p) = &self.player {
            req = req.header(PLAYER_HEADER, p);
        }
        if let Some(s) = self.seq {
            req = req.header(SEQ_HEADER, s.to_string());
        }
        req
    }
}

/// A seek forward by at most this much reads on in the open body instead of asking again.
const SKIP_IN_BODY: u64 = 256 * 1024;
/// How many times a body that broke off is asked for again (each time from where it broke).
const RETRIES: u32 = 3;

struct OpenBody {
    resp: Response,
    at: u64,
    buf: Vec<u8>,
    buf_at: usize,
}

pub struct RangeReader {
    client: Client,
    url: String,
    len: Option<u64>,
    ranges: bool,
    content_type: String,
    pos: u64,
    /// The open body and the offset it is at.
    body: Option<OpenBody>,
    /// Pause before asking again (shorter in tests).
    backoff: Duration,
    /// Set: it reads only while somebody holds this (a seek's stream, see `source`).
    wanted: Option<Weak<()>>,
    meta: OpenMeta,
    zone_cancel: Option<Arc<AtomicBool>>,
}

impl std::fmt::Debug for RangeReader {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RangeReader")
            .field("len", &self.len)
            .field("ranges", &self.ranges)
            .field("content_type", &self.content_type)
            .field("pos", &self.pos)
            .finish()
    }
}

/// `bytes 0-99/1234` → 1234.
fn total_of(content_range: &str) -> Option<u64> {
    content_range.rsplit('/').next()?.trim().parse().ok()
}

fn header(r: &Response, name: reqwest::header::HeaderName) -> String {
    r.headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string()
}

async fn wait_abort(cancel: Option<&Cancel>, zone_cancel: Option<&AtomicBool>) {
    let wake = ZONE_WAKE.get_or_init(tokio::sync::Notify::new);
    match (cancel, zone_cancel) {
        (Some(c), Some(zc)) => loop {
            if c.is_cancelled() || zc.load(Ordering::SeqCst) {
                return;
            }
            let n1 = c.0.notify.notified();
            let n2 = wake.notified();
            if c.is_cancelled() || zc.load(Ordering::SeqCst) {
                return;
            }
            tokio::select! {
                _ = n1 => {}
                _ = n2 => {}
            }
        },
        (Some(c), None) => c.cancelled().await,
        (None, Some(zc)) => loop {
            if zc.load(Ordering::SeqCst) {
                return;
            }
            let n = wake.notified();
            if zc.load(Ordering::SeqCst) {
                return;
            }
            n.await;
        },
        (None, None) => std::future::pending::<()>().await,
    }
}

/// Extract the node's JSON `error` message from a failed response when present, else `HTTP <code>`.
async fn error_message(mut resp: Response) -> String {
    let fallback = format!("HTTP {}", resp.status().as_u16());
    let ct = header(&resp, CONTENT_TYPE);
    if !ct.to_ascii_lowercase().contains("json") {
        return fallback;
    }
    let mut bytes = Vec::new();
    while bytes.len() < 4096 {
        match resp.chunk().await {
            Ok(Some(c)) => {
                let take = c.len().min(4096 - bytes.len());
                bytes.extend_from_slice(&c[..take]);
            }
            Ok(None) => break,
            Err(_) => return fallback,
        }
    }
    serde_json::from_slice::<serde_json::Value>(&bytes)
        .ok()
        .and_then(|v| {
            v.get("error")
                .and_then(|e| e.as_str())
                .map(|s| s.trim().trim_end_matches('.').to_string())
        })
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback)
}

impl RangeReader {
    /// Ask for `url` from its start; an error names what came back instead (`HTTP 404` or the node's message).
    pub fn open(client: &Client, url: &str) -> Result<Self, String> {
        Self::open_with(client, url, OpenMeta::default())
    }

    pub fn open_with(client: &Client, url: &str, meta: OpenMeta) -> Result<Self, String> {
        let ctx = pm_zones::open_context();
        let ahead = ctx
            .as_ref()
            .is_some_and(|(_, ahead)| ahead.load(Ordering::SeqCst));
        let zone_cancel = ctx.map(|(c, _)| c);
        if meta.cancel.as_ref().is_some_and(Cancel::is_cancelled)
            || zone_cancel.as_ref().is_some_and(|z| z.load(Ordering::SeqCst))
        {
            return Err("another song or a stop came first".into());
        }
        let req = client
            .get(url)
            .header(RANGE, "bytes=0-")
            // (the next song, asked while one plays: the node waits for that one's download)
            .header(AHEAD_HEADER, if ahead { "1" } else { "0" });
        let req = meta.on(req);
        let cancel_ref = meta.cancel.as_ref();
        let zc_ref = zone_cancel.as_deref();
        let (resp, len, ranges, content_type) = http_rt().block_on(async {
            let fut = async {
                let resp = req.send().await.map_err(|e| e.without_url().to_string())?;
                let status = resp.status();
                let (len, ranges) = match status {
                    StatusCode::PARTIAL_CONTENT => (total_of(&header(&resp, CONTENT_RANGE)), true),
                    StatusCode::OK => (
                        header(&resp, CONTENT_LENGTH).parse().ok(),
                        header(&resp, ACCEPT_RANGES).eq_ignore_ascii_case("bytes"),
                    ),
                    _ => return Err(error_message(resp).await),
                };
                let content_type = header(&resp, CONTENT_TYPE);
                Ok((resp, len, ranges, content_type))
            };
            tokio::pin!(fut);
            tokio::select! {
                biased;
                _ = wait_abort(cancel_ref, zc_ref) => Err("another song or a stop came first".into()),
                res = &mut fut => res,
            }
        })?;
        Ok(Self {
            client: client.clone(),
            url: url.to_string(),
            len,
            ranges,
            content_type,
            pos: 0,
            body: Some(OpenBody {
                resp,
                at: 0,
                buf: Vec::new(),
                buf_at: 0,
            }),
            backoff: Duration::from_millis(800),
            wanted: None,
            meta,
            zone_cancel,
        })
    }

    /// Reads fail once nobody holds `wanted` any more.
    pub fn while_wanted(mut self, wanted: Option<Weak<()>>) -> Self {
        self.wanted = wanted;
        self
    }

    fn given_up(&self) -> bool {
        self.wanted.as_ref().is_some_and(|w| w.strong_count() == 0)
            || self.meta.cancel.as_ref().is_some_and(Cancel::is_cancelled)
            || self
                .zone_cancel
                .as_ref()
                .is_some_and(|z| z.load(Ordering::SeqCst))
    }

    /// What the server says it sent (`audio/flac`), without parameters.
    pub fn content_type(&self) -> &str {
        self.content_type.split(';').next().unwrap_or("").trim()
    }

    pub fn len(&self) -> Option<u64> {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == Some(0)
    }

    /// Whether a seek can ask the server for another part.
    pub fn takes_ranges(&self) -> bool {
        self.ranges
    }

    #[cfg(test)]
    fn quick(mut self) -> Self {
        self.backoff = Duration::from_millis(10);
        self
    }

    /// The rest of the resource from `self.pos`.
    fn reopen(&mut self) -> std::io::Result<()> {
        self.body = None;
        if self.given_up() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::ConnectionAborted,
                "nobody waits for this any more",
            ));
        }
        if !self.ranges && self.pos != 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                "the server sends this only from its start",
            ));
        }
        let req = self
            .client
            .get(&self.url)
            .header(RANGE, format!("bytes={}-", self.pos));
        let req = self.meta.on(req);
        let cancel_ref = self.meta.cancel.as_ref();
        let zc_ref = self.zone_cancel.as_deref();
        let resp = http_rt().block_on(async {
            let fut = async {
                let resp = req
                    .send()
                    .await
                    .map_err(|e| std::io::Error::other(e.without_url().to_string()))?;
                match resp.status() {
                    StatusCode::PARTIAL_CONTENT => Ok(Some(resp)),
                    StatusCode::OK if self.pos == 0 => Ok(Some(resp)),
                    StatusCode::RANGE_NOT_SATISFIABLE => Ok(None),
                    // (another song was chosen meanwhile: asking again changes nothing)
                    StatusCode::CONFLICT => Err(std::io::Error::new(
                        std::io::ErrorKind::Unsupported,
                        error_message(resp).await,
                    )),
                    _ => Err(std::io::Error::other(error_message(resp).await)),
                }
            };
            tokio::pin!(fut);
            tokio::select! {
                biased;
                _ = wait_abort(cancel_ref, zc_ref) => Err(std::io::Error::new(
                    std::io::ErrorKind::ConnectionAborted,
                    "nobody waits for this any more",
                )),
                res = &mut fut => res,
            }
        })?;
        let Some(resp) = resp else {
            // At (or past) the end: nothing more to read
            self.len = Some(self.len.unwrap_or(self.pos).min(self.pos));
            return Ok(());
        };
        self.body = Some(OpenBody {
            resp,
            at: self.pos,
            buf: Vec::new(),
            buf_at: 0,
        });
        Ok(())
    }

    fn sleep_or_cancel(&self, d: Duration) -> bool {
        let cancel_ref = self.meta.cancel.as_ref();
        let zc_ref = self.zone_cancel.as_deref();
        http_rt().block_on(async {
            tokio::select! {
                biased;
                _ = wait_abort(cancel_ref, zc_ref) => true,
                _ = tokio::time::sleep(d) => false,
            }
        })
    }

    fn read_body_chunk(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let cancel_ref = self.meta.cancel.as_ref();
        let zc_ref = self.zone_cancel.as_deref();
        let body = self.body.as_mut().expect("opened above");
        if body.buf_at < body.buf.len() {
            let n = buf.len().min(body.buf.len() - body.buf_at);
            buf[..n].copy_from_slice(&body.buf[body.buf_at..body.buf_at + n]);
            body.buf_at += n;
            if body.buf_at >= body.buf.len() {
                body.buf.clear();
                body.buf_at = 0;
            }
            body.at += n as u64;
            self.pos += n as u64;
            return Ok(n);
        }
        let chunk = http_rt().block_on(async {
            loop {
                let fut = body.resp.chunk();
                tokio::pin!(fut);
                let c = tokio::select! {
                    biased;
                    _ = wait_abort(cancel_ref, zc_ref) => return Err(std::io::Error::new(
                        std::io::ErrorKind::ConnectionAborted,
                        "nobody waits for this any more",
                    )),
                    c = &mut fut => c.map_err(|e| std::io::Error::other(e.without_url().to_string()))?,
                };
                match c {
                    Some(b) if b.is_empty() => continue,
                    other => return Ok(other),
                }
            }
        })?;
        match chunk {
            Some(c) => {
                let n = buf.len().min(c.len());
                buf[..n].copy_from_slice(&c[..n]);
                if c.len() > n {
                    body.buf = c[n..].to_vec();
                    body.buf_at = 0;
                }
                body.at += n as u64;
                self.pos += n as u64;
                Ok(n)
            }
            None => Ok(0),
        }
    }

    fn at_end(&self) -> bool {
        self.len.is_some_and(|l| self.pos >= l)
    }
}

impl Read for RangeReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if buf.is_empty() || self.at_end() {
            return Ok(0);
        }
        let mut tries = 0;
        loop {
            if self.given_up() {
                self.body = None;
                return Err(std::io::Error::new(
                    std::io::ErrorKind::ConnectionAborted,
                    "nobody waits for this any more",
                ));
            }
            if self.body.as_ref().is_none_or(|b| b.at != self.pos) {
                if let Err(e) = self.reopen() {
                    if self.given_up() {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::ConnectionAborted,
                            "nobody waits for this any more",
                        ));
                    }
                    // A broken link: once it's back, from here
                    if tries < RETRIES && e.kind() != std::io::ErrorKind::Unsupported {
                        tries += 1;
                        if self.sleep_or_cancel(self.backoff * tries) {
                            return Err(std::io::Error::new(
                                std::io::ErrorKind::ConnectionAborted,
                                "nobody waits for this any more",
                            ));
                        }
                        continue;
                    }
                    return Err(e);
                }
                if self.body.is_none() {
                    return Ok(0);
                }
            }
            let at_before = self.body.as_ref().map_or(0, |b| b.at);
            match self.read_body_chunk(buf) {
                Ok(0) if self.len.is_none_or(|l| at_before >= l) => return Ok(0),
                // Ended short of its length: broke off
                Ok(0) => {}
                Ok(n) => return Ok(n),
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) if self.given_up() => {
                    self.body = None;
                    return Err(e);
                }
                Err(e) => tracing::debug!(pos = self.pos, "stream broke off: {e}"),
            }
            self.body = None;
            if !self.ranges || tries >= RETRIES {
                // Not UnexpectedEof: the decoder takes that for the song's end, and the zone would
                // go on to the next song as if this one had finished
                return Err(std::io::Error::new(
                    std::io::ErrorKind::ConnectionAborted,
                    "the stream broke off",
                ));
            }
            tries += 1;
            if self.sleep_or_cancel(self.backoff * tries) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::ConnectionAborted,
                    "nobody waits for this any more",
                ));
            }
        }
    }
}

impl Seek for RangeReader {
    fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
        let target = match to {
            SeekFrom::Start(n) => Some(n),
            SeekFrom::Current(d) => self.pos.checked_add_signed(d),
            SeekFrom::End(d) => self
                .len
                .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::Unsupported, "length unknown"))?
                .checked_add_signed(d),
        }
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "seek before the start"))?;
        if target == self.pos {
            return Ok(target);
        }
        if !self.ranges {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                "the server sends this only from its start",
            ));
        }
        // A little ahead in the open body: read on to it
        let skip = self
            .body
            .as_ref()
            .filter(|b| b.at == self.pos && target > self.pos && target - self.pos <= SKIP_IN_BODY)
            .map(|_| target - self.pos);
        if let Some(mut want) = skip {
            let mut sink = [0u8; 8192];
            while want > 0 && !self.given_up() {
                let take = sink.len().min(want as usize);
                match self.read_body_chunk(&mut sink[..take]) {
                    Ok(0) | Err(_) => {
                        self.body = None;
                        break;
                    }
                    Ok(n) => want -= n as u64,
                }
            }
        }
        self.pos = target;
        Ok(target)
    }
}

impl symphonia::core::io::MediaSource for RangeReader {
    fn is_seekable(&self) -> bool {
        self.ranges && self.len.is_some()
    }

    fn byte_len(&self) -> Option<u64> {
        self.len
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    /// What the test server does from now on, switched by the test while it runs.
    #[derive(Default)]
    pub struct Now {
        /// Answers as for a song still on its way: 200 from the start, without its length or ranges.
        pub on_its_way: AtomicBool,
        /// Answers nobody until this is off again.
        pub hold: AtomicBool,
        /// Answers 503 to an ask from the start.
        pub refuse: AtomicBool,
        /// How many of its next answers for a song on its way break off half way.
        pub cut: AtomicUsize,
        /// How many of its next asks it closes without an answer.
        pub gone: AtomicUsize,
        /// Another file in this one's place.
        pub instead: Mutex<Option<Vec<u8>>>,
    }

    impl Now {
        /// One that lives as long as its server's threads.
        pub fn new(on_its_way: bool) -> &'static Self {
            let now: &'static Self = Box::leak(Box::default());
            now.on_its_way.store(on_its_way, Ordering::SeqCst);
            now
        }
    }

    /// How the test server answers.
    #[derive(Clone, Copy, Default)]
    pub struct Mode {
        /// Answer 200 with the whole body, ignoring Range.
        pub no_ranges: bool,
        pub now: Option<&'static Now>,
        /// Break off the first body after this many bytes.
        pub break_at: Option<usize>,
        /// ... and every body after it before its first byte.
        pub break_always: bool,
        /// Answer each request this late (a far node).
        pub delay_ms: u64,
    }

    /// A one-file HTTP server on loopback: `GET` with `Range: bytes=a-` answers 206 from `a`.
    /// Returns its URL and the Range headers it was asked with.
    pub fn serve(body: Vec<u8>, content_type: &str, mode: Mode) -> (String, Arc<Mutex<Vec<String>>>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!(
            "http://{}/v1/library/tracks/1/file?token=t",
            l.local_addr().unwrap()
        );
        let asked: Arc<Mutex<Vec<String>>> = Arc::default();
        let (asked2, ct) = (asked.clone(), content_type.to_string());
        let broke = Arc::new(AtomicUsize::new(0));
        std::thread::spawn(move || {
            for s in l.incoming() {
                let Ok(s) = s else { continue };
                let (body, asked, ct, broke) = (body.clone(), asked2.clone(), ct.clone(), broke.clone());
                std::thread::spawn(move || {
                    let mut r = BufReader::new(s.try_clone().unwrap());
                    let mut line = String::new();
                    if r.read_line(&mut line).is_err() || line.is_empty() {
                        return;
                    }
                    let mut from = None;
                    loop {
                        let mut h = String::new();
                        if r.read_line(&mut h).is_err() || h.trim().is_empty() {
                            break;
                        }
                        if let Some(v) = h.to_ascii_lowercase().strip_prefix("range:") {
                            let v = v.trim().to_string();
                            asked.lock().unwrap().push(v.clone());
                            from = v
                                .strip_prefix("bytes=")
                                .and_then(|x| x.trim_end_matches('-').parse::<usize>().ok());
                        }
                    }
                    std::thread::sleep(std::time::Duration::from_millis(mode.delay_ms));
                    let mut w = s;
                    let body = mode
                        .now
                        .and_then(|n| n.instead.lock().unwrap().clone())
                        .unwrap_or(body);
                    let len = body.len();
                    let one_of = |f: fn(&Now) -> &AtomicUsize| {
                        mode.now.is_some_and(|n| {
                            f(n).load(Ordering::SeqCst) > 0 && f(n).fetch_sub(1, Ordering::SeqCst) > 0
                        })
                    };
                    if one_of(|n| &n.gone) {
                        return;
                    }
                    let now =
                        |f: fn(&Now) -> &AtomicBool| mode.now.is_some_and(|n| f(n).load(Ordering::SeqCst));
                    while now(|n| &n.hold) {
                        std::thread::sleep(std::time::Duration::from_millis(5));
                    }
                    if now(|n| &n.refuse) && from == Some(0) {
                        let _ = write!(w, "HTTP/1.1 503 Service Unavailable\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
                        return;
                    }
                    let on_its_way = now(|n| &n.on_its_way);
                    if on_its_way && one_of(|n| &n.cut) {
                        // (chunked, as the node and the app send it: its end is not to be missed)
                        let _ = write!(w, "HTTP/1.1 200 OK\r\ncontent-type: {ct}\r\ntransfer-encoding: chunked\r\n\r\n{len:x}\r\n");
                        let _ = w.write_all(&body[..len / 2]);
                        return;
                    }
                    let (head, part) = match from {
                        _ if on_its_way => (
                            format!("HTTP/1.1 200 OK\r\ncontent-type: {ct}\r\nconnection: close\r\n\r\n"),
                            &body[..],
                        ),
                        Some(a) if !mode.no_ranges && a >= len => {
                            let _ = write!(w, "HTTP/1.1 416 Range Not Satisfiable\r\ncontent-range: bytes */{len}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
                            return;
                        }
                        Some(a) if !mode.no_ranges => (
                            format!("HTTP/1.1 206 Partial Content\r\ncontent-type: {ct}\r\ncontent-range: bytes {a}-{}/{len}\r\ncontent-length: {}\r\naccept-ranges: bytes\r\nconnection: close\r\n\r\n", len - 1, len - a),
                            &body[a..],
                        ),
                        _ => (
                            format!("HTTP/1.1 200 OK\r\ncontent-type: {ct}\r\ncontent-length: {len}\r\nconnection: close\r\n\r\n"),
                            &body[..],
                        ),
                    };
                    let _ = w.write_all(head.as_bytes());
                    let first = broke.fetch_add(1, Ordering::SeqCst) == 0;
                    match mode.break_at {
                        Some(n) if first => {
                            let _ = w.write_all(&part[..n.min(part.len())]);
                        }
                        // Every later body breaks off before its first byte
                        Some(_) if mode.break_always => {}
                        _ => {
                            let _ = w.write_all(part);
                        }
                    }
                });
            }
        });
        (url, asked)
    }

    fn bytes(n: usize) -> Vec<u8> {
        (0..n).map(|i| (i * 31 % 251) as u8).collect()
    }

    fn client() -> Client {
        Client::builder().build().unwrap()
    }

    #[test]
    fn reads_the_whole_body_and_says_its_length_and_type() {
        let want = bytes(100_000);
        let (url, _) = serve(want.clone(), "audio/flac", Mode::default());
        let mut r = RangeReader::open(&client(), &url).unwrap();
        assert_eq!(r.len(), Some(100_000));
        assert_eq!(r.content_type(), "audio/flac");
        assert!(symphonia::core::io::MediaSource::is_seekable(&r));
        let mut got = Vec::new();
        r.read_to_end(&mut got).unwrap();
        assert_eq!(got, want);
    }

    /// Let go, it asks for nothing more.
    #[test]
    fn a_reader_nobody_wants_stops() {
        let (url, asked) = serve(bytes(2_000_000), "audio/flac", Mode::default());
        let wanted = Arc::new(());
        let mut r = RangeReader::open(&client(), &url)
            .unwrap()
            .while_wanted(Some(Arc::downgrade(&wanted)));
        let mut buf = [0u8; 1000];
        r.seek(SeekFrom::Start(1_000_000)).unwrap();
        r.read_exact(&mut buf).unwrap();
        drop(wanted);
        r.seek(SeekFrom::Start(0)).unwrap();
        assert!(r.read(&mut buf).is_err());
        assert_eq!(asked.lock().unwrap().len(), 2);
    }

    /// A seek far away asks for the rest from there; a short one reads on; the end is the end.
    #[test]
    fn a_seek_asks_for_the_part_from_there() {
        let want = bytes(2_000_000);
        let (url, asked) = serve(want.clone(), "audio/flac", Mode::default());
        let mut r = RangeReader::open(&client(), &url).unwrap();
        let mut buf = [0u8; 1000];
        r.seek(SeekFrom::Start(1_500_000)).unwrap();
        r.read_exact(&mut buf).unwrap();
        assert_eq!(&buf[..], &want[1_500_000..1_501_000]);
        // Close ahead: no new request
        r.seek(SeekFrom::Current(10_000)).unwrap();
        r.read_exact(&mut buf).unwrap();
        assert_eq!(&buf[..], &want[1_511_000..1_512_000]);
        // Back to the start, then from the end
        r.seek(SeekFrom::Start(0)).unwrap();
        r.read_exact(&mut buf).unwrap();
        assert_eq!(&buf[..], &want[..1000]);
        r.seek(SeekFrom::End(-10)).unwrap();
        let mut tail = Vec::new();
        r.read_to_end(&mut tail).unwrap();
        assert_eq!(tail, &want[want.len() - 10..]);
        assert_eq!(
            *asked.lock().unwrap(),
            vec!["bytes=0-", "bytes=1500000-", "bytes=0-", "bytes=1999990-"]
        );
        assert_eq!(r.read(&mut buf).unwrap(), 0);
    }

    #[test]
    fn a_body_that_breaks_off_is_asked_for_again_where_it_broke() {
        let want = bytes(300_000);
        let mode = Mode {
            break_at: Some(70_000),
            ..Mode::default()
        };
        let (url, asked) = serve(want.clone(), "audio/wav", mode);
        let mut r = RangeReader::open(&client(), &url).unwrap().quick();
        let mut got = Vec::new();
        r.read_to_end(&mut got).unwrap();
        assert_eq!(got, want);
        assert_eq!(*asked.lock().unwrap(), vec!["bytes=0-", "bytes=70000-"]);
    }

    /// A link that keeps breaking: an error the decoder doesn't take for the song's end.
    #[test]
    fn a_body_that_keeps_breaking_off_is_an_error_not_an_end() {
        let mode = Mode {
            break_at: Some(1000),
            break_always: true,
            ..Mode::default()
        };
        let (url, _) = serve(bytes(10_000), "audio/wav", mode);
        let mut r = RangeReader::open(&client(), &url).unwrap().quick();
        let mut got = Vec::new();
        let e = r.read_to_end(&mut got).unwrap_err();
        assert_eq!(e.kind(), std::io::ErrorKind::ConnectionAborted, "{e}");
    }

    #[test]
    fn a_server_without_ranges_plays_from_the_start_and_cannot_seek() {
        let want = bytes(50_000);
        let mode = Mode {
            no_ranges: true,
            ..Mode::default()
        };
        let (url, _) = serve(want.clone(), "audio/mpeg", mode);
        let mut r = RangeReader::open(&client(), &url).unwrap();
        assert!(!r.takes_ranges());
        assert!(!symphonia::core::io::MediaSource::is_seekable(&r));
        assert!(r.seek(SeekFrom::Start(10)).is_err());
        let mut got = Vec::new();
        r.read_to_end(&mut got).unwrap();
        assert_eq!(got, want);
    }

    /// A server that answers each ask with the next of `answers`; the heads it was asked with.
    fn says(answers: Vec<Vec<u8>>) -> (String, Arc<Mutex<Vec<String>>>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/x", l.local_addr().unwrap());
        let asked: Arc<Mutex<Vec<String>>> = Arc::default();
        let a2 = asked.clone();
        std::thread::spawn(move || {
            for answer in answers {
                let (mut s, _) = l.accept().unwrap();
                let mut r = BufReader::new(s.try_clone().unwrap());
                let mut head = String::new();
                while !head.ends_with("\r\n\r\n") && r.read_line(&mut head).is_ok_and(|n| n > 0) {}
                a2.lock().unwrap().push(head.to_ascii_lowercase());
                let _ = s.write_all(&answer);
            }
        });
        (url, asked)
    }

    /// A part read on after a break is the same choice of the same player (it ends nobody's
    /// download); once another song was chosen, it isn't asked for again and again.
    #[test]
    fn a_later_ask_says_whose_it_is_and_an_overtaken_one_ends() {
        let first = b"HTTP/1.1 206 Partial Content\r\ncontent-type: audio/flac\r\ncontent-range: bytes 0-99/100\r\nconnection: close\r\n\r\n0123456789".to_vec();
        let refused = b"HTTP/1.1 409 Conflict\r\ncontent-length: 0\r\nconnection: close\r\n\r\n".to_vec();
        let (url, asked) = says(vec![first, refused.clone(), refused]);
        let meta = OpenMeta {
            player: Some("app-1".into()),
            seq: Some(7),
            cancel: None,
        };
        let mut r = RangeReader::open_with(&client(), &url, meta).unwrap().quick();
        let mut got = Vec::new();
        assert!(r.read_to_end(&mut got).is_err());
        assert_eq!(got, b"0123456789");
        let asked = asked.lock().unwrap().clone();
        assert_eq!(asked.len(), 2, "refused once, that is all: {asked:?}");
        for head in &asked {
            assert!(
                head.contains("x-pm-player: app-1") && head.contains("x-pm-seq: 7"),
                "{head}"
            );
        }
        assert!(asked[1].contains("range: bytes=10-"), "{}", asked[1]);
    }

    #[test]
    fn an_error_answer_says_its_status() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/x", l.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut b = [0u8; 1024];
            let _ = s.read(&mut b);
            let _ = s.write_all(b"HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
        });
        assert_eq!(RangeReader::open(&client(), &url).unwrap_err(), "HTTP 404");
    }

    #[test]
    fn a_json_503_error_surfaces_the_nodes_message() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/x", l.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut b = [0u8; 1024];
            let _ = s.read(&mut b);
            let body =
                r#"{"error":"Too many songs are open at once. Stop one, or try again in a few seconds."}"#;
            let hdr = format!(
                "HTTP/1.1 503 Service Unavailable\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = s.write_all(hdr.as_bytes());
        });
        assert_eq!(
            RangeReader::open(&client(), &url).unwrap_err(),
            "Too many songs are open at once. Stop one, or try again in a few seconds"
        );
    }
}
