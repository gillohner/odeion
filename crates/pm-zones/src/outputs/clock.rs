use crate::queue::QueueItem;
use crate::sink::{check_block, AudioSink, BufferLevel, Output, OutputId, SinkError};
use crate::source::{FrameSource, Processor, SourceError, SourceFactory};
use async_trait::async_trait;
use pm_model::{AudioBlock, AudioFormat, OutputCaps, SignalPath};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

/// Keep writes within this lookahead of real time so `position_ms` and command latency stay tight.
const AHEAD: Duration = Duration::from_millis(20);
/// Fallback silence length (15 minutes) when a queue item carries no known duration.
const DEFAULT_SILENT_MS: u64 = 900_000;
const BLOCK_FRAMES: usize = 1024;

static CLOCK_ORIGIN: OnceLock<Instant> = OnceLock::new();

/// Node-wide steady monotonic clock in milliseconds (never jumps backwards).
/// Starts at 1 so `0` on an uninitialized [`crate::ClockSample`] stays distinct from a real sample.
pub fn monotonic_ms() -> u64 {
    let origin = CLOCK_ORIGIN.get_or_init(Instant::now);
    let ms = u64::try_from(origin.elapsed().as_millis()).unwrap_or(u64::MAX);
    ms.saturating_add(1)
}

/// Silent output paced against a non-resetting monotonic clock with accurate `queued_frames`.
/// Used by clock zones (Listen together) so the node leads transport and position without
/// opening hardware audio devices.
pub struct ClockOutput {
    id: OutputId,
    caps: OutputCaps,
    frames: Arc<AtomicU64>,
    time: TimeSource,
}

#[derive(Clone)]
struct TimeSource {
    #[cfg(test)]
    test: Option<Arc<tests::TestClock>>,
}

impl TimeSource {
    fn system() -> Self {
        Self {
            #[cfg(test)]
            test: None,
        }
    }

    fn now(&self) -> Instant {
        #[cfg(test)]
        if let Some(c) = &self.test {
            return c.now();
        }
        Instant::now()
    }

    fn sleep(&self, dur: Duration) {
        if dur.is_zero() {
            return;
        }
        #[cfg(test)]
        if let Some(c) = &self.test {
            c.sleep(dur);
            return;
        }
        std::thread::sleep(dur);
    }
}

impl Default for ClockOutput {
    fn default() -> Self {
        Self::new()
    }
}

impl ClockOutput {
    pub fn new() -> Self {
        Self::with_id("")
    }

    pub fn with_id(id: &str) -> Self {
        Self {
            id: OutputId::new("clock", id),
            caps: OutputCaps::unlimited(),
            frames: Arc::new(AtomicU64::new(0)),
            time: TimeSource::system(),
        }
    }

    /// Total frames written through every sink opened on this output.
    pub fn frames_total(&self) -> u64 {
        self.frames.load(Ordering::Relaxed)
    }
}

#[async_trait]
impl Output for ClockOutput {
    fn id(&self) -> OutputId {
        self.id.clone()
    }

    fn name(&self) -> String {
        "Clock output".into()
    }

    fn caps(&self) -> &OutputCaps {
        &self.caps
    }

    async fn open(&self, fmt: AudioFormat) -> Result<Box<dyn AudioSink>, SinkError> {
        fmt.validate().map_err(|e| SinkError::Device(e.to_string()))?;
        if !self.caps.accepts(&fmt) {
            return Err(SinkError::UnsupportedFormat(self.id(), fmt));
        }
        Ok(Box::new(ClockSink {
            fmt,
            written: 0,
            total: self.frames.clone(),
            clock: None,
            time: self.time.clone(),
        }))
    }
}

struct ClockSink {
    fmt: AudioFormat,
    written: u64,
    total: Arc<AtomicU64>,
    /// Anchor `(start_instant, written_at_start)`, set when playback becomes active or on first
    /// write after open/flush and never reset on OS jitter so scheduler stalls never lose song time.
    clock: Option<(Instant, u64)>,
    time: TimeSource,
}

impl ClockSink {
    fn elapsed_frames_at(&self, now: Instant, start: Instant) -> u64 {
        let fps = u64::from(self.fmt.frames_per_second().max(1));
        let elapsed = now.saturating_duration_since(start);
        let frames = elapsed.as_nanos() * u128::from(fps) / 1_000_000_000;
        u64::try_from(frames).unwrap_or(u64::MAX)
    }

    fn played_duration(&self, frames: u64) -> Duration {
        let fps = u128::from(self.fmt.frames_per_second().max(1));
        let nanos = u64::try_from(u128::from(frames) * 1_000_000_000 / fps).unwrap_or(u64::MAX);
        Duration::from_nanos(nanos)
    }
}

impl AudioSink for ClockSink {
    fn format(&self) -> AudioFormat {
        self.fmt
    }

    fn write(&mut self, block: &AudioBlock) -> Result<(), SinkError> {
        check_block(self.fmt, block)?;
        let n = block.frames() as u64;
        if n == 0 {
            return Ok(());
        }
        if self.clock.is_none() {
            self.clock = Some((self.time.now(), self.written));
        }
        self.written += n;
        self.total.fetch_add(n, Ordering::Relaxed);
        if let Some((start, base)) = self.clock {
            let played = self.played_duration(self.written - base);
            let elapsed = self.time.now().saturating_duration_since(start);
            if played > elapsed + AHEAD {
                self.time.sleep(played - elapsed - AHEAD);
            }
        }
        Ok(())
    }

    fn buffer_level(&self) -> BufferLevel {
        let fps_u64 = u64::from(self.fmt.frames_per_second().max(1));
        let queued_frames = match self.clock {
            Some((start, base)) => {
                let elapsed_frames = self.elapsed_frames_at(self.time.now(), start);
                self.written.saturating_sub(base).saturating_sub(elapsed_frames)
            }
            None => 0,
        };
        BufferLevel {
            queued_frames,
            capacity_frames: (fps_u64 / 20).max(BLOCK_FRAMES as u64),
        }
    }

    fn flush(&mut self) -> Result<(), SinkError> {
        self.clock = None;
        Ok(())
    }

    fn drain(&mut self) -> Result<(), SinkError> {
        if let Some((start, base)) = self.clock {
            let played = self.played_duration(self.written - base);
            let elapsed = self.time.now().saturating_duration_since(start);
            self.time.sleep(played.saturating_sub(elapsed));
        }
        self.clock = None;
        Ok(())
    }

    fn frames_written(&self) -> u64 {
        self.written
    }

    fn frames_played(&self) -> u64 {
        match self.clock {
            Some((start, base)) => base.saturating_add(self.elapsed_frames_at(self.time.now(), start)),
            None => self.written,
        }
    }

    fn sync_clock(&mut self) {
        let now = self.time.now();
        match self.clock {
            None => self.clock = Some((now, self.written)),
            Some((start, base)) => {
                let played = base.saturating_add(self.elapsed_frames_at(now, start));
                if played > self.written {
                    self.clock = Some((now, self.written));
                }
            }
        }
    }
}

/// Zero-filled 44.1 kHz 16-bit stereo silence matching a song's duration.
pub struct SilentSource {
    fmt: AudioFormat,
    duration_ms: Option<u64>,
    total: u64,
    at: u64,
}

impl SilentSource {
    /// Create a silent source for `duration_ms`. When `None` or `0`, emits up to 15 minutes of
    /// silence while reporting `duration_ms() == None`.
    pub fn new(duration_ms: Option<u64>) -> Self {
        let fmt = AudioFormat::pcm(44_100, 16, 2);
        let known = duration_ms.filter(|&ms| ms > 0);
        let effective_ms = known.unwrap_or(DEFAULT_SILENT_MS);
        let total = u64::try_from((u128::from(effective_ms) * u128::from(fmt.rate_hz)).div_ceil(1000))
            .unwrap_or(u64::MAX)
            .max(1);
        Self {
            fmt,
            duration_ms: known,
            total,
            at: 0,
        }
    }
}

impl FrameSource for SilentSource {
    fn format(&self) -> AudioFormat {
        self.fmt
    }

    fn duration_ms(&self) -> Option<u64> {
        self.duration_ms
    }

    fn total_frames(&self) -> Option<u64> {
        Some(self.total)
    }

    fn next_block(&mut self) -> Result<Option<AudioBlock>, SourceError> {
        if self.at >= self.total {
            return Ok(None);
        }
        let n = (self.total - self.at).min(BLOCK_FRAMES as u64) as usize;
        self.at += n as u64;
        Ok(Some(AudioBlock::pcm_i32(
            self.fmt,
            vec![0; n * usize::from(self.fmt.channels)],
        )))
    }

    fn seek_ms(&mut self, ms: u64) -> Result<(), SourceError> {
        let target =
            u64::try_from((u128::from(ms) * u128::from(self.fmt.rate_hz)).div_ceil(1000)).unwrap_or(u64::MAX);
        self.at = target.min(self.total);
        Ok(())
    }

    fn place_ms(&self) -> Option<u64> {
        let fps = u128::from(self.fmt.rate_hz.max(1));
        Some(u64::try_from(u128::from(self.at) * 1000 / fps).unwrap_or(u64::MAX))
    }
}

/// Opens any queue item as a [`SilentSource`] of that item's duration (`QueueItem::duration_ms`,
/// falling back to a `silent:<ms>` URI), so a clock zone never touches audio files or streaming
/// accounts.
pub struct SilentSourceFactory;

impl SourceFactory for SilentSourceFactory {
    fn open(&self, item: &QueueItem) -> Result<Box<dyn FrameSource>, SourceError> {
        let ms = item.duration_ms.filter(|&d| d > 0).or_else(|| {
            item.uri
                .strip_prefix("silent:")
                .and_then(|s| s.parse::<u64>().ok())
                .filter(|&d| d > 0)
        });
        Ok(Box::new(SilentSource::new(ms)))
    }

    fn plan(
        &self,
        source: &dyn FrameSource,
        caps: &OutputCaps,
        output: &OutputId,
    ) -> Result<Box<dyn Processor>, SourceError> {
        let fmt = source.format();
        if !caps.accepts(&fmt) {
            return Err(SourceError::Negotiate {
                format: fmt,
                reason: format!("{output} does not accept {fmt}"),
            });
        }
        Ok(Box::new(SilentProc {
            fmt,
            path: SignalPath::default(),
        }))
    }
}

struct SilentProc {
    fmt: AudioFormat,
    path: SignalPath,
}

impl Processor for SilentProc {
    fn source_format(&self) -> AudioFormat {
        self.fmt
    }

    fn output_format(&self) -> AudioFormat {
        self.fmt
    }

    fn signal_path(&self) -> &SignalPath {
        &self.path
    }

    fn process(&mut self, block: AudioBlock) -> Result<AudioBlock, SourceError> {
        Ok(block)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pm_model::Samples;
    use std::sync::Mutex;

    pub(super) struct TestClock {
        origin: Instant,
        elapsed: Mutex<Duration>,
    }

    impl TestClock {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                origin: Instant::now(),
                elapsed: Mutex::new(Duration::ZERO),
            })
        }

        pub(super) fn now(&self) -> Instant {
            self.origin + *self.elapsed.lock().unwrap()
        }

        fn advance(&self, d: Duration) {
            *self.elapsed.lock().unwrap() += d;
        }

        pub(super) fn sleep(&self, d: Duration) {
            self.advance(d);
        }

        fn elapsed(&self) -> Duration {
            *self.elapsed.lock().unwrap()
        }
    }

    impl ClockOutput {
        fn with_test_clock(clock: Arc<TestClock>) -> Self {
            Self {
                id: OutputId::new("clock", ""),
                caps: OutputCaps::unlimited(),
                frames: Arc::new(AtomicU64::new(0)),
                time: TimeSource { test: Some(clock) },
            }
        }
    }

    #[test]
    fn monotonic_clock_starts_nonzero_and_advances() {
        let a = monotonic_ms();
        assert!(a >= 1);
        std::thread::sleep(Duration::from_millis(25));
        let b = monotonic_ms();
        assert!(b >= a + 15, "a={a}, b={b}");
    }

    #[tokio::test]
    async fn clock_output_paces_within_20ms_ahead_and_keeps_anchor_across_stalls() {
        let clock = TestClock::new();
        let out = ClockOutput::with_test_clock(clock.clone());
        assert_eq!(out.id(), OutputId::new("clock", ""));
        assert_eq!(ClockOutput::with_id("s1").id(), OutputId::new("clock", "s1"));
        assert!(out.caps().hw_volume.is_none());
        assert!(!out.caps().groupable);
        assert_eq!(out.caps().fixed_latency_ms, Some(0));

        let fmt = AudioFormat::pcm(8_000, 16, 1);
        let mut sink = out.open(fmt).await.unwrap();
        assert_eq!(sink.buffer_level().queued_frames, 0);
        assert_eq!(sink.frames_played(), 0);

        // Stall BEFORE the first write once playback starts (`sync_clock`).
        sink.sync_clock();
        clock.advance(Duration::from_millis(100));
        assert_eq!(
            sink.frames_played(),
            800,
            "stall before first write advances played frames"
        );
        assert_eq!(sink.buffer_level().queued_frames, 0);

        // Resync drops pre-write lag when starting a fresh track (`sync_clock` at track boundary).
        sink.sync_clock();
        assert_eq!(sink.frames_played(), 0);

        let block = AudioBlock::pcm_i32(fmt, vec![0; 200]); // 25 ms at 8 kHz
        let t0 = clock.elapsed();
        for _ in 0..8 {
            sink.write(&block).unwrap();
        }
        // 200 ms written with 20 ms lookahead -> exact 180 ms elapsed; 20 ms (160 frames) queued.
        assert_eq!(clock.elapsed() - t0, Duration::from_millis(180));
        let buf = sink.buffer_level();
        assert_eq!(buf.queued_frames, 160);
        assert_eq!(sink.frames_written(), 1_600);
        assert_eq!(sink.frames_played(), 1_440);
        assert_eq!(out.frames_total(), 1_600);

        // Stall 200 ms (longer than AHEAD): even BEFORE any catch-up write, `frames_played()`
        // tracks the wall clock instead of falling back to `written`.
        clock.advance(Duration::from_millis(200));
        assert_eq!(sink.buffer_level().queued_frames, 0);
        assert_eq!(sink.frames_played(), 3_040);

        // First catch-up write does not sleep and `frames_played()` does not go backward.
        let before_catchup = clock.elapsed();
        sink.write(&block).unwrap();
        assert_eq!(clock.elapsed(), before_catchup);
        assert_eq!(sink.frames_played(), 3_040);

        // Remaining 9 blocks (250 ms total burst): catches up to 380 + 20 = 400 ms, then paces
        // the remaining 50 ms so total elapsed is 430 ms (zero anchor slip).
        for _ in 0..9 {
            sink.write(&block).unwrap();
        }
        assert_eq!(clock.elapsed() - before_catchup, Duration::from_millis(50));
        assert_eq!(clock.elapsed() - t0, Duration::from_millis(430));
        assert_eq!(sink.frames_written(), 3_600);
        assert_eq!(sink.frames_played(), 3_440);

        // `sync_clock` while ahead preserves the lookahead buffer; when lagging, it drops lag.
        sink.sync_clock();
        assert_eq!(sink.frames_played(), 3_440);
        clock.advance(Duration::from_millis(100));
        assert_eq!(sink.frames_played(), 4_240);
        sink.sync_clock();
        assert_eq!(sink.frames_played(), 3_600);

        sink.flush().unwrap();
        assert_eq!(sink.buffer_level().queued_frames, 0);
        assert_eq!(sink.frames_played(), 3_600);

        // A block shorter than AHEAD (12.5 ms < 20 ms) returns immediately and reports nonzero queued frames.
        let small = AudioBlock::pcm_i32(fmt, vec![0; 100]);
        let before_small = clock.elapsed();
        sink.write(&small).unwrap();
        assert_eq!(clock.elapsed(), before_small);
        assert_eq!(sink.buffer_level().queued_frames, 100);
        sink.drain().unwrap();
        assert_eq!(
            clock.elapsed() - before_small,
            Duration::from_millis(12) + Duration::from_micros(500)
        );
        assert_eq!(sink.buffer_level().queued_frames, 0);
    }

    #[tokio::test]
    async fn clock_output_real_clock_paces_writes() {
        let out = ClockOutput::new();
        let fmt = AudioFormat::pcm(8_000, 16, 1);
        let mut sink = out.open(fmt).await.unwrap();
        let block = AudioBlock::pcm_i32(fmt, vec![0; 200]); // 25 ms
        let t0 = Instant::now();
        for _ in 0..8 {
            sink.write(&block).unwrap();
        }
        // Lower bound only: 200 ms written with 20 ms lookahead paces at least ~150 ms.
        assert!(
            t0.elapsed() >= Duration::from_millis(150),
            "elapsed={:?}",
            t0.elapsed()
        );
        assert!(sink.buffer_level().queued_frames <= 200);
        assert_eq!(sink.frames_written(), 1_600);
        assert_eq!(out.frames_total(), 1_600);
        sink.flush().unwrap();
        assert_eq!(sink.buffer_level().queued_frames, 0);
    }

    #[test]
    fn silent_source_emits_exact_duration_zeros_and_seeks() {
        let mut item = QueueItem::new("track:42");
        item.duration_ms = Some(123);
        let factory = SilentSourceFactory;
        let mut src = factory.open(&item).unwrap();
        assert_eq!(src.duration_ms(), Some(123));
        let mut frames = 0usize;
        while let Some(b) = src.next_block().unwrap() {
            let Samples::PcmI32(samples) = &b.samples else {
                panic!("expected integer PCM");
            };
            assert!(samples.iter().all(|&s| s == 0));
            frames += b.frames();
        }
        assert_eq!(frames as u64, src.total_frames().unwrap());
        assert_eq!(frames * 1000 / 44_100, 123);

        src.seek_ms(60).unwrap();
        assert_eq!(src.place_ms(), Some(60));
        let mut rest = 0usize;
        while let Some(b) = src.next_block().unwrap() {
            rest += b.frames();
        }
        assert_eq!((rest as u64 * 1000 / 44_100), 63);

        // Sub-100ms silent URI keeps its exact length rather than clamping up to 100 ms.
        let mut short = factory.open(&QueueItem::new("silent:40")).unwrap();
        assert_eq!(short.duration_ms(), Some(40));
        let mut short_frames = 0usize;
        while let Some(b) = short.next_block().unwrap() {
            short_frames += b.frames();
        }
        assert_eq!(short_frames * 1000 / 44_100, 40);

        // Untimed item reports duration_ms() == None rather than inventing a duration.
        let untimed = factory.open(&QueueItem::new("track:no-len")).unwrap();
        assert_eq!(untimed.duration_ms(), None);

        // Huge durations saturate instead of overflowing u64 arithmetic in seek_ms / place_ms.
        let mut huge = SilentSource::new(Some(u64::MAX));
        huge.seek_ms(u64::MAX).unwrap();
        assert!(huge.place_ms().is_some());

        // Planning checks output caps.
        let mut no_pcm = OutputCaps::unlimited();
        no_pcm.pcm_rates = vec![48_000];
        let err = factory.plan(untimed.as_ref(), &no_pcm, &OutputId::new("test", "x"));
        assert!(matches!(err, Err(SourceError::Negotiate { .. })));
    }
}
