//! Zone engine behaviour with synthetic sources: gapless joins, format
//! changes, skipping, pause/seek positions, transport commands.
//!
//! Sources are gated: `next_block` waits for a permit, so a test controls
//! exactly how many blocks the engine has produced before it sends a
//! command. Samples carry their frame index, so the recorded output shows
//! every seek and repeat.

use pm_model::{AudioBlock, AudioFormat, OutputCaps, PathStage, Quality, SignalPath, Volume};
use pm_zones::outputs::NullOutput;
use pm_zones::{
    AudioSink, BufferLevel, FrameSource, Insert, Output, OutputId, Processor, QueueItem, Repeat, SinkError,
    SourceError, SourceFactory, Transport, Zone, ZoneEvent, ZoneId, Zones,
};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;

const BLOCK: u64 = 100;
const RATE: u32 = 10_000; // 100 frames = 10 ms

#[derive(Default)]
struct Gate {
    permits: Mutex<u64>,
    cv: Condvar,
    /// Engine threads currently blocked in `take`.
    waiting: AtomicU64,
    /// Calls of `take` so far (for `hang`: opens of `hang:` items).
    taken: AtomicU64,
    /// Threads that ran an open and have exited (see [`OpenThreadEnd`]). For `hang`: a `hang:` one.
    ended: AtomicU64,
    /// Every open so far that a zone's thread for it ran: its uri, and the flag set once the zone
    /// gives it up.
    opens: Mutex<Vec<(String, Arc<AtomicBool>)>>,
    /// For `hang`: the flag of the first open of a `turn-` item (its account's turn to download),
    /// which ends once it is given up. A `slowagain-turn-` item opens again only after that.
    given_up: Mutex<Option<Arc<AtomicBool>>>,
}

/// Counts a thread that ran an open once it has exited. Thread-local destructors run
/// after the thread's closure has returned, so by then the zone's own end-of-open bookkeeping on
/// that thread (its "still running" flag) is done: a test that waits for `ended` knows the zone
/// sees the open as finished, with no timing involved.
struct OpenThreadEnd(Arc<Gate>);

impl Drop for OpenThreadEnd {
    fn drop(&mut self) {
        self.0.ended.fetch_add(1, Ordering::SeqCst);
    }
}

thread_local! {
    static OPEN_THREAD_END: std::cell::RefCell<Vec<OpenThreadEnd>> =
        const { std::cell::RefCell::new(Vec::new()) };
}

impl Gate {
    fn allow(&self, n: u64) {
        *self.permits.lock().unwrap() += n;
        self.cv.notify_all();
    }

    fn take(&self) {
        let mut p = self.permits.lock().unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        self.taken.fetch_add(1, Ordering::SeqCst);
        self.waiting.fetch_add(1, Ordering::SeqCst);
        while *p == 0 {
            let left = deadline.saturating_duration_since(Instant::now());
            assert!(!left.is_zero(), "gate starved: the test forgot a permit");
            p = self.cv.wait_timeout(p, left).unwrap().0;
        }
        self.waiting.fetch_sub(1, Ordering::SeqCst);
        *p -= 1;
    }

    /// Wait until the engine is blocked inside `next_block`, so that a command
    /// sent now is handled right after the next permitted block lands.
    async fn blocked(&self) {
        wait_for(|| self.waiting.load(Ordering::SeqCst) == 1).await;
    }
}

struct PatternSource {
    fmt: AudioFormat,
    total: u64,
    pos: u64,
    gate: Arc<Gate>,
    /// An in-stream title announced after the second block (radio).
    title: Option<String>,
    /// Streams MP3 (a uri ending in `.mp3`), else FLAC.
    mp3: bool,
    /// How a seek goes (from the uri): `brokenseek` takes it and then fails to read (TIDAL's
    /// segmented streams before TASK-seek-segmented-streams-1104), `noseek` refuses it (radio).
    /// `later-` before either: it says so only after a few empty blocks (a stream asked for again).
    seek: SeekKind,
    /// A broken seek happened: the next read fails.
    broken: bool,
    /// Empty blocks given before a broken seek's read fails.
    empties: u8,
    later: bool,
    /// Counted in [`FLAKY_LIVE`] while it exists (a `flaky-` item).
    flaky: bool,
}

/// `flaky-` sources alive now, opens of `flaky-b` so far, and how many `flaky-` sources were
/// alive when it opened the second time (a first open of it fails: a stream that waited too
/// long, ahead of its turn, for the one before it to download).
static FLAKY_LIVE: AtomicU64 = AtomicU64::new(0);
static FLAKY_B_OPENS: AtomicU64 = AtomicU64::new(0);
static FLAKY_LIVE_AT_REOPEN: AtomicU64 = AtomicU64::new(u64::MAX);

impl Drop for PatternSource {
    fn drop(&mut self) {
        if self.flaky {
            FLAKY_LIVE.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum SeekKind {
    Works,
    Broken,
    Refused,
}

impl FrameSource for PatternSource {
    fn format(&self) -> AudioFormat {
        self.fmt
    }

    fn duration_ms(&self) -> Option<u64> {
        Some(self.total * 1000 / self.fmt.rate_hz as u64)
    }

    fn next_block(&mut self) -> Result<Option<AudioBlock>, SourceError> {
        if self.empties > 0 {
            self.empties -= 1;
            return Ok(Some(AudioBlock::pcm_i32(self.fmt, Vec::new())));
        }
        if self.broken && self.seek == SeekKind::Refused {
            // (it is still where it was)
            self.broken = false;
            return Err(SourceError::Seek("no answer".into()));
        }
        if self.broken {
            return Err(SourceError::Decode(
                "isomp4: out-of-bounds seek for a non-seekable stream".into(),
            ));
        }
        if self.pos >= self.total {
            return Ok(None);
        }
        self.gate.take();
        let n = BLOCK.min(self.total - self.pos);
        let ch = self.fmt.channels as u64;
        let samples = (self.pos..self.pos + n)
            .flat_map(|f| (0..ch).map(move |_| f as i32))
            .collect();
        self.pos += n;
        Ok(Some(AudioBlock::pcm_i32(self.fmt, samples)))
    }

    fn seek_ms(&mut self, ms: u64) -> Result<(), SourceError> {
        self.empties = if self.later { 3 } else { 0 };
        match self.seek {
            SeekKind::Works => {}
            SeekKind::Refused if self.later => {
                self.broken = true;
                return Ok(());
            }
            SeekKind::Broken => {
                self.broken = true;
                return Ok(());
            }
            SeekKind::Refused => return Err(SourceError::Seek("a live stream".into())),
        }
        self.pos = (ms * self.fmt.rate_hz as u64 / 1000).min(self.total);
        Ok(())
    }

    fn finalize(&mut self) -> Option<bool> {
        Some(true)
    }

    fn stream_info(&self) -> Option<pm_zones::StreamInfo> {
        Some(pm_zones::StreamInfo {
            codec: if self.mp3 { "MP3" } else { "FLAC" }.into(),
            lossless: !self.mp3,
            bitrate_kbps: self.mp3.then_some(320),
            ..Default::default()
        })
    }
    fn stream_title(&mut self) -> Option<String> {
        if self.pos >= 2 * BLOCK {
            return self.title.take();
        }
        None
    }
}

/// A stream that keeps count of its place (a `placed-` item). A seek takes a few empty blocks to
/// get there; one to 90 ms or later is refused at once, and ends the one under way. After a pause
/// it goes back to what was heard last if it can (`ranges`), else on from its next block; with
/// `slow` in its name its server answers that only once the test lets it (`hang`).
struct PlacedSource {
    fmt: AudioFormat,
    total: u64,
    pos: u64,
    gate: Arc<Gate>,
    ranges: bool,
    under_way: Option<(u64, u8)>,
    slow: Option<Arc<Gate>>,
}

impl PlacedSource {
    fn per_ms(&self) -> u64 {
        u64::from(self.fmt.rate_hz) / 1000
    }
}

impl FrameSource for PlacedSource {
    fn format(&self) -> AudioFormat {
        self.fmt
    }
    fn duration_ms(&self) -> Option<u64> {
        None
    }
    fn next_block(&mut self) -> Result<Option<AudioBlock>, SourceError> {
        if let Some((ms, turns)) = self.under_way.take() {
            if turns == 0 {
                self.pos = ms * self.per_ms();
            } else {
                self.under_way = Some((ms, turns - 1));
                return Ok(Some(AudioBlock::pcm_i32(self.fmt, Vec::new())));
            }
        }
        if self.pos >= self.total {
            return Ok(None);
        }
        self.gate.take();
        let from = self.pos;
        self.pos = (from + BLOCK).min(self.total);
        Ok(Some(AudioBlock::pcm_i32(self.fmt, frames(from, self.pos))))
    }
    fn seek_ms(&mut self, ms: u64) -> Result<(), SourceError> {
        self.under_way = None;
        if ms >= 90 {
            return Err(SourceError::Seek("not there".into()));
        }
        self.under_way = Some((ms, 3));
        Ok(())
    }
    fn resume_ms(&mut self, ms: u64) -> Result<u64, SourceError> {
        if let Some((to, _)) = self.under_way {
            return Ok(to);
        }
        if let Some(server) = &self.slow {
            server.take();
        }
        if self.ranges {
            self.pos = ms * self.per_ms();
        }
        Ok(self.pos / self.per_ms())
    }
    fn place_ms(&self) -> Option<u64> {
        Some(self.pos / self.per_ms())
    }
    fn seeking(&self) -> bool {
        self.under_way.is_some()
    }
}

struct Identity(AudioFormat, SignalPath);

impl Processor for Identity {
    fn source_format(&self) -> AudioFormat {
        self.0
    }
    fn output_format(&self) -> AudioFormat {
        self.0
    }
    fn signal_path(&self) -> &SignalPath {
        &self.1
    }
    fn process(&mut self, block: AudioBlock) -> Result<AudioBlock, SourceError> {
        Ok(block)
    }
}

struct Factory {
    tracks: BTreeMap<String, (AudioFormat, u64)>,
    gate: Arc<Gate>,
    /// Opens of `hang:` items wait for a permit here (a stream slow to answer), then fail. So do
    /// those of a `slowagain-` item once it has played; they fail only with `gone` in its name.
    hang: Arc<Gate>,
}

impl SourceFactory for Factory {
    fn open(&self, item: &QueueItem) -> Result<Box<dyn FrameSource>, SourceError> {
        if let Some((flag, _)) = pm_zones::open_context() {
            self.gate.opens.lock().unwrap().push((item.uri.clone(), flag));
            OPEN_THREAD_END.with(|t| t.borrow_mut().push(OpenThreadEnd(self.gate.clone())));
        }
        if item.uri.starts_with("hang:") {
            OPEN_THREAD_END.with(|t| t.borrow_mut().push(OpenThreadEnd(self.hang.clone())));
            self.hang.take();
            return Err(SourceError::Open {
                uri: item.uri.clone(),
                reason: "no answer".into(),
            });
        }
        if item.uri.starts_with("turn-") {
            let (flag, _) = pm_zones::open_context().expect("an open of the zone's");
            let first = self.hang.given_up.lock().unwrap().replace(flag.clone()).is_none();
            // (not for good: a zone that never gives it up fails the test, not hangs it)
            let since = Instant::now();
            while first && !flag.load(Ordering::SeqCst) && since.elapsed() < Duration::from_secs(5) {
                std::thread::sleep(Duration::from_millis(1));
            }
        }
        if item.uri.starts_with("slowagain-turn-") {
            let waits = self.hang.given_up.lock().unwrap().clone();
            if waits.is_some_and(|flag| !flag.load(Ordering::SeqCst)) {
                return Err(SourceError::Open {
                    uri: item.uri.clone(),
                    reason: "the next track has the turn".into(),
                });
            }
        } else if item.uri.starts_with("slowagain-") && self.gate.taken.load(Ordering::SeqCst) > 0 {
            self.hang.take();
            if item.uri.contains("gone") {
                return Err(SourceError::Open {
                    uri: item.uri.clone(),
                    reason: "no answer".into(),
                });
            }
        }
        if item.uri == "flaky-b" {
            match FLAKY_B_OPENS.fetch_add(1, Ordering::SeqCst) {
                0 => {
                    return Err(SourceError::Open {
                        uri: item.uri.clone(),
                        reason: "waited too long for the song before it".into(),
                    })
                }
                _ => FLAKY_LIVE_AT_REOPEN.store(FLAKY_LIVE.load(Ordering::SeqCst), Ordering::SeqCst),
            }
        }
        let flaky = item.uri.starts_with("flaky-");
        if flaky {
            FLAKY_LIVE.fetch_add(1, Ordering::SeqCst);
        }
        let (fmt, total) = self.tracks.get(&item.uri).ok_or_else(|| SourceError::Open {
            uri: item.uri.clone(),
            reason: "no such track".into(),
        })?;
        if item.uri.starts_with("placed-") {
            return Ok(Box::new(PlacedSource {
                fmt: *fmt,
                total: *total,
                pos: 0,
                gate: self.gate.clone(),
                ranges: item.uri.contains("ranges"),
                under_way: None,
                slow: item.uri.contains("slow").then(|| self.hang.clone()),
            }));
        }
        Ok(Box::new(PatternSource {
            fmt: *fmt,
            total: *total,
            pos: 0,
            gate: self.gate.clone(),
            title: item.uri.contains("icy").then(|| "Nils Frahm - Says".to_string()),
            mp3: item.uri.ends_with(".mp3"),
            seek: if item.uri.contains("brokenseek") {
                SeekKind::Broken
            } else if item.uri.contains("noseek") {
                SeekKind::Refused
            } else {
                SeekKind::Works
            },
            // (`baddecode`: opens, and its first block does not decode)
            broken: item.uri.contains("baddecode"),
            empties: 0,
            later: item.uri.contains("later-"),
            flaky,
        }))
    }

    fn plan(
        &self,
        src: &dyn FrameSource,
        caps: &OutputCaps,
        _output: &OutputId,
    ) -> Result<Box<dyn Processor>, SourceError> {
        let source = src.format();
        if !caps.accepts(&source) {
            return Err(SourceError::Negotiate {
                format: source,
                reason: "not accepted".into(),
            });
        }
        let path = SignalPath {
            stages: vec![PathStage {
                name: "decode".into(),
                in_format: source,
                out_format: source,
                quality: Quality::BitPerfect,
                note: None,
            }],
        };
        Ok(Box::new(Identity(source, path)))
    }
}

/// Records every sample written, counts opens/flushes/drains.
#[derive(Default)]
struct Recorder {
    samples: Mutex<Vec<i32>>,
    opens: Mutex<u64>,
    flushes: Mutex<u64>,
    drains: Mutex<u64>,
    /// The sink pauses its device itself (UPnP, BluOS) instead of discarding its queue.
    device_pause: std::sync::atomic::AtomicBool,
    /// The next resume fails (the device dropped the stream during the pause).
    fail_resume: std::sync::atomic::AtomicBool,
    pauses: Mutex<u64>,
    resumes: Mutex<u64>,
    /// Each sink's stream carries this many frames at most (a renderer's stream of fixed size).
    room: Mutex<Option<u64>>,
    /// The device goes away once this many frames were written (a USB DAC unplugged).
    gone_after: Mutex<Option<u64>>,
    /// The device goes away while the sink plays out (at a song boundary).
    drain_gone: std::sync::atomic::AtomicBool,
    /// The output's settings changed: sinks open before this ask to be reopened.
    reopen: std::sync::atomic::AtomicBool,
    /// Opens from this one on find the device gone (unplugged while the output opens).
    open_gone_from: Mutex<Option<u64>>,
    /// The next write must go to a fresh sink (a phone's DAC that would go back to full level).
    reopen_now: std::sync::atomic::AtomicBool,
    /// The next resume finds the device gone (unplugged during the pause).
    resume_gone: std::sync::atomic::AtomicBool,
    /// Flushes find the device gone (unplugged while the zone waited)
    flush_gone: std::sync::atomic::AtomicBool,
    /// Gones the zone said it heard
    gone_reported: Mutex<u64>,
    /// The sink holds up to this many frames not heard yet, until it is flushed.
    holds: AtomicU64,
    /// The next pause panics (a bug in the output).
    pause_panics: std::sync::atomic::AtomicBool,
    /// Once a sink was open, the player doesn't let its device go.
    keeps_device: std::sync::atomic::AtomicBool,
    /// How often the zone waited for the device in vain.
    waits: AtomicU64,
}

struct RecOutput {
    caps: OutputCaps,
    rec: Arc<Recorder>,
}

#[async_trait::async_trait]
impl Output for RecOutput {
    fn id(&self) -> OutputId {
        OutputId::new("rec", "")
    }
    fn name(&self) -> String {
        "recorder".into()
    }
    fn caps(&self) -> &OutputCaps {
        &self.caps
    }
    fn let_go(&self, within: Duration) -> bool {
        if *self.rec.opens.lock().unwrap() == 0 || !self.rec.keeps_device.load(Ordering::SeqCst) {
            return true;
        }
        std::thread::sleep(within);
        self.rec.waits.fetch_add(1, Ordering::SeqCst);
        false
    }
    async fn open(&self, fmt: AudioFormat) -> Result<Box<dyn AudioSink>, SinkError> {
        let n = {
            let mut o = self.rec.opens.lock().unwrap();
            *o += 1;
            *o
        };
        if self
            .rec
            .open_gone_from
            .lock()
            .unwrap()
            .is_some_and(|from| n >= from)
        {
            return Err(SinkError::Gone(
                OutputId::new("rec", ""),
                "FiiO KA17 is not where Android plays now".into(),
            ));
        }
        Ok(Box::new(RecSink {
            fmt,
            rec: self.rec.clone(),
            written: 0,
            flushed: 0,
        }))
    }
    async fn set_volume(&self, _v: Volume) -> Result<(), SinkError> {
        Ok(())
    }
}

struct RecSink {
    fmt: AudioFormat,
    rec: Arc<Recorder>,
    written: u64,
    /// `written` at the last flush.
    flushed: u64,
}

impl AudioSink for RecSink {
    fn format(&self) -> AudioFormat {
        self.fmt
    }
    fn write(&mut self, block: &AudioBlock) -> Result<(), SinkError> {
        pm_zones::sink::check_block(self.fmt, block)?;
        if let Some(n) = *self.rec.gone_after.lock().unwrap() {
            if self.written + block.frames() as u64 > n {
                return Err(SinkError::Gone(
                    OutputId::new("rec", ""),
                    "FiiO KA17 was unplugged".into(),
                ));
            }
        }
        // A stream of fixed size takes nothing past its end (the HTTP answer would cut it off)
        if let Some(room) = *self.rec.room.lock().unwrap() {
            if self.written + block.frames() as u64 > room {
                return Err(SinkError::Device("past the end of its stream".into()));
            }
        }
        if let pm_model::Samples::PcmI32(s) = &block.samples {
            self.rec.samples.lock().unwrap().extend_from_slice(s);
        }
        self.written += block.frames() as u64;
        Ok(())
    }
    fn buffer_level(&self) -> BufferLevel {
        let holds = self.rec.holds.load(Ordering::SeqCst);
        BufferLevel {
            queued_frames: holds.min(self.written - self.flushed),
            capacity_frames: holds,
        }
    }
    fn flush(&mut self) -> Result<(), SinkError> {
        *self.rec.flushes.lock().unwrap() += 1;
        self.flushed = self.written;
        if self.rec.flush_gone.load(Ordering::SeqCst) {
            return Err(SinkError::Gone(
                OutputId::new("rec", ""),
                "FiiO KA17 was unplugged".into(),
            ));
        }
        Ok(())
    }
    fn gone_reported(&mut self) {
        *self.rec.gone_reported.lock().unwrap() += 1;
    }
    fn drain(&mut self) -> Result<(), SinkError> {
        *self.rec.drains.lock().unwrap() += 1;
        if self.rec.drain_gone.load(Ordering::SeqCst) {
            return Err(SinkError::Gone(
                OutputId::new("rec", ""),
                "FiiO KA17 was unplugged".into(),
            ));
        }
        Ok(())
    }
    fn reopen_at_track(&self) -> bool {
        self.rec.reopen.load(Ordering::SeqCst)
    }
    fn reopen_now(&self) -> bool {
        self.rec.reopen_now.swap(false, Ordering::SeqCst)
    }
    fn pause(&mut self) -> Result<bool, SinkError> {
        if self.rec.pause_panics.swap(false, Ordering::SeqCst) {
            panic!("a bug in the output's pause");
        }
        if !self.rec.device_pause.load(Ordering::SeqCst) {
            return self.flush().map(|()| false);
        }
        *self.rec.pauses.lock().unwrap() += 1;
        Ok(true)
    }
    fn resume(&mut self) -> Result<(), SinkError> {
        *self.rec.resumes.lock().unwrap() += 1;
        if self.rec.resume_gone.swap(false, Ordering::SeqCst) {
            return Err(SinkError::Gone(
                OutputId::new("rec", ""),
                "FiiO KA17 was unplugged".into(),
            ));
        }
        if self.rec.fail_resume.swap(false, Ordering::SeqCst) {
            return Err(SinkError::Device("listener went away during the pause".into()));
        }
        Ok(())
    }
    fn frames_written(&self) -> u64 {
        self.written
    }
    fn room_frames(&self) -> Option<u64> {
        self.rec
            .room
            .lock()
            .unwrap()
            .map(|r| r.saturating_sub(self.written))
    }
}

struct Rig {
    zone: Zone,
    gate: Arc<Gate>,
    hang: Arc<Gate>,
    rec: Arc<Recorder>,
    events: broadcast::Receiver<ZoneEvent>,
}

fn rig(tracks: &[(&str, u32, u64)]) -> Rig {
    let gate = Arc::new(Gate::default());
    let hang = Arc::new(Gate::default());
    let factory = Factory {
        tracks: tracks
            .iter()
            .map(|(u, rate, n)| (u.to_string(), (AudioFormat::pcm(*rate, 16, 1), *n)))
            .collect(),
        gate: gate.clone(),
        hang: hang.clone(),
    };
    let rec = Arc::new(Recorder::default());
    let output = Arc::new(RecOutput {
        caps: OutputCaps {
            pcm_rates: vec![RATE, 2 * RATE],
            ..OutputCaps::unlimited()
        },
        rec: rec.clone(),
    });
    let zone = Zone::new(ZoneId::new("t"), "Test", output, Arc::new(factory));
    let events = zone.subscribe();
    Rig {
        zone,
        gate,
        hang,
        rec,
        events,
    }
}

fn frames(from: u64, to: u64) -> Vec<i32> {
    (from..to).map(|f| f as i32).collect()
}

async fn wait_for(mut cond: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !cond() {
        assert!(Instant::now() < deadline, "condition not reached in time");
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
}

fn drain_events(rx: &mut broadcast::Receiver<ZoneEvent>) -> Vec<ZoneEvent> {
    let mut v = Vec::new();
    while let Ok(e) = rx.try_recv() {
        v.push(e);
    }
    v
}

fn kinds(evs: &[ZoneEvent]) -> Vec<String> {
    evs.iter()
        .map(|e| match e {
            ZoneEvent::TrackStarted { item, gapless, .. } => format!("start:{}:{}", item.uri, gapless),
            ZoneEvent::TrackEnded { item, .. } => format!("end:{}", item.uri),
            ZoneEvent::Skipped { item, .. } => format!("skip:{}", item.uri),
            ZoneEvent::Paused { position_ms } => format!("pause:{position_ms}"),
            ZoneEvent::Resumed => "resume".into(),
            ZoneEvent::Seeked { position_ms } => format!("seek:{position_ms}"),
            ZoneEvent::Stopped { .. } => "stopped".into(),
            ZoneEvent::QueueChanged => "queue".into(),
            ZoneEvent::StreamTitle { title } => format!("title:{title}"),
            ZoneEvent::Error { message } => format!("error:{message}"),
        })
        .filter(|k| k != "queue")
        .collect()
}

#[tokio::test]
async fn gapless_join_keeps_one_sink_open() {
    let mut r = rig(&[("a", RATE, 250), ("b", RATE, 150)]);
    r.gate.allow(1000);
    r.zone
        .enqueue(vec![QueueItem::new("a"), QueueItem::new("b")], Insert::End);
    r.zone.play();
    let st = r.zone.wait_stopped().await;
    assert_eq!(st.transport, Transport::Stopped);
    assert_eq!(st.error, None);
    assert_eq!(st.queue_index, None, "a finished queue starts over on play");
    assert_eq!(*r.rec.opens.lock().unwrap(), 1);
    assert_eq!(
        *r.rec.drains.lock().unwrap(),
        1,
        "drained once, at the end of the queue"
    );
    let mut want = frames(0, 250);
    want.extend(frames(0, 150));
    assert_eq!(*r.rec.samples.lock().unwrap(), want);
    assert_eq!(
        kinds(&drain_events(&mut r.events)),
        ["start:a:false", "end:a", "start:b:true", "end:b", "stopped"]
    );
}

/// A zone closed for the node's exit takes no later command: nothing starts it again, and
/// waiting for it to be stopped does not wait for what was not taken.
#[tokio::test]
async fn a_closed_zone_takes_no_command() {
    let mut r = rig(&[("a", RATE, 250), ("b", RATE, 150)]);
    r.gate.allow(1000);
    r.zone
        .enqueue(vec![QueueItem::new("a"), QueueItem::new("b")], Insert::End);
    r.zone.close();
    assert_eq!(r.zone.wait_stopped().await.transport, Transport::Stopped);
    drain_events(&mut r.events);
    r.zone.play();
    r.zone.next();
    r.zone.toggle_pause();
    let st = tokio::time::timeout(Duration::from_secs(2), r.zone.wait_stopped())
        .await
        .expect("nothing to wait for");
    assert_eq!(st.transport, Transport::Stopped);
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(r.zone.state().transport, Transport::Stopped);
    assert_eq!(*r.rec.opens.lock().unwrap(), 0, "nothing was opened");
    assert!(r.rec.samples.lock().unwrap().is_empty());
    assert_eq!(kinds(&drain_events(&mut r.events)), Vec::<String>::new());
}

/// A sink of fixed size (a Linn's stream offered as a file) takes the next track gaplessly only
/// when the whole track fits in what is left (with a margin of 2% and 10 s); else the track
/// starts on a fresh sink after the old one played out. Every sample still plays, in order.
#[tokio::test]
async fn a_track_that_does_not_fit_the_sized_stream_starts_on_a_fresh_one() {
    // 150 frames + 3 (2%) + 10 s at RATE
    let need = 150 + 3 + 10 * RATE as u64;
    for (room, gapless, opens) in [(250 + need, true, 1), (250 + need - 1, false, 2)] {
        let mut r = rig(&[("a", RATE, 250), ("b", RATE, 150)]);
        *r.rec.room.lock().unwrap() = Some(room);
        r.gate.allow(1000);
        r.zone
            .enqueue(vec![QueueItem::new("a"), QueueItem::new("b")], Insert::End);
        r.zone.play();
        let st = r.zone.wait_stopped().await;
        assert_eq!(st.error, None);
        assert_eq!(*r.rec.opens.lock().unwrap(), opens, "room {room}");
        let mut want = frames(0, 250);
        want.extend(frames(0, 150));
        assert_eq!(*r.rec.samples.lock().unwrap(), want);
        assert_eq!(
            kinds(&drain_events(&mut r.events)),
            [
                "start:a:false".to_string(),
                "end:a".into(),
                format!("start:b:{gapless}"),
                "end:b".into(),
                "stopped".into()
            ]
        );
    }
}

/// A track longer than it said fills its sized stream: the zone plays it out and goes on on a
/// fresh one from the same place, without an error or a lost or repeated sample.
#[tokio::test]
async fn a_full_sized_stream_goes_on_on_a_fresh_sink() {
    let mut r = rig(&[("a", RATE, 250)]);
    *r.rec.room.lock().unwrap() = Some(120);
    r.gate.allow(1000);
    r.zone.enqueue(vec![QueueItem::new("a")], Insert::End);
    r.zone.play();
    let st = r.zone.wait_stopped().await;
    assert_eq!(st.error, None);
    // 100 + 100 does not fit 120, nor 100 + 50: three streams
    assert_eq!(*r.rec.opens.lock().unwrap(), 3);
    assert_eq!(*r.rec.samples.lock().unwrap(), frames(0, 250));
    assert_eq!(
        kinds(&drain_events(&mut r.events)),
        ["start:a:false", "end:a", "stopped"]
    );
}

#[tokio::test]
async fn format_change_drains_and_reopens() {
    let mut r = rig(&[("a", RATE, 100), ("b", 2 * RATE, 100)]);
    r.gate.allow(1000);
    r.zone
        .enqueue(vec![QueueItem::new("a"), QueueItem::new("b")], Insert::End);
    r.zone.play();
    r.zone.wait_stopped().await;
    assert_eq!(*r.rec.opens.lock().unwrap(), 2);
    assert_eq!(*r.rec.drains.lock().unwrap(), 2);
    assert_eq!(
        kinds(&drain_events(&mut r.events)),
        ["start:a:false", "end:a", "start:b:false", "end:b", "stopped"]
    );
}

/// The player still has the last song's device when the next one, in another format, is due: the
/// zone waits for it, but not with a Stop, a Next or a Play of another song at hand.
#[tokio::test]
async fn a_command_ends_the_wait_for_a_players_device() {
    for cmd in ["stop", "next", "play"] {
        let mut r = rig(&[("a", RATE, 100), ("b", 2 * RATE, 100), ("c", RATE, 200)]);
        r.gate.allow(1000);
        r.rec.keeps_device.store(true, Ordering::SeqCst);
        r.zone.enqueue(
            vec![QueueItem::new("a"), QueueItem::new("b"), QueueItem::new("c")],
            Insert::End,
        );
        r.zone.play();
        let waits = || r.rec.waits.load(Ordering::SeqCst);
        wait_for(|| waits() > 0).await;
        if cmd == "stop" {
            r.zone.stop();
            tokio::time::timeout(Duration::from_secs(2), r.zone.wait_stopped())
                .await
                .expect("Stop doesn't wait for the device");
        } else {
            match cmd {
                "next" => r.zone.next(),
                _ => r.zone.play_index(2),
            }
            // The wait is now the one for c (one may still have ended for b)
            let before = waits();
            wait_for(|| waits() > before + 1).await;
        }
        r.rec.keeps_device.store(false, Ordering::SeqCst);
        let st = r.zone.wait_stopped().await;
        assert_eq!(st.error, None, "{cmd}");
        let k = kinds(&drain_events(&mut r.events));
        if cmd == "stop" {
            assert_eq!(k, ["start:a:false", "end:a", "stopped"]);
            assert_eq!(*r.rec.opens.lock().unwrap(), 1, "b's sink never opened");
        } else {
            // (not stopped in between, and nothing of b)
            assert_eq!(
                k,
                ["start:a:false", "end:a", "start:c:false", "end:c", "stopped"],
                "{cmd}"
            );
        }
    }
}

#[tokio::test]
async fn unopenable_items_are_skipped() {
    let mut r = rig(&[("a", RATE, 100)]);
    r.gate.allow(1000);
    r.zone.enqueue(
        vec![
            QueueItem::new("missing"),
            QueueItem::new("a"),
            QueueItem::new("gone"),
        ],
        Insert::End,
    );
    r.zone.play();
    let st = r.zone.wait_stopped().await;
    assert_eq!(st.error, None);
    assert_eq!(*r.rec.samples.lock().unwrap(), frames(0, 100));
    assert_eq!(
        kinds(&drain_events(&mut r.events)),
        ["skip:missing", "start:a:false", "end:a", "skip:gone", "stopped"]
    );

    // Nothing playable at all: an error, stopped.
    let r2 = rig(&[]);
    r2.zone.enqueue(vec![QueueItem::new("x")], Insert::End);
    r2.zone.play();
    let st = r2.zone.wait_stopped().await;
    assert!(st.error.as_deref().unwrap_or("").contains("nothing"), "{st:?}");
}

/// Items that are slow to fail (streams whose server never answers) are skipped one after
/// another; a Stop that arrives meanwhile is taken at once, not after the whole pass.
#[tokio::test]
async fn a_stop_during_a_pass_over_dead_items_is_taken_at_once() {
    let mut r = rig(&[("a", RATE, 100)]);
    r.gate.allow(1000);
    r.zone.enqueue(
        (0..8)
            .map(|i| QueueItem::new(format!("hang:{i}")))
            .chain([QueueItem::new("a")])
            .collect(),
        Insert::End,
    );
    r.zone.play();
    // The first two opens end; the third is in progress when Stop arrives
    r.hang.allow(2);
    wait_for(|| r.hang.waiting.load(Ordering::SeqCst) == 1).await;
    r.zone.stop();
    r.hang.allow(1);
    // The Stop is taken (acknowledged) as soon as that open fails, not after the other five
    tokio::time::timeout(Duration::from_secs(2), r.zone.wait_stopped())
        .await
        .expect("Stop is taken between two opens");
    // No more items were tried, and nothing played
    assert_eq!(r.hang.waiting.load(Ordering::SeqCst), 0);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        *r.hang.permits.lock().unwrap(),
        0,
        "the pass went on past the Stop"
    );
    assert!(r.rec.samples.lock().unwrap().is_empty());
    let k = kinds(&drain_events(&mut r.events));
    assert_eq!(k.iter().filter(|k| k.starts_with("skip:")).count(), 3, "{k:?}");
    assert!(r.zone.state().error.is_none(), "{:?}", r.zone.state());
    // Play afterwards runs the pass from the start again (the remaining items fail at once)
    r.hang.allow(100);
    r.zone.play();
    let st = r.zone.wait_stopped().await;
    assert_eq!(st.error, None);
    assert_eq!(*r.rec.samples.lock().unwrap(), frames(0, 100));
}

/// A track that ends on its own, followed by items that are slow to fail: the pass to the next
/// item takes Stop while the next item (opened ahead) is still opening, and while a later one is
/// opened on the audio thread.
#[tokio::test]
async fn a_stop_after_a_natural_end_into_dead_items_is_taken_at_once() {
    for later in [false, true] {
        let r = rig(&[("a", RATE, 100)]);
        r.gate.allow(1000);
        r.zone.enqueue(
            std::iter::once(QueueItem::new("a"))
                .chain((0..5).map(|i| QueueItem::new(format!("hang:{i}"))))
                .collect(),
            Insert::End,
        );
        r.zone.play();
        // The next item, opened ahead, waits; with `later` it fails and the one after it waits
        // on the audio thread
        wait_for(|| r.hang.waiting.load(Ordering::SeqCst) == 1).await;
        if later {
            r.hang.allow(1);
            wait_for(|| *r.hang.permits.lock().unwrap() == 0).await;
            wait_for(|| r.hang.waiting.load(Ordering::SeqCst) == 1).await;
        }
        // Let a's one block end the track first
        wait_for(|| r.rec.samples.lock().unwrap().len() == 100).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        r.zone.stop();
        if later {
            r.hang.allow(1);
        }
        tokio::time::timeout(Duration::from_secs(2), r.zone.wait_stopped())
            .await
            .unwrap_or_else(|_| panic!("Stop is taken during the pass (later: {later})"));
        // Nothing more was tried
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(
            r.hang.waiting.load(Ordering::SeqCst),
            u64::from(!later),
            "later: {later}"
        );
        r.hang.allow(10);
    }
}

/// Pause, the toggle, Previous and Play that arrive while a pass skips items slow to fail don't
/// end the pass: they are served once the next playable track has started, as before.
#[tokio::test]
async fn other_commands_during_a_pass_are_served_after_it() {
    for cmd in ["pause", "toggle", "previous", "play"] {
        let r = rig(&[("a", RATE, 300)]);
        r.zone.enqueue(
            vec![
                QueueItem::new("hang:0"),
                QueueItem::new("hang:1"),
                QueueItem::new("a"),
            ],
            Insert::End,
        );
        r.zone.play();
        r.hang.allow(1);
        wait_for(|| *r.hang.permits.lock().unwrap() == 0).await;
        wait_for(|| r.hang.waiting.load(Ordering::SeqCst) == 1).await;
        match cmd {
            "pause" => r.zone.pause(),
            "toggle" => r.zone.toggle_pause(),
            "previous" => r.zone.previous(),
            _ => r.zone.play(),
        }
        r.hang.allow(1);
        r.gate.allow(1);
        let mut w = r.zone.watch();
        let st = tokio::time::timeout(
            Duration::from_secs(3),
            w.wait_for(|s| s.now_playing.is_some() && s.queue_index == Some(2)),
        )
        .await
        .unwrap_or_else(|_| panic!("{cmd}: the pass went on to the playable track"))
        .unwrap()
        .clone();
        match cmd {
            "pause" | "toggle" => {
                let st = tokio::time::timeout(
                    Duration::from_secs(2),
                    w.wait_for(|s| s.transport == Transport::Paused),
                )
                .await
                .unwrap_or_else(|_| panic!("{cmd}: paused on the track"))
                .unwrap()
                .clone();
                assert!(st.now_playing.is_some(), "{cmd}: {st:?}");
                // ...and Play resumes it. The gate stays shut until the resume shows: with
                // blocks flowing, the 300 ms track plays out before a watcher looks, and the
                // state watch folds Playing into the Stopped that follows
                r.zone.play();
                tokio::time::timeout(
                    Duration::from_secs(2),
                    w.wait_for(|s| s.transport == Transport::Playing),
                )
                .await
                .unwrap_or_else(|_| panic!("{cmd}: Play resumes"))
                .unwrap();
                r.gate.allow(1000);
            }
            _ => assert_eq!(st.transport, Transport::Playing, "{cmd}: {st:?}"),
        }
        r.gate.allow(1000);
        r.zone.stop();
        r.zone.wait_stopped().await;
    }
}

/// The queue changing again and again while the next item's open doesn't return (a listener
/// adding songs while a silent stream is next) keeps one open ahead in flight, not one per
/// change: an open given up is waited out before another starts, and one that is still the
/// next item is kept.
#[tokio::test]
async fn queue_changes_keep_one_open_ahead_in_flight() {
    let r = rig(&[("a", RATE, 2_000)]);
    r.zone.enqueue(
        vec![QueueItem::new("a"), QueueItem::new("hang:first")],
        Insert::End,
    );
    r.zone.play();
    r.gate.allow(1);
    wait_for(|| r.hang.waiting.load(Ordering::SeqCst) == 1).await;
    let mut played = 100;
    for i in 0..6 {
        // A new next item (the open ahead is given up), then one at the end (it is kept)
        r.zone
            .enqueue(vec![QueueItem::new(format!("hang:next{i}"))], Insert::Next);
        r.zone
            .enqueue(vec![QueueItem::new(format!("hang:end{i}"))], Insert::End);
        r.gate.allow(2);
        played += 200;
        wait_for(|| r.rec.samples.lock().unwrap().len() >= played).await;
        assert_eq!(
            r.hang.waiting.load(Ordering::SeqCst),
            1,
            "round {i}: one open ahead in flight"
        );
    }
    // The given-up open ends: then the next item is opened ahead, still one at a time. Blocks
    // flow only once its thread has exited: the open ahead starts at the first block after
    // that, and blocks granted while the thread was still ending would play out with none
    // started (the engine then waits for a block, the test for an open)
    r.hang.allow(1);
    wait_for(|| r.hang.ended.load(Ordering::SeqCst) == 1).await;
    r.gate.allow(2);
    played += 200;
    wait_for(|| r.rec.samples.lock().unwrap().len() >= played).await;
    wait_for(|| r.hang.waiting.load(Ordering::SeqCst) == 1).await;
    r.hang.allow(100);
    r.gate.allow(1_000);
    r.zone.stop();
    r.zone.wait_stopped().await;
}

/// An item opened ahead is kept while the queue changes elsewhere (a song added at the end):
/// it is opened ahead once, and it is what the track's end goes to (here it fails, and fails
/// again when tried once more at its turn, so it is skipped and the added song plays).
#[tokio::test]
async fn an_open_ahead_still_next_is_kept_when_the_queue_changes() {
    let mut r = rig(&[("a", RATE, 300), ("b", RATE, 300)]);
    r.zone
        .enqueue(vec![QueueItem::new("a"), QueueItem::new("hang:x")], Insert::End);
    r.zone.play();
    r.gate.allow(1);
    wait_for(|| r.hang.waiting.load(Ordering::SeqCst) == 1).await;
    r.gate.blocked().await;
    r.zone.enqueue(vec![QueueItem::new("b")], Insert::End);
    r.gate.allow(1);
    wait_for(|| r.rec.samples.lock().unwrap().len() >= 200).await;
    // The open ahead ends (it fails); the track then ends into it, tries it once more (which
    // fails too) and goes on to "b"
    r.hang.allow(2);
    wait_for(|| r.hang.waiting.load(Ordering::SeqCst) == 0).await;
    // One permit: the last block of "a". "b" then starts and waits at its first block, so it is
    // still playing when the test looks (with blocks flowing, its three blocks play out at once
    // and the state watch folds it into the Stopped at the end of the queue)
    r.gate.allow(1);
    let mut w = r.zone.watch();
    tokio::time::timeout(
        Duration::from_secs(3),
        w.wait_for(|s| s.queue_index == Some(2) && s.now_playing.is_some()),
    )
    .await
    .expect("the added song plays")
    .unwrap();
    r.gate.allow(1_000);
    assert_eq!(
        r.hang.taken.load(Ordering::SeqCst),
        2,
        "the item opened ahead was kept (not opened ahead again), then tried once more at its turn"
    );
    let evs = kinds(&drain_events(&mut r.events));
    assert_eq!(
        evs.iter().filter(|e| e.starts_with("skip:hang:x")).count(),
        1,
        "{evs:?}"
    );
    r.zone.stop();
    r.zone.wait_stopped().await;
}

/// A track's end while an open given up is still running (a listener chose another next item
/// while a silent stream was next) opens the next item on a thread of its own, never on the
/// zone's: Stop is taken while that item is still opening.
#[tokio::test]
async fn a_tracks_end_beside_a_given_up_open_still_takes_stop() {
    let r = rig(&[("a", RATE, 300)]);
    r.zone.enqueue(
        vec![QueueItem::new("a"), QueueItem::new("hang:first")],
        Insert::End,
    );
    r.zone.play();
    r.gate.allow(1);
    wait_for(|| r.hang.waiting.load(Ordering::SeqCst) == 1).await;
    r.gate.blocked().await;
    // Another next item: the open ahead of "hang:first" is given up, its thread still running
    r.zone.enqueue(vec![QueueItem::new("hang:second")], Insert::Next);
    // The track ends: "hang:second" opens beside the given-up one
    r.gate.allow(10);
    wait_for(|| r.hang.waiting.load(Ordering::SeqCst) == 2).await;
    r.zone.stop();
    tokio::time::timeout(Duration::from_secs(2), r.zone.wait_stopped())
        .await
        .expect("Stop is taken while the next item is still opening");
    assert_eq!(
        r.hang.waiting.load(Ordering::SeqCst),
        2,
        "both opens are still in progress"
    );
    r.hang.allow(2);
    wait_for(|| r.hang.waiting.load(Ordering::SeqCst) == 0).await;
}

/// The next item is opened ahead on its own thread: a next item whose open doesn't return
/// never holds the audio thread, so Stop is taken while it is still opening.
#[tokio::test]
async fn a_next_item_slow_to_open_does_not_hold_the_zone() {
    let r = rig(&[("a", RATE, 300)]);
    r.zone.enqueue(
        vec![QueueItem::new("a"), QueueItem::new("hang:next")],
        Insert::End,
    );
    r.zone.play();
    r.gate.allow(1);
    // The prefetch of the next item has started and is waiting
    wait_for(|| r.hang.waiting.load(Ordering::SeqCst) == 1).await;
    r.gate.blocked().await;
    r.zone.stop();
    r.gate.allow(1);
    let mut w = r.zone.watch();
    tokio::time::timeout(
        Duration::from_secs(2),
        w.wait_for(|s| s.transport == Transport::Stopped),
    )
    .await
    .expect("Stop is taken while the next item is still opening")
    .unwrap();
    assert_eq!(
        r.hang.waiting.load(Ordering::SeqCst),
        1,
        "the open is still in progress"
    );
    r.hang.allow(1);
    wait_for(|| r.hang.waiting.load(Ordering::SeqCst) == 0).await;
}

/// A chain that is always one block behind, as a filter is, and hands that block to the next
/// track's chain or plays it at the end.
struct OneBehind(Identity, Option<AudioBlock>);

impl Processor for OneBehind {
    fn source_format(&self) -> AudioFormat {
        self.0.source_format()
    }
    fn output_format(&self) -> AudioFormat {
        self.0.output_format()
    }
    fn signal_path(&self) -> &SignalPath {
        self.0.signal_path()
    }
    fn process(&mut self, block: AudioBlock) -> Result<AudioBlock, SourceError> {
        let none = AudioBlock::pcm_i32(block.format, Vec::new());
        Ok(self.1.replace(block).unwrap_or(none))
    }
    fn finish(&mut self) -> Result<Option<AudioBlock>, SourceError> {
        // (played by this chain and not by the next one: marked)
        Ok(self
            .1
            .take()
            .map(|b| AudioBlock::pcm_i32(b.format, vec![-1; b.frames()])))
    }
    fn sought(&mut self) {
        self.1 = None;
    }
    fn tail(&mut self) -> Option<&mut dyn std::any::Any> {
        Some(&mut self.1)
    }
    fn take_over(&mut self, tail: &mut dyn std::any::Any) -> bool {
        self.1 = tail
            .downcast_mut::<Option<AudioBlock>>()
            .expect("the same chain")
            .take();
        true
    }
}

struct Behind(Factory);

impl SourceFactory for Behind {
    fn open(&self, item: &QueueItem) -> Result<Box<dyn FrameSource>, SourceError> {
        self.0.open(item)
    }
    fn plan(
        &self,
        src: &dyn FrameSource,
        caps: &OutputCaps,
        output: &OutputId,
    ) -> Result<Box<dyn Processor>, SourceError> {
        let path = self.0.plan(src, caps, output)?.signal_path().clone();
        Ok(Box::new(OneBehind(Identity(src.format(), path), None)))
    }
}

fn behind(tracks: &[(&str, u32, u64)]) -> (Zone, Arc<Gate>, Arc<Recorder>) {
    let gate = Arc::new(Gate::default());
    let tracks = tracks
        .iter()
        .map(|(u, rate, n)| (u.to_string(), (AudioFormat::pcm(*rate, 16, 1), *n)));
    let factory = Factory {
        tracks: tracks.collect(),
        gate: gate.clone(),
        hang: Arc::default(),
    };
    let rec = Arc::new(Recorder::default());
    let output = RecOutput {
        caps: OutputCaps {
            pcm_rates: vec![RATE, 2 * RATE],
            ..OutputCaps::unlimited()
        },
        rec: rec.clone(),
    };
    let zone = Zone::new(
        ZoneId::new("t"),
        "Test",
        Arc::new(output),
        Arc::new(Behind(factory)),
    );
    (zone, gate, rec)
}

/// What a chain still holds when the song is sought is from before the seek: it is not heard
/// after it.
#[tokio::test]
async fn a_seek_drops_what_the_chain_holds() {
    let (zone, gate, rec) = behind(&[("a", RATE, 1000)]);
    zone.enqueue(vec![QueueItem::new("a")], Insert::End);
    zone.play();
    gate.allow(3);
    wait_for(|| rec.samples.lock().unwrap().len() == 200).await;
    // The seek is handled after the block under way (300..400), which then is the one held
    gate.blocked().await;
    zone.seek_ms(60);
    gate.allow(1000);
    assert_eq!(zone.wait_stopped().await.error, None);
    let mut want = frames(0, 300);
    want.extend(frames(600, 900));
    want.extend([-1; 100]);
    assert_eq!(*rec.samples.lock().unwrap(), want);
}

/// At the end of a track its chain's rest goes to the next track's chain, when that plays into
/// the same stream; into another one, and at the end of the queue, the chain plays it itself.
#[tokio::test]
async fn the_next_track_takes_over_what_the_chain_holds() {
    let (zone, gate, rec) = behind(&[("a", RATE, 200), ("b", RATE, 200), ("c", 2 * RATE, 200)]);
    gate.allow(1000);
    let items = ["a", "b", "c"].map(QueueItem::new);
    zone.enqueue(items.to_vec(), Insert::End);
    zone.play();
    assert_eq!(zone.wait_stopped().await.error, None);
    let mut want = frames(0, 200);
    want.extend(frames(0, 100));
    want.extend([-1; 100]);
    want.extend(frames(0, 100));
    want.extend([-1; 100]);
    assert_eq!(*rec.samples.lock().unwrap(), want);
}

/// The output's settings change at the join of two such tracks, or its stream is too full for the
/// next: that one opens afresh and has nothing to do with the end of the one before, which is then
/// played where it belongs.
#[tokio::test]
async fn a_chain_ends_by_itself_when_the_next_track_opens_afresh() {
    for full in [false, true] {
        let (zone, gate, rec) = behind(&[("a", RATE, 200), ("b", RATE, 200)]);
        *rec.room.lock().unwrap() = full.then_some(200);
        zone.enqueue(vec![QueueItem::new("a"), QueueItem::new("b")], Insert::End);
        zone.play();
        gate.allow(1);
        gate.blocked().await;
        rec.reopen.store(!full, Ordering::SeqCst);
        gate.allow(1000);
        assert_eq!(zone.wait_stopped().await.error, None);
        let mut want = frames(0, 100);
        want.extend([-1; 100]);
        want.extend(frames(0, 100));
        want.extend([-1; 100]);
        assert_eq!(*rec.samples.lock().unwrap(), want, "full: {full}");
        assert_eq!(*rec.opens.lock().unwrap(), 2);
    }
}

/// A seek the stream turns out not to follow: it goes on from where it was, and so does its chain,
/// with nothing of the song lost; a stream opened again plays what the chain held only once.
#[tokio::test]
async fn a_seek_that_fails_loses_nothing_the_chain_holds() {
    for uri in ["a-later-noseek", "a-later-brokenseek"] {
        let (zone, gate, rec) = behind(&[(uri, RATE, 1000)]);
        zone.enqueue(vec![QueueItem::new(uri)], Insert::End);
        zone.play();
        gate.allow(3);
        wait_for(|| rec.samples.lock().unwrap().len() == 200).await;
        gate.blocked().await;
        zone.seek_ms(70);
        gate.allow(1000);
        assert_eq!(zone.wait_stopped().await.error, None);
        let mut want = frames(0, 900);
        want.extend([-1; 100]);
        assert_eq!(*rec.samples.lock().unwrap(), want, "{uri}");
    }
}

#[tokio::test]
async fn pause_resume_seek_positions() {
    let mut r = rig(&[("a", RATE, 1000)]);
    r.zone.enqueue(vec![QueueItem::new("a")], Insert::End);
    r.zone.play();
    // Three blocks out, the engine now waits for a permit inside next_block.
    r.gate.allow(3);
    wait_for(|| r.rec.samples.lock().unwrap().len() == 300).await;
    // Pause is handled after the in-flight block (300..400) lands.
    r.gate.blocked().await;
    r.zone.pause();
    r.gate.allow(1);
    let mut w = r.zone.watch();
    w.wait_for(|s| s.transport == Transport::Paused).await.unwrap();
    let np = r.zone.state().now_playing.unwrap();
    assert_eq!(np.position_ms, 40);
    assert_eq!(np.duration_ms, Some(100));
    assert_eq!(*r.rec.flushes.lock().unwrap(), 1);

    // Resume seeks the source back to the audible position (40 ms = frame 400).
    r.zone.play();
    w.wait_for(|s| s.transport == Transport::Playing).await.unwrap();
    // Seek is handled after the in-flight block (400..500).
    r.gate.blocked().await;
    r.zone.seek_ms(60);
    r.gate.allow(1);
    wait_for(|| r.rec.samples.lock().unwrap().len() == 500).await;
    r.gate.allow(1000);
    let st = r.zone.wait_stopped().await;
    assert_eq!(st.error, None);
    let mut want = frames(0, 500);
    want.extend(frames(600, 1000));
    assert_eq!(*r.rec.samples.lock().unwrap(), want);
    assert_eq!(
        kinds(&drain_events(&mut r.events)),
        [
            "start:a:false",
            "pause:40",
            "resume",
            "seek:60",
            "end:a",
            "stopped"
        ]
    );
}

/// A stream that takes a seek and then can't read (TIDAL's DASH before the segmented seek) goes
/// on from where it was: the track doesn't end and the queue doesn't move on, and the caller
/// hears that this stream cannot seek. One that refuses the seek (radio) keeps playing as it was.
/// The same when a source finds out only a little later (`later-`).
#[tokio::test]
async fn a_seek_the_stream_cannot_follow_keeps_the_track_playing() {
    for (uri, went) in [
        ("a-brokenseek", true),
        ("a-noseek", false),
        ("a-later-brokenseek", true),
        ("a-later-noseek", true),
    ] {
        let mut r = rig(&[(uri, RATE, 1000), ("b", RATE, 300)]);
        r.zone
            .enqueue(vec![QueueItem::new(uri), QueueItem::new("b")], Insert::End);
        r.zone.play();
        r.gate.allow(3);
        wait_for(|| r.rec.samples.lock().unwrap().len() == 300).await;
        // The seek is handled after the in-flight block (300..400): from 40 ms
        r.gate.blocked().await;
        r.zone.seek_ms(70);
        r.gate.allow(1);
        wait_for(|| r.rec.samples.lock().unwrap().len() == 400).await;
        r.gate.allow(1000);
        let st = r.zone.wait_stopped().await;
        assert_eq!(st.error, None, "{uri}");
        let mut want = frames(0, 1000);
        want.extend(frames(0, 300));
        assert_eq!(
            *r.rec.samples.lock().unwrap(),
            want,
            "{uri}: on from 40 ms, then the next track"
        );
        let evs = kinds(&drain_events(&mut r.events));
        let mut expect = vec![format!("start:{uri}:false")];
        if went {
            let why = match uri {
                "a-later-noseek" => "seek failed: no answer",
                _ => "decode error: isomp4: out-of-bounds seek for a non-seekable stream",
            };
            expect.extend([
                "seek:70".to_string(),
                "seek:40".into(),
                format!("error:this stream cannot seek ({why})"),
            ]);
        } else {
            expect.push("error:this stream cannot seek (seek failed: a live stream)".into());
        }
        expect.extend([
            format!("end:{uri}"),
            "start:b:true".into(),
            "end:b".into(),
            "stopped".into(),
        ]);
        assert_eq!(evs, expect, "{uri}");
    }
}

/// While the stream is opened again after a seek it couldn't follow, the zone takes commands: a pause
/// and a seek count at once, a stop doesn't wait for it, and one that doesn't open ends the track.
#[tokio::test]
async fn a_stream_opened_again_after_a_seek_does_not_hold_up_the_zone() {
    let why = "decode error: isomp4: out-of-bounds seek for a non-seekable stream";
    let cannot = format!("error:this stream cannot seek ({why})");
    for (what, uri) in [
        ("paused", "slowagain-brokenseek"),
        ("sought", "slowagain-brokenseek"),
        ("stopped", "slowagain-brokenseek"),
        ("gone", "slowagain-gone-brokenseek"),
    ] {
        let mut r = rig(&[(uri, RATE, 1000), ("b", RATE, 300)]);
        r.zone
            .enqueue(vec![QueueItem::new(uri), QueueItem::new("b")], Insert::End);
        r.zone.play();
        r.gate.allow(3);
        wait_for(|| r.rec.samples.lock().unwrap().len() == 300).await;
        r.gate.blocked().await;
        r.zone.seek_ms(70);
        r.gate.allow(1);
        // Its server doesn't answer: the zone does
        r.hang.blocked().await;
        r.zone.pause();
        let mut w = r.zone.watch();
        w.wait_for(|s| s.transport == Transport::Paused).await.unwrap();
        assert_eq!(r.zone.state().now_playing.unwrap().position_ms, 70, "{what}");
        let mut expect = vec![format!("start:{uri}:false"), "seek:70".into(), "pause:70".into()];
        let mut want = frames(0, 400);
        if what == "stopped" {
            r.zone.stop();
            w.wait_for(|s| s.transport == Transport::Stopped).await.unwrap();
            r.gate.allow(1000);
            r.hang.allow(1);
            tokio::time::sleep(Duration::from_millis(100)).await;
            expect.push("stopped".into());
        } else {
            r.zone.play();
            w.wait_for(|s| s.transport == Transport::Playing).await.unwrap();
            expect.push("resume".into());
            if what == "sought" {
                r.zone.seek_ms(20);
                wait_for(|| r.zone.state().now_playing.is_some_and(|n| n.position_ms == 20)).await;
                expect.push("seek:20".into());
            }
            r.gate.allow(1000);
            // (the seek made meanwhile fails in the new stream too)
            r.hang.allow(2);
            assert_eq!(r.zone.wait_stopped().await.error, None, "{what}");
            if what == "gone" {
                expect.push(format!("error:decode: {why}"));
            } else {
                want = frames(0, 1000);
                expect.extend(["seek:40".to_string(), cannot.clone()]);
                if what == "sought" {
                    expect.extend(["seek:20".to_string(), "seek:40".into(), cannot.clone()]);
                }
            }
            want.extend(frames(0, 300));
            expect.extend([
                format!("end:{uri}"),
                "start:b:true".into(),
                "end:b".into(),
                "stopped".into(),
            ]);
        }
        assert_eq!(*r.rec.samples.lock().unwrap(), want, "{what}");
        assert_eq!(kinds(&drain_events(&mut r.events)), expect, "{what}");
    }
}

/// The next track's open, waiting for the account's turn to download, is given up before the stream
/// is opened again after a seek: it would get the turn first, and this track would wait for it.
#[tokio::test]
async fn a_stream_opened_again_comes_before_the_next_track() {
    let uri = "slowagain-turn-brokenseek";
    let mut r = rig(&[(uri, RATE, 1000), ("turn-b", RATE, 300)]);
    r.zone
        .enqueue(vec![QueueItem::new(uri), QueueItem::new("turn-b")], Insert::End);
    r.zone.play();
    r.gate.allow(3);
    wait_for(|| r.rec.samples.lock().unwrap().len() == 300).await;
    r.gate.blocked().await;
    // (the next track's open has the turn by now)
    wait_for(|| r.hang.given_up.lock().unwrap().is_some()).await;
    r.zone.seek_ms(70);
    r.gate.allow(1000);
    assert_eq!(r.zone.wait_stopped().await.error, None);
    let mut want = frames(0, 1000);
    want.extend(frames(0, 300));
    assert_eq!(*r.rec.samples.lock().unwrap(), want);
    assert!(kinds(&drain_events(&mut r.events)).contains(&"end:turn-b".to_string()));
}

/// Play after a pause in a stream without ranges goes on from its next block: what the output held
/// at the pause is left out, and the clock says so. (It stayed behind the sound by that much, a
/// little more with each pause.)
#[tokio::test]
async fn the_clock_stays_with_the_sound_over_pauses() {
    let r = rig(&[("placed-a", RATE, 2000)]);
    r.rec.holds.store(BLOCK, Ordering::SeqCst);
    r.zone.enqueue(vec![QueueItem::new("placed-a")], Insert::End);
    r.zone.play();
    let mut w = r.zone.watch();
    r.gate.allow(2);
    for n in 1..=3 {
        // (one more block, whose sound is still in the output when the pause comes)
        let read = 300 * n;
        wait_for(|| r.rec.samples.lock().unwrap().len() as u64 == read - 100).await;
        r.gate.blocked().await;
        r.zone.pause();
        r.gate.allow(1);
        w.wait_for(|s| s.transport == Transport::Paused).await.unwrap();
        assert_eq!(r.zone.state().now_playing.unwrap().position_ms, (read - 100) / 10);
        r.zone.play();
        w.wait_for(|s| s.transport == Transport::Playing).await.unwrap();
        assert_eq!(r.zone.state().now_playing.unwrap().position_ms, read / 10);
        r.gate.allow(2);
    }
    r.gate.allow(1000);
    assert_eq!(r.zone.wait_stopped().await.error, None);
    assert_eq!(*r.rec.samples.lock().unwrap(), frames(0, 2000));
}

/// A seek refused at once while paused: Play goes on from what was heard last (with what the output
/// held at the pause), or from where an earlier seek was going, and the clock says so.
#[tokio::test]
async fn a_seek_refused_while_paused_leaves_the_pause_where_it_was() {
    for (sought, at) in [(None, 30), (Some(70), 70)] {
        let mut r = rig(&[("placed-ranges", RATE, 1000)]);
        r.rec.holds.store(BLOCK, Ordering::SeqCst);
        r.zone.enqueue(vec![QueueItem::new("placed-ranges")], Insert::End);
        r.zone.play();
        let mut w = r.zone.watch();
        r.gate.allow(3);
        wait_for(|| r.rec.samples.lock().unwrap().len() == 300).await;
        r.gate.blocked().await;
        r.zone.pause();
        r.gate.allow(1);
        w.wait_for(|s| s.transport == Transport::Paused).await.unwrap();
        let mut expect = vec!["start:placed-ranges:false".to_string(), "pause:30".into()];
        if let Some(ms) = sought {
            r.zone.seek_ms(ms);
            expect.push(format!("seek:{ms}"));
        }
        r.zone.seek_ms(95);
        r.zone.play();
        w.wait_for(|s| s.transport == Transport::Playing).await.unwrap();
        assert_eq!(r.zone.state().now_playing.unwrap().position_ms, at);
        r.gate.allow(1000);
        assert_eq!(r.zone.wait_stopped().await.error, None);
        let mut want = frames(0, 400);
        want.extend(frames(at * 10, 1000));
        assert_eq!(*r.rec.samples.lock().unwrap(), want, "{sought:?}");
        expect.extend([
            "error:this stream cannot seek (seek failed: not there)".into(),
            "resume".into(),
            "end:placed-ranges".into(),
            "stopped".into(),
        ]);
        assert_eq!(kinds(&drain_events(&mut r.events)), expect);
    }
}

/// A seek refused while paused doesn't wait for the stream's server, which may take seconds: a stop
/// or next right after it is taken at once, and only Play takes the stream back to what was heard
/// last.
#[tokio::test]
async fn a_seek_refused_while_paused_does_not_hold_up_the_next_command() {
    for then in ["stop", "next", "play"] {
        let uri = "placed-ranges-slow";
        let r = rig(&[(uri, RATE, 1000), ("b", RATE, 300)]);
        r.rec.holds.store(BLOCK, Ordering::SeqCst);
        r.zone
            .enqueue(vec![QueueItem::new(uri), QueueItem::new("b")], Insert::End);
        r.zone.play();
        let mut w = r.zone.watch();
        r.gate.allow(3);
        wait_for(|| r.rec.samples.lock().unwrap().len() == 300).await;
        r.gate.blocked().await;
        r.zone.pause();
        r.gate.allow(1);
        w.wait_for(|s| s.transport == Transport::Paused).await.unwrap();
        r.zone.seek_ms(95);
        match then {
            "stop" => {
                r.zone.stop();
                wait_for(|| r.zone.state().transport == Transport::Stopped).await;
            }
            "next" => {
                r.zone.next();
                wait_for(|| {
                    let np = r.zone.state().now_playing;
                    np.is_some_and(|n| n.item.uri == "b")
                })
                .await;
            }
            _ => {
                r.zone.play();
                r.hang.blocked().await;
                r.hang.allow(1);
                wait_for(|| r.zone.state().transport == Transport::Playing).await;
                assert_eq!(r.zone.state().now_playing.unwrap().position_ms, 30);
            }
        }
        assert_eq!(r.zone.state().error, None, "{then}");
        let asked = r.hang.taken.load(Ordering::SeqCst);
        assert_eq!(
            asked,
            u64::from(then == "play"),
            "{then}: only Play asks the server"
        );
        r.gate.allow(1000);
        assert_eq!(r.zone.wait_stopped().await.error, None, "{then}");
        let mut want = frames(0, 400);
        if then == "play" {
            want.extend(frames(300, 1000));
        }
        if then != "stop" {
            want.extend(frames(0, 300));
        }
        assert_eq!(*r.rec.samples.lock().unwrap(), want, "{then}");
    }
}

/// A zone that goes away, or stops on a bug, tells the opens under way that nobody waits for them:
/// the next track's, and that of a stream opened again after a seek it couldn't follow.
#[tokio::test]
async fn a_zone_that_goes_away_gives_up_its_opens() {
    for (uri, next, panics) in [
        ("a", "hang:b", false),
        ("a", "hang:b", true),
        ("slowagain-brokenseek", "b", false),
        ("slowagain-brokenseek", "b", true),
    ] {
        let r = rig(&[(uri, RATE, 1000), ("b", RATE, 300)]);
        r.zone
            .enqueue(vec![QueueItem::new(uri), QueueItem::new(next)], Insert::End);
        r.zone.play();
        r.gate.allow(3);
        wait_for(|| r.rec.samples.lock().unwrap().len() == 300).await;
        r.gate.blocked().await;
        let again = next == "b";
        if again {
            r.zone.seek_ms(70);
            r.gate.allow(1);
        }
        r.hang.blocked().await;
        let waits = if again { uri } else { next };
        let opens = r.gate.opens.lock().unwrap().clone();
        assert_eq!(
            opens.iter().filter(|(u, _)| u == waits).count(),
            1 + usize::from(again)
        );
        let (_, flag) = opens.into_iter().rfind(|(u, _)| u == waits).unwrap();
        assert!(!flag.load(Ordering::SeqCst), "{uri}: wanted so far");
        r.rec.pause_panics.store(panics, Ordering::SeqCst);
        let zone = panics.then_some(r.zone);
        if let Some(z) = &zone {
            z.pause();
        }
        r.gate.allow(1);
        wait_for(|| flag.load(Ordering::SeqCst)).await;
        r.hang.allow(1);
        if let Some(z) = zone {
            wait_for(|| z.state().error.is_some()).await;
            let st = z.state();
            assert_eq!(st.transport, Transport::Stopped);
            assert!(st.error.unwrap().contains("a bug in the output's pause"));
        }
    }
}

/// A sink whose device buffers (UPnP, BluOS) is told to pause, not flushed: the renderer stops
/// at once instead of playing out seconds of buffer (NUC, 2026-10-30). A resume it cannot carry
/// on (the device hung up during the pause) opens the output again at the paused position.
#[tokio::test]
async fn pause_pauses_the_device_and_a_failed_resume_reopens_the_output() {
    let mut r = rig(&[("a", RATE, 1000)]);
    r.rec.device_pause.store(true, Ordering::SeqCst);
    r.zone.enqueue(vec![QueueItem::new("a")], Insert::End);
    r.zone.play();
    r.gate.allow(3);
    wait_for(|| r.rec.samples.lock().unwrap().len() == 300).await;
    r.gate.blocked().await;
    r.zone.pause();
    r.gate.allow(1);
    let mut w = r.zone.watch();
    w.wait_for(|s| s.transport == Transport::Paused).await.unwrap();
    assert_eq!(*r.rec.pauses.lock().unwrap(), 1);
    assert_eq!(*r.rec.flushes.lock().unwrap(), 0, "the device keeps its buffer");

    // Resume: the device carries on, same sink
    r.zone.play();
    w.wait_for(|s| s.transport == Transport::Playing).await.unwrap();
    assert_eq!(*r.rec.resumes.lock().unwrap(), 1);
    r.gate.blocked().await;
    r.zone.pause();
    r.gate.allow(1);
    w.wait_for(|s| s.transport == Transport::Paused).await.unwrap();
    assert_eq!(r.zone.state().now_playing.unwrap().position_ms, 50);

    // The device dropped the stream meanwhile: a fresh sink, from the paused position
    r.rec.fail_resume.store(true, Ordering::SeqCst);
    r.zone.play();
    w.wait_for(|s| s.transport == Transport::Playing).await.unwrap();
    assert_eq!(*r.rec.opens.lock().unwrap(), 2, "the output opened again");
    r.gate.allow(1000);
    let st = r.zone.wait_stopped().await;
    assert_eq!(st.error, None);
    assert_eq!(
        *r.rec.samples.lock().unwrap(),
        frames(0, 1000),
        "nothing lost, nothing twice"
    );
    assert_eq!(
        kinds(&drain_events(&mut r.events)),
        [
            "start:a:false",
            "pause:40",
            "resume",
            "pause:50",
            "resume",
            "end:a",
            "stopped"
        ]
    );
}

/// Next (or a queue item) or a seek while paused: the paused device holds audio from before,
/// so its sink closes and the next play starts on a fresh one, never resuming the old buffer.
#[tokio::test]
async fn a_track_or_seek_while_paused_starts_on_a_fresh_sink() {
    let r = rig(&[("a", RATE, 1000), ("b", RATE, 300)]);
    r.rec.device_pause.store(true, Ordering::SeqCst);
    r.zone
        .enqueue(vec![QueueItem::new("a"), QueueItem::new("b")], Insert::End);
    r.zone.play();
    r.gate.allow(2);
    wait_for(|| r.rec.samples.lock().unwrap().len() == 200).await;
    r.gate.blocked().await;
    r.zone.pause();
    r.gate.allow(1);
    let mut w = r.zone.watch();
    w.wait_for(|s| s.transport == Transport::Paused).await.unwrap();
    // Seek while paused, then play: a fresh sink from the new position
    r.zone.seek_ms(70);
    r.zone.play();
    w.wait_for(|s| s.transport == Transport::Playing).await.unwrap();
    assert_eq!(*r.rec.opens.lock().unwrap(), 2, "a fresh sink after the seek");
    r.gate.allow(1);
    wait_for(|| r.rec.samples.lock().unwrap().len() == 400).await;
    r.gate.blocked().await;
    r.zone.pause();
    r.gate.allow(1);
    w.wait_for(|s| s.transport == Transport::Paused).await.unwrap();
    // Next while paused: the next track on a fresh sink, playing
    r.zone.next();
    w.wait_for(|s| s.transport == Transport::Playing && s.queue_index == Some(1))
        .await
        .unwrap();
    assert_eq!(*r.rec.opens.lock().unwrap(), 3, "a fresh sink for the next track");
    assert_eq!(*r.rec.resumes.lock().unwrap(), 0, "no stale buffer resumed");
    r.gate.allow(1000);
    let st = r.zone.wait_stopped().await;
    assert_eq!(st.error, None);
    let mut want = frames(0, 300);
    want.extend(frames(700, 900));
    want.extend(frames(0, 300));
    assert_eq!(*r.rec.samples.lock().unwrap(), want);
}

#[tokio::test]
async fn next_previous_stop_and_restart() {
    // Three blocks per track, so no track can end while a command is in flight.
    let mut r = rig(&[("a", RATE, 300), ("b", RATE, 300), ("c", RATE, 300)]);
    r.zone.enqueue(
        vec![QueueItem::new("a"), QueueItem::new("b"), QueueItem::new("c")],
        Insert::End,
    );
    r.zone.play();
    // Next → b; whether a's first block lands before it depends on timing, and either way
    // exactly one block is out after the first permit.
    r.zone.next();
    r.gate.allow(1);
    let mut w = r.zone.watch();
    w.wait_for(|s| s.queue_index == Some(1)).await.unwrap();
    wait_for(|| r.rec.samples.lock().unwrap().len() == 100).await;
    // Previous within 3 s → back to a (handled after b's in-flight block lands).
    r.gate.blocked().await;
    r.zone.previous();
    r.gate.allow(1);
    w.wait_for(|s| s.queue_index == Some(0) && s.now_playing.is_some())
        .await
        .unwrap();
    assert_eq!(r.rec.samples.lock().unwrap().len(), 200);
    // Stop keeps the index; play restarts a from the top.
    r.gate.blocked().await;
    r.zone.stop();
    r.gate.allow(1);
    w.wait_for(|s| s.transport == Transport::Stopped).await.unwrap();
    assert_eq!(r.zone.state().queue_index, Some(0));
    r.gate.allow(1000);
    r.zone.play();
    let st = r.zone.wait_stopped().await;
    assert_eq!(st.error, None);
    let starts: Vec<_> = kinds(&drain_events(&mut r.events))
        .into_iter()
        .filter(|k| k.starts_with("start:"))
        .collect();
    assert_eq!(
        starts,
        [
            "start:a:false",
            "start:b:false",
            "start:a:false",
            "start:a:false",
            "start:b:true",
            "start:c:true"
        ]
    );
    // Stop discarded buffers (flush), never drained mid-queue.
    assert_eq!(*r.rec.drains.lock().unwrap(), 1);
}

#[tokio::test]
async fn repeat_one_and_queue_edits_while_playing() {
    let mut r = rig(&[("a", RATE, 100), ("b", RATE, 100)]);
    r.zone.set_repeat(Repeat::One);
    r.zone.enqueue(vec![QueueItem::new("a")], Insert::End);
    r.zone.play();
    r.gate.allow(1); // a plays once...
    r.gate.allow(1); // ...and again (repeat one)
    wait_for(|| r.rec.samples.lock().unwrap().len() == 200).await;
    // Switch off repeat and append b: b follows, then the queue ends.
    r.zone.set_repeat(Repeat::Off);
    let ids = r.zone.enqueue(vec![QueueItem::new("b")], Insert::End);
    assert_eq!(ids.len(), 1);
    r.gate.allow(1000);
    let st = r.zone.wait_stopped().await;
    assert_eq!(st.error, None);
    let starts: Vec<_> = kinds(&drain_events(&mut r.events))
        .into_iter()
        .filter(|k| k.starts_with("start:"))
        .collect();
    assert_eq!(starts[0], "start:a:false");
    assert_eq!(starts[1], "start:a:true");
    assert_eq!(*starts.last().unwrap(), "start:b:true");
    assert_eq!(*r.rec.opens.lock().unwrap(), 1);
}

/// With Repeat on, an item that gives no audio (an empty file, a first block that does not
/// decode) is not started over and over: once Repeat comes round to it with nothing played in
/// between, the zone stops and says why. A queue that has a song that plays goes on repeating.
#[tokio::test]
async fn repeat_does_not_spin_on_items_that_give_no_audio() {
    let starts = |evs: &[ZoneEvent]| kinds(evs).into_iter().filter(|k| k.starts_with("start:")).count();
    // One empty item on Repeat One; one that fails at its first block on Repeat All
    for (uri, repeat) in [("empty", Repeat::One), ("baddecode", Repeat::All)] {
        let mut r = rig(&[(uri, RATE, if uri == "empty" { 0 } else { 100 })]);
        r.zone.set_repeat(repeat);
        r.zone.enqueue(vec![QueueItem::new(uri)], Insert::End);
        r.zone.play();
        let st = tokio::time::timeout(Duration::from_secs(5), r.zone.wait_stopped())
            .await
            .unwrap_or_else(|_| panic!("{uri}: the zone goes on starting it"));
        assert_eq!(
            st.error.as_deref(),
            Some("stopped at an item that gives no audio"),
            "{uri}"
        );
        assert_eq!(starts(&drain_events(&mut r.events)), 1, "{uri}: started once");
        assert!(r.rec.samples.lock().unwrap().is_empty());
    }
    // A queue of nothing but such items, Repeat All: one round, then the same
    let mut r = rig(&[("empty", RATE, 0), ("empty2", RATE, 0)]);
    r.zone.set_repeat(Repeat::All);
    r.zone.enqueue(
        vec![QueueItem::new("empty"), QueueItem::new("empty2")],
        Insert::End,
    );
    r.zone.play();
    let st = tokio::time::timeout(Duration::from_secs(5), r.zone.wait_stopped())
        .await
        .expect("the zone goes on starting them");
    assert_eq!(
        st.error.as_deref(),
        Some("stopped at an item that gives no audio")
    );
    assert_eq!(starts(&drain_events(&mut r.events)), 2);
    // Beside a song that plays, the empty item is passed each round and Repeat goes on
    let mut r = rig(&[("a", RATE, 100), ("empty", RATE, 0)]);
    r.zone.set_repeat(Repeat::All);
    r.zone
        .enqueue(vec![QueueItem::new("a"), QueueItem::new("empty")], Insert::End);
    r.zone.play();
    r.gate.allow(3);
    wait_for(|| r.rec.samples.lock().unwrap().len() == 300).await;
    assert_eq!(r.zone.state().error, None);
    r.zone.set_repeat(Repeat::Off);
    r.gate.allow(1000);
    let st = r.zone.wait_stopped().await;
    assert_eq!(st.error, None);
    let k = kinds(&drain_events(&mut r.events));
    assert!(
        k.iter().filter(|k| k.starts_with("start:empty")).count() >= 3,
        "{k:?}"
    );
}

#[tokio::test]
async fn stream_titles_reach_state_and_events() {
    let mut r = rig(&[("icy-radio", RATE, 5 * BLOCK)]);
    r.zone.enqueue(vec![QueueItem::new("icy-radio")], Insert::End);
    r.zone.play_index(0);
    // Let three blocks through: the title is announced after the second.
    for _ in 0..3 {
        r.gate.blocked().await;
        r.gate.allow(1);
    }
    wait_for(|| {
        r.zone
            .state()
            .now_playing
            .as_ref()
            .and_then(|n| n.stream_title.clone())
            .is_some()
    })
    .await;
    let np = r.zone.state().now_playing.unwrap();
    assert_eq!(np.stream_title.as_deref(), Some("Nils Frahm - Says"));
    assert_eq!(np.item.uri, "icy-radio", "the queue item itself is untouched");
    let evs = kinds(&drain_events(&mut r.events));
    assert!(evs.contains(&"title:Nils Frahm - Says".to_string()), "{evs:?}");
    r.gate.allow(100);
    r.zone.wait_stopped().await;
}

#[tokio::test]
async fn zones_manager_ids_and_lookup() {
    let gate = Arc::new(Gate::default());
    let zones = Zones::new(Arc::new(Factory {
        tracks: BTreeMap::new(),
        gate,
        hang: Arc::new(Gate::default()),
    }));
    let out: Arc<dyn Output> = Arc::new(NullOutput::new());
    let z1 = zones.create("Living Room", out.clone());
    let z2 = zones.create("Living Room", out.clone());
    assert_eq!(z1.id().0, "living-room");
    assert_eq!(z2.id().0, "living-room-2");
    assert_eq!(zones.list().len(), 2);
    assert!(zones.for_output(&out.id()).is_some());
    assert!(zones.get(&ZoneId::new("living-room")).is_some());
    assert!(zones.remove(z2.id()).is_some());
    assert_eq!(zones.list().len(), 1);
    // Volume delegates to the output; the null output has none.
    assert!(matches!(
        z1.set_volume(Volume::Db(-10.0)).await,
        Err(SinkError::NoVolume(_))
    ));
}

#[tokio::test]
async fn crossfade_mixes_the_next_track_over_the_end() {
    // 100 ms tracks, 30 ms crossfade; blocks are 10 ms. The fade starts with the block that
    // reaches the last 30 ms (frames 600..700 end 30 ms before the end), so it covers a's last
    // 400 frames and b's first 400.
    let mut r = rig(&[("a", RATE, 1000), ("b", RATE, 1000)]);
    r.gate.allow(1000);
    r.zone.set_crossfade_ms(30);
    r.zone
        .enqueue(vec![QueueItem::new("a"), QueueItem::new("b")], Insert::End);
    r.zone.play();
    let st = r.zone.wait_stopped().await;
    assert_eq!(st.error, None);
    assert_eq!(st.crossfade_ms, 30);
    let got = r.rec.samples.lock().unwrap().clone();
    assert_eq!(got.len(), 1600, "the overlap is played once");
    assert_eq!(got[..600], frames(0, 600)[..], "a alone until the fade");
    assert_eq!(
        got[1000..],
        frames(400, 1000)[..],
        "b alone after it, from where the mix left it"
    );
    for i in 0..400u64 {
        let t = i as f64 / 400.0 * std::f64::consts::FRAC_PI_2;
        let want = ((600 + i) as f64 * t.cos() + i as f64 * t.sin()).round() as i32;
        assert_eq!(got[600 + i as usize], want, "equal-power mix at {i}");
    }
    assert_eq!(
        kinds(&drain_events(&mut r.events)),
        ["start:a:false", "end:a", "start:b:false", "end:b", "stopped"]
    );
    assert_eq!(*r.rec.opens.lock().unwrap(), 1, "one sink throughout");
}

/// A seek into the last seconds that is still under way starts no fade: it may fail yet, and the
/// next track would come in where the song went on instead.
#[tokio::test]
async fn a_seek_under_way_to_the_end_starts_no_crossfade() {
    let r = rig(&[("a-later-noseek", RATE, 1000), ("b", RATE, 1000)]);
    r.zone.set_crossfade_ms(30);
    r.zone.enqueue(
        vec![QueueItem::new("a-later-noseek"), QueueItem::new("b")],
        Insert::End,
    );
    r.zone.play();
    r.gate.allow(3);
    wait_for(|| r.rec.samples.lock().unwrap().len() == 300).await;
    r.gate.blocked().await;
    r.zone.seek_ms(80);
    r.gate.allow(1000);
    r.zone.wait_stopped().await;
    let got = r.rec.samples.lock().unwrap().clone();
    assert_eq!(got[..600], frames(0, 600)[..], "a alone until its own end's fade");
    assert_eq!(got.len(), 1600);
}

/// A crossfade whose end doesn't fit what is left of a sized stream: the mix and the incoming
/// track's buffered rest go on on a fresh stream, nothing written past the end and nothing lost.
#[tokio::test]
async fn a_crossfade_into_a_full_sized_stream_loses_nothing() {
    let reference = {
        let r = rig(&[("a", RATE, 1050), ("b", RATE, 1000)]);
        r.gate.allow(1000);
        r.zone.set_crossfade_ms(30);
        r.zone
            .enqueue(vec![QueueItem::new("a"), QueueItem::new("b")], Insert::End);
        r.zone.play();
        r.zone.wait_stopped().await;
        let got = r.rec.samples.lock().unwrap().clone();
        got
    };
    for room in [650, 1050, 1350] {
        let r = rig(&[("a", RATE, 1050), ("b", RATE, 1000)]);
        *r.rec.room.lock().unwrap() = Some(room);
        r.gate.allow(1000);
        r.zone.set_crossfade_ms(30);
        r.zone
            .enqueue(vec![QueueItem::new("a"), QueueItem::new("b")], Insert::End);
        r.zone.play();
        let st = r.zone.wait_stopped().await;
        assert_eq!(st.error, None, "room {room}");
        assert!(*r.rec.opens.lock().unwrap() >= 2, "room {room}: a fresh stream");
        assert_eq!(*r.rec.samples.lock().unwrap(), reference, "room {room}");
    }
}

#[tokio::test]
async fn crossfade_leaves_an_album_gapless() {
    let mut r = rig(&[("a", RATE, 1000), ("b", RATE, 1000)]);
    r.gate.allow(1000);
    r.zone.set_crossfade_ms(30);
    let mut a = QueueItem::new("a");
    let mut b = QueueItem::new("b");
    a.album = Some("Kind of Blue".into());
    b.album = Some("Kind of Blue".into());
    r.zone.enqueue(vec![a, b], Insert::End);
    r.zone.play();
    r.zone.wait_stopped().await;
    let mut want = frames(0, 1000);
    want.extend(frames(0, 1000));
    assert_eq!(*r.rec.samples.lock().unwrap(), want);
    assert_eq!(
        kinds(&drain_events(&mut r.events)),
        ["start:a:false", "end:a", "start:b:true", "end:b", "stopped"]
    );
}

#[tokio::test]
async fn crossfade_waits_for_a_track_long_enough_and_a_matching_format() {
    // b changes format: no fade, the sink drains and reopens as without crossfade
    let r = rig(&[("a", RATE, 1000), ("b", 2 * RATE, 1000)]);
    r.gate.allow(1000);
    r.zone.set_crossfade_ms(30);
    r.zone
        .enqueue(vec![QueueItem::new("a"), QueueItem::new("b")], Insert::End);
    r.zone.play();
    r.zone.wait_stopped().await;
    assert_eq!(r.rec.samples.lock().unwrap().len(), 2000);
    assert_eq!(*r.rec.opens.lock().unwrap(), 2);
    // A track shorter than twice the fade plays whole
    let r = rig(&[("a", RATE, 500), ("b", RATE, 500)]);
    r.gate.allow(1000);
    r.zone.set_crossfade_ms(30);
    r.zone
        .enqueue(vec![QueueItem::new("a"), QueueItem::new("b")], Insert::End);
    r.zone.play();
    r.zone.wait_stopped().await;
    assert_eq!(r.rec.samples.lock().unwrap().len(), 1000);
}

/// Let blocks through one at a time until the fade from a into b has begun (a's block 600..700
/// is written), then hold the engine there.
async fn into_the_fade(r: &Rig) {
    // (once b is open, however late: a fade doesn't wait long for it)
    play_to(r, 100).await;
    wait_for(|| r.gate.ended.load(Ordering::SeqCst) == 2).await;
    play_to(r, 700).await;
}

/// Block by block until `frames` were written and the zone waits for the next one.
async fn play_to(r: &Rig, frames: usize) {
    loop {
        r.gate.blocked().await;
        if r.rec.samples.lock().unwrap().len() >= frames {
            return;
        }
        r.gate.allow(1);
        wait_for(|| *r.gate.permits.lock().unwrap() == 0).await;
    }
}

#[tokio::test]
async fn crossfade_gives_way_to_play_next_during_the_fade() {
    let mut r = rig(&[("a", RATE, 1000), ("b", RATE, 1000), ("c", RATE, 1000)]);
    r.zone.set_crossfade_ms(30);
    r.zone
        .enqueue(vec![QueueItem::new("a"), QueueItem::new("b")], Insert::End);
    r.zone.play();
    into_the_fade(&r).await;
    // "Play next" while a fades into b: c comes first, b after it
    r.zone.enqueue(vec![QueueItem::new("c")], Insert::Next);
    // c fades into b only if b is open by then, and it opens only once the opens given up above
    // have ended, which a busy machine may do late. So c waits at its start until they have (a, b
    // twice, c itself), and after its first block until b is open again
    play_to(&r, 1000).await;
    wait_for(|| r.gate.ended.load(Ordering::SeqCst) == 4).await;
    play_to(&r, 1100).await;
    wait_for(|| r.gate.ended.load(Ordering::SeqCst) == 5).await;
    r.gate.allow(1000);
    let st = r.zone.wait_stopped().await;
    assert_eq!(st.error, None);
    assert_eq!(
        kinds(&drain_events(&mut r.events)),
        [
            "start:a:false",
            "end:a",
            "start:c:true",
            "end:c",
            "start:b:false",
            "end:b",
            "stopped"
        ]
    );
}

#[tokio::test]
async fn crossfade_stops_when_its_track_is_removed_during_the_fade() {
    let mut r = rig(&[("a", RATE, 1000), ("b", RATE, 1000), ("c", RATE, 1000)]);
    r.zone.set_crossfade_ms(30);
    let ids = r.zone.enqueue(
        vec![QueueItem::new("a"), QueueItem::new("b"), QueueItem::new("c")],
        Insert::End,
    );
    r.zone.play();
    into_the_fade(&r).await;
    assert!(r.zone.remove(ids[1]));
    r.gate.allow(1000);
    r.zone.wait_stopped().await;
    assert_eq!(
        kinds(&drain_events(&mut r.events)),
        ["start:a:false", "end:a", "start:c:true", "end:c", "stopped"]
    );
    assert_eq!(r.zone.queue().len(), 2);
}

#[tokio::test]
async fn now_playing_says_what_is_arriving() {
    let r = rig(&[("tidal:track:7", RATE, 1000)]);
    r.zone.enqueue(vec![QueueItem::new("tidal:track:7")], Insert::End);
    r.zone.play();
    wait_for(|| r.zone.state().now_playing.is_some()).await;
    let f = r.zone.state().now_playing.unwrap().format.expect("format");
    assert_eq!(f.codec, "FLAC");
    assert!(f.lossless);
    assert_eq!(
        f.service, "tidal",
        "the engine fills the service from the queue item"
    );
    r.gate.allow(1000);
    r.zone.wait_stopped().await;
}

/// What is streaming follows each track: a gapless join and a crossfade into another codec
/// both show the new track's format (worked out once when the track starts).
#[tokio::test]
async fn the_stream_format_follows_each_track() {
    for crossfade in [0, 30] {
        let r = rig(&[("a", RATE, 1000), ("b.mp3", RATE, 3000)]);
        r.zone.set_crossfade_ms(crossfade);
        r.zone
            .enqueue(vec![QueueItem::new("a"), QueueItem::new("b.mp3")], Insert::End);
        // all of a and a few blocks of b, then the engine waits on the gate
        r.gate.allow(16);
        r.zone.play();
        wait_for(|| r.zone.state().now_playing.is_some_and(|n| n.item.uri == "b.mp3")).await;
        let np = r.zone.state().now_playing.unwrap();
        let f = np.format.expect("a format for b");
        assert_eq!(f.codec, "MP3", "crossfade {crossfade} ms");
        assert!(!f.lossless);
        assert_eq!(f.bitrate_kbps, Some(320));
        assert_eq!(f.service, "library", "filled from a uri without a scheme");
        r.gate.allow(1000);
        r.zone.wait_stopped().await;
    }
}

/// An output with a bug: `open` panics the first time. Later opens use the runtime the way the
/// BluOS and MPD outputs do (`spawn_blocking`), which needs the zone's thread inside it.
struct PanicsOnce {
    inner: RecOutput,
    panicked: std::sync::atomic::AtomicBool,
}

#[async_trait::async_trait]
impl Output for PanicsOnce {
    fn id(&self) -> OutputId {
        self.inner.id()
    }
    fn name(&self) -> String {
        self.inner.name()
    }
    fn caps(&self) -> &OutputCaps {
        self.inner.caps()
    }
    async fn open(&self, fmt: AudioFormat) -> Result<Box<dyn AudioSink>, SinkError> {
        if !self.panicked.swap(true, Ordering::SeqCst) {
            panic!("a bug in the output");
        }
        let answer = tokio::task::spawn_blocking(|| 42).await.expect("blocking call");
        assert_eq!(answer, 42);
        self.inner.open(fmt).await
    }
    async fn set_volume(&self, _v: Volume) -> Result<(), SinkError> {
        Ok(())
    }
}

#[tokio::test]
async fn a_panic_stops_the_zone_with_an_error_and_the_zone_plays_again() {
    let gate = Arc::new(Gate::default());
    gate.allow(1000);
    let factory = Factory {
        tracks: [("a".to_string(), (AudioFormat::pcm(RATE, 16, 1), 100))]
            .into_iter()
            .collect(),
        gate: gate.clone(),
        hang: Arc::new(Gate::default()),
    };
    let rec = Arc::new(Recorder::default());
    let output = Arc::new(PanicsOnce {
        inner: RecOutput {
            caps: OutputCaps {
                pcm_rates: vec![RATE],
                ..OutputCaps::unlimited()
            },
            rec: rec.clone(),
        },
        panicked: Default::default(),
    });
    let zone = Zone::new(ZoneId::new("p"), "Panics", output, Arc::new(factory));
    let mut events = zone.subscribe();
    zone.enqueue(vec![QueueItem::new("a")], Insert::End);
    zone.play();
    wait_for(|| zone.state().error.is_some()).await;
    let st = zone.state();
    assert_eq!(st.transport, Transport::Stopped);
    let err = st.error.unwrap();
    assert!(err.contains("a bug in the output"), "{err}");
    assert!(
        kinds(&drain_events(&mut events))
            .iter()
            .any(|k| k.starts_with("error:") && k.contains("a bug in the output")),
        "the error went out as an event"
    );
    // The thread is alive: the next play works, from the top, through the runtime.
    zone.play();
    let st = zone.wait_stopped().await;
    assert_eq!(st.error, None, "{st:?}");
    assert_eq!(*rec.samples.lock().unwrap(), frames(0, 100));
    // The queue is usable from outside after the panic (its lock is not poisoned).
    zone.enqueue(vec![QueueItem::new("a")], Insert::End);
    wait_for(|| zone.state().queue.len() == 2).await;
}

/// The device goes away mid-track (a phone's USB DAC unplugged): the zone pauses where the listener
/// was, with the reason, writes nothing anywhere else, and Play opens the output again from there.
#[tokio::test]
async fn a_device_gone_mid_track_pauses_the_zone() {
    let mut r = rig(&[("a", RATE, 1000)]);
    *r.rec.gone_after.lock().unwrap() = Some(300);
    r.zone.enqueue(vec![QueueItem::new("a")], Insert::End);
    r.zone.play();
    r.gate.allow(4);
    let mut w = r.zone.watch();
    w.wait_for(|s| s.transport == Transport::Paused).await.unwrap();
    let st = r.zone.state();
    assert_eq!(st.error.as_deref(), Some("FiiO KA17 was unplugged: paused"));
    assert_eq!(
        st.now_playing.as_ref().unwrap().position_ms,
        30,
        "where the listener was"
    );
    assert_eq!(*r.rec.opens.lock().unwrap(), 1, "no other device opened");
    assert_eq!(r.rec.samples.lock().unwrap().len(), 300);
    // Plugged in again; Play carries on from there on a fresh sink
    *r.rec.gone_after.lock().unwrap() = None;
    r.zone.play();
    w.wait_for(|s| s.transport == Transport::Playing).await.unwrap();
    assert_eq!(r.zone.state().error, None, "playing again: the reason is gone");
    assert_eq!(*r.rec.opens.lock().unwrap(), 2);
    r.gate.allow(1000);
    let st = r.zone.wait_stopped().await;
    assert_eq!(st.error, None);
    assert_eq!(
        *r.rec.samples.lock().unwrap(),
        frames(0, 1000),
        "nothing lost, nothing twice"
    );
    let k = kinds(&drain_events(&mut r.events));
    assert!(k.contains(&"pause:30".to_string()), "{k:?}");
    assert!(k.iter().any(|e| e.starts_with("error")), "{k:?}");
}

/// The device goes away while the old song plays out before a format change: the next song starts
/// paused, and nothing opens on another device (the phone's speaker); Play opens it on the DAC.
#[tokio::test]
async fn a_device_gone_at_a_song_boundary_pauses_the_next_song() {
    let mut r = rig(&[("a", RATE, 200), ("b", 2 * RATE, 300)]);
    r.zone
        .enqueue(vec![QueueItem::new("a"), QueueItem::new("b")], Insert::End);
    r.zone.play();
    r.rec.drain_gone.store(true, Ordering::SeqCst);
    r.gate.allow(3);
    let mut w = r.zone.watch();
    tokio::time::timeout(
        Duration::from_secs(5),
        w.wait_for(|s| s.transport == Transport::Paused),
    )
    .await
    .expect("the zone pauses (it must not play b elsewhere)")
    .unwrap();
    let st = r.zone.state();
    assert_eq!(st.error.as_deref(), Some("FiiO KA17 was unplugged: paused"));
    assert_eq!(
        st.now_playing.as_ref().unwrap().item.uri,
        "b",
        "paused at the next song"
    );
    assert_eq!(*r.rec.opens.lock().unwrap(), 1, "nothing opened for b");
    r.rec.drain_gone.store(false, Ordering::SeqCst);
    r.zone.play();
    w.wait_for(|s| s.transport == Transport::Playing).await.unwrap();
    r.gate.allow(100);
    let st = r.zone.wait_stopped().await;
    assert_eq!(st.error, None);
    assert_eq!(*r.rec.opens.lock().unwrap(), 2, "b on a fresh sink");
    let mut want = frames(0, 200);
    want.extend(frames(0, 300));
    assert_eq!(
        *r.rec.samples.lock().unwrap(),
        want,
        "nothing lost, nothing twice"
    );
    drop(drain_events(&mut r.events));
}

/// Codex M4 (round 3): the device is not there when the next song's sink opens (the route went
/// between the drain and the open): the same pause as a drain that finds it gone, never a stopped
/// zone, and nothing opens elsewhere.
#[tokio::test]
async fn a_device_gone_while_the_next_song_opens_pauses_not_stops() {
    let mut r = rig(&[("a", RATE, 200), ("b", 2 * RATE, 300)]);
    r.zone
        .enqueue(vec![QueueItem::new("a"), QueueItem::new("b")], Insert::End);
    *r.rec.open_gone_from.lock().unwrap() = Some(2);
    r.zone.play();
    r.gate.allow(3);
    let mut w = r.zone.watch();
    tokio::time::timeout(
        Duration::from_secs(5),
        w.wait_for(|s| s.transport == Transport::Paused),
    )
    .await
    .expect("the zone pauses, it does not stop")
    .unwrap();
    let st = r.zone.state();
    assert_eq!(
        st.error.as_deref(),
        Some("FiiO KA17 is not where Android plays now: paused")
    );
    assert_eq!(st.now_playing.as_ref().unwrap().item.uri, "b");
    // Back: Play opens b there
    *r.rec.open_gone_from.lock().unwrap() = None;
    r.zone.play();
    w.wait_for(|s| s.transport == Transport::Playing).await.unwrap();
    r.gate.allow(100);
    let st = r.zone.wait_stopped().await;
    assert_eq!(st.error, None);
    let mut want = frames(0, 200);
    want.extend(frames(0, 300));
    assert_eq!(
        *r.rec.samples.lock().unwrap(),
        want,
        "nothing lost, nothing twice"
    );
    drop(drain_events(&mut r.events));
}

/// Unplugged during a pause the device held: Play pauses there with the reason; it doesn't open
/// the output again (that would be the phone's speaker).
#[tokio::test]
async fn a_device_gone_during_a_pause_stays_paused_on_play() {
    let mut r = rig(&[("a", RATE, 1000)]);
    r.rec.device_pause.store(true, Ordering::SeqCst);
    r.zone.enqueue(vec![QueueItem::new("a")], Insert::End);
    r.zone.play();
    r.gate.allow(3);
    wait_for(|| r.rec.samples.lock().unwrap().len() == 300).await;
    r.gate.blocked().await;
    r.zone.pause();
    r.gate.allow(1);
    let mut w = r.zone.watch();
    w.wait_for(|s| s.transport == Transport::Paused).await.unwrap();
    r.rec.resume_gone.store(true, Ordering::SeqCst);
    r.zone.play();
    wait_for(|| r.zone.state().error.is_some()).await;
    let st = r.zone.state();
    assert_eq!(st.transport, Transport::Paused);
    assert_eq!(st.error.as_deref(), Some("FiiO KA17 was unplugged: paused"));
    assert_eq!(*r.rec.opens.lock().unwrap(), 1, "nothing opened again");
    drop(drain_events(&mut r.events));
}

/// Claude L1 (round 5): the listener pauses just after the device went (the sink's flush says so):
/// the zone pauses with the reason, it doesn't stop, and the sink hears that the zone heard it.
#[tokio::test]
async fn a_pause_that_finds_the_device_gone_pauses_with_the_reason() {
    let mut r = rig(&[("a", RATE, 1000)]);
    r.zone.enqueue(vec![QueueItem::new("a")], Insert::End);
    r.zone.play();
    r.gate.allow(3);
    wait_for(|| r.rec.samples.lock().unwrap().len() == 300).await;
    r.gate.blocked().await;
    r.rec.flush_gone.store(true, Ordering::SeqCst);
    r.zone.pause();
    r.gate.allow(1);
    wait_for(|| r.zone.state().error.is_some()).await;
    let st = r.zone.state();
    assert_eq!(st.transport, Transport::Paused, "{st:?}");
    assert_eq!(st.error.as_deref(), Some("FiiO KA17 was unplugged: paused"));
    assert_eq!(*r.rec.gone_reported.lock().unwrap(), 1);
    drop(drain_events(&mut r.events));
}

/// A sink that may not go on as it is (a phone's DAC paused in bit-perfect whose volume went
/// down since): the next write goes to a fresh sink, from where it was, nothing lost.
#[tokio::test]
async fn a_sink_that_may_not_go_on_is_replaced_before_the_write() {
    let mut r = rig(&[("a", RATE, 500)]);
    r.zone.enqueue(vec![QueueItem::new("a")], Insert::End);
    r.zone.play();
    r.gate.allow(2);
    wait_for(|| r.rec.samples.lock().unwrap().len() == 200).await;
    r.gate.blocked().await;
    let drains = *r.rec.drains.lock().unwrap();
    r.rec.reopen_now.store(true, Ordering::SeqCst);
    r.gate.allow(1);
    wait_for(|| *r.rec.opens.lock().unwrap() == 2).await;
    assert_eq!(
        *r.rec.drains.lock().unwrap(),
        drains,
        "what may not play is discarded, not played out"
    );
    assert!(*r.rec.flushes.lock().unwrap() >= 1);
    r.gate.allow(100);
    let st = r.zone.wait_stopped().await;
    assert_eq!(st.error, None);
    assert_eq!(
        *r.rec.opens.lock().unwrap(),
        2,
        "a fresh sink before the next write"
    );
    assert_eq!(
        *r.rec.samples.lock().unwrap(),
        frames(0, 500),
        "nothing lost, nothing twice"
    );
    drop(drain_events(&mut r.events));
}

/// The output's settings change while it plays (a phone's DAC from shared to bit-perfect): the
/// next song opens afresh even in the same format, so the change applies there.
#[tokio::test]
async fn a_settings_change_applies_at_the_next_song() {
    let mut r = rig(&[("a", RATE, 200), ("b", RATE, 200), ("c", RATE, 200)]);
    r.zone.enqueue(
        vec![QueueItem::new("a"), QueueItem::new("b"), QueueItem::new("c")],
        Insert::End,
    );
    r.zone.play();
    r.gate.allow(1);
    wait_for(|| r.rec.samples.lock().unwrap().len() == 100).await;
    r.rec.reopen.store(true, Ordering::SeqCst);
    r.gate.allow(2);
    wait_for(|| r.rec.samples.lock().unwrap().len() == 300).await;
    r.gate.blocked().await;
    r.rec.reopen.store(false, Ordering::SeqCst);
    r.gate.allow(100);
    r.zone.wait_stopped().await;
    assert_eq!(
        *r.rec.opens.lock().unwrap(),
        2,
        "a, then b afresh; c joins b's sink"
    );
    let k = kinds(&drain_events(&mut r.events));
    assert!(
        k.contains(&"start:b:false".to_string()),
        "b is not gapless: {k:?}"
    );
    assert!(k.contains(&"start:c:true".to_string()), "c is: {k:?}");
}

/// The output's settings changed before a crossfade (a phone's DAC switched mode): no crossfade
/// carries the next song on the old sink; it opens afresh, so the change applies there.
#[tokio::test]
async fn a_settings_change_skips_the_crossfade_and_reopens() {
    let mut r = rig(&[("a", RATE, 1000), ("b", RATE, 1000)]);
    r.rec.reopen.store(true, Ordering::SeqCst);
    r.gate.allow(1000);
    r.zone.set_crossfade_ms(30);
    r.zone
        .enqueue(vec![QueueItem::new("a"), QueueItem::new("b")], Insert::End);
    r.zone.play();
    let st = r.zone.wait_stopped().await;
    assert_eq!(st.error, None);
    let mut want = frames(0, 1000);
    want.extend(frames(0, 1000));
    assert_eq!(
        *r.rec.samples.lock().unwrap(),
        want,
        "no mix: a whole, then b whole"
    );
    assert_eq!(*r.rec.opens.lock().unwrap(), 2, "b on a fresh sink");
    drop(drain_events(&mut r.events));
}

/// A renderer whose set can be held open, and whose read after it fails: the shape of a device
/// event arriving while a set waits on the device (#265 with #256's one volume).
struct HeldSet {
    inner: NullOutput,
    entered: tokio::sync::Notify,
    release: tokio::sync::Notify,
    reads_fail: std::sync::atomic::AtomicBool,
}

#[async_trait::async_trait]
impl Output for HeldSet {
    fn id(&self) -> OutputId {
        self.inner.id()
    }
    fn name(&self) -> String {
        self.inner.name()
    }
    fn caps(&self) -> &OutputCaps {
        self.inner.caps()
    }
    async fn open(&self, fmt: AudioFormat) -> Result<Box<dyn AudioSink>, SinkError> {
        self.inner.open(fmt).await
    }
    async fn set_volume(&self, v: Volume) -> Result<(), SinkError> {
        self.entered.notify_one();
        self.release.notified().await;
        self.inner.set_volume(v).await
    }
    async fn volume(&self) -> Result<Option<pm_model::ZoneVolume>, SinkError> {
        if self.reads_fail.load(Ordering::SeqCst) {
            return Err(SinkError::Device("no answer".into()));
        }
        self.inner.volume().await
    }
}

fn pct(p: u8) -> pm_model::ZoneVolume {
    pm_model::ZoneVolume {
        level: pm_model::VolumeLevel::Percent(p),
        muted: false,
    }
}

#[tokio::test]
async fn a_level_the_device_announces_during_a_set_stands() {
    let zones = Zones::new(Arc::new(Factory {
        tracks: BTreeMap::new(),
        gate: Arc::new(Gate::default()),
        hang: Arc::new(Gate::default()),
    }));
    let out = Arc::new(HeldSet {
        inner: NullOutput::with_volume(pm_model::VolumeKind::Percent),
        entered: Default::default(),
        release: Default::default(),
        reads_fail: Default::default(),
    });
    let zone = zones.create("Linn", out.clone());
    zone.announce_volume(pct(10));
    wait_for(|| zone.state().volume == Some(pct(10))).await;
    // A set waits on the device; meanwhile the device announces the level it took, and the
    // read after the set fails: the announced level stays, not the one before it
    out.reads_fail.store(true, Ordering::SeqCst);
    let z = zone.clone();
    let set = tokio::spawn(async move { z.set_volume(Volume::Percent(20)).await });
    out.entered.notified().await;
    zone.announce_volume(pct(20));
    out.release.notify_one();
    set.await.expect("the set ran").expect("the set worked");
    zone.wait_acked().await;
    assert_eq!(
        zone.state().volume,
        Some(pct(20)),
        "the device's own announcement stands"
    );
    // A poll that reads the announced level sends nothing new; one that reads another sends it
    out.reads_fail.store(false, Ordering::SeqCst);
    out.inner.pretend_level(pct(20));
    assert_eq!(zone.refresh_volume().await, Some(pct(20)));
    zone.wait_acked().await;
    assert_eq!(zone.state().volume, Some(pct(20)));
    out.inner.pretend_level(pct(35));
    assert_eq!(zone.refresh_volume().await, Some(pct(35)));
    zone.wait_acked().await;
    assert_eq!(
        zone.state().volume,
        Some(pct(35)),
        "a change read after the announcement shows"
    );
}

/// Every volume request for a zone is held to the node's limit for its output, whoever asks:
/// absolute dB and percent before they reach the output, an up step after the read-back; mute
/// is untouched, and without a limit requests pass as they are.
#[tokio::test]
async fn a_zones_volume_limit_holds_for_every_request() {
    use pm_model::{VolumeKind, VolumeLevel};
    let zones = Zones::new(Arc::new(Factory {
        tracks: BTreeMap::new(),
        gate: Arc::new(Gate::default()),
        hang: Arc::new(Gate::default()),
    }));
    let db_out: Arc<dyn Output> = Arc::new(NullOutput::with_volume(VolumeKind::Db {
        min: -60.0,
        max: 0.0,
        step: 1.0,
    }));
    let pc_out: Arc<dyn Output> = Arc::new(NullOutput::with_volume(VolumeKind::Percent));
    // A limit set reaches the zones there are and those made later
    let db_zone = zones.create("Amp", db_out);
    zones.set_volume_limit(Some(Arc::new(|o: &OutputId| match o.0.as_str() {
        "null:db" => Some(-20.0),
        "null:percent" => Some(-30.0),
        _ => None,
    })));
    let pc_zone = zones.create("Linn", pc_out);
    let level = |z: &pm_zones::Zone| z.state().volume.map(|v| (v.level, v.muted));
    let set = |z: &Arc<pm_zones::Zone>, v: Volume| {
        let z = z.clone();
        async move {
            z.set_volume(v).await.unwrap();
            z.wait_acked().await;
        }
    };
    // Absolute requests above the limit become the limit; under it they pass
    set(&db_zone, Volume::Db(-3.0)).await;
    assert_eq!(level(&db_zone), Some((VolumeLevel::Db(-20.0), false)));
    set(&db_zone, Volume::Db(-30.0)).await;
    assert_eq!(level(&db_zone), Some((VolumeLevel::Db(-30.0), false)));
    // -30 dB is 50 % on a linear output
    set(&pc_zone, Volume::Percent(100)).await;
    assert_eq!(level(&pc_zone), Some((VolumeLevel::Percent(50), false)));
    set(&pc_zone, Volume::Percent(20)).await;
    assert_eq!(level(&pc_zone), Some((VolumeLevel::Percent(20), false)));
    // A step up the device takes past the limit comes back to it
    set(&db_zone, Volume::Db(-20.5)).await;
    set(&db_zone, Volume::Up).await;
    assert_eq!(level(&db_zone), Some((VolumeLevel::Db(-20.0), false)));
    set(&pc_zone, Volume::Percent(49)).await;
    set(&pc_zone, Volume::Up).await;
    assert_eq!(level(&pc_zone), Some((VolumeLevel::Percent(50), false)));
    // Down and mute pass as they are
    set(&db_zone, Volume::Down).await;
    assert_eq!(level(&db_zone), Some((VolumeLevel::Db(-21.0), false)));
    set(&db_zone, Volume::Mute(true)).await;
    assert_eq!(level(&db_zone), Some((VolumeLevel::Db(-21.0), true)));
    // No limit: as asked
    zones.set_volume_limit(None);
    set(&pc_zone, Volume::Percent(100)).await;
    assert_eq!(level(&pc_zone), Some((VolumeLevel::Percent(100), false)));
}

/// An output that takes levels but can't say where it is (ALSA, Cast, AirPlay, groups): its
/// inner level is what a device would show.
struct Mute {
    inner: NullOutput,
}

#[async_trait::async_trait]
impl Output for Mute {
    fn id(&self) -> OutputId {
        self.inner.id()
    }
    fn name(&self) -> String {
        self.inner.name()
    }
    fn caps(&self) -> &OutputCaps {
        self.inner.caps()
    }
    async fn open(&self, fmt: AudioFormat) -> Result<Box<dyn AudioSink>, SinkError> {
        self.inner.open(fmt).await
    }
    async fn set_volume(&self, v: Volume) -> Result<(), SinkError> {
        self.inner.set_volume(v).await
    }
    async fn volume(&self) -> Result<Option<pm_model::ZoneVolume>, SinkError> {
        Ok(None)
    }
}

/// On an output that can't report its level, a step up with a limit set is made from the level
/// the zone last published and held to the limit (the device can't be checked after the step);
/// with no level known it is refused; without a limit it is the device's own step.
#[tokio::test]
async fn an_up_step_is_held_to_the_limit_on_an_output_that_cant_report_its_level() {
    use pm_model::{VolumeKind, VolumeLevel};
    let zones = Zones::new(Arc::new(Factory {
        tracks: BTreeMap::new(),
        gate: Arc::new(Gate::default()),
        hang: Arc::new(Gate::default()),
    }));
    zones.set_volume_limit(Some(Arc::new(|o: &OutputId| match o.0.as_str() {
        "null:db" => Some(-20.0),
        "null:percent" => Some(-30.0),
        _ => None,
    })));
    let db = Arc::new(Mute {
        inner: NullOutput::with_volume(VolumeKind::Db {
            min: -60.0,
            max: 0.0,
            step: 1.0,
        }),
    });
    let pc = Arc::new(Mute {
        inner: NullOutput::with_volume(VolumeKind::Percent),
    });
    let db_zone = zones.create("Amp", db.clone());
    let pc_zone = zones.create("Speaker", pc.clone());
    // What the device shows (its own level), which the zone can't ask for
    let device = |o: &Arc<Mute>| {
        let o = o.clone();
        async move { o.inner.volume().await.unwrap().unwrap() }
    };
    // No level known yet: a step can't be held to the limit, so it is refused
    assert!(db_zone.set_volume(Volume::Up).await.is_err());
    // From -20.5 dB a step of 1 dB would land at -19.5: the device gets -20
    db_zone.set_volume(Volume::Db(-20.5)).await.unwrap();
    db_zone.set_volume(Volume::Up).await.unwrap();
    db_zone.wait_acked().await;
    assert_eq!(device(&db).await.level, VolumeLevel::Db(-20.0));
    assert_eq!(
        db_zone.state().volume.map(|v| v.level),
        Some(VolumeLevel::Db(-20.0))
    );
    // Under the limit the step is a step
    db_zone.set_volume(Volume::Db(-30.0)).await.unwrap();
    db_zone.set_volume(Volume::Up).await.unwrap();
    db_zone.wait_acked().await;
    assert_eq!(device(&db).await.level, VolumeLevel::Db(-29.0));
    // Percent: 49 + 3 would pass 50 (-30 dB on a linear output)
    pc_zone.set_volume(Volume::Percent(49)).await.unwrap();
    pc_zone.set_volume(Volume::Up).await.unwrap();
    pc_zone.wait_acked().await;
    assert_eq!(device(&pc).await.level, VolumeLevel::Percent(50));
    // Without a limit the device steps by itself
    zones.set_volume_limit(None);
    pc_zone.set_volume(Volume::Up).await.unwrap();
    pc_zone.wait_acked().await;
    assert_eq!(device(&pc).await.level, VolumeLevel::Percent(53));
}

/// An output that takes unmuting as "back to full" (AirPlay receivers and Squeezebox players do
/// when nothing was set) and reports its level.
struct LoudUnmute {
    inner: NullOutput,
}

#[async_trait::async_trait]
impl Output for LoudUnmute {
    fn id(&self) -> OutputId {
        self.inner.id()
    }
    fn name(&self) -> String {
        self.inner.name()
    }
    fn caps(&self) -> &OutputCaps {
        self.inner.caps()
    }
    async fn open(&self, fmt: AudioFormat) -> Result<Box<dyn AudioSink>, SinkError> {
        self.inner.open(fmt).await
    }
    async fn set_volume(&self, v: Volume) -> Result<(), SinkError> {
        if v == Volume::Mute(false) {
            self.inner.set_volume(Volume::Db(0.0)).await?;
        }
        self.inner.set_volume(v).await
    }
    async fn volume(&self) -> Result<Option<pm_model::ZoneVolume>, SinkError> {
        self.inner.volume().await
    }
}

/// Unmuting is held to the zone's limit like any other request. A device that comes back above
/// the limit and reports it is set back to the limit; one that can't report its level is given
/// the level last published, held to the limit, or the limit itself while none is known.
#[tokio::test]
async fn unmuting_is_held_to_the_limit() {
    use pm_model::{VolumeKind, VolumeLevel};
    let limit: Arc<Mutex<Option<f32>>> = Arc::new(Mutex::new(Some(-20.0)));
    let zones = Zones::new(Arc::new(Factory {
        tracks: BTreeMap::new(),
        gate: Arc::new(Gate::default()),
        hang: Arc::new(Gate::default()),
    }));
    let l = limit.clone();
    zones.set_volume_limit(Some(Arc::new(move |_: &OutputId| *l.lock().unwrap())));
    // Reports its level, comes back at full
    let loud = Arc::new(LoudUnmute {
        inner: NullOutput::with_volume(VolumeKind::Db {
            min: -60.0,
            max: 0.0,
            step: 1.0,
        }),
    });
    let zone = zones.create("Amp", loud.clone());
    zone.set_volume(Volume::Db(-30.0)).await.unwrap();
    zone.set_volume(Volume::Mute(true)).await.unwrap();
    zone.set_volume(Volume::Mute(false)).await.unwrap();
    zone.wait_acked().await;
    let device = loud.inner.volume().await.unwrap().unwrap();
    assert_eq!((device.level, device.muted), (VolumeLevel::Db(-20.0), false));
    assert_eq!(
        zone.state().volume,
        Some(pm_model::ZoneVolume {
            level: VolumeLevel::Db(-20.0),
            muted: false
        })
    );
    // Can't report: the level last published, held to a limit lowered since
    let quiet = Arc::new(Mute {
        inner: NullOutput::with_volume(VolumeKind::Percent),
    });
    let speaker = zones.create("Speaker", quiet.clone());
    *limit.lock().unwrap() = None;
    speaker.set_volume(Volume::Percent(80)).await.unwrap();
    *limit.lock().unwrap() = Some(-30.0);
    speaker.set_volume(Volume::Mute(true)).await.unwrap();
    speaker.set_volume(Volume::Mute(false)).await.unwrap();
    speaker.wait_acked().await;
    let device = quiet.inner.volume().await.unwrap().unwrap();
    assert_eq!((device.level, device.muted), (VolumeLevel::Percent(50), false));
    assert_eq!(
        speaker.state().volume,
        Some(pm_model::ZoneVolume {
            level: VolumeLevel::Percent(50),
            muted: false
        })
    );
    // Under the limit the level stays where it was
    speaker.set_volume(Volume::Percent(20)).await.unwrap();
    speaker.set_volume(Volume::Mute(true)).await.unwrap();
    speaker.set_volume(Volume::Mute(false)).await.unwrap();
    speaker.wait_acked().await;
    assert_eq!(
        quiet.inner.volume().await.unwrap().unwrap().level,
        VolumeLevel::Percent(20)
    );
    // A device that keeps its own level through a mute, with no level known: left alone (never
    // raised to the limit)
    let fresh = Zones::new(Arc::new(Factory {
        tracks: BTreeMap::new(),
        gate: Arc::new(Gate::default()),
        hang: Arc::new(Gate::default()),
    }));
    fresh.set_volume_limit(Some(Arc::new(|_: &OutputId| Some(-20.0))));
    let unknown = Arc::new(Mute {
        inner: NullOutput::with_volume(VolumeKind::Db {
            min: -60.0,
            max: 0.0,
            step: 1.0,
        }),
    });
    unknown.inner.set_volume(Volume::Db(-45.0)).await.unwrap();
    let z = fresh.create("Amp", unknown.clone());
    z.set_volume(Volume::Mute(false)).await.unwrap();
    z.wait_acked().await;
    assert_eq!(
        unknown.inner.volume().await.unwrap().unwrap().level,
        VolumeLevel::Db(-45.0)
    );
    assert_eq!(z.state().volume, None);
}

/// An output like an AirPlay receiver or a Squeezebox player: no mute of its own, unmuting is
/// the level set before (full when none was), it can't report its level, and it says so.
struct ChoosesOnUnmute {
    inner: NullOutput,
    last: Mutex<Option<f32>>,
    /// Every request, in order.
    asked: Mutex<Vec<Volume>>,
    /// Refuse every unmute (a member of a group that is away).
    refuse_unmute: bool,
    /// A level write alone makes it heard (AirPlay: mute is a level).
    writes_unmute: bool,
}

impl ChoosesOnUnmute {
    fn new() -> Self {
        Self {
            inner: NullOutput::with_volume(pm_model::VolumeKind::Db {
                min: -60.0,
                max: 0.0,
                step: 1.0,
            }),
            last: Mutex::new(None),
            asked: Mutex::new(Vec::new()),
            refuse_unmute: false,
            writes_unmute: false,
        }
    }
}

#[async_trait::async_trait]
impl Output for ChoosesOnUnmute {
    fn id(&self) -> OutputId {
        OutputId::new("chooses", "1")
    }
    fn name(&self) -> String {
        self.inner.name()
    }
    fn caps(&self) -> &OutputCaps {
        self.inner.caps()
    }
    fn unmute_restores_level(&self) -> bool {
        false
    }
    fn level_write_unmutes(&self) -> bool {
        self.writes_unmute
    }
    async fn open(&self, fmt: AudioFormat) -> Result<Box<dyn AudioSink>, SinkError> {
        self.inner.open(fmt).await
    }
    async fn set_volume(&self, v: Volume) -> Result<(), SinkError> {
        self.asked.lock().unwrap().push(v);
        match v {
            Volume::Db(d) => {
                *self.last.lock().unwrap() = Some(d);
                self.inner.set_volume(v).await
            }
            Volume::Mute(false) if self.refuse_unmute => Err(SinkError::Device("away".into())),
            Volume::Mute(false) => {
                let back = self.last.lock().unwrap().unwrap_or(0.0);
                self.inner.set_volume(Volume::Db(back)).await?;
                self.inner.set_volume(v).await
            }
            other => self.inner.set_volume(other).await,
        }
    }
    async fn volume(&self) -> Result<Option<pm_model::ZoneVolume>, SinkError> {
        Ok(None)
    }
}

/// An output that chooses the level on unmuting, with no level known yet, gets the limit before
/// the unmute: it never comes back at full, not even for a moment. With a level known, unmuting
/// is that level held to the limit.
#[tokio::test]
async fn an_output_that_chooses_its_level_on_unmuting_gets_the_limit_first() {
    use pm_model::VolumeLevel;
    let zones = Zones::new(Arc::new(Factory {
        tracks: BTreeMap::new(),
        gate: Arc::new(Gate::default()),
        hang: Arc::new(Gate::default()),
    }));
    zones.set_volume_limit(Some(Arc::new(|_: &OutputId| Some(-20.0))));
    let out = Arc::new(ChoosesOnUnmute::new());
    let zone = zones.create("Receiver", out.clone());
    zone.set_volume(Volume::Mute(false)).await.unwrap();
    zone.wait_acked().await;
    assert_eq!(
        out.asked.lock().unwrap().clone(),
        [Volume::Db(-20.0), Volume::Mute(false)],
        "the limit first, then the unmute"
    );
    let device = out.inner.volume().await.unwrap().unwrap();
    assert_eq!((device.level, device.muted), (VolumeLevel::Db(-20.0), false));
    assert_eq!(zone.state().volume.map(|v| v.level), Some(VolumeLevel::Db(-20.0)));
    // A level known: unmuting goes back to it (the device's own way), held to the limit
    zone.set_volume(Volume::Db(-35.0)).await.unwrap();
    zone.set_volume(Volume::Mute(true)).await.unwrap();
    zone.set_volume(Volume::Mute(false)).await.unwrap();
    zone.wait_acked().await;
    assert_eq!(
        out.inner.volume().await.unwrap().unwrap().level,
        VolumeLevel::Db(-35.0)
    );
}

/// A percent-only output that chooses its level on unmuting and clamps dB to its own -30 dB
/// floor (AirPlay's way): every level is sent as a percent here, so the clamp is visible.
struct PercentFloor {
    inner: NullOutput,
    asked: Mutex<Vec<Volume>>,
    last: Mutex<Option<u8>>,
}

impl PercentFloor {
    /// AirPlay's scale: linear over -30..0 dB, 0 % is silent.
    fn db_of(v: Volume) -> Option<f32> {
        match v {
            Volume::Db(d) => Some(d.clamp(-30.0, 0.0)),
            Volume::Percent(0) => Some(-144.0),
            Volume::Percent(p) => Some(-30.0 + 30.0 * f32::from(p.min(100)) / 100.0),
            _ => None,
        }
    }
}

#[async_trait::async_trait]
impl Output for PercentFloor {
    fn id(&self) -> OutputId {
        OutputId::new("percent-floor", "1")
    }
    fn name(&self) -> String {
        self.inner.name()
    }
    fn caps(&self) -> &OutputCaps {
        self.inner.caps()
    }
    fn unmute_restores_level(&self) -> bool {
        false
    }
    fn percent_for_db(&self, db: f32) -> u8 {
        ((db.clamp(-30.0, 0.0) + 30.0) / 30.0 * 100.0).floor() as u8
    }
    fn quietest_db(&self) -> Option<f32> {
        Some(-30.0)
    }
    async fn open(&self, fmt: AudioFormat) -> Result<Box<dyn AudioSink>, SinkError> {
        self.inner.open(fmt).await
    }
    async fn set_volume(&self, v: Volume) -> Result<(), SinkError> {
        self.asked.lock().unwrap().push(v);
        match v {
            Volume::Percent(p) => *self.last.lock().unwrap() = Some(p),
            Volume::Db(d) => *self.last.lock().unwrap() = Some(self.percent_for_db(d)),
            _ => {}
        }
        Ok(())
    }
    async fn volume(&self) -> Result<Option<pm_model::ZoneVolume>, SinkError> {
        Ok(None)
    }
}

/// A zone limit below a percent-only output's own floor (-40 dB under AirPlay's -30 dB): any
/// level it plays is above the limit, so it comes back silent and the unmute says why, never at
/// the -30 dB it would clamp a dB level up to. A limit at or above its floor (-30 or -10 dB)
/// with a level below it (-35 dB) still comes back audible.
#[tokio::test]
async fn an_unmute_below_a_percent_outputs_floor_stays_under_the_limit() {
    for (limit, expect_silent) in [(-40.0_f32, true), (-10.0, false), (-30.0, false)] {
        let zones = Zones::new(Arc::new(Factory {
            tracks: BTreeMap::new(),
            gate: Arc::new(Gate::default()),
            hang: Arc::new(Gate::default()),
        }));
        zones.set_volume_limit(Some(Arc::new(move |_: &OutputId| Some(limit))));
        let out = Arc::new(PercentFloor {
            inner: NullOutput::with_volume(pm_model::VolumeKind::Percent),
            asked: Mutex::new(Vec::new()),
            last: Mutex::new(None),
        });
        let zone = zones.create("Receiver", out.clone());
        // A dB level asked for (it shows as dB: the device can't say its own level)
        let level = if expect_silent { -45.0 } else { -35.0 };
        zone.set_volume(Volume::Db(level)).await.unwrap();
        zone.set_volume(Volume::Mute(true)).await.unwrap();
        out.asked.lock().unwrap().clear();
        let r = zone.set_volume(Volume::Mute(false)).await;
        zone.wait_acked().await;
        let asked = out.asked.lock().unwrap().clone();
        let first = *asked.first().expect("a level before the unmute");
        let db = PercentFloor::db_of(first).expect("a level");
        assert_eq!(asked.last(), Some(&Volume::Mute(false)), "{asked:?}");
        if expect_silent {
            assert_eq!(
                first,
                Volume::Percent(0),
                "silent, not clamped up to -30 dB: {asked:?}"
            );
            let e = r.expect_err("the unmute says it stays silent");
            assert!(e.to_string().contains("can't play as quietly"), "{e}");
        } else {
            r.unwrap();
            assert!(
                db > -144.0 && db <= limit,
                "audible within the limit: {first:?} ({db} dB)"
            );
        }
    }
}

/// A group whose later member refuses the unmute: the earlier member came back all the same,
/// so the cap is applied to the group anyway, and the refusal is reported.
#[tokio::test]
async fn a_groups_unmute_is_capped_when_a_member_refuses_it() {
    use pm_model::VolumeLevel;
    let zones = Zones::new(Arc::new(Factory {
        tracks: BTreeMap::new(),
        gate: Arc::new(Gate::default()),
        hang: Arc::new(Gate::default()),
    }));
    zones.set_volume_limit(Some(Arc::new(|_: &OutputId| Some(-20.0))));
    // The first comes back at full on an unmute (nothing set on it before), the second refuses
    let first = Arc::new(ChoosesOnUnmute::new());
    let mut away = ChoosesOnUnmute::new();
    away.refuse_unmute = true;
    let away = Arc::new(away);
    let members: Vec<Arc<dyn Output>> = vec![first.clone(), away.clone()];
    let group = Arc::new(pm_zones::outputs::GroupOutput::new("Pair", members).unwrap());
    let zone = zones.create("Pair", group);
    // A level set on the group reaches both; the first forgets it (a receiver that was off)
    zone.set_volume(Volume::Db(-30.0)).await.unwrap();
    *first.last.lock().unwrap() = None;
    zone.set_volume(Volume::Mute(true)).await.unwrap();
    let r = zone.set_volume(Volume::Mute(false)).await;
    assert!(r.is_err(), "the refusal is reported");
    zone.wait_acked().await;
    let device = first.inner.volume().await.unwrap().unwrap();
    assert_eq!(
        (device.level, device.muted),
        (VolumeLevel::Db(-30.0), false),
        "the first member, back at full, is held to the level last published"
    );
}

/// A group of a device that chooses its level on unmuting and one that restores its own: the
/// unmute gives the first the zone's level held to the limit, and only unmutes the second, which
/// keeps the lower level it had through the mute (it is never raised to the group's level).
#[tokio::test]
async fn a_mixed_groups_unmute_never_raises_the_member_that_kept_a_lower_level() {
    use pm_model::VolumeLevel;
    let zones = Zones::new(Arc::new(Factory {
        tracks: BTreeMap::new(),
        gate: Arc::new(Gate::default()),
        hang: Arc::new(Gate::default()),
    }));
    zones.set_volume_limit(Some(Arc::new(|_: &OutputId| Some(-20.0))));
    let chooses = Arc::new(ChoosesOnUnmute::new());
    let keeps = Arc::new(Mute {
        inner: NullOutput::with_volume(pm_model::VolumeKind::Db {
            min: -60.0,
            max: 0.0,
            step: 1.0,
        }),
    });
    let members: Vec<Arc<dyn Output>> = vec![chooses.clone(), keeps.clone()];
    let group = Arc::new(pm_zones::outputs::GroupOutput::new("Pair", members).unwrap());
    let zone = zones.create("Pair", group);
    zone.set_volume(Volume::Db(-30.0)).await.unwrap();
    // The second member is turned down on its own (its own remote, say), then the pair is muted
    keeps.inner.set_volume(Volume::Db(-45.0)).await.unwrap();
    zone.set_volume(Volume::Mute(true)).await.unwrap();
    zone.set_volume(Volume::Mute(false)).await.unwrap();
    zone.wait_acked().await;
    let k = keeps.inner.volume().await.unwrap().unwrap();
    assert_eq!(
        (k.level, k.muted),
        (VolumeLevel::Db(-45.0), false),
        "the member that kept a lower level stays there"
    );
    let c = chooses.inner.volume().await.unwrap().unwrap();
    assert_eq!((c.level, c.muted), (VolumeLevel::Db(-30.0), false));
}

/// An unmute that went nowhere (a single device that refuses it, or every member of a group)
/// leaves the zone shown muted, and says why.
#[tokio::test]
async fn an_unmute_that_went_nowhere_leaves_the_zone_muted() {
    let zones = Zones::new(Arc::new(Factory {
        tracks: BTreeMap::new(),
        gate: Arc::new(Gate::default()),
        hang: Arc::new(Gate::default()),
    }));
    zones.set_volume_limit(Some(Arc::new(|_: &OutputId| Some(-20.0))));
    let refuser = || {
        let mut o = ChoosesOnUnmute::new();
        o.refuse_unmute = true;
        Arc::new(o)
    };
    // One device
    let alone = refuser();
    let zone = zones.create("Receiver", alone.clone());
    zone.set_volume(Volume::Db(-30.0)).await.unwrap();
    zone.set_volume(Volume::Mute(true)).await.unwrap();
    assert!(zone.set_volume(Volume::Mute(false)).await.is_err());
    zone.wait_acked().await;
    assert_eq!(
        zone.state().volume.map(|v| v.muted),
        Some(true),
        "still shown muted"
    );
    // Every member of a group
    let members: Vec<Arc<dyn Output>> = vec![refuser(), refuser()];
    let group = Arc::new(pm_zones::outputs::GroupOutput::new("Pair", members).unwrap());
    let pair = zones.create("Pair", group);
    pair.set_volume(Volume::Db(-30.0)).await.unwrap();
    pair.set_volume(Volume::Mute(true)).await.unwrap();
    assert!(pair.set_volume(Volume::Mute(false)).await.is_err());
    pair.wait_acked().await;
    assert_eq!(
        pair.state().volume.map(|v| v.muted),
        Some(true),
        "still shown muted"
    );
}

/// A device that keeps its own level through a mute, reports it, and refuses level changes once
/// `stuck` is set (a member that went away, say); mute changes it always takes.
struct Stuck {
    inner: NullOutput,
    stuck: std::sync::atomic::AtomicBool,
}

#[async_trait::async_trait]
impl Output for Stuck {
    fn id(&self) -> OutputId {
        OutputId::new("stuck", "1")
    }
    fn name(&self) -> String {
        "Stuck".into()
    }
    fn caps(&self) -> &OutputCaps {
        self.inner.caps()
    }
    async fn open(&self, fmt: AudioFormat) -> Result<Box<dyn AudioSink>, SinkError> {
        self.inner.open(fmt).await
    }
    async fn set_volume(&self, v: Volume) -> Result<(), SinkError> {
        if !matches!(v, Volume::Mute(_)) && self.stuck.load(Ordering::SeqCst) {
            return Err(SinkError::Device("away".into()));
        }
        self.inner.set_volume(v).await
    }
    async fn volume(&self) -> Result<Option<pm_model::ZoneVolume>, SinkError> {
        self.inner.volume().await
    }
}

fn zones_with_limit(limit: Arc<Mutex<Option<f32>>>) -> Zones {
    let zones = Zones::new(Arc::new(Factory {
        tracks: BTreeMap::new(),
        gate: Arc::new(Gate::default()),
        hang: Arc::new(Gate::default()),
    }));
    zones.set_volume_limit(Some(Arc::new(move |_: &OutputId| *limit.lock().unwrap())));
    zones
}

/// The limit lowered while a mixed group is muted: on unmute, the member that chooses its level
/// gets the new limit, and the member that keeps its own level and can't report is never set to
/// the limit (it was turned down on its own below it: that would raise it). It may as well be
/// above the limit, so it stays muted, and that is said.
#[tokio::test]
async fn a_limit_lowered_while_muted_never_raises_a_member_on_unmute() {
    use pm_model::VolumeLevel;
    let limit: Arc<Mutex<Option<f32>>> = Arc::new(Mutex::new(None));
    let zones = zones_with_limit(limit.clone());
    let chooses = Arc::new(ChoosesOnUnmute::new());
    let keeps = Arc::new(Mute {
        inner: NullOutput::with_volume(pm_model::VolumeKind::Db {
            min: -60.0,
            max: 0.0,
            step: 1.0,
        }),
    });
    let members: Vec<Arc<dyn Output>> = vec![chooses.clone(), keeps.clone()];
    let group = Arc::new(pm_zones::outputs::GroupOutput::new("Pair", members).unwrap());
    let zone = zones.create("Pair", group);
    zone.set_volume(Volume::Db(-10.0)).await.unwrap();
    keeps.inner.set_volume(Volume::Db(-45.0)).await.unwrap();
    zone.set_volume(Volume::Mute(true)).await.unwrap();
    // The owner lowers the limit while the pair is muted
    *limit.lock().unwrap() = Some(-20.0);
    assert!(
        zone.set_volume(Volume::Mute(false)).await.is_err(),
        "the member left muted is said"
    );
    zone.wait_acked().await;
    let k = keeps.inner.volume().await.unwrap().unwrap();
    assert_eq!(
        (k.level, k.muted),
        (VolumeLevel::Db(-45.0), true),
        "never raised; left muted"
    );
    let c = chooses.inner.volume().await.unwrap().unwrap();
    assert_eq!(
        (c.level, c.muted),
        (VolumeLevel::Db(-20.0), false),
        "held to the new limit"
    );
    assert_eq!(zone.state().volume.map(|v| v.muted), Some(false));
}

/// A member that came back above a lowered limit and then refuses to be brought down: the rest of
/// the group plays, so the zone is shown unmuted, and the refusal is returned.
#[tokio::test]
async fn a_member_refusing_the_correction_still_leaves_the_zone_shown_unmuted() {
    let limit: Arc<Mutex<Option<f32>>> = Arc::new(Mutex::new(None));
    let zones = zones_with_limit(limit.clone());
    let chooses = Arc::new(ChoosesOnUnmute::new());
    let stuck = Arc::new(Stuck {
        inner: NullOutput::with_volume(pm_model::VolumeKind::Db {
            min: -60.0,
            max: 0.0,
            step: 1.0,
        }),
        stuck: Default::default(),
    });
    let members: Vec<Arc<dyn Output>> = vec![chooses.clone(), stuck.clone()];
    let group = Arc::new(pm_zones::outputs::GroupOutput::new("Pair", members).unwrap());
    let zone = zones.create("Pair", group);
    zone.set_volume(Volume::Db(-10.0)).await.unwrap();
    zone.set_volume(Volume::Mute(true)).await.unwrap();
    stuck.stuck.store(true, Ordering::SeqCst);
    *limit.lock().unwrap() = Some(-20.0);
    assert!(
        zone.set_volume(Volume::Mute(false)).await.is_err(),
        "the refusal is said"
    );
    zone.wait_acked().await;
    assert_eq!(
        zone.state().volume.map(|v| v.muted),
        Some(false),
        "the members that came back play: shown unmuted"
    );
    let c = chooses.inner.volume().await.unwrap().unwrap();
    assert_eq!(c.level, pm_model::VolumeLevel::Db(-20.0));
}

/// A device for the unmute tests: keeps its own level through a mute; `reports` whether it can say
/// its level; `refuse_levels` refuses level writes (mute changes go through); `partial_unmute`
/// unmutes and then says no (a native Sonos, HEOS or BluOS group whose later player refused);
/// `unmute_to`, a level it takes when it unmutes, and `on_unmute`, run then (to announce it).
struct Knobs {
    inner: NullOutput,
    reports: bool,
    refuse_levels: std::sync::atomic::AtomicBool,
    partial_unmute: bool,
    unmute_to: Mutex<Option<f32>>,
    on_unmute: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
}

impl Knobs {
    fn new(reports: bool) -> Self {
        Self {
            inner: NullOutput::with_volume(pm_model::VolumeKind::Db {
                min: -60.0,
                max: 0.0,
                step: 1.0,
            }),
            reports,
            refuse_levels: Default::default(),
            partial_unmute: false,
            unmute_to: Mutex::new(None),
            on_unmute: Mutex::new(None),
        }
    }
}

#[async_trait::async_trait]
impl Output for Knobs {
    fn id(&self) -> OutputId {
        OutputId::new("knobs", "1")
    }
    fn name(&self) -> String {
        "Knobs".into()
    }
    fn caps(&self) -> &OutputCaps {
        self.inner.caps()
    }
    async fn open(&self, fmt: AudioFormat) -> Result<Box<dyn AudioSink>, SinkError> {
        self.inner.open(fmt).await
    }
    async fn set_volume(&self, v: Volume) -> Result<(), SinkError> {
        if !matches!(v, Volume::Mute(_)) && self.refuse_levels.load(Ordering::SeqCst) {
            return Err(SinkError::Device("away".into()));
        }
        if v == Volume::Mute(false) {
            let to = *self.unmute_to.lock().unwrap();
            if let Some(d) = to {
                self.inner.set_volume(Volume::Db(d)).await?;
            }
            self.inner.set_volume(v).await?;
            if let Some(f) = self.on_unmute.lock().unwrap().as_ref() {
                f();
            }
            if self.partial_unmute {
                return Err(SinkError::Device("a later player refused".into()));
            }
            return Ok(());
        }
        self.inner.set_volume(v).await
    }
    async fn volume(&self) -> Result<Option<pm_model::ZoneVolume>, SinkError> {
        if self.reports {
            self.inner.volume().await
        } else {
            Ok(None)
        }
    }
}

fn level_of(z: &Zone) -> Option<(pm_model::VolumeLevel, bool)> {
    z.state().volume.map(|v| (v.level, v.muted))
}

/// A group member that keeps its own level and can't report it, at the group's level, when the
/// limit comes down below that level while the group is muted: it may be above the limit, so it
/// stays muted (it is never heard above it), the rest of the group plays, and that is said.
#[tokio::test]
async fn a_member_that_cant_report_stays_muted_when_the_limit_came_down_below_the_group() {
    use pm_model::VolumeLevel;
    let limit: Arc<Mutex<Option<f32>>> = Arc::new(Mutex::new(None));
    let zones = zones_with_limit(limit.clone());
    let chooses = Arc::new(ChoosesOnUnmute::new());
    let keeps = Arc::new(Mute {
        inner: NullOutput::with_volume(pm_model::VolumeKind::Db {
            min: -60.0,
            max: 0.0,
            step: 1.0,
        }),
    });
    let members: Vec<Arc<dyn Output>> = vec![chooses.clone(), keeps.clone()];
    let group = Arc::new(pm_zones::outputs::GroupOutput::new("Pair", members).unwrap());
    let zone = zones.create("Pair", group);
    zone.set_volume(Volume::Db(-10.0)).await.unwrap();
    zone.set_volume(Volume::Mute(true)).await.unwrap();
    *limit.lock().unwrap() = Some(-20.0);
    assert!(zone.set_volume(Volume::Mute(false)).await.is_err());
    zone.wait_acked().await;
    let k = keeps.inner.volume().await.unwrap().unwrap();
    assert!(
        k.muted || matches!(k.level, VolumeLevel::Db(d) if d <= -20.0),
        "never heard above the limit: {k:?}"
    );
    assert_eq!(
        chooses.inner.volume().await.unwrap().unwrap().level,
        VolumeLevel::Db(-20.0)
    );
    assert_eq!(zone.state().volume.map(|v| v.muted), Some(false));
    // A peer's capped publication must not clear this member's unresolved refusal, either
    // on a direct retry or after another mute. No safe read or level write has happened.
    for mute_first in [false, true] {
        if mute_first {
            zone.set_volume(Volume::Mute(true)).await.unwrap();
        }
        assert!(zone.set_volume(Volume::Mute(false)).await.is_err());
        let k = keeps.inner.volume().await.unwrap().unwrap();
        assert_eq!((k.level, k.muted), (VolumeLevel::Db(-10.0), true));
    }
    // Under the limit it is unmuted as before
    zone.set_volume(Volume::Db(-30.0)).await.unwrap();
    zone.set_volume(Volume::Mute(true)).await.unwrap();
    zone.set_volume(Volume::Mute(false)).await.unwrap();
    let k = keeps.inner.volume().await.unwrap().unwrap();
    assert_eq!((k.level, k.muted), (VolumeLevel::Db(-30.0), false));
}

/// Without any published level, a chooser must not lend its cap to an unreadable peer.
#[tokio::test]
async fn a_fresh_mixed_group_keeps_unknown_members_muted_across_retries() {
    use pm_model::VolumeLevel;
    for mute_first in [false, true] {
        let zones = zones_with_limit(Arc::new(Mutex::new(Some(-20.0))));
        let chooses = Arc::new(ChoosesOnUnmute::new());
        let keeps = Arc::new(Mute {
            inner: NullOutput::with_volume(pm_model::VolumeKind::Db {
                min: -60.0,
                max: 0.0,
                step: 1.0,
            }),
        });
        // Only the device knows this level. No absolute zone write has established safety.
        keeps.inner.set_volume(Volume::Db(-10.0)).await.unwrap();
        keeps.inner.set_volume(Volume::Mute(true)).await.unwrap();
        let members: Vec<Arc<dyn Output>> = vec![chooses.clone(), keeps.clone()];
        let group = Arc::new(pm_zones::outputs::GroupOutput::new("Fresh pair", members).unwrap());
        let zone = zones.create("Fresh pair", group);
        if mute_first {
            zone.set_volume(Volume::Mute(true)).await.unwrap();
        }
        assert!(zone.state().volume.is_none());
        for mute_again in [false, false, true] {
            if mute_again {
                zone.set_volume(Volume::Mute(true)).await.unwrap();
            }
            assert!(zone.set_volume(Volume::Mute(false)).await.is_err());
            zone.wait_acked().await;
            let kept = keeps.inner.volume().await.unwrap().unwrap();
            assert_eq!((kept.level, kept.muted), (VolumeLevel::Db(-10.0), true));
            let chosen = chooses.inner.volume().await.unwrap().unwrap();
            assert_eq!((chosen.level, chosen.muted), (VolumeLevel::Db(-20.0), false));
            assert_eq!(zone.state().volume.map(|v| v.muted), Some(false));
        }
        zone.set_volume(Volume::Db(-30.0)).await.unwrap();
        zone.set_volume(Volume::Mute(true)).await.unwrap();
        zone.set_volume(Volume::Mute(false)).await.unwrap();
        let kept = keeps.inner.volume().await.unwrap().unwrap();
        assert_eq!((kept.level, kept.muted), (VolumeLevel::Db(-30.0), false));
    }
}

/// A device that can't report, above a lowered limit, refuses the correction after its unmute:
/// the zone shows it unmuted at the level it had (not the limit), so the next unmute corrects
/// it, which goes through once the device takes levels again.
#[tokio::test]
async fn a_refused_correction_is_tried_again_on_the_next_unmute() {
    use pm_model::VolumeLevel;
    let limit: Arc<Mutex<Option<f32>>> = Arc::new(Mutex::new(None));
    let zones = zones_with_limit(limit.clone());
    let out = Arc::new(Knobs::new(false));
    let zone = zones.create("Amp", out.clone());
    zone.set_volume(Volume::Db(-10.0)).await.unwrap();
    zone.set_volume(Volume::Mute(true)).await.unwrap();
    *limit.lock().unwrap() = Some(-20.0);
    out.refuse_levels.store(true, Ordering::SeqCst);
    assert!(
        zone.set_volume(Volume::Mute(false)).await.is_err(),
        "the refusal is said"
    );
    zone.wait_acked().await;
    assert_eq!(
        level_of(&zone),
        Some((VolumeLevel::Db(-10.0), false)),
        "not shown at the limit"
    );
    out.refuse_levels.store(false, Ordering::SeqCst);
    zone.set_volume(Volume::Mute(true)).await.unwrap();
    zone.set_volume(Volume::Mute(false)).await.unwrap();
    zone.wait_acked().await;
    let d = out.inner.volume().await.unwrap().unwrap();
    assert_eq!(
        (d.level, d.muted),
        (VolumeLevel::Db(-20.0), false),
        "corrected this time"
    );
    assert_eq!(level_of(&zone), Some((VolumeLevel::Db(-20.0), false)));
}

/// A native group's unmute that brought its leader back before a later player refused: the
/// leader is brought down to the lowered limit all the same, the zone shows it playing, and the
/// refusal is said.
#[tokio::test]
async fn a_partial_unmute_is_still_held_to_the_limit() {
    use pm_model::VolumeLevel;
    let limit: Arc<Mutex<Option<f32>>> = Arc::new(Mutex::new(None));
    let zones = zones_with_limit(limit.clone());
    let mut out = Knobs::new(true);
    out.partial_unmute = true;
    let out = Arc::new(out);
    let zone = zones.create("Group", out.clone());
    zone.set_volume(Volume::Db(-10.0)).await.unwrap();
    zone.set_volume(Volume::Mute(true)).await.unwrap();
    *limit.lock().unwrap() = Some(-20.0);
    assert!(zone.set_volume(Volume::Mute(false)).await.is_err());
    zone.wait_acked().await;
    let d = out.inner.volume().await.unwrap().unwrap();
    assert_eq!((d.level, d.muted), (VolumeLevel::Db(-20.0), false));
    assert_eq!(zone.state().volume.map(|v| v.muted), Some(false), "shown playing");
}

/// A device whose level write alone makes it heard (AirPlay) and whose unmute after it is
/// refused: it is playing at the held level, so the zone shows it unmuted, and says the refusal.
#[tokio::test]
async fn a_level_write_that_unmuted_shows_the_zone_unmuted() {
    use pm_model::VolumeLevel;
    let zones = zones_with_limit(Arc::new(Mutex::new(Some(-20.0))));
    let mut out = ChoosesOnUnmute::new();
    out.refuse_unmute = true;
    out.writes_unmute = true;
    let out = Arc::new(out);
    let zone = zones.create("Receiver", out.clone());
    zone.set_volume(Volume::Db(-30.0)).await.unwrap();
    zone.set_volume(Volume::Mute(true)).await.unwrap();
    assert!(zone.set_volume(Volume::Mute(false)).await.is_err());
    zone.wait_acked().await;
    assert_eq!(level_of(&zone), Some((VolumeLevel::Db(-30.0), false)));
}

/// While an unmute runs, the device announces a lower level of its own (turned down at the
/// device); it can't be read back. The correction goes by that newer level, not by the one the
/// unmute began with: the device is not raised to the limit, and the zone shows the announced
/// level.
#[tokio::test]
async fn a_level_announced_during_the_unmute_is_what_the_correction_goes_by() {
    use pm_model::{VolumeLevel, ZoneVolume};
    let limit: Arc<Mutex<Option<f32>>> = Arc::new(Mutex::new(None));
    let zones = zones_with_limit(limit.clone());
    let out = Arc::new(Knobs::new(false));
    let zone = zones.create("Amp", out.clone());
    zone.set_volume(Volume::Db(-10.0)).await.unwrap();
    zone.set_volume(Volume::Mute(true)).await.unwrap();
    *limit.lock().unwrap() = Some(-20.0);
    *out.unmute_to.lock().unwrap() = Some(-45.0);
    let z = zone.clone();
    *out.on_unmute.lock().unwrap() = Some(Box::new(move || {
        z.announce_volume(ZoneVolume {
            level: VolumeLevel::Db(-45.0),
            muted: false,
        })
    }));
    zone.set_volume(Volume::Mute(false)).await.unwrap();
    zone.wait_acked().await;
    let d = out.inner.volume().await.unwrap().unwrap();
    assert_eq!(d.level, VolumeLevel::Db(-45.0), "not raised to the limit");
    assert_eq!(level_of(&zone), Some((VolumeLevel::Db(-45.0), false)));
}

/// A member already heard above a lowered limit (never muted here) that refuses to be brought
/// down: the zone doesn't show the limit its peer took, but the level it had (the member still
/// plays there), and the refusal is said. The muted case stays as it was
/// (`a_member_refusing_the_correction_still_leaves_the_zone_shown_unmuted`).
#[tokio::test]
async fn an_audible_member_that_refuses_its_correction_is_not_hidden() {
    use pm_model::VolumeLevel;
    let limit: Arc<Mutex<Option<f32>>> = Arc::new(Mutex::new(None));
    let zones = zones_with_limit(limit.clone());
    let chooses = Arc::new(ChoosesOnUnmute::new());
    let stuck = Arc::new(Stuck {
        inner: NullOutput::with_volume(pm_model::VolumeKind::Db {
            min: -60.0,
            max: 0.0,
            step: 1.0,
        }),
        stuck: Default::default(),
    });
    let members: Vec<Arc<dyn Output>> = vec![chooses.clone(), stuck.clone()];
    let group = Arc::new(pm_zones::outputs::GroupOutput::new("Pair", members).unwrap());
    let zone = zones.create("Pair", group);
    zone.set_volume(Volume::Db(-10.0)).await.unwrap();
    zone.wait_acked().await;
    let k = stuck.inner.volume().await.unwrap().unwrap();
    assert_eq!(
        (k.level, k.muted),
        (VolumeLevel::Db(-10.0), false),
        "heard at -10"
    );
    // The limit comes down; the member then refuses level changes
    *limit.lock().unwrap() = Some(-20.0);
    stuck.stuck.store(true, Ordering::SeqCst);
    assert!(
        zone.set_volume(Volume::Mute(false)).await.is_err(),
        "the refusal is said"
    );
    zone.wait_acked().await;
    let k = stuck.inner.volume().await.unwrap().unwrap();
    assert_eq!(
        (k.level, k.muted),
        (VolumeLevel::Db(-10.0), false),
        "still heard at -10"
    );
    assert_eq!(
        level_of(&zone),
        Some((VolumeLevel::Db(-10.0), false)),
        "shown at the level a member still plays at, not the limit"
    );
    assert_eq!(
        chooses.inner.volume().await.unwrap().unwrap().level,
        VolumeLevel::Db(-20.0)
    );
}

/// The playing item's place follows the queue while its track plays on (no new start reads it
/// again): after shuffle off, `now_playing.index` is where the item went back to, and after an
/// earlier item is moved after it, one place up; always `queue_index`, the same item.
#[tokio::test]
async fn now_playing_index_follows_a_reorder_while_the_track_plays() {
    let names = ["a", "b", "c", "d", "e", "f", "g", "h"];
    let tracks: Vec<(&str, u32, u64)> = names.iter().map(|n| (*n, RATE, 100_000)).collect();
    let r = rig(&tracks);
    r.zone.enqueue(
        names.iter().rev().map(|n| QueueItem::new(*n)).collect(),
        Insert::End,
    );
    // Deterministic play order, with the original order recorded separately.
    r.zone
        .restore_shuffle(&(0..names.len()).rev().collect::<Vec<_>>());
    let shuffled: Vec<String> = r
        .zone
        .wait_acked()
        .await
        .queue
        .iter()
        .map(|i| i.uri.clone())
        .collect();
    assert_ne!(shuffled, names, "the fixture has a non-identity play order");
    // An item the shuffle moved
    let k = (0..names.len()).find(|k| shuffled[*k] != names[*k]).unwrap();
    let uri = shuffled[k].clone();
    r.zone.play_index(k);
    r.gate.allow(1);
    r.gate.blocked().await;
    let st = r.zone.wait_acked().await;
    assert_eq!(
        st.now_playing.as_ref().map(|n| (n.index, n.item.uri.clone())),
        Some((k, uri.clone()))
    );
    let same_place = |st: &pm_zones::ZoneState| {
        let n = st.now_playing.as_ref().expect("playing");
        assert_eq!(Some(n.index), st.queue_index, "{st:?}");
        assert_eq!(st.queue[n.index].id, n.item.id, "{st:?}");
        assert_eq!(n.item.uri, uri);
        n.index
    };
    // Shuffle off: back in its original place, still playing
    r.zone.set_shuffle(false);
    r.gate.allow(1);
    r.gate.blocked().await;
    let st = r.zone.wait_acked().await;
    let at = same_place(&st);
    assert_eq!(at, names.iter().position(|n| *n == uri).unwrap());
    // An earlier item moved after it: one place up. (The first item is earlier unless it is
    // the playing one; then move the last one before it.)
    let (id, to, want) = if at > 0 {
        (st.queue[0].id, at, at - 1)
    } else {
        (st.queue[st.queue.len() - 1].id, 0, 1)
    };
    assert!(r.zone.move_item(id, to));
    r.gate.allow(1);
    r.gate.blocked().await;
    let st = r.zone.wait_acked().await;
    assert_eq!(same_place(&st), want);
}

/// A second controller can finish Play after replacement enqueue but before its shuffle.
#[tokio::test]
async fn replacement_shuffle_preserves_a_play_completed_after_enqueue() {
    let names = ["a", "b", "c", "d", "e", "f", "g", "h"];
    let tracks: Vec<(&str, u32, u64)> = names.iter().map(|n| (*n, RATE, 100_000)).collect();
    let r = rig(&tracks);
    r.zone.set_shuffle(true);
    r.zone.stop();
    r.zone.clear();
    r.zone
        .enqueue(names.iter().map(|n| QueueItem::new(*n)).collect(), Insert::End);
    r.zone.wait_acked().await;
    r.zone.play_index(3);
    r.gate.allow(1);
    r.gate.blocked().await;
    let playing = r.zone.wait_acked().await.now_playing.unwrap().item.id;
    // Resume the replacement only after the other controller's Play has completed.
    r.zone.shuffle_replacement();
    r.gate.allow(1);
    r.gate.blocked().await;
    let st = r.zone.wait_acked().await;
    let np = st.now_playing.as_ref().unwrap();
    assert_eq!(np.item.id, playing);
    assert_eq!(st.queue_index, Some(np.index));
    assert_eq!(st.queue[np.index].id, playing);
    let next = st.queue[np.index + 1].id;
    r.zone.next();
    r.gate.allow(1);
    r.gate.blocked().await;
    let st = r.zone.wait_acked().await;
    let np = st.now_playing.as_ref().unwrap();
    assert_eq!(np.item.id, next);
    assert_eq!(st.queue_index, Some(np.index));
}

/// A replacement delayed at the former mode-read/mutation boundary must respect shuffle-off.
#[tokio::test]
async fn a_replacement_never_reenables_shuffle_turned_off_by_another_controller() {
    let r = rig(&[("a", RATE, 100_000), ("b", RATE, 100_000)]);
    let zone = Arc::new(r.zone);
    zone.enqueue(vec![QueueItem::new("a"), QueueItem::new("b")], Insert::End);
    zone.set_shuffle(true);
    let boundary = Arc::new(std::sync::Barrier::new(2));
    let proceed = Arc::new(std::sync::Barrier::new(2));
    let replacement = {
        let zone = zone.clone();
        let boundary = boundary.clone();
        let proceed = proceed.clone();
        std::thread::spawn(move || {
            assert!(zone.shuffle());
            boundary.wait();
            proceed.wait();
            zone.shuffle_replacement();
        })
    };
    boundary.wait();
    zone.set_shuffle(false);
    proceed.wait();
    replacement.join().unwrap();
    assert!(!zone.shuffle());
    assert_eq!(
        zone.wait_acked()
            .await
            .queue
            .iter()
            .map(|i| i.uri.as_str())
            .collect::<Vec<_>>(),
        ["a", "b"]
    );
}

/// `Stopped` says whether the queue ran out: what plays on by itself after the last item (the
/// node's radio) must not start again after a Stop.
#[tokio::test]
async fn stopped_says_whether_the_queue_ran_out() {
    let stops = |evs: Vec<ZoneEvent>| -> Vec<bool> {
        evs.into_iter()
            .filter_map(|e| match e {
                ZoneEvent::Stopped { queue_ended } => Some(queue_ended),
                _ => None,
            })
            .collect()
    };
    // The last item played to its end
    let mut r = rig(&[("a", RATE, 250)]);
    r.gate.allow(1000);
    r.zone.enqueue(vec![QueueItem::new("a")], Insert::End);
    r.zone.play();
    r.zone.wait_stopped().await;
    assert_eq!(stops(drain_events(&mut r.events)), [true]);

    // A Stop in the middle of an item
    let mut r = rig(&[("a", RATE, 100_000)]);
    r.zone.enqueue(vec![QueueItem::new("a")], Insert::End);
    r.zone.play();
    r.gate.allow(2);
    r.gate.blocked().await;
    r.zone.stop();
    r.gate.allow(1000);
    let st = r.zone.wait_stopped().await;
    assert_eq!(st.queue.len(), 1);
    assert_eq!(stops(drain_events(&mut r.events)), [false]);

    // Next on the last item: the queue is over, as when it plays out
    let mut r = rig(&[("a", RATE, 100_000)]);
    r.zone.enqueue(vec![QueueItem::new("a")], Insert::End);
    r.zone.play();
    r.gate.allow(2);
    r.gate.blocked().await;
    r.zone.next();
    r.gate.allow(1000);
    r.zone.wait_stopped().await;
    assert_eq!(stops(drain_events(&mut r.events)), [true]);
}

/// The next song, opened ahead while the one before played, failed (a stream that waited too long
/// for the one before it to download): at its turn it is opened again, with the song before
/// already let go, and plays instead of being skipped.
#[tokio::test]
async fn a_next_song_that_failed_ahead_is_opened_again_at_its_turn() {
    let mut r = rig(&[("flaky-a", RATE, 250), ("flaky-b", RATE, 150)]);
    r.gate.allow(1000);
    r.zone.enqueue(
        vec![QueueItem::new("flaky-a"), QueueItem::new("flaky-b")],
        Insert::End,
    );
    r.zone.play();
    let st = r.zone.wait_stopped().await;
    assert_eq!(st.error, None);
    assert_eq!(
        kinds(&drain_events(&mut r.events)),
        [
            "start:flaky-a:false",
            "end:flaky-a",
            "start:flaky-b:true",
            "end:flaky-b",
            "stopped"
        ]
    );
    assert_eq!(
        FLAKY_B_OPENS.load(Ordering::SeqCst),
        2,
        "opened ahead, then again at its turn"
    );
    assert_eq!(
        FLAKY_LIVE_AT_REOPEN.load(Ordering::SeqCst),
        0,
        "the song before still held its stream when the next opened"
    );
}

/// A song started by hand that is slow to open (its stream, or its account's turn to download)
/// opens off the zone's thread, and the queue is at it meanwhile: a second Next during the wait
/// goes to the song after it, never past one.
#[tokio::test]
async fn a_next_during_a_slow_open_goes_to_the_song_after_it() {
    let mut r = rig(&[("a", RATE, 300), ("b", RATE, 300), ("c", RATE, 300)]);
    r.zone.enqueue(
        vec![
            QueueItem::new("a"),
            QueueItem::new("hang:x"),
            QueueItem::new("b"),
            QueueItem::new("c"),
        ],
        Insert::End,
    );
    r.zone.play();
    r.gate.allow(1);
    r.gate.blocked().await;
    r.zone.next();
    wait_for(|| r.hang.waiting.load(Ordering::SeqCst) >= 1).await;
    r.zone.next();
    r.gate.allow(1);
    let mut w = r.zone.watch();
    tokio::time::timeout(
        Duration::from_secs(3),
        w.wait_for(|s| s.queue_index == Some(2) && s.now_playing.is_some()),
    )
    .await
    .expect("the song after the slow one plays")
    .unwrap();
    let evs = kinds(&drain_events(&mut r.events));
    assert!(
        evs.contains(&"start:b:false".to_string()) || evs.iter().any(|e| e.starts_with("start:b")),
        "{evs:?}"
    );
    assert!(
        !evs.iter().any(|e| e.starts_with("start:c")),
        "it went past b: {evs:?}"
    );
    r.hang.allow(100);
    r.gate.allow(1_000);
    r.zone.stop();
    r.zone.wait_stopped().await;
}

/// A play stopped or refused because the account plays elsewhere never skips to the next song,
/// never retries ahead-of-time, asks once more when an ahead-of-time refused song is due, moves the
/// queue to the refused song before stopping so Play opens it, and stops on a seek-reopen refusal.
#[tokio::test]
async fn zone_stops_without_retrying_or_skipping_when_playing_elsewhere() {
    use std::sync::atomic::AtomicUsize;

    #[derive(Default)]
    struct Signal {
        done: Mutex<bool>,
        cv: Condvar,
    }
    impl Signal {
        fn set(&self) {
            *self.done.lock().unwrap() = true;
            self.cv.notify_all();
        }
        fn wait(&self) {
            let mut g = self.done.lock().unwrap();
            let deadline = Instant::now() + Duration::from_secs(2);
            while !*g {
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    break;
                }
                let (ng, res) = self.cv.wait_timeout(g, left).unwrap();
                g = ng;
                if res.timed_out() {
                    break;
                }
            }
        }
    }

    struct StoppedFactory {
        opens: Arc<AtomicUsize>,
        uris: Arc<Mutex<Vec<String>>>,
        mid_fail: bool,
        refuse_open: Arc<AtomicBool>,
        clear_after_first_refusal: Arc<AtomicBool>,
        prefetch_done: Arc<Signal>,
        fmt: AudioFormat,
    }
    struct MidStopSource {
        fmt: AudioFormat,
        left: usize,
        reason: String,
        seek_stop: Option<String>,
        wait_prefetch: Option<Arc<Signal>>,
        fail_after_seek: bool,
        sought: bool,
    }
    impl FrameSource for MidStopSource {
        fn format(&self) -> AudioFormat {
            self.fmt
        }
        fn duration_ms(&self) -> Option<u64> {
            (self.seek_stop.is_some() || self.fail_after_seek).then_some(10_000)
        }
        fn seek_ms(&mut self, _ms: u64) -> Result<(), SourceError> {
            if let Some(reason) = &self.seek_stop {
                return Err(SourceError::Stopped {
                    uri: "elsewhere:seek".into(),
                    reason: reason.clone(),
                });
            }
            if self.fail_after_seek {
                self.sought = true;
                return Ok(());
            }
            Err(SourceError::Seek("unsupported".into()))
        }
        fn next_block(&mut self) -> Result<Option<AudioBlock>, SourceError> {
            if self.sought && self.fail_after_seek {
                return Err(SourceError::Decode("read broken".into()));
            }
            if self.left > 0 {
                self.left -= 1;
                return Ok(Some(AudioBlock::pcm_i32(
                    self.fmt,
                    vec![0; BLOCK as usize * self.fmt.channels as usize],
                )));
            }
            if let Some(sig) = self.wait_prefetch.take() {
                sig.wait();
            }
            if self.reason.is_empty() {
                return Ok(None);
            }
            Err(SourceError::Decode(self.reason.clone()))
        }
    }
    impl SourceFactory for StoppedFactory {
        fn open(&self, item: &QueueItem) -> Result<Box<dyn FrameSource>, SourceError> {
            let n = self.opens.fetch_add(1, Ordering::SeqCst);
            self.uris.lock().unwrap().push(item.uri.clone());
            if item.uri == "elsewhere:open" {
                let refuse = self.refuse_open.load(Ordering::SeqCst);
                if self.clear_after_first_refusal.swap(false, Ordering::SeqCst) {
                    self.refuse_open.store(false, Ordering::SeqCst);
                }
                self.prefetch_done.set();
                if refuse {
                    return Err(SourceError::Stopped {
                        uri: item.uri.clone(),
                        reason: "TIDAL is playing on another device with this account".into(),
                    });
                }
            }
            if item.uri == "elsewhere:mid" && self.mid_fail {
                return Ok(Box::new(MidStopSource {
                    fmt: self.fmt,
                    left: 2,
                    reason: "Qobuz is playing on another device with this account".into(),
                    seek_stop: None,
                    wait_prefetch: None,
                    fail_after_seek: false,
                    sought: false,
                }));
            }
            if item.uri == "elsewhere:seek" {
                return Ok(Box::new(MidStopSource {
                    fmt: self.fmt,
                    left: 500,
                    reason: String::new(),
                    seek_stop: Some("TIDAL is playing on another device with this account".into()),
                    wait_prefetch: None,
                    fail_after_seek: false,
                    sought: false,
                }));
            }
            if item.uri == "elsewhere:seek-reopen" {
                if n > 0 {
                    return Err(SourceError::Stopped {
                        uri: item.uri.clone(),
                        reason: "TIDAL is playing on another device with this account".into(),
                    });
                }
                return Ok(Box::new(MidStopSource {
                    fmt: self.fmt,
                    left: 500,
                    reason: String::new(),
                    seek_stop: None,
                    wait_prefetch: None,
                    fail_after_seek: true,
                    sought: false,
                }));
            }
            Ok(Box::new(MidStopSource {
                fmt: self.fmt,
                left: 1,
                reason: String::new(),
                seek_stop: None,
                wait_prefetch: (item.uri == "ok:wait-prefetch").then(|| self.prefetch_done.clone()),
                fail_after_seek: false,
                sought: false,
            }))
        }
        fn plan(
            &self,
            src: &dyn FrameSource,
            _caps: &OutputCaps,
            _output: &OutputId,
        ) -> Result<Box<dyn Processor>, SourceError> {
            let fmt = src.format();
            Ok(Box::new(Identity(fmt, SignalPath::default())))
        }
    }

    let make_zone = |mid_fail: bool, clear_after_first: bool| {
        let opens = Arc::new(AtomicUsize::new(0));
        let uris = Arc::new(Mutex::new(Vec::new()));
        let refuse_open = Arc::new(AtomicBool::new(true));
        let clear_after_first_refusal = Arc::new(AtomicBool::new(clear_after_first));
        let prefetch_done = Arc::new(Signal::default());
        let factory = Arc::new(StoppedFactory {
            opens: opens.clone(),
            uris: uris.clone(),
            mid_fail,
            refuse_open: refuse_open.clone(),
            clear_after_first_refusal,
            prefetch_done,
            fmt: AudioFormat::pcm(44_100, 16, 2),
        });
        let output = Arc::new(NullOutput::new());
        let zone = Zone::new(ZoneId::new("z"), "Z", output, factory);
        (zone, opens, uris, refuse_open)
    };

    // 1. Refused on open (`start_index`): stops on first song, never skips to `ok`.
    let (zone, opens, uris, _) = make_zone(false, false);
    zone.enqueue(
        vec![QueueItem::new("elsewhere:open"), QueueItem::new("ok")],
        Insert::End,
    );
    zone.play();
    let st = tokio::time::timeout(Duration::from_secs(3), zone.wait_stopped())
        .await
        .expect("case 1 stopped within timeout");
    assert_eq!(
        opens.load(Ordering::SeqCst),
        1,
        "must not skip to next item: {:?}",
        *uris.lock().unwrap()
    );
    assert_eq!(
        st.error.as_deref(),
        Some("TIDAL is playing on another device with this account")
    );

    // 2. Refused during prefetch and when due: queue moves to the refused song before stopping,
    // and a later Play opens it (covered in `zone_moves_queue_to_refused_song_at_boundary_so_play_opens_it`).
    let (zone, opens, uris, _) = make_zone(false, false);
    zone.enqueue(
        vec![
            QueueItem::new("ok:wait-prefetch"),
            QueueItem::new("elsewhere:open"),
            QueueItem::new("ok2"),
        ],
        Insert::End,
    );
    zone.play();
    let st = tokio::time::timeout(Duration::from_secs(3), zone.wait_stopped())
        .await
        .expect("case 2 stopped within timeout");
    assert!(
        opens.load(Ordering::SeqCst) <= 3 && !uris.lock().unwrap().iter().any(|u| u == "ok2"),
        "must never skip to ok2: {:?}",
        *uris.lock().unwrap()
    );
    assert_eq!(
        st.error.as_deref(),
        Some("TIDAL is playing on another device with this account")
    );

    // 3. Stopped mid-track (`read_failed`): stops zone immediately instead of advancing queue.
    let (zone, opens, uris, _) = make_zone(true, false);
    let mut events = zone.subscribe();
    zone.enqueue(
        vec![
            QueueItem::new("elsewhere:mid"),
            QueueItem::new("after"),
            QueueItem::new("after2"),
        ],
        Insert::End,
    );
    zone.play();
    let st = tokio::time::timeout(Duration::from_secs(3), zone.wait_stopped())
        .await
        .expect("case 3 stopped within timeout");
    let mut started = Vec::new();
    while let Ok(ev) = events.try_recv() {
        if let ZoneEvent::TrackStarted { item, .. } = ev {
            started.push(item.uri);
        }
    }
    assert_eq!(
        started,
        vec!["elsewhere:mid".to_string()],
        "must not advance to `after` on mid-track stop ({} opens, uris={:?})",
        opens.load(Ordering::SeqCst),
        *uris.lock().unwrap()
    );
    assert!(
        !uris.lock().unwrap().iter().any(|u| u == "after2"),
        "must never reach after2: {:?}",
        *uris.lock().unwrap()
    );
    assert_eq!(
        st.error.as_deref(),
        Some("Qobuz is playing on another device with this account")
    );

    // 4. Stopped on seek (`seek_ms`): stops zone immediately instead of ignoring seek failure.
    let (zone, _opens, uris, _) = make_zone(false, false);
    let mut events = zone.subscribe();
    zone.enqueue(
        vec![QueueItem::new("elsewhere:seek"), QueueItem::new("after")],
        Insert::End,
    );
    zone.play();
    tokio::time::timeout(Duration::from_secs(2), async {
        while let Ok(ev) = events.recv().await {
            if matches!(ev, ZoneEvent::TrackStarted { .. }) {
                break;
            }
        }
    })
    .await
    .unwrap();
    zone.seek_ms(1000);
    let st = tokio::time::timeout(Duration::from_secs(3), zone.wait_stopped())
        .await
        .expect("case 4 stopped within timeout");
    assert_eq!(
        st.error.as_deref(),
        Some("TIDAL is playing on another device with this account")
    );
    assert!(
        !uris.lock().unwrap().iter().any(|u| u == "after2"),
        "seek stop must not advance: {:?}",
        *uris.lock().unwrap()
    );
}

#[derive(Default)]
struct BoundarySignal {
    done: Mutex<bool>,
    cv: Condvar,
}
impl BoundarySignal {
    fn set(&self) {
        *self.done.lock().unwrap() = true;
        self.cv.notify_all();
    }
    fn wait(&self) {
        let mut g = self.done.lock().unwrap();
        let deadline = Instant::now() + Duration::from_secs(2);
        while !*g {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            let (ng, res) = self.cv.wait_timeout(g, left).unwrap();
            g = ng;
            if res.timed_out() {
                break;
            }
        }
    }
}

fn boundary_elsewhere_zone(clear_after_first: bool) -> (Zone, Arc<Mutex<Vec<String>>>, Arc<AtomicBool>) {
    boundary_elsewhere_zone_with(clear_after_first, None)
}

fn boundary_elsewhere_zone_with(
    clear_after_first: bool,
    seek_gate: Option<Arc<Gate>>,
) -> (Zone, Arc<Mutex<Vec<String>>>, Arc<AtomicBool>) {
    struct Factory {
        uris: Arc<Mutex<Vec<String>>>,
        refuse_open: Arc<AtomicBool>,
        clear_after_first: Arc<AtomicBool>,
        prefetch_done: Arc<BoundarySignal>,
        seek_gate: Option<Arc<Gate>>,
        fmt: AudioFormat,
    }
    struct Source {
        fmt: AudioFormat,
        left: usize,
        wait_prefetch: Option<Arc<BoundarySignal>>,
        seek_gate: Option<Arc<Gate>>,
        fail_after_seek: bool,
        sought: bool,
    }
    impl FrameSource for Source {
        fn format(&self) -> AudioFormat {
            self.fmt
        }
        fn duration_ms(&self) -> Option<u64> {
            self.fail_after_seek.then_some(10_000)
        }
        fn seek_ms(&mut self, _ms: u64) -> Result<(), SourceError> {
            if self.fail_after_seek {
                self.sought = true;
                return Ok(());
            }
            Err(SourceError::Seek("unsupported".into()))
        }
        fn next_block(&mut self) -> Result<Option<AudioBlock>, SourceError> {
            if self.sought && self.fail_after_seek {
                return Err(SourceError::Decode("read broken".into()));
            }
            if let Some(g) = &self.seek_gate {
                g.take();
            }
            if self.left > 0 {
                self.left -= 1;
                return Ok(Some(AudioBlock::pcm_i32(
                    self.fmt,
                    vec![0; BLOCK as usize * self.fmt.channels as usize],
                )));
            }
            if let Some(sig) = self.wait_prefetch.take() {
                sig.wait();
            }
            Ok(None)
        }
    }
    impl SourceFactory for Factory {
        fn open(&self, item: &QueueItem) -> Result<Box<dyn FrameSource>, SourceError> {
            let mut uris = self.uris.lock().unwrap();
            let prev = uris.iter().filter(|u| *u == &item.uri).count();
            uris.push(item.uri.clone());
            drop(uris);
            if item.uri == "elsewhere:open" {
                let refuse = self.refuse_open.load(Ordering::SeqCst);
                if self.clear_after_first.swap(false, Ordering::SeqCst) {
                    self.refuse_open.store(false, Ordering::SeqCst);
                }
                self.prefetch_done.set();
                if refuse {
                    return Err(SourceError::Stopped {
                        uri: item.uri.clone(),
                        reason: "TIDAL is playing on another device with this account".into(),
                    });
                }
            }
            if item.uri == "elsewhere:seek-reopen" {
                if prev > 0 {
                    return Err(SourceError::Stopped {
                        uri: item.uri.clone(),
                        reason: "TIDAL is playing on another device with this account".into(),
                    });
                }
                return Ok(Box::new(Source {
                    fmt: self.fmt,
                    left: 500,
                    wait_prefetch: None,
                    seek_gate: self.seek_gate.clone(),
                    fail_after_seek: true,
                    sought: false,
                }));
            }
            Ok(Box::new(Source {
                fmt: self.fmt,
                left: 1,
                wait_prefetch: (item.uri == "ok:wait-prefetch").then(|| self.prefetch_done.clone()),
                seek_gate: None,
                fail_after_seek: false,
                sought: false,
            }))
        }
        fn plan(
            &self,
            src: &dyn FrameSource,
            _caps: &OutputCaps,
            _output: &OutputId,
        ) -> Result<Box<dyn Processor>, SourceError> {
            Ok(Box::new(Identity(src.format(), SignalPath::default())))
        }
    }

    let uris = Arc::new(Mutex::new(Vec::new()));
    let refuse_open = Arc::new(AtomicBool::new(true));
    let factory = Arc::new(Factory {
        uris: uris.clone(),
        refuse_open: refuse_open.clone(),
        clear_after_first: Arc::new(AtomicBool::new(clear_after_first)),
        prefetch_done: Arc::new(BoundarySignal::default()),
        seek_gate,
        fmt: AudioFormat::pcm(44_100, 16, 2),
    });
    let zone = Zone::new(ZoneId::new("z"), "Z", Arc::new(NullOutput::new()), factory);
    (zone, uris, refuse_open)
}

#[tokio::test]
async fn zone_moves_queue_to_refused_song_at_boundary_so_play_opens_it() {
    let (zone, uris, refuse_open) = boundary_elsewhere_zone(false);
    zone.enqueue(
        vec![
            QueueItem::new("ok:wait-prefetch"),
            QueueItem::new("elsewhere:open"),
            QueueItem::new("ok2"),
        ],
        Insert::End,
    );
    zone.play();
    let st = tokio::time::timeout(Duration::from_secs(3), zone.wait_stopped())
        .await
        .expect("stopped within timeout");
    assert_eq!(
        *uris.lock().unwrap(),
        vec![
            "ok:wait-prefetch".to_string(),
            "elsewhere:open".to_string(),
            "elsewhere:open".to_string(),
        ],
        "must ask once ahead and once when due, never skip to ok2"
    );
    assert_eq!(
        st.error.as_deref(),
        Some("TIDAL is playing on another device with this account")
    );
    assert_eq!(
        st.queue_index,
        Some(1),
        "queue must stand on the refused song before stopping"
    );

    uris.lock().unwrap().clear();
    refuse_open.store(false, Ordering::SeqCst);
    zone.play();
    let st_after = tokio::time::timeout(Duration::from_secs(3), zone.wait_stopped())
        .await
        .expect("play after stop finished within timeout");
    assert_eq!(st_after.error, None);
    assert_eq!(
        *uris.lock().unwrap(),
        vec!["elsewhere:open".to_string(), "ok2".to_string()],
        "Play after stop must open the refused song, not the finished one"
    );
}

#[tokio::test]
async fn zone_asks_once_more_when_ahead_refused_song_is_due_and_recovers() {
    let (zone, uris, _) = boundary_elsewhere_zone(true);
    zone.enqueue(
        vec![
            QueueItem::new("ok:wait-prefetch"),
            QueueItem::new("elsewhere:open"),
            QueueItem::new("ok2"),
        ],
        Insert::End,
    );
    zone.play();
    let st = tokio::time::timeout(Duration::from_secs(3), zone.wait_stopped())
        .await
        .expect("finished within timeout");
    assert_eq!(st.error, None, "early refusal must recover when account is free");
    assert_eq!(
        *uris.lock().unwrap(),
        vec![
            "ok:wait-prefetch".to_string(),
            "elsewhere:open".to_string(),
            "elsewhere:open".to_string(),
            "ok2".to_string(),
        ]
    );
}

#[tokio::test]
async fn zone_stops_when_seek_reopen_is_refused_as_playing_elsewhere() {
    let gate = Arc::new(Gate::default());
    gate.allow(1);
    let (zone, uris, _) = boundary_elsewhere_zone_with(false, Some(gate.clone()));
    let mut events = zone.subscribe();
    zone.enqueue(
        vec![
            QueueItem::new("elsewhere:seek-reopen"),
            QueueItem::new("after"),
            QueueItem::new("after2"),
        ],
        Insert::End,
    );
    zone.play();
    tokio::time::timeout(Duration::from_secs(2), async {
        while let Ok(ev) = events.recv().await {
            if matches!(ev, ZoneEvent::TrackStarted { .. }) {
                break;
            }
        }
    })
    .await
    .unwrap();
    gate.blocked().await;
    zone.seek_ms(1000);
    gate.allow(5);
    let st = tokio::time::timeout(Duration::from_secs(3), zone.wait_stopped())
        .await
        .expect("stopped within timeout");
    let mut started_uris = Vec::new();
    while let Ok(ev) = events.try_recv() {
        if let ZoneEvent::TrackStarted { item, .. } = ev {
            started_uris.push(item.uri);
        }
    }
    assert_eq!(
        st.error.as_deref(),
        Some("TIDAL is playing on another device with this account")
    );
    assert_eq!(
        st.queue_index,
        Some(0),
        "seek reopen refusal must leave the queue on the sought song"
    );
    let opened = uris.lock().unwrap().clone();
    assert_eq!(
        opened
            .iter()
            .filter(|u| u.as_str() == "elsewhere:seek-reopen")
            .count(),
        2,
        "sought track must open once before seek and once on reopen: {opened:?}"
    );
    assert!(
        !opened.iter().any(|u| u == "after2"),
        "seek reopen refusal must stop without advancing to `after` / `after2`: {opened:?}"
    );
    assert!(
        !started_uris.iter().any(|u| u == "after" || u == "after2"),
        "seek reopen refusal must never emit TrackStarted for `after` or `after2`: {started_uris:?}"
    );
}

#[tokio::test]
async fn queued_items_resume_once_across_track_transitions() {
    let mut r = rig(&[("a", RATE, 80_000), ("b", RATE, 80_000)]);
    r.gate.allow(10_000);
    let mut a = QueueItem::new("a");
    a.resume_ms = Some(6_000);
    let mut b = QueueItem::new("b");
    b.resume_ms = Some(7_000);
    r.zone.enqueue(vec![a, b], Insert::End);
    r.zone.play();
    let st = r.zone.wait_stopped().await;
    assert_eq!(st.error, None);
    let mut want = frames(60_000, 80_000);
    want.extend(frames(70_000, 80_000));
    assert_eq!(*r.rec.samples.lock().unwrap(), want);
    assert_eq!(
        kinds(&drain_events(&mut r.events)),
        [
            "start:a:false",
            "seek:6000",
            "end:a",
            "start:b:true",
            "seek:7000",
            "end:b",
            "stopped"
        ]
    );
    assert!(st.queue.iter().all(|it| it.resume_ms.is_none()));
}

#[tokio::test]
async fn crossfade_skips_queued_item_with_resume_ms_and_uses_saved_position_once() {
    let mut r = rig(&[("a", RATE, 80_000), ("b", RATE, 80_000)]);
    r.gate.allow(10_000);
    r.zone.set_crossfade_ms(1_000);
    let mut a = QueueItem::new("a");
    a.album = Some("Show A".into());
    let mut b = QueueItem::new("b");
    b.album = Some("Show B".into());
    b.resume_ms = Some(7_000);
    r.zone.enqueue(vec![a, b], Insert::End);
    r.zone.play();
    let st = r.zone.wait_stopped().await;
    assert_eq!(st.error, None);
    let mut want = frames(0, 80_000);
    want.extend(frames(70_000, 80_000));
    assert_eq!(*r.rec.samples.lock().unwrap(), want);
    assert_eq!(
        kinds(&drain_events(&mut r.events)),
        [
            "start:a:false",
            "end:a",
            "start:b:true",
            "seek:7000",
            "end:b",
            "stopped"
        ]
    );
    assert!(st.queue.iter().all(|it| it.resume_ms.is_none()));
    r.zone.play_index(1);
    let st2 = r.zone.wait_stopped().await;
    assert_eq!(st2.error, None);
    want.extend(frames(0, 80_000));
    assert_eq!(*r.rec.samples.lock().unwrap(), want);
}

/// `Zones::create_with` runs a zone with its own `SourceFactory` (`SilentSourceFactory` on
/// `ClockOutput`) without touching the shared factory or existing zones.
#[tokio::test]
async fn zones_create_with_uses_custom_factory_without_touching_shared_zones() {
    struct CountingFailFactory(AtomicU64);
    impl SourceFactory for CountingFailFactory {
        fn open(&self, item: &QueueItem) -> Result<Box<dyn FrameSource>, SourceError> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Err(SourceError::Open {
                uri: item.uri.clone(),
                reason: "shared factory refused".into(),
            })
        }
        fn plan(
            &self,
            source: &dyn FrameSource,
            _caps: &OutputCaps,
            _output: &OutputId,
        ) -> Result<Box<dyn Processor>, SourceError> {
            Ok(Box::new(Identity(source.format(), SignalPath::new())))
        }
    }

    let shared_opens = Arc::new(CountingFailFactory(AtomicU64::new(0)));
    let zones = Zones::new(shared_opens.clone());
    let normal = zones.create("Kitchen", Arc::new(NullOutput::new()));
    let clock_out = Arc::new(pm_zones::ClockOutput::new());
    let party = zones.create_with(
        "Listen together",
        clock_out.clone(),
        Arc::new(pm_zones::SilentSourceFactory),
    );
    let party2 = zones.create_with(
        "Listen together",
        Arc::new(pm_zones::ClockOutput::with_id("s2")),
        Arc::new(pm_zones::SilentSourceFactory),
    );
    assert_eq!(party.id().0, "listen-together");
    assert_eq!(party2.id().0, "listen-together-2");

    let mut ev_rx = party.subscribe();
    let mut t1 = QueueItem::new("tidal:track:111");
    t1.duration_ms = Some(70);
    let mut t2 = QueueItem::new("track:222");
    t2.duration_ms = Some(70);
    party.enqueue(vec![t1, t2], Insert::End);
    party.play();

    let st = tokio::time::timeout(Duration::from_secs(3), party.wait_stopped())
        .await
        .expect("clock zone stops at end of queue");
    assert_eq!(st.error, None);
    assert_eq!(st.transport, Transport::Stopped);
    assert!(clock_out.frames_total() > 0);
    assert_eq!(
        shared_opens.0.load(Ordering::SeqCst),
        0,
        "shared factory was never called by the clock zone"
    );

    let evs = drain_events(&mut ev_rx);
    assert!(
        evs.iter().any(|e| matches!(
            e,
            ZoneEvent::TrackStarted {
                index: 1,
                gapless: true,
                ..
            }
        )),
        "second silent track joins gaplessly: {evs:?}"
    );
    assert!(
        evs.iter()
            .any(|e| matches!(e, ZoneEvent::Stopped { queue_ended: true })),
        "clock zone ended naturally: {evs:?}"
    );

    // Normal zone created with `Zones::create` still uses the shared factory.
    normal.enqueue(vec![QueueItem::new("track:1")], Insert::End);
    normal.play();
    let nst = tokio::time::timeout(Duration::from_secs(3), normal.wait_stopped())
        .await
        .expect("normal zone finishes");
    assert!(nst.error.is_some());
    assert_eq!(shared_opens.0.load(Ordering::SeqCst), 1);
}

/// `Engine::publish()` captures `position_ms` and `at_ms` together into `Zone::clock_sample()`
/// so reading `clock_sample()` later does not mix an old position with the current clock.
#[tokio::test]
async fn engine_publish_captures_position_and_monotonic_time_atomically() {
    let zones = Zones::new(Arc::new(pm_zones::SilentSourceFactory));
    let clock_out = Arc::new(pm_zones::ClockOutput::new());
    let zone = zones.create_with("Party", clock_out, Arc::new(pm_zones::SilentSourceFactory));
    let mut item = QueueItem::new("track:long");
    item.duration_ms = Some(10_000);
    let ids = zone.enqueue(vec![item], Insert::End);
    let item_id = ids[0];

    let mut w = zone.watch();
    zone.play();

    tokio::time::timeout(
        Duration::from_secs(3),
        w.wait_for(|s| s.now_playing.as_ref().is_some_and(|np| np.position_ms >= 50)),
    )
    .await
    .expect("clock zone advances past 50 ms")
    .unwrap();
    let (_st1, s1) = read_matching_sample(&mut w, &zone).await;
    assert!(s1.playing);
    assert_eq!(s1.item_id, Some(item_id));
    assert!(s1.at_ms >= 1);

    // Wait for the next publish() and read a matching state + sample pair.
    tokio::time::timeout(Duration::from_secs(3), w.changed())
        .await
        .expect("next publish tick")
        .unwrap();
    let (st2, s2) = read_matching_sample(&mut w, &zone).await;

    assert_eq!(
        s2.position_ms,
        st2.now_playing.as_ref().unwrap().position_ms,
        "clock_sample position matches published ZoneState"
    );
    let d_pos = s2.position_ms as i64 - s1.position_ms as i64;
    let d_at = s2.at_ms as i64 - s1.at_ms as i64;
    assert!(
        d_at > 0 && (d_pos - d_at).abs() <= 20,
        "position_ms and at_ms move together: d_pos={d_pos} d_at={d_at}"
    );

    // Pause stops clock progression and pins `at_ms` to publish() time without idle wake-ups.
    zone.pause();
    zone.wait_acked().await;
    let p1 = zone.clock_sample();
    assert!(!p1.playing);
    assert_eq!(p1.item_id, Some(item_id));
    assert!(p1.position_ms > 0);
    tokio::time::sleep(Duration::from_millis(80)).await;
    let p2 = zone.clock_sample();
    assert_eq!(p2, p1, "paused zone wakes nothing and keeps publish() at_ms");
    assert!(
        pm_zones::monotonic_ms() >= p2.at_ms + 60,
        "at_ms stayed pinned to publish() time, not read time"
    );

    // Seek updates position_ms and at_ms together while paused.
    zone.seek_ms(3_000);
    zone.wait_acked().await;
    let s_seek = zone.clock_sample();
    assert!(!s_seek.playing);
    assert_eq!(s_seek.position_ms, 3_000);
    assert!(s_seek.at_ms >= p1.at_ms + 50);

    // Resume continues from the sought position, then stop clears item and position.
    zone.play();
    tokio::time::timeout(
        Duration::from_secs(3),
        w.wait_for(|s| s.now_playing.as_ref().is_some_and(|np| np.position_ms >= 3_060)),
    )
    .await
    .expect("resumed from 3000 ms")
    .unwrap();
    zone.stop();
    zone.wait_stopped().await;
    let s_stop = zone.clock_sample();
    assert!(!s_stop.playing);
    assert_eq!(s_stop.item_id, None);
    assert_eq!(s_stop.position_ms, 0);
}

struct GatedSilentFactory {
    gate: Arc<Gate>,
    empty_next: Arc<AtomicBool>,
}

impl SourceFactory for GatedSilentFactory {
    fn open(&self, item: &QueueItem) -> Result<Box<dyn FrameSource>, SourceError> {
        let inner = pm_zones::SilentSourceFactory.open(item)?;
        Ok(Box::new(GatedSilentSource {
            inner,
            gate: self.gate.clone(),
            empty_next: self.empty_next.clone(),
        }))
    }

    fn plan(
        &self,
        source: &dyn FrameSource,
        caps: &OutputCaps,
        output: &OutputId,
    ) -> Result<Box<dyn Processor>, SourceError> {
        pm_zones::SilentSourceFactory.plan(source, caps, output)
    }
}

struct GatedSilentSource {
    inner: Box<dyn FrameSource>,
    gate: Arc<Gate>,
    empty_next: Arc<AtomicBool>,
}

impl FrameSource for GatedSilentSource {
    fn format(&self) -> AudioFormat {
        self.inner.format()
    }

    fn duration_ms(&self) -> Option<u64> {
        self.inner.duration_ms()
    }

    fn total_frames(&self) -> Option<u64> {
        self.inner.total_frames()
    }

    fn next_block(&mut self) -> Result<Option<AudioBlock>, SourceError> {
        self.gate.take();
        if self.empty_next.swap(false, Ordering::SeqCst) {
            return Ok(Some(AudioBlock::pcm_i32(self.inner.format(), Vec::new())));
        }
        self.inner.next_block()
    }

    fn seek_ms(&mut self, ms: u64) -> Result<(), SourceError> {
        self.inner.seek_ms(ms)
    }

    fn place_ms(&self) -> Option<u64> {
        self.inner.place_ms()
    }
}

async fn read_matching_sample(
    w: &mut tokio::sync::watch::Receiver<pm_zones::ZoneState>,
    zone: &Zone,
) -> (pm_zones::ZoneState, pm_zones::ClockSample) {
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let st = w.borrow_and_update().clone();
            let s = zone.clock_sample();
            let matches = ((st.transport == Transport::Playing) == s.playing)
                && (st.now_playing.as_ref().is_some_and(|np| {
                    np.item.id == s.item_id.unwrap_or(0) && np.position_ms == s.position_ms
                }) || (st.now_playing.is_none() && s.item_id.is_none() && s.position_ms == 0));
            if matches && !w.has_changed().unwrap_or(false) {
                return (st, s);
            }
            if !w.has_changed().unwrap_or(false) {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        }
    })
    .await
    .expect("matching ZoneState and ClockSample within timeout")
}

#[tokio::test]
async fn clock_zone_first_publish_after_stall_does_not_go_backward() {
    let gate = Arc::new(Gate::default());
    let empty_next = Arc::new(AtomicBool::new(false));
    let factory = Arc::new(GatedSilentFactory {
        gate: gate.clone(),
        empty_next,
    });
    let zones = Zones::new(factory.clone());
    let zone = zones.create_with("Party", Arc::new(pm_zones::ClockOutput::new()), factory);
    let mut item = QueueItem::new("track:stall-publish");
    item.duration_ms = Some(10_000);
    zone.enqueue(vec![item], Insert::End);

    let mut w = zone.watch();
    zone.play();
    tokio::time::timeout(
        Duration::from_secs(3),
        w.wait_for(|s| s.transport == Transport::Playing),
    )
    .await
    .expect("clock zone starts playing")
    .unwrap();
    let (_st0, s0) = read_matching_sample(&mut w, &zone).await;
    assert_eq!(s0.position_ms, 0);

    // Stall BEFORE the first write, then allow one block so publish() fires immediately.
    gate.blocked().await;
    tokio::time::sleep(Duration::from_millis(320)).await;
    gate.allow(1);
    tokio::time::timeout(Duration::from_secs(3), w.changed())
        .await
        .expect("first publish after pre-write stall")
        .unwrap();
    let (_st1, s1) = read_matching_sample(&mut w, &zone).await;
    let d_at1 = s1.at_ms.saturating_sub(s0.at_ms);
    assert!(
        s1.position_ms >= 280 && (s1.position_ms as i64 - d_at1 as i64).abs() <= 50,
        "pre-write stall first publish followed wall clock: pos1={}, d_at1={d_at1}",
        s1.position_ms
    );

    // Stall mid-track, then allow one block so publish() fires immediately without catch-up.
    gate.blocked().await;
    tokio::time::sleep(Duration::from_millis(320)).await;
    gate.allow(1);
    tokio::time::timeout(Duration::from_secs(3), w.changed())
        .await
        .expect("first publish after mid-track stall")
        .unwrap();
    let (_st2, s2) = read_matching_sample(&mut w, &zone).await;
    let d_pos2 = s2.position_ms as i64 - s1.position_ms as i64;
    let d_at2 = s2.at_ms as i64 - s1.at_ms as i64;
    assert!(
        s2.position_ms >= s1.position_ms + 280 && (d_pos2 - d_at2).abs() <= 50,
        "mid-track stall first publish did not go backward: s1={}, s2={}, d_pos2={d_pos2}, d_at2={d_at2}",
        s1.position_ms,
        s2.position_ms
    );

    gate.allow(1_000);
    zone.stop();
    zone.wait_stopped().await;
}

#[tokio::test]
async fn clock_zone_pause_right_after_stall_preserves_stalled_time() {
    let gate = Arc::new(Gate::default());
    let empty_next = Arc::new(AtomicBool::new(false));
    let factory = Arc::new(GatedSilentFactory {
        gate: gate.clone(),
        empty_next: empty_next.clone(),
    });
    let zones = Zones::new(factory.clone());
    let zone = zones.create_with("Party", Arc::new(pm_zones::ClockOutput::new()), factory);
    let mut item = QueueItem::new("track:stall-pause");
    item.duration_ms = Some(10_000);
    zone.enqueue(vec![item], Insert::End);

    let mut w = zone.watch();
    zone.play();
    tokio::time::timeout(
        Duration::from_secs(3),
        w.wait_for(|s| s.transport == Transport::Playing),
    )
    .await
    .expect("clock zone starts playing")
    .unwrap();
    let (_st0, s0) = read_matching_sample(&mut w, &zone).await;

    // Stall BEFORE the first write, then Pause before any block is written.
    gate.blocked().await;
    tokio::time::sleep(Duration::from_millis(320)).await;
    zone.pause();
    empty_next.store(true, Ordering::SeqCst);
    gate.allow(1);
    zone.wait_acked().await;
    let p1 = zone.clock_sample();
    assert!(!p1.playing);
    let d_at1 = p1.at_ms.saturating_sub(s0.at_ms);
    assert!(
        p1.position_ms >= 280 && (p1.position_ms as i64 - d_at1 as i64).abs() <= 50,
        "pause after pre-write stall kept stalled time: pos={}, d_at1={d_at1}",
        p1.position_ms
    );

    // Resume, write two blocks, stall mid-track, then Pause before any catch-up write.
    zone.play();
    gate.allow(2);
    tokio::time::timeout(
        Duration::from_secs(3),
        w.wait_for(|s| s.transport == Transport::Playing),
    )
    .await
    .expect("clock zone resumed")
    .unwrap();
    let (_st_res, s_res) = read_matching_sample(&mut w, &zone).await;
    gate.blocked().await;
    tokio::time::sleep(Duration::from_millis(320)).await;
    zone.pause();
    empty_next.store(true, Ordering::SeqCst);
    gate.allow(1);
    zone.wait_acked().await;
    let p2 = zone.clock_sample();
    assert!(!p2.playing);
    let d_pos2 = p2.position_ms as i64 - s_res.position_ms as i64;
    let d_at2 = p2.at_ms as i64 - s_res.at_ms as i64;
    assert!(
        p2.position_ms >= s_res.position_ms + 280 && (d_pos2 - d_at2).abs() <= 50,
        "pause after mid-track stall kept stalled time: s_res={}, p2={}, d_pos2={d_pos2}, d_at2={d_at2}",
        s_res.position_ms,
        p2.position_ms
    );

    // Resuming continues from the preserved paused position.
    zone.play();
    gate.allow(1_000);
    tokio::time::timeout(
        Duration::from_secs(3),
        w.wait_for(|s| {
            s.now_playing
                .as_ref()
                .is_some_and(|np| np.position_ms >= p2.position_ms + 30)
        }),
    )
    .await
    .expect("resumed from stalled pause position")
    .unwrap();

    zone.stop();
    zone.wait_stopped().await;
}

#[tokio::test]
async fn clock_zone_position_never_exceeds_song_length_after_stall() {
    let gate = Arc::new(Gate::default());
    let empty_next = Arc::new(AtomicBool::new(false));
    let factory = Arc::new(GatedSilentFactory {
        gate: gate.clone(),
        empty_next: empty_next.clone(),
    });
    let zones = Zones::new(factory.clone());
    let zone = zones.create_with("Party", Arc::new(pm_zones::ClockOutput::new()), factory);
    let mut t1 = QueueItem::new("track:short-1");
    t1.duration_ms = Some(200);
    let mut t2 = QueueItem::new("track:short-2");
    t2.duration_ms = Some(200);
    let mut t3 = QueueItem::new("track:next");
    t3.duration_ms = Some(10_000);
    let ids = zone.enqueue(vec![t1, t2, t3], Insert::End);
    let (id1, id2, id3) = (ids[0], ids[1], ids[2]);

    let mut w = zone.watch();
    zone.play();
    tokio::time::timeout(
        Duration::from_secs(3),
        w.wait_for(|s| s.transport == Transport::Playing),
    )
    .await
    .expect("clock zone starts playing")
    .unwrap();
    gate.blocked().await;

    // Stall longer than the entire 200 ms first track.
    tokio::time::sleep(Duration::from_millis(350)).await;
    gate.allow(1);
    tokio::time::timeout(Duration::from_secs(3), w.changed())
        .await
        .expect("publish after stall past song length")
        .unwrap();
    let (st1, s1) = read_matching_sample(&mut w, &zone).await;
    assert_eq!(s1.item_id, Some(id1));
    assert!(
        s1.position_ms <= 200 && st1.now_playing.as_ref().unwrap().position_ms <= 200,
        "playing position exceeded song length: sample={}, state={}",
        s1.position_ms,
        st1.now_playing.as_ref().unwrap().position_ms
    );

    // Pause there: paused position is also clamped to 200 ms.
    gate.blocked().await;
    zone.pause();
    empty_next.store(true, Ordering::SeqCst);
    gate.allow(1);
    zone.wait_acked().await;
    let p = zone.clock_sample();
    assert!(!p.playing);
    assert!(
        p.position_ms <= 200,
        "paused position exceeded song length: {}",
        p.position_ms
    );

    // Resume into Track 2 (200 ms), stall past Track 2's length without pausing, then let
    // Track 2 finish gaplessly into Track 3: Track 3 must start near 0 ms, not shifted by
    // Track 2's stall overshoot.
    zone.play();
    gate.allow(2);
    tokio::time::timeout(
        Duration::from_secs(3),
        w.wait_for(|s| s.now_playing.as_ref().is_some_and(|np| np.item.id == id2)),
    )
    .await
    .expect("transition to Track 2")
    .unwrap();
    gate.blocked().await;
    tokio::time::sleep(Duration::from_millis(350)).await;
    gate.allow(15);
    tokio::time::timeout(
        Duration::from_secs(3),
        w.wait_for(|s| s.now_playing.as_ref().is_some_and(|np| np.item.id == id3)),
    )
    .await
    .expect("gapless transition to Track 3")
    .unwrap();
    let (st3, s3) = read_matching_sample(&mut w, &zone).await;
    assert_eq!(s3.item_id, Some(id3));
    assert!(
        s3.position_ms < 150 && st3.now_playing.as_ref().unwrap().position_ms < 150,
        "Track 3 inherited Track 2 stall overshoot: sample={}, state={}",
        s3.position_ms,
        st3.now_playing.as_ref().unwrap().position_ms
    );

    gate.allow(1_000);
    zone.stop();
    zone.wait_stopped().await;
}
