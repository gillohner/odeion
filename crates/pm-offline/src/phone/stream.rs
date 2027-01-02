//! Streams in phone mode, for the app's own player and the page's `<audio>`: the routes the node's
//! page uses (`/v1/sources/{tidal|qobuz}/stream/{id}`), on this server's own origin.
//!
//! - **TIDAL:** the full track (`pm_sources::tidal::full::open`: one file, or DASH segments read
//!   in order) is written once to the app's cache and served from there with byte ranges, so the
//!   player seeks in it like a file. A few recent tracks are kept; the rest are removed. Nothing
//!   encrypted is ever opened, and nothing is kept past the cache: streams are not downloads.
//! - **Qobuz:** the same: the signed file's track written once to the cache and served from there.
//!
//! One track of an account is fetched at a time (`pm_sources::readahead`): the next song (the
//! app's player asks for it early) is asked of the service only once the one before it is whole,
//! so the service never sees two plays at once.

use super::{err, qobuz, tidal, Phone};
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use std::io::Read;
use std::path::{Path as FsPath, PathBuf};
use std::sync::{Arc, OnceLock};

/// The most one track may be (a long hi-res track is a few hundred MB).
const MAX_BYTES: u64 = 1024 * 1024 * 1024;
/// How many tracks the cache keeps (the one playing and the next).
const KEEP: usize = 3;
/// A fetch nobody reads any more (the person moved on) stops after this.
const UNREAD_FOR: std::time::Duration = std::time::Duration::from_secs(2);

/// The blocking client the full-track readers use (built once, off the async runtime).
pub(crate) fn blocking_client() -> &'static reqwest::blocking::Client {
    static C: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    C.get_or_init(|| {
        reqwest::blocking::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(10))
            .timeout(std::time::Duration::from_secs(120))
            .build()
            .expect("an HTTP client")
    })
}

/// How long a first ask waits for the whole track before it is sent as it arrives (a whole track
/// answers with ranges, so it seeks; a big hi-res one on a slow link is not waited for: the first
/// sound comes first).
const WHOLE_WITHIN_MS: u64 = 3_000;

/// Where one track's fetch is.
#[derive(Clone, Debug)]
pub(crate) enum Fetch {
    /// Being written to this file (of this media type); this many bytes so far.
    Running(PathBuf, u64, &'static str),
    /// Whole, in the cache.
    Done(PathBuf),
    /// Didn't work: the answer to give.
    Failed(StatusCode, String),
}

struct RunningFetch {
    rx: tokio::sync::watch::Receiver<Fetch>,
    stop: Arc<std::sync::atomic::AtomicBool>,
    cancel: pm_sources::youtube::Cancel,
}

impl RunningFetch {
    fn trigger_stop(&self) {
        self.stop.store(true, std::sync::atomic::Ordering::SeqCst);
        self.cancel.cancel();
    }
}

/// The cache of fetched tracks (`streams/` in the app's cache), emptied at every start, and the
/// fetches on their way: one per track, whoever asked first; a later ask (a retry, the player
/// reading again) follows the same one.
pub struct Streams {
    dir: PathBuf,
    fetches: std::sync::Mutex<std::collections::HashMap<String, RunningFetch>>,
    /// By player: the newest choice heard, and when.
    player_seq: std::sync::Mutex<std::collections::HashMap<String, (u64, std::time::Instant)>>,
    /// [`WHOLE_WITHIN_MS`] (tests shorten it).
    whole_within_ms: std::sync::atomic::AtomicU64,
}

impl Streams {
    pub fn open(dir: &FsPath) -> std::io::Result<Self> {
        // A phone reads ahead less than a node (it writes each track to the cache as it comes)
        pm_sources::readahead::configure(pm_sources::readahead::Config::PHONE);
        if dir.is_dir() {
            for e in std::fs::read_dir(dir)?.flatten() {
                let _ = std::fs::remove_file(e.path());
            }
        }
        std::fs::create_dir_all(dir)?;
        Ok(Self {
            dir: dir.to_path_buf(),
            fetches: Default::default(),
            player_seq: Default::default(),
            whole_within_ms: WHOLE_WITHIN_MS.into(),
        })
    }

    /// How long a first ask waits for the whole track (tests: shorter).
    pub fn set_whole_within(&self, d: std::time::Duration) {
        self.whole_within_ms
            .store(d.as_millis() as u64, std::sync::atomic::Ordering::Relaxed);
    }

    fn kept(&self, name: &str) -> Option<PathBuf> {
        ["flac", "m4a", "mp3", "ogg", "aac", "opus", "wav", "webm"]
            .iter()
            .map(|ext| self.dir.join(format!("{name}.{ext}")))
            .find(|p| p.is_file())
    }

    pub(crate) fn cancel_source(&self, src: &str) {
        let prefix = format!("{src}-");
        let mut woke = false;
        {
            let mut f = self.fetches.lock().unwrap_or_else(|e| e.into_inner());
            let keys: Vec<String> = f.keys().filter(|k| k.starts_with(&prefix)).cloned().collect();
            for k in keys {
                if let Some(entry) = f.remove(&k) {
                    entry.trigger_stop();
                    woke = true;
                }
            }
        }
        if woke {
            pm_sources::readahead::wake();
        }
        if let Ok(entries) = std::fs::read_dir(&self.dir) {
            for e in entries.flatten() {
                let path = e.path();
                if path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with(&prefix))
                {
                    let _ = std::fs::remove_file(path);
                }
            }
        }
    }

    /// Keeps the newest [`KEEP`] whole tracks (never one being written).
    fn trim(&self) {
        let mut files: Vec<(std::time::SystemTime, PathBuf)> = std::fs::read_dir(&self.dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.path().extension().is_some_and(|x| x != "part"))
            .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
            .collect();
        files.sort();
        while files.len() > KEEP {
            let (_, p) = files.remove(0);
            let _ = std::fs::remove_file(p);
        }
    }

    /// Before an ask is answered: one of a player whose newer choice was heard already is refused.
    /// A newer choice than any heard so far (`player` with a higher `seq`, no early ask) ends every
    /// other fetch, so it takes the account's turn. An ask of the same choice again never does: a
    /// seek, a part read on after a pause, the next song opened by itself.
    fn prepare(
        &self,
        id: &str,
        player: Option<&str>,
        seq: Option<u64>,
        ahead: bool,
    ) -> Result<(), (StatusCode, &'static str)> {
        let mut newer = false;
        if let (Some(pl), Some(sq)) = (player, seq) {
            let mut seqs = self.player_seq.lock().unwrap_or_else(|e| e.into_inner());
            let prev = seqs.get(pl).map_or(0, |(sq, _)| *sq);
            if sq < prev {
                return Err((StatusCode::CONFLICT, "the play was overtaken"));
            }
            newer = sq > prev;
            if newer {
                if seqs.len() >= PLAYERS_KEPT && !seqs.contains_key(pl) {
                    let oldest = seqs.iter().min_by_key(|(_, (_, at))| *at).map(|(k, _)| k.clone());
                    if let Some(k) = oldest {
                        seqs.remove(&k);
                    }
                }
                seqs.insert(pl.to_string(), (sq, std::time::Instant::now()));
            }
        }
        if newer && !ahead {
            let mut woke = false;
            {
                let f = self.fetches.lock().unwrap_or_else(|e| e.into_inner());
                for (other, entry) in f.iter() {
                    if other != id && !matches!(&*entry.rx.borrow(), Fetch::Done(_) | Fetch::Failed(..)) {
                        entry.trigger_stop();
                        woke = true;
                    }
                }
            }
            if woke {
                pm_sources::readahead::wake();
            }
        }
        Ok(())
    }

    /// The fetch of `id`: the one on its way, or a new one (`start` runs it on a blocking thread
    /// and reports through the sender). A newer choice ends the others first ([`Self::prepare`]).
    fn fetch_for(
        &self,
        id: &str,
        player: Option<&str>,
        seq: Option<u64>,
        ahead: bool,
        start: impl FnOnce(Arc<tokio::sync::watch::Sender<Fetch>>, Arc<std::sync::atomic::AtomicBool>)
            + Send
            + 'static,
    ) -> tokio::sync::watch::Receiver<Fetch> {
        self.fetch_for_with_cancel(id, player, seq, ahead, move |tx, stop, _cancel| start(tx, stop))
    }

    fn fetch_for_with_cancel(
        &self,
        id: &str,
        player: Option<&str>,
        seq: Option<u64>,
        ahead: bool,
        start: impl FnOnce(
                Arc<tokio::sync::watch::Sender<Fetch>>,
                Arc<std::sync::atomic::AtomicBool>,
                pm_sources::youtube::Cancel,
            ) + Send
            + 'static,
    ) -> tokio::sync::watch::Receiver<Fetch> {
        if let Err((status, msg)) = self.prepare(id, player, seq, ahead) {
            let (_, rx) = tokio::sync::watch::channel(Fetch::Failed(status, msg.into()));
            return rx;
        }
        let mut f = self.fetches.lock().unwrap_or_else(|e| e.into_inner());
        // (a newer choice since: it has ended the others, or does once this lock is free)
        if let (Some(pl), Some(sq)) = (player, seq) {
            let seqs = self.player_seq.lock().unwrap_or_else(|e| e.into_inner());
            if seqs.get(pl).is_some_and(|(newest, _)| sq < *newest) {
                let failed = Fetch::Failed(StatusCode::CONFLICT, "the play was overtaken".into());
                return tokio::sync::watch::channel(failed).1;
            }
        }
        if let Some(entry) = f.get(id) {
            if !entry.stop.load(std::sync::atomic::Ordering::SeqCst)
                && !matches!(&*entry.rx.borrow(), Fetch::Done(_) | Fetch::Failed(..))
            {
                return entry.rx.clone();
            }
        }
        let (tx, rx) = tokio::sync::watch::channel(Fetch::Running(PathBuf::new(), 0, "audio/flac"));
        let tx = Arc::new(tx);
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let cancel = pm_sources::youtube::Cancel::new();
        f.insert(
            id.to_string(),
            RunningFetch {
                rx: rx.clone(),
                stop: stop.clone(),
                cancel: cancel.clone(),
            },
        );
        drop(f);
        // Nobody reading it for UNREAD_FOR (only the map's receiver left): the fetch stops at its
        // next chunk
        let (watch_tx, watch_stop, watch_cancel) = (tx.clone(), stop.clone(), cancel.clone());
        tokio::spawn(async move {
            let mut alone = None::<tokio::time::Instant>;
            loop {
                if matches!(&*watch_tx.borrow(), Fetch::Done(_) | Fetch::Failed(..)) {
                    return;
                }
                if watch_tx.receiver_count() > 1 {
                    alone = None;
                } else if alone.get_or_insert_with(tokio::time::Instant::now).elapsed() >= UNREAD_FOR {
                    watch_stop.store(true, std::sync::atomic::Ordering::SeqCst);
                    watch_cancel.cancel();
                    pm_sources::readahead::wake();
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            }
        });
        tokio::task::spawn_blocking(move || start(tx, stop, cancel));
        rx
    }
}

/// A unique name for one fetch's file being written.
fn part_name(name: &str) -> String {
    let mut b = [0u8; 8];
    let _ = getrandom::fill(&mut b);
    format!(
        "{name}.{}.part",
        b.iter().map(|x| format!("{x:02x}")).collect::<String>()
    )
}

/// Reads `reader` into `<dir>/<name>.<ext>` through a `.part` file of this fetch's own, at most
/// [`MAX_BYTES`], telling `progress` the bytes written as they come.
fn write_track(
    dir: &FsPath,
    name: &str,
    ext: &str,
    reader: &mut dyn Read,
    progress: &dyn Fn(&FsPath, u64),
    keep_on: &dyn Fn() -> bool,
) -> Result<PathBuf, String> {
    use std::io::Write;
    // Android may empty the app's cache while it runs (Clear cache, low storage): the folder comes back
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let part = dir.join(part_name(name));
    let done = dir.join(format!("{name}.{ext}"));
    let mut f = std::fs::File::create(&part).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; 256 * 1024];
    let mut n: u64 = 0;
    let fail = |e: String| {
        let _ = std::fs::remove_file(&part);
        e
    };
    loop {
        if !keep_on() {
            return Err(fail("nobody plays it any more".into()));
        }
        let k = match reader.read(&mut buf) {
            Ok(0) => {
                if !keep_on() {
                    return Err(fail("nobody plays it any more".into()));
                }
                break;
            }
            Ok(k) => k,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => {
                let msg = e.to_string();
                if pm_sources::readahead::is_elsewhere_text(&msg) {
                    return Err(fail(msg));
                }
                return Err(fail(format!("stream read failed ({:?})", e.kind())));
            }
        };
        n += k as u64;
        if n > MAX_BYTES {
            return Err(fail("the track is larger than the phone takes".into()));
        }
        f.write_all(&buf[..k]).map_err(|e| fail(e.to_string()))?;
        f.flush().map_err(|e| fail(e.to_string()))?;
        progress(&part, n);
    }
    if n == 0 {
        return Err(fail("the service sent nothing".into()));
    }
    std::fs::rename(&part, &done).map_err(|e| fail(e.to_string()))?;
    Ok(done)
}

fn numeric(id: &str) -> bool {
    !id.is_empty() && id.len() <= 20 && id.bytes().all(|b| b.is_ascii_digit())
}

/// The track as it is written: from the start, each part as soon as it is in the file, to the end
/// (no length, no ranges: this play can't seek; the next one, from the whole file, can).
fn following(rx: tokio::sync::watch::Receiver<Fetch>, file: tokio::fs::File, mime: &'static str) -> Response {
    let body = futures_util::stream::unfold((Some(file), rx, false), |(file, mut rx, ended)| async move {
        use tokio::io::AsyncReadExt;
        if ended {
            return None;
        }
        let mut file = file?;
        let mut buf = vec![0u8; 256 * 1024];
        loop {
            let k = file.read(&mut buf).await.ok()?;
            if k > 0 {
                buf.truncate(k);
                return Some((Ok::<_, std::io::Error>(buf), (Some(file), rx, false)));
            }
            // At the end of what is written: the track's end, or wait for more
            let state = rx.borrow_and_update().clone();
            match state {
                Fetch::Done(_) => {
                    // Every byte was written before Done: what is left of the (same, renamed)
                    // file is the rest
                    let mut rest = Vec::new();
                    file.read_to_end(&mut rest).await.ok()?;
                    return (!rest.is_empty()).then(|| (Ok(rest), (None, rx, true)));
                }
                // The song must not just end: the player says it broke off
                Fetch::Failed(_, m) => {
                    return Some((Err(std::io::Error::other(m)), (None, rx, true)));
                }
                Fetch::Running(..) => rx.changed().await.ok()?,
            }
        }
    });
    let mut r = Response::new(Body::from_stream(body));
    let h = r.headers_mut();
    h.insert(header::CONTENT_TYPE, axum::http::HeaderValue::from_static(mime));
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        axum::http::HeaderValue::from_static("nosniff"),
    );
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        axum::http::HeaderValue::from_static(crate::server::PASSIVE_CSP),
    );
    r
}

/// The cache's name for TIDAL track `id` fetched at `quality` for the TIDAL account `user`: a track
/// fetched at another quality, or for another account signed in since, is never the one played
/// (nor a fetch of it under way joined).
fn tidal_name(id: &str, quality: &str, user: Option<&str>) -> String {
    let only = |x: &str| x.chars().filter(char::is_ascii_alphanumeric).collect::<String>();
    format!("tidal-{id}-{}-{}", only(quality), only(user.unwrap_or("")))
}

/// The app's player asking for the next song while one plays (`x-pm-ahead: 1`, its gapless early
/// open): such an open waits for the account's download under way however long. Any other open (a
/// song started by hand) is not early, so a TIDAL or Qobuz download running on the phone holds it at
/// most [`pm_sources::readahead::URGENT_WAIT`], well inside the player's own wait for an answer.
fn early_ask(headers: &HeaderMap) -> bool {
    headers.get("x-pm-ahead").is_some_and(|v| v.as_bytes() == b"1")
}

/// How many players' newest choices are remembered.
const PLAYERS_KEPT: usize = 1024;

/// The longest name a player may give itself (more is no name).
const PLAYER_MAX: usize = 64;

/// Who asks, and with which of its choices: the app's player in headers, the page's in the address.
fn player_ask(headers: &HeaderMap, query: Option<&str>) -> (Option<String>, Option<u64>) {
    let header_s = |k: &str| {
        headers
            .get(k)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= PLAYER_MAX)
            .map(str::to_string)
    };
    let mut player = header_s("x-pm-player");
    let mut seq = header_s("x-pm-seq").and_then(|s| s.parse::<u64>().ok());
    if let Some(q) = query {
        for part in q.split('&') {
            if let Some(v) = part
                .strip_prefix("pmp=")
                .filter(|v| !v.is_empty() && v.len() <= PLAYER_MAX && player.is_none())
            {
                player = Some(v.to_string());
            } else if let Some(v) = part.strip_prefix("pms=").filter(|_| seq.is_none()) {
                seq = v.parse::<u64>().ok();
            }
        }
    }
    (player, seq)
}

/// `GET /v1/sources/tidal/stream/{id}`: the full track. Whole in the cache: with ranges. Still on
/// its way after [`WHOLE_WITHIN_MS`]: as it arrives.
pub(crate) async fn tidal(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
    axum::extract::RawQuery(raw_query): axum::extract::RawQuery,
    headers: HeaderMap,
) -> Response {
    if let Err(e) = p.ensure_source_on("tidal") {
        return super::source_err(e);
    }
    if !numeric(&id) {
        return err(StatusCode::BAD_REQUEST, "bad TIDAL track id");
    }
    // A cached track plays only while the person is signed in to TIDAL here
    if !tidal::streams(&p) {
        return err(
            StatusCode::PRECONDITION_FAILED,
            "Sign in to TIDAL first (Settings › Music services)",
        );
    }
    let st = pm_sources::tidal::full::load(p.store.as_ref());
    let quality = pm_sources::tidal::full::quality_of(&st);
    let ahead = early_ask(&headers);
    let (player, seq) = player_ask(&headers, raw_query.as_deref());
    let name = tidal_name(
        &id,
        quality,
        st.session.as_ref().and_then(|s| s.user_id.as_deref()),
    );
    if let Err((status, msg)) = p.streams.prepare(&name, player.as_deref(), seq, ahead) {
        return err(status, msg);
    }
    if let Some(f) = p.streams.kept(&name) {
        return crate::server::send_file(&f, &headers).await;
    }
    // The session as phone mode keeps it fresh (renewed under the vault's lock where the vault
    // has it, never beside a renewal running there): the stream itself never renews
    let sess = match tidal::session(&p).await {
        Ok(s) => s,
        Err(e) => return super::source_err(e),
    };
    // (Named for the session it is fetched with: renewed, or another sign-in taken meanwhile)
    let name = tidal_name(&id, quality, sess.user_id.as_deref());
    if let Err((status, msg)) = p.streams.prepare(&name, player.as_deref(), seq, ahead) {
        return err(status, msg);
    }
    if let Some(f) = p.streams.kept(&name) {
        return crate::server::send_file(&f, &headers).await;
    }
    let p2 = p.clone();
    let id2 = id.clone();
    let rx = p.streams.fetch_for(&name.clone(), player.as_deref(), seq, ahead, move |tx, stop| {
        // The player's early ask for the next song waits for the account's track before it to be
        // whole, until nobody wants this one; any other open (a song started by hand) waits at most
        // `URGENT_WAIT` for it, or for a download of the account under way
        let r = pm_sources::readahead::with_context(Some(stop.clone()), ahead, || {
            pm_sources::tidal::full::open_as(blocking_client(), &tidal::endpoints(&p2), &sess, quality, &id2)
        })
        .map(Some);
        pm_sources::tidal::full::record(p2.store.as_ref(), &r);
        let end = match r {
            Ok(Some(mut full)) => {
                let (ext, mime) = if full.mime == "audio/flac" {
                    ("flac", "audio/flac")
                } else {
                    ("m4a", "audio/mp4")
                };
                let progress = |part: &FsPath, n: u64| {
                    let _ = tx.send(Fetch::Running(part.to_path_buf(), n, mime));
                };
                let keep_on = || !stop.load(std::sync::atomic::Ordering::SeqCst);
                match write_track(&p2.streams.dir, &name, ext, &mut full.reader, &progress, &keep_on) {
                    Ok(path) => {
                        tracing::info!(track = %id2, bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0), "phone mode: TIDAL full track fetched");
                        p2.streams.trim();
                        Fetch::Done(path)
                    }
                    Err(e) => {
                        let s = e.to_string();
                        if pm_sources::readahead::is_elsewhere_text(&s) {
                            Fetch::Failed(
                                StatusCode::CONFLICT,
                                "TIDAL is playing on another device with this account".into(),
                            )
                        } else {
                            Fetch::Failed(StatusCode::BAD_GATEWAY, format!("TIDAL: {s}"))
                        }
                    }
                }
            }
            Ok(None) => Fetch::Failed(
                StatusCode::PRECONDITION_FAILED,
                "Sign in to TIDAL first (Settings › Music services)".into(),
            ),
            Err(pm_sources::tidal::full::FullError::Mode(m)) => Fetch::Failed(StatusCode::PRECONDITION_FAILED, m),
            Err(pm_sources::tidal::full::FullError::PlayingElsewhere(m)) => {
                Fetch::Failed(StatusCode::CONFLICT, m)
            }
            Err(pm_sources::tidal::full::FullError::Track(m)) => Fetch::Failed(StatusCode::NOT_FOUND, m),
        };
        let _ = tx.send(end);
    });
    serve(&p, rx, &headers).await
}

/// The answer to an ask for a track being fetched: whole within a few seconds (most tracks), with
/// ranges; else as it arrives.
async fn serve(p: &Phone, mut rx: tokio::sync::watch::Receiver<Fetch>, headers: &HeaderMap) -> Response {
    let deadline = tokio::time::sleep(std::time::Duration::from_millis(
        p.streams
            .whole_within_ms
            .load(std::sync::atomic::Ordering::Relaxed),
    ));
    tokio::pin!(deadline);
    loop {
        let state = rx.borrow_and_update().clone();
        match state {
            Fetch::Done(path) => return crate::server::send_file(&path, headers).await,
            Fetch::Failed(status, m) => return err(status, &m),
            Fetch::Running(part, n, mime) if n > 0 && deadline.is_elapsed() => {
                // Only a read from the start follows a fetch; a range waits for the whole track
                if headers
                    .get(header::RANGE)
                    .is_none_or(|r| r.as_bytes() == b"bytes=0-")
                {
                    // (renamed meanwhile when whole: the next look sees Done)
                    if let Ok(f) = tokio::fs::File::open(&part).await {
                        return following(rx, f, mime);
                    }
                }
            }
            Fetch::Running(..) => {}
        }
        tokio::select! {
            changed = rx.changed() => if changed.is_err() {
                return err(StatusCode::INTERNAL_SERVER_ERROR, "the fetch stopped");
            },
            _ = &mut deadline, if !deadline.is_elapsed() => {}
        }
    }
}

/// The cache's name for Qobuz track `id` fetched in `format` for the Qobuz account `user`.
fn qobuz_name(id: &str, format: u32, user: Option<&str>) -> String {
    let only = |x: &str| x.chars().filter(char::is_ascii_alphanumeric).collect::<String>();
    format!("qobuz-{id}-{format}-{}", only(user.unwrap_or("")))
}

/// How long Qobuz's file host may take to take the connection.
const QOBUZ_CONNECT_FOR: std::time::Duration = std::time::Duration::from_secs(10);
/// How long it may take to answer, and each wait for more of the track while it is fetched.
const QOBUZ_ANSWER_FOR: std::time::Duration = std::time::Duration::from_secs(30);

/// The blocking client Qobuz tracks are fetched with: a host that doesn't answer, or stops
/// sending, ends the fetch (the player then asks again) instead of holding the page.
fn qobuz_client_within(
    connect: std::time::Duration,
    answer: std::time::Duration,
) -> reqwest::blocking::Client {
    reqwest::blocking::Client::builder()
        .connect_timeout(connect)
        .timeout(answer)
        .build()
        .expect("an HTTP client")
}

fn qobuz_client() -> &'static reqwest::blocking::Client {
    static C: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    C.get_or_init(|| qobuz_client_within(QOBUZ_CONNECT_FOR, QOBUZ_ANSWER_FOR))
}

/// `GET /v1/sources/qobuz/stream/{id}`: the track, fetched by the phone (so the session and the
/// app values never reach the page) into the cache and served from there, as TIDAL's.
pub(crate) async fn qobuz(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
    axum::extract::RawQuery(raw_query): axum::extract::RawQuery,
    headers: HeaderMap,
) -> Response {
    if let Err(e) = p.ensure_source_on("qobuz") {
        return super::source_err(e);
    }
    if !numeric(&id) {
        return err(StatusCode::BAD_REQUEST, "bad Qobuz id");
    }
    let (app, sess) = match qobuz::ready(&p) {
        Ok(x) => x,
        Err(e) => return super::source_err(e),
    };
    let st = qobuz::state(&p);
    let format = pm_sources::qobuz::format_id(&st);
    let name = qobuz_name(&id, format, sess.user_id.as_deref());
    let ahead = early_ask(&headers);
    let (player, seq) = player_ask(&headers, raw_query.as_deref());
    if let Err((status, msg)) = p.streams.prepare(&name, player.as_deref(), seq, ahead) {
        return err(status, msg);
    }
    if let Some(f) = p.streams.kept(&name) {
        return crate::server::send_file(&f, &headers).await;
    }
    let (p2, id2, n2) = (p.clone(), id.clone(), name.clone());
    let rx = p.streams.fetch_for(&name, player.as_deref(), seq, ahead, move |tx, stop| {
        let (ext, mime) = match pm_sources::qobuz::content_type_for(format) {
            "audio/mpeg" => ("mp3", "audio/mpeg"),
            _ => ("flac", "audio/flac"),
        };
        let end = pm_sources::readahead::with_context(Some(stop.clone()), ahead, || {
            // The account's turn first: its track before this one is whole (an open by hand waits
            // at most `URGENT_WAIT` for it, as on the node)
            let hold = pm_sources::readahead::acquire(&pm_sources::qobuz::gate_account(&sess))
                .map_err(|e| Fetch::Failed(StatusCode::SERVICE_UNAVAILABLE, e.to_string()))?;
            let url = pm_sources::qobuz::file_url_blocking(p2.store.as_ref(), qobuz_client(), app, &sess.token, &id2, format)
                .map_err(|e| match e {
                    pm_sources::qobuz::StreamError::Mode(m) => {
                        qobuz::mark_down(&p2, &m);
                        Fetch::Failed(StatusCode::BAD_GATEWAY, m)
                    }
                    pm_sources::qobuz::StreamError::Ended(e) => {
                        qobuz::mark_ended(&p2, &e);
                        Fetch::Failed(StatusCode::BAD_GATEWAY, e.to_string())
                    }
                    pm_sources::qobuz::StreamError::Track(m) => Fetch::Failed(StatusCode::NOT_FOUND, m),
                    pm_sources::qobuz::StreamError::PlayingElsewhere(m) => {
                        Fetch::Failed(StatusCode::CONFLICT, m)
                    }
                    pm_sources::qobuz::StreamError::Unavailable(m) => {
                        Fetch::Failed(StatusCode::SERVICE_UNAVAILABLE, m)
                    }
                })?;
            let mut reader = pm_sources::qobuz::open_file_blocking(qobuz_client(), &url, hold)
                .map_err(|m| {
                    if pm_sources::readahead::is_elsewhere_text(&m) {
                        Fetch::Failed(
                            StatusCode::CONFLICT,
                            "Qobuz is playing on another device with this account".into(),
                        )
                    } else {
                        Fetch::Failed(StatusCode::BAD_GATEWAY, m)
                    }
                })?;
            let progress = |part: &FsPath, n: u64| {
                let _ = tx.send(Fetch::Running(part.to_path_buf(), n, mime));
            };
            let keep_on = || !stop.load(std::sync::atomic::Ordering::SeqCst);
            write_track(&p2.streams.dir, &n2, ext, &mut reader, &progress, &keep_on)
                .map_err(|e| {
                    let s = e.to_string();
                    if pm_sources::readahead::is_elsewhere_text(&s) {
                        Fetch::Failed(
                            StatusCode::CONFLICT,
                            "Qobuz is playing on another device with this account".into(),
                        )
                    } else {
                        Fetch::Failed(StatusCode::BAD_GATEWAY, format!("Qobuz: {s}"))
                    }
                })
        });
        let end = match end {
            Ok(path) => {
                tracing::info!(track = %id2, bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0), "phone mode: Qobuz track fetched");
                p2.streams.trim();
                Fetch::Done(path)
            }
            Err(f) => f,
        };
        let _ = tx.send(end);
    });
    serve(&p, rx, &headers).await
}

fn cache_key_hash(prefix: &str, raw: &str) -> String {
    let hex = blake3::hash(raw.as_bytes()).to_hex();
    format!("{prefix}-{}", &hex.as_str()[..32])
}

fn audio_kind_from(ext_hint: Option<&str>, content_type: Option<&str>) -> (&'static str, &'static str) {
    let ct = content_type.unwrap_or("").to_ascii_lowercase();
    if ct.contains("flac") {
        return ("flac", "audio/flac");
    }
    if ct.contains("opus") {
        return ("opus", "audio/opus");
    }
    if ct.contains("ogg") || ct.contains("vorbis") {
        return ("ogg", "audio/ogg");
    }
    if ct.contains("mp4") || ct.contains("m4a") {
        return ("m4a", "audio/mp4");
    }
    if ct.contains("aac") {
        return ("aac", "audio/aac");
    }
    if ct.contains("wav") {
        return ("wav", "audio/wav");
    }
    if ct.contains("mpeg") || ct.contains("mp3") {
        return ("mp3", "audio/mpeg");
    }
    match ext_hint.unwrap_or("").to_ascii_lowercase().as_str() {
        "flac" => ("flac", "audio/flac"),
        "opus" => ("opus", "audio/opus"),
        "ogg" | "oga" => ("ogg", "audio/ogg"),
        "m4a" | "mp4" => ("m4a", "audio/mp4"),
        "aac" => ("aac", "audio/aac"),
        "wav" => ("wav", "audio/wav"),
        _ => ("mp3", "audio/mpeg"),
    }
}

async fn serve_blocking_fetch(
    p: &Arc<Phone>,
    name: String,
    headers: &HeaderMap,
    raw_query: Option<&str>,
    run: impl FnOnce(
            Arc<std::sync::atomic::AtomicBool>,
        ) -> Result<(reqwest::blocking::Response, &'static str, &'static str), Fetch>
        + Send
        + 'static,
    log_label: &'static str,
    track_label: String,
) -> Response {
    serve_blocking_fetch_cancellable(
        p,
        name,
        headers,
        raw_query,
        move |stop, _cancel| run(stop),
        log_label,
        track_label,
    )
    .await
}

async fn serve_blocking_fetch_cancellable(
    p: &Arc<Phone>,
    name: String,
    headers: &HeaderMap,
    raw_query: Option<&str>,
    run: impl FnOnce(
            Arc<std::sync::atomic::AtomicBool>,
            pm_sources::youtube::Cancel,
        ) -> Result<(reqwest::blocking::Response, &'static str, &'static str), Fetch>
        + Send
        + 'static,
    log_label: &'static str,
    track_label: String,
) -> Response {
    let ahead = early_ask(headers);
    let (player, seq) = player_ask(headers, raw_query);
    if let Err((status, msg)) = p.streams.prepare(&name, player.as_deref(), seq, ahead) {
        return err(status, msg);
    }
    if let Some(f) = p.streams.kept(&name) {
        return crate::server::send_file(&f, headers).await;
    }
    let (p2, n2) = (p.clone(), name.clone());
    let rx =
        p.streams
            .fetch_for_with_cancel(&name, player.as_deref(), seq, ahead, move |tx, stop, cancel| {
                let end = (|| -> Result<PathBuf, Fetch> {
                    let (mut resp, ext, mime) = run(stop.clone(), cancel.clone())?;
                    let progress = |part: &FsPath, n: u64| {
                        let _ = tx.send(Fetch::Running(part.to_path_buf(), n, mime));
                    };
                    let keep_on =
                        || !stop.load(std::sync::atomic::Ordering::SeqCst) && !cancel.is_cancelled();
                    write_track(&p2.streams.dir, &n2, ext, &mut resp, &progress, &keep_on)
                        .map_err(|e| Fetch::Failed(StatusCode::BAD_GATEWAY, format!("{log_label}: {e}")))
                })();
                let end = match end {
                    Ok(path) => {
                        tracing::info!(
                            track = %track_label,
                            bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0),
                            "phone mode: {log_label} track fetched"
                        );
                        p2.streams.trim();
                        Fetch::Done(path)
                    }
                    Err(f) => f,
                };
                let _ = tx.send(end);
            });
    serve(p, rx, headers).await
}

pub(crate) fn server_blocking_client() -> &'static reqwest::blocking::Client {
    static S: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    S.get_or_init(|| {
        reqwest::blocking::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(10))
            .timeout(std::time::Duration::from_secs(120))
            .tcp_keepalive(std::time::Duration::from_secs(30))
            .redirect(pm_sources::media_server::same_origin_redirect_policy())
            .user_agent(concat!("odeion/", env!("CARGO_PKG_VERSION")))
            .build()
            .expect("server stream client")
    })
}

fn open_http_raw(
    client: &reqwest::blocking::Client,
    url: &str,
    auth_headers: &[(&str, &str)],
    label: &str,
    secrets: &[&str],
) -> Result<(reqwest::blocking::Response, Option<String>), Fetch> {
    let mut rb = client.get(url);
    for (k, v) in auth_headers {
        rb = rb.header(*k, *v);
    }
    let resp = rb.send().map_err(|e| {
        Fetch::Failed(
            StatusCode::BAD_GATEWAY,
            pm_sources::media_server::redact(format!("{label}: {}", e.without_url()), secrets),
        )
    })?;
    let st = resp.status();
    if st == StatusCode::NOT_FOUND {
        return Err(Fetch::Failed(
            StatusCode::NOT_FOUND,
            format!("{label} has no stream for this track"),
        ));
    }
    if st == StatusCode::UNAUTHORIZED || st == StatusCode::FORBIDDEN {
        return Err(Fetch::Failed(
            StatusCode::FORBIDDEN,
            format!("{label} restricted this stream"),
        ));
    }
    if !st.is_success() {
        return Err(Fetch::Failed(
            StatusCode::BAD_GATEWAY,
            format!("{label} answered {st}"),
        ));
    }
    let ct = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    Ok((resp, ct))
}

pub(crate) fn open_http_blocking_with_client(
    client: &reqwest::blocking::Client,
    url: &str,
    auth_headers: &[(&str, &str)],
    hint_ext: Option<&str>,
    label: &str,
    secrets: &[&str],
) -> Result<(reqwest::blocking::Response, &'static str, &'static str), Fetch> {
    let (resp, ct) = open_http_raw(client, url, auth_headers, label, secrets)?;
    let ct_lc = ct
        .as_deref()
        .and_then(|s| s.split(';').next())
        .map(|s| s.trim().to_ascii_lowercase());
    if ct_lc.as_deref().is_some_and(|c| {
        c == "application/json"
            || c == "text/xml"
            || c == "application/xml"
            || (c.starts_with("application/") && c.ends_with("+xml"))
            || c == "text/html"
            || c == "text/plain"
    }) {
        return Err(Fetch::Failed(
            StatusCode::NOT_FOUND,
            format!("{label} has no stream for this track"),
        ));
    }
    let url_ext = url
        .split(['?', '#'])
        .next()
        .and_then(|p| p.rsplit('/').next())
        .and_then(|seg| seg.rsplit_once('.'))
        .map(|(_, ext)| ext);
    let (ext, fallback_mime) = audio_kind_from(url_ext.or(hint_ext), ct_lc.as_deref());
    let mime = pm_sources::guarded::safe_audio_mime(ct_lc.as_deref(), fallback_mime)
        .map_err(|m| Fetch::Failed(StatusCode::BAD_GATEWAY, format!("{label}: {m}")))?;
    Ok((resp, ext, mime))
}

fn open_http_guarded(
    p: &Phone,
    url: &str,
    hint_ext: Option<&str>,
    label: &str,
) -> Result<(reqwest::blocking::Response, &'static str, &'static str), Fetch> {
    pm_sources::guarded::parse_public_http_url(url, &p.test_origins)
        .map_err(|e| Fetch::Failed(e.status, e.message))?;
    open_http_with_client(p.guarded_blocking_client(), url, hint_ext, label)
}

fn open_http_with_client(
    client: &reqwest::blocking::Client,
    url: &str,
    hint_ext: Option<&str>,
    label: &str,
) -> Result<(reqwest::blocking::Response, &'static str, &'static str), Fetch> {
    let (resp, ct) = open_http_raw(client, url, &[], label, &[])?;
    let url_ext = url.split('?').next().and_then(|p| p.rsplit('.').next());
    let (ext, fallback_mime) = audio_kind_from(hint_ext.or(url_ext), ct.as_deref());
    let mime = pm_sources::guarded::safe_audio_mime(ct.as_deref(), fallback_mime)
        .map_err(|m| Fetch::Failed(StatusCode::BAD_GATEWAY, format!("{label}: {m}")))?;
    Ok((resp, ext, mime))
}

/// `GET /v1/sources/jamendo/stream/{id}`: full-length track (FLAC when available, else MP3).
pub(crate) async fn jamendo(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
    axum::extract::RawQuery(raw_query): axum::extract::RawQuery,
    headers: HeaderMap,
) -> Response {
    if let Err(e) = p.ensure_source_on("jamendo") {
        return super::source_err(e);
    }
    if let Err(e) = pm_sources::jamendo::numeric(&id) {
        return super::source_err(e);
    }
    let e = p.jamendo.read().unwrap().clone();
    if let Err(err_cfg) = pm_sources::jamendo::check_configured(&e) {
        return super::source_err(err_cfg);
    }
    let name = format!("jamendo-{id}");
    let id2 = id.clone();
    let p_stream = p.clone();
    serve_blocking_fetch(
        &p,
        name,
        &headers,
        raw_query.as_deref(),
        move |stop| {
            let http = p_stream.guarded_blocking_client();
            let flac_res = pm_sources::jamendo::audio_url_blocking(http, &e, &id2, "flac")
                .map_err(|m| Fetch::Failed(StatusCode::BAD_GATEWAY, m))
                .and_then(|u| open_http_guarded(&p_stream, &u, Some("flac"), "Jamendo"));
            match flac_res {
                Ok(ok) => Ok(ok),
                Err(err) if stop.load(std::sync::atomic::Ordering::SeqCst) => Err(err),
                Err(_) => {
                    let mp3_url = pm_sources::jamendo::audio_url_blocking(http, &e, &id2, "mp32")
                        .map_err(|m| Fetch::Failed(StatusCode::BAD_GATEWAY, m))?;
                    open_http_guarded(&p_stream, &mp3_url, Some("mp3"), "Jamendo")
                }
            }
        },
        "Jamendo",
        id,
    )
    .await
}

/// `GET /v1/sources/audius/stream/{id}`: track stream by track id or permalink token `u-<b64>`.
pub(crate) async fn audius(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
    axum::extract::RawQuery(raw_query): axum::extract::RawQuery,
    headers: HeaderMap,
) -> Response {
    if let Err(e) = p.ensure_source_on("audius") {
        return super::source_err(e);
    }
    let target = match pm_sources::audius::parse_stream_id(&id) {
        Ok(t) => t,
        Err(e) => return super::source_err(e),
    };
    let configured = p.audius_base.read().unwrap().clone();
    let http_async = p.guarded_http.clone();
    let rt = tokio::runtime::Handle::current();
    let name = cache_key_hash("audius", &id);
    let id_for_log = id.clone();
    let p_stream = p.clone();
    serve_blocking_fetch(
        &p,
        name,
        &headers,
        raw_query.as_deref(),
        move |stop| {
            fn map_err(e: pm_sources::SourceError) -> Fetch {
                let st = StatusCode::from_u16(e.status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
                Fetch::Failed(st, e.message)
            }
            if stop.load(std::sync::atomic::Ordering::SeqCst) {
                return Err(Fetch::Failed(
                    StatusCode::CONFLICT,
                    "the play was overtaken".into(),
                ));
            }
            let track_id = match &target {
                pm_sources::audius::ItemTarget::Id(tid) => tid.clone(),
                pm_sources::audius::ItemTarget::Permalink(_) => rt
                    .block_on(pm_sources::audius::item_target(
                        &http_async,
                        &configured,
                        &target,
                        &id,
                    ))
                    .map(|it| it.id)
                    .map_err(map_err)?,
            };
            if stop.load(std::sync::atomic::Ordering::SeqCst) {
                return Err(Fetch::Failed(
                    StatusCode::CONFLICT,
                    "the play was overtaken".into(),
                ));
            }
            let host = rt
                .block_on(pm_sources::audius::host(&http_async, &configured))
                .map_err(map_err)?;
            let url = pm_sources::audius::stream_url(&host, &track_id);
            open_http_guarded(&p_stream, &url, None, "Audius")
        },
        "Audius",
        id_for_log,
    )
    .await
}

/// `GET /v1/sources/archive/stream/{id}`: Internet Archive file decoded from track token.
pub(crate) async fn archive(
    State(p): State<Arc<Phone>>,
    Path(token): Path<String>,
    axum::extract::RawQuery(raw_query): axum::extract::RawQuery,
    headers: HeaderMap,
) -> Response {
    if let Err(e) = p.ensure_source_on("archive") {
        return super::source_err(e);
    }
    let Some((item_id, file)) = pm_sources::archive::parse_track_token(&token) else {
        return err(StatusCode::BAD_REQUEST, "bad Internet Archive track token");
    };
    let base = p.archive_base.read().unwrap().clone();
    let url = pm_sources::archive::stream_url(&base, &item_id, &file);
    let hint_ext = std::path::Path::new(&file)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_string);
    let name = cache_key_hash("archive", &format!("{item_id}\0{file}"));
    let p_stream = p.clone();
    serve_blocking_fetch(
        &p,
        name,
        &headers,
        raw_query.as_deref(),
        move |_stop| open_http_guarded(&p_stream, &url, hint_ext.as_deref(), "Internet Archive"),
        "Internet Archive",
        format!("{item_id}/{file}"),
    )
    .await
}

/// `GET /v1/sources/podcasts/stream/{id}`: podcast episode audio fetched whole into stream cache
/// with Range seeking support.
pub(crate) async fn podcasts(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
    axum::extract::RawQuery(raw_query): axum::extract::RawQuery,
    headers: HeaderMap,
) -> Response {
    if let Err(e) = p.ensure_source_on(pm_sources::podcasts::SOURCE_ID) {
        return super::source_err(e);
    }
    let url = match super::radio_podcasts::resolve_episode_url(&p, &id) {
        Ok(u) => u,
        Err(e) => return super::source_err(e),
    };
    if let Err(e) = pm_sources::guarded::parse_public_http_url(&url, &p.test_origins) {
        return super::source_err(e);
    }
    let hint_ext = url
        .split('?')
        .next()
        .and_then(|s| s.rsplit('/').next())
        .and_then(|s| s.rsplit('.').next())
        .map(str::to_string);
    let p_stream = p.clone();
    let name = cache_key_hash("podcasts", &id);
    serve_blocking_fetch(
        &p,
        name,
        &headers,
        raw_query.as_deref(),
        move |_stop| open_http_guarded(&p_stream, &url, hint_ext.as_deref(), "Podcasts"),
        "Podcasts",
        id,
    )
    .await
}

/// `GET /v1/sources/youtube/stream/{id}`: YouTube / YT Music audio resolved lazily through Option B
/// (`pm_sources::youtube::Backend`) and fetched into the bounded stream cache with Range support.
pub(crate) async fn youtube(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
    axum::extract::RawQuery(raw_query): axum::extract::RawQuery,
    headers: HeaderMap,
) -> Response {
    if let Err(e) = p.ensure_source_on(pm_sources::youtube::SOURCE_ID) {
        return super::source_err(e);
    }
    let vid = match pm_sources::youtube::valid_video(&id) {
        Ok(v) => v.to_string(),
        Err(e) => return super::source_err(e),
    };
    let name = cache_key_hash("youtube", &vid);
    let p_stream = p.clone();
    let vid_c = vid.clone();
    serve_blocking_fetch_cancellable(
        &p,
        name,
        &headers,
        raw_query.as_deref(),
        move |stop, cancel| {
            let _op_guard = p_stream.register_youtube_op(&cancel);
            let aborted = || {
                stop.load(std::sync::atomic::Ordering::SeqCst)
                    || cancel.is_cancelled()
                    || !super::youtube::is_enabled(&p_stream)
            };
            if aborted() {
                return Err(Fetch::Failed(
                    StatusCode::PRECONDITION_FAILED,
                    "YouTube playback stopped".into(),
                ));
            }
            let started = std::time::Instant::now();
            let tr = super::youtube::resolve_stream_blocking(&p_stream, &vid_c, &cancel).map_err(|msg| {
                let code = if aborted() {
                    StatusCode::PRECONDITION_FAILED
                } else {
                    StatusCode::BAD_GATEWAY
                };
                Fetch::Failed(code, msg)
            })?;
            if aborted() {
                return Err(Fetch::Failed(
                    StatusCode::PRECONDITION_FAILED,
                    "YouTube playback stopped".into(),
                ));
            }
            tracing::info!(
                video = %vid_c,
                resolve_ms = started.elapsed().as_millis() as u64,
                "phone youtube: resolved audio stream"
            );
            if let Err(e) = pm_sources::guarded::parse_public_http_url(&tr.stream_url, &p_stream.test_origins)
            {
                return Err(Fetch::Failed(e.status, e.message));
            }
            let (def_ext, def_mime) =
                pm_sources::youtube::safe_audio_ext_and_mime(tr.ext.as_deref(), tr.mime.as_deref());
            let mut req = p_stream.guarded_blocking_client().get(&tr.stream_url);
            if let Some(ua) = tr.user_agent.as_deref().filter(|s| !s.is_empty()) {
                req = req.header(reqwest::header::USER_AGENT, ua);
            }
            if aborted() {
                return Err(Fetch::Failed(
                    StatusCode::PRECONDITION_FAILED,
                    "YouTube playback stopped".into(),
                ));
            }
            let resp = req.send().map_err(|e| {
                Fetch::Failed(StatusCode::BAD_GATEWAY, format!("YouTube: {}", e.without_url()))
            })?;
            if !resp.status().is_success() {
                let code = resp.status();
                let msg = if matches!(code.as_u16(), 403 | 429) {
                    "YouTube refused this request".to_string()
                } else {
                    format!("YouTube answered {code}")
                };
                super::youtube::record_result(&p_stream, &Err(msg.clone()));
                return Err(Fetch::Failed(StatusCode::BAD_GATEWAY, msg));
            }
            let content_type = resp
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let mime = pm_sources::guarded::safe_audio_mime(content_type.as_deref(), def_mime)
                .map_err(|msg| Fetch::Failed(StatusCode::BAD_GATEWAY, msg.to_string()))?;
            let ext = match mime {
                "audio/mpeg" => "mp3",
                "audio/ogg" | "audio/opus" => "ogg",
                "audio/flac" => "flac",
                "audio/webm" => "webm",
                "audio/aac" => "aac",
                _ => def_ext,
            };
            Ok((resp, ext, mime))
        },
        "YouTube",
        vid,
    )
    .await
}

/// `GET /v1/sources/subsonic/stream/{id}`: tries MP3 320 when transcoded, falls back to raw original.
pub(crate) async fn subsonic(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
    axum::extract::RawQuery(raw_query): axum::extract::RawQuery,
    headers: HeaderMap,
) -> Response {
    let srv = match super::media_servers::require_subsonic(&p) {
        Ok(s) => s,
        Err(e) => return super::source_err(e),
    };
    if let Err(e) = pm_sources::opensubsonic::valid_id(&id) {
        return super::source_err(e);
    }
    let lineage = super::media_servers::account_lineage(&p, "subsonic");
    let name = cache_key_hash("subsonic", &format!("{lineage}:{}:{id}", srv.url));
    let id2 = id.clone();
    let p_chk = p.clone();
    serve_blocking_fetch(
        &p,
        name,
        &headers,
        raw_query.as_deref(),
        move |stop| {
            if stop.load(std::sync::atomic::Ordering::SeqCst) {
                return Err(Fetch::Failed(
                    StatusCode::PRECONDITION_FAILED,
                    "your Subsonic server download stopped".into(),
                ));
            }
            let client =
                super::media_servers::blocking_http_client(&p_chk, "subsonic", &srv.url, Some(&lineage))
                    .map_err(|e| Fetch::Failed(e.status, e.message))?;
            let mp3_url = pm_sources::opensubsonic::signed_url(
                &srv,
                "stream",
                &[("id", id2.as_str()), ("format", "mp3"), ("maxBitRate", "320")],
            )
            .map_err(|m| Fetch::Failed(StatusCode::BAD_GATEWAY, m))?;
            let q1 = mp3_url.query().unwrap_or_default().to_string();
            match open_http_blocking_with_client(
                &client,
                mp3_url.as_str(),
                &[],
                Some("mp3"),
                "your Subsonic server",
                &[&q1, &srv.password],
            ) {
                Ok(ok) => Ok(ok),
                Err(e) if stop.load(std::sync::atomic::Ordering::SeqCst) => Err(e),
                Err(Fetch::Failed(StatusCode::NOT_FOUND, _)) => {
                    let client2 = super::media_servers::blocking_http_client(
                        &p_chk,
                        "subsonic",
                        &srv.url,
                        Some(&lineage),
                    )
                    .map_err(|e| Fetch::Failed(e.status, e.message))?;
                    let raw_url = pm_sources::opensubsonic::signed_url(
                        &srv,
                        "stream",
                        &[("id", id2.as_str()), ("format", "raw")],
                    )
                    .map_err(|m| Fetch::Failed(StatusCode::BAD_GATEWAY, m))?;
                    let q2 = raw_url.query().unwrap_or_default().to_string();
                    open_http_blocking_with_client(
                        &client2,
                        raw_url.as_str(),
                        &[],
                        Some("flac"),
                        "your Subsonic server",
                        &[&q2, &srv.password],
                    )
                }
                Err(other) => Err(other),
            }
        },
        "OpenSubsonic",
        id,
    )
    .await
}

/// `GET /v1/sources/jellyfin/stream/{id}`: original file relayed with token header.
pub(crate) async fn jellyfin(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
    axum::extract::RawQuery(raw_query): axum::extract::RawQuery,
    headers: HeaderMap,
) -> Response {
    let srv = match super::media_servers::require_jellyfin(&p) {
        Ok(s) => s,
        Err(e) => return super::source_err(e),
    };
    if let Err(e) = pm_sources::jellyfin::valid_id(&id) {
        return super::source_err(e);
    }
    let url = pm_sources::jellyfin::stream_url(&srv, &id);
    let auth = pm_sources::jellyfin::auth_header(&srv.device_id, Some(&srv.token));
    let lineage = super::media_servers::account_lineage(&p, "jellyfin");
    let name = cache_key_hash("jellyfin", &format!("{lineage}:{}:{id}", srv.url));
    let p_chk = p.clone();
    serve_blocking_fetch(
        &p,
        name,
        &headers,
        raw_query.as_deref(),
        move |stop| {
            if stop.load(std::sync::atomic::Ordering::SeqCst) {
                return Err(Fetch::Failed(
                    StatusCode::PRECONDITION_FAILED,
                    "Jellyfin download stopped".into(),
                ));
            }
            let client =
                super::media_servers::blocking_http_client(&p_chk, "jellyfin", &srv.url, Some(&lineage))
                    .map_err(|e| Fetch::Failed(e.status, e.message))?;
            open_http_blocking_with_client(
                &client,
                &url,
                &[("Authorization", auth.as_str())],
                Some("flac"),
                "Jellyfin",
                &[&srv.token],
            )
        },
        "Jellyfin",
        id,
    )
    .await
}

/// `GET /v1/sources/plex/stream/{id}`: resolves media part path and streams original file with token header.
pub(crate) async fn plex(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
    axum::extract::RawQuery(raw_query): axum::extract::RawQuery,
    headers: HeaderMap,
) -> Response {
    let srv = match super::media_servers::require_plex(&p) {
        Ok(s) => s,
        Err(e) => return super::source_err(e),
    };
    if let Err(e) = pm_sources::plex::valid_id(&id) {
        return super::source_err(e);
    }
    if let Err(e) = super::media_servers::plex_async_client(&p, &srv) {
        return super::source_err(e);
    }
    let cid = super::media_servers::plex_client_id(&p);
    let lineage = super::media_servers::account_lineage(&p, "plex");
    let name = cache_key_hash("plex", &format!("{lineage}:{}:{id}", srv.url));
    let rt = tokio::runtime::Handle::current();
    let allow = p.test_origins.clone();
    let id2 = id.clone();
    let p_chk = p.clone();
    serve_blocking_fetch(
        &p,
        name,
        &headers,
        raw_query.as_deref(),
        move |stop| {
            if stop.load(std::sync::atomic::Ordering::SeqCst) {
                return Err(Fetch::Failed(
                    StatusCode::PRECONDITION_FAILED,
                    "Plex download stopped".into(),
                ));
            }
            let plex_http = super::media_servers::plex_async_client(&p_chk, &srv)
                .map_err(|e| Fetch::Failed(e.status, e.message))?;
            let url = rt
                .block_on(pm_sources::plex::track_part_url(&plex_http, &cid, &srv, &id2))
                .map_err(|e| Fetch::Failed(e.status, e.message))?;
            let plex_headers = [
                ("X-Plex-Product", pm_sources::plex::PRODUCT),
                ("X-Plex-Version", env!("CARGO_PKG_VERSION")),
                ("X-Plex-Client-Identifier", cid.as_str()),
                ("X-Plex-Token", srv.token.as_str()),
            ];
            if !srv.owned {
                pm_sources::guarded::parse_shared_https_url(&url, &allow)
                    .map_err(|e| Fetch::Failed(e.status, e.message))?;
                let shared_client = pm_sources::guarded::same_origin_blocking_client(
                    std::time::Duration::from_secs(120),
                    allow.clone(),
                );
                open_http_blocking_with_client(
                    &shared_client,
                    &url,
                    &plex_headers,
                    Some("flac"),
                    "Plex",
                    &[&srv.token],
                )
            } else {
                let client =
                    super::media_servers::blocking_http_client(&p_chk, "plex", &srv.url, Some(&lineage))
                        .map_err(|e| Fetch::Failed(e.status, e.message))?;
                open_http_blocking_with_client(
                    &client,
                    &url,
                    &plex_headers,
                    Some("flac"),
                    "Plex",
                    &[&srv.token],
                )
            }
        },
        "Plex",
        id,
    )
    .await
}
/// `GET /v1/sources/radio/stream/{id}`: continuous live internet radio proxy on local origin
/// (resolves `.pls` / `.m3u` playlist URLs when given, never buffered whole or bounded as finite).
pub(crate) async fn radio(State(p): State<Arc<Phone>>, Path(token): Path<String>) -> Response {
    if let Err(e) = p.ensure_source_on(pm_sources::radio::SOURCE_ID) {
        return super::source_err(e);
    }
    let raw_url = match pm_sources::radio::parse_stream_token(&token) {
        Ok(u) => u,
        Err(e) => return super::source_err(e),
    };
    if let Err(e) = pm_sources::guarded::parse_public_http_url(&raw_url, &p.test_origins) {
        return super::source_err(e);
    }
    let client = &p.guarded_radio_http;
    let resp =
        match tokio::time::timeout(std::time::Duration::from_secs(15), client.get(&raw_url).send()).await {
            Ok(Ok(r)) => r,
            Ok(Err(e)) => {
                return err(
                    StatusCode::BAD_GATEWAY,
                    &format!("Internet radio: {}", e.without_url()),
                )
            }
            Err(_) => return err(StatusCode::GATEWAY_TIMEOUT, "Internet radio timed out"),
        };
    if !resp.status().is_success() {
        return err(
            StatusCode::BAD_GATEWAY,
            &format!("Internet radio answered {}", resp.status()),
        );
    }
    let ct = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let path_lower = raw_url.split('?').next().unwrap_or("").to_ascii_lowercase();
    let is_pls = ct.contains("scpls")
        || ct.contains("pls+xml")
        || ct.contains("mpegurl")
        || path_lower.ends_with(".pls")
        || path_lower.ends_with(".m3u");
    let (resolved_url, final_resp) = if is_pls {
        let Ok(body_bytes) = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            pm_sources::capped::bytes(resp, 64 << 10),
        )
        .await
        else {
            return err(StatusCode::BAD_GATEWAY, "Internet radio playlist timed out");
        };
        let Ok(bytes) = body_bytes else {
            return err(StatusCode::BAD_GATEWAY, "Internet radio playlist unreadable");
        };
        let text = String::from_utf8_lossy(&bytes);
        let Some(stream_url) = pm_sources::radio::playlist_stream_url(&text) else {
            return err(
                StatusCode::BAD_GATEWAY,
                "Internet radio playlist listed no stream",
            );
        };
        if pm_sources::guarded::parse_public_http_url(&stream_url, &p.test_origins).is_err() {
            return err(
                StatusCode::BAD_GATEWAY,
                "Internet radio playlist points to a disallowed address",
            );
        }
        match tokio::time::timeout(std::time::Duration::from_secs(15), client.get(&stream_url).send()).await {
            Ok(Ok(r)) if r.status().is_success() => (stream_url, r),
            Ok(Ok(r)) => {
                return err(
                    StatusCode::BAD_GATEWAY,
                    &format!("Internet radio answered {}", r.status()),
                )
            }
            Ok(Err(e)) => {
                return err(
                    StatusCode::BAD_GATEWAY,
                    &format!("Internet radio: {}", e.without_url()),
                )
            }
            Err(_) => return err(StatusCode::GATEWAY_TIMEOUT, "Internet radio timed out"),
        }
    } else {
        (raw_url.clone(), resp)
    };
    let raw_ct = final_resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok());
    let fallback = audio_kind_from(
        resolved_url.split('?').next().and_then(|s| s.rsplit('.').next()),
        None,
    )
    .1;
    let Ok(final_ct) = pm_sources::guarded::safe_audio_mime(raw_ct, fallback) else {
        return err(StatusCode::BAD_GATEWAY, "Internet radio sent non-audio content");
    };
    let stream = futures_util::stream::try_unfold(final_resp.bytes_stream(), |mut s| async move {
        match tokio::time::timeout(
            std::time::Duration::from_secs(30),
            futures_util::StreamExt::next(&mut s),
        )
        .await
        {
            Ok(Some(Ok(chunk))) => Ok(Some((chunk, s))),
            Ok(Some(Err(e))) => Err(std::io::Error::other(e)),
            Ok(None) => Ok(None),
            Err(_) => Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "Internet radio stream stalled",
            )),
        }
    });
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, final_ct)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_track_is_kept_by_its_quality_and_account() {
        let n = tidal_name("42", "LOSSLESS", Some("1001"));
        assert_eq!(n, tidal_name("42", "LOSSLESS", Some("1001")));
        assert_ne!(
            n,
            tidal_name("42", "HI_RES_LOSSLESS", Some("1001")),
            "another quality"
        );
        assert_ne!(n, tidal_name("42", "LOSSLESS", Some("2002")), "another account");
        assert_ne!(n, tidal_name("42", "LOSSLESS", None));
        // Only letters and digits from the account in a file name
        assert_eq!(tidal_name("42", "LOSSLESS", Some("../x")), "tidal-42-LOSSLESS-x");
    }

    /// A host that takes each connection, reads the request and answers `head` (nothing: never),
    /// then nothing more (the connection held open).
    async fn host(head: &'static [u8]) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let at = format!("http://{}/track.flac", l.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((mut c, _)) = l.accept().await {
                tokio::spawn(async move {
                    let mut got = Vec::new();
                    let mut buf = [0u8; 1024];
                    while !got.windows(4).any(|w| w == b"\r\n\r\n") {
                        match c.read(&mut buf).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => got.extend_from_slice(&buf[..n]),
                        }
                    }
                    let _ = c.write_all(head).await;
                    std::future::pending::<()>().await;
                    drop(c);
                });
            }
        });
        at
    }

    #[tokio::test]
    async fn a_qobuz_host_that_never_answers_never_holds_the_page() {
        let short = std::time::Duration::from_millis(300);
        let hold = |n: &str| {
            pm_sources::readahead::acquire(&pm_sources::readahead::account("qobuz-test", n)).unwrap()
        };
        // Takes the connection, never answers
        let url = host(b"").await;
        let r = tokio::task::spawn_blocking(move || {
            let c = qobuz_client_within(short, short);
            pm_sources::qobuz::open_file_blocking(&c, &url, hold("never")).map(|_| ())
        });
        let r = tokio::time::timeout(std::time::Duration::from_secs(10), r)
            .await
            .expect("the fetch ends by itself")
            .unwrap();
        assert!(r.is_err());
        // Answers, sends a little of the track, then stops: the fetch fails (the player asks again)
        let url = host(b"HTTP/1.1 200 OK\r\ncontent-length: 1000\r\n\r\nfLaC").await;
        let r = tokio::task::spawn_blocking(move || {
            let c = qobuz_client_within(short, short);
            let mut reader = pm_sources::qobuz::open_file_blocking(&c, &url, hold("stops")).unwrap();
            let mut out = Vec::new();
            reader.read_to_end(&mut out)
        });
        let r = tokio::time::timeout(std::time::Duration::from_secs(10), r)
            .await
            .expect("the fetch ends by itself")
            .unwrap();
        assert!(r.is_err(), "cut short, not whole");
    }

    /// A fetch that goes on until it is stopped, and whether it was.
    fn going(
        s: &Streams,
        id: &str,
        player: &str,
        seq: Option<u64>,
        ahead: bool,
    ) -> (tokio::sync::watch::Receiver<Fetch>, impl Fn() -> bool) {
        let rx = s.fetch_for(id, Some(player), seq, ahead, |_tx, stop| {
            while !stop.load(std::sync::atomic::Ordering::SeqCst) {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
        });
        let stop = s.fetches.lock().unwrap()[id].stop.clone();
        (rx, move || stop.load(std::sync::atomic::Ordering::SeqCst))
    }

    /// The next song comes ahead while the person seeks, or pauses and plays on: only a newer
    /// choice of a song ends it.
    #[tokio::test(flavor = "multi_thread")]
    async fn only_a_newer_choice_ends_the_other_fetches() {
        let dir = tempfile::tempdir().unwrap();
        let s = Streams::open(dir.path()).unwrap();
        s.prepare("a", Some("app"), Some(3), false).unwrap();
        let (_rx, stopped) = going(&s, "next", "app", Some(3), true);
        // A seek in the song that plays, a part read on, the page's ask of the same choice again
        s.prepare("a", Some("app"), Some(3), false).unwrap();
        s.prepare("a", Some("app"), None, false).unwrap();
        s.prepare("a", None, None, false).unwrap();
        assert!(!stopped(), "the next song still comes");
        // A late read of the choice before is refused and ends nothing
        assert!(s.prepare("old", Some("app"), Some(2), false).is_err());
        assert!(!stopped());
        // Another song chosen: the next song of before is not wanted any more
        s.prepare("b", Some("app"), Some(4), false).unwrap();
        assert!(stopped());
        // The page's own player counts from its own number
        let (_rx, stopped) = going(&s, "b", "app", Some(4), false);
        s.prepare("c", Some("page"), Some(1), false).unwrap();
        assert!(stopped());
    }

    /// Choice 1 waits to start while choice 2 is heard: it starts nothing.
    #[tokio::test(flavor = "multi_thread")]
    async fn an_ask_overtaken_just_before_it_starts_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let s = Arc::new(Streams::open(dir.path()).unwrap());
        let started = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (s2, started2) = (s.clone(), started.clone());
        let late = {
            let _fetches = s.fetches.lock().unwrap();
            // (an early ask: it takes no lock of the fetches before its start)
            let late = tokio::task::spawn_blocking(move || {
                s2.fetch_for("a", Some("app"), Some(1), true, move |_tx, _stop| {
                    started2.store(true, std::sync::atomic::Ordering::SeqCst);
                })
            });
            let since = std::time::Instant::now();
            while !s.player_seq.lock().unwrap().contains_key("app") {
                assert!(
                    since.elapsed() < std::time::Duration::from_secs(10),
                    "it was heard"
                );
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            let newer = (2, std::time::Instant::now());
            s.player_seq.lock().unwrap().insert("app".into(), newer);
            late
        };
        let rx = late.await.unwrap();
        assert!(matches!(&*rx.borrow(), Fetch::Failed(StatusCode::CONFLICT, _)));
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        assert!(!started.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[test]
    fn only_the_oldest_player_is_forgotten() {
        let dir = tempfile::tempdir().unwrap();
        let s = Streams::open(dir.path()).unwrap();
        for n in 0..PLAYERS_KEPT {
            s.prepare("a", Some(&format!("p{n}")), Some(5), false).unwrap();
        }
        s.prepare("a", Some("one-more"), Some(1), false).unwrap();
        assert_eq!(s.player_seq.lock().unwrap().len(), PLAYERS_KEPT);
        let last = format!("p{}", PLAYERS_KEPT - 1);
        assert!(s.prepare("a", Some(&last), Some(4), false).is_err());
        assert!(!s.player_seq.lock().unwrap().contains_key("p0"));
    }

    #[test]
    fn a_player_with_too_long_a_name_has_none() {
        let mut h = HeaderMap::new();
        h.insert("x-pm-player", "x".repeat(65).parse().unwrap());
        h.insert("x-pm-seq", "2".parse().unwrap());
        assert_eq!(player_ask(&h, None), (None, Some(2)));
        let q = format!("token=t&pmp={}&pms=7", "y".repeat(65));
        assert_eq!(player_ask(&HeaderMap::new(), Some(&q)), (None, Some(7)));
        assert_eq!(
            player_ask(&HeaderMap::new(), Some("pmp=tab&pms=7")),
            (Some("tab".into()), Some(7))
        );
    }

    /// Only the player's early ask for the next song waits for the account's download however long;
    /// a song started by hand while a TIDAL or Qobuz download runs waits at most `URGENT_WAIT` (it
    /// used to wait for the download's song to be whole, past the player's 30 s, and fail).
    #[test]
    fn only_the_players_early_ask_waits_for_a_download() {
        use pm_sources::readahead::{account, acquire, set_urgent_wait_for_tests, with_context};
        let mut h = HeaderMap::new();
        assert!(!early_ask(&h), "a song started by hand is not early");
        h.insert("x-pm-ahead", "0".parse().unwrap());
        assert!(!early_ask(&h));
        h.insert("x-pm-ahead", "1".parse().unwrap());
        assert!(early_ask(&h), "the player's next song is");
        // With a download holding the account's turn (busy, not idle), an open by hand goes on
        // beside it after the (here short) urgent wait; the early ask still waits
        set_urgent_wait_for_tests(std::time::Duration::from_millis(200));
        let gate = account("tidal-early-ask-test", "1");
        let download = acquire(&gate).unwrap();
        let busy = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        let b2 = busy.clone();
        let d2 = std::thread::spawn(move || {
            while b2.load(std::sync::atomic::Ordering::Relaxed) {
                download.touch();
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        });
        let (g2, by_hand) = (gate.clone(), HeaderMap::new());
        let t0 = std::time::Instant::now();
        let hand =
            std::thread::spawn(move || with_context(None, early_ask(&by_hand), || acquire(&g2).is_ok()));
        let (g3, mut early) = (gate.clone(), HeaderMap::new());
        early.insert("x-pm-ahead", "1".parse().unwrap());
        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let c2 = cancel.clone();
        let ahead =
            std::thread::spawn(move || with_context(Some(c2), early_ask(&early), || acquire(&g3).is_ok()));
        assert!(hand.join().unwrap(), "the song started by hand goes on");
        assert!(
            t0.elapsed() < std::time::Duration::from_secs(3),
            "within the urgent wait ({:?})",
            t0.elapsed()
        );
        std::thread::sleep(std::time::Duration::from_millis(400));
        assert!(!ahead.is_finished(), "the early ask still waits for the download");
        cancel.store(true, std::sync::atomic::Ordering::Relaxed);
        busy.store(false, std::sync::atomic::Ordering::Relaxed);
        let _ = ahead.join();
        d2.join().unwrap();
    }

    #[test]
    fn a_track_is_written_after_the_cache_folder_was_emptied() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("streams");
        let s = Streams::open(&dir).unwrap();
        // Android's Clear cache (or low storage) takes the folder while the app runs
        std::fs::remove_dir_all(&dir).unwrap();
        let mut r: &[u8] = b"fLaC....";
        write_track(&s.dir, "tidal-1", "flac", &mut r, &|_, _| {}, &|| true).unwrap();
        assert!(s.kept("tidal-1").is_some(), "the track is in the cache again");
    }

    #[test]
    fn a_track_is_written_whole_and_the_cache_keeps_the_newest() {
        let dir = tempfile::tempdir().unwrap();
        let s = Streams::open(dir.path()).unwrap();
        for i in 0..5 {
            let mut r: &[u8] = b"fLaC....";
            write_track(&s.dir, &format!("tidal-{i}"), "flac", &mut r, &|_, _| {}, &|| {
                true
            })
            .unwrap();
            std::thread::sleep(std::time::Duration::from_millis(20));
            s.trim();
        }
        assert!(s.kept("tidal-4").is_some() && s.kept("tidal-2").is_some());
        assert!(s.kept("tidal-0").is_none() && s.kept("tidal-1").is_none());
        let mut empty: &[u8] = b"";
        assert!(write_track(&s.dir, "tidal-9", "flac", &mut empty, &|_, _| {}, &|| true).is_err());
        assert!(s.kept("tidal-9").is_none(), "nothing half-written is served");
        // A new start begins empty
        let again = Streams::open(dir.path()).unwrap();
        assert!(again.kept("tidal-4").is_none());
    }

    #[tokio::test]
    async fn subsonic_raw_retry_never_connects_after_roaming() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let dir = tempfile::tempdir().unwrap();
        let phone = Phone::open(crate::phone::Config {
            dir: dir.path().join("phone"),
            cache: dir.path().join("cache"),
            version: "0.0-test".into(),
            pubky: None,
            tidal: Default::default(),
        })
        .unwrap();
        let net_state = Arc::new(std::sync::Mutex::new((
            Some("home-net".to_string()),
            Some("h1".to_string()),
        )));
        let ns2 = net_state.clone();
        phone.set_network_probe(move || crate::phone::NetworkIdentity::from(ns2.lock().unwrap().clone()));
        phone.gate_all_plain_http_for_test(true);

        let tcp_connections = Arc::new(AtomicUsize::new(0));
        let raw_requests = Arc::new(AtomicUsize::new(0));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let conns = tcp_connections.clone();
        let raws = raw_requests.clone();
        let ns3 = net_state.clone();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                conns.fetch_add(1, Ordering::SeqCst);
                let raws = raws.clone();
                let ns3 = ns3.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 2048];
                    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                        let Ok(n) = sock.read(&mut chunk).await else {
                            return;
                        };
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                    }
                    let req = String::from_utf8_lossy(&buf);
                    if req.contains("format=raw") {
                        raws.fetch_add(1, Ordering::SeqCst);
                    }
                    // Simulate roaming away from home-net immediately when the 404 for mp3 completes.
                    *ns3.lock().unwrap() = (Some("cafe-net".into()), Some("h2".into()));
                    let _ = sock
                        .write_all(
                            b"HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
                        )
                        .await;
                });
            }
        });

        let srv = pm_sources::opensubsonic::Server {
            url: format!("http://127.0.0.1:{port}"),
            user: "alice".into(),
            password: "pw".into(),
            ..Default::default()
        };
        phone
            .store
            .put(
                pm_sources::opensubsonic::SETTING,
                Some(&serde_json::to_string(&srv).unwrap()),
            )
            .unwrap();
        let resp =
            crate::phone::media_servers::trust_network(State(phone.clone()), Path("subsonic".into())).await;
        assert_eq!(resp.status(), StatusCode::OK);

        let r = subsonic(
            State(phone.clone()),
            Path("tr-1".into()),
            axum::extract::RawQuery(None),
            HeaderMap::new(),
        )
        .await;
        assert!(!r.status().is_success());
        assert_eq!(
            raw_requests.load(Ordering::SeqCst),
            0,
            "raw retry must not send credentials after roaming"
        );
        assert_eq!(
            tcp_connections.load(Ordering::SeqCst),
            1,
            "raw retry must not even open a TCP connection after roaming"
        );
        phone.close();
    }

    #[tokio::test]
    async fn plex_part_to_stream_and_redirects_and_pool_block_after_roaming() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let dir = tempfile::tempdir().unwrap();
        let phone = Phone::open(crate::phone::Config {
            dir: dir.path().join("phone"),
            cache: dir.path().join("cache"),
            version: "0.0-test".into(),
            pubky: None,
            tidal: Default::default(),
        })
        .unwrap();
        let net_state = Arc::new(std::sync::Mutex::new((
            Some("home-net".to_string()),
            Some("h1".to_string()),
        )));
        let ns2 = net_state.clone();
        phone.set_network_probe(move || crate::phone::NetworkIdentity::from(ns2.lock().unwrap().clone()));
        phone.gate_all_plain_http_for_test(true);

        let meta_hits = Arc::new(AtomicUsize::new(0));
        let part_hits = Arc::new(AtomicUsize::new(0));
        let redirect_step2_hits = Arc::new(AtomicUsize::new(0));
        let search_hits = Arc::new(AtomicUsize::new(0));
        let playlist_hits = Arc::new(AtomicUsize::new(0));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mh = meta_hits.clone();
        let ph = part_hits.clone();
        let rh = redirect_step2_hits.clone();
        let sh = search_hits.clone();
        let plh = playlist_hits.clone();
        let ns3 = net_state.clone();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let mh = mh.clone();
                let ph = ph.clone();
                let rh = rh.clone();
                let sh = sh.clone();
                let plh = plh.clone();
                let ns3 = ns3.clone();
                tokio::spawn(async move {
                    loop {
                        let mut buf = Vec::new();
                        let mut chunk = [0u8; 4096];
                        while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                            let Ok(n) = sock.read(&mut chunk).await else {
                                return;
                            };
                            if n == 0 {
                                return;
                            }
                            buf.extend_from_slice(&chunk[..n]);
                        }
                        let req = String::from_utf8_lossy(&buf);
                        let line = req.lines().next().unwrap_or("");
                        if line.contains("/library/metadata/501") {
                            mh.fetch_add(1, Ordering::SeqCst);
                            let body = r#"{"MediaContainer":{"Metadata":[{"Media":[{"Part":[{"key":"/library/parts/501/1/t.flac"}]}]}]}}"#;
                            // Roam immediately before the second step opens `/library/parts/...`!
                            *ns3.lock().unwrap() = (Some("cafe-net".into()), Some("h2".into()));
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nConnection: keep-alive\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            let _ = sock.write_all(resp.as_bytes()).await;
                        } else if line.contains("/library/parts/") {
                            ph.fetch_add(1, Ordering::SeqCst);
                            let _ = sock
                                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nfLaC")
                                .await;
                            return;
                        } else if line.contains("/rest/getCoverArt") {
                            *ns3.lock().unwrap() = (Some("cafe-net".into()), Some("h2".into()));
                            let resp = format!(
                                "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{port}/rest/cover-step2\r\nConnection: keep-alive\r\nContent-Length: 0\r\n\r\n"
                            );
                            let _ = sock.write_all(resp.as_bytes()).await;
                        } else if line.contains("/rest/cover-step2") {
                            rh.fetch_add(1, Ordering::SeqCst);
                            let _ = sock
                                .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
                                .await;
                            return;
                        } else if line.contains("/rest/search3") {
                            sh.fetch_add(1, Ordering::SeqCst);
                            let body = r#"{"subsonic-response":{"status":"ok","searchResult3":{}}}"#;
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nConnection: keep-alive\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            let _ = sock.write_all(resp.as_bytes()).await;
                        } else if line.contains("/rest/getPlaylists") {
                            plh.fetch_add(1, Ordering::SeqCst);
                            let _ = sock
                                .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
                                .await;
                            return;
                        } else {
                            return;
                        }
                    }
                });
            }
        });

        let sub = pm_sources::opensubsonic::Server {
            url: format!("http://127.0.0.1:{port}"),
            user: "alice".into(),
            password: "pw".into(),
            ..Default::default()
        };
        let px = pm_sources::plex::Server {
            url: format!("http://127.0.0.1:{port}"),
            token: "tok".into(),
            ..Default::default()
        };
        phone
            .store
            .put(
                pm_sources::opensubsonic::SETTING,
                Some(&serde_json::to_string(&sub).unwrap()),
            )
            .unwrap();
        phone
            .store
            .put(
                pm_sources::plex::SETTING,
                Some(&serde_json::to_string(&px).unwrap()),
            )
            .unwrap();
        assert_eq!(
            crate::phone::media_servers::trust_network(State(phone.clone()), Path("plex".into()))
                .await
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            crate::phone::media_servers::trust_network(State(phone.clone()), Path("subsonic".into()))
                .await
                .status(),
            StatusCode::OK
        );

        // 1. Plex metadata -> stream blocks `/library/parts/...` after roaming even with HTTP keep-alive.
        let pr = plex(
            State(phone.clone()),
            Path("501".into()),
            axum::extract::RawQuery(None),
            HeaderMap::new(),
        )
        .await;
        assert!(!pr.status().is_success());
        assert_eq!(meta_hits.load(Ordering::SeqCst), 1);
        assert_eq!(part_hits.load(Ordering::SeqCst), 0);

        // Reset back to home-net and trust again for redirect + keep-alive pool checks.
        *net_state.lock().unwrap() = (Some("home-net".into()), Some("h1".into()));
        assert_eq!(
            crate::phone::media_servers::trust_network(State(phone.clone()), Path("subsonic".into()))
                .await
                .status(),
            StatusCode::OK
        );

        // 2. Redirect target never connects after roaming mid-302.
        let cov = crate::phone::media_servers::fetch_subsonic_cover(&phone, "al-1").await;
        assert!(cov.is_err());
        assert_eq!(redirect_step2_hits.load(Ordering::SeqCst), 0);

        // 3. Keep-alive search on home-net succeeds; subsequent roam + playlists call never reuses pool.
        *net_state.lock().unwrap() = (Some("home-net".into()), Some("h1".into()));
        let http = crate::phone::media_servers::async_http_client(&phone, "subsonic", &sub.url).unwrap();
        pm_sources::opensubsonic::search(&http, &sub, "ok", 5)
            .await
            .unwrap();
        assert_eq!(search_hits.load(Ordering::SeqCst), 1);
        *net_state.lock().unwrap() = (Some("cafe-net".into()), Some("h2".into()));
        phone.on_network_change();
        let pl_after = crate::phone::media_servers::subsonic_playlists(State(phone.clone())).await;
        assert_eq!(pl_after.status(), StatusCode::PRECONDITION_REQUIRED);
        // Even reusing a pre-built `http` client fails inside GateConnectorLayer without dialing!
        assert!(pm_sources::opensubsonic::playlists(&http, &sub).await.is_err());
        assert_eq!(playlist_hits.load(Ordering::SeqCst), 0);

        // 4. Active fetch stop & generation bump on Android-style `on_network_change()`.
        let gen_before = phone.net_generation();
        let (_rx, stopped) = going(&phone.streams, "subsonic-active-test", "p", Some(9), false);
        *net_state.lock().unwrap() = (Some("other-net".into()), Some("h3".into()));
        phone.on_network_change();
        assert!(stopped(), "active plain-http stream must be cancelled on roam");
        assert!(phone.net_generation() > gen_before);

        phone.close();
    }
}
