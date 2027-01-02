//! Streams read ahead of playback, one download per account at a time.
//!
//! * [`ReadAhead`]: a stream's bytes fetched on a thread of its own as fast as the network gives
//!   them, up to [`Config::ahead_max`] ahead of where playback reads, so a network pause shorter
//!   than that buffer never reaches the speaker. Playback waits for [`Config::start_bytes`] before
//!   its first read (or the whole track, when it is shorter).
//! * The account gate ([`acquire`]): at most one stream of one TIDAL or Qobuz account downloads
//!   at a time in this process. The next song asks for its stream (playback info, file URL) only
//!   once the current one is wholly downloaded (its [`Hold`] goes when its download ends or its
//!   reader is dropped), so the service never sees two plays at once. Of several opens waiting,
//!   the newest goes first (it is what the person asked for last); an open given up meanwhile
//!   ([`set_cancel`]) leaves its wait quietly.
//!
//! An open ahead of time ([`set_ahead`]: the next song while one plays) waits as long as it takes.
//! Any other open (a song started by hand, a browser's request) waits at most [`URGENT_WAIT`] for
//! a download of the same account still under way elsewhere (the same person playing in two
//! places at once), then goes on.

use std::collections::{HashMap, VecDeque};
use std::io::Read;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

/// How far a stream is read ahead and how long playback waits.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Config {
    /// The most bytes kept ahead of playback (a 24/192 FLAC is about 0.7 MB a second).
    pub ahead_max: usize,
    /// Bytes fetched before the first read is answered (a short track: all of it), waiting at
    /// most `start_within` (then what has come is played).
    pub start_bytes: usize,
    pub start_within: Duration,
    /// How long a read waits for more before the stream fails (a stream that stopped coming).
    pub stall: Duration,
}

impl Config {
    /// The node: about a minute of 24/192 FLAC, six of CD-quality FLAC.
    pub const NODE: Config = Config {
        ahead_max: 48 << 20,
        start_bytes: 1 << 20,
        start_within: Duration::from_secs(2),
        stall: Duration::from_secs(30),
    };
    /// A phone (less memory; it writes each stream to a file as it comes, and its player
    /// buffers from there: no start buffer).
    pub const PHONE: Config = Config {
        ahead_max: 8 << 20,
        start_bytes: 1,
        start_within: Duration::ZERO,
        stall: Duration::from_secs(30),
    };
}

static DEFAULT: Mutex<Config> = Mutex::new(Config::NODE);

/// Set the read-ahead every stream opened from now on uses (the phone sets [`Config::PHONE`]).
pub fn configure(cfg: Config) {
    *DEFAULT.lock().unwrap_or_else(|e| e.into_inner()) = cfg;
}

/// The read-ahead streams are opened with.
pub fn config() -> Config {
    *DEFAULT.lock().unwrap_or_else(|e| e.into_inner())
}

// ---- the account gate ------------------------------------------------------------------------

/// How long an open that is not ahead of time waits for another download of its account.
pub const URGENT_WAIT: Duration = Duration::from_secs(15);

/// A file being saved waits this many times [`URGENT_WAIT`] for a download that keeps moving
/// (beside an idle one, a paused zone's, it goes on at once): a very long song never holds it for good.
const SAVING_WAITS: u32 = 4;

/// [`URGENT_WAIT`] in ms for tests (0: the real one).
static URGENT_WAIT_MS: AtomicU64 = AtomicU64::new(0);

/// Shorten [`URGENT_WAIT`] (tests).
pub fn set_urgent_wait_for_tests(d: Duration) {
    URGENT_WAIT_MS.store(d.as_millis().max(1) as u64, Ordering::Relaxed);
}

fn urgent_wait() -> Duration {
    match URGENT_WAIT_MS.load(Ordering::Relaxed) {
        0 => URGENT_WAIT,
        ms => Duration::from_millis(ms),
    }
}

#[derive(Default)]
struct GateState {
    /// Accounts with a download under way, each with when its download or reader last moved.
    held: HashMap<String, Arc<AtomicU64>>,
    /// Tickets waiting, per account: `(ticket, ahead, saving)` (higher = newer).
    waiting: HashMap<String, Vec<(u64, bool, bool)>>,
    next: u64,
}

fn gate() -> &'static (Mutex<GateState>, Condvar) {
    static G: OnceLock<(Mutex<GateState>, Condvar)> = OnceLock::new();
    G.get_or_init(Default::default)
}

fn wake_notify() -> &'static tokio::sync::Notify {
    static N: OnceLock<tokio::sync::Notify> = OnceLock::new();
    N.get_or_init(tokio::sync::Notify::new)
}

static READERS: Mutex<Vec<Weak<Shared>>> = Mutex::new(Vec::new());

/// Wake every wait for the account gate and any active stream reader whose cancel flag was set.
pub fn wake() {
    gate().1.notify_all();
    wake_notify().notify_waiters();
    let live: Vec<Arc<Shared>> = {
        let mut list = READERS.lock().unwrap_or_else(|e| e.into_inner());
        list.retain(|w| w.strong_count() > 0);
        list.iter().filter_map(Weak::upgrade).collect()
    };
    for sh in live {
        if sh.cancel.as_ref().is_some_and(|c| c.load(Ordering::SeqCst)) {
            let mut st = sh.lock();
            st.stop = true;
            sh.cv.notify_all();
        }
    }
}

thread_local! {
    static CANCEL: std::cell::RefCell<Option<Arc<AtomicBool>>> = const { std::cell::RefCell::new(None) };
    static AHEAD: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static AHEAD_FLAG: std::cell::RefCell<Option<Arc<AtomicBool>>> = const { std::cell::RefCell::new(None) };
    static SAVING: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static SAVING_STOP: std::cell::RefCell<Option<StopAsk>> = const { std::cell::RefCell::new(None) };
    /// On a read-ahead's own thread: its stop. What it reads from ends at once with it, and the
    /// flag it was opened with (its caller's) is never touched.
    static OWN_STOP: std::cell::RefCell<Option<Arc<AtomicBool>>> = const { std::cell::RefCell::new(None) };
}

/// Says whether a file being saved is no longer wanted (its job was cancelled).
pub type StopAsk = std::rc::Rc<dyn Fn() -> bool>;

/// Opens on this thread are given up once `flag` is set (a zone's open ahead it no longer
/// wants): a wait for the gate then ends at once.
pub fn set_cancel(flag: Option<Arc<AtomicBool>>) {
    CANCEL.with(|c| *c.borrow_mut() = flag);
}

/// Opens on this thread are for saving a file to disk (not a playback stream that a new song
/// choice replaces).
pub fn set_saving(saving: bool) {
    SAVING.with(|s| s.set(saving));
}

struct Reset<F: FnOnce()>(Option<F>);

impl<F: FnOnce()> Drop for Reset<F> {
    fn drop(&mut self) {
        if let Some(f) = self.0.take() {
            f();
        }
    }
}

pub fn with_saving<T>(saving: bool, f: impl FnOnce() -> T) -> T {
    let prev = SAVING.with(|s| {
        let p = s.get();
        s.set(saving);
        p
    });
    let _reset = Reset(Some(|| SAVING.with(|s| s.set(prev))));
    f()
}

/// [`with_saving`] for a job that can be cancelled: a wait for the gate ends once `stop` says so.
pub fn with_saving_until<T>(stop: impl Fn() -> bool + 'static, f: impl FnOnce() -> T) -> T {
    let prev = SAVING_STOP.with(|s| s.borrow_mut().replace(std::rc::Rc::new(stop)));
    let _reset = Reset(Some(|| SAVING_STOP.with(|s| *s.borrow_mut() = prev)));
    with_saving(true, f)
}

fn is_saving() -> bool {
    SAVING.with(|s| s.get())
}

pub fn cancel_flag() -> Option<Arc<AtomicBool>> {
    CANCEL.with(|c| c.borrow().clone())
}

/// Opens on this thread are ahead of time while `flag` is set: a zone's next song, which becomes
/// an ordinary open once its turn comes (the zone clears the flag), so a wait for its account then
/// ends like any other open's. Overrides [`set_ahead`].
pub fn set_ahead_flag(flag: Option<Arc<AtomicBool>>) {
    AHEAD_FLAG.with(|f| *f.borrow_mut() = flag);
}

fn is_ahead() -> bool {
    AHEAD_FLAG
        .with(|f| f.borrow().as_ref().map(|a| a.load(Ordering::SeqCst)))
        .unwrap_or_else(|| AHEAD.with(|a| a.get()))
}

/// Opens on this thread are ahead of time (the next song): they wait for the gate as long as it
/// takes, never pushing past a download under way.
pub fn set_ahead(ahead: bool) {
    AHEAD.with(|a| a.set(ahead));
}

/// Run `f` with this thread's open context set ([`set_cancel`], [`set_ahead`]), then clear it
/// (a pooled thread runs other work next).
pub fn with_context<T>(cancel: Option<Arc<AtomicBool>>, ahead: bool, f: impl FnOnce() -> T) -> T {
    set_cancel(cancel);
    set_ahead(ahead);
    let _reset = Reset(Some(|| {
        set_cancel(None);
        set_ahead(false);
        set_ahead_flag(None);
        set_saving(false);
    }));
    f()
}

/// Whether this thread's open was given up (its zone moved on): what it would do next is left.
pub fn is_cancelled() -> bool {
    cancelled()
}

fn cancelled() -> bool {
    CANCEL.with(|c| c.borrow().as_ref().is_some_and(|f| f.load(Ordering::SeqCst)))
}

/// The gate's name for one account of one service (`tidal`, `qobuz`): the account's id, never a
/// token.
pub fn account(service: &str, id: &str) -> String {
    format!("{service}:{id}")
}

/// One account's turn to download: the gate opens for the next when this is dropped.
pub struct Hold {
    account: String,
    /// Taken past another download (an urgent open that waited [`URGENT_WAIT`], or found it idle).
    shared: bool,
    /// When this download or its reader last moved ([`now_ms`]).
    active: Arc<AtomicU64>,
}

impl Hold {
    /// The download or its reader moved: not idle (a relay that sends what it reads says so too).
    pub fn touch(&self) {
        self.active.store(now_ms(), Ordering::Relaxed);
    }
}

/// Milliseconds since the gate was first used (for "idle since").
fn now_ms() -> u64 {
    static T0: OnceLock<Instant> = OnceLock::new();
    T0.get_or_init(Instant::now).elapsed().as_millis() as u64
}

/// A download whose reader hasn't read (a paused zone) and that hasn't fetched for this long is
/// idle: an open that isn't ahead of time goes on beside it at once instead of waiting.
pub const IDLE: Duration = Duration::from_secs(3);

impl std::fmt::Debug for Hold {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Hold").field("account", &self.account).finish()
    }
}

impl Drop for Hold {
    fn drop(&mut self) {
        let (m, cv) = gate();
        let mut g = m.lock().unwrap_or_else(|e| e.into_inner());
        if !self.shared {
            g.held.remove(&self.account);
        }
        cv.notify_all();
    }
}

/// The wait for the gate was given up (the open is no longer wanted).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cancelled;

impl std::fmt::Display for Cancelled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the play was given up while it waited for the song before it")
    }
}

/// Wait for `account`'s turn to download (see the module notes).
pub fn acquire(account: &str) -> Result<Hold, Cancelled> {
    let (m, cv) = gate();
    let saving = is_saving();
    let stop = SAVING_STOP.with(|s| s.borrow().clone()).filter(|_| saving);
    // (a file being saved lets a song that plays have the account for longer)
    let limit = urgent_wait() * if saving { SAVING_WAITS } else { 1 };
    // (an open ahead of time whose turn comes is timed from then)
    let mut urgent_since = None::<Instant>;
    let mut g = m.lock().unwrap_or_else(|e| e.into_inner());
    g.next += 1;
    let ticket = g.next;
    g.waiting
        .entry(account.to_string())
        .or_default()
        .push((ticket, is_ahead(), saving));
    let leave = |g: &mut GateState| {
        if let Some(w) = g.waiting.get_mut(account) {
            w.retain(|(t, _, _)| *t != ticket);
            if w.is_empty() {
                g.waiting.remove(account);
            }
        }
    };
    loop {
        if cancelled() || stop.as_ref().is_some_and(|s| s()) {
            leave(&mut g);
            cv.notify_all();
            return Err(Cancelled);
        }
        let ahead_now = is_ahead();
        if let Some(w) = g.waiting.get_mut(account) {
            if let Some(entry) = w.iter_mut().find(|(t, _, _)| *t == ticket) {
                entry.1 = ahead_now;
            }
        }
        let waiting = g.waiting.get(account);
        let newest = waiting.and_then(|w| {
            w.iter()
                .max_by_key(|&&(t, a, s)| (!a && !s, !a, t))
                .map(|&(t, _, _)| t)
        }) == Some(ticket);
        if newest && !g.held.contains_key(account) {
            leave(&mut g);
            let active = Arc::new(AtomicU64::new(now_ms()));
            g.held.insert(account.to_string(), active.clone());
            return Ok(Hold {
                account: account.to_string(),
                shared: false,
                active,
            });
        }
        // (a song started by hand goes before every other wait, a file being saved after those)
        let its_turn = if saving {
            newest
        } else {
            waiting.is_some_and(|w| !w.iter().any(|&(t, a, s)| !a && !s && t > ticket))
        };
        let idle = g
            .held
            .get(account)
            .is_some_and(|a| now_ms().saturating_sub(a.load(Ordering::Relaxed)) >= IDLE.as_millis() as u64);
        if !ahead_now
            && its_turn
            && (idle || urgent_since.get_or_insert_with(Instant::now).elapsed() >= limit)
        {
            leave(&mut g);
            cv.notify_all();
            tracing::info!(
                "another play of this {} account was still downloading; this one goes on beside it",
                account.split(':').next().unwrap_or("")
            );
            return Ok(Hold {
                account: account.to_string(),
                shared: true,
                active: Arc::new(AtomicU64::new(now_ms())),
            });
        }
        g = cv
            .wait_timeout(g, Duration::from_millis(50))
            .unwrap_or_else(|e| e.into_inner())
            .0;
    }
}

fn async_http() -> &'static (tokio::runtime::Runtime, reqwest::Client) {
    static HTTP: OnceLock<(tokio::runtime::Runtime, reqwest::Client)> = OnceLock::new();
    HTTP.get_or_init(|| {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .expect("readahead http runtime");
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .tcp_keepalive(Duration::from_secs(30))
            .read_timeout(Duration::from_secs(30))
            .build()
            .expect("readahead async client");
        (rt, client)
    })
}

/// What ends an ask or a read: the flag it was opened with, and on a read-ahead's own thread that
/// one's stop.
struct Ends {
    cancel: Arc<AtomicBool>,
    stop: Option<Arc<AtomicBool>>,
}

impl Ends {
    fn of(cancel: &Arc<AtomicBool>) -> Self {
        Self {
            cancel: cancel.clone(),
            stop: OWN_STOP.with(|s| s.borrow().clone()),
        }
    }

    fn now(&self) -> bool {
        self.cancel.load(Ordering::SeqCst) || self.stop.as_ref().is_some_and(|s| s.load(Ordering::SeqCst))
    }

    async fn wait(&self) {
        loop {
            // (made before the look: a wake between the two is not missed)
            let n = wake_notify().notified();
            if self.now() {
                return;
            }
            n.await;
        }
    }
}

/// Perform an HTTP GET that aborts immediately when the current thread's [`set_cancel`] flag is set.
pub fn get_cancellable(
    client: &reqwest::blocking::Client,
    url: &str,
    headers: &[(&str, &str)],
    bearer: Option<&str>,
    query: &[(&str, String)],
) -> Result<(u16, Vec<u8>), String> {
    let Some(cancel) = cancel_flag() else {
        let mut req = client.get(url);
        if let Some(b) = bearer {
            req = req.bearer_auth(b);
        }
        for &(k, v) in headers {
            req = req.header(k, v);
        }
        if !query.is_empty() {
            req = req.query(query);
        }
        let resp = req.send().map_err(|e| e.without_url().to_string())?;
        let status = resp.status().as_u16();
        let bytes = crate::capped::bytes_blocking(resp, crate::capped::MAX_PLAYBACK_JSON_BYTES)
            .map_err(|e| e.to_string())?;
        return Ok((status, bytes));
    };
    let ends = Ends::of(&cancel);
    if ends.now() {
        return Err("the play was given up".into());
    }
    let (rt, ac) = async_http();
    rt.block_on(async {
        let mut req = ac.get(url);
        if let Some(b) = bearer {
            req = req.bearer_auth(b);
        }
        for &(k, v) in headers {
            req = req.header(k, v);
        }
        if !query.is_empty() {
            req = req.query(query);
        }
        let fut = async {
            let resp = req.send().await.map_err(|e| e.without_url().to_string())?;
            let status = resp.status().as_u16();
            let bytes = crate::capped::bytes(resp, crate::capped::MAX_PLAYBACK_JSON_BYTES)
                .await
                .map_err(|e| e.to_string())?;
            Ok::<_, String>((status, bytes))
        };
        tokio::pin!(fut);
        tokio::select! {
            biased;
            _ = ends.wait() => Err("the play was given up".into()),
            res = &mut fut => res,
        }
    })
}

/// How many segments' sizes are asked at once.
const SIZES_AT_ONCE: usize = 6;

/// How a segment's size is asked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SizeBy {
    /// Its first byte: the answer's `Content-Range` ends with the size.
    FirstByte,
    Head,
}

async fn size_of(client: reqwest::Client, url: String, by: SizeBy) -> Result<u64, String> {
    use reqwest::header::{ACCEPT_ENCODING, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_RANGE, RANGE};
    let req = match by {
        SizeBy::FirstByte => client.get(&url).header(RANGE, "bytes=0-0"),
        SizeBy::Head => client.head(&url),
    };
    // (as it is stored: a packed answer's length is another one)
    let resp = req
        .header(ACCEPT_ENCODING, "identity")
        .send()
        .await
        .map_err(|e| e.without_url().to_string())?;
    let status = resp.status().as_u16();
    let said = |name| resp.headers().get(name).and_then(|v| v.to_str().ok());
    // (one the client unpacked itself no longer says so, but has no length either)
    let plain = said(CONTENT_ENCODING).is_none_or(|e| e.eq_ignore_ascii_case("identity"));
    let one_byte = resp.content_length() == Some(1);
    let size = match by {
        SizeBy::FirstByte if status == 206 && one_byte => {
            said(CONTENT_RANGE).and_then(|r| r.trim().strip_prefix("bytes 0-0/"))
        }
        SizeBy::Head if status == 200 => said(CONTENT_LENGTH),
        _ => None,
    };
    let size = size
        .filter(|_| plain)
        .and_then(|n| n.trim().parse::<u64>().ok())
        .filter(|n| *n > 0)
        .ok_or_else(|| format!("{by:?} answered {status} without a size"))?;
    if by == SizeBy::FirstByte {
        // (its one byte read, the connection takes the next ask)
        let _ = crate::capped::bytes(resp, 64).await;
    }
    Ok(size)
}

/// How many bytes `urls` (a segmented stream's, all of them) are together, asked of their server
/// within `within`, a few at a time, beside `download`, the same stream's own: it goes by that
/// one's turn of the account, which is handed on only once no ask is left, and ends at once with
/// it or when this thread's open is given up. An error when any size is not known for certain (with
/// no address in it: a signed one is a credential), and beside a download opened without
/// [`set_cancel`]. Blocking, never on an async runtime's thread.
pub fn total_size(urls: &[String], download: &Control, within: Duration) -> Result<u64, String> {
    let ends = Ends::of(&cancel_flag().unwrap_or_default());
    const OVER: &str = "the download ended first";
    // (until every ask is over)
    let Some(_asking) = download.asking() else {
        return Err(OVER.into());
    };
    let over = async {
        loop {
            // (made before the look, as in `Ends::wait`)
            let n = wake_notify().notified();
            if ends.now() || download.ended() {
                return;
            }
            n.await;
        }
    };
    let (rt, client) = async_http();
    let mut asked = tokio::task::JoinSet::new();
    let all = async {
        let (first, rest) = urls.split_first().ok_or("no segments")?;
        // The first says which way the server answers; the others are asked that way
        let mut by = SizeBy::FirstByte;
        let mut total = match size_of(client.clone(), first.clone(), by).await {
            Ok(n) => n,
            Err(e) => {
                by = SizeBy::Head;
                let n = size_of(client.clone(), first.clone(), by).await;
                n.map_err(|e2| format!("{e}; {e2}"))?
            }
        };
        let mut rest = rest.iter();
        loop {
            while asked.len() < SIZES_AT_ONCE {
                let Some(url) = rest.next() else { break };
                asked.spawn(size_of(client.clone(), url.clone(), by));
            }
            let Some(size) = asked.join_next().await else {
                return Ok(total);
            };
            let size = size.map_err(|_| "an ask broke off")??;
            total = total.checked_add(size).ok_or("too long")?;
        }
    };
    let total = rt.block_on(async {
        tokio::select! {
            biased;
            _ = over => Err(OVER.to_string()),
            r = tokio::time::timeout(within, all) => {
                r.unwrap_or_else(|_| Err(format!("not all of them within {} ms", within.as_millis())))
            }
        }
    });
    rt.block_on(asked.shutdown());
    total
}

/// Open a streaming HTTP GET body whose reads abort immediately when `cancel` is set.
/// Returns a concise upstream error message without URLs when the status is not 2xx.
pub fn open_stream_cancellable(
    client: &reqwest::blocking::Client,
    url: &str,
    err_prefix: &str,
) -> Result<(Box<dyn Read + Send>, Option<u64>), String> {
    let Some(cancel) = cancel_flag() else {
        let resp = client
            .get(url)
            .send()
            .map_err(|e| format!("{err_prefix}: {}", e.without_url()))?;
        let status = resp.status();
        if !status.is_success() {
            let mut body = String::new();
            let _ = std::io::Read::take(resp, 8192).read_to_string(&mut body);
            return Err(stream_http_error(err_prefix, status, &body));
        }
        let len = resp.content_length();
        return Ok((Box::new(resp), len));
    };
    let ends = Ends::of(&cancel);
    if ends.now() {
        return Err("the play was given up".into());
    }
    let (rt, ac) = async_http();
    let (resp, len) = rt.block_on(async {
        let fut = async {
            let resp = ac
                .get(url)
                .send()
                .await
                .map_err(|e| format!("{err_prefix}: {}", e.without_url()))?;
            let status = resp.status();
            if !status.is_success() {
                let body = match tokio::time::timeout(std::time::Duration::from_secs(2), resp.text()).await {
                    Ok(Ok(t)) => t,
                    _ => String::new(),
                };
                let snippet: String = body.chars().take(2048).collect();
                return Err(stream_http_error(err_prefix, status, &snippet));
            }
            let len = resp.content_length();
            Ok::<_, String>((resp, len))
        };
        tokio::pin!(fut);
        tokio::select! {
            biased;
            _ = ends.wait() => Err("the play was given up".to_string()),
            res = &mut fut => res,
        }
    })?;
    Ok((
        Box::new(CancelStreamReader {
            resp: Some(resp),
            buf: Vec::new(),
            at: 0,
            cancel,
        }),
        len,
    ))
}

fn stream_http_error(err_prefix: &str, status: reqwest::StatusCode, body: &str) -> String {
    if is_elsewhere_http_status(status.as_u16()) && is_elsewhere_text(body) {
        return body.trim().to_string();
    }
    let kind = if status.is_client_error() {
        "client error"
    } else {
        "server error"
    };
    format!("{err_prefix}: HTTP status {kind} ({status})")
}

/// True for HTTP statuses that may carry an upstream playing-elsewhere refusal (4xx other than
/// 429 rate limits; never 5xx server or gateway errors).
pub fn is_elsewhere_http_status(status: u16) -> bool {
    (400..500).contains(&status) && status != 429
}

/// Whether an upstream error payload or message says the service stopped or refused playback
/// because this account is already playing on another device.
/// Known non-concurrency errors (`asset is not ready`, generic `does not have streaming
/// privileges`) are excluded so we never misdiagnose plan or track failures as another device.
pub fn is_elsewhere_text(raw: &str) -> bool {
    let low = raw.to_ascii_lowercase();
    if low.contains("asset is not ready") || low.contains("does not have streaming privileges") {
        return false;
    }
    [
        "another device",
        "other device",
        "playing elsewhere",
        "concurrent",
        "simultaneous",
        "already playing",
        "already streaming",
        "too many streams",
        "stream limit",
        "device limit",
    ]
    .iter()
    .any(|needle| low.contains(needle))
}

struct CancelStreamReader {
    resp: Option<reqwest::Response>,
    buf: Vec<u8>,
    at: usize,
    cancel: Arc<AtomicBool>,
}

impl Read for CancelStreamReader {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        let ends = Ends::of(&self.cancel);
        if ends.now() {
            self.resp = None;
            return Err(std::io::Error::new(
                std::io::ErrorKind::ConnectionAborted,
                "the play was given up",
            ));
        }
        if self.at < self.buf.len() {
            let n = out.len().min(self.buf.len() - self.at);
            out[..n].copy_from_slice(&self.buf[self.at..self.at + n]);
            self.at += n;
            if self.at >= self.buf.len() {
                self.buf.clear();
                self.at = 0;
            }
            return Ok(n);
        }
        let Some(resp) = self.resp.as_mut() else {
            return Ok(0);
        };
        let (rt, _) = async_http();
        let res = rt.block_on(async {
            loop {
                let fut = resp.chunk();
                tokio::pin!(fut);
                let chunk = tokio::select! {
                    biased;
                    _ = ends.wait() => return Err(std::io::Error::new(
                        std::io::ErrorKind::ConnectionAborted,
                        "the play was given up",
                    )),
                    c = &mut fut => c.map_err(|e| std::io::Error::other(e.without_url().to_string()))?,
                };
                match chunk {
                    Some(c) if c.is_empty() => continue,
                    other => return Ok(other),
                }
            }
        });
        match res {
            Ok(Some(chunk)) => {
                let n = out.len().min(chunk.len());
                out[..n].copy_from_slice(&chunk[..n]);
                if chunk.len() > n {
                    self.buf = chunk[n..].to_vec();
                    self.at = 0;
                }
                Ok(n)
            }
            Ok(None) => {
                self.resp = None;
                Ok(0)
            }
            Err(e) => {
                self.resp = None;
                Err(e)
            }
        }
    }
}

// ---- the read-ahead buffer -------------------------------------------------------------------

struct State {
    buf: VecDeque<u8>,
    /// `None` while the download runs; then how it ended.
    end: Option<Result<(), String>>,
    /// The reader went away: the download stops at its next chunk.
    gone: bool,
    /// Stop downloading (a seek takes the account's turn over to a new download).
    stop: bool,
    /// True once the worker thread has finished and dropped `src`.
    src_done: bool,
    /// True when `stop_and_take_hold` owns releasing `hold` instead of worker/Drop.
    handoff: bool,
    hold: Option<Hold>,
    /// Bytes downloaded so far.
    fetched: u64,
    /// The asks for sizes that go by its turn ([`total_size`]).
    asking: usize,
}

struct Shared {
    st: Mutex<State>,
    cv: Condvar,
    cfg: Config,
    /// The flag it was opened with, its caller's: read here, never set.
    cancel: Option<Arc<AtomicBool>>,
    /// Its own stop ([`OWN_STOP`]): the reader went, or a seek took the turn over.
    own_stop: Arc<AtomicBool>,
}

impl Shared {
    /// End what the download's thread reads from now.
    fn stop_reading(&self) {
        self.own_stop.store(true, Ordering::SeqCst);
        wake_notify().notify_waiters();
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.st.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// A stream read ahead of playback (see the module notes). Dropping it stops the download and
/// lets the account's next download go.
pub struct ReadAhead {
    shared: Arc<Shared>,
    started: bool,
}

/// A handle on a [`ReadAhead`]'s download, kept beside it (a seek takes its turn over).
#[derive(Clone)]
pub struct Control(Arc<Shared>);

impl Control {
    /// Stop the download where it is (what it has fetched is still read) and hand over the
    /// account's turn, for a new download of the same play.
    pub fn stop_and_take_hold(&self) -> Option<Hold> {
        let mut st = self.0.lock();
        st.stop = true;
        st.handoff = true;
        self.0.cv.notify_all();
        // (after `stop`: a read that ends for it is a stop, not a stream that broke off)
        self.0.stop_reading();
        if self.0.cancel.is_some() {
            while !st.src_done {
                st = self.0.cv.wait(st).unwrap_or_else(|e| e.into_inner());
            }
        }
        st.hold.take()
    }

    /// Hand this download the account's turn (a seek's new download, once it has opened). A
    /// download that has ended (or whose reader went) lets it go at once.
    pub fn give_hold(&self, hold: Option<Hold>) {
        let drop_me = {
            let mut st = self.0.lock();
            if st.end.is_none() && !st.gone {
                std::mem::replace(&mut st.hold, hold)
            } else {
                hold
            }
        };
        drop(drop_me);
    }

    /// Bytes downloaded so far, and whether the download has ended well (the whole stream).
    pub fn fetched(&self) -> (u64, bool) {
        let st = self.0.lock();
        (st.fetched, matches!(st.end, Some(Ok(()))))
    }

    /// Whether the download has ended, well or not.
    fn ended(&self) -> bool {
        self.0.lock().end.is_some()
    }

    /// Asks beside the download, which keeps its turn until this is dropped; `None` once it has
    /// ended or was told to, and for one opened without a cancel flag (that one lets its turn go
    /// before its thread has ended).
    fn asking(&self) -> Option<Asking> {
        let mut st = self.0.lock();
        if st.end.is_some() || st.stop || st.gone || self.0.cancel.is_none() {
            return None;
        }
        st.asking += 1;
        Some(Asking(self.0.clone()))
    }
}

/// See [`Control::asking`].
struct Asking(Arc<Shared>);

impl Drop for Asking {
    fn drop(&mut self) {
        self.0.lock().asking -= 1;
        self.0.cv.notify_all();
    }
}

/// A read error with no URL in it (a signed stream URL is a credential).
fn plain(e: &std::io::Error) -> String {
    let msg = e.to_string();
    if is_elsewhere_text(&msg) {
        return msg;
    }
    format!("the stream broke off ({:?})", e.kind())
}

impl ReadAhead {
    /// Read `src` ahead on a thread of its own with `cfg`; `hold` (the account's turn) goes when
    /// the download ends or this is dropped.
    pub fn spawn(src: Box<dyn Read + Send>, hold: Option<Hold>, cfg: Config) -> Self {
        let cancel = cancel_flag();
        let shared = Arc::new(Shared {
            st: Mutex::new(State {
                buf: VecDeque::new(),
                end: None,
                gone: false,
                stop: false,
                src_done: false,
                handoff: false,
                hold,
                fetched: 0,
                asking: 0,
            }),
            cv: Condvar::new(),
            cfg,
            cancel: cancel.clone(),
            own_stop: Arc::default(),
        });
        if cancel.is_some() {
            let mut list = READERS.lock().unwrap_or_else(|e| e.into_inner());
            if list.len() >= 16 {
                list.retain(|w| w.strong_count() > 0);
            }
            list.push(Arc::downgrade(&shared));
        }
        let sh = shared.clone();
        let spawned = std::thread::Builder::new()
            .name("read-ahead".into())
            .spawn(move || {
                OWN_STOP.with(|s| *s.borrow_mut() = Some(sh.own_stop.clone()));
                struct Finish {
                    sh: Arc<Shared>,
                    src: Option<Box<dyn Read + Send>>,
                    end: Option<Result<(), String>>,
                }
                impl Drop for Finish {
                    fn drop(&mut self) {
                        drop(self.src.take());
                        let end = self
                            .end
                            .take()
                            .unwrap_or_else(|| Err("the stream broke off".to_string()));
                        let hold = {
                            let mut st = self.sh.lock();
                            if st.end.is_none() {
                                st.end = Some(end);
                            }
                            self.sh.cv.notify_all();
                            // The asks that go by its turn end before it is handed on
                            wake_notify().notify_waiters();
                            while st.asking > 0 {
                                st = self.sh.cv.wait(st).unwrap_or_else(|e| e.into_inner());
                            }
                            st.src_done = true;
                            self.sh.cv.notify_all();
                            if st.handoff {
                                None
                            } else {
                                st.hold.take()
                            }
                        };
                        drop(hold);
                    }
                }
                let mut finish = Finish {
                    sh: sh.clone(),
                    src: Some(src),
                    end: None,
                };
                let mut chunk = vec![0u8; 64 << 10];
                let end = loop {
                    {
                        let mut st = sh.lock();
                        if sh.cancel.as_ref().is_some_and(|c| c.load(Ordering::SeqCst)) {
                            st.stop = true;
                        }
                        while st.buf.len() >= sh.cfg.ahead_max && !st.gone && !st.stop {
                            st = sh.cv.wait(st).unwrap_or_else(|e| e.into_inner());
                        }
                        if st.gone || st.stop {
                            break Err("stopped".to_string());
                        }
                    }
                    let Some(src) = finish.src.as_mut() else {
                        break Err("stopped".to_string());
                    };
                    match src.read(&mut chunk) {
                        Ok(0) => break Ok(()),
                        Ok(n) => {
                            let mut st = sh.lock();
                            st.buf.extend(&chunk[..n]);
                            st.fetched += n as u64;
                            if let Some(h) = &st.hold {
                                h.touch();
                            }
                            sh.cv.notify_all();
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                        Err(e) => {
                            let st = sh.lock();
                            break Err(if st.stop || st.gone {
                                "stopped".to_string()
                            } else {
                                plain(&e)
                            });
                        }
                    }
                };
                finish.end = Some(end);
            });
        if spawned.is_err() {
            let mut st = shared.lock();
            st.src_done = true;
            st.end = Some(Err("no thread for the stream".into()));
            st.hold = None;
            shared.cv.notify_all();
        }
        Self {
            shared,
            started: false,
        }
    }

    /// [`ReadAhead::spawn`] with the configured read-ahead ([`configure`]).
    pub fn new(src: Box<dyn Read + Send>, hold: Option<Hold>) -> Self {
        Self::spawn(src, hold, config())
    }

    pub fn control(&self) -> Control {
        Control(self.shared.clone())
    }
}

impl Read for ReadAhead {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        let sh = &self.shared;
        let need = if self.started {
            1
        } else {
            sh.cfg.start_bytes.max(1)
        };
        let now = Instant::now();
        let deadline = now + sh.cfg.stall;
        // The start buffer waits only so long: then what has come plays
        let start_by = now + sh.cfg.start_within;
        let mut st = sh.lock();
        while st.buf.is_empty() && st.end.is_none() && !st.stop
            || (st.buf.len() < need
                && st.end.is_none()
                && !st.stop
                && sh.cancel.as_ref().is_none_or(|c| !c.load(Ordering::SeqCst)))
        {
            if sh.cancel.as_ref().is_some_and(|c| c.load(Ordering::SeqCst)) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::ConnectionAborted,
                    "stopped",
                ));
            }
            let now = Instant::now();
            if !st.buf.is_empty() && now >= start_by {
                break;
            }
            let left = deadline.saturating_duration_since(now);
            if left.is_zero() {
                if !st.buf.is_empty() {
                    break;
                }
                return Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    format!("the stream sent nothing for {} s", sh.cfg.stall.as_secs()),
                ));
            }
            let wait = if st.buf.is_empty() {
                left
            } else {
                left.min(start_by.saturating_duration_since(now))
            };
            st = sh.cv.wait_timeout(st, wait).unwrap_or_else(|e| e.into_inner()).0;
        }
        if sh.cancel.as_ref().is_some_and(|c| c.load(Ordering::SeqCst)) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::ConnectionAborted,
                "stopped",
            ));
        }
        self.started = true;
        if st.buf.is_empty() {
            return match &st.end {
                Some(Err(e)) if e != "stopped" => Err(std::io::Error::other(e.clone())),
                _ => Ok(0),
            };
        }
        let n = out.len().min(st.buf.len());
        let (a, b) = st.buf.as_slices();
        let from_a = n.min(a.len());
        out[..from_a].copy_from_slice(&a[..from_a]);
        if n > from_a {
            out[from_a..n].copy_from_slice(&b[..n - from_a]);
        }
        st.buf.drain(..n);
        if let Some(h) = &st.hold {
            h.touch();
        }
        sh.cv.notify_all();
        Ok(n)
    }
}

impl Drop for ReadAhead {
    fn drop(&mut self) {
        if self.shared.cancel.is_some() {
            let hold = {
                let mut st = self.shared.lock();
                st.gone = true;
                st.buf = VecDeque::new();
                self.shared.cv.notify_all();
                self.shared.stop_reading();
                while !st.src_done {
                    st = self.shared.cv.wait(st).unwrap_or_else(|e| e.into_inner());
                }
                if st.handoff {
                    None
                } else {
                    st.hold.take()
                }
            };
            drop(hold);
            return;
        }
        let hold = {
            let mut st = self.shared.lock();
            st.gone = true;
            st.buf = VecDeque::new();
            self.shared.cv.notify_all();
            st.hold.take()
        };
        drop(hold);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// [`set_urgent_wait_for_tests`] is the whole process's: its tests run one at a time.
    fn one_wait() -> std::sync::MutexGuard<'static, ()> {
        static ONE: Mutex<()> = Mutex::new(());
        ONE.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// A source that gives `burst` bytes at once, then nothing for `gap`, `bursts` times: on
    /// average faster than playback reads it, but with pauses longer than a small buffer lasts.
    struct Bursty {
        burst: usize,
        gap: Duration,
        left: usize,
        in_burst: usize,
    }

    impl Read for Bursty {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.left == 0 {
                return Ok(0);
            }
            if self.in_burst == 0 {
                std::thread::sleep(self.gap);
                self.in_burst = self.burst;
            }
            let n = buf.len().min(self.in_burst).min(self.left);
            buf[..n].fill(7);
            self.in_burst -= n;
            self.left -= n;
            Ok(n)
        }
    }

    /// Reads like playback: `rate` bytes a second in 10 ms steps. Answers the longest a read
    /// waited past its turn (a stall the speaker would hear) after the first.
    fn play(mut r: impl Read, rate: usize, total: usize) -> Duration {
        let step = rate / 100;
        let mut buf = vec![0u8; step];
        let mut got = 0;
        let mut worst = Duration::ZERO;
        let mut first = true;
        let mut due = Instant::now();
        while got < total {
            let mut have = 0;
            while have < step && got + have < total {
                let n = r.read(&mut buf[have..]).unwrap();
                if n == 0 {
                    break;
                }
                have += n;
            }
            got += have;
            let now = Instant::now();
            if first {
                first = false;
                due = now;
            } else if now > due {
                worst = worst.max(now - due);
            }
            due += Duration::from_millis(10);
            if let Some(w) = due.checked_duration_since(Instant::now()) {
                std::thread::sleep(w);
            }
            if have == 0 {
                break;
            }
        }
        worst
    }

    fn bursty() -> Bursty {
        // 3 MB every 1.2 s = 2.5 MB/s on average, read at 2 MB/s (about a 24/192 FLAC's rate
        // three times over); each pause outlasts what 1 MiB plays for
        Bursty {
            burst: 3_000_000,
            gap: Duration::from_millis(1200),
            left: 9_000_000,
            in_burst: 0,
        }
    }

    #[test]
    fn a_stream_with_pauses_longer_than_a_small_buffer_plays_without_a_stall() {
        let cfg = Config {
            ahead_max: 16 << 20,
            start_bytes: 256 << 10,
            start_within: Duration::from_secs(2),
            stall: Duration::from_secs(5),
        };
        let worst = play(
            ReadAhead::spawn(Box::new(bursty()), None, cfg),
            2_000_000,
            9_000_000,
        );
        assert!(worst < Duration::from_millis(150), "a read waited {worst:?}");
    }

    #[test]
    fn the_same_stream_through_the_old_one_mib_buffer_stalls() {
        // The node's old reader kept 64 chunks of 16 KiB: the cause the bigger buffer removes
        let cfg = Config {
            ahead_max: 1 << 20,
            start_bytes: 1,
            start_within: Duration::ZERO,
            stall: Duration::from_secs(5),
        };
        let worst = play(
            ReadAhead::spawn(Box::new(bursty()), None, cfg),
            2_000_000,
            9_000_000,
        );
        assert!(worst > Duration::from_millis(300), "a read waited only {worst:?}");
    }

    #[test]
    fn a_short_track_plays_before_the_start_buffer_would_be_full() {
        let cfg = Config {
            ahead_max: 1 << 20,
            start_bytes: 10 << 20,
            start_within: Duration::from_secs(2),
            stall: Duration::from_secs(5),
        };
        let mut r = ReadAhead::spawn(Box::new(std::io::Cursor::new(vec![1u8; 1000])), None, cfg);
        let mut out = Vec::new();
        r.read_to_end(&mut out).unwrap();
        assert_eq!(out.len(), 1000);
    }

    #[test]
    fn a_broken_stream_says_so_without_its_url() {
        struct Breaks;
        impl Read for Breaks {
            fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
                Err(std::io::Error::other(
                    "error for url (https://cdn.example/t.flac?token=secret)",
                ))
            }
        }
        let mut r = ReadAhead::spawn(Box::new(Breaks), None, Config::NODE);
        let e = r.read(&mut [0u8; 16]).unwrap_err().to_string();
        assert!(!e.contains("secret") && !e.contains("https"), "{e}");
    }

    fn account_for(test: &str) -> String {
        account("test", test)
    }

    #[test]
    fn the_next_download_of_an_account_waits_for_the_one_under_way() {
        let acc = account_for("next-waits");
        let first = acquire(&acc).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let acc2 = acc.clone();
        std::thread::spawn(move || {
            set_ahead(true);
            let h = acquire(&acc2);
            tx.send(h.is_ok()).unwrap();
            drop(h);
        });
        assert!(
            rx.recv_timeout(Duration::from_millis(300)).is_err(),
            "it went past the first"
        );
        drop(first);
        assert_eq!(rx.recv_timeout(Duration::from_secs(2)), Ok(true));
        // Another account never waits for this one
        let _a = acquire(&acc).unwrap();
        let _b = acquire(&account_for("next-waits-other")).unwrap();
    }

    #[test]
    fn a_reader_dropped_lets_the_next_download_go_at_once() {
        let acc = account_for("dropped");
        // A download that would take a minute
        let slow = Bursty {
            burst: 1000,
            gap: Duration::from_secs(60),
            left: 10_000,
            in_burst: 1000,
        };
        let r = ReadAhead::spawn(Box::new(slow), Some(acquire(&acc).unwrap()), Config::NODE);
        let started = Instant::now();
        drop(r);
        set_ahead(true);
        let h = acquire(&acc).unwrap();
        set_ahead(false);
        assert!(started.elapsed() < Duration::from_secs(1));
        drop(h);
    }

    #[test]
    fn a_wait_given_up_ends_quietly_and_the_newest_goes_first() {
        let acc = account_for("newest");
        let held = acquire(&acc).unwrap();
        let flag = Arc::new(AtomicBool::new(false));
        let (f2, a2) = (flag.clone(), acc.clone());
        let old = std::thread::spawn(move || {
            set_ahead(true);
            set_cancel(Some(f2));
            acquire(&a2).map(|_| ())
        });
        std::thread::sleep(Duration::from_millis(100));
        let (tx, rx) = std::sync::mpsc::channel();
        let a3 = acc.clone();
        std::thread::spawn(move || {
            set_ahead(true);
            let h = acquire(&a3).unwrap();
            tx.send(()).unwrap();
            std::thread::sleep(Duration::from_millis(200));
            drop(h);
        });
        std::thread::sleep(Duration::from_millis(100));
        drop(held);
        rx.recv_timeout(Duration::from_secs(2))
            .expect("the newer open went first");
        flag.store(true, Ordering::SeqCst);
        assert_eq!(old.join().unwrap(), Err(Cancelled));
    }

    #[test]
    fn an_urgent_open_goes_on_after_its_wait() {
        let _alone = one_wait(); // (first: a turn held meanwhile would count as idle)
        let acc = account_for("urgent");
        let _held = acquire(&acc).unwrap();
        set_urgent_wait_for_tests(Duration::from_millis(200));
        let started = Instant::now();
        let h = acquire(&acc).unwrap();
        assert!(started.elapsed() >= Duration::from_millis(200));
        drop(h);
        // The shared one going does not open the gate under the first
        set_ahead(true);
        let (tx, rx) = std::sync::mpsc::channel();
        let a2 = acc.clone();
        std::thread::spawn(move || {
            set_ahead(true);
            tx.send(acquire(&a2).is_ok()).unwrap();
        });
        assert!(rx.recv_timeout(Duration::from_millis(300)).is_err());
        set_ahead(false);
    }

    #[test]
    fn the_start_buffer_waits_only_so_long_for_a_slow_stream() {
        let cfg = Config {
            ahead_max: 1 << 20,
            start_bytes: 1 << 20,
            start_within: Duration::from_millis(200),
            stall: Duration::from_secs(5),
        };
        // 1000 bytes now, the rest only after 3 s
        let slow = Bursty {
            burst: 1000,
            gap: Duration::from_secs(3),
            left: 2000,
            in_burst: 1000,
        };
        let mut r = ReadAhead::spawn(Box::new(slow), None, cfg);
        let started = Instant::now();
        assert_eq!(r.read(&mut [0u8; 4096]).unwrap(), 1000);
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "{:?}",
            started.elapsed()
        );
    }

    #[test]
    fn an_open_goes_on_at_once_beside_a_paused_download() {
        let acc = account_for("idle");
        // A download that fills its buffer and whose reader never reads (a paused zone)
        let cfg = Config {
            ahead_max: 1024,
            start_bytes: 1,
            start_within: Duration::ZERO,
            stall: Duration::from_secs(5),
        };
        let r = ReadAhead::spawn(Box::new(std::io::repeat(1)), Some(acquire(&acc).unwrap()), cfg);
        std::thread::sleep(IDLE + Duration::from_millis(300));
        let started = Instant::now();
        let h = acquire(&acc).unwrap();
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "waited {:?}",
            started.elapsed()
        );
        drop(h);
        // Ahead of time it still waits
        let (tx, rx) = std::sync::mpsc::channel();
        let a2 = acc.clone();
        std::thread::spawn(move || {
            set_ahead(true);
            tx.send(acquire(&a2).is_ok()).unwrap();
        });
        assert!(rx.recv_timeout(Duration::from_millis(300)).is_err());
        drop(r);
        assert_eq!(rx.recv_timeout(Duration::from_secs(2)), Ok(true));
    }

    #[test]
    fn a_file_being_saved_goes_on_beside_a_paused_download_and_ends_with_its_job() {
        let _alone = one_wait();
        let acc = account_for("save-idle");
        let held = acquire(&acc).unwrap();
        // While the download moves, the save waits, longer than a song started by hand
        set_urgent_wait_for_tests(Duration::from_secs(30));
        let (tx, rx) = std::sync::mpsc::channel();
        let (a2, tx2) = (acc.clone(), tx.clone());
        std::thread::spawn(move || {
            tx2.send(with_saving(true, || acquire(&a2)).is_ok()).unwrap();
        });
        for _ in 0..8 {
            held.touch();
            assert!(rx.recv_timeout(Duration::from_millis(50)).is_err());
        }
        // Nothing moves any more (a paused zone): it goes on beside it
        assert_eq!(rx.recv_timeout(IDLE + Duration::from_secs(2)), Ok(true));
        // Its job cancelled, the wait ends
        held.touch();
        let gone = Arc::new(AtomicBool::new(false));
        let (a3, g2) = (acc.clone(), gone.clone());
        std::thread::spawn(move || {
            let stop = move || g2.load(Ordering::SeqCst);
            tx.send(with_saving_until(stop, || acquire(&a3)).is_ok()).unwrap();
        });
        assert!(rx.recv_timeout(Duration::from_millis(200)).is_err());
        gone.store(true, Ordering::SeqCst);
        assert_eq!(rx.recv_timeout(Duration::from_secs(1)), Ok(false));
        drop(held);
    }

    #[test]
    fn a_file_being_saved_never_waits_for_good_beside_a_long_song() {
        let _alone = one_wait();
        let acc = account_for("save-long");
        let held = acquire(&acc).unwrap();
        set_urgent_wait_for_tests(Duration::from_millis(100));
        let (tx, rx) = std::sync::mpsc::channel();
        let a2 = acc.clone();
        std::thread::spawn(move || {
            tx.send(with_saving(true, || acquire(&a2)).is_ok()).unwrap();
        });
        let started = Instant::now();
        let went = loop {
            held.touch();
            match rx.recv_timeout(Duration::from_millis(20)) {
                Ok(ok) => break ok,
                Err(_) => assert!(started.elapsed() < Duration::from_secs(5), "still waiting"),
            }
        };
        assert!(went);
        assert!(started.elapsed() >= Duration::from_millis(100 * u64::from(SAVING_WAITS)));
    }

    /// What a segment host was asked (`<method> <range or -> <path>`), and how many asks were open
    /// together at most.
    #[derive(Default)]
    struct Asked {
        log: Mutex<Vec<String>>,
        open: std::sync::atomic::AtomicUsize,
        most: std::sync::atomic::AtomicUsize,
    }

    /// A host whose answer to an ask is what `say` makes of its line in [`Asked::log`] (`None`: it
    /// never answers), 20 ms after it.
    fn segment_host(say: impl Fn(&str) -> Option<String> + Send + Sync + 'static) -> (String, Arc<Asked>) {
        use std::io::Write;
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let (asked, say) = (Arc::new(Asked::default()), Arc::new(say));
        let a2 = asked.clone();
        std::thread::spawn(move || {
            for c in l.incoming() {
                let (mut c, asked, say) = (c.unwrap(), a2.clone(), say.clone());
                std::thread::spawn(move || {
                    let (mut req, mut buf) = (Vec::new(), [0u8; 1024]);
                    while !req.windows(4).any(|w| w == b"\r\n\r\n") {
                        match c.read(&mut buf) {
                            Ok(0) | Err(_) => return,
                            Ok(n) => req.extend_from_slice(&buf[..n]),
                        }
                    }
                    let req = String::from_utf8(req).unwrap();
                    let mut words = req.split(' ');
                    let (method, path) = (words.next().unwrap(), words.next().unwrap());
                    let range = req
                        .lines()
                        .find_map(|l| l.to_ascii_lowercase().strip_prefix("range: ").map(str::to_string));
                    let line = format!("{method} {} {path}", range.as_deref().unwrap_or("-"));
                    asked.log.lock().unwrap().push(line.clone());
                    let open = asked.open.fetch_add(1, Ordering::SeqCst) + 1;
                    asked.most.fetch_max(open, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(20));
                    match say(&line) {
                        Some(answer) => {
                            asked.open.fetch_sub(1, Ordering::SeqCst);
                            let _ = write!(c, "HTTP/1.1 {answer}");
                        }
                        // (until the asker goes)
                        None => {
                            let _ = c.read(&mut buf);
                            asked.open.fetch_sub(1, Ordering::SeqCst);
                        }
                    }
                });
            }
        });
        (base, asked)
    }

    /// The answer to a first-byte ask for a segment of `size` bytes.
    fn first_byte(size: impl std::fmt::Display) -> String {
        format!("206 Partial Content\r\ncontent-range: bytes 0-0/{size}\r\ncontent-length: 1\r\nconnection: close\r\n\r\nx")
    }

    const REFUSED: &str = "403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";

    /// `/0` .. `/{n - 1}` there.
    fn segments_at(base: &str, n: usize) -> Vec<String> {
        (0..n).map(|k| format!("{base}/{k}?sig=secret")).collect()
    }

    /// The path's number, from a line of [`Asked::log`].
    fn segment_of(line: &str) -> usize {
        let path = line.rsplit('/').next().unwrap();
        path.split('?').next().unwrap().parse().unwrap()
    }

    /// A download that goes on until it is dropped.
    fn long_download() -> ReadAhead {
        let slow = Bursty {
            burst: 1000,
            gap: Duration::from_millis(50),
            left: usize::MAX,
            in_burst: 1000,
        };
        with_context(Some(Arc::default()), false, || {
            ReadAhead::spawn(Box::new(slow), None, Config::NODE)
        })
    }

    #[test]
    fn a_segmented_streams_length_is_its_segments_sizes_together() {
        let download = long_download();
        let (base, asked) = segment_host(|line| Some(first_byte(1000 + segment_of(line))));
        let total = total_size(
            &segments_at(&base, 40),
            &download.control(),
            Duration::from_secs(20),
        );
        assert_eq!(total, Ok(40 * 1000 + (0..40).sum::<u64>()));
        let log = asked.log.lock().unwrap().clone();
        assert_eq!(log.len(), 40, "each once: {log:?}");
        assert!(log.iter().all(|l| l.starts_with("GET bytes=0-0 /")), "{log:?}");
        let most = asked.most.load(Ordering::SeqCst);
        assert!((2..=SIZES_AT_ONCE).contains(&most), "{most} at once");
    }

    #[test]
    fn sizes_are_asked_by_head_where_the_first_byte_is_refused() {
        let download = long_download();
        let (base, asked) = segment_host(|line| {
            Some(if line.starts_with("HEAD - ") {
                format!(
                    "200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                    500 + segment_of(line)
                )
            } else {
                REFUSED.to_string()
            })
        });
        let total = total_size(
            &segments_at(&base, 5),
            &download.control(),
            Duration::from_secs(20),
        );
        assert_eq!(total, Ok(5 * 500 + 10));
        let log = asked.log.lock().unwrap().clone();
        let gets = log.iter().filter(|l| l.starts_with("GET")).count();
        assert_eq!(
            (gets, log.len()),
            (1, 6),
            "only the first was tried both ways: {log:?}"
        );
    }

    #[test]
    fn a_size_that_is_not_certain_gives_no_length() {
        let download = long_download();
        let ask = |say: fn(&str) -> Option<String>, within: Duration| {
            let (base, asked) = segment_host(say);
            let e = total_size(&segments_at(&base, 5), &download.control(), within).unwrap_err();
            assert!(!e.contains("secret") && !e.contains("http"), "{e}");
            let n = asked.log.lock().unwrap().len();
            (e, n)
        };
        let long = Duration::from_secs(20);
        // Refused both ways: the others aren't asked at all
        assert_eq!(ask(|_| Some(REFUSED.to_string()), long).1, 2);
        // One of them not known, empty, the whole segment instead of its first byte, or packed
        let one = |odd: &'static str| -> fn(&str) -> Option<String> {
            match odd {
                "unknown" => |l| {
                    Some(if segment_of(l) == 3 {
                        first_byte("*")
                    } else {
                        first_byte(9)
                    })
                },
                "empty" => |l| {
                    Some(if segment_of(l) == 3 {
                        first_byte(0)
                    } else {
                        first_byte(9)
                    })
                },
                "gone" => |l| {
                    Some(if segment_of(l) == 3 {
                        REFUSED.to_string()
                    } else {
                        first_byte(9)
                    })
                },
                "whole" => |l| {
                    Some(if segment_of(l) == 3 {
                        "200 OK\r\ncontent-length: 9\r\nconnection: close\r\n\r\n123456789".to_string()
                    } else {
                        first_byte(9)
                    })
                },
                "gzip" => |l| {
                    Some(if segment_of(l) == 3 {
                        "206 Partial Content\r\ncontent-encoding: gzip\r\ncontent-range: bytes 0-0/7\r\ncontent-length: 1\r\nconnection: close\r\n\r\nx".to_string()
                    } else {
                        first_byte(9)
                    })
                },
                "packed" => |l| {
                    Some(if segment_of(l) == 3 {
                        "206 Partial Content\r\ncontent-encoding: br\r\ncontent-range: bytes 0-0/7\r\ncontent-length: 1\r\nconnection: close\r\n\r\nx".to_string()
                    } else {
                        first_byte(9)
                    })
                },
                _ => unreachable!(),
            }
        };
        for odd in ["unknown", "empty", "gone", "whole", "gzip", "packed"] {
            let (e, _) = ask(one(odd), long);
            assert!(e.contains("without a size"), "{odd}: {e}");
        }
        // A HEAD that says no length
        let (e, n) = ask(
            |l| {
                Some(if l.starts_with("HEAD") {
                    "200 OK\r\nconnection: close\r\n\r\n".to_string()
                } else {
                    REFUSED.to_string()
                })
            },
            long,
        );
        assert!(
            e.contains("Head answered 200 without a size") && n == 2,
            "{e} ({n})"
        );
        // Nobody there
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", closed.local_addr().unwrap());
        drop(closed);
        let e = total_size(&segments_at(&base, 5), &download.control(), long).unwrap_err();
        assert!(!e.contains("secret") && !e.contains(&base), "{e}");
        // One that never answers: only so long
        let since = Instant::now();
        let (e, _) = ask(
            |l| (segment_of(l) != 3).then(|| first_byte(9)),
            Duration::from_millis(600),
        );
        assert!(e.contains("within"), "{e}");
        assert!(since.elapsed() < Duration::from_secs(5), "{:?}", since.elapsed());
    }

    /// The asks go by the download's turn of the account: with it over, or given up, none is left.
    #[test]
    fn sizes_are_asked_only_while_the_download_runs() {
        let given_up = Arc::new(AtomicBool::new(false));
        for by_flag in [false, true] {
            let (base, asked) = segment_host(|l| (segment_of(l) == 0).then(|| first_byte(9)));
            let mut download = Some(long_download());
            let control = download.as_ref().unwrap().control();
            let (urls, flag, c2) = (segments_at(&base, 5), given_up.clone(), control.clone());
            let asking = std::thread::spawn(move || {
                with_context(Some(flag), false, || {
                    total_size(&urls, &c2, Duration::from_secs(60))
                })
            });
            let since = Instant::now();
            while asked.open.load(Ordering::SeqCst) < 4 {
                assert!(since.elapsed() < Duration::from_secs(20), "four were asked");
                std::thread::sleep(Duration::from_millis(5));
            }
            assert_eq!(control.0.lock().asking, 1, "the download knows of them");
            let since = Instant::now();
            if by_flag {
                given_up.store(true, Ordering::SeqCst);
                wake();
            } else {
                drop(download.take());
            }
            assert_eq!(
                asking.join().unwrap(),
                Err("the download ended first".to_string())
            );
            assert_eq!(control.0.lock().asking, 0);
            assert!(since.elapsed() < Duration::from_secs(5), "{:?}", since.elapsed());
            while asked.open.load(Ordering::SeqCst) > 0 {
                assert!(since.elapsed() < Duration::from_secs(10), "none is left open");
                std::thread::sleep(Duration::from_millis(5));
            }
        }
    }

    /// The account's next download waits until the asks beside this one are over, however it ended.
    #[test]
    fn a_download_keeps_its_turn_until_the_asks_beside_it_are_over() {
        for way in ["read to its end", "dropped", "taken over"] {
            let acc = account_for(&format!("asks-beside-{way}"));
            let song = Box::new(std::io::Cursor::new(vec![1u8; 1000]));
            let hold = Some(acquire(&acc).unwrap());
            let gate = Arc::new((Mutex::new(false), Condvar::new()));
            // (its last read waits for `gate`, so the ask begins while it runs)
            struct Last(Box<dyn Read + Send>, Arc<(Mutex<bool>, Condvar)>);
            impl Read for Last {
                fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                    let n = self.0.read(buf)?;
                    if n == 0 {
                        let open = self.1 .0.lock().unwrap();
                        drop(self.1 .1.wait_while(open, |open| !*open).unwrap());
                    }
                    Ok(n)
                }
            }
            let g2 = gate.clone();
            let mut r = with_context(Some(Arc::default()), false, || {
                ReadAhead::spawn(Box::new(Last(song, g2)), hold, Config::NODE)
            });
            let asking = r.control().asking().expect("it runs");
            *gate.0.lock().unwrap() = true;
            gate.1.notify_all();
            if way == "read to its end" {
                // The song itself ends at once
                let mut got = Vec::new();
                r.read_to_end(&mut got).unwrap();
                assert_eq!(got.len(), 1000);
                assert!(r.control().asking().is_none(), "no ask begins after its end");
            }
            let (tx, rx) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                match way {
                    "dropped" => drop(r),
                    "taken over" => drop(r.control().stop_and_take_hold()),
                    _ => {}
                }
                set_ahead(true);
                tx.send(acquire(&acc).is_ok()).unwrap();
            });
            assert!(
                rx.recv_timeout(Duration::from_millis(300)).is_err(),
                "{way}: handed on beside an open ask"
            );
            drop(asking);
            assert_eq!(rx.recv_timeout(Duration::from_secs(5)), Ok(true), "{way}");
        }
        // One without a cancel flag lets its turn go at once: nothing is asked beside it
        let plain = ReadAhead::spawn(Box::new(std::io::repeat(1)), None, Config::PHONE);
        assert!(plain.control().asking().is_none());
    }

    /// A host that answers with `sent` of a longer body and then nothing more.
    fn hanging_host(sent: usize) -> String {
        use std::io::Write;
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/song", l.local_addr().unwrap());
        std::thread::spawn(move || {
            for c in l.incoming() {
                let mut c = c.unwrap();
                let mut got = [0u8; 4096];
                let _ = c.read(&mut got);
                let _ = write!(c, "HTTP/1.1 200 OK\r\ncontent-length: 1000000\r\n\r\n");
                let _ = c.write_all(&vec![5u8; sent]);
                std::mem::forget(c);
            }
        });
        url
    }

    /// A stream of [`hanging_host`] read ahead under `flag`, once all that was sent is in.
    fn hanging_stream(flag: &Arc<AtomicBool>, sent: usize) -> ReadAhead {
        let client = reqwest::blocking::Client::new();
        let r = with_context(Some(flag.clone()), false, || {
            let (body, len) = open_stream_cancellable(&client, &hanging_host(sent), "stream").unwrap();
            assert_eq!(len, Some(1_000_000));
            ReadAhead::spawn(body, None, Config::PHONE)
        });
        let started = Instant::now();
        while r.control().fetched().0 < sent as u64 {
            assert!(started.elapsed() < Duration::from_secs(5));
            std::thread::sleep(Duration::from_millis(5));
        }
        r
    }

    #[test]
    fn a_stream_let_go_ends_at_once_and_leaves_its_callers_flag_alone() {
        let flag = Arc::new(AtomicBool::new(false));
        let r = hanging_stream(&flag, 2_000);
        let started = Instant::now();
        drop(r);
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "{:?}",
            started.elapsed()
        );
        assert!(
            !flag.load(Ordering::SeqCst),
            "the caller goes on: it keeps the whole song"
        );
    }

    #[test]
    fn a_seek_that_takes_the_turn_over_leaves_what_was_fetched_to_play() {
        let flag = Arc::new(AtomicBool::new(false));
        let mut r = hanging_stream(&flag, 2_000);
        let started = Instant::now();
        assert!(r.control().stop_and_take_hold().is_none());
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "{:?}",
            started.elapsed()
        );
        let mut got = Vec::new();
        r.read_to_end(&mut got).unwrap();
        assert_eq!(got.len(), 2_000);
    }

    #[test]
    fn a_stream_given_up_by_its_caller_stops_at_once() {
        let flag = Arc::new(AtomicBool::new(false));
        let mut r = hanging_stream(&flag, 10);
        assert_eq!(r.read(&mut [0u8; 64]).unwrap(), 10);
        let f2 = flag.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            f2.store(true, Ordering::SeqCst);
            wake();
        });
        let started = Instant::now();
        assert!(r.read(&mut [0u8; 64]).is_err());
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "{:?}",
            started.elapsed()
        );
    }

    #[test]
    fn an_ask_given_up_ends_before_its_answer() {
        use std::io::Write;
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/info", l.local_addr().unwrap());
        std::thread::spawn(move || {
            for c in l.incoming() {
                let mut c = c.unwrap();
                std::thread::sleep(Duration::from_secs(4));
                let _ = write!(c, "HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
            }
        });
        let flag = Arc::new(AtomicBool::new(false));
        let f2 = flag.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            f2.store(true, Ordering::SeqCst);
            wake();
        });
        let client = reqwest::blocking::Client::new();
        let started = Instant::now();
        let r = with_context(Some(flag), false, || {
            get_cancellable(&client, &url, &[], None, &[])
        });
        assert!(r.is_err());
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "{:?}",
            started.elapsed()
        );
    }

    #[test]
    fn an_open_ahead_whose_turn_comes_waits_no_longer_than_any_open() {
        let _alone = one_wait();
        let acc = account_for("turn-comes");
        let _held = acquire(&acc).unwrap();
        set_urgent_wait_for_tests(Duration::from_millis(200));
        let flag = Arc::new(AtomicBool::new(true));
        let (tx, rx) = std::sync::mpsc::channel();
        let (f2, a2) = (flag.clone(), acc.clone());
        std::thread::spawn(move || {
            set_ahead_flag(Some(f2));
            tx.send(acquire(&a2).is_ok()).unwrap();
        });
        // Ahead of time: it waits, however long
        assert!(rx.recv_timeout(Duration::from_millis(600)).is_err());
        // Its turn comes: it goes on after the ordinary wait
        flag.store(false, Ordering::SeqCst);
        assert_eq!(rx.recv_timeout(Duration::from_secs(2)), Ok(true));
    }

    #[test]
    fn readahead_preserves_playing_elsewhere_error() {
        struct ElsewhereReader;
        impl Read for ElsewhereReader {
            fn read(&mut self, _buf: &mut [u8]) -> std::io::Result<usize> {
                Err(std::io::Error::other(
                    "Playback was paused because you are currently on another device.",
                ))
            }
        }
        let mut r = ReadAhead::new(Box::new(ElsewhereReader), None);
        let mut buf = [0u8; 64];
        let err = r.read(&mut buf).unwrap_err();
        assert!(
            is_elsewhere_text(&err.to_string()),
            "expected preserved playing-elsewhere text, got: {err}"
        );
    }

    #[test]
    fn stream_http_error_ignores_429_and_5xx_for_elsewhere_text() {
        let rate = stream_http_error(
            "stream",
            reqwest::StatusCode::TOO_MANY_REQUESTS,
            "concurrent rate limit",
        );
        assert!(
            !is_elsewhere_text(&rate),
            "429 must not pass elsewhere text: {rate}"
        );
        let gw = stream_http_error(
            "stream",
            reqwest::StatusCode::BAD_GATEWAY,
            "simultaneous upstream error on another device",
        );
        assert!(!is_elsewhere_text(&gw), "502 must not pass elsewhere text: {gw}");
        let conflict = stream_http_error(
            "stream",
            reqwest::StatusCode::CONFLICT,
            "Playback paused on another device",
        );
        assert!(
            is_elsewhere_text(&conflict),
            "409 keeps elsewhere text: {conflict}"
        );
    }
}
