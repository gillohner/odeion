//! A whole track fetched for a browser (or the app's player), answered while it is still coming.
//!
//! The node's stream routes keep whole tracks (with a length and byte ranges, so the player seeks
//! in them like a file), and used to answer only once the whole track was in: tens of seconds
//! before the first sound of a big hi-res file. Now the fetch runs on its own, one per track and
//! person however many asks join it, and an ask that waited `WHOLE_WITHIN` for it to finish is
//! answered from the start as it comes (no length: that one play can't seek; the next, from the
//! whole track, can).

use axum::body::Body;
use axum::http::header;
use axum::response::Response;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

/// How long an ask waits for the whole track before it is answered as it comes.
pub(crate) const WHOLE_WITHIN: std::time::Duration = std::time::Duration::from_secs(3);

/// `WHOLE_WITHIN` in ms for tests (0: the real one).
pub static WHOLE_WITHIN_MS_FOR_TESTS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub(crate) fn whole_within() -> std::time::Duration {
    match WHOLE_WITHIN_MS_FOR_TESTS.load(std::sync::atomic::Ordering::Relaxed) {
        0 => WHOLE_WITHIN,
        ms => std::time::Duration::from_millis(ms),
    }
}

/// How a fetch is getting on: bytes in so far, and how it ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Progress {
    Running(usize),
    Done,
    Failed(String),
}

/// One track being fetched: the bytes so far (then the whole track, shared), and its progress
/// for those who wait.
pub(crate) struct Fetch {
    bytes: Mutex<(Vec<u8>, Option<bytes::Bytes>)>,
    progress: tokio::sync::watch::Sender<Progress>,
    mime: Mutex<String>,
    cancel: Mutex<Option<Arc<std::sync::atomic::AtomicBool>>>,
    /// The whole track's length, when the service says (then an ask answered as it comes has a
    /// length and ranges: the player seeks, and starts where a song was, on its first play).
    total: Mutex<Option<u64>>,
    /// Asked ahead of time (the app player's next song): it may wait for the account's download
    /// under way however long that takes, so no first-byte limit.
    ahead: bool,
}

/// The most room made at once for a track of a known length.
const RESERVE_MAX: u64 = 1 << 30;

/// How long a fetch nobody waits for goes on (a skip lets the account's next fetch go soon).
const UNWANTED_FOR: std::time::Duration = std::time::Duration::from_secs(2);

/// How long an ask waits for the first bytes of a track.
const FIRST_WITHIN: std::time::Duration = std::time::Duration::from_secs(30);

impl Fetch {
    fn cancel_flag(&self, c: Arc<std::sync::atomic::AtomicBool>) {
        *self.cancel.lock().expect("fetch cancel") = Some(c);
    }

    /// The track's media type, once the fetch knows it (before its first bytes).
    pub(crate) fn set_mime(&self, mime: &str) {
        *self.mime.lock().expect("fetch mime") = mime.to_string();
    }

    /// Add `chunk` to the bytes; `false` once nobody has waited for it for a while (the asks
    /// went away), so the fetch can stop.
    pub(crate) fn push(&self, chunk: &[u8]) -> bool {
        let n = {
            let mut b = self.bytes.lock().expect("fetch bytes");
            b.0.extend_from_slice(chunk);
            b.0.len()
        };
        self.progress.send_replace(Progress::Running(n));
        !self
            .cancel
            .lock()
            .expect("fetch cancel")
            .as_ref()
            .is_some_and(|c| c.load(std::sync::atomic::Ordering::SeqCst))
    }

    /// Bytes `from..` up to `max`, as they are now.
    fn slice(&self, from: usize, max: usize) -> Vec<u8> {
        let b = self.bytes.lock().expect("fetch bytes");
        let all: &[u8] = match &b.1 {
            Some(whole) => whole,
            None => &b.0,
        };
        all.get(from..all.len().min(from.saturating_add(max)))
            .unwrap_or_default()
            .to_vec()
    }

    /// The whole track, once the fetch has ended well (shared, never copied).
    pub(crate) fn whole(&self) -> Option<bytes::Bytes> {
        self.bytes.lock().expect("fetch bytes").1.clone()
    }

    fn finish(&self) -> bytes::Bytes {
        let mut b = self.bytes.lock().expect("fetch bytes");
        let v = std::mem::take(&mut b.0);
        let whole = bytes::Bytes::from(v);
        b.1 = Some(whole.clone());
        whole
    }

    /// The whole track's length in bytes, once the fetch knows it (before its first bytes); room
    /// for it is made at once (no doubling while it comes), up to `RESERVE_MAX`.
    pub(crate) fn set_total(&self, total: Option<u64>) {
        if let Some(t) = total.filter(|t| *t <= RESERVE_MAX) {
            let mut b = self.bytes.lock().expect("fetch bytes");
            let have = b.0.len();
            b.0.reserve_exact((t as usize).saturating_sub(have));
        }
        *self.total.lock().expect("fetch total") = total;
    }

    fn total(&self) -> Option<u64> {
        *self.total.lock().expect("fetch total")
    }

    fn mime(&self) -> String {
        self.mime.lock().expect("fetch mime").clone()
    }
}

fn fetches() -> &'static Mutex<HashMap<String, Arc<Fetch>>> {
    static F: OnceLock<Mutex<HashMap<String, Arc<Fetch>>>> = OnceLock::new();
    F.get_or_init(Default::default)
}

/// The fetch of `key` under way, or `None` with a new one started: `start` runs on a blocking
/// thread, pushes the track into the fetch it gets and answers how it ended; `keep` gets the
/// whole track and its media type when it ended well (before any ask hears it ended, so the next
/// ask finds it kept). The map forgets the fetch once it has ended.
pub(crate) fn join_or_start(
    key: &str,
    mime: &str,
    ahead: bool,
    start: impl FnOnce(&Fetch) -> Result<(), String> + Send + 'static,
    keep: impl FnOnce(bytes::Bytes, String) + Send + 'static,
) -> (Arc<Fetch>, tokio::sync::watch::Receiver<Progress>) {
    let mut map = fetches().lock().expect("fetches");
    if let Some(f) = map.get(key) {
        let rx = f.progress.subscribe();
        return (f.clone(), rx);
    }
    let (tx, rx) = tokio::sync::watch::channel(Progress::Running(0));
    let f = Arc::new(Fetch {
        bytes: Mutex::new((Vec::new(), None)),
        progress: tx,
        mime: Mutex::new(mime.to_string()),
        cancel: Mutex::new(None),
        total: Mutex::new(None),
        ahead,
    });
    map.insert(key.to_string(), f.clone());
    // Nobody waiting for it (the asks went away) for UNWANTED_FOR: a wait for the account's turn
    // to download ends, and the fetch stops at its next chunk
    let cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (watch_f, watch_cancel) = (f.clone(), cancel.clone());
    tokio::spawn(async move {
        let mut alone = None::<tokio::time::Instant>;
        loop {
            if !matches!(*watch_f.progress.borrow(), Progress::Running(_)) {
                return;
            }
            if watch_f.progress.receiver_count() > 0 {
                alone = None;
            } else if alone.get_or_insert_with(tokio::time::Instant::now).elapsed() >= UNWANTED_FOR {
                watch_cancel.store(true, std::sync::atomic::Ordering::SeqCst);
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        }
    });
    let (f2, key2) = (f.clone(), key.to_string());
    f.cancel_flag(cancel.clone());
    tokio::task::spawn_blocking(move || {
        // A song started by hand waits at most the gate's urgent wait for another download of the
        // account; the app player's next song (`ahead`) as long as that one takes. Either ends
        // once nobody waits for it
        let end = pm_sources::readahead::with_context(Some(cancel), ahead, || start(&f2));
        if end.is_ok() {
            keep(f2.finish(), f2.mime());
        }
        // Off the map first: an ask from now on reads the whole track from the stream cache
        fetches().lock().expect("fetches").remove(&key2);
        f2.progress.send_replace(match end {
            Ok(()) => Progress::Done,
            Err(e) => Progress::Failed(e),
        });
    });
    (f, rx)
}

/// What an ask gets: the whole track, or the answer to send now (as it comes, or an error).
pub(crate) enum Answer {
    /// The whole track and its media type.
    Whole(bytes::Bytes, String),
    Now(Response),
    Failed(String),
}

/// Wait for `f`: with the track's length known, its first bytes (then it comes with its length
/// and ranges, as a file would); else the whole track within [`whole_within`], or after that, for
/// an ask from the start (no range, or `bytes=0-`), the track as it comes. A range elsewhere
/// waits for the whole track unless the length is known (an open range, or one to the end).
pub(crate) async fn answer(
    f: Arc<Fetch>,
    mut rx: tokio::sync::watch::Receiver<Progress>,
    headers: &axum::http::HeaderMap,
) -> Answer {
    // Where the ask starts: the start, or an open range (`bytes=N-`, a seek or a song resumed
    // where it was); any other range waits for the whole track
    // (`bytes=N-M`: from N to M; M is said only for a range that stops before the end)
    let (from, to) = match headers.get(header::RANGE).map(|r| r.to_str().unwrap_or("")) {
        None => (Some(0), None),
        Some(r) => match r.strip_prefix("bytes=").and_then(|r| r.split_once('-')) {
            Some((a, "")) => (a.parse::<u64>().ok(), None),
            Some((a, b)) => match (a.parse::<u64>(), b.parse::<u64>()) {
                (Ok(a), Ok(b)) => (Some(a), Some(b)),
                _ => (None, None),
            },
            None => (None, None),
        },
    };
    let deadline = tokio::time::sleep(whole_within());
    tokio::pin!(deadline);
    // A track that never starts coming is said, not waited for
    let first = tokio::time::sleep(FIRST_WITHIN);
    tokio::pin!(first);
    loop {
        let p = rx.borrow_and_update().clone();
        match p {
            Progress::Running(0) if first.is_elapsed() && !f.ahead => {
                return Answer::Failed("the service did not start sending the track".into());
            }
            Progress::Done => match f.whole() {
                Some(b) => return Answer::Whole(b, f.mime()),
                None => return Answer::Failed("the track went missing".into()),
            },
            Progress::Failed(e) => return Answer::Failed(e),
            // With the length known nothing is gained by waiting (the answer says it, with
            // ranges); else a moment for the whole track first
            Progress::Running(n) if n > 0 && (deadline.is_elapsed() || f.total().is_some()) => {
                // From the start always; from elsewhere only with a known length to say it in
                match (from, to, f.total()) {
                    (Some(0), None, total) => return Answer::Now(following(f, rx, 0, total)),
                    (Some(at), to, Some(total)) if at < total && to.is_none_or(|end| end + 1 == total) => {
                        return Answer::Now(following(f, rx, at, Some(total)))
                    }
                    _ => {}
                }
            }
            Progress::Running(_) => {}
        }
        tokio::select! {
            changed = rx.changed() => if changed.is_err() {
                return Answer::Failed("the fetch stopped".into());
            },
            _ = &mut deadline, if !deadline.is_elapsed() => {}
            _ = &mut first, if !first.is_elapsed() => {}
        }
    }
}

/// The track from byte `start` as it comes, to its end (or an error, so the player knows it broke
/// off rather than ended); with `total`, its length and range said as for a file.
fn following(
    f: Arc<Fetch>,
    rx: tokio::sync::watch::Receiver<Progress>,
    start: u64,
    total: Option<u64>,
) -> Response {
    let mime = f.mime.lock().expect("fetch mime").clone();
    let body = futures_util::stream::unfold(
        (f, rx, start as usize, false),
        |(f, mut rx, at, ended)| async move {
            if ended {
                return None;
            }
            loop {
                let chunk = f.slice(at, 256 << 10);
                if !chunk.is_empty() {
                    let next = at + chunk.len();
                    return Some((Ok::<_, std::io::Error>(chunk), (f, rx, next, false)));
                }
                let p = rx.borrow_and_update().clone();
                match p {
                    Progress::Done => {
                        let rest = f.slice(at, usize::MAX);
                        return (!rest.is_empty()).then(|| (Ok(rest), (f.clone(), rx, at, true)));
                    }
                    Progress::Failed(m) => return Some((Err(std::io::Error::other(m)), (f, rx, at, true))),
                    Progress::Running(_) => {
                        if rx.changed().await.is_err() {
                            // Ended meanwhile: one more look at the bytes, then the progress
                            let rest = f.slice(at, usize::MAX);
                            return (!rest.is_empty()).then(|| (Ok(rest), (f.clone(), rx, at, true)));
                        }
                    }
                }
            }
        },
    );
    let mut r = Response::new(Body::from_stream(body));
    if let Some(total) = total {
        r.headers_mut().insert(
            header::CONTENT_LENGTH,
            axum::http::HeaderValue::from(total - start),
        );
        if start > 0 {
            *r.status_mut() = axum::http::StatusCode::PARTIAL_CONTENT;
            if let Ok(v) = axum::http::HeaderValue::from_str(&format!("bytes {start}-{}/{total}", total - 1))
            {
                r.headers_mut().insert(header::CONTENT_RANGE, v);
            }
        }
    }
    if let Ok(v) = axum::http::HeaderValue::from_str(&mime) {
        r.headers_mut().insert(header::CONTENT_TYPE, v);
    }
    r.headers_mut().insert(
        header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    // Ranges are taken (answered once the track is whole): a player that seeks, or starts where
    // the song was (moved here, restored), asks for one instead of playing on from 0:00
    r.headers_mut().insert(
        header::ACCEPT_RANGES,
        axum::http::HeaderValue::from_static("bytes"),
    );
    r
}

#[cfg(test)]
mod tests {
    use super::*;
    use http_body_util::BodyExt;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// A fetch that takes `chunks` × 50 ms, counting how many times it was started.
    fn slow(
        key: &str,
        chunks: usize,
        starts: Arc<AtomicUsize>,
    ) -> (Arc<Fetch>, tokio::sync::watch::Receiver<Progress>) {
        let kept = KEPT.get_or_init(Default::default).clone();
        let k2 = key.to_string();
        join_or_start(
            key,
            "audio/flac",
            false,
            move |f| {
                starts.fetch_add(1, Ordering::SeqCst);
                f.set_mime("audio/mp4");
                for i in 0..chunks {
                    std::thread::sleep(std::time::Duration::from_millis(50));
                    f.push(&[i as u8; 1000]);
                }
                Ok(())
            },
            move |b, mime| kept.lock().unwrap().push((k2, b.len(), mime)),
        )
    }

    /// What `keep` got: key, bytes, media type.
    static KEPT: OnceLock<Kept> = OnceLock::new();
    type Kept = Arc<Mutex<Vec<(String, usize, String)>>>;

    #[tokio::test(flavor = "multi_thread")]
    async fn a_slow_track_is_answered_as_it_comes_before_it_is_whole() {
        WHOLE_WITHIN_MS_FOR_TESTS.store(150, Ordering::Relaxed);
        let starts = Arc::new(AtomicUsize::new(0));
        let started = std::time::Instant::now();
        let (f, rx) = slow("t/a-slow-track", 40, starts.clone());
        // A second ask (the player asking again) joins the same fetch
        let (f2, rx2) = slow("t/a-slow-track", 40, starts.clone());
        let Answer::Now(r) = answer(f, rx, &axum::http::HeaderMap::new()).await else {
            panic!("not answered as it comes");
        };
        assert!(
            started.elapsed() < std::time::Duration::from_secs(1),
            "waited for the whole track"
        );
        let body = r.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(body.len(), 40_000, "every byte, in order");
        assert!(body
            .chunks(1000)
            .enumerate()
            .all(|(i, c)| c.iter().all(|b| *b == i as u8)));
        // A range elsewhere waits for the whole track
        let mut h = axum::http::HeaderMap::new();
        h.insert(header::RANGE, "bytes=1000-".parse().unwrap());
        assert!(
            matches!(answer(f2, rx2, &h).await, Answer::Whole(b, m) if b.len() == 40_000 && m == "audio/mp4")
        );
        // Kept with its own media type before anyone heard it ended
        let kept = KEPT.get().unwrap().lock().unwrap().clone();
        assert!(
            kept.contains(&("t/a-slow-track".to_string(), 40_000, "audio/mp4".to_string())),
            "{kept:?}"
        );
        assert_eq!(starts.load(Ordering::SeqCst), 1, "one fetch for both asks");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_fast_track_is_answered_whole() {
        let starts = Arc::new(AtomicUsize::new(0));
        let (f, rx) = slow("t/a-fast-track", 1, starts);
        assert!(
            matches!(answer(f, rx, &axum::http::HeaderMap::new()).await, Answer::Whole(b, _) if b.len() == 1000)
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_known_length_lets_the_player_seek_on_the_first_play() {
        WHOLE_WITHIN_MS_FOR_TESTS.store(150, Ordering::Relaxed);
        let (f, rx) = join_or_start(
            "t/known-length",
            "audio/flac",
            false,
            |f| {
                f.set_total(Some(40_000));
                for i in 0..40u8 {
                    std::thread::sleep(std::time::Duration::from_millis(50));
                    f.push(&[i; 1000]);
                }
                Ok(())
            },
            |_, _| {},
        );
        let mut h = axum::http::HeaderMap::new();
        h.insert(header::RANGE, "bytes=5000-".parse().unwrap());
        let Answer::Now(r) = answer(f, rx, &h).await else {
            panic!("not answered as it comes");
        };
        assert_eq!(r.status(), axum::http::StatusCode::PARTIAL_CONTENT);
        assert_eq!(r.headers()[header::CONTENT_RANGE], "bytes 5000-39999/40000");
        assert_eq!(r.headers()[header::CONTENT_LENGTH], "35000");
        let body = r.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(body.len(), 35_000);
        assert_eq!(body[0], 5, "from byte 5000");
    }

    /// With the length known, the first bytes are enough to answer (no wait for more), and a range
    /// to the track's end (`bytes=N-<last>`, as Safari asks) is taken as an open one.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_known_length_is_answered_at_its_first_bytes_and_a_range_to_the_end_too() {
        let fetch = |key: &str| {
            join_or_start(
                key,
                "audio/flac",
                false,
                |f| {
                    f.set_total(Some(40_000));
                    for i in 0..40u8 {
                        std::thread::sleep(std::time::Duration::from_millis(100));
                        f.push(&[i; 1000]);
                    }
                    Ok(())
                },
                |_, _| {},
            )
        };
        // (4 s in all: longer than any wait for the whole track, the real 3 s or a test's)
        let started = std::time::Instant::now();
        let (f, rx) = fetch("t/known-first-bytes");
        let Answer::Now(r) = answer(f, rx, &axum::http::HeaderMap::new()).await else {
            panic!("not answered as it comes");
        };
        assert!(
            started.elapsed() < std::time::Duration::from_millis(1500),
            "{:?}",
            started.elapsed()
        );
        assert_eq!(r.headers()[header::CONTENT_LENGTH], "40000");
        let (f, rx) = fetch("t/known-range-to-end");
        let mut h = axum::http::HeaderMap::new();
        h.insert(header::RANGE, "bytes=1000-39999".parse().unwrap());
        let Answer::Now(r) = answer(f, rx, &h).await else {
            panic!("a range to the end not answered as it comes");
        };
        assert_eq!(r.status(), axum::http::StatusCode::PARTIAL_CONTENT);
        assert_eq!(r.headers()[header::CONTENT_RANGE], "bytes 1000-39999/40000");
        let body = r.into_body().collect().await.unwrap().to_bytes();
        assert_eq!((body.len(), body[0]), (39_000, 1));
    }
}
