//! What a zone pulls audio from.
//!
//! `pm-zones` owns the queue and transport but knows nothing about codecs:
//! `pm-audio` implements [`FrameSource`] (one decoded track), [`Processor`]
//! (the negotiated chain from source format to output format, with its
//! signal path) and [`SourceFactory`] (opens a [`QueueItem`] and plans a
//! chain against an output's caps). The engine in [`crate::zone`] drives
//! them from its audio thread.

use crate::queue::QueueItem;
use pm_model::{AudioBlock, AudioFormat, OutputCaps, SignalPath};

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SourceError {
    #[error("cannot open {uri}: {reason}")]
    Open { uri: String, reason: String },
    #[error("{reason}")]
    Stopped { uri: String, reason: String },
    #[error("decode error: {0}")]
    Decode(String),
    #[error("seek failed: {0}")]
    Seek(String),
    #[error("no path from {format} to this output: {reason}")]
    Negotiate { format: AudioFormat, reason: String },
}

impl SourceError {
    /// True when playback stopped or was refused because another device holds the account.
    pub fn stops_playback(&self) -> bool {
        match self {
            Self::Stopped { .. } => true,
            Self::Decode(m) => {
                let low = m.to_ascii_lowercase();
                low.contains("playing on another device")
                    || low.contains("on another device")
                    || low.contains("playing elsewhere")
                    || low.contains("too many active streams")
            }
            _ => false,
        }
    }

    /// Plain-words reason to surface when playback stops immediately without retrying.
    pub fn stop_reason(&self) -> String {
        match self {
            Self::Stopped { reason, .. } => reason.clone(),
            Self::Decode(m) => m.clone(),
            other => other.to_string(),
        }
    }
}

/// ReplayGain values from the track's tags, in dB (applied by the
/// pipeline's `loudness` stage when enabled).
#[derive(Debug, Clone, Copy, PartialEq, Default, serde::Serialize, serde::Deserialize)]
pub struct ReplayGain {
    pub track_db: Option<f32>,
    pub album_db: Option<f32>,
}

/// What is actually arriving for the playing track, for the player's quality label
/// (STEWARD-UX-PLAYER-SOURCES.md §2): the codec as people know it, and what the source knows
/// about its stream. The decoded rate and bit depth are `NowPlaying::source_format`.
#[derive(Debug, Clone, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize)]
pub struct StreamInfo {
    /// `FLAC`, `ALAC`, `MP3`, `AAC`, `Vorbis`, `Opus`, `WAV`, `DSD`…
    pub codec: String,
    /// The stream's bitrate, for lossy codecs (average for a file).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bitrate_kbps: Option<u32>,
    pub lossless: bool,
    /// Where it comes from: `library`, `tidal`, `qobuz`, `deezer`, `radio`… (the engine fills
    /// it from the queue item when the source leaves it empty).
    #[serde(default)]
    pub service: String,
    /// The service's quality tier, when it has tiers (`max`, `high`, `hires`, `cd`…).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tier: Option<String>,
    /// A short preview, not the whole track (Deezer without a partner agreement).
    #[serde(default)]
    pub preview: bool,
}

/// A source with ReplayGain attached (the opener knows the tags, the
/// decoder does not).
pub struct WithReplayGain {
    pub inner: Box<dyn FrameSource>,
    pub gain: ReplayGain,
}

impl FrameSource for WithReplayGain {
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
        self.inner.next_block()
    }
    fn seek_ms(&mut self, ms: u64) -> Result<(), SourceError> {
        self.inner.seek_ms(ms)
    }
    fn resume_ms(&mut self, ms: u64) -> Result<u64, SourceError> {
        self.inner.resume_ms(ms)
    }
    fn place_ms(&self) -> Option<u64> {
        self.inner.place_ms()
    }
    fn seeking(&self) -> bool {
        self.inner.seeking()
    }
    fn finalize(&mut self) -> Option<bool> {
        self.inner.finalize()
    }
    fn replay_gain(&self) -> Option<ReplayGain> {
        Some(self.gain)
    }
    fn stream_info(&self) -> Option<StreamInfo> {
        self.inner.stream_info()
    }
    fn lossy_source(&self) -> bool {
        self.inner.lossy_source()
    }
    fn stream_title(&mut self) -> Option<String> {
        self.inner.stream_title()
    }
}

/// A source that leaves out its first frames: a stream opened again from its start to carry on
/// where it was (the engine, when a seek in it failed). A later seek goes to the source as is.
pub struct SkipFrames {
    pub inner: Box<dyn FrameSource>,
    /// Frames still to leave out.
    left: u64,
    /// While `inner` says a seek is under way: what was left before it, and where `inner` was.
    held: Option<(u64, u64)>,
}

impl SkipFrames {
    pub fn new(inner: Box<dyn FrameSource>, left: u64) -> Self {
        Self {
            inner,
            left,
            held: None,
        }
    }

    /// The seek failed: what was left counts again, unless `inner` has moved since (an earlier
    /// seek had already taken it elsewhere).
    fn put_back(&mut self) {
        if let Some((left, place)) = self.held.take() {
            let moved = self.inner.place_ms() != Some(place);
            self.left = if moved { 0 } else { left };
        }
    }
}

impl FrameSource for SkipFrames {
    fn format(&self) -> AudioFormat {
        self.inner.format()
    }
    fn duration_ms(&self) -> Option<u64> {
        self.inner.duration_ms()
    }
    fn total_frames(&self) -> Option<u64> {
        self.inner.total_frames()
    }
    /// Leaves out at most 64 blocks a call (an empty block then), so the engine keeps answering
    /// stop, pause and next while a long stretch is skipped.
    fn next_block(&mut self) -> Result<Option<AudioBlock>, SourceError> {
        let mut dropped = 0;
        loop {
            let mut b = match self.inner.next_block() {
                Ok(Some(b)) => b,
                Ok(None) => return Ok(None),
                Err(e) => {
                    if matches!(e, SourceError::Seek(_)) {
                        self.put_back();
                    }
                    return Err(e);
                }
            };
            if b.is_empty() {
                return Ok(Some(b));
            }
            self.held = None;
            if self.left > 0 {
                let n = self.left.min(b.frames() as u64);
                b.drop_front(n as usize);
                self.left -= n;
                dropped += 1;
                if b.is_empty() && dropped < 64 {
                    continue;
                }
            }
            return Ok(Some(b));
        }
    }
    fn seek_ms(&mut self, ms: u64) -> Result<(), SourceError> {
        // (an earlier seek has worked: what was left before it is over)
        if !self.inner.seeking() {
            self.held = None;
        }
        let place = self.inner.place_ms();
        if let Err(e) = self.inner.seek_ms(ms) {
            self.put_back();
            return Err(e);
        }
        if !self.inner.seeking() {
            self.held = None;
        } else if self.held.is_none() {
            self.held = place.map(|at| (self.left, at));
        }
        self.left = 0;
        Ok(())
    }
    fn resume_ms(&mut self, ms: u64) -> Result<u64, SourceError> {
        // (nothing was given yet since that place)
        if self.left > 0 {
            return Ok(self.place_ms().unwrap_or(ms));
        }
        self.inner.resume_ms(ms)
    }
    fn place_ms(&self) -> Option<u64> {
        let left = self.left * 1000 / u64::from(self.format().frames_per_second().max(1));
        self.inner.place_ms().map(|at| at + left)
    }
    fn seeking(&self) -> bool {
        self.inner.seeking()
    }
    /// Not the whole stream was played: no whole-file check.
    fn finalize(&mut self) -> Option<bool> {
        None
    }
    fn replay_gain(&self) -> Option<ReplayGain> {
        self.inner.replay_gain()
    }
    fn stream_info(&self) -> Option<StreamInfo> {
        self.inner.stream_info()
    }
    fn lossy_source(&self) -> bool {
        self.inner.lossy_source()
    }
    fn stream_title(&mut self) -> Option<String> {
        self.inner.stream_title()
    }
}

/// One decoded track. Methods block (file I/O); the zone calls them from its
/// audio thread.
pub trait FrameSource: Send {
    /// The source's native format; every block has it.
    fn format(&self) -> AudioFormat;
    fn duration_ms(&self) -> Option<u64>;
    /// The whole track's length to the frame, when the source knows it (a DSD file).
    fn total_frames(&self) -> Option<u64> {
        None
    }
    /// Next block, `None` at the end of the track. An empty one: nothing yet (a seek under way),
    /// ask again. [`SourceError::Seek`]: the last seek didn't work after all, and the source goes
    /// on from [`Self::place_ms`] (where it was before the seek when it can't say).
    fn next_block(&mut self) -> Result<Option<AudioBlock>, SourceError>;
    /// Accurate seek: the next block starts at `ms`.
    fn seek_ms(&mut self, ms: u64) -> Result<(), SourceError>;
    /// Play goes on after a pause at `ms`, at most what an output holds behind the next block.
    /// A source for which a seek costs a lot may go on from its next block instead. Answers the
    /// place it goes on from.
    fn resume_ms(&mut self, ms: u64) -> Result<u64, SourceError> {
        self.seek_ms(ms).map(|()| ms)
    }
    /// Where the next block with audio starts, when the source keeps count.
    fn place_ms(&self) -> Option<u64> {
        None
    }
    /// Whether the last seek is still on its way: it may yet turn out not to work (see
    /// [`Self::next_block`]).
    fn seeking(&self) -> bool {
        false
    }
    /// Codec verification once the end was reached (FLAC MD5); `None` when
    /// the codec has none.
    fn finalize(&mut self) -> Option<bool> {
        None
    }
    /// ReplayGain from the track's tags, when known.
    fn replay_gain(&self) -> Option<ReplayGain> {
        None
    }
    /// The audio went through a lossy codec; the signal path says so.
    fn lossy_source(&self) -> bool {
        false
    }
    /// A new in-stream title (internet radio's ICY `StreamTitle`) since the
    /// last call; `None` when nothing changed. Polled once per block.
    fn stream_title(&mut self) -> Option<String> {
        None
    }
    /// What is arriving (codec, bitrate, service tier); `None` when the source can't say.
    fn stream_info(&self) -> Option<StreamInfo> {
        None
    }
}

/// The negotiated chain from a source format to the output format the sink
/// is opened in. Stateful (dither, volume ramps), one per track.
pub trait Processor: Send {
    fn source_format(&self) -> AudioFormat;
    fn output_format(&self) -> AudioFormat;
    fn signal_path(&self) -> &SignalPath;
    fn process(&mut self, block: AudioBlock) -> Result<AudioBlock, SourceError>;
    /// Flush stages with internal delay at the end of the track.
    fn finish(&mut self) -> Result<Option<AudioBlock>, SourceError> {
        Ok(None)
    }
    /// The source was sought: what the stages hold is from before it and is not to be heard.
    fn sought(&mut self) {}
    /// What the next track's chain may take over when this one's track has ended, in place of
    /// [`Self::finish`]: a chain that can't be cut between two tracks without a seam (DSD to
    /// PCM). `None` for any other.
    fn tail(&mut self) -> Option<&mut dyn std::any::Any> {
        None
    }
    /// Go on from the [`Self::tail`] of the track before; false (and nothing changed) when it
    /// doesn't fit this chain: both tracks then end and begin on their own.
    fn take_over(&mut self, _tail: &mut dyn std::any::Any) -> bool {
        false
    }
}

/// Opens queue items and plans chains. Shared by every zone of a node.
pub trait SourceFactory: Send + Sync {
    fn open(&self, item: &QueueItem) -> Result<Box<dyn FrameSource>, SourceError>;
    /// What shuffle weighs for each of `items`, in their order (play history, skips); nothing
    /// known by default.
    fn shuffle_hints(&self, items: &[QueueItem]) -> Vec<crate::queue::ShuffleHint> {
        vec![crate::queue::ShuffleHint::default(); items.len()]
    }
    /// Plan the chain from `source` to `output` (per-zone DSP keys on the
    /// output; the source supplies its format and ReplayGain).
    fn plan(
        &self,
        source: &dyn FrameSource,
        caps: &OutputCaps,
        output: &crate::sink::OutputId,
    ) -> Result<Box<dyn Processor>, SourceError>;
}

#[cfg(test)]
mod stream_info_tests {
    use super::StreamInfo;

    /// Older nodes and sources leave members out: they read as empty, and what is unknown is
    /// left out of the JSON again.
    #[test]
    fn stream_info_defaults() {
        let f: StreamInfo = serde_json::from_str(r#"{"codec":"FLAC","lossless":true}"#).unwrap();
        assert_eq!(
            f,
            StreamInfo {
                codec: "FLAC".into(),
                bitrate_kbps: None,
                lossless: true,
                service: String::new(),
                tier: None,
                preview: false,
            }
        );
        let json = serde_json::to_value(&f).unwrap();
        assert_eq!(
            json,
            serde_json::json!({"codec": "FLAC", "lossless": true, "service": "", "preview": false})
        );
    }
}

#[cfg(test)]
mod skip_tests {
    use super::*;

    /// Blocks of 10 frames, each sample its frame number.
    struct Count(u64);

    impl FrameSource for Count {
        fn format(&self) -> AudioFormat {
            AudioFormat::pcm(1000, 16, 1)
        }
        fn duration_ms(&self) -> Option<u64> {
            None
        }
        fn next_block(&mut self) -> Result<Option<AudioBlock>, SourceError> {
            let from = self.0;
            self.0 += 10;
            Ok(Some(AudioBlock::pcm_i32(
                self.format(),
                (from..from + 10).map(|f| f as i32).collect(),
            )))
        }
        fn seek_ms(&mut self, _: u64) -> Result<(), SourceError> {
            Ok(())
        }
    }

    #[test]
    fn skip_frames_leaves_out_the_start_and_hands_back_control_on_a_long_skip() {
        let mut s = SkipFrames::new(Box::new(Count(0)), 25);
        let b = s.next_block().unwrap().unwrap();
        assert_eq!(b.samples, pm_model::Samples::PcmI32((25..30).collect()));
        // 64 blocks dropped, then an empty block: the engine gets a turn
        let mut s = SkipFrames::new(Box::new(Count(0)), 1000);
        assert!(s.next_block().unwrap().unwrap().is_empty());
        assert_eq!(s.left, 1000 - 640);
        let b = s.next_block().unwrap().unwrap();
        assert_eq!(b.samples, pm_model::Samples::PcmI32((1000..1010).collect()));
    }

    /// [`Count`], whose every seek fails a block later, but one to an even second, which is there at
    /// once (an empty block first, too), and one to 7000, which gets there a block later. One that doesn't know its place (`2`: false) says neither.
    struct Refusing(Count, Turn, bool);

    #[derive(PartialEq)]
    enum Turn {
        Block,
        There,
        Lands,
        Waits,
        Fails,
    }

    impl FrameSource for Refusing {
        fn format(&self) -> AudioFormat {
            self.0.format()
        }
        fn duration_ms(&self) -> Option<u64> {
            None
        }
        fn next_block(&mut self) -> Result<Option<AudioBlock>, SourceError> {
            let (now, then) = match self.1 {
                Turn::Block => return self.0.next_block(),
                Turn::Fails => (Err(SourceError::Seek("no".into())), Turn::Block),
                Turn::Waits => (Ok(Vec::new()), Turn::Fails),
                Turn::Lands => (Ok(Vec::new()), Turn::There),
                Turn::There => (Ok(Vec::new()), Turn::Block),
            };
            self.1 = then;
            now.map(|none| Some(AudioBlock::pcm_i32(self.format(), none)))
        }
        fn seek_ms(&mut self, ms: u64) -> Result<(), SourceError> {
            if ms > 9000 {
                return Err(SourceError::Seek("no".into()));
            }
            let there = ms.is_multiple_of(2000) || ms == 7000;
            if there {
                self.0 .0 = ms;
            }
            self.1 = match (self.2, there) {
                (false, _) => Turn::Block,
                (true, true) if ms == 7000 => Turn::Lands,
                (true, true) => Turn::There,
                (true, false) => Turn::Waits,
            };
            Ok(())
        }
        fn place_ms(&self) -> Option<u64> {
            self.2.then_some(self.0 .0)
        }
        fn seeking(&self) -> bool {
            matches!(self.1, Turn::Lands | Turn::Waits | Turn::Fails)
        }
    }

    /// A seek during the skip that fails a moment later: the skip goes on, to the same place.
    #[test]
    fn a_seek_that_fails_leaves_the_skip_as_it_was() {
        let mut s = SkipFrames::new(Box::new(Refusing(Count(0), Turn::Block, true)), 1000);
        assert!(s.next_block().unwrap().unwrap().is_empty());
        // (paused and on again meanwhile: nothing was given yet)
        s.resume_ms(1000).unwrap();
        assert_eq!((s.left, s.held), (360, None), "not sought");
        assert!(s.seek_ms(10_000).is_err());
        assert_eq!(s.place_ms(), Some(1000));
        // Refused at once, while another is under way
        s.seek_ms(3000).unwrap();
        assert!(s.seek_ms(10_000).is_err());
        assert_eq!((s.left, s.place_ms()), (360, Some(1000)));
        s.seek_ms(3000).unwrap();
        s.seek_ms(5000).unwrap();
        assert!(s.next_block().unwrap().unwrap().is_empty());
        assert!(matches!(s.next_block(), Err(SourceError::Seek(_))));
        assert_eq!(s.place_ms(), Some(1000));
        let b = s.next_block().unwrap().unwrap();
        assert_eq!(b.samples, pm_model::Samples::PcmI32((1000..1010).collect()));
    }

    /// There and back to where the skip was, then one that fails: it goes on from there.
    #[test]
    fn a_seek_that_fails_after_a_way_there_and_back_leaves_nothing_out() {
        let mut s = SkipFrames::new(Box::new(Refusing(Count(0), Turn::Block, true)), 5000);
        for _ in 0..3 {
            assert!(s.next_block().unwrap().unwrap().is_empty());
        }
        // (three turns of 640 frames, and on to an even second)
        s.inner.seek_ms(2000).unwrap();
        s.seek_ms(4000).unwrap();
        s.seek_ms(2000).unwrap();
        s.seek_ms(5000).unwrap();
        assert!(s.next_block().unwrap().unwrap().is_empty());
        assert!(matches!(s.next_block(), Err(SourceError::Seek(_))));
        assert_eq!(s.place_ms(), Some(2000));
    }

    /// To exactly where the stream stood, then one that fails: the first one worked, so nothing is
    /// left out any more.
    #[test]
    fn a_seek_to_where_the_stream_stood_ends_the_skip() {
        for (to, turn_between) in [(2000, false), (2000, true), (7000, true)] {
            let mut s = SkipFrames::new(Box::new(Refusing(Count(0), Turn::Block, true)), 5000);
            assert!(s.next_block().unwrap().unwrap().is_empty());
            s.inner.seek_ms(to).unwrap();
            s.seek_ms(to).unwrap();
            if turn_between {
                assert!(s.next_block().unwrap().unwrap().is_empty());
            }
            s.seek_ms(5000).unwrap();
            assert!(s.next_block().unwrap().unwrap().is_empty());
            assert!(matches!(s.next_block(), Err(SourceError::Seek(_))));
            assert_eq!(s.place_ms(), Some(to));
            let b = s.next_block().unwrap().unwrap();
            let to = to as i32;
            assert_eq!(b.samples, pm_model::Samples::PcmI32((to..to + 10).collect()));
        }
    }

    /// The same in a source that doesn't say where it is: its seeks work or fail at once.
    #[test]
    fn a_seek_refused_at_once_in_a_source_without_a_place() {
        let skipping = || {
            let mut s = SkipFrames::new(Box::new(Refusing(Count(0), Turn::Block, false)), 1000);
            assert!(s.next_block().unwrap().unwrap().is_empty());
            s
        };
        let mut s = skipping();
        assert!(s.seek_ms(10_000).is_err());
        let b = s.next_block().unwrap().unwrap();
        assert_eq!(b.samples, pm_model::Samples::PcmI32((1000..1010).collect()));
        let mut s = skipping();
        s.seek_ms(4000).unwrap();
        assert!(s.seek_ms(10_000).is_err());
        let b = s.next_block().unwrap().unwrap();
        assert_eq!(b.samples, pm_model::Samples::PcmI32((4000..4010).collect()));
    }

    /// The seek before it worked: it goes on from there, and nothing more is left out.
    #[test]
    fn a_seek_that_fails_after_one_that_worked_goes_on_from_that() {
        for refused_at_once in [false, true] {
            let mut s = SkipFrames::new(Box::new(Refusing(Count(0), Turn::Block, true)), 1000);
            assert!(s.next_block().unwrap().unwrap().is_empty());
            s.seek_ms(4000).unwrap();
            assert!(s.next_block().unwrap().unwrap().is_empty());
            if refused_at_once {
                assert!(s.seek_ms(10_000).is_err());
            } else {
                s.seek_ms(5000).unwrap();
                assert!(s.next_block().unwrap().unwrap().is_empty());
                assert!(matches!(s.next_block(), Err(SourceError::Seek(_))));
            }
            assert_eq!(s.place_ms(), Some(4000));
            let b = s.next_block().unwrap().unwrap();
            assert_eq!(b.samples, pm_model::Samples::PcmI32((4000..4010).collect()));
        }
    }
}
