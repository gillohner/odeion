//! The page's player, played here: a `pm_zones::Zone` on this device's output, with the page's
//! URLs as its queue. The page keeps its own queue, repeat and shuffle; it hands this player what
//! plays now and what comes next ([`AppPlayer::load`], [`AppPlayer::ahead`]), and hears what the
//! `<audio>` element would say through [`Status`]: playing or paused, where, and `ended` counted
//! up at the end of each song. When the next song was handed ahead, the zone joins it without a
//! gap and the status already names it when `ended` goes up.
//!
//! The output is taken through the endpoint's [`OutputOwner`]: this player opening it stops the
//! node's session on it, and the node opening it stops this player ([`Status::error`] says so).

use crate::source::UrlSources;
use pm_endpoint::owner::{Claim, Holder, OutputOwner, Stop};
use pm_model::{AudioBlock, AudioFormat, OutputCaps, SignalPath, Volume};
use pm_zones::{
    AudioSink, BufferLevel, Insert, Output, OutputDevice, OutputId, QueueItem, SinkError, StreamInfo,
    Transport, Zone, ZoneEvent, ZoneId, ZoneState,
};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

/// Why this player stopped when the node took its output.
pub const TAKEN_BY_NODE: &str = "the node plays on this device's zone now";
/// How long an open waits for the node's session to let go of the output.
const TAKE_WAIT: Duration = Duration::from_secs(3);
/// How long an already-opened song has to produce its first sound before failing.
const OPEN_SOUND_TIMEOUT: Duration = Duration::from_secs(10);
/// How long focus and the foreground service stay active after an unasked break or failed open
/// so the page's automatic retry can run without re-requesting focus from the background.
const RETRY_GRACE: Duration = Duration::from_secs(5);
/// Position-only changes reach the page at most this often.
const POSITION_EVERY: Duration = Duration::from_millis(500);

fn is_device_gone(message: &str) -> bool {
    message.ends_with(": paused") || message.contains("no longer where this phone plays")
}

pub(crate) fn is_playing_elsewhere(message: &str) -> bool {
    let low = message.to_ascii_lowercase();
    low.contains("playing on another device")
}

/// What the page's `<audio>`-like engine reads.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Status {
    /// What plays (or is paused) now: the URL the page loaded or handed ahead.
    pub url: Option<String>,
    pub transport: Transport,
    /// A new song is opening (HTTP open or waiting for its first sound): focus and service stay
    /// active, while `transport` never claims Playing until it actually sounds.
    pub opening: bool,
    /// An unasked break or failed open just happened: focus and service stay active briefly while
    /// the page's automatic retry opens it again.
    pub retrying: bool,
    pub position_ms: u64,
    pub duration_ms: Option<u64>,
    /// Songs that came to their end so far (the page's `ended`).
    pub ended: u64,
    /// Of those, the ones the zone went on from to the song handed ahead (it already plays it,
    /// `url` names it): the page's next `src` is that song, not a new one to open.
    pub advanced: u64,
    /// The last thing that went wrong, until the next start.
    pub error: Option<String>,
    /// Seeks that didn't work so far: the song goes on from where it was, and the page says each
    /// one once.
    pub missed_seeks: u64,
    /// The URL could not be played here (opened or decoded): the page plays it itself.
    pub refused: Option<String>,
    /// The node took the output for its own zone: paused here, [`Status::error`] says so.
    pub taken: bool,
    /// The stream broke mid-song: paused where it broke, [`Status::error`] says why (the page's
    /// mid-song retry opens it there again).
    pub broke: bool,
    /// The format and path of what plays, as a zone reports them.
    pub now_playing: Option<Playing>,
    /// What plays is the copy downloaded to this device (no stream).
    pub from_device: bool,
    pub output: OutputId,
    /// The hardware behind the output (a USB DAC), as the node's output list has it.
    pub device: Option<OutputDevice>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Playing {
    pub source_format: AudioFormat,
    pub output_format: AudioFormat,
    pub signal_path: SignalPath,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<StreamInfo>,
}

/// Called with the status whenever it changes.
pub type Notify = Arc<dyn Fn(&Status) + Send + Sync>;

/// Why [`AppPlayer::load`] didn't start a song.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LoadError {
    /// Something the app can't play itself (the page plays it in `<audio>`); otherwise it may
    /// pass (the page tries again, once, as with `<audio>`).
    pub refused: bool,
    /// Another load or a stop came after it: nothing to say to the listener.
    pub overtaken: bool,
    /// The node took the output while the song was opening: parked cleanly, no retry needed.
    pub taken: bool,
    pub message: String,
}

impl LoadError {
    fn overtaken() -> Self {
        Self {
            refused: false,
            overtaken: true,
            taken: false,
            message: "another song or a stop came first".into(),
        }
    }

    fn taken() -> Self {
        Self {
            refused: false,
            overtaken: false,
            taken: true,
            message: TAKEN_BY_NODE.into(),
        }
    }

    fn failed(message: impl Into<String>) -> Self {
        Self {
            refused: false,
            overtaken: false,
            taken: false,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for LoadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

/// An active `load()` switch/open from start of HTTP open until the new song sounds, fails,
/// or is paused/stopped/taken.
#[derive(Debug, Clone)]
struct Opening {
    generation: u64,
    /// `load()` began while the app was playing or already switching: the replaced song's end,
    /// cancel error and Stopped stay silent to the page and Android.
    replacing: bool,
    /// URL being opened or placed on the zone (`taken()` parks this song).
    target_url: String,
    /// Set once the opened source has been placed on the zone.
    item_id: Option<u64>,
    /// When the zone was asked to play `item_id` (cleared once the zone begins the song on the
    /// output/DAC; bounded by `open_sound_timeout`).
    zone_at: Option<Instant>,
    /// Requested start position reported while opening (and updated by seek while Phase 1 opens).
    at_ms: u64,
    /// Position threshold once the zone starts playing; `opening` ends only once `position_ms`
    /// moves past this point.
    sound_past_ms: u64,
    /// Set only by `resume_after_focus` so stale pre-pause `Playing` positions never clear
    /// `opening`/`resuming` before the zone emits `Resumed` or `TrackStarted`.
    awaits_resume: bool,
}

/// Where the page and the zone stand.
#[derive(Debug, Default, Clone)]
struct Page {
    url: Option<String>,
    /// Previous `url` held while a stopped/idle `load()` tentatively shows its URL during Phase 1.
    opening_prev_url: Option<Option<String>>,
    /// The zone's queue id of `url`.
    current: Option<u64>,
    /// Active open/switch state until the new song sounds or exits.
    opening: Option<Opening>,
    /// Preserved Phase 1 open parameters while `loading` is true so `pause()`/`play()` or
    /// `resume_after_focus()` during Phase 1 never lose `target_url`, `at_ms`, or `replacing`.
    pending_open: Option<Opening>,
    /// Queue id whose stream was cancelled by a new `load()` (so a late cancel error is not
    /// reported as a mid-song break if the new load is refused).
    cancelled_item: Option<u64>,
    /// The one the zone started last: just after a load still the song before it.
    started: Option<u64>,
    ahead: Option<(String, u64)>,
    /// What the page last said comes next (applied once no load is under way).
    want_ahead: Option<String>,
    ended: u64,
    advanced: u64,
    error: Option<String>,
    missed_seeks: u64,
    refused: Option<String>,
    /// The node took the output: paused here at this position (a play loads it again there).
    taken_at: Option<u64>,
    /// Generation of the `load()` parked by `taken()`, so `load()` returns [`LoadError::taken`].
    taken_gen: Option<u64>,
    /// Keep focus and service briefly after an unasked break or failed open so the page retries.
    retry_until: Option<Instant>,
    /// Raised by every load and stop: a load that finds it raised since it began was overtaken
    /// (another song, or a stop) and leaves the zone alone.
    generation: u64,
    /// Ends the newest load's stream, opening or playing, once another load or a stop comes.
    load_cancel: Option<crate::range::Cancel>,
    /// A load is opening its URL (the zone still holds the previous song).
    loading: bool,
    /// The listener/focus policy wants a pause (also holds a load still opening its URL).
    hold: bool,
    /// A transient focus loss may resume only until the next listener transport command.
    focus_resume: bool,
    /// The current song's stream broke (a decode error): the zone's next TrackEnded is no end.
    breaking: bool,
    /// Where the current song was last heard to be (the zone may already name the next one when
    /// the page learns the stream broke).
    heard_at: u64,
    /// It broke here: paused at this position (a play opens it again there; the page's retry).
    broke_at: Option<u64>,
    /// A play from the pause is under way, from here: if the output doesn't open again, the song
    /// is parked here (as a break) instead of the zone's stop at 0.
    resuming: Option<u64>,
}

/// What the page should hear of a zone event, and whether the zone must stop.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Heard {
    tell: bool,
    stop: bool,
}

impl From<bool> for Heard {
    fn from(tell: bool) -> Self {
        Heard { tell, stop: false }
    }
}

impl Page {
    fn opening_deadline(&self, timeout: Duration) -> Option<Instant> {
        self.opening.as_ref().and_then(|o| o.zone_at).map(|t| t + timeout)
    }

    fn retry_deadline(&self) -> Option<Instant> {
        self.retry_until
    }

    fn arm_retry_grace(&mut self, grace: Duration) {
        if !self.hold && self.taken_at.is_none() {
            self.retry_until = Some(Instant::now() + grace);
        }
    }

    /// What the zone says plays now (its id and position): where the current song is.
    fn note(&mut self, playing: Option<(u64, u64)>, transport: Transport) {
        let awaiting_resume = self.opening.as_ref().is_some_and(|o| o.awaits_resume);
        // Playing again: a play from the pause is over (whatever the order its events came in),
        // unless `resume_after_focus` still awaits the zone's `Resumed` or `TrackStarted`.
        if transport == Transport::Playing && !awaiting_resume {
            self.resuming = None;
        }
        if let Some((id, at)) = playing {
            if Some(id) == self.current {
                self.heard_at = at;
                if transport == Transport::Playing
                    && !awaiting_resume
                    && self
                        .opening
                        .as_ref()
                        .is_some_and(|o| o.item_id == Some(id) && at > o.sound_past_ms)
                {
                    self.opening = None;
                    self.retry_until = None;
                }
            }
        }
    }

    fn on_with_grace(&mut self, ev: &ZoneEvent, retry_grace: Duration) -> Heard {
        if let ZoneEvent::TrackStarted { item, .. } = ev {
            self.started = Some(item.id);
        }
        // Any zone event arriving during Phase 1 HTTP open belongs to the previous song, never
        // to the load in progress (whatever `hold`, `replacing`, or `started` say).
        let opening_in_open = self.opening.as_ref().is_some_and(|o| o.item_id.is_none());
        match ev {
            // While opening a new song, another song's TrackEnded says nothing and never ends opening.
            ZoneEvent::TrackEnded { item, .. }
                if self.opening.as_ref().is_some_and(|o| o.item_id != Some(item.id)) =>
            {
                false.into()
            }
            // The stream broke (the zone ends the song on a decode error, and would go on to the
            // song handed ahead): not its end. The TrackEnded that follows the error is swallowed.
            ZoneEvent::TrackEnded { item, .. } if Some(item.id) == self.current && self.breaking => {
                self.breaking = false;
                if self.opening.as_ref().is_some_and(|o| o.item_id == Some(item.id)) {
                    self.opening = None;
                }
                true.into()
            }
            ZoneEvent::TrackEnded { item, .. } if Some(item.id) == self.current => {
                self.ended += 1;
                // Handed ahead: the zone goes on with it, and the page hears both at once
                if let Some((url, id)) = self.ahead.take() {
                    self.url = Some(url.clone());
                    self.current = Some(id);
                    self.advanced += 1;
                    self.heard_at = 0;
                    // Keep the player active (`opening`) until the handed-ahead song produces sound.
                    // The zone itself may still wait on the network to open it; network read
                    // limits bound it, not our 10 s open timer (`zone_at: None`).
                    if !self.loading
                        && !self.hold
                        && self.error.is_none()
                        && self.taken_at.is_none()
                        && self.broke_at.is_none()
                    {
                        self.opening = Some(Opening {
                            generation: self.generation,
                            replacing: true,
                            target_url: url,
                            item_id: Some(id),
                            zone_at: None,
                            at_ms: 0,
                            sound_past_ms: 0,
                            awaits_resume: false,
                        });
                    }
                    // (a load under way keeps what the page said comes after its song)
                    if !self.loading {
                        self.want_ahead = None;
                    }
                } else if self.opening.as_ref().is_some_and(|o| o.item_id == Some(item.id)) {
                    self.opening = None;
                }
                true.into()
            }
            ZoneEvent::TrackStarted { item, .. } if opening_in_open => {
                let _ = item;
                false.into()
            }
            ZoneEvent::TrackStarted { item, .. } if Some(item.id) == self.current => {
                // Output/DAC open succeeded and the zone began this song: the 10 s open limit ends,
                // while `opening` itself remains active until audio actually sounds.
                if let Some(o) = self.opening.as_mut().filter(|o| o.item_id == Some(item.id)) {
                    o.zone_at = None;
                    if o.awaits_resume {
                        o.awaits_resume = false;
                        o.at_ms = 0;
                        o.sound_past_ms = 0;
                    }
                }
                if self.broke_at.is_none() {
                    self.error = None;
                    self.retry_until = None;
                }
                self.refused = None;
                self.breaking = false;
                self.resuming = None;
                true.into()
            }
            // The song handed ahead didn't open: something the app can't play is the page's to
            // play; anything else is an error (the page's retry runs)
            ZoneEvent::Skipped { item, reason } if Some(item.id) == self.current && !opening_in_open => {
                self.opening = None;
                if crate::source::is_refusal(reason) {
                    self.refused = Some(reason.clone());
                    self.retry_until = None;
                } else {
                    self.error = Some(reason.clone());
                    if !is_device_gone(reason) && !is_playing_elsewhere(reason) {
                        self.arm_retry_grace(retry_grace);
                    }
                }
                true.into()
            }
            ZoneEvent::Skipped { item, .. } if self.ahead.as_ref().is_some_and(|(_, id)| *id == item.id) => {
                // The next one can't play here: the page opens it when its turn comes
                self.ahead = None;
                false.into()
            }
            ZoneEvent::Error { message } => {
                if self.taken_at.is_some() {
                    return true.into();
                }
                if message.starts_with(pm_zones::CANNOT_SEEK) {
                    let its_own = !opening_in_open && self.started == self.current;
                    self.missed_seeks += u64::from(its_own);
                    if its_own {
                        if let Some(o) = self.opening.as_mut().filter(|o| o.item_id == self.current) {
                            o.at_ms = 0;
                            o.sound_past_ms = 0;
                        }
                    }
                    return its_own.into();
                }
                // A stream we ourselves cancelled for a new load: stop the zone cleanly so an
                // `ahead` track cannot start behind it. While Phase 1 opens the new load, stay
                // silent and keep `opening`.
                if message.starts_with("decode:")
                    && self.current.is_some()
                    && self.current == self.cancelled_item
                {
                    self.cancelled_item = None;
                    self.breaking = true;
                    if !opening_in_open {
                        self.opening = None;
                    }
                    return Heard {
                        tell: !opening_in_open,
                        stop: true,
                    };
                }
                // During Phase 1 HTTP open, or before the placed item has started on the zone,
                // ignore late decode or device-gone errors from the previous song.
                let before = self.started.is_some() && self.started != self.current;
                let pre_start = self
                    .opening
                    .as_ref()
                    .is_some_and(|o| o.item_id.is_some() && self.started != o.item_id);
                if opening_in_open
                    || (message.starts_with("decode:") && (before || pre_start))
                    || (pre_start && is_device_gone(message))
                {
                    return false.into();
                }
                self.opening = None;
                self.error = Some(message.clone());
                let gone = is_device_gone(message);
                let elsewhere = is_playing_elsewhere(message);
                let refused =
                    crate::source::is_refusal(message) || message.contains(crate::source::CANT_PLAY_HERE);
                // The output didn't open again for a play from the pause: parked where it paused
                // (except when `device_gone` already paused the zone, or another device took playback).
                if let Some(at) = self.resuming.take() {
                    if self.current.is_some() && self.broke_at.is_none() && !refused && !gone && !elsewhere {
                        self.breaking = message.starts_with("decode:");
                        self.broke_at = Some(at);
                        self.arm_retry_grace(retry_grace);
                        return Heard {
                            tell: true,
                            stop: true,
                        };
                    }
                }
                // The stream broke (the zone says "decode: …" and then ends the song): paused
                // where it was last heard, at once, and the zone stops there (unless another device
                // took playback on the account, which must stop immediately without retrying).
                if message.starts_with("decode:")
                    && self.current.is_some()
                    && self.broke_at.is_none()
                    && !elsewhere
                {
                    self.breaking = true;
                    self.broke_at = Some(self.heard_at);
                    if !refused && !gone {
                        self.arm_retry_grace(retry_grace);
                    }
                    return Heard {
                        tell: true,
                        stop: true,
                    };
                }
                if !refused && !gone && !elsewhere {
                    self.arm_retry_grace(retry_grace);
                }
                true.into()
            }
            ZoneEvent::Stopped { queue_ended }
                if self
                    .opening
                    .as_ref()
                    .is_some_and(|o| o.item_id.is_none() || !*queue_ended || self.started != o.item_id) =>
            {
                false.into()
            }
            ZoneEvent::Stopped { .. } => {
                self.opening = None;
                self.resuming = None;
                true.into()
            }
            // Playing again: output/DAC reopened; a pause-resume is underway no more; an old reason no longer applies
            ZoneEvent::Resumed => {
                if let Some(o) = self.opening.as_mut().filter(|o| o.item_id.is_some()) {
                    o.awaits_resume = false;
                }
                self.resuming = None;
                if self.broke_at.is_none() {
                    self.retry_until = None;
                    if self.taken_at.is_none() {
                        self.error = None;
                    }
                }
                true.into()
            }
            // A late `Paused` from a short alert after `resume_after_focus` cleared `hold` never ends
            // a resumed `opening` or a broken song's retry hold.
            ZoneEvent::Paused { .. } if !self.hold && (self.opening.is_some() || self.broke_at.is_some()) => {
                false.into()
            }
            // (a device gone pauses before its error: that error stays a pause with its reason)
            ZoneEvent::Paused { .. } => {
                self.opening = None;
                self.resuming = None;
                self.retry_until = None;
                true.into()
            }
            ZoneEvent::Seeked { position_ms } => {
                if let Some(o) = self.opening.as_mut().filter(|o| o.item_id.is_some()) {
                    o.at_ms = *position_ms;
                    o.sound_past_ms = *position_ms;
                }
                true.into()
            }
            _ => false.into(),
        }
    }

    fn status(&self, z: Option<&ZoneState>, output: &dyn Output) -> Status {
        let opening = self.opening.is_some();
        let retrying = self.retry_until.is_some_and(|u| Instant::now() < u);
        let np = z.and_then(|z| z.now_playing.as_ref());
        let mine = np.filter(|np| Some(np.item.id) == self.current);
        let (transport, position_ms) = if let Some(at) = self.taken_at.or(self.broke_at) {
            (Transport::Paused, at)
        } else if let Some(o) = &self.opening {
            if o.item_id.is_none() && o.replacing {
                if let (Some(z), Some(np)) = (z, mine) {
                    (z.transport, np.position_ms)
                } else {
                    (Transport::Stopped, o.at_ms)
                }
            } else {
                let pos = mine
                    .filter(|np| o.item_id == Some(np.item.id) && np.position_ms > 0)
                    .map_or(o.at_ms, |np| np.position_ms);
                (Transport::Stopped, pos)
            }
        } else if let (Some(z), Some(np)) = (z, mine) {
            (z.transport, np.position_ms)
        } else {
            (Transport::Stopped, 0)
        };
        Status {
            url: self.url.clone(),
            transport,
            opening,
            retrying,
            position_ms,
            duration_ms: mine.and_then(|np| np.duration_ms),
            ended: self.ended,
            advanced: self.advanced,
            error: self.error.clone(),
            missed_seeks: self.missed_seeks,
            refused: self.refused.clone(),
            taken: self.taken_at.is_some(),
            broke: self.broke_at.is_some(),
            now_playing: mine.map(|np| Playing {
                source_format: np.source_format,
                output_format: np.output_format,
                signal_path: np.signal_path.clone(),
                format: np.format.clone(),
            }),
            from_device: false,
            output: output.id(),
            device: output.device(),
        }
    }
}

struct Inner {
    output: Arc<dyn Output>,
    owner: OutputOwner,
    sources: Arc<UrlSources>,
    zone: Mutex<Option<Arc<Zone>>>,
    page: Mutex<Page>,
    notify: Mutex<Option<Notify>>,
    last: Mutex<Option<(Status, Instant)>>,
    /// Serialize snapshots and delivery: an older callback cannot replace newer session state.
    delivery: Mutex<()>,
    /// The USB DAC the player paused on (see [`same_dac`]); a stop or a failed open forgets it.
    paused_dac: Arc<Mutex<Option<String>>>,
    /// Automatic focus resume cannot preempt an owner who used the output since the pause.
    resume_owner: Arc<Mutex<Option<u64>>>,
    /// Wakes `watch()` when a load enters Phase 2 or arms `retry_until` (shared without `Inner` so
    /// `watch()` never holds a strong `Arc<Inner>` across sleeps).
    wake_watch: Arc<tokio::sync::Notify>,
    open_sound_timeout: Duration,
    retry_grace: Duration,
}

impl Drop for Inner {
    fn drop(&mut self) {
        self.wake_watch.notify_waiters();
    }
}

/// The app's own player on one output. Cloning shares it.
#[derive(Clone)]
pub struct AppPlayer {
    inner: Arc<Inner>,
}

impl AppPlayer {
    /// A player on `output`, taken through `owner` (the endpoint's, so the node's zone on the
    /// same output and this player never play at once).
    pub fn new(output: Arc<dyn Output>, owner: OutputOwner) -> Self {
        Self::with_timeouts(output, owner, OPEN_SOUND_TIMEOUT, RETRY_GRACE)
    }

    #[cfg(test)]
    fn with_open_timeout(output: Arc<dyn Output>, owner: OutputOwner, open_sound_timeout: Duration) -> Self {
        Self::with_timeouts(output, owner, open_sound_timeout, RETRY_GRACE)
    }

    fn with_timeouts(
        output: Arc<dyn Output>,
        owner: OutputOwner,
        open_sound_timeout: Duration,
        retry_grace: Duration,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                output,
                owner,
                sources: Arc::new(UrlSources::new()),
                zone: Mutex::default(),
                page: Mutex::default(),
                notify: Mutex::default(),
                last: Mutex::default(),
                delivery: Mutex::default(),
                paused_dac: Arc::default(),
                resume_owner: Arc::default(),
                wake_watch: Arc::new(tokio::sync::Notify::new()),
                open_sound_timeout,
                retry_grace,
            }),
        }
    }

    /// Where each change goes (the page).
    pub fn on_change(&self, f: Notify) {
        *self.inner.notify.lock().unwrap_or_else(|e| e.into_inner()) = Some(f);
    }

    /// The URL opener (files kept on this device go there).
    pub fn sources(&self) -> &UrlSources {
        &self.inner.sources
    }

    pub fn status(&self) -> Status {
        let z = self.zone_state();
        let mut p = self.page();
        if let Some(z) = z.as_ref() {
            let playing = z.now_playing.as_ref().map(|np| (np.item.id, np.position_ms));
            p.note(playing, z.transport);
        }
        let mut st = p.status(z.as_ref(), &*self.inner.output);
        drop(p);
        st.from_device = st.now_playing.is_some()
            && st
                .url
                .as_deref()
                .is_some_and(|u| self.inner.sources.from_device(u));
        st
    }

    fn page(&self) -> std::sync::MutexGuard<'_, Page> {
        self.inner.page.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn zone_state(&self) -> Option<ZoneState> {
        self.inner
            .zone
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|z| z.state())
    }

    /// The zone, made on first use with its watcher.
    fn zone(&self) -> Arc<Zone> {
        let mut slot = self.inner.zone.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(z) = slot.as_ref() {
            return z.clone();
        }
        let weak = Arc::downgrade(&self.inner);
        let owned: Arc<dyn Output> = Arc::new(Owned {
            inner: self.inner.output.clone(),
            paused_dac: self.inner.paused_dac.clone(),
            resume_owner: self.inner.resume_owner.clone(),
            owner: self.inner.owner.clone(),
            player: weak.clone(),
        });
        let zone = Arc::new(Zone::new(
            ZoneId::new("app"),
            &self.inner.output.name(),
            owned,
            self.inner.sources.clone(),
        ));
        *slot = Some(zone.clone());
        drop(slot);
        watch(weak, &zone, self.inner.wake_watch.clone());
        zone
    }

    /// Play `url` from `at_ms`, with `ahead` to follow it without a gap. Opens it first (network
    /// I/O: call from a blocking thread). On `Err`: [`LoadError::refused`] leaves the zone as it
    /// was so the page can play the song; `LoadError::overtaken` yields to a newer load or stop;
    /// `LoadError::taken` parks it for the node; otherwise the zone stops so the page can retry.
    pub fn load(&self, url: &str, at_ms: u64, ahead: Option<&str>) -> Result<(), LoadError> {
        let cancel = crate::range::Cancel::new();
        let z = self.zone_state();
        let z_playing = z.as_ref().is_some_and(|s| s.transport == Transport::Playing);
        let z_stopped = z.as_ref().is_none_or(|s| s.transport == Transport::Stopped);
        let mine = {
            let mut p = self.page();
            p.focus_resume = false;
            p.retry_until = None;
            p.taken_gen = None;
            *self.inner.resume_owner.lock().unwrap_or_else(|e| e.into_inner()) = None;
            let replacing = p.opening.as_ref().is_some_and(|o| o.replacing)
                || (!p.hold && p.taken_at.is_none() && p.broke_at.is_none() && p.url.is_some() && z_playing);
            p.generation += 1;
            let mine = p.generation;
            if let Some(prev) = p.load_cancel.replace(cancel.clone()) {
                prev.cancel();
            }
            self.inner.sources.cancel_zone_opens();
            p.cancelled_item = p.current;
            if let Some((_, ahead_id)) = p.ahead.take() {
                if let Some(z) = self.inner.zone.lock().unwrap_or_else(|e| e.into_inner()).clone() {
                    z.remove(ahead_id);
                }
            }
            p.loading = true;
            p.hold = false;
            p.want_ahead = ahead.map(str::to_string);
            if !replacing && z_stopped && p.taken_at.is_none() && p.broke_at.is_none() {
                p.current = None;
                let prev = p.url.replace(url.to_string());
                if p.opening_prev_url.is_none() {
                    p.opening_prev_url = Some(prev);
                }
            } else {
                p.opening_prev_url = None;
            }
            let op = Opening {
                generation: mine,
                replacing,
                target_url: url.to_string(),
                item_id: None,
                zone_at: None,
                at_ms,
                sound_past_ms: if at_ms > 1_000 { at_ms } else { 0 },
                awaits_resume: false,
            };
            p.pending_open = Some(op.clone());
            p.opening = Some(op);
            mine
        };
        self.changed(true);
        // (a decoder that panics on a strange file is a failure like another)
        let opened = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            self.inner.sources.open_url_with(url, Some(cancel), Some(mine))
        }))
        .unwrap_or_else(|_| Err("the app's decoder stopped on this stream".to_string()));
        let mut p = self.page();
        if p.generation != mine {
            if p.taken_gen == Some(mine) {
                return Err(LoadError::taken());
            }
            return Err(LoadError::overtaken());
        }
        p.loading = false;
        let pending = p.pending_open.take();
        self.inner.sources.chosen(mine);
        let source = match opened {
            Ok(s) => s,
            Err(message) if crate::source::is_refusal(&message) => {
                tracing::info!("the app's player leaves this one to the page: {message}");
                if p.opening.as_ref().is_some_and(|o| o.generation == mine) {
                    p.opening = None;
                }
                if let Some(prev) = p.opening_prev_url.take() {
                    p.url = prev;
                }
                drop(p);
                self.changed(true);
                return Err(LoadError {
                    refused: true,
                    overtaken: false,
                    taken: false,
                    message,
                });
            }
            Err(message) => {
                // The page shows this song now: what played before stops (the page tries again)
                tracing::info!("the app's player: the song didn't open: {message}");
                p.opening = None;
                p.opening_prev_url = None;
                p.cancelled_item = None;
                p.url = None;
                p.current = None;
                p.ahead = None;
                p.want_ahead = None;
                p.taken_at = None;
                p.broke_at = None;
                p.breaking = false;
                if !is_device_gone(&message) && !is_playing_elsewhere(&message) {
                    p.arm_retry_grace(self.inner.retry_grace);
                }
                *self.inner.paused_dac.lock().unwrap_or_else(|e| e.into_inner()) = None;
                let existing_zone = self.inner.zone.lock().unwrap_or_else(|e| e.into_inner()).clone();
                if let Some(z) = existing_zone {
                    z.stop();
                    z.clear();
                } else if p.retry_until.is_some() {
                    drop(p);
                    let _ = self.zone();
                    self.inner.wake_watch.notify_one();
                    self.changed(true);
                    return Err(LoadError::failed(message));
                }
                let wake_retry = p.retry_until.is_some();
                drop(p);
                if wake_retry {
                    self.inner.wake_watch.notify_one();
                }
                self.changed(true);
                return Err(LoadError::failed(message));
            }
        };
        // The queue changes under the page's lock, so no other load or stop comes in between
        let zone = self.zone();
        self.inner.sources.cancel_zone_opens();
        self.inner.sources.ready(url, source);
        let replacing = p
            .opening
            .as_ref()
            .or(pending.as_ref())
            .is_some_and(|o| o.replacing);
        let effective_at = p.opening.as_ref().or(pending.as_ref()).map_or(at_ms, |o| o.at_ms);
        let sound_past = if effective_at > 1_000 { effective_at } else { 0 };
        p.opening_prev_url = None;
        p.cancelled_item = None;
        p.error = None;
        p.refused = None;
        p.taken_at = None;
        p.broke_at = None;
        p.breaking = false;
        p.resuming = None;
        p.retry_until = None;
        p.heard_at = effective_at;
        let ahead = p.want_ahead.clone();
        let mut items = vec![QueueItem::new(url)];
        items.extend(ahead.as_deref().map(QueueItem::new));
        let ids = zone.replace(items);
        p.url = Some(url.to_string());
        p.current = ids.first().copied();
        p.opening = if p.hold {
            None
        } else {
            p.current.map(|id| Opening {
                generation: mine,
                replacing,
                target_url: url.to_string(),
                item_id: Some(id),
                zone_at: Some(Instant::now()),
                at_ms: effective_at,
                sound_past_ms: sound_past,
                awaits_resume: false,
            })
        };
        p.ahead = ahead.zip(ids.get(1).copied());
        zone.play_index(0);
        if effective_at > 1_000 {
            zone.seek_ms(effective_at);
        }
        if p.hold {
            zone.pause();
        }
        drop(p);
        self.inner.wake_watch.notify_one();
        self.changed(true);
        Ok(())
    }

    /// What comes after what plays now (`None`: nothing, the end of the page's queue). During a
    /// load it waits for it.
    pub fn ahead(&self, url: Option<&str>) {
        let mut p = self.page();
        p.want_ahead = url.map(str::to_string);
        if p.loading {
            return;
        }
        let Some(zone) = self.inner.zone.lock().unwrap_or_else(|e| e.into_inner()).clone() else {
            return;
        };
        if p.ahead.as_ref().map(|(u, _)| u.as_str()) == url {
            return;
        }
        if let Some((_, id)) = p.ahead.take() {
            zone.remove(id);
        }
        if let (Some(url), Some(_)) = (url, p.current) {
            let ids = zone.enqueue(vec![QueueItem::new(url)], Insert::End);
            p.ahead = ids.first().map(|id| (url.to_string(), *id));
        }
    }

    /// Carry on: from the pause; after the node took the output, or once the zone stopped, from
    /// where it was (again through [`Self::load`], so call it from a blocking thread too).
    pub fn play(&self) -> Result<(), LoadError> {
        // Play after a pause pressed while a song opened: it starts playing after all (the load
        // under way starts it; the old song isn't resumed meanwhile)
        {
            let mut p = self.page();
            p.focus_resume = false;
            *self.inner.resume_owner.lock().unwrap_or_else(|e| e.into_inner()) = None;
            p.hold = false;
            if p.opening.is_some() {
                return Ok(());
            }
            if p.loading {
                if let Some(op) = p.pending_open.clone() {
                    p.opening = Some(op);
                    drop(p);
                    self.changed(true);
                }
                return Ok(());
            }
        }
        let (url, at, ahead, taken) = {
            let p = self.page();
            let at = p.taken_at.or(p.broke_at);
            (
                p.url.clone(),
                at,
                p.want_ahead
                    .clone()
                    .or_else(|| p.ahead.as_ref().map(|a| a.0.clone())),
                at.is_some(),
            )
        };
        let Some(url) = url else {
            return Err(LoadError::failed("nothing to play"));
        };
        let st = self.zone_state();
        let stopped = st.as_ref().is_none_or(|s| s.transport == Transport::Stopped);
        if taken || stopped {
            return self.load(&url, at.unwrap_or(0), ahead.as_deref());
        }
        if st.as_ref().is_some_and(|s| s.transport == Transport::Paused) {
            let mut p = self.page();
            let at = p.heard_at;
            p.resuming = Some(at);
        }
        self.zone().play();
        Ok(())
    }

    pub fn pause(&self) {
        let was_active = {
            let mut p = self.page();
            p.focus_resume = false;
            p.hold = true;
            let was = p.opening.take().is_some() | p.retry_until.take().is_some();
            if let Some(z) = self.inner.zone.lock().unwrap_or_else(|e| e.into_inner()).clone() {
                z.pause();
            }
            was
        };
        if was_active {
            self.changed(true);
        }
    }

    /// Android's focus/noisy policy uses the engine directly, even while the WebView sleeps.
    pub fn pause_for_focus(&self, transient: bool) {
        let was_active = {
            let mut p = self.page();
            let playing = self
                .zone_state()
                .is_some_and(|s| s.transport == Transport::Playing);
            let in_load = p.loading || p.opening.is_some();
            let active = playing || in_load;
            // While a retry or taken-song reload load is under way, older `taken_at`/`error`/
            // `broke_at` belong to the prior attempt and do not block `focus_resume`.
            p.focus_resume = transient
                && (p.focus_resume || (!p.hold && active))
                && (p.url.is_some() || in_load)
                && (in_load || (p.taken_at.is_none() && p.broke_at.is_none() && p.error.is_none()));
            p.hold = true;
            let was = p.opening.take().is_some() | p.retry_until.take().is_some();
            let mut guard = self.inner.resume_owner.lock().unwrap_or_else(|e| e.into_inner());
            if guard.is_none() {
                *guard = Some(self.inner.owner.generation(&self.inner.output.id()));
            }
            drop(guard);
            if let Some(z) = self.inner.zone.lock().unwrap_or_else(|e| e.into_inner()).clone() {
                z.pause();
            }
            was
        };
        if was_active {
            self.changed(true);
        }
    }

    pub fn focus_pending(&self) -> bool {
        self.page().focus_resume
    }

    pub fn cancel_focus_resume(&self) {
        self.page().focus_resume = false;
    }

    pub fn resume_after_focus(&self) {
        let mut p = self.page();
        let in_load = p.loading;
        if !std::mem::take(&mut p.focus_resume)
            || (!in_load && (p.taken_at.is_some() || p.broke_at.is_some() || p.error.is_some()))
        {
            return;
        }
        let generation = *self.inner.resume_owner.lock().unwrap_or_else(|e| e.into_inner());
        if generation != Some(self.inner.owner.generation(&self.inner.output.id())) {
            return;
        }
        p.hold = false;
        if p.loading {
            if p.opening.is_none() {
                if let Some(op) = p.pending_open.clone() {
                    p.opening = Some(op);
                    drop(p);
                    self.changed(true);
                }
            }
            return;
        }
        let Some(url) = p.url.clone() else {
            return;
        };
        let at_ms = p.heard_at;
        p.resuming = Some(at_ms);
        p.opening = p.current.map(|id| Opening {
            generation: p.generation,
            replacing: false,
            target_url: url,
            item_id: Some(id),
            // Zone resume may seek/open over the network before `Resumed`; network read
            // timeouts govern it, not our 10 s already-open sound timer (`zone_at: None`).
            zone_at: None,
            at_ms,
            sound_past_ms: at_ms,
            awaits_resume: true,
        });
        // Queue under the same lock as listener commands. A later Pause/Seek/Stop revokes
        // entitlement before a later focus gain, and its command stays after this Play.
        if let Some(z) = self.inner.zone.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            z.play();
        }
        drop(p);
        self.inner.wake_watch.notify_one();
        self.changed(true);
    }

    pub fn seek(&self, ms: u64) {
        // Paused where the node took it or the stream broke, or still in Phase 1 HTTP open:
        // update the start position immediately so `status()` reflects it and the open seeks there.
        let handled = {
            let mut g = self.page();
            let p = &mut *g;
            p.focus_resume = false;
            if let Some(at) = p.taken_at.as_mut().or(p.broke_at.as_mut()) {
                *at = ms;
                true
            } else if p.loading || p.opening.as_ref().is_some_and(|o| o.item_id.is_none()) {
                if let Some(o) = p.opening.as_mut().filter(|o| o.item_id.is_none()) {
                    o.at_ms = ms;
                    o.sound_past_ms = if ms > 1_000 { ms } else { 0 };
                }
                if let Some(po) = p.pending_open.as_mut() {
                    po.at_ms = ms;
                    po.sound_past_ms = if ms > 1_000 { ms } else { 0 };
                }
                p.heard_at = ms;
                true
            } else {
                false
            }
        };
        if handled {
            self.changed(true);
            return;
        }
        if let Some(z) = self.inner.zone.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            z.seek_ms(ms);
        }
    }

    /// Stop and let the output go (the page plays something else, or on another zone). A load
    /// still opening its URL doesn't start afterwards.
    pub fn stop(&self) {
        {
            let mut p = self.page();
            p.generation += 1;
            if let Some(prev) = p.load_cancel.take() {
                prev.cancel();
            }
            self.inner.sources.cancel_zone_opens();
            p.cancelled_item = None;
            p.focus_resume = false;
            p.loading = false;
            p.hold = false;
            p.opening = None;
            p.pending_open = None;
            p.opening_prev_url = None;
            p.retry_until = None;
            p.taken_gen = None;
            p.want_ahead = None;
            p.ahead = None;
            p.broke_at = None;
            p.breaking = false;
            p.resuming = None;
            p.taken_at = None;
            p.url = None;
            *self.inner.paused_dac.lock().unwrap_or_else(|e| e.into_inner()) = None;
            p.current = None;
        }
        if let Some(z) = self.inner.zone.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            z.stop();
            z.clear();
        }
        self.changed(true);
    }

    /// The node took the output: paused here where it was (or parks the song still opening).
    fn taken(&self) {
        let at = self.status().position_ms;
        {
            let mut p = self.page();
            if (p.url.is_none() && p.opening.is_none()) || p.taken_at.is_some() {
                return;
            }
            let opened = p.opening.take().or_else(|| p.pending_open.take());
            if let Some(o) = opened {
                p.url = Some(o.target_url);
                p.taken_at = Some(if o.item_id.is_some() { at } else { o.at_ms });
                p.taken_gen = Some(o.generation);
            } else {
                p.taken_at = Some(at);
            }
            p.pending_open = None;
            p.generation += 1;
            if let Some(prev) = p.load_cancel.take() {
                prev.cancel();
            }
            self.inner.sources.cancel_zone_opens();
            p.cancelled_item = None;
            p.loading = false;
            p.opening_prev_url = None;
            p.retry_until = None;
            let ahead = p.ahead.take().map(|a| a.0);
            p.want_ahead = p.want_ahead.take().or(ahead);
            p.current = None;
            p.focus_resume = false;
            p.error = Some(TAKEN_BY_NODE.into());
        }
        if let Some(z) = self.inner.zone.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            z.stop();
        }
        self.changed(true);
    }

    /// Tell the page, now (`urgent`) or when the position alone moved and it is time.
    fn changed(&self, urgent: bool) {
        let _delivery = self.inner.delivery.lock().unwrap_or_else(|e| e.into_inner());
        let st = self.status();
        let mut last = self.inner.last.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((was, at)) = last.as_ref() {
            if *was == st {
                return;
            }
            let moved_only = Status {
                position_ms: was.position_ms,
                ..st.clone()
            } == *was;
            if moved_only && !urgent && at.elapsed() < POSITION_EVERY {
                return;
            }
        }
        *last = Some((st.clone(), Instant::now()));
        drop(last);
        let f = self
            .inner
            .notify
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(f) = f {
            f(&st);
        }
    }
}

/// Follow the zone's events and state for the page, until the player is gone.
fn watch(player: Weak<Inner>, zone: &Zone, wake_watch: Arc<tokio::sync::Notify>) {
    let mut events = zone.subscribe();
    let mut state = zone.watch();
    let spawned = std::thread::Builder::new()
        .name("app-player".into())
        .spawn(move || {
            let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                .enable_time()
                .build()
            else {
                return;
            };
            rt.block_on(async move {
                loop {
                    // The position moves only while it plays: no wake-ups otherwise
                    let ticking = state.borrow().transport == Transport::Playing;
                    let tick = async {
                        if ticking {
                            tokio::time::sleep(POSITION_EVERY).await
                        } else {
                            std::future::pending::<()>().await
                        }
                    };
                    let (sound_dl, retry_dl, timeout_dur, retry_grace) = match player.upgrade() {
                        Some(inner) => {
                            let p = AppPlayer { inner };
                            let pg = p.page();
                            let sd = pg.opening_deadline(p.inner.open_sound_timeout);
                            let rd = pg.retry_deadline();
                            (sd, rd, p.inner.open_sound_timeout, p.inner.retry_grace)
                        }
                        None => return,
                    };
                    let next_dl = match (sound_dl, retry_dl) {
                        (Some(a), Some(b)) => Some(a.min(b)),
                        (a, b) => a.or(b),
                    };
                    let timer = async {
                        match next_dl {
                            Some(until) => tokio::time::sleep_until(tokio::time::Instant::from_std(until)).await,
                            None => std::future::pending::<()>().await,
                        }
                    };
                    // Events first: the zone sends them before it publishes the state that follows
                    // them (a break's error before the state that names the next song)
                    let urgent = tokio::select! {
                        biased;
                        ev = events.recv() => match ev {
                            Ok(ev) => {
                                let Some(inner) = player.upgrade() else { return };
                                let p = AppPlayer { inner };
                                let (playing, transport) = {
                                    let z = state.borrow();
                                    (z.now_playing.as_ref().map(|np| (np.item.id, np.position_ms)), z.transport)
                                };
                                let mut pg = p.page();
                                pg.note(playing, transport);
                                let heard = pg.on_with_grace(&ev, retry_grace);
                                // (under the page's lock: no load comes in between)
                                if heard.stop {
                                    let z = p.inner.zone.lock().unwrap_or_else(|e| e.into_inner()).clone();
                                    if let Some(z) = z {
                                        z.stop();
                                    }
                                }
                                drop(pg);
                                Some((p, heard.tell))
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => None,
                            Err(_) => return,
                        },
                        ch = state.changed() => {
                            if ch.is_err() {
                                return;
                            }
                            player.upgrade().map(|inner| {
                                let p = AppPlayer { inner };
                                let (playing, transport) = {
                                    let z = state.borrow();
                                    (z.now_playing.as_ref().map(|np| (np.item.id, np.position_ms)), z.transport)
                                };
                                p.page().note(playing, transport);
                                (p, false)
                            })
                        }
                        _ = timer => {
                            player.upgrade().and_then(|inner| {
                                let p = AppPlayer { inner };
                                let mut pg = p.page();
                                let sound_expired = pg
                                    .opening
                                    .as_ref()
                                    .and_then(|o| o.zone_at)
                                    .is_some_and(|t| t.elapsed() >= timeout_dur);
                                if sound_expired {
                                    pg.opening = None;
                                    pg.current = None;
                                    pg.ahead = None;
                                    pg.want_ahead = None;
                                    pg.generation += 1;
                                    if let Some(c) = pg.load_cancel.take() {
                                        c.cancel();
                                    }
                                    p.inner.sources.cancel_zone_opens();
                                    pg.error = Some("the song took too long to start".into());
                                    pg.arm_retry_grace(retry_grace);
                                    let z = p.inner.zone.lock().unwrap_or_else(|e| e.into_inner()).clone();
                                    drop(pg);
                                    if let Some(z) = z {
                                        z.stop();
                                        z.clear();
                                    }
                                    return Some((p, true));
                                }
                                if pg.retry_until.is_some_and(|u| Instant::now() >= u) {
                                    pg.retry_until = None;
                                    drop(pg);
                                    return Some((p, true));
                                }
                                None
                            })
                        }
                        _ = wake_watch.notified() => None,
                        // A position that moves with nothing else changing still reaches the page
                        _ = tick => player.upgrade().map(|inner| (AppPlayer { inner }, false)),
                    };
                    match urgent {
                        Some((p, urgent)) => p.changed(urgent),
                        None if player.strong_count() == 0 => return,
                        None => {}
                    }
                }
            });
        });
    if let Err(e) = spawned {
        tracing::warn!("the app's player can't follow its zone: {e}");
    }
}

/// The device's output as this player opens it: taken from the node first, and given up when
/// the node takes it back while it plays (the sink's next write says so and the zone stops) or at
/// any pause (the sink closes; the node's zone may then take the output without stopping anything,
/// and the next play here takes it back).
struct Owned {
    inner: Arc<dyn Output>,
    /// The USB DAC the player paused on, until the next open or resume checks it is still there.
    paused_dac: Arc<Mutex<Option<String>>>,
    resume_owner: Arc<Mutex<Option<u64>>>,
    owner: OutputOwner,
    player: Weak<Inner>,
}

#[async_trait::async_trait]
impl Output for Owned {
    fn id(&self) -> OutputId {
        self.inner.id()
    }
    fn name(&self) -> String {
        self.inner.name()
    }
    fn caps(&self) -> &OutputCaps {
        self.inner.caps()
    }
    fn model(&self) -> Option<String> {
        self.inner.model()
    }
    fn live_caps(&self) -> OutputCaps {
        self.inner.live_caps()
    }
    fn live_caps_for(&self, src: AudioFormat) -> OutputCaps {
        self.inner.live_caps_for(src)
    }
    fn device(&self) -> Option<OutputDevice> {
        self.inner.device()
    }
    async fn open(&self, fmt: AudioFormat) -> Result<Box<dyn AudioSink>, SinkError> {
        // The DAC it paused on gone meanwhile (also after a seek while paused): paused with the
        // reason, never the phone's speaker; the play after that is the listener's choice
        same_dac(&self.paused_dac, &*self.inner, &self.id())?;
        let lost = Arc::new(AtomicBool::new(false));
        let stop: Stop = {
            let (lost, player) = (lost.clone(), self.player.clone());
            Arc::new(move || {
                lost.store(true, Ordering::SeqCst);
                if let Some(inner) = player.upgrade() {
                    // Not on the caller's thread: the zone's stop waits for nothing, but the
                    // page's notify may
                    std::thread::spawn(move || AppPlayer { inner }.taken());
                }
            })
        };
        let automatic = *self.resume_owner.lock().unwrap_or_else(|e| e.into_inner());
        let claim = match automatic {
            Some(g) => self.owner.take_unchanged(&self.id(), Holder::App, stop, g),
            None => self.owner.take(&self.id(), Holder::App, stop, TAKE_WAIT),
        }
        .map_err(|why| SinkError::Unavailable(self.id(), why))?;
        {
            let (previous, granted) = claim.generations();
            let mut guard = self.resume_owner.lock().unwrap_or_else(|e| e.into_inner());
            if *guard == Some(previous) {
                *guard = Some(granted);
            }
        }
        let sink = self.inner.open(fmt).await?;
        Ok(Box::new(OwnedSink {
            inner: Some(sink),
            format: fmt,
            id: self.id(),
            lost,
            claim: Some(claim),
            written: 0,
            output: self.inner.clone(),
            paused_dac: self.paused_dac.clone(),
        }))
    }
    async fn set_volume(&self, v: Volume) -> Result<(), SinkError> {
        self.inner.set_volume(v).await
    }
}

/// The device's sink while this player has it. Paused, it closes the device's stream and lets the
/// output go (the node's zone may take it; Android no longer counts music as playing, so the player
/// service can end when nothing plays out of sight); the zone opens it again where it was at the
/// next play.
struct OwnedSink {
    inner: Option<Box<dyn AudioSink>>,
    format: AudioFormat,
    id: OutputId,
    lost: Arc<AtomicBool>,
    claim: Option<Claim>,
    /// Frames written to the device's sink, kept once it is closed.
    written: u64,
    output: Arc<dyn Output>,
    /// The USB DAC it played to when it paused (shared with the output, see [`same_dac`]).
    paused_dac: Arc<Mutex<Option<String>>>,
}

/// Before playing again after a pause: the DAC it paused on is still connected. Checked once:
/// gone, the zone pauses with the reason, and the next play is the listener's choice.
fn same_dac(paused_dac: &Mutex<Option<String>>, output: &dyn Output, id: &OutputId) -> Result<(), SinkError> {
    let Some(name) = paused_dac.lock().unwrap_or_else(|e| e.into_inner()).take() else {
        return Ok(());
    };
    if output.device().is_some_and(|d| d.name == name) {
        return Ok(());
    }
    Err(SinkError::Gone(
        id.clone(),
        format!("{name} is no longer where this phone plays"),
    ))
}

impl OwnedSink {
    fn check(&self) -> Result<(), SinkError> {
        if self.lost.load(Ordering::SeqCst) {
            return Err(SinkError::Gone(self.id.clone(), TAKEN_BY_NODE.into()));
        }
        Ok(())
    }

    fn open(&mut self) -> Result<&mut Box<dyn AudioSink>, SinkError> {
        self.inner
            .as_mut()
            .ok_or_else(|| SinkError::Device("the output was closed for the pause".into()))
    }
}

impl AudioSink for OwnedSink {
    fn format(&self) -> AudioFormat {
        self.format
    }
    fn write(&mut self, block: &AudioBlock) -> Result<(), SinkError> {
        self.check()?;
        self.open()?.write(block)
    }
    fn buffer_level(&self) -> BufferLevel {
        self.inner.as_ref().map_or(
            BufferLevel {
                queued_frames: 0,
                capacity_frames: 0,
            },
            |s| s.buffer_level(),
        )
    }
    fn flush(&mut self) -> Result<(), SinkError> {
        self.inner.as_mut().map_or(Ok(()), |s| s.flush())
    }
    fn drain(&mut self) -> Result<(), SinkError> {
        self.inner.as_mut().map_or(Ok(()), |s| s.drain())
    }
    /// Silent at once, and the device let go: the zone opens the output again at the next play
    /// (`resume` says so), from where it paused.
    fn pause(&mut self) -> Result<bool, SinkError> {
        if let Some(mut s) = self.inner.take() {
            self.written = s.frames_written();
            // Its DAC went just now: the zone pauses with the reason
            if let Err(e) = s.flush() {
                if e.gone_reason().is_some() {
                    s.gone_reported();
                    return Err(e);
                }
            }
        }
        *self.paused_dac.lock().unwrap_or_else(|e| e.into_inner()) = self.output.device().map(|d| d.name);
        self.claim = None;
        Ok(true)
    }
    fn resume(&mut self) -> Result<(), SinkError> {
        self.check()?;
        same_dac(&self.paused_dac, &*self.output, &self.id)?;
        self.open()?.resume()
    }
    fn ready_to_resume(&mut self) -> Result<(), SinkError> {
        self.check()?;
        same_dac(&self.paused_dac, &*self.output, &self.id)?;
        self.open()?.ready_to_resume()
    }
    fn frames_written(&self) -> u64 {
        self.inner.as_ref().map_or(self.written, |s| s.frames_written())
    }
    fn reopen_at_track(&self) -> bool {
        self.inner.as_ref().is_some_and(|s| s.reopen_at_track())
    }
    fn gone_reported(&mut self) {
        if let Some(s) = self.inner.as_mut() {
            s.gone_reported()
        }
    }
    fn reopen_now(&self) -> bool {
        self.inner.as_ref().is_some_and(|s| s.reopen_now())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::range::tests::{serve, Mode, Now};
    use pm_model::Samples;
    use pm_zones::outputs::{read_wav, NullOutput, WavFileOutput};
    use pm_zones::{SourceError, SourceFactory};

    fn wav_bytes(rate: u32, bits: u16, frames: usize, seed: i64) -> (Vec<u8>, Vec<i32>) {
        let spec = hound::WavSpec {
            channels: 2,
            sample_rate: rate,
            bits_per_sample: bits,
            sample_format: hound::SampleFormat::Int,
        };
        let mut cur = std::io::Cursor::new(Vec::new());
        let mut samples = Vec::new();
        {
            let mut w = hound::WavWriter::new(&mut cur, spec).unwrap();
            let fs = 1i64 << (bits - 1);
            for i in 0..frames as i64 * 2 {
                let s = ((i * 7919 + seed * 104_729) % (2 * fs) - fs) as i32;
                samples.push(s);
                if bits == 16 {
                    w.write_sample(s as i16).unwrap();
                } else {
                    w.write_sample(s).unwrap();
                }
            }
            w.finalize().unwrap();
        }
        (cur.into_inner(), samples)
    }

    fn wait(p: &AppPlayer, what: &str, ok: impl Fn(&Status) -> bool) -> Status {
        let until = Instant::now() + Duration::from_secs(15);
        loop {
            let st = p.status();
            if ok(&st) {
                return st;
            }
            assert!(Instant::now() < until, "{what}: {st:?}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn wait_cv<T>(
        gate: &(std::sync::Mutex<T>, std::sync::Condvar),
        label: &str,
        mut done: impl FnMut(&T) -> bool,
    ) {
        let (lock, cv) = gate;
        let mut g = lock.lock().unwrap();
        let deadline = Instant::now() + Duration::from_secs(15);
        while !done(&g) {
            let left = deadline.saturating_duration_since(Instant::now());
            assert!(!left.is_zero(), "timed out after 15 s waiting for {label}");
            g = cv.wait_timeout(g, left).unwrap().0;
        }
    }

    /// Every status the page was told, in order.
    fn recorder(p: &AppPlayer) -> Arc<Mutex<Vec<Status>>> {
        let seen: Arc<Mutex<Vec<Status>>> = Arc::default();
        let s2 = seen.clone();
        p.on_change(Arc::new(move |st| s2.lock().unwrap().push(st.clone())));
        seen
    }

    #[test]
    fn a_flac_and_a_wav_over_http_reach_the_output_sample_for_sample() {
        let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../pm-audio/tests/fixtures");
        let flac = fixtures.join("63_predictor_overflow_check_24-bit.flac");
        let want_flac = pm_audio::Decoder::open(&flac).unwrap().decode_all().unwrap();
        let (wav, want_wav) = wav_bytes(96_000, 24, 20_000, 3);
        for (body, ct, want) in [
            (
                std::fs::read(&flac).unwrap(),
                "audio/flac",
                want_flac.samples.clone(),
            ),
            (wav, "audio/wav", Samples::PcmI32(want_wav)),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let out = dir.path().join("out.wav");
            let p = AppPlayer::new(Arc::new(WavFileOutput::new(&out)), OutputOwner::new());
            let (url, _) = serve(body, ct, Mode::default());
            p.load(&url, 0, None).unwrap();
            let st = wait(&p, "the end", |s| {
                s.ended == 1 && s.transport == Transport::Stopped
            });
            assert_eq!(st.url.as_deref(), Some(url.as_str()));
            assert!(st.error.is_none(), "{st:?}");
            p.stop();
            assert_eq!(read_wav(&out).unwrap().samples, want, "{ct}");
        }
    }

    /// The next song handed ahead joins without a gap: one sink, both songs in it back to back,
    /// and the page hears the end of the first together with the second's URL.
    #[test]
    fn the_song_handed_ahead_follows_gaplessly() {
        let (a, mut want) = wav_bytes(44_100, 16, 30_000, 1);
        let (b, wb) = wav_bytes(44_100, 16, 20_000, 2);
        want.extend(wb);
        let (ua, _) = serve(a, "audio/wav", Mode::default());
        let (ub, _) = serve(b, "audio/wav", Mode::default());
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("out.wav");
        let p = AppPlayer::new(Arc::new(WavFileOutput::new(&out)), OutputOwner::new());
        let seen = recorder(&p);
        p.load(&ua, 0, Some(&ub)).unwrap();
        wait(&p, "both ended", |s| {
            s.ended == 2 && s.transport == Transport::Stopped
        });
        p.stop();
        assert_eq!(read_wav(&out).unwrap().samples, Samples::PcmI32(want));
        let first_end = seen
            .lock()
            .unwrap()
            .iter()
            .find(|s| s.ended == 1)
            .cloned()
            .unwrap();
        assert_eq!(first_end.url.as_deref(), Some(ub.as_str()), "{first_end:?}");
    }

    /// A WAV file whose sink writes nothing until the test lets it (drops its lock on `gate`): the
    /// zone is held at its first block, so the test sees the song playing however fast the unpaced
    /// file would otherwise be written to its end.
    struct HeldWav {
        inner: WavFileOutput,
        gate: Arc<Mutex<()>>,
    }

    #[async_trait::async_trait]
    impl Output for HeldWav {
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
            Ok(Box::new(HeldSink {
                inner: self.inner.open(fmt).await?,
                gate: self.gate.clone(),
            }))
        }
    }

    struct HeldSink {
        inner: Box<dyn AudioSink>,
        gate: Arc<Mutex<()>>,
    }

    impl AudioSink for HeldSink {
        fn format(&self) -> AudioFormat {
            self.inner.format()
        }
        fn write(&mut self, block: &AudioBlock) -> Result<(), SinkError> {
            // (a test that failed while holding the gate poisoned it: the zone writes on)
            drop(self.gate.lock().unwrap_or_else(|e| e.into_inner()));
            self.inner.write(block)
        }
        fn buffer_level(&self) -> BufferLevel {
            self.inner.buffer_level()
        }
        fn flush(&mut self) -> Result<(), SinkError> {
            self.inner.flush()
        }
        fn drain(&mut self) -> Result<(), SinkError> {
            self.inner.drain()
        }
        fn frames_written(&self) -> u64 {
            self.inner.frames_written()
        }
    }

    /// A song kept on this device plays from its copy (no request reaches the node), and the
    /// status says so; one without a copy streams.
    #[test]
    fn a_downloaded_song_plays_from_the_device() {
        let dir = tempfile::tempdir().unwrap();
        let (wav, want) = wav_bytes(44_100, 16, 10_000, 4);
        std::fs::write(dir.path().join("3.wav"), &wav).unwrap();
        let (url, asked) = serve(wav.clone(), "audio/wav", Mode::default());
        let out_path = dir.path().join("out.wav");
        // Held at its first block until the page was told it plays: the page only ever hears the
        // zone's state as it is when its watcher looks, and an unpaced song may be over by then
        let gate = Arc::new(Mutex::new(()));
        let held = gate.lock().unwrap();
        let out = HeldWav {
            inner: WavFileOutput::new(&out_path),
            gate: gate.clone(),
        };
        let p = AppPlayer::new(Arc::new(out), OutputOwner::new());
        let kept = dir.path().join("3.wav");
        let u2 = url.clone();
        p.sources()
            .set_local(Some(Box::new(move |u: &str| (u == u2).then(|| kept.clone()))));
        let seen = recorder(&p);
        p.load(&url, 0, None).unwrap();
        wait(&p, "plays from the device", |s| {
            s.from_device && s.now_playing.is_some()
        });
        let told = || {
            seen.lock()
                .unwrap()
                .iter()
                .any(|s| s.from_device && s.now_playing.is_some())
        };
        wait(&p, "said it plays from the device", |_| told());
        drop(held);
        // (stopped: the zone has played the file out and closed it)
        wait(&p, "the end", |s| {
            s.ended == 1 && s.transport == Transport::Stopped
        });
        p.stop();
        assert!(asked.lock().unwrap().is_empty(), "nothing asked of the node");
        assert_eq!(read_wav(&out_path).unwrap().samples, Samples::PcmI32(want));
        // Without a copy: the stream
        p.sources().set_local(None);
        p.load(&url, 0, None).unwrap();
        wait(&p, "the end of the stream", |s| s.ended == 2);
        assert!(!p.sources().from_device(&url));
        assert!(!asked.lock().unwrap().is_empty(), "streamed from the node");
        p.stop();
    }

    #[test]
    fn what_cant_be_decoded_here_is_left_to_the_page() {
        let p = AppPlayer::new(Arc::new(NullOutput::new()), OutputOwner::new());
        let (html, _) = serve(b"<html>busy</html>".to_vec(), "text/html", Mode::default());
        let e = p.load(&html, 0, None).unwrap_err();
        assert!(e.refused && e.message.contains("instead of audio"), "{e:?}");
        let (hls, _) = serve(
            b"#EXTM3U\n".to_vec(),
            "application/vnd.apple.mpegurl",
            Mode::default(),
        );
        let e = p.load(&hls, 0, None).unwrap_err();
        assert!(e.refused && e.message.contains("playlist"), "{e:?}");
        let (junk, _) = serve(vec![7u8; 4096], "application/octet-stream", Mode::default());
        let e = p.load(&junk, 0, None).unwrap_err();
        assert!(e.refused, "{e:?}");
        // A node that doesn't answer is no refusal: the page tries again
        let e = p
            .load("http://127.0.0.1:9/v1/library/tracks/1/file", 0, None)
            .unwrap_err();
        assert!(!e.refused, "{e:?}");
        assert_eq!(p.status().url, None, "nothing changed");
    }

    /// Plays at the music's speed and keeps every block it was given.
    struct Listening {
        inner: NullOutput,
        heard: Arc<Mutex<Vec<Vec<i32>>>>,
    }

    #[async_trait::async_trait]
    impl Output for Listening {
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
            Ok(Box::new(ListeningSink {
                inner: self.inner.open(fmt).await?,
                heard: self.heard.clone(),
            }))
        }
    }

    struct ListeningSink {
        inner: Box<dyn AudioSink>,
        heard: Arc<Mutex<Vec<Vec<i32>>>>,
    }

    impl AudioSink for ListeningSink {
        fn format(&self) -> AudioFormat {
            self.inner.format()
        }
        fn write(&mut self, block: &AudioBlock) -> Result<(), SinkError> {
            if let Samples::PcmI32(v) = &block.samples {
                // (too short to tell its place in the song: 8 ms)
                if v.len() >= 64 {
                    self.heard.lock().unwrap().push(v.clone());
                }
            }
            self.inner.write(block)
        }
        fn buffer_level(&self) -> BufferLevel {
            self.inner.buffer_level()
        }
        fn flush(&mut self) -> Result<(), SinkError> {
            self.inner.flush()
        }
        fn drain(&mut self) -> Result<(), SinkError> {
            self.inner.drain()
        }
        fn frames_written(&self) -> u64 {
            self.inner.frames_written()
        }
    }

    /// 20 s of FLAC in a fragmented MP4 that doesn't say its length (as TIDAL's DASH tracks come),
    /// 8 kHz mono noise. Its two fragments are larger than what the decoder keeps of a stream, as
    /// TIDAL's are.
    const FRAGMENTED: &[u8] = include_bytes!("../tests/fixtures/fragmented.mp4");

    /// The same song as a plain FLAC file that says it is `frames` long.
    fn plain_flac(frames: u64) -> Vec<u8> {
        // (its STREAMINFO block, from the MP4's own copy)
        let at = FRAGMENTED.windows(4).position(|w| w == b"dfLa").unwrap() + 8;
        let mut out = b"fLaC".to_vec();
        out.extend(&FRAGMENTED[at..at + 38]);
        out[4] = 0x80;
        out[21] = (out[21] & 0xf0) | (frames >> 32) as u8;
        out[22..26].copy_from_slice(&(frames as u32).to_be_bytes());
        let mut left = FRAGMENTED;
        while !left.is_empty() {
            let size = u32::from_be_bytes(left[..4].try_into().unwrap()) as usize;
            if &left[4..8] == b"mdat" {
                out.extend(&left[8..size]);
            }
            left = &left[size..];
        }
        out
    }

    /// A player on [`FRAGMENTED`], the server's present mood, and what of the song was heard.
    struct Fragmented {
        p: AppPlayer,
        url: String,
        now: &'static Now,
        asked: Arc<Mutex<Vec<String>>>,
        song: Vec<i32>,
        heard: Arc<Mutex<Vec<Vec<i32>>>>,
    }

    impl Fragmented {
        fn new(on_its_way: bool) -> Self {
            Self::of(FRAGMENTED.to_vec(), "audio/mp4", on_its_way)
        }

        /// The song in another file.
        fn of(file: Vec<u8>, content_type: &str, on_its_way: bool) -> Self {
            let src = std::io::Cursor::new(FRAGMENTED);
            let mut d = pm_audio::play::Source::from_media_source(Box::new(src), Some("m4a"), "it").unwrap();
            let mut song = Vec::new();
            while let Some(b) = d.next_block().unwrap() {
                if let Samples::PcmI32(v) = b.samples {
                    song.extend(v);
                }
            }
            assert_eq!(song.len(), 160_000);
            let now = Now::new(on_its_way);
            let mode = Mode {
                now: Some(now),
                ..Mode::default()
            };
            let (url, asked) = serve(file, content_type, mode);
            let heard: Arc<Mutex<Vec<Vec<i32>>>> = Arc::default();
            let out = Listening {
                inner: NullOutput::realtime(),
                heard: heard.clone(),
            };
            Self {
                p: AppPlayer::new(Arc::new(out), OutputOwner::new()),
                url,
                now,
                asked,
                song,
                heard,
            }
        }

        fn set(&self, f: fn(&Now) -> &std::sync::atomic::AtomicBool, on: bool) {
            f(self.now).store(on, Ordering::SeqCst);
        }

        fn asks(&self) -> usize {
            self.asked.lock().unwrap().len()
        }

        fn blocks(&self) -> usize {
            self.heard.lock().unwrap().len()
        }

        /// The blocks heard, each as the ms it starts and ends at in the song.
        fn places(&self) -> Vec<(u64, u64)> {
            let heard = self.heard.lock().unwrap();
            let place = |v: &Vec<i32>| {
                let at = self
                    .song
                    .windows(64)
                    .position(|w| w == &v[..64])
                    .expect("part of the song");
                (at as u64 / 8, (at + v.len()) as u64 / 8)
            };
            heard.iter().map(place).collect()
        }

        /// From block `n` on (counted before the ask) the sound jumps to `at`; playing on, it
        /// would get there too, later and without a jump.
        fn jumps(&self, what: &str, n: usize, at: u64) {
            let here = |s: u64| (at..at + 60).contains(&s);
            wait(&self.p, what, |_| self.places()[n..].iter().any(|b| here(b.0)));
            let places = self.places();
            let i = n + places[n..].iter().position(|b| here(b.0)).unwrap();
            if i > 0 {
                assert!(places[i - 1].1.abs_diff(places[i].0) > 60, "{what}: {places:?}");
            }
        }

        /// The sound jumps there and the page is told so.
        fn lands(&self, what: &str, n: usize, at: u64) {
            self.jumps(what, n, at);
            let st = self.p.status();
            let end = self.places().last().unwrap().1;
            assert!(
                (at..=end + 60).contains(&st.position_ms),
                "{what}: {st:?}, heard to {end}"
            );
            assert_eq!(st.error, None, "{what}");
            assert_eq!(st.duration_ms, None, "{what}: a length of 0 is none");
        }

        /// A seek there doesn't work: the song goes on without a jump, as heard for `on` ms more, and the
        /// page is told once.
        fn misses(&self, what: &str, at: u64, on: u64) {
            let (n, missed) = (self.blocks(), self.p.status().missed_seeks);
            self.p.seek(at);
            let st = wait(&self.p, what, |s| s.missed_seeks > missed);
            assert_eq!(
                (st.missed_seeks, st.error, st.broke),
                (missed + 1, None, false),
                "{what}"
            );
            let then = st.position_ms + on;
            wait(&self.p, what, |s| s.position_ms > then);
            let places = self.places();
            assert!(
                places[n - 1..].windows(2).all(|w| w[1].0.abs_diff(w[0].1) <= 2),
                "{what}: {places:?}"
            );
        }

        /// Seeks there and waits for the sound.
        fn seek_lands(&self, what: &str, at: u64) {
            let n = self.blocks();
            self.p.seek(at);
            self.lands(what, n, at);
        }
    }

    /// Whether the song is whole when it opens, and whether it is once the first seek comes.
    const ARRIVALS: [(&str, bool, bool); 3] = [
        ("whole", true, true),
        ("on its way", false, false),
        ("whole meanwhile", false, true),
    ];

    /// Seeks and starts mid-song land where they were asked, in the sound and in what the page is
    /// told: in a whole song, one still on its way, and one that got whole meanwhile. (Before, a
    /// seek ahead played from 0:00, or went back to where it was.)
    #[test]
    fn a_seek_lands_in_a_stream_that_does_not_say_its_length() {
        for (what, whole, whole_then) in ARRIVALS {
            let f = Fragmented::new(!whole);
            // Started mid-song (the app opened again, a stream picked up after a break)
            f.p.load(&f.url, 5_000, None).unwrap();
            f.lands(what, 0, 5_000);
            f.set(|n| &n.on_its_way, !whole_then);
            f.seek_lands(what, 14_000);
            f.seek_lands(what, 9_000);
            f.p.pause();
            wait(&f.p, "paused", |s| s.transport == Transport::Paused);
            let n = f.blocks();
            f.p.seek(12_000);
            f.p.play().unwrap();
            f.lands(what, n, 12_000);
            f.p.stop();
        }
    }

    /// A seek past the song's real end (its length unknown, nothing holds it) is its end, no error;
    /// one back after it, while paused, still lands.
    #[test]
    fn a_seek_past_the_end_ends_a_song_of_unknown_length() {
        for (what, whole, whole_then) in ARRIVALS {
            let f = Fragmented::new(!whole);
            f.p.load(&f.url, 0, None).unwrap();
            wait(&f.p, what, |_| f.blocks() > 0);
            f.set(|n| &n.on_its_way, !whole_then);
            f.p.pause();
            wait(&f.p, "paused", |s| s.transport == Transport::Paused);
            let n = f.blocks();
            f.p.seek(25_000);
            f.p.seek(5_000);
            f.p.play().unwrap();
            f.lands(what, n, 5_000);
            f.p.seek(25_000);
            let st = wait(&f.p, what, |s| s.ended == 1 || s.error.is_some());
            assert_eq!((st.error, st.broke), (None, false), "{what}");
        }
    }

    /// Play after a pause goes on in the stream it has: a song on its way isn't asked for (and
    /// read from its start) again.
    #[test]
    fn a_pause_does_not_ask_again_for_a_song_on_its_way() {
        let f = Fragmented::new(true);
        f.p.load(&f.url, 0, None).unwrap();
        wait(&f.p, "playing", |s| s.position_ms > 300);
        f.p.pause();
        wait(&f.p, "paused", |s| s.transport == Transport::Paused);
        let n = f.blocks();
        f.p.play().unwrap();
        wait(&f.p, "goes on", |_| f.blocks() > n);
        let places = f.places();
        assert!(places[n].0.abs_diff(places[n - 1].1) <= 1, "{places:?}");
        assert_eq!(f.asks(), 1);
    }

    /// While the server doesn't answer a seek, the player does: a pause and another seek count at
    /// once, and the last place asked for is the one that plays.
    #[test]
    fn a_seek_that_waits_for_the_server_does_not_hold_up_the_player() {
        let f = Fragmented::new(true);
        f.p.load(&f.url, 0, None).unwrap();
        wait(&f.p, "playing", |_| f.blocks() > 0);
        f.set(|n| &n.hold, true);
        let n = f.blocks();
        f.p.seek(14_000);
        // (as long as the server holds its answers)
        wait(&f.p, "there in the bar", |s| s.position_ms == 14_000);
        f.p.pause();
        wait(&f.p, "paused", |s| s.transport == Transport::Paused);
        f.p.seek(8_000);
        f.p.play().unwrap();
        wait(&f.p, "on again", |s| {
            s.transport == Transport::Playing && s.position_ms == 8_000
        });
        f.set(|n| &n.hold, false);
        f.lands("the last one", n, 8_000);
        assert!(f.places()[n..].iter().all(|b| b.0 < 14_000), "{:?}", f.places());
    }

    /// The server refuses the ask a seek makes: the song goes on from where it was, the bar with
    /// it, and a later seek works.
    #[test]
    fn a_seek_the_server_refuses_leaves_the_song_playing() {
        for whole in [false, true] {
            let what = format!("whole {whole}");
            let f = Fragmented::new(!whole);
            f.p.load(&f.url, 0, None).unwrap();
            wait(&f.p, "playing", |_| f.blocks() > 0);
            if whole {
                // (a seek back first is done without asking: that is where it goes on then)
                f.seek_lands(&what, 9_000);
            }
            f.p.pause();
            wait(&f.p, "paused", |s| s.transport == Transport::Paused);
            f.set(|n| &n.refuse, true);
            let n = f.blocks();
            let mut from = f.places().last().unwrap().1;
            if whole {
                f.p.seek(2_000);
                from = 2_000;
            }
            f.p.seek(14_000);
            f.p.play().unwrap();
            let st = wait(&f.p, "refused", |s| s.missed_seeks == 1);
            assert_eq!((st.error, st.broke), (None, false), "{what}");
            wait(&f.p, "goes on", |_| f.blocks() > n + 1);
            let places = f.places();
            assert!(places[n].0.abs_diff(from) <= 10, "{what}: {from} {places:?}");
            assert!(
                places[n..].windows(2).all(|w| w[1].0.abs_diff(w[0].1) <= 1),
                "{what}: {places:?}"
            );
            let st = f.p.status();
            let end = f.places().last().unwrap().1;
            assert!(
                (from.saturating_sub(10)..=end + 60).contains(&st.position_ms),
                "{what}: {st:?}"
            );
            f.set(|n| &n.refuse, false);
            let n = f.blocks();
            f.p.seek(14_000);
            f.jumps(&what, n, 14_000);
        }
    }

    /// A seek that didn't work leaves no reason behind to stay paused: after a call the song goes on by
    /// itself, and a Play pressed before the zone has said so plays on too.
    #[test]
    fn a_seek_that_did_not_work_does_not_keep_the_song_paused() {
        let f = Fragmented::new(true);
        f.p.load(&f.url, 0, None).unwrap();
        wait(&f.p, "playing", |_| f.blocks() > 0);
        f.set(|n| &n.refuse, true);
        f.misses("refused", 14_000, 300);
        f.p.pause_for_focus(true);
        let st = wait(&f.p, "paused by a call", |s| s.transport == Transport::Paused);
        assert_eq!(st.error, None);
        assert!(f.p.focus_pending());
        f.p.resume_after_focus();
        wait(&f.p, "on after the call", |s| s.transport == Transport::Playing);

        let mut pg = Page {
            url: Some("a".into()),
            current: Some(1),
            started: Some(1),
            resuming: Some(61_000),
            ..Page::default()
        };
        let missed = ZoneEvent::Error {
            message: format!("{} (seek failed: HTTP 503)", pm_zones::CANNOT_SEEK),
        };
        let h = pg.on(&missed);
        assert!(h.tell && !h.stop, "{h:?}");
        assert_eq!((pg.missed_seeks, &pg.error, pg.broke_at), (1, &None, None));
        // Another song is loaded and the zone hasn't started it yet: not a miss of that one
        pg.current = Some(2);
        assert!(!pg.on(&missed).tell);
        assert_eq!((pg.missed_seeks, pg.error), (1, None));
    }

    /// The link is gone while the player looks for a seek's place in the file: the song is asked for
    /// again where it was, since the reader is somewhere else by then. Not answered either, it is a
    /// break at that place.
    #[test]
    fn a_seek_that_breaks_off_half_way_goes_on_where_the_song_was() {
        // (one ask and its three more tries)
        for gone in [4, 1000] {
            let f = Fragmented::of(plain_flac(160_000), "audio/flac", false);
            f.p.load(&f.url, 0, None).unwrap();
            wait(&f.p, "playing", |_| f.blocks() > 0);
            f.now.gone.store(gone, Ordering::SeqCst);
            if gone == 4 {
                // (the decoder plays on for a while from what it had read before)
                f.misses("ahead", 14_000, 3_000);
            } else {
                f.p.seek(14_000);
                let st = wait(&f.p, "broke", |s| s.broke);
                let end = f.places().last().unwrap().1;
                assert!(st.position_ms.abs_diff(end) <= 300, "{st:?}, heard to {end}");
            }
        }
    }

    /// The same while paused: Play then goes on from what was heard last, not from what was read of
    /// the song by then.
    #[test]
    fn a_seek_that_breaks_off_while_paused_goes_back_to_what_was_heard() {
        let f = Fragmented::of(plain_flac(160_000), "audio/flac", false);
        let sources = UrlSources::new();
        let mut s = sources.open(&QueueItem::new(&f.url)).unwrap();
        while s.place_ms().unwrap() < 2_000 {
            s.next_block().unwrap().unwrap();
        }
        f.now.gone.store(4, Ordering::SeqCst);
        assert!(matches!(s.seek_ms(14_000), Err(SourceError::Seek(_))));
        assert_eq!(s.resume_ms(1_000).unwrap(), 1_000);
        // (asked again once Play is pressed)
        assert_eq!(s.resume_ms(1_000).unwrap(), 1_000);
        let b = loop {
            let b = s.next_block().unwrap().unwrap();
            if !b.is_empty() {
                break b;
            }
        };
        let Samples::PcmI32(got) = b.samples else {
            panic!("not whole numbers");
        };
        assert_eq!(got[..64], f.song[8_000..8_064]);
    }

    /// A stream that comes back as a much shorter one (a preview) isn't moved to: past its end, the
    /// song would be over. One a little short of the place asked for is the song's end.
    #[test]
    fn a_seek_does_not_go_past_the_end_of_a_preview() {
        let f = Fragmented::new(true);
        f.p.load(&f.url, 0, None).unwrap();
        wait(&f.p, "playing", |_| f.blocks() > 0);
        let instead = |s: u64| *f.now.instead.lock().unwrap() = Some(plain_flac(s * 8_000));
        f.set(|n| &n.on_its_way, false);
        instead(3);
        f.misses("a preview", 14_000, 300);
        instead(13);
        f.p.seek(14_000);
        let st = wait(&f.p, "the end", |s| s.ended == 1);
        assert_eq!((st.missed_seeks, st.error), (1, None));
    }

    /// The stream breaks off while it is read up to the place asked for: it is asked for once more,
    /// beside the player. Broken again, it is a break at that place (the page tries again there).
    #[test]
    fn a_stream_that_breaks_on_the_way_to_a_seek_is_asked_for_again() {
        for mended in [true, false] {
            let f = Fragmented::new(true);
            f.p.load(&f.url, 0, None).unwrap();
            wait(&f.p, "playing", |_| f.blocks() > 0);
            f.now.cut.store(if mended { 1 } else { 2 }, Ordering::SeqCst);
            f.set(|n| &n.hold, true);
            let n = f.blocks();
            f.p.seek(16_000);
            // (the page's place, which a break stops at, follows the zone's a moment later)
            wait(&f.p, "there in the bar", |_| f.p.page().heard_at == 16_000);
            f.set(|n| &n.hold, false);
            if mended {
                f.lands("mended", n, 16_000);
            } else {
                let st = wait(&f.p, "broke", |s| s.broke);
                assert_eq!((st.position_ms, st.transport), (16_000, Transport::Paused));
                assert!(
                    f.places()[n..].windows(2).all(|w| w[1].0 >= w[0].0),
                    "not from its start"
                );
            }
            assert_eq!(f.asks(), 3);
        }
    }

    #[test]
    fn pause_play_and_seek_move_the_zone() {
        let (a, _) = wav_bytes(48_000, 16, 48_000 * 4, 1);
        let (ua, _) = serve(a, "audio/wav", Mode::default());
        let p = AppPlayer::new(Arc::new(NullOutput::realtime()), OutputOwner::new());
        p.load(&ua, 2_000, None).unwrap();
        let st = wait(&p, "playing past the seek", |s| {
            s.transport == Transport::Playing && s.position_ms >= 2_000
        });
        assert_eq!(st.duration_ms, Some(4_000));
        assert_eq!(
            st.now_playing.unwrap().output_format,
            AudioFormat::pcm(48_000, 16, 2)
        );
        p.pause();
        let at = wait(&p, "paused", |s| s.transport == Transport::Paused).position_ms;
        // Paused, the device is let go (Android counts no music; the node's zone may take it)
        assert_eq!(
            p.inner.owner.holder(&p.inner.output.id()),
            None,
            "the output let go while paused"
        );
        p.seek(500);
        wait(&p, "seeked while paused", |s| {
            s.position_ms == 500 && s.transport == Transport::Paused
        });
        p.play().unwrap();
        wait(&p, "playing again", |s| s.transport == Transport::Playing);
        assert!(at >= 2_000);
        p.stop();
        let st = wait(&p, "stopped", |s| s.transport == Transport::Stopped);
        assert_eq!(st.ended, 0, "a stop is no end");
        assert_eq!(st.url, None);
    }

    #[test]
    fn focus_resume_needs_entitlement_and_the_same_output_owner() {
        let (a, _) = wav_bytes(48_000, 16, 48_000 * 6, 1);
        let (url, _) = serve(a, "audio/wav", Mode::default());
        let out = Arc::new(NullOutput::realtime());
        let owner = OutputOwner::new();
        let p = AppPlayer::new(out.clone(), owner.clone());
        p.load(&url, 0, None).unwrap();
        wait(&p, "playing", |s| s.transport == Transport::Playing);
        p.pause_for_focus(true);
        wait(&p, "focus paused", |s| s.transport == Transport::Paused);
        assert!(p.focus_pending());
        p.resume_after_focus();
        wait(&p, "focus resumed", |s| s.transport == Transport::Playing);
        assert!(!p.focus_pending());
        for user_action in [0, 1, 2] {
            p.pause_for_focus(true);
            wait(&p, "focus paused again", |s| s.transport == Transport::Paused);
            match user_action {
                0 => p.pause(),
                1 => p.seek(500),
                _ => p.cancel_focus_resume(),
            }
            assert!(!p.focus_pending());
            p.resume_after_focus();
            std::thread::sleep(Duration::from_millis(100));
            assert_eq!(p.status().transport, Transport::Paused);
            p.play().unwrap();
            wait(&p, "explicit play", |s| s.transport == Transport::Playing);
        }
        p.pause_for_focus(true);
        wait(&p, "paused before another owner", |s| {
            s.transport == Transport::Paused
        });
        let node = owner
            .take(
                &out.id(),
                Holder::Node,
                Arc::new(|| panic!("automatic resume stopped the node")),
                Duration::ZERO,
            )
            .unwrap();
        drop(node);
        p.resume_after_focus();
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(
            p.status().transport,
            Transport::Paused,
            "even a released intervening owner revokes resume"
        );
        p.play().unwrap();
        wait(&p, "explicit play after takeover", |s| {
            s.transport == Transport::Playing
        });
        p.pause_for_focus(false);
        wait(&p, "permanent/noisy pause", |s| s.transport == Transport::Paused);
        p.resume_after_focus();
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(p.status().transport, Transport::Paused);
        p.play().unwrap();
        wait(&p, "playing before manual pause race", |s| {
            s.transport == Transport::Playing
        });
        p.pause();
        // The zone may not have processed Pause yet; its old Playing state cannot re-arm it.
        p.pause_for_focus(true);
        assert!(!p.focus_pending());
        p.resume_after_focus();
        wait(&p, "manual pause stays", |s| s.transport == Transport::Paused);
        p.stop();
    }

    /// Paused, the device's stream closes (nothing open for Android to count as music); play
    /// opens it again and goes on where it paused.
    #[test]
    fn a_pause_closes_the_device_and_play_goes_on_where_it_was() {
        let (a, _) = wav_bytes(48_000, 16, 48_000 * 6, 1);
        let (ua, _) = serve(a, "audio/wav", Mode::default());
        let out = Arc::new(NullOutput::realtime());
        let p = AppPlayer::new(out.clone(), OutputOwner::new());
        p.load(&ua, 0, None).unwrap();
        wait(&p, "playing", |s| {
            s.transport == Transport::Playing && s.position_ms > 1_200
        });
        p.pause();
        let at = wait(&p, "paused", |s| s.transport == Transport::Paused).position_ms;
        assert_eq!(out.opens_total(), 1);
        assert_eq!(
            p.inner.owner.holder(&p.inner.output.id()),
            None,
            "let go while paused"
        );
        std::thread::sleep(Duration::from_millis(300));
        p.play().unwrap();
        let st = wait(&p, "playing again", |s| {
            s.transport == Transport::Playing && s.position_ms > at
        });
        assert!(
            st.position_ms < at + 1_500,
            "where it paused: {at} -> {}",
            st.position_ms
        );
        assert_eq!(out.opens_total(), 2, "the output opened again");
        p.stop();
    }

    /// A device that names its DAC, which the test unplugs.
    struct DacOut {
        inner: NullOutput,
        dac: Mutex<Option<String>>,
    }

    #[test]
    fn automatic_focus_resume_never_falls_back_after_paused_dac_unplug() {
        let (a, _) = wav_bytes(48_000, 16, 48_000 * 6, 1);
        let (url, _) = serve(a, "audio/wav", Mode::default());
        let out = Arc::new(DacOut {
            inner: NullOutput::realtime(),
            dac: Mutex::new(Some("FiiO KA17".into())),
        });
        let p = AppPlayer::new(out.clone(), OutputOwner::new());
        p.load(&url, 0, None).unwrap();
        wait(&p, "playing on DAC", |s| s.transport == Transport::Playing);
        p.pause_for_focus(true);
        wait(&p, "paused on DAC", |s| s.transport == Transport::Paused);
        *out.dac.lock().unwrap() = None;
        p.resume_after_focus();
        let s = wait(&p, "DAC refusal", |s| {
            s.error.as_deref().is_some_and(|e| e.contains("no longer where"))
        });
        assert_eq!(s.transport, Transport::Paused);
        assert!(!s.broke && !p.focus_pending());
        assert_eq!(out.inner.opens_total(), 1, "never opened the phone speaker");
        p.stop();
    }

    #[async_trait::async_trait]
    impl Output for DacOut {
        fn id(&self) -> OutputId {
            self.inner.id()
        }
        fn name(&self) -> String {
            self.inner.name()
        }
        fn caps(&self) -> &OutputCaps {
            self.inner.caps()
        }
        fn device(&self) -> Option<OutputDevice> {
            self.dac.lock().unwrap().clone().map(|name| OutputDevice {
                name,
                ..OutputDevice::default()
            })
        }
        async fn open(&self, fmt: AudioFormat) -> Result<Box<dyn AudioSink>, SinkError> {
            self.inner.open(fmt).await
        }
    }

    /// The DAC unplugged during a pause: play doesn't open the phone's speaker; it stays paused
    /// with the reason.
    #[test]
    fn a_dac_gone_during_a_pause_keeps_it_paused() {
        let (a, _) = wav_bytes(48_000, 16, 48_000 * 6, 1);
        let (ua, _) = serve(a, "audio/wav", Mode::default());
        let out = Arc::new(DacOut {
            inner: NullOutput::realtime(),
            dac: Mutex::new(Some("FiiO KA17".into())),
        });
        let p = AppPlayer::new(out.clone(), OutputOwner::new());
        p.load(&ua, 0, None).unwrap();
        wait(&p, "playing", |s| {
            s.transport == Transport::Playing && s.position_ms > 500
        });
        p.pause();
        wait(&p, "paused", |s| s.transport == Transport::Paused);
        *out.dac.lock().unwrap() = None;
        p.play().unwrap();
        let st = wait(&p, "still paused, saying why", |s| {
            s.error
                .as_deref()
                .is_some_and(|e| e.contains("FiiO KA17 is no longer where this phone plays"))
        });
        assert_eq!(st.transport, Transport::Paused, "{st:?}");
        assert!(
            !st.broke,
            "a pause with its reason, not a break the page retries: {st:?}"
        );
        assert_eq!(p.zone_state().unwrap().transport, Transport::Paused);
        assert_eq!(out.inner.opens_total(), 1, "nothing opened again");
        // The play after that is the listener's choice
        p.play().unwrap();
        wait(&p, "playing again", |s| s.transport == Transport::Playing);
        // A seek while paused drops the sink: the DAC is still checked at the next open
        *out.dac.lock().unwrap() = Some("FiiO KA17".into());
        p.pause();
        wait(&p, "paused", |s| s.transport == Transport::Paused);
        p.seek(200);
        *out.dac.lock().unwrap() = None;
        let opens = out.inner.opens_total();
        p.play().unwrap();
        wait(&p, "paused after the seek, saying why", |s| {
            s.transport == Transport::Paused
                && s.error
                    .as_deref()
                    .is_some_and(|e| e.contains("no longer where this phone plays"))
        });
        assert_eq!(out.inner.opens_total(), opens, "nothing opened");
        p.stop();
        // Paused on the DAC, stopped, unplugged: a new song later plays (nothing remembered)
        *out.dac.lock().unwrap() = Some("FiiO KA17".into());
        p.load(&ua, 0, None).unwrap();
        wait(&p, "playing", |s| s.transport == Transport::Playing);
        p.pause();
        wait(&p, "paused", |s| s.transport == Transport::Paused);
        p.stop();
        *out.dac.lock().unwrap() = None;
        p.load(&ua, 0, None).unwrap();
        wait(&p, "a new song plays", |s| {
            s.transport == Transport::Playing && s.error.is_none()
        });
        p.stop();
    }

    /// A device that opens once, then refuses.
    struct OpensOnce(NullOutput);

    #[async_trait::async_trait]
    impl Output for OpensOnce {
        fn id(&self) -> OutputId {
            self.0.id()
        }
        fn name(&self) -> String {
            self.0.name()
        }
        fn caps(&self) -> &OutputCaps {
            self.0.caps()
        }
        async fn open(&self, fmt: AudioFormat) -> Result<Box<dyn AudioSink>, SinkError> {
            if self.0.opens_total() >= 1 {
                return Err(SinkError::Unavailable(self.id(), "busy".into()));
            }
            self.0.open(fmt).await
        }
    }

    /// The output doesn't open again for a play from the pause: the song is parked where it
    /// paused (the page's retry opens it there), not stopped at 0.
    #[test]
    fn a_failed_reopen_parks_the_song_where_it_paused() {
        let (a, _) = wav_bytes(48_000, 16, 48_000 * 6, 1);
        let (ua, _) = serve(a, "audio/wav", Mode::default());
        let p = AppPlayer::new(Arc::new(OpensOnce(NullOutput::realtime())), OutputOwner::new());
        p.load(&ua, 0, None).unwrap();
        wait(&p, "playing", |s| {
            s.transport == Transport::Playing && s.position_ms > 800
        });
        p.pause();
        let at = wait(&p, "paused", |s| s.transport == Transport::Paused).position_ms;
        p.play().unwrap();
        let st = wait(&p, "parked", |s| s.broke);
        assert_eq!((st.transport, st.position_ms), (Transport::Paused, at), "{st:?}");
        p.stop();
    }

    /// One output, one stream: the node's session takes it from this player (paused here with
    /// the reason, where it was), and a play here takes it back (the node's session is stopped).
    #[test]
    fn the_node_and_the_app_hand_the_output_over() {
        let (a, _) = wav_bytes(48_000, 16, 48_000 * 6, 1);
        let (ua, _) = serve(a, "audio/wav", Mode::default());
        let owner = OutputOwner::new();
        let out = Arc::new(NullOutput::realtime());
        let id = out.id();
        let p = AppPlayer::new(out, owner.clone());
        p.load(&ua, 0, None).unwrap();
        wait(&p, "playing", |s| {
            s.transport == Transport::Playing && s.position_ms > 300
        });
        assert_eq!(owner.holder(&id), Some(Holder::App));
        let node_stopped = Arc::new(AtomicBool::new(false));
        let ns = node_stopped.clone();
        let node = owner
            .take(
                &id,
                Holder::Node,
                Arc::new(move || ns.store(true, Ordering::SeqCst)),
                Duration::from_secs(5),
            )
            .unwrap();
        let st = wait(&p, "taken", |s| s.error.as_deref() == Some(TAKEN_BY_NODE));
        assert_eq!(st.transport, Transport::Paused);
        assert!(st.position_ms > 300, "{st:?}");
        assert_eq!(owner.holder(&id), Some(Holder::Node));
        // Play here again: the node's session is told to stop and lets go
        let slot = Arc::new(Mutex::new(Some(node)));
        let s2 = slot.clone();
        let release = std::thread::spawn(move || {
            while !node_stopped.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(10));
            }
            s2.lock().unwrap().take();
        });
        p.play().unwrap();
        let st = wait(&p, "playing here again", |s| {
            s.transport == Transport::Playing && s.position_ms > st.position_ms
        });
        assert!(st.error.is_none(), "{st:?}");
        release.join().unwrap();
        assert_eq!(owner.holder(&id), Some(Holder::App));
        p.stop();
        wait(&p, "let go", |_| owner.holder(&id).is_none());
    }

    /// A song tapped while another still opens (a far node): the later one plays, the earlier one
    /// gives up; a stop while one opens leaves the zone silent.
    #[test]
    fn a_later_load_or_a_stop_overtakes_one_still_opening() {
        let slow = Mode {
            delay_ms: 600,
            ..Mode::default()
        };
        let (a, _) = wav_bytes(48_000, 16, 48_000 * 3, 1);
        let (b, _) = wav_bytes(48_000, 16, 48_000 * 3, 2);
        let (ua, _) = serve(a.clone(), "audio/wav", slow);
        let (ub, _) = serve(b, "audio/wav", Mode::default());
        let p = AppPlayer::new(Arc::new(NullOutput::realtime()), OutputOwner::new());
        let p2 = p.clone();
        let ua2 = ua.clone();
        let first = std::thread::spawn(move || p2.load(&ua2, 0, None));
        std::thread::sleep(Duration::from_millis(100));
        p.load(&ub, 0, None).unwrap();
        let e = first.join().unwrap().unwrap_err();
        assert!(!e.refused, "{e:?}");
        let st = wait(&p, "the later song plays", |s| s.transport == Transport::Playing);
        assert_eq!(st.url.as_deref(), Some(ub.as_str()));
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(
            p.status().url.as_deref(),
            Some(ub.as_str()),
            "still the later one"
        );
        // A stop while a song opens
        let (uslow, _) = serve(a, "audio/wav", slow);
        let p3 = p.clone();
        let opening = std::thread::spawn(move || p3.load(&uslow, 0, None));
        std::thread::sleep(Duration::from_millis(100));
        p.stop();
        assert!(opening.join().unwrap().is_err());
        std::thread::sleep(Duration::from_millis(300));
        let st = p.status();
        assert_eq!((st.transport, st.url), (Transport::Stopped, None));
    }

    /// Play pressed while a song opens leaves the start to the open (nothing else resumes).
    #[test]
    fn a_play_during_an_open_leaves_the_start_to_it() {
        let slow = Mode {
            delay_ms: 500,
            ..Mode::default()
        };
        let (a, _) = wav_bytes(48_000, 16, 48_000 * 3, 1);
        let (ua, _) = serve(a, "audio/wav", slow);
        let p = AppPlayer::new(Arc::new(NullOutput::realtime()), OutputOwner::new());
        let p2 = p.clone();
        let u2 = ua.clone();
        let opening = std::thread::spawn(move || p2.load(&u2, 0, None));
        std::thread::sleep(Duration::from_millis(100));
        p.pause();
        assert!(p.play().is_ok(), "answers at once");
        opening.join().unwrap().unwrap();
        let st = wait(&p, "the opened song plays", |s| s.transport == Transport::Playing);
        assert_eq!(st.url.as_deref(), Some(ua.as_str()));
        p.stop();
    }

    /// Repeat one hands the same song ahead: its end says the zone went on (`advanced`), so the
    /// page keeps it playing instead of opening it again.
    #[test]
    fn the_same_song_handed_ahead_says_the_zone_went_on() {
        let (a, _) = wav_bytes(44_100, 16, 20_000, 1);
        let (ua, _) = serve(a, "audio/wav", Mode::default());
        let p = AppPlayer::new(Arc::new(NullOutput::new()), OutputOwner::new());
        p.load(&ua, 0, Some(&ua)).unwrap();
        let st = wait(&p, "the end of the first", |s| s.ended >= 1);
        assert_eq!((st.advanced, st.url.as_deref()), (1, Some(ua.as_str())));
    }

    impl Page {
        fn on(&mut self, ev: &ZoneEvent) -> Heard {
            self.on_with_grace(ev, RETRY_GRACE)
        }

        fn on_test(&mut self, ev: &ZoneEvent) -> bool {
            self.on_with_grace(ev, RETRY_GRACE).tell
        }
    }

    /// The break as the page learns it when the zone is already on the next song: paused where
    /// the song was last heard, at once, and the end that follows is swallowed.
    #[test]
    fn a_break_is_paused_where_the_song_was_last_heard() {
        let item = |id| QueueItem {
            id,
            ..QueueItem::new("u")
        };
        let mut pg = Page {
            url: Some("a".into()),
            current: Some(1),
            ahead: Some(("b".into(), 2)),
            ..Page::default()
        };
        pg.note(Some((1, 61_000)), Transport::Playing);
        // The zone has already published the next song (at 0) when the error is handled
        pg.note(Some((2, 0)), Transport::Playing);
        let h = pg.on(&ZoneEvent::Error {
            message: "decode: the stream broke off".into(),
        });
        assert!(h.tell && h.stop, "{h:?}");
        assert_eq!(pg.broke_at, Some(61_000));
        let out = NullOutput::new();
        let st = pg.status(None, &out);
        assert_eq!(
            (st.transport, st.position_ms, st.broke),
            (Transport::Paused, 61_000, true)
        );
        let h = pg.on(&ZoneEvent::TrackEnded {
            item: item(1),
            verify_ok: None,
        });
        assert!(!h.stop);
        assert_eq!(
            (pg.ended, pg.advanced, pg.url.as_deref()),
            (0, 0, Some("a")),
            "no end, not on to b"
        );
    }

    /// A new choice ends the stream of the song before: its error, read only after the new song is
    /// this page's, is not the new song's.
    #[test]
    fn a_late_break_of_the_song_before_leaves_the_new_one_alone() {
        let broke = ZoneEvent::Error {
            message: "decode: nobody waits for this any more".into(),
        };
        let mut pg = Page {
            url: Some("b".into()),
            current: Some(2),
            started: Some(1),
            ..Page::default()
        };
        let h = pg.on(&broke);
        assert!(!h.stop && !h.tell, "{h:?}");
        assert_eq!((pg.error.clone(), pg.broke_at), (None, None));
        // Its own break, once it plays, is its own
        pg.started = Some(2);
        let h = pg.on(&broke);
        assert!(h.stop && h.tell, "{h:?}");
        assert!(pg.broke_at.is_some());
    }

    /// A stream that breaks for good mid-song (the link gone): no end, the zone doesn't go on to
    /// the song handed ahead, and the page sees it paused where it broke, with the error (its
    /// mid-song retry opens it there again).
    #[test]
    fn a_stream_that_breaks_mid_song_is_no_end() {
        let (a, _) = wav_bytes(44_100, 16, 44_100 * 5, 1);
        let (b, _) = wav_bytes(44_100, 16, 44_100, 2);
        let broken = Mode {
            break_at: Some(a.len() * 7 / 10),
            break_always: true,
            ..Mode::default()
        };
        let (ua, _) = serve(a, "audio/wav", broken);
        let (ub, _) = serve(b, "audio/wav", Mode::default());
        let p = AppPlayer::new(Arc::new(NullOutput::realtime()), OutputOwner::new());
        p.load(&ua, 0, Some(&ub)).unwrap();
        let st = wait(&p, "broke", |s| {
            s.error.is_some() && s.transport == Transport::Paused
        });
        assert_eq!((st.ended, st.advanced), (0, 0), "{st:?}");
        assert_eq!(st.url.as_deref(), Some(ua.as_str()), "not on to the next song");
        assert!(st.position_ms > 0, "where it broke: {st:?}");
        std::thread::sleep(Duration::from_millis(300));
        let z = p.zone_state().unwrap();
        assert_eq!(z.transport, Transport::Stopped, "the zone stopped: {z:?}");
    }

    #[test]
    fn the_page_hears_ends_only_for_its_own_songs() {
        let item = |id| QueueItem {
            id,
            ..QueueItem::new("u")
        };
        let mut pg = Page {
            url: Some("a".into()),
            current: Some(1),
            ahead: Some(("b".into(), 2)),
            ..Page::default()
        };
        assert!(pg.on_test(&ZoneEvent::TrackEnded {
            item: item(1),
            verify_ok: None
        }));
        assert_eq!((pg.ended, pg.url.as_deref(), pg.current), (1, Some("b"), Some(2)));
        assert!(pg.ahead.is_none());
        // An old item's end changes nothing
        assert!(!pg.on_test(&ZoneEvent::TrackEnded {
            item: item(1),
            verify_ok: None
        }));
        assert_eq!(pg.ended, 1);
        // The adopted one refused by the opener: the page plays it itself
        assert!(pg.on_test(&ZoneEvent::Skipped {
            item: item(2),
            reason: format!("{}unsupported codec", crate::source::CANT_PLAY_HERE)
        }));
        assert!(pg.refused.as_deref().is_some_and(crate::source::is_refusal));
    }

    #[test]
    fn switching_songs_while_playing_never_reports_stopped() {
        let (a, _) = wav_bytes(44_100, 16, 44_100 * 5, 1);
        let (b, _) = wav_bytes(44_100, 16, 44_100 * 5, 2);
        let (ua, _) = serve(a, "audio/wav", Mode::default());
        let (ub, _) = serve(
            b,
            "audio/wav",
            Mode {
                delay_ms: 3_000,
                ..Mode::default()
            },
        );
        let p = AppPlayer::new(Arc::new(NullOutput::realtime()), OutputOwner::new());
        p.load(&ua, 0, None).unwrap();
        wait(&p, "first song playing", |s| {
            s.url.as_deref() == Some(ua.as_str())
                && s.transport == Transport::Playing
                && s.now_playing.is_some()
        });
        let seen = recorder(&p);
        p.load(&ub, 0, None).unwrap();
        wait(&p, "second song playing", |s| {
            s.url.as_deref() == Some(ub.as_str())
                && s.transport == Transport::Playing
                && s.now_playing.is_some()
        });
        // (told from the player's own thread, a moment after `status()` says so)
        wait(&p, "the page told of the second song", |_| {
            let told = seen.lock().unwrap();
            told.iter()
                .any(|s| s.url.as_deref() == Some(ub.as_str()) && !s.opening && s.now_playing.is_some())
        });
        p.stop();
        let updates = seen.lock().unwrap();
        let during_switch: Vec<_> = updates
            .iter()
            .take_while(|s| !(s.url.as_deref() == Some(ub.as_str()) && !s.opening && s.now_playing.is_some()))
            .collect();
        assert!(
            !during_switch.is_empty(),
            "expected updates during switch: {updates:?}"
        );
        assert!(
            during_switch.iter().any(|s| s.opening),
            "expected opening state while switching: {during_switch:?}"
        );
        assert!(
            during_switch.iter().all(|s| {
                !s.broke
                    && s.error.is_none()
                    && s.ended == 0
                    && ((s.transport == Transport::Playing && s.now_playing.is_some())
                        || (s.opening && s.transport == Transport::Stopped))
            }),
            "track switch must stay playing (with audio) or opening (without false Playing/Paused/Stopped): {during_switch:?}"
        );
        let arrived = updates
            .iter()
            .find(|s| s.url.as_deref() == Some(ub.as_str()) && !s.opening && s.now_playing.is_some())
            .expect("second song sounded");
        assert!(
            !arrived.opening && arrived.transport == Transport::Playing && arrived.position_ms > 0,
            "{arrived:?}"
        );
    }

    /// Table test for every exit out of an active switch: none stays "playing" or "opening".
    #[test]
    fn switch_exits_cleanly_for_every_outcome() {
        #[derive(Clone, Copy)]
        enum Way {
            Refused,
            DidntOpen,
            Pause,
            Stop,
            FocusPause,
            OutputTaken,
            SecondLoad,
            SameSongAgain,
        }

        let (a, _) = wav_bytes(44_100, 16, 44_100 * 5, 1);
        let (b, _) = wav_bytes(44_100, 16, 44_100 * 5, 2);

        for way in [
            Way::Refused,
            Way::DidntOpen,
            Way::Pause,
            Way::Stop,
            Way::FocusPause,
            Way::OutputTaken,
            Way::SecondLoad,
            Way::SameSongAgain,
        ] {
            let (ua, _) = serve(a.clone(), "audio/wav", Mode::default());
            let owner = OutputOwner::new();
            let p = AppPlayer::new(Arc::new(NullOutput::realtime()), owner.clone());
            p.load(&ua, 0, None).unwrap();
            wait(&p, "initial song playing", |s| {
                s.url.as_deref() == Some(ua.as_str())
                    && s.transport == Transport::Playing
                    && s.now_playing.is_some()
            });

            match way {
                Way::Refused => {
                    let (uc, asked_c) = serve(b.clone(), "audio/wav", Mode::default());
                    p.ahead(Some(&uc));
                    let (ur, _) = serve(b"<html>nope</html>".to_vec(), "text/html", Mode::default());
                    let err = p.load(&ur, 0, None).unwrap_err();
                    assert!(err.refused, "{err:?}");
                    assert!(!p.status().opening, "refused clears opening immediately");
                    let st = wait(&p, "refused settles", |s| {
                        !s.opening && s.transport == Transport::Stopped
                    });
                    assert!(
                        !st.opening && !st.broke && st.ended == 0 && st.advanced == 0,
                        "{st:?}"
                    );
                    assert!(
                        st.url.as_deref() != Some(uc.as_str()),
                        "cancelled song must not advance to ahead track: {st:?}"
                    );
                    let _ = asked_c;
                }
                Way::DidntOpen => {
                    let bad_now = Now::new(false);
                    bad_now.refuse.store(true, Ordering::SeqCst);
                    let (ub, _) = serve(
                        b.clone(),
                        "audio/wav",
                        Mode {
                            now: Some(bad_now),
                            ..Mode::default()
                        },
                    );
                    let err = p.load(&ub, 0, None).unwrap_err();
                    assert!(!err.refused && !err.overtaken, "{err:?}");
                    let st = p.status();
                    assert!(
                        !st.opening && st.transport == Transport::Stopped && st.url.is_none(),
                        "{st:?}"
                    );
                }
                Way::Pause => {
                    let (ub, _) = serve(
                        b.clone(),
                        "audio/wav",
                        Mode {
                            delay_ms: 400,
                            ..Mode::default()
                        },
                    );
                    let p2 = p.clone();
                    let ub2 = ub.clone();
                    let h = std::thread::spawn(move || p2.load(&ub2, 0, None));
                    wait(&p, "opening", |s| s.opening);
                    p.pause();
                    let st_mid = p.status();
                    assert!(!st_mid.opening, "pause ends opening at once: {st_mid:?}");
                    h.join().unwrap().unwrap();
                    std::thread::sleep(Duration::from_millis(150));
                    let st = p.status();
                    assert!(
                        !st.opening && st.transport != Transport::Playing,
                        "pause holds after open: {st:?}"
                    );
                }
                Way::Stop => {
                    let (ub, _) = serve(
                        b.clone(),
                        "audio/wav",
                        Mode {
                            delay_ms: 400,
                            ..Mode::default()
                        },
                    );
                    let p2 = p.clone();
                    let ub2 = ub.clone();
                    let h = std::thread::spawn(move || p2.load(&ub2, 0, None));
                    wait(&p, "opening", |s| s.opening);
                    p.stop();
                    assert!(h.join().unwrap().unwrap_err().overtaken);
                    let st = p.status();
                    assert!(
                        !st.opening && st.transport == Transport::Stopped && st.url.is_none(),
                        "{st:?}"
                    );
                }
                Way::FocusPause => {
                    let (ub, _) = serve(
                        b.clone(),
                        "audio/wav",
                        Mode {
                            delay_ms: 400,
                            ..Mode::default()
                        },
                    );
                    let p2 = p.clone();
                    let ub2 = ub.clone();
                    let h = std::thread::spawn(move || p2.load(&ub2, 0, None));
                    wait(&p, "opening", |s| s.opening);
                    p.pause_for_focus(true);
                    assert!(p.focus_pending());
                    let st_mid = p.status();
                    assert!(!st_mid.opening, "focus pause ends opening at once: {st_mid:?}");
                    h.join().unwrap().unwrap();
                    std::thread::sleep(Duration::from_millis(150));
                    let st_paused = p.status();
                    assert!(
                        !st_paused.opening && st_paused.transport != Transport::Playing,
                        "{st_paused:?}"
                    );
                    p.resume_after_focus();
                    let st_resumed = wait(&p, "focus resumed after switch", |s| {
                        s.url.as_deref() == Some(ub.as_str())
                            && s.transport == Transport::Playing
                            && s.now_playing.is_some()
                    });
                    assert!(!st_resumed.opening, "{st_resumed:?}");
                }
                Way::OutputTaken => {
                    let (ub, _) = serve(
                        b.clone(),
                        "audio/wav",
                        Mode {
                            delay_ms: 400,
                            ..Mode::default()
                        },
                    );
                    let p2 = p.clone();
                    let ub2 = ub.clone();
                    let h = std::thread::spawn(move || p2.load(&ub2, 0, None));
                    wait(&p, "opening", |s| s.opening);
                    p.taken();
                    let err = h.join().unwrap().unwrap_err();
                    assert!(err.taken && !err.overtaken, "{err:?}");
                    let st = p.status();
                    assert!(
                        !st.opening
                            && st.transport == Transport::Paused
                            && st.taken
                            && st.url.as_deref() == Some(ub.as_str()),
                        "{st:?}"
                    );
                }
                Way::SecondLoad => {
                    let (ub, _) = serve(
                        b.clone(),
                        "audio/wav",
                        Mode {
                            delay_ms: 600,
                            ..Mode::default()
                        },
                    );
                    let (uc, _) = serve(b.clone(), "audio/wav", Mode::default());
                    let seen = recorder(&p);
                    let p2 = p.clone();
                    let ub2 = ub.clone();
                    let h = std::thread::spawn(move || p2.load(&ub2, 0, None));
                    wait(&p, "opening", |s| s.opening);
                    p.load(&uc, 0, None).unwrap();
                    assert!(h.join().unwrap().unwrap_err().overtaken);
                    let st = wait(&p, "second load plays", |s| {
                        s.url.as_deref() == Some(uc.as_str())
                            && s.transport == Transport::Playing
                            && s.now_playing.is_some()
                    });
                    assert!(!st.opening, "{st:?}");
                    let updates = seen.lock().unwrap();
                    assert!(
                        updates
                            .iter()
                            .take_while(
                                |s| !(s.url.as_deref() == Some(uc.as_str()) && s.now_playing.is_some())
                            )
                            .all(|s| s.transport == Transport::Playing || s.opening),
                        "second load dropped opening/playing: {updates:?}"
                    );
                }
                Way::SameSongAgain => {
                    let seen = recorder(&p);
                    p.load(&ua, 0, None).unwrap();
                    let st = wait(&p, "same song plays again", |s| {
                        s.url.as_deref() == Some(ua.as_str())
                            && s.transport == Transport::Playing
                            && s.now_playing.is_some()
                    });
                    assert!(!st.opening && !st.broke && st.error.is_none(), "{st:?}");
                    let updates = seen.lock().unwrap();
                    assert!(
                        updates
                            .iter()
                            .all(|s| s.transport == Transport::Playing || s.opening),
                        "same song switch dropped opening/playing: {updates:?}"
                    );
                }
            }
            p.stop();
        }
    }

    /// An already-opened song that fails to sound within the timeout reports an error and ends opening.
    #[test]
    fn opened_song_that_never_sounds_fails_after_timeout() {
        struct SlowOpenOutput;
        #[async_trait::async_trait]
        impl Output for SlowOpenOutput {
            fn id(&self) -> OutputId {
                OutputId::new("slow", "slow")
            }
            fn name(&self) -> String {
                "slow".into()
            }
            fn caps(&self) -> &OutputCaps {
                Box::leak(Box::new(OutputCaps::unlimited()))
            }
            async fn open(&self, _fmt: AudioFormat) -> Result<Box<dyn AudioSink>, SinkError> {
                std::thread::sleep(Duration::from_secs(3));
                Err(SinkError::Device("timed out".into()))
            }
        }
        let (a, _) = wav_bytes(44_100, 16, 44_100 * 2, 1);
        let (ua, _) = serve(a, "audio/wav", Mode::default());
        let p = AppPlayer::with_open_timeout(
            Arc::new(SlowOpenOutput),
            OutputOwner::new(),
            Duration::from_millis(300),
        );
        p.load(&ua, 0, None).unwrap();
        let st = wait(&p, "open sound timeout reported", |s| {
            !s.opening && s.transport == Transport::Stopped && s.error.is_some()
        });
        assert!(
            st.error.as_deref().is_some_and(|e| e.contains("too long")),
            "{st:?}"
        );
        p.stop();
    }

    /// A stalled read on a zone-opened (handed-ahead) stream must be aborted by a new `load()`
    /// rather than blocking the zone thread for the 30 s HTTP read timeout.
    #[test]
    fn a_stalled_ahead_stream_does_not_block_a_new_song() {
        use std::io::Write;
        use std::net::TcpListener;

        let (a, _) = wav_bytes(44_100, 16, 22_050, 1); // 0.5 s
        let (b_wav, _) = wav_bytes(44_100, 16, 44_100 * 5, 2);
        let (c_wav, _) = wav_bytes(44_100, 16, 44_100 * 3, 3);
        let (ua, _) = serve(a, "audio/wav", Mode::default());
        let (uc, _) = serve(c_wav, "audio/wav", Mode::default());

        // Serve B: send enough WAV header/initial frames so open_stream() succeeds, then hold
        // the TCP connection open without sending more bytes until the test drops.
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let ub = format!(
            "http://{}/v1/library/tracks/2/file?token=t",
            l.local_addr().unwrap()
        );
        let stalled_stop = Arc::new(AtomicBool::new(false));
        let stalled_stop2 = stalled_stop.clone();
        std::thread::spawn(move || {
            let head_end = 44 + 4096;
            for stream in l.incoming() {
                let Ok(mut s) = stream else { break };
                let b_part = b_wav[..head_end].to_vec();
                let total = b_wav.len();
                let stop = stalled_stop2.clone();
                std::thread::spawn(move || {
                    let mut buf = [0u8; 1024];
                    let _ = std::io::Read::read(&mut s, &mut buf);
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: audio/wav\r\ncontent-length: {total}\r\nconnection: close\r\n\r\n"
                    );
                    let _ = s.write_all(hdr.as_bytes());
                    let _ = s.write_all(&b_part);
                    let _ = s.flush();
                    while !stop.load(Ordering::SeqCst) {
                        std::thread::sleep(Duration::from_millis(50));
                    }
                });
            }
        });

        let p = AppPlayer::new(Arc::new(NullOutput::realtime()), OutputOwner::new());
        p.load(&ua, 0, Some(&ub)).unwrap();
        wait(&p, "zone moved on to stalled ahead song", |s| {
            s.url.as_deref() == Some(ub.as_str()) && s.advanced >= 1
        });
        std::thread::sleep(Duration::from_millis(150));

        let t0 = Instant::now();
        p.load(&uc, 0, None).unwrap();
        let st = wait(&p, "new song plays quickly past stalled ahead stream", |s| {
            s.url.as_deref() == Some(uc.as_str())
                && s.transport == Transport::Playing
                && s.now_playing.is_some()
        });
        assert!(!st.opening, "{st:?}");
        assert!(t0.elapsed() < Duration::from_secs(5), "took {:?}", t0.elapsed());
        stalled_stop.store(true, Ordering::SeqCst);
        p.stop();
    }

    /// Advancing gaplessly into an `ahead` song keeps the player active (`Playing` or `opening`)
    /// between `TrackEnded` and `TrackStarted` instead of flashing `Stopped`.
    #[test]
    fn gapless_advance_to_ahead_song_never_reports_stopped() {
        let (a, _) = wav_bytes(44_100, 16, 22_050, 1); // 0.5 s
        let (b, _) = wav_bytes(44_100, 16, 44_100 * 2, 2); // 2 s
        let (ua, _) = serve(a, "audio/wav", Mode::default());
        let (ub, _) = serve(
            b,
            "audio/wav",
            Mode {
                delay_ms: 1_200,
                ..Mode::default()
            },
        );
        let p = AppPlayer::new(Arc::new(NullOutput::realtime()), OutputOwner::new());
        let seen = recorder(&p);
        p.load(&ua, 0, Some(&ub)).unwrap();
        let st = wait(&p, "ahead song playing", |s| {
            s.url.as_deref() == Some(ub.as_str())
                && s.transport == Transport::Playing
                && s.now_playing.is_some()
        });
        assert!(!st.opening && st.advanced == 1, "{st:?}");
        // The page is told from the player's own thread, a moment after `status()` says so: a stop
        // before that would leave nothing to tell
        wait(&p, "the page told of the ahead song", |_| {
            let told = seen.lock().unwrap();
            told.iter()
                .any(|s| s.url.as_deref() == Some(ub.as_str()) && s.now_playing.is_some())
        });
        p.stop();

        let updates = seen.lock().unwrap();
        assert!(
            updates
                .first()
                .is_some_and(|s| s.opening && s.url.as_deref() == Some(ua.as_str())),
            "initial non-replacing load must name its own url while opening: {:?}",
            updates.first()
        );
        let started_a = updates
            .iter()
            .position(|s| s.url.as_deref() == Some(ua.as_str()) && s.transport == Transport::Playing)
            .expect("first song played");
        let reached_b = updates
            .iter()
            .position(|s| s.url.as_deref() == Some(ub.as_str()) && s.now_playing.is_some())
            .expect("second song played");
        let transition = &updates[started_a..=reached_b];
        assert!(
            transition
                .iter()
                .all(|s| s.transport == Transport::Playing || s.opening),
            "gapless handoff dropped playing/opening: {transition:?}"
        );
        drop(updates);

        // Concurrent non-replacing slow load overtaken by a refused load restores pre-load URL (None).
        let (uslow, _) = serve(
            vec![0; 128],
            "audio/wav",
            Mode {
                delay_ms: 400,
                ..Mode::default()
            },
        );
        let (uref, _) = serve(b"<html>no</html>".to_vec(), "text/html", Mode::default());
        let p2 = p.clone();
        let uslow2 = uslow.clone();
        let h = std::thread::spawn(move || p2.load(&uslow2, 0, None));
        wait(&p, "opening", |s| s.opening);
        assert!(p.load(&uref, 0, None).unwrap_err().refused);
        assert!(h.join().unwrap().unwrap_err().overtaken);
        assert_eq!(p.status().url, None);
    }

    #[test]
    fn node_takes_the_output_while_a_song_loads_parks_the_new_song() {
        let (a, _) = wav_bytes(44_100, 16, 44_100 * 5, 1);
        let (b, _) = wav_bytes(44_100, 16, 44_100 * 30, 2);
        let (ua, _) = serve(a, "audio/wav", Mode::default());
        let (ub, _) = serve(
            b,
            "audio/wav",
            Mode {
                delay_ms: 400,
                ..Mode::default()
            },
        );
        let p = AppPlayer::new(Arc::new(NullOutput::realtime()), OutputOwner::new());
        p.load(&ua, 0, None).unwrap();
        wait(&p, "A playing", |s| {
            s.url.as_deref() == Some(ua.as_str())
                && s.transport == Transport::Playing
                && s.now_playing.is_some()
        });

        let p2 = p.clone();
        let ub2 = ub.clone();
        let h = std::thread::spawn(move || p2.load(&ub2, 12_345, None));
        wait(&p, "B opening", |s| s.opening);
        p.taken();

        let err = h.join().unwrap().unwrap_err();
        assert!(err.taken && !err.overtaken && !err.refused, "{err:?}");
        let st = p.status();
        assert!(
            !st.opening
                && st.taken
                && st.transport == Transport::Paused
                && st.url.as_deref() == Some(ub.as_str())
                && st.position_ms == 12_345,
            "{st:?}"
        );

        p.play().unwrap();
        let started = wait(&p, "play starts parked B", |s| {
            !s.opening
                && s.transport == Transport::Playing
                && s.url.as_deref() == Some(ub.as_str())
                && s.now_playing.is_some()
        });
        assert!(started.position_ms >= 11_000, "{started:?}");
        p.stop();
    }

    #[test]
    fn late_events_of_the_old_song_never_end_the_new_opening() {
        let item = |id| QueueItem {
            id,
            ..QueueItem::new(format!("http://example.invalid/{id}.flac"))
        };
        let (a, _) = wav_bytes(44_100, 16, 44_100 * 5, 1);
        let (b, _) = wav_bytes(44_100, 16, 44_100 * 5, 2);

        // From paused (A stalled, Pause pressed, slow B tapped): late A events keep B's opening.
        {
            let (ua, _) = serve(a.clone(), "audio/wav", Mode::default());
            let (ub, _) = serve(
                b.clone(),
                "audio/wav",
                Mode {
                    delay_ms: 400,
                    ..Mode::default()
                },
            );
            let p = AppPlayer::new(Arc::new(NullOutput::realtime()), OutputOwner::new());
            p.load(&ua, 0, None).unwrap();
            wait(&p, "A playing", |s| s.transport == Transport::Playing);
            p.pause();

            let p2 = p.clone();
            let ub2 = ub.clone();
            let h = std::thread::spawn(move || p2.load(&ub2, 0, None));
            wait(&p, "B opening from pause", |s| s.opening);
            {
                let mut pg = p.page();
                let old_id = pg.current.unwrap();
                assert!(!pg.on(&ZoneEvent::Paused { position_ms: 100 }).tell);
                assert!(
                    !pg.on(&ZoneEvent::Error {
                        message: "decode: late A stall".into(),
                    })
                    .tell
                );
                assert!(
                    !pg.on(&ZoneEvent::TrackEnded {
                        item: item(old_id),
                        verify_ok: None,
                    })
                    .tell
                );
                assert!(!pg.on(&ZoneEvent::Stopped { queue_ended: false }).tell);
                assert!(pg.opening.is_some());
            }
            assert!(p.status().opening);
            h.join().unwrap().unwrap();
            let st = wait(&p, "B plays", |s| {
                !s.opening && s.transport == Transport::Playing && s.url.as_deref() == Some(ub.as_str())
            });
            assert_eq!(st.url.as_deref(), Some(ub.as_str()));
            p.stop();
        }

        // From a load that had made no sound yet (A not playing yet when slow B is tapped):
        // late events of A keep B's opening until B itself sounds.
        {
            let (ub, _) = serve(
                b,
                "audio/wav",
                Mode {
                    delay_ms: 350,
                    ..Mode::default()
                },
            );
            let p = AppPlayer::new(Arc::new(NullOutput::realtime()), OutputOwner::new());
            let mut pg = Page {
                url: Some("a".into()),
                current: Some(1),
                ..Page::default()
            };
            pg.opening = Some(Opening {
                generation: 1,
                replacing: false,
                target_url: "a".into(),
                item_id: Some(1),
                zone_at: Some(Instant::now()),
                at_ms: 0,
                sound_past_ms: 0,
                awaits_resume: false,
            });
            // Now tap B while A hasn't sounded (`hold: false, replacing: false`).
            pg.loading = true;
            pg.cancelled_item = Some(1);
            pg.opening = Some(Opening {
                generation: 2,
                replacing: false,
                target_url: ub.clone(),
                item_id: None,
                zone_at: None,
                at_ms: 0,
                sound_past_ms: 0,
                awaits_resume: false,
            });
            assert!(
                !pg.on(&ZoneEvent::TrackStarted {
                    item: item(1),
                    index: 0,
                    source_format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                    output_format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                    signal_path: pm_model::SignalPath { stages: vec![] },
                    gapless: false,
                })
                .tell
            );
            assert!(!pg.on(&ZoneEvent::Paused { position_ms: 0 }).tell);
            assert!(
                !pg.on(&ZoneEvent::Error {
                    message: "decode: A aborted".into(),
                })
                .tell
            );
            assert!(
                !pg.on(&ZoneEvent::TrackEnded {
                    item: item(1),
                    verify_ok: None,
                })
                .tell
            );
            assert!(!pg.on(&ZoneEvent::Stopped { queue_ended: true }).tell);
            assert!(pg.opening.is_some());
            // Phase 2 (`item_id: Some(2)`, before `TrackStarted` for 2): A's late `Paused`,
            // `Stopped { queue_ended: true }`, `decode:` error, and `device_gone` error stay ignored.
            pg.loading = false;
            pg.current = Some(2);
            pg.started = Some(1);
            pg.opening = Some(Opening {
                generation: 2,
                replacing: false,
                target_url: ub.clone(),
                item_id: Some(2),
                zone_at: Some(Instant::now()),
                at_ms: 0,
                sound_past_ms: 0,
                awaits_resume: false,
            });
            assert!(!pg.on(&ZoneEvent::Paused { position_ms: 0 }).tell);
            assert!(!pg.on(&ZoneEvent::Stopped { queue_ended: true }).tell);
            assert!(
                !pg.on(&ZoneEvent::Error {
                    message: "decode: A late in Phase 2".into(),
                })
                .tell
            );
            assert!(
                !pg.on(&ZoneEvent::Error {
                    message: "USB DAC is no longer where this phone plays: paused".into(),
                })
                .tell
            );
            assert!(pg.opening.is_some());
            drop(pg);
            p.load(&ub, 0, None).unwrap();
            let st = wait(&p, "B sounds", |s| {
                !s.opening && s.transport == Transport::Playing && s.url.as_deref() == Some(ub.as_str())
            });
            assert!(!st.opening);
            p.stop();
        }
    }

    #[test]
    fn a_song_that_ends_without_sound_ends_opening() {
        let item = |id| QueueItem {
            id,
            ..QueueItem::new(format!("http://example.invalid/{id}.wav"))
        };
        let mut pg = Page {
            url: Some("b".into()),
            current: Some(7),
            started: Some(7),
            opening: Some(Opening {
                generation: 1,
                replacing: false,
                target_url: "b".into(),
                item_id: Some(7),
                zone_at: Some(Instant::now()),
                at_ms: 0,
                sound_past_ms: 0,
                awaits_resume: false,
            }),
            ..Page::default()
        };
        assert!(pg.on_test(&ZoneEvent::TrackEnded {
            item: item(7),
            verify_ok: None,
        }));
        assert!(pg.opening.is_none(), "B's own TrackEnded must end opening");
        assert!(pg.on_test(&ZoneEvent::Stopped { queue_ended: true }));
        assert!(pg.opening.is_none());

        // B's own Stopped{queue_ended: true} or Error also ends opening at once.
        pg.opening = Some(Opening {
            generation: 2,
            replacing: false,
            target_url: "b".into(),
            item_id: Some(7),
            zone_at: None,
            at_ms: 0,
            sound_past_ms: 0,
            awaits_resume: false,
        });
        assert!(pg.on_test(&ZoneEvent::Stopped { queue_ended: true }));
        assert!(pg.opening.is_none(), "B's own Stopped must end opening");

        pg.opening = Some(Opening {
            generation: 3,
            replacing: false,
            target_url: "b".into(),
            item_id: Some(7),
            zone_at: None,
            at_ms: 0,
            sound_past_ms: 0,
            awaits_resume: false,
        });
        assert!(pg.on_test(&ZoneEvent::Error {
            message: "decode: failed".into(),
        }));
        assert!(pg.opening.is_none(), "B's own Error must end opening");
    }

    #[test]
    fn a_stream_that_stalls_before_its_first_sound_is_opening_not_playing() {
        use std::io::Write;
        use std::net::TcpListener;

        let (wav, _) = wav_bytes(44_100, 16, 44_100 * 5, 1);
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let u = format!("http://{}/stalled.wav", l.local_addr().unwrap());
        let stop = Arc::new(AtomicBool::new(false));
        let stop2 = stop.clone();
        std::thread::spawn(move || {
            for stream in l.incoming() {
                let Ok(mut s) = stream else { break };
                let head = wav[..44].to_vec();
                let total = wav.len();
                let st = stop2.clone();
                std::thread::spawn(move || {
                    let mut buf = [0u8; 1024];
                    let _ = std::io::Read::read(&mut s, &mut buf);
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: audio/wav\r\ncontent-length: {total}\r\nconnection: close\r\n\r\n"
                    );
                    let _ = s.write_all(hdr.as_bytes());
                    let _ = s.write_all(&head);
                    let _ = s.flush();
                    while !st.load(Ordering::SeqCst) {
                        std::thread::sleep(Duration::from_millis(25));
                    }
                });
            }
        });

        let p = AppPlayer::new(Arc::new(NullOutput::realtime()), OutputOwner::new());
        p.load(&u, 0, None).unwrap();
        let t0 = Instant::now();
        while !p.zone_state().is_some_and(|z| z.transport == Transport::Playing) {
            assert!(t0.elapsed() < Duration::from_secs(5), "zone never started");
            std::thread::sleep(Duration::from_millis(10));
        }
        std::thread::sleep(Duration::from_millis(100));
        let st = p.status();
        assert!(
            st.opening && st.transport == Transport::Stopped && st.position_ms == 0,
            "stalled stream before first sound must report opening+Stopped, not Playing: {st:?}"
        );
        stop.store(true, Ordering::SeqCst);
        p.stop();
    }

    #[test]
    fn a_slow_song_that_works_is_not_ended_by_the_limit() {
        use std::io::Write;
        use std::net::TcpListener;
        use std::sync::{Condvar, Mutex as StdMutex};

        let (wav, _) = wav_bytes(44_100, 16, 44_100 * 3, 2);
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let u = format!("http://{}/slow.wav", l.local_addr().unwrap());
        let body_gate = Arc::new((StdMutex::new(false), Condvar::new()));
        let body_gate2 = body_gate.clone();
        std::thread::spawn(move || {
            for stream in l.incoming() {
                let Ok(mut s) = stream else { break };
                let wav = wav.clone();
                let gate = body_gate2.clone();
                std::thread::spawn(move || {
                    let mut req = Vec::new();
                    let mut byte = [0u8; 1024];
                    loop {
                        match std::io::Read::read(&mut s, &mut byte) {
                            Ok(0) | Err(_) => return,
                            Ok(n) => {
                                req.extend_from_slice(&byte[..n]);
                                if req.windows(4).any(|w| w == b"\r\n\r\n") {
                                    break;
                                }
                            }
                        }
                    }
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: audio/wav\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                        wav.len()
                    );
                    if s.write_all(hdr.as_bytes()).is_err() {
                        return;
                    }
                    if s.write_all(&wav[..44]).is_err() || s.flush().is_err() {
                        return;
                    }
                    let (lock, cv) = &*gate;
                    let mut go = lock.lock().unwrap();
                    while !*go {
                        go = cv.wait(go).unwrap();
                    }
                    let _ = s.write_all(&wav[44..]);
                    let _ = s.flush();
                });
            }
        });

        let p = AppPlayer::with_open_timeout(
            Arc::new(NullOutput::realtime()),
            OutputOwner::new(),
            Duration::from_secs(1),
        );
        p.load(&u, 0, None).unwrap();
        wait(&p, "zone started track", |_| {
            p.page()
                .opening
                .as_ref()
                .is_some_and(|o| o.item_id.is_some() && o.zone_at.is_none())
        });
        // Hold body past the 1 s open limit: opening stays active without timing out.
        std::thread::sleep(Duration::from_millis(1_500));
        let mid = p.status();
        assert!(mid.opening && mid.error.is_none(), "{mid:?}");

        {
            let (lock, cv) = &*body_gate;
            *lock.lock().unwrap() = true;
            cv.notify_all();
        }
        let st = wait(&p, "slow stream finally sounds", |s| {
            !s.opening && s.transport == Transport::Playing
        });
        assert!(st.error.is_none() && st.position_ms > 0, "{st:?}");
        p.stop();
    }

    #[test]
    fn focus_is_kept_from_the_end_of_a_call_until_the_song_sounds() {
        use std::sync::{Condvar, Mutex as StdMutex};

        struct ResumeGatedOutput {
            inner: NullOutput,
            opens: StdMutex<u8>,
            gate: Arc<(StdMutex<u8>, Condvar)>,
        }
        #[async_trait::async_trait]
        impl Output for ResumeGatedOutput {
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
                let n = {
                    let mut c = self.opens.lock().unwrap();
                    *c += 1;
                    *c
                };
                if n >= 2 {
                    let (lock, cv) = &*self.gate;
                    let mut g = lock.lock().unwrap();
                    *g = 1;
                    cv.notify_all();
                    while *g < 2 {
                        g = cv.wait(g).unwrap();
                    }
                }
                self.inner.open(fmt).await
            }
        }

        let (a, _) = wav_bytes(44_100, 16, 44_100 * 5, 1);
        let (ua, _) = serve(a, "audio/wav", Mode::default());
        let gate = Arc::new((StdMutex::new(0u8), Condvar::new()));
        let p = AppPlayer::new(
            Arc::new(ResumeGatedOutput {
                inner: NullOutput::realtime(),
                opens: StdMutex::new(0),
                gate: gate.clone(),
            }),
            OutputOwner::new(),
        );
        p.load(&ua, 0, None).unwrap();
        wait(&p, "playing", |s| {
            s.transport == Transport::Playing && s.position_ms > 100
        });

        p.pause_for_focus(true);
        wait(&p, "paused for call", |s| {
            s.transport == Transport::Paused && !s.opening
        });
        assert!(p.focus_pending());

        p.resume_after_focus();
        // While output reopen is held on resume, `focus_resume` is already cleared AND `opening`
        // (with `awaits_resume`) stays set so Android never drops focus/service before audio sounds again.
        assert!(!p.focus_pending());
        assert!(p.page().opening.as_ref().is_some_and(|o| o.awaits_resume));
        wait_cv(&gate, "ResumeGatedOutput open", |g| *g >= 1);
        let immediate = p.status();
        assert!(immediate.opening, "{immediate:?}");

        {
            let (lock, cv) = &*gate;
            *lock.lock().unwrap() = 2;
            cv.notify_all();
        }
        let resumed = wait(&p, "resumed song sounds", |s| {
            !s.opening && s.transport == Transport::Playing
        });
        assert!(resumed.error.is_none(), "{resumed:?}");
        p.stop();
    }

    #[test]
    fn focus_and_service_stay_for_the_retry_after_a_break() {
        let (a, _) = wav_bytes(44_100, 16, 44_100 * 5, 1);
        let (ua, _) = serve(
            a.clone(),
            "audio/wav",
            Mode {
                break_at: Some(a.len() / 5),
                break_always: true,
                ..Mode::default()
            },
        );
        let (ua_retry, _) = serve(a, "audio/wav", Mode::default());
        let (uref, _) = serve(b"<html>nope</html>".to_vec(), "text/html", Mode::default());
        let p = AppPlayer::new(Arc::new(NullOutput::realtime()), OutputOwner::new());
        p.load(&ua, 0, None).unwrap();
        wait(&p, "playing before break", |s| {
            s.transport == Transport::Playing && s.position_ms > 0
        });

        let broke = wait(&p, "stream broke", |s| s.broke && s.error.is_some());
        assert!(
            broke.retrying && broke.transport == Transport::Paused,
            "focus and service must stay active while page sees error for retry: {broke:?}"
        );
        assert!(p.status().retrying);

        // A retry load takes over cleanly.
        p.load(&ua_retry, broke.position_ms, None).unwrap();
        let recovered = wait(&p, "retry plays", |s| {
            !s.opening && !s.retrying && !s.broke && s.transport == Transport::Playing
        });
        assert!(recovered.error.is_none(), "{recovered:?}");

        // Pause ends retry grace immediately.
        p.stop();
        {
            let mut pg = p.page();
            pg.hold = false;
            pg.taken_at = None;
            pg.arm_retry_grace(RETRY_GRACE);
            assert!(pg.retry_until.is_some());
        }
        p.pause();
        assert!(!p.status().retrying);

        // Stop ends retry grace immediately.
        {
            let mut pg = p.page();
            pg.hold = false;
            pg.taken_at = None;
            pg.arm_retry_grace(RETRY_GRACE);
            assert!(pg.retry_until.is_some());
        }
        p.stop();
        assert!(!p.status().retrying);

        // Focus loss ends retry grace immediately.
        {
            let mut pg = p.page();
            pg.hold = false;
            pg.taken_at = None;
            pg.url = Some(ua_retry.clone());
            pg.arm_retry_grace(RETRY_GRACE);
            assert!(pg.retry_until.is_some());
        }
        p.pause_for_focus(true);
        assert!(!p.status().retrying);

        // Node taking the output ends retry grace immediately.
        {
            let mut pg = p.page();
            pg.hold = false;
            pg.taken_at = None;
            pg.url = Some(ua_retry);
            pg.arm_retry_grace(RETRY_GRACE);
            assert!(pg.retry_until.is_some());
        }
        p.taken();
        assert!(!p.status().retrying);
        p.stop();

        // Device gone does not arm retry grace (starting cleanly with hold = false).
        {
            let mut pg = p.page();
            pg.hold = false;
            pg.taken_at = None;
            pg.retry_until = None;
            assert!(pg.on_test(&ZoneEvent::Error {
                message: "USB DAC is no longer where this phone plays: paused".into(),
            }));
            assert!(pg.retry_until.is_none(), "device gone must not arm retry grace");
        }

        // Refusal does not arm retry grace (both load() refusal and zone event refusal).
        assert!(p.load(&uref, 0, None).unwrap_err().refused);
        assert!(!p.status().retrying);
        {
            let mut pg = p.page();
            pg.hold = false;
            pg.taken_at = None;
            pg.retry_until = None;
            assert!(pg.on_test(&ZoneEvent::Error {
                message: format!("{}nope", crate::source::CANT_PLAY_HERE),
            }));
            assert!(pg.retry_until.is_none(), "refusal must not arm retry grace");
        }
        p.stop();
    }

    #[test]
    fn and_end_when_no_retry_comes() {
        let (a, _) = wav_bytes(44_100, 16, 44_100 * 5, 1);
        let n = a.len();

        // Break without retry -> `watch()` timer branch must push `retrying: false`.
        let (ua, _) = serve(
            a,
            "audio/wav",
            Mode {
                break_at: Some(n / 5),
                break_always: true,
                ..Mode::default()
            },
        );
        let p = AppPlayer::with_timeouts(
            Arc::new(NullOutput::realtime()),
            OutputOwner::new(),
            Duration::from_secs(10),
            Duration::from_secs(1),
        );
        let seen = recorder(&p);
        p.load(&ua, 0, None).unwrap();
        wait(&p, "stream broke", |s| s.broke);
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let pushed = {
                let u = seen.lock().unwrap();
                u.iter().skip_while(|s| !s.retrying).any(|s| !s.retrying)
            };
            if pushed {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "watch() never pushed retrying: false after break: {:?}",
                seen.lock().unwrap()
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        p.stop();

        // Failed open without retry -> `watch()` timer branch must push `retrying: false`.
        let bad_now = Now::new(false);
        bad_now.refuse.store(true, Ordering::SeqCst);
        let (ubad, _) = serve(
            vec![0; 128],
            "audio/wav",
            Mode {
                now: Some(bad_now),
                ..Mode::default()
            },
        );
        let p2 = AppPlayer::with_timeouts(
            Arc::new(NullOutput::realtime()),
            OutputOwner::new(),
            Duration::from_secs(10),
            Duration::from_secs(1),
        );
        let seen2 = recorder(&p2);
        assert!(!p2.load(&ubad, 0, None).unwrap_err().refused);
        let deadline2 = Instant::now() + Duration::from_secs(5);
        loop {
            let pushed = {
                let u = seen2.lock().unwrap();
                u.iter().skip_while(|s| !s.retrying).any(|s| !s.retrying)
            };
            if pushed {
                break;
            }
            assert!(
                Instant::now() < deadline2,
                "watch() never pushed retrying: false after failed open: {:?}",
                seen2.lock().unwrap()
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        p2.stop();
    }

    #[test]
    fn a_call_during_a_retry_resumes_the_song() {
        let (a, _) = wav_bytes(44_100, 16, 44_100 * 5, 1);
        let (b, _) = wav_bytes(44_100, 16, 44_100 * 5, 2);
        let (ua, _) = serve(
            a.clone(),
            "audio/wav",
            Mode {
                break_at: Some(a.len() / 5),
                break_always: true,
                ..Mode::default()
            },
        );
        let (ub, _) = serve(
            b,
            "audio/wav",
            Mode {
                delay_ms: 400,
                ..Mode::default()
            },
        );
        let p = AppPlayer::new(Arc::new(NullOutput::realtime()), OutputOwner::new());
        p.load(&ua, 0, None).unwrap();
        wait(&p, "playing before break", |s| s.transport == Transport::Playing);
        let broke = wait(&p, "broke", |s| s.broke);
        let target_at = broke.position_ms.max(2_000);

        let p2 = p.clone();
        let ub2 = ub.clone();
        let h = std::thread::spawn(move || p2.load(&ub2, target_at, None));
        wait(&p, "retry load opening", |s| s.opening);
        p.pause_for_focus(true);
        assert!(
            p.focus_pending(),
            "old error/broke_at must not block call resume during retry load"
        );
        // Also verify resuming WHILE still in Phase 1 HTTP open preserves `target_url` and `at_ms`.
        p.resume_after_focus();
        assert!(p.status().opening && !p.focus_pending());
        h.join().unwrap().unwrap();
        let resumed = wait(&p, "resumed after call during retry", |s| {
            !s.opening && s.transport == Transport::Playing && s.url.as_deref() == Some(ub.as_str())
        });
        assert!(
            resumed.error.is_none() && !resumed.broke && resumed.position_ms >= 1_500,
            "{resumed:?}"
        );
        p.stop();
    }

    #[test]
    fn opening_keeps_start_position_and_updates_on_seek() {
        let (b, _) = wav_bytes(44_100, 16, 44_100 * 30, 1);
        let (ub, _) = serve(
            b,
            "audio/wav",
            Mode {
                delay_ms: 450,
                ..Mode::default()
            },
        );
        let p = AppPlayer::new(Arc::new(NullOutput::realtime()), OutputOwner::new());
        let p2 = p.clone();
        let ub2 = ub.clone();
        let h = std::thread::spawn(move || p2.load(&ub2, 12_000, None));
        let st1 = wait(&p, "opening shows requested start position", |s| s.opening);
        assert_eq!(st1.position_ms, 12_000);

        p.seek(24_000);
        let st2 = p.status();
        assert!(st2.opening && st2.position_ms == 24_000, "{st2:?}");

        h.join().unwrap().unwrap();
        let played = wait(&p, "playing from seeked opening position", |s| {
            !s.opening && s.transport == Transport::Playing && s.url.as_deref() == Some(ub.as_str())
        });
        assert!(played.position_ms >= 22_000, "{played:?}");
        p.stop();
    }

    #[test]
    fn play_while_opening_returns_without_reloading_from_zero() {
        use std::sync::{Condvar, Mutex as StdMutex};

        struct GatedOutput {
            inner: NullOutput,
            gate: Arc<(StdMutex<u8>, Condvar)>,
        }
        #[async_trait::async_trait]
        impl Output for GatedOutput {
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
                {
                    let (lock, cv) = &*self.gate;
                    let mut g = lock.lock().unwrap();
                    *g = 1;
                    cv.notify_all();
                    while *g < 2 {
                        g = cv.wait(g).unwrap();
                    }
                }
                self.inner.open(fmt).await
            }
        }

        let (b, _) = wav_bytes(44_100, 16, 44_100 * 10, 1);
        let (ub, asked) = serve(
            b,
            "audio/wav",
            Mode {
                delay_ms: 200,
                ..Mode::default()
            },
        );
        let gate = Arc::new((StdMutex::new(0u8), Condvar::new()));
        let p = AppPlayer::new(
            Arc::new(GatedOutput {
                inner: NullOutput::realtime(),
                gate: gate.clone(),
            }),
            OutputOwner::new(),
        );
        let p2 = p.clone();
        let ub2 = ub.clone();
        let h = std::thread::spawn(move || p2.load(&ub2, 4_000, None));
        wait(&p, "Phase 1 opening", |s| s.opening);
        // Phase 1 check:
        p.play().unwrap();
        h.join().unwrap().unwrap();

        // Now in Phase 2 (`loading == false`, `opening == true`) while GatedOutput blocks open():
        wait_cv(&gate, "GatedOutput open", |g| *g >= 1);
        assert!(!p.page().loading && p.status().opening && p.status().transport == Transport::Stopped);
        let asks_before = asked.lock().unwrap().len();
        p.play().unwrap();
        {
            let (lock, cv) = &*gate;
            *lock.lock().unwrap() = 2;
            cv.notify_all();
        }

        let playing = wait(&p, "plays at 4 s without reload from 0", |s| {
            !s.opening && s.transport == Transport::Playing
        });
        assert!(playing.position_ms >= 3_500, "{playing:?}");
        let later = asked.lock().unwrap()[asks_before..].to_vec();
        assert!(
            !later.iter().any(|r| r == "bytes=0-"),
            "play() while opening in Phase 2 must not reload from 0: {later:?}"
        );
        p.stop();
    }

    #[test]
    fn a_slow_handed_ahead_song_is_not_ended_by_the_limit() {
        use std::io::Write;
        use std::net::TcpListener;
        use std::sync::{Condvar, Mutex as StdMutex};

        let (a, _) = wav_bytes(44_100, 16, 22_050, 1); // 0.5 s
        let (b, _) = wav_bytes(44_100, 16, 44_100 * 2, 2);
        let (ua, _) = serve(a, "audio/wav", Mode::default());

        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let ub = format!("http://{}/ahead-slow.wav", l.local_addr().unwrap());
        let gate = Arc::new((StdMutex::new(false), Condvar::new()));
        let asked = Arc::new((StdMutex::new(false), Condvar::new()));
        let (gate2, asked2) = (gate.clone(), asked.clone());
        std::thread::spawn(move || {
            for stream in l.incoming() {
                let Ok(mut s) = stream else { break };
                let b = b.clone();
                let gate = gate2.clone();
                let asked = asked2.clone();
                std::thread::spawn(move || {
                    let mut req = Vec::new();
                    let mut byte = [0u8; 1024];
                    loop {
                        match std::io::Read::read(&mut s, &mut byte) {
                            Ok(0) | Err(_) => return,
                            Ok(n) => {
                                req.extend_from_slice(&byte[..n]);
                                if req.windows(4).any(|w| w == b"\r\n\r\n") {
                                    break;
                                }
                            }
                        }
                    }
                    {
                        let (lock, cv) = &*asked;
                        *lock.lock().unwrap() = true;
                        cv.notify_all();
                    }
                    {
                        let (lock, cv) = &*gate;
                        let mut go = lock.lock().unwrap();
                        while !*go {
                            go = cv.wait(go).unwrap();
                        }
                    }
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: audio/wav\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                        b.len()
                    );
                    let _ = s.write_all(hdr.as_bytes());
                    let _ = s.write_all(&b);
                    let _ = s.flush();
                });
            }
        });

        let p = AppPlayer::with_open_timeout(
            Arc::new(NullOutput::realtime()),
            OutputOwner::new(),
            Duration::from_secs(1),
        );
        p.load(&ua, 0, Some(&ub)).unwrap();
        wait(&p, "advanced to slow handed-ahead track", |s| {
            s.url.as_deref() == Some(ub.as_str()) && s.advanced >= 1 && s.opening
        });
        wait_cv(&asked, "handed-ahead HTTP request", |seen_req| *seen_req);
        // Hold the network open longer than the 1 s open limit.
        std::thread::sleep(Duration::from_millis(1_500));
        let mid = p.status();
        assert!(
            mid.opening && mid.error.is_none() && mid.url.as_deref() == Some(ub.as_str()),
            "slow handed-ahead open must not be killed by open limit: {mid:?}"
        );

        {
            let (lock, cv) = &*gate;
            *lock.lock().unwrap() = true;
            cv.notify_all();
        }
        let st = wait(&p, "handed-ahead slow stream plays", |s| {
            !s.opening && s.transport == Transport::Playing && s.url.as_deref() == Some(ub.as_str())
        });
        assert!(st.error.is_none(), "{st:?}");
        p.stop();
    }

    #[test]
    fn a_slow_resume_after_a_call_is_not_ended_by_the_limit() {
        use std::sync::{Condvar, Mutex as StdMutex};

        struct SlowResumeOutput {
            inner: NullOutput,
            opens: StdMutex<u8>,
            seen: Arc<(StdMutex<bool>, Condvar)>,
            gate: Arc<(StdMutex<bool>, Condvar)>,
        }
        #[async_trait::async_trait]
        impl Output for SlowResumeOutput {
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
                let n = {
                    let mut c = self.opens.lock().unwrap();
                    *c += 1;
                    *c
                };
                if n >= 2 {
                    {
                        let (lock, cv) = &*self.seen;
                        *lock.lock().unwrap() = true;
                        cv.notify_all();
                    }
                    let (lock, cv) = &*self.gate;
                    let mut go = lock.lock().unwrap();
                    while !*go {
                        go = cv.wait(go).unwrap();
                    }
                }
                self.inner.open(fmt).await
            }
        }

        let (wav, _) = wav_bytes(44_100, 16, 44_100 * 6, 1);
        let (u, _) = serve(wav, "audio/wav", Mode::default());
        let seen = Arc::new((StdMutex::new(false), Condvar::new()));
        let gate = Arc::new((StdMutex::new(false), Condvar::new()));
        let p = AppPlayer::with_open_timeout(
            Arc::new(SlowResumeOutput {
                inner: NullOutput::realtime(),
                opens: StdMutex::new(0),
                seen: seen.clone(),
                gate: gate.clone(),
            }),
            OutputOwner::new(),
            Duration::from_secs(1),
        );
        p.load(&u, 0, None).unwrap();
        let before = wait(&p, "playing past 400 ms", |s| {
            s.transport == Transport::Playing && s.position_ms >= 400
        });

        p.pause_for_focus(true);
        wait(&p, "paused for call", |s| s.transport == Transport::Paused);
        p.resume_after_focus();

        wait_cv(&seen, "SlowResumeOutput reopen", |got| *got);
        // Hold resume longer than the 1 s open limit.
        std::thread::sleep(Duration::from_millis(1_500));
        let mid = p.status();
        {
            let (lock, cv) = &*gate;
            *lock.lock().unwrap() = true;
            cv.notify_all();
        }
        assert!(
            mid.opening && mid.error.is_none(),
            "slow resume after a call must not be ended by the open limit: {mid:?}"
        );
        let resumed = wait(&p, "resumed slow stream sounds at old place", |s| {
            !s.opening && s.transport == Transport::Playing
        });
        assert!(
            resumed.error.is_none() && resumed.position_ms >= before.position_ms.saturating_sub(250),
            "expected resume near {}: {resumed:?}",
            before.position_ms
        );
        p.stop();
    }

    #[test]
    fn a_late_pause_from_before_the_resume_never_ends_opening() {
        let mut pg = Page {
            url: Some("a".into()),
            current: Some(1),
            started: Some(1),
            hold: false,
            opening: Some(Opening {
                generation: 1,
                replacing: false,
                target_url: "a".into(),
                item_id: Some(1),
                zone_at: None,
                at_ms: 1_200,
                sound_past_ms: 1_200,
                awaits_resume: false,
            }),
            ..Page::default()
        };
        assert!(!pg.on(&ZoneEvent::Paused { position_ms: 1_200 }).tell);
        assert!(
            pg.opening.is_some(),
            "late Paused from short alert after resume must keep opening"
        );
        // Once the listener or focus policy actually holds playback, Paused ends opening.
        pg.hold = true;
        assert!(pg.on(&ZoneEvent::Paused { position_ms: 1_200 }).tell);
        assert!(pg.opening.is_none());
    }

    #[test]
    fn play_after_the_node_took_the_output_still_has_the_next_song() {
        let (a, _) = wav_bytes(44_100, 16, 44_100, 1); // 1 s
        let (b, _) = wav_bytes(44_100, 16, 44_100 * 2, 2);
        let (ua, _) = serve(a, "audio/wav", Mode::default());
        let (ub, _) = serve(b, "audio/wav", Mode::default());
        let p = AppPlayer::new(Arc::new(NullOutput::realtime()), OutputOwner::new());
        p.load(&ua, 0, Some(&ub)).unwrap();
        wait(&p, "A playing with B ahead", |s| {
            s.transport == Transport::Playing && s.url.as_deref() == Some(ua.as_str())
        });

        p.taken();
        let taken = p.status();
        assert!(taken.taken && taken.transport == Transport::Paused, "{taken:?}");

        p.play().unwrap();
        let next = wait(&p, "B starts after A finishes post-taken Play", |s| {
            !s.opening
                && s.transport == Transport::Playing
                && s.url.as_deref() == Some(ub.as_str())
                && s.advanced >= 1
        });
        assert_eq!(next.url.as_deref(), Some(ub.as_str()));
        p.stop();
    }

    #[test]
    fn a_call_while_a_taken_song_loads_again_resumes_it() {
        let (a, _) = wav_bytes(44_100, 16, 44_100 * 5, 1);
        let (ua_taken, _) = serve(a.clone(), "audio/wav", Mode::default());
        let (ua_slow, _) = serve(
            a,
            "audio/wav",
            Mode {
                delay_ms: 400,
                ..Mode::default()
            },
        );
        let p = AppPlayer::new(Arc::new(NullOutput::realtime()), OutputOwner::new());
        p.load(&ua_taken, 0, None).unwrap();
        wait(&p, "playing before takeover", |s| {
            s.transport == Transport::Playing && s.position_ms > 0
        });
        p.taken();
        assert!(p.status().taken);

        // Reload the taken song slowly while `taken_at` is still set during Phase 1.
        let p2 = p.clone();
        let ua2 = ua_slow.clone();
        let h = std::thread::spawn(move || p2.load(&ua2, 1_500, None));
        wait(&p, "taken song reloading", |s| s.opening);
        p.pause_for_focus(true);
        assert!(
            p.focus_pending(),
            "old taken_at must not block focus_resume while reloading"
        );
        h.join().unwrap().unwrap();
        std::thread::sleep(Duration::from_millis(100));
        assert_ne!(p.status().transport, Transport::Playing);

        // Simulate `resume_after_focus` during Phase 1 (`loading == true, taken_at.is_some()`):
        // and verify real Phase 2 resume after focus also resumes cleanly.
        {
            let mut pg = p.page();
            pg.loading = true;
            pg.taken_at = Some(1_500);
            pg.focus_resume = true;
            pg.pending_open = Some(Opening {
                generation: pg.generation,
                replacing: false,
                target_url: ua_slow.clone(),
                item_id: None,
                zone_at: None,
                at_ms: 1_500,
                sound_past_ms: 1_500,
                awaits_resume: false,
            });
            pg.opening = None;
        }
        p.resume_after_focus();
        assert!(
            p.page().opening.is_some(),
            "old taken_at must not block resume_after_focus during Phase 1 load"
        );
        {
            let mut pg = p.page();
            pg.loading = false;
            pg.taken_at = None;
            pg.opening = None;
            pg.focus_resume = true;
        }
        p.resume_after_focus();
        let resumed = wait(&p, "taken song resumes after call", |s| {
            !s.opening && s.transport == Transport::Playing && s.url.as_deref() == Some(ua_slow.as_str())
        });
        assert!(!resumed.taken && resumed.error.is_none(), "{resumed:?}");
        p.stop();
    }

    #[test]
    fn a_block_from_before_the_pause_never_ends_opening() {
        let item = |id| QueueItem {
            id,
            ..QueueItem::new("a")
        };
        let format = pm_model::AudioFormat::pcm(44_100, 16, 2);
        let signal_path = pm_model::SignalPath { stages: vec![] };

        // First half: stale Playing block arrives before Paused, then zone sends Resumed, then plays past old place.
        let mut pg = Page {
            url: Some("a".into()),
            current: Some(1),
            started: Some(1),
            heard_at: 1_200,
            resuming: Some(1_200),
            opening: Some(Opening {
                generation: 1,
                replacing: false,
                target_url: "a".into(),
                item_id: Some(1),
                zone_at: None,
                at_ms: 1_200,
                sound_past_ms: 1_200,
                awaits_resume: true,
            }),
            ..Page::default()
        };
        pg.note(Some((1, 1_400)), Transport::Playing);
        assert!(
            pg.opening.is_some() && pg.resuming == Some(1_200),
            "stale pre-pause Playing block must keep both opening and resuming"
        );
        assert!(!pg.on(&ZoneEvent::Paused { position_ms: 1_400 }).tell);
        assert!(pg.opening.is_some() && pg.resuming == Some(1_200));

        assert!(pg.on(&ZoneEvent::Resumed).tell);
        assert!(
            pg.opening.as_ref().is_some_and(|o| !o.awaits_resume) && pg.resuming.is_none(),
            "Resumed must clear awaits_resume and resuming while keeping opening until sound moves"
        );
        pg.note(Some((1, 1_600)), Transport::Playing);
        assert!(
            pg.opening.is_none(),
            "sound past threshold after Resumed must end opening"
        );

        // Second half: zone restarts track from near 0 (`TrackStarted`) instead of emitting `Resumed`.
        let mut pg = Page {
            url: Some("a".into()),
            current: Some(1),
            started: Some(1),
            heard_at: 30_000,
            resuming: Some(30_000),
            opening: Some(Opening {
                generation: 1,
                replacing: false,
                target_url: "a".into(),
                item_id: Some(1),
                zone_at: None,
                at_ms: 30_000,
                sound_past_ms: 30_000,
                awaits_resume: true,
            }),
            ..Page::default()
        };
        pg.note(Some((1, 30_200)), Transport::Playing);
        assert!(pg.opening.is_some() && pg.resuming == Some(30_000));
        assert!(!pg.on(&ZoneEvent::Paused { position_ms: 30_200 }).tell);
        assert!(pg.opening.is_some() && pg.resuming == Some(30_000));

        assert!(
            pg.on(&ZoneEvent::TrackStarted {
                item: item(1),
                index: 0,
                source_format: format,
                output_format: format,
                signal_path,
                gapless: false,
            })
            .tell
        );
        let op = pg
            .opening
            .as_ref()
            .expect("TrackStarted keeps opening until sound moves");
        assert!(!op.awaits_resume && op.at_ms == 0 && op.sound_past_ms == 0);
        assert!(pg.resuming.is_none());

        pg.note(Some((1, 200)), Transport::Playing);
        assert!(
            pg.opening.is_none(),
            "sound near 0 after TrackStarted must end opening"
        );
    }

    #[test]
    fn a_read_that_fails_after_a_short_alert_never_ends_the_song() {
        let item = |id| QueueItem {
            id,
            ..QueueItem::new("a")
        };
        let format = pm_model::AudioFormat::pcm(44_100, 16, 2);
        let signal_path = pm_model::SignalPath { stages: vec![] };
        let base_page = || Page {
            url: Some("a".into()),
            current: Some(1),
            started: Some(1),
            ahead: Some(("b".into(), 2)),
            heard_at: 1_200,
            resuming: Some(1_200),
            opening: Some(Opening {
                generation: 1,
                replacing: false,
                target_url: "a".into(),
                item_id: Some(1),
                zone_at: None,
                at_ms: 1_200,
                sound_past_ms: 1_200,
                awaits_resume: true,
            }),
            ..Page::default()
        };

        // First copy: Error during awaiting-resume + TrackEnded, then waiting Paused + Resumed + Stopped.
        let mut pg = base_page();
        pg.note(Some((1, 1_400)), Transport::Playing);
        assert!(pg.on_test(&ZoneEvent::Error {
            message: "decode: stalled read failed".into(),
        }));
        assert!(pg.on_test(&ZoneEvent::TrackEnded {
            item: item(1),
            verify_ok: None,
        }));
        assert_eq!((pg.ended, pg.advanced), (0, 0));
        assert_eq!(pg.url.as_deref(), Some("a"));
        assert_eq!(pg.broke_at, Some(1_200));
        assert!(pg.retry_until.is_some());

        pg.on(&ZoneEvent::Paused { position_ms: 1_400 });
        pg.on(&ZoneEvent::Resumed);
        assert!(
            pg.retry_until.is_some() && pg.error.is_some(),
            "waiting Resumed after break must keep retry_until and error"
        );
        pg.on(&ZoneEvent::Stopped { queue_ended: true });
        assert_eq!(pg.broke_at, Some(1_200));

        // Second copy: same sequence with TrackStarted of A instead of Resumed.
        let mut pg2 = base_page();
        pg2.note(Some((1, 1_400)), Transport::Playing);
        assert!(pg2.on_test(&ZoneEvent::Error {
            message: "decode: stalled read failed".into(),
        }));
        assert!(pg2.on_test(&ZoneEvent::TrackEnded {
            item: item(1),
            verify_ok: None,
        }));
        assert_eq!((pg2.ended, pg2.advanced), (0, 0));
        assert_eq!(pg2.url.as_deref(), Some("a"));
        assert_eq!(pg2.broke_at, Some(1_200));
        assert!(pg2.retry_until.is_some());

        pg2.on(&ZoneEvent::Paused { position_ms: 1_400 });
        pg2.on(&ZoneEvent::TrackStarted {
            item: item(1),
            index: 0,
            source_format: format,
            output_format: format,
            signal_path,
            gapless: false,
        });
        assert!(
            pg2.retry_until.is_some() && pg2.error.is_some(),
            "waiting TrackStarted after break must keep retry_until and error"
        );
        pg2.on(&ZoneEvent::Stopped { queue_ended: true });
        assert_eq!(pg2.broke_at, Some(1_200));
    }

    #[test]
    fn playing_elsewhere_does_not_arm_retry_grace() {
        let format = pm_model::AudioFormat::pcm(44_100, 16, 2);
        let signal_path = pm_model::SignalPath { stages: vec![] };
        // 1. Mid-track decode error caused by playing on another device must not arm retry grace or broke_at.
        let mut pg = Page {
            url: Some("http://127.0.0.1:1/v1/sources/tidal/stream/1".into()),
            hold: false,
            ..Page::default()
        };
        pg.on(&ZoneEvent::TrackStarted {
            item: QueueItem {
                id: 1,
                ..QueueItem::new("http://127.0.0.1:1/v1/sources/tidal/stream/1")
            },
            index: 0,
            source_format: format,
            output_format: format,
            signal_path,
            gapless: false,
        });
        pg.note(Some((1, 2_000)), Transport::Playing);
        pg.on(&ZoneEvent::Error {
            message: "decode: TIDAL is playing on another device with this account".into(),
        });
        assert!(pg.retry_until.is_none(), "must not arm retry grace");
        assert!(
            pg.broke_at.is_none(),
            "must not enter mid-song broken-stream retry"
        );
        assert!(!pg.breaking, "must not mark breaking");
        // 2. Direct ZoneEvent::Error for Qobuz must not arm retry grace.
        let mut pg2 = Page {
            url: Some("http://127.0.0.1:1/v1/sources/qobuz/stream/2".into()),
            hold: false,
            ..Page::default()
        };
        pg2.on(&ZoneEvent::Error {
            message: "Qobuz is playing on another device with this account".into(),
        });
        assert!(pg2.retry_until.is_none(), "must not arm retry grace for Qobuz");
    }
}
