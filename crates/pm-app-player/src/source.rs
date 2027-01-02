//! The zone's queue items are the page's URLs: each opens through [`RangeReader`] and decodes
//! with pm-audio (FLAC, ALAC, WAV, AIFF, MP3, AAC/MP4, Ogg Vorbis); the chain to the output is
//! planned as the node plans it for the phone's zone ([`pm_audio::Plan::negotiate_for`] against
//! what the output takes for that source). What can't be decoded here (a playlist, HLS or DASH,
//! DRM, another codec) is refused when it is opened, so the page plays it itself.

use crate::range::{wake_zone_opens, Cancel, OpenMeta, RangeReader};
use pm_audio::{PipelineConfig, Plan};
use pm_model::{AudioBlock, AudioFormat, OutputCaps};
use pm_zones::{FrameSource, OutputId, Processor, QueueItem, SourceError, SourceFactory, StreamInfo};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, Weak};
use std::time::{Duration, Instant};

/// What a refusal's message starts with: the URL opened, but it is something the app can't play
/// itself (a playlist, a web page, a codec it doesn't decode). Anything else (the node busy, the
/// network gone) may pass, and the page tries again as with `<audio>`.
pub const CANT_PLAY_HERE: &str = "the app can't play this itself: ";

/// Whether an open's error is a refusal ([`CANT_PLAY_HERE`]).
pub fn is_refusal(message: &str) -> bool {
    message.contains(CANT_PLAY_HERE)
}

/// The container behind a content type, for symphonia's probe; `Err` for what is never audio
/// it can decode (a playlist or a web page).
pub fn ext_for(content_type: &str, url: &str) -> Result<Option<&'static str>, String> {
    let ct = content_type.to_ascii_lowercase();
    let by_type = match ct.as_str() {
        "audio/flac" | "audio/x-flac" => Some("flac"),
        "audio/mp4" | "audio/x-m4a" | "audio/m4a" | "audio/aac" | "audio/aacp" | "video/mp4" => Some("m4a"),
        "audio/mpeg" | "audio/mp3" => Some("mp3"),
        "audio/ogg" | "application/ogg" | "audio/vorbis" => Some("ogg"),
        "audio/wav" | "audio/x-wav" | "audio/wave" | "audio/vnd.wave" => Some("wav"),
        "audio/aiff" | "audio/x-aiff" => Some("aiff"),
        "application/vnd.apple.mpegurl"
        | "application/x-mpegurl"
        | "audio/mpegurl"
        | "audio/x-mpegurl"
        | "application/dash+xml"
        | "audio/x-scpls" => {
            return Err(format!("{ct} is a playlist, not one file"));
        }
        t if t.starts_with("text/") || t == "application/json" => {
            return Err(format!("the node sent {t} instead of audio"));
        }
        _ => None,
    };
    if by_type.is_some() {
        return Ok(by_type);
    }
    let path = url.split(['?', '#']).next().unwrap_or("");
    let ext = path
        .rsplit('/')
        .next()
        .and_then(|f| f.rsplit_once('.'))
        .map(|(_, e)| e.to_ascii_lowercase());
    Ok(match ext.as_deref() {
        Some("flac") => Some("flac"),
        Some("m4a" | "mp4" | "alac" | "aac") => Some("m4a"),
        Some("mp3") => Some("mp3"),
        Some("ogg" | "oga") => Some("ogg"),
        Some("wav" | "wave") => Some("wav"),
        Some("aif" | "aiff") => Some("aiff"),
        Some("m3u" | "m3u8" | "pls" | "mpd") => return Err("a playlist, not one file".into()),
        _ => None,
    })
}

/// One decoded URL.
pub struct UrlSource {
    inner: pm_audio::play::Source,
    info: StreamInfo,
    client: reqwest::Client,
    url: String,
    /// Whose ask it was: a seek's is the same (and ends with it).
    meta: OpenMeta,
    /// The server takes ranges and says the length. A song still on its way to the phone or the
    /// node has none yet: a seek then opens it again (see [`Self::seek_ms`]).
    seekable: bool,
    /// Frames still to leave out, after a seek in a stream read from its start.
    skip: u64,
    /// The frame the next block of `inner` that is given starts at.
    at: u64,
    /// The stream being opened again for a seek; `inner` stays as it was until it is there.
    seeking: Option<Seeking>,
    /// A seek in `inner` broke off half way: its reader is somewhere else than `at`, and only the
    /// stream opened again there goes on.
    lost: bool,
    /// How often the stream broke off on the way to `at`: once, it is asked for again.
    broke: u8,
    /// Keeps the reader of `inner` going, when a seek opened it (see [`Seeking::wanted`]).
    _wanted: Option<Arc<()>>,
}

/// A seek's stream on its way.
struct Seeking {
    answer: mpsc::Receiver<Result<Reopened, String>>,
    /// The place it was asked for, in ms.
    to: u64,
    /// No seek of the listener's: back to where the song was, after one that lost its place.
    back: bool,
    /// Let go (another seek, a stop), the stream's reader stops at its next read.
    wanted: Arc<()>,
}

/// The stream opened again, at the place a seek asked for once `skip` frames are left out.
struct Reopened {
    inner: pm_audio::play::Source,
    seekable: bool,
    skip: u64,
    at: u64,
}

/// How long one [`UrlSource::next_block`] waits for a seek under way, or goes on leaving out
/// blocks: then the zone looks for a stop, a pause or another seek.
const ONE_TURN: Duration = Duration::from_millis(50);

/// How much shorter than the place asked for a stream opened again may be: a drag to the end of a
/// song whose length is stated a little long still ends it.
const SHORTER_BY_MS: u64 = 5_000;

/// `ms` in frames of `format`.
fn frames_at(format: AudioFormat, ms: u64) -> u64 {
    ms.saturating_mul(u64::from(format.frames_per_second())) / 1000
}

/// Ask for `url` and probe it: the decoder, its length in bytes, and whether it seeks.
fn open_stream(
    client: &reqwest::Client,
    url: &str,
    wanted: Option<Weak<()>>,
    meta: OpenMeta,
) -> Result<(pm_audio::play::Source, Option<u64>, bool), String> {
    let reader = RangeReader::open_with(client, url, meta)?.while_wanted(wanted);
    let ext = ext_for(reader.content_type(), url).map_err(|why| format!("{CANT_PLAY_HERE}{why}"))?;
    let bytes = reader.len();
    let seekable = symphonia::core::io::MediaSource::is_seekable(&reader);
    let inner = pm_audio::play::Source::from_media_source(Box::new(reader), ext, "the stream").map_err(
        |e| match e {
            // The link broke while the start was read: no refusal, it may pass
            pm_audio::AudioError::Io(io) if io.kind() != std::io::ErrorKind::UnexpectedEof => {
                format!("the stream broke off: {io}")
            }
            e => format!("{CANT_PLAY_HERE}{e}"),
        },
    )?;
    Ok((inner, bytes, seekable))
}

impl UrlSource {
    /// `at` in ms.
    fn place(&self) -> u64 {
        self.at * 1000 / u64::from(self.inner.format().frames_per_second().max(1))
    }

    /// Open the URL again for a seek to `ms`, on a thread of its own: the server may take seconds
    /// to answer for a song on its way, and one that doesn't say its length is read part by part
    /// up to `ms`.
    fn reopen_at(&mut self, ms: u64) -> Result<(), SourceError> {
        self.seeking = None;
        let no_length = self.inner.duration_ms().is_none();
        let (client, url, format) = (self.client.clone(), self.url.clone(), self.inner.format());
        let (tx, answer) = mpsc::channel();
        let wanted = Arc::new(());
        let weak = Arc::downgrade(&wanted);
        let meta = self.meta.clone();
        std::thread::Builder::new()
            .name("app-seek".into())
            .spawn(move || {
                let opened =
                    open_stream(&client, &url, Some(weak), meta).and_then(|(mut inner, _, seekable)| {
                        if inner.format() != format {
                            return Err("the stream changed its format".into());
                        }
                        // (a preview in the song's place: a seek past its end would end the song)
                        let short = |d: u64| no_length && d.saturating_add(SHORTER_BY_MS) < ms;
                        if inner.duration_ms().is_some_and(short) {
                            return Err("the stream is a shorter one now".into());
                        }
                        let at = frames_at(format, ms);
                        if seekable {
                            inner.seek_ms(ms).map_err(|e| e.to_string())?;
                        }
                        Ok(Reopened {
                            inner,
                            seekable,
                            skip: if seekable { 0 } else { at },
                            at,
                        })
                    });
                // (nobody there: another seek or a stop came first)
                let _ = tx.send(opened);
            })
            .map_err(|e| SourceError::Seek(e.to_string()))?;
        self.seeking = Some(Seeking {
            answer,
            to: ms,
            back: false,
            wanted,
        });
        Ok(())
    }

    /// Open the URL again at `ms`, where the song was: a seek in `inner` broke off half way.
    fn go_back(&mut self, ms: u64) -> Result<(), SourceError> {
        self.lost = true;
        self.reopen_at(ms)?;
        if let Some(s) = self.seeking.as_mut() {
            s.back = true;
        }
        Ok(())
    }
}

impl FrameSource for UrlSource {
    fn format(&self) -> AudioFormat {
        self.inner.format()
    }
    fn duration_ms(&self) -> Option<u64> {
        self.inner.duration_ms()
    }
    /// Takes one turn of waiting for a seek or of leaving out blocks (an empty block then), so the
    /// zone keeps answering stop, pause and next meanwhile.
    fn next_block(&mut self) -> Result<Option<AudioBlock>, SourceError> {
        let turn = Instant::now();
        if let Some(seeking) = self.seeking.take() {
            let got = match seeking.answer.recv_timeout(ONE_TURN) {
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    self.seeking = Some(seeking);
                    return Ok(Some(AudioBlock::pcm_i32(self.inner.format(), Vec::new())));
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    Err("the app's decoder stopped on this stream".to_string())
                }
                Ok(got) => got,
            };
            match got {
                Ok(new) => {
                    self.inner = new.inner;
                    self.seekable = new.seekable;
                    self.skip = new.skip;
                    self.at = new.at;
                    self.lost = false;
                    self._wanted = Some(seeking.wanted);
                }
                // Not there again either: the stream broke off here
                Err(why) if seeking.back => return Err(SourceError::Decode(why)),
                // (`inner` goes on: from where it is, or to an earlier seek's place)
                Err(why) => {
                    if crate::engine::is_playing_elsewhere(&why) {
                        return Err(SourceError::Stopped {
                            uri: "the stream".into(),
                            reason: why,
                        });
                    }
                    if self.lost {
                        self.go_back(self.place())?;
                    }
                    return Err(SourceError::Seek(why));
                }
            }
        }
        loop {
            let mut b = match FrameSource::next_block(&mut self.inner) {
                Ok(Some(b)) => b,
                Ok(None) => return Ok(None),
                // Broke off on the way there: asked for once more, then the seek has failed (and
                // the next read says the break)
                Err(e) if self.skip > 0 && self.broke < 2 => {
                    self.broke += 1;
                    if self.broke == 2 {
                        return Err(SourceError::Seek(e.to_string()));
                    }
                    tracing::info!("the stream broke off while it was read up to a seek's place: {e}");
                    self.reopen_at(self.place())?;
                    return Ok(Some(AudioBlock::pcm_i32(self.inner.format(), Vec::new())));
                }
                Err(e) => return Err(e),
            };
            if self.skip > 0 {
                let n = self.skip.min(b.frames() as u64);
                b.drop_front(n as usize);
                self.skip -= n;
                if b.is_empty() && turn.elapsed() < ONE_TURN {
                    continue;
                }
            }
            self.at += b.frames() as u64;
            return Ok(Some(b));
        }
    }
    /// In a stream without ranges the URL is asked for again: whole by now, it seeks like a file;
    /// else it is read from its start up to `ms`. The server is this app or the node, which
    /// answers for a TIDAL or Qobuz song on its way from the same download. Ahead in a stream that
    /// doesn't say its length likewise: every part up to `ms` is looked up.
    fn seek_ms(&mut self, ms: u64) -> Result<(), SourceError> {
        let at = frames_at(self.format(), ms);
        self.broke = 0;
        if !self.seekable || (self.inner.duration_ms().is_none() && at > self.at) {
            return self.reopen_at(ms);
        }
        self.seeking = None;
        if let Err(e) = self.inner.seek_ms(ms) {
            // (the reader looks for the place by reading: a read that failed left it anywhere)
            if self.lost || matches!(e, pm_audio::AudioError::Io(_)) {
                self.go_back(self.place())?;
            }
            return Err(SourceError::Seek(e.to_string()));
        }
        self.lost = false;
        self.skip = 0;
        self.at = at;
        Ok(())
    }
    /// A stream without ranges goes on from what is read of it: asked for again, it would be read
    /// from its start for the moment the output held at the pause.
    fn resume_ms(&mut self, ms: u64) -> Result<u64, SourceError> {
        if let Some(Seeking { to, back, .. }) = &self.seeking {
            if !back || ms >= *to {
                return Ok(*to);
            }
            // (on the way back anyway: to what was heard last)
            return self.go_back(ms).map(|()| ms);
        }
        if !self.seekable && frames_at(self.format(), ms) <= self.at {
            return Ok(self.place());
        }
        self.seek_ms(ms).map(|()| ms)
    }
    fn place_ms(&self) -> Option<u64> {
        Some(self.place())
    }
    fn seeking(&self) -> bool {
        self.seeking.is_some()
    }
    fn finalize(&mut self) -> Option<bool> {
        FrameSource::finalize(&mut self.inner)
    }
    fn lossy_source(&self) -> bool {
        self.inner.is_lossy()
    }
    fn stream_info(&self) -> Option<StreamInfo> {
        Some(self.info.clone())
    }
}

/// A number that is another at each start (std's hash keys are random).
fn random() -> u64 {
    use std::hash::{BuildHasher, Hasher};
    std::hash::RandomState::new().build_hasher().finish()
}

/// Opens URLs (or files kept on this device, see [`UrlSources::set_local`]) and plans them.
pub struct UrlSources {
    client: reqwest::Client,
    /// This player, to the node and the phone; another at each start of the app.
    player_id: String,
    /// The number of the last song chosen that is the zone's now ([`Self::chosen`]).
    choice: AtomicU64,
    cfg: PipelineConfig,
    /// Opened ahead by the page's call (its first bytes checked), taken by the zone's open.
    ready: Mutex<HashMap<String, Box<dyn FrameSource>>>,
    /// A copy of the URL's file on this device, when there is one.
    local: Mutex<Option<LocalCopy>>,
    /// Files kept on this device, and URLs last opened from them.
    from_device: Mutex<std::collections::VecDeque<String>>,
    /// Ends streams opened by the zone itself (`open_url`) when a new choice starts or stops.
    zone_cancel: Mutex<Cancel>,
}

/// Where a URL's file is kept on this device, if anywhere.
pub type LocalCopy = Box<dyn Fn(&str) -> Option<std::path::PathBuf> + Send + Sync>;

impl Default for UrlSources {
    fn default() -> Self {
        Self::new()
    }
}

impl UrlSources {
    pub fn new() -> Self {
        static NEXT_ID: AtomicU64 = AtomicU64::new(1);
        static WAKE: std::sync::Once = std::sync::Once::new();
        WAKE.call_once(|| pm_zones::on_open_cancel(wake_zone_opens));
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            // Each read of the body (read_timeout times every read, not the whole song)
            .read_timeout(Duration::from_secs(30))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        Self {
            client,
            player_id: format!("app-{:016x}-{id}", random()),
            choice: AtomicU64::new(0),
            // What the node does for a zone without DSP: plays the source as it is where the
            // output takes it, else converts (and the path says so)
            cfg: PipelineConfig::default(),
            ready: Mutex::default(),
            local: Mutex::default(),
            from_device: Mutex::default(),
            zone_cancel: Mutex::new(Cancel::new()),
        }
    }

    /// End any stream the zone opened itself (for example a handed-ahead track that stalled on read)
    /// so a new choice never waits behind a 30 s read timeout.
    pub(crate) fn cancel_zone_opens(&self) {
        let prev = {
            let mut g = self.zone_cancel.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::replace(&mut *g, Cancel::new())
        };
        prev.cancel();
    }

    /// Files kept on this device play from there instead of the network.
    pub fn set_local(&self, f: Option<LocalCopy>) {
        *self.local.lock().unwrap_or_else(|e| e.into_inner()) = f;
    }

    /// The file kept on this device for `url`, if any.
    pub fn local_copy(&self, url: &str) -> Option<std::path::PathBuf> {
        self.local
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .and_then(|f| f(url))
    }

    fn mark(&self, url: &str, here: bool) {
        let mut m = self.from_device.lock().unwrap_or_else(|e| e.into_inner());
        m.retain(|u| u != url);
        // (only the songs of now matter: what plays, what comes next, one before)
        if here {
            m.push_back(url.to_string());
            while m.len() > 3 {
                m.pop_front();
            }
        }
    }

    /// Whether `url` last opened from the copy on this device.
    pub fn from_device(&self, url: &str) -> bool {
        self.from_device
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .any(|u| u == url)
    }

    /// Song choice `n` opened and is the zone's now: what the zone opens by itself from here on (the
    /// next song) belongs to it. Until then the zone's own opens belong to the choice before, so
    /// they never come before the one still opening.
    pub(crate) fn chosen(&self, n: u64) {
        self.choice.store(n, Ordering::SeqCst);
    }

    /// Open and probe `url` now; `Err` says why it can't play here (the page then plays it).
    pub fn open_url(&self, url: &str) -> Result<Box<dyn FrameSource>, String> {
        let cancel = self.zone_cancel.lock().unwrap_or_else(|e| e.into_inner()).clone();
        self.open_url_with(url, Some(cancel), None)
    }

    pub(crate) fn open_url_with(
        &self,
        url: &str,
        cancel: Option<Cancel>,
        seq: Option<u64>,
    ) -> Result<Box<dyn FrameSource>, String> {
        if let Some(path) = self.local_copy(url) {
            match pm_audio::zone::FileSource::open(&path) {
                Ok(f) => {
                    // The library's file, as the node sent it: only where it plays from differs
                    let info = FrameSource::stream_info(&f).unwrap_or_default();
                    self.mark(url, true);
                    return Ok(Box::new(Kept { inner: f, info }));
                }
                Err(e) => {
                    tracing::warn!(path = %path.display(), "the copy on this device: {e}; from the network")
                }
            }
        }
        self.mark(url, false);
        let choice = Some(self.choice.load(Ordering::SeqCst)).filter(|n| *n > 0);
        let meta = OpenMeta {
            player: Some(self.player_id.clone()),
            seq: seq.or(choice),
            cancel,
        };
        let (inner, bytes, seekable) = open_stream(&self.client, url, None, meta.clone())?;
        let mut info = inner.stream_info();
        if inner.is_lossy() {
            info.bitrate_kbps = match (bytes, inner.duration_ms()) {
                (Some(b), Some(ms)) if ms > 0 => Some((b * 8 / ms) as u32),
                _ => None,
            };
        }
        Ok(Box::new(UrlSource {
            inner,
            info,
            client: self.client.clone(),
            url: url.to_string(),
            meta,
            seekable,
            skip: 0,
            at: 0,
            seeking: None,
            lost: false,
            broke: 0,
            _wanted: None,
        }))
    }

    /// Keep `source` (opened for `url`) for the zone's open of the same URL, in place of any
    /// other kept one.
    pub fn ready(&self, url: &str, source: Box<dyn FrameSource>) {
        let mut ready = self.ready.lock().unwrap_or_else(|e| e.into_inner());
        ready.clear();
        ready.insert(url.to_string(), source);
    }
}

/// A file kept on this device, labelled as such.
struct Kept {
    inner: pm_audio::zone::FileSource,
    info: StreamInfo,
}

impl FrameSource for Kept {
    fn format(&self) -> AudioFormat {
        self.inner.format()
    }
    fn duration_ms(&self) -> Option<u64> {
        self.inner.duration_ms()
    }
    fn next_block(&mut self) -> Result<Option<AudioBlock>, SourceError> {
        self.inner.next_block()
    }
    fn seek_ms(&mut self, ms: u64) -> Result<(), SourceError> {
        self.inner.seek_ms(ms)
    }
    fn finalize(&mut self) -> Option<bool> {
        self.inner.finalize()
    }
    fn lossy_source(&self) -> bool {
        self.inner.lossy_source()
    }
    fn stream_info(&self) -> Option<StreamInfo> {
        Some(self.info.clone())
    }
}

impl SourceFactory for UrlSources {
    fn open(&self, item: &QueueItem) -> Result<Box<dyn FrameSource>, SourceError> {
        let ready = self
            .ready
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&item.uri);
        match ready {
            Some(s) => Ok(s),
            None => self.open_url(&item.uri).map_err(|reason| {
                if crate::engine::is_playing_elsewhere(&reason) {
                    SourceError::Stopped {
                        uri: "the stream".into(),
                        reason,
                    }
                } else {
                    SourceError::Open {
                        uri: "the stream".into(),
                        reason,
                    }
                }
            }),
        }
    }

    fn plan(
        &self,
        src: &dyn FrameSource,
        caps: &OutputCaps,
        _output: &OutputId,
    ) -> Result<Box<dyn Processor>, SourceError> {
        let source = src.format();
        let mut plan = Plan::negotiate_for(source, caps, &self.cfg, src.replay_gain()).map_err(|e| {
            SourceError::Negotiate {
                format: source,
                reason: e.to_string(),
            }
        })?;
        if src.lossy_source() {
            plan.mark_lossy_source();
        }
        Ok(Box::new(plan))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_types_and_names_pick_the_container_and_refuse_playlists() {
        assert_eq!(ext_for("audio/flac", "/x"), Ok(Some("flac")));
        assert_eq!(
            ext_for("audio/mp4", "/v1/sources/tidal/stream/1"),
            Ok(Some("m4a"))
        );
        assert_eq!(
            ext_for("application/octet-stream", "/a/b.FLAC?token=x"),
            Ok(Some("flac"))
        );
        assert_eq!(ext_for("", "/v1/library/tracks/3/file"), Ok(None));
        assert!(ext_for("application/vnd.apple.mpegurl", "/x").is_err());
        assert!(ext_for("application/dash+xml", "/x").is_err());
        assert!(ext_for("", "/live/radio.m3u8").is_err());
        let html = ext_for("text/html", "/x").unwrap_err();
        assert!(html.contains("text/html instead of audio"), "{html}");
    }

    #[test]
    fn playing_elsewhere_409_returns_source_error_stopped() {
        use std::io::{Read, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1/sources/tidal/stream/1", l.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut b = [0u8; 1024];
            let _ = s.read(&mut b);
            let body = r#"{"error":"TIDAL is playing on another device with this account"}"#;
            let hdr = format!(
                "HTTP/1.1 409 Conflict\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = s.write_all(hdr.as_bytes());
        });
        let err = UrlSources::new()
            .open(&QueueItem::new(&url))
            .err()
            .expect("409 must fail");
        assert!(err.stops_playback(), "expected stops_playback, got {err:?}");
        assert_eq!(
            err.stop_reason(),
            "TIDAL is playing on another device with this account"
        );
    }
}
