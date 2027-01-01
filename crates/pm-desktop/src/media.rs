//! The system's media controls (Android's media notification, lock screen, quick-settings panel,
//! headset and Bluetooth buttons, the volume keys) for the zone the app's page controls.
//!
//! The app's side (`MediaControl.kt`) keeps one framework `MediaSession`; this module decides what
//! it shows and what its buttons do, without a JVM, so it is tested on every host:
//! * [`session_for_zone`]: a node zone (`/v1/events`) as the session's metadata, state and volume;
//! * [`session_for_page`]: the WebView player ("This phone"), mirrored from the page's own
//!   Media Session API;
//! * [`Scale`]: a zone's volume as the steps of the session's remote volume (one key press is one
//!   step, never less than one of the device's own steps);
//! * [`parse_event`] / [`parse_page`]: what the app's side and the page send, checked and bounded.
//!
//! One volume (odeion-control-consistency): a network zone's session volume is the zone's own (the
//! same `POST /zones/{id}/volume` the slider uses; the node's read-back is what it shows); the
//! phone's own zone and the WebView player use Android's media volume, which the keys move
//! themselves (a local session; on a USB DAC Android plays bit-perfect, Android hands it to the
//! DAC's own volume); in Exclusive USB the native player and phone's zone use the DAC's own
//! volume (dB steps, remote); a DAC without a volume of its own is a fixed volume (set it on the
//! DAC or amplifier).

// The runtime that uses all of it (`media_live`) is Android's; elsewhere only the tests build this
#![cfg_attr(not(target_os = "android"), allow(dead_code))]

use serde::Serialize;
use serde_json::Value;

/// The page's own player's zone id (app.js `BROWSER`).
pub const BROWSER: &str = "browser";

/// The longest text the session shows (a title, an artist).
const TEXT_MAX: usize = 512;
/// The largest message the page may send.
pub const PAGE_MAX: usize = 16 * 1024;
/// The longest zone id taken from the page.
const ZONE_MAX: usize = 512;

/// What the session shows and does now. `active: false`: nothing queued, the session goes.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Session {
    pub active: bool,
    pub zone: String,
    pub zone_name: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_ms: u64,
    pub position_ms: u64,
    /// `playing`, `paused` or `stopped`.
    pub state: &'static str,
    pub speed: f32,
    pub can_prev: bool,
    pub can_next: bool,
    pub can_seek: bool,
    pub volume: SessionVolume,
    /// The cover's address (fetched by the app, never by Android).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub art: Option<String>,
}

impl Session {
    pub fn none() -> Self {
        Session {
            active: false,
            zone: String::new(),
            zone_name: String::new(),
            title: String::new(),
            artist: String::new(),
            album: String::new(),
            duration_ms: 0,
            position_ms: 0,
            state: "stopped",
            speed: 1.0,
            can_prev: false,
            can_next: false,
            can_seek: false,
            volume: SessionVolume::Local,
            art: None,
        }
    }

    /// Whether `next`, `after` this one was shown, says only that the song played on: Android
    /// counts the position itself, and a zone says its own several times a second.
    pub fn plays_on(&self, next: &Session, after: std::time::Duration) -> bool {
        let due = self.position_ms + (after.as_millis() as f32 * self.speed) as u64;
        let same = Session {
            position_ms: self.position_ms,
            ..next.clone()
        };
        next.position_ms.abs_diff(due) < 1_000 && *self == same
    }
}

/// The session's volume: Android's media volume (the keys move it themselves), or the zone's own
/// in `max` steps.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SessionVolume {
    Local,
    Remote {
        max: u32,
        current: u32,
    },
    /// A zone without a volume the node can set: the panel shows it, the keys do nothing.
    Fixed,
}

/// A zone's volume scale, as its output reports it (`caps.hw_volume`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Scale {
    Percent,
    Db { min: f32, max: f32, step: f32 },
}

/// Each output's volume scale. The node may be asked again before it has answered, and an answer
/// that comes late never takes the place of a newer one.
#[derive(Debug, Default)]
pub struct Scales {
    by_output: std::collections::HashMap<String, Scale>,
    asked: u64,
    /// The question these are the answer to.
    of: u64,
}

impl Scales {
    pub fn get(&self, output: &str) -> Option<&Scale> {
        self.by_output.get(output)
    }

    /// The node is asked now: what its answer is [`put`](Self::put) with.
    pub fn ask(&mut self) -> u64 {
        self.asked += 1;
        self.asked
    }

    pub fn put(&mut self, asked: u64, by_output: std::collections::HashMap<String, Scale>) {
        if asked > self.of {
            self.of = asked;
            self.by_output = by_output;
        }
    }

    /// Another node, or another person there: nothing asked until now counts any more.
    pub fn clear(&mut self) {
        self.by_output.clear();
        self.of = self.asked;
    }
}

/// At most this many steps in the system's volume panel.
const MAX_STEPS: u32 = 100;

impl Scale {
    /// `caps.hw_volume` as JSON (`{"kind":"percent"}`, `{"kind":"db","min":…}`).
    pub fn from_caps(hw: &Value) -> Option<Self> {
        match hw.get("kind")?.as_str()? {
            "percent" => Some(Scale::Percent),
            "db" => {
                let min = hw.get("min")?.as_f64()? as f32;
                let max = hw.get("max")?.as_f64()? as f32;
                let step = hw.get("step").and_then(Value::as_f64).unwrap_or(1.0) as f32;
                // A mixer whose lowest step is mute says about -99999 dB: the pages' -60 instead
                let min = if min < -200.0 { -60.0 } else { min };
                (max > min).then_some(Scale::Db {
                    min,
                    max,
                    step: if step > 0.0 { step } else { 1.0 },
                })
            }
            _ => None,
        }
    }

    /// The scale a zone's level is on when its output's scale isn't known (a listener sees no
    /// outputs): percent, or the pages' -60…0 dB.
    pub fn of_level(v: &Value) -> Option<Self> {
        if v.get("percent").is_some_and(Value::is_number) {
            Some(Scale::Percent)
        } else if v.get("db").is_some_and(Value::is_number) {
            Some(Scale::Db {
                min: -60.0,
                max: 0.0,
                step: 1.0,
            })
        } else {
            None
        }
    }

    /// Steps in the system's panel: percent 100; dB one per device step, at most 100 (each then
    /// spans whole device steps).
    pub fn steps(&self) -> u32 {
        match *self {
            Scale::Percent => MAX_STEPS,
            Scale::Db { min, max, step } => {
                let n = ((max - min) / step).round();
                (n as u32).clamp(1, MAX_STEPS)
            }
        }
    }

    /// The step a zone's level (`{"percent":…}` / `{"db":…}`) shows at.
    pub fn step_of(&self, v: &Value) -> Option<u32> {
        let steps = self.steps();
        match *self {
            Scale::Percent => {
                let p = v.get("percent")?.as_f64()?;
                Some((p.round().clamp(0.0, 100.0)) as u32)
            }
            Scale::Db { min, max, .. } => {
                let db = v.get("db")?.as_f64()? as f32;
                let at = ((db.clamp(min, max) - min) / (max - min) * steps as f32).round();
                Some((at as u32).min(steps))
            }
        }
    }

    /// The zone volume command for step `n`: a percent, or a level on the device's own steps.
    pub fn volume_at(&self, n: u32) -> Value {
        let steps = self.steps();
        let n = n.min(steps);
        match *self {
            Scale::Percent => serde_json::json!({ "percent": n }),
            Scale::Db { min, max, step } => {
                let db = min + (max - min) * n as f32 / steps as f32;
                // On the device's own steps, from its minimum
                let db = (min + ((db - min) / step).round() * step).clamp(min, max);
                serde_json::json!({ "db": (db * 100.0).round() / 100.0 })
            }
        }
    }

    /// One key press from the level `v`: the next step up (`dir` > 0) or down.
    pub fn adjust(&self, v: &Value, dir: i32) -> Option<Value> {
        let now = self.step_of(v)?;
        let next = if dir > 0 {
            (now + 1).min(self.steps())
        } else if dir < 0 {
            now.saturating_sub(1)
        } else {
            return None;
        };
        (next != now).then(|| self.volume_at(next))
    }
}

fn text(v: Option<&Value>) -> String {
    let s = v.and_then(Value::as_str).unwrap_or("").trim();
    s.chars().take(TEXT_MAX).collect()
}

fn ms(v: Option<&Value>) -> Option<u64> {
    v.and_then(Value::as_f64)
        .filter(|x| x.is_finite() && *x >= 0.0)
        .map(|x| x as u64)
}

/// A node zone (as `/v1/events` sends it) as the session. `phone`: the zone plays on this app's
/// own output (its volume is Android's media volume, or the DAC's in Exclusive USB);
/// `scale`: its output's volume scale, when known.
pub fn session_for_zone(zone: &Value, phone: bool, scale: Option<Scale>) -> Session {
    let queue = zone.get("queue").and_then(Value::as_array);
    let len = queue.map_or(0, Vec::len);
    let index = zone
        .get("queue_index")
        .and_then(Value::as_u64)
        .map(|i| i as usize);
    let now = zone.get("now_playing").filter(|v| v.is_object());
    let item = now
        .and_then(|n| n.get("item"))
        .or_else(|| index.and_then(|i| queue?.get(i)))
        .filter(|v| v.is_object());
    let state = match zone.get("transport").and_then(Value::as_str) {
        Some("playing") => "playing",
        Some("paused") => "paused",
        _ => "stopped",
    };
    let mut title = text(now.and_then(|n| n.get("stream_title")));
    if title.is_empty() {
        title = text(item.and_then(|i| i.get("title")));
    }
    if title.is_empty() {
        title = text(item.and_then(|i| i.get("uri")));
    }
    let duration_ms = ms(now.and_then(|n| n.get("duration_ms")))
        .or_else(|| ms(item.and_then(|i| i.get("duration_ms"))))
        .unwrap_or(0);
    let repeat_all = zone.get("repeat").and_then(Value::as_str) == Some("all");
    let level = zone.get("volume").filter(|v| v.is_object());
    // The phone's own scale is what the app says it is now (none: no volume of its own); another
    // zone's, when its output's isn't known, its level's
    let scale = if phone {
        scale
    } else {
        scale.or_else(|| level.and_then(Scale::of_level))
    };
    let volume = match (phone, scale) {
        // The phone's own: Android's media volume, unless the DAC's own (dB, Exclusive USB)
        (true, Some(s @ Scale::Db { .. })) => SessionVolume::Remote {
            max: s.steps(),
            current: level.and_then(|v| s.step_of(v)).unwrap_or(0),
        },
        (true, Some(Scale::Percent)) => SessionVolume::Local,
        // No volume of its own now (a USB DAC without one: set on the DAC or amplifier): the keys
        // can't change what plays
        (true, None) => SessionVolume::Fixed,
        (false, Some(s)) => SessionVolume::Remote {
            max: s.steps(),
            current: level.and_then(|v| s.step_of(v)).unwrap_or(0),
        },
        (false, None) => SessionVolume::Fixed,
    };
    Session {
        active: len > 0 || item.is_some(),
        zone: text(zone.get("id")),
        zone_name: text(zone.get("name")),
        title,
        artist: text(item.and_then(|i| i.get("artist"))),
        album: text(item.and_then(|i| i.get("album"))),
        duration_ms,
        position_ms: ms(now.and_then(|n| n.get("position_ms"))).unwrap_or(0),
        state,
        speed: if state == "playing" { 1.0 } else { 0.0 },
        can_prev: item.is_some(),
        can_next: index.is_some_and(|i| i + 1 < len) || (repeat_all && len > 0),
        can_seek: duration_ms > 0,
        volume,
        art: item
            .and_then(|i| i.get("image"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && s.len() <= 4096)
            .map(str::to_string),
    }
}

/// What the page's own player last told (its Media Session metadata and `<audio>` state).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PagePlayer {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub art: Option<String>,
    /// `playing`, `paused`, or anything else (`none`).
    pub state: String,
    pub position_ms: u64,
    pub duration_ms: u64,
    pub paused: bool,
    pub native: bool,
    /// The lengths the page knows, in ms by URL: of the song in its player and of the one handed
    /// ahead. `None` from a page that says only `duration_ms`.
    pub lengths: Option<Vec<(String, u64)>>,
    /// The names and covers the page knows, by URL as the lengths. `None` from a page that says
    /// only what the song it is at is called.
    pub songs: Option<Vec<(String, Song)>>,
    /// The engine's count of songs it went on to by itself (`pm_app_player::Status::advanced`)
    /// when the page said these names.
    pub advanced: Option<u64>,
    pub handlers: Vec<String>,
}

/// What a song is called, and its cover.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Song {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub art: Option<String>,
}

/// A song that plays and whose name nobody has said yet.
const UNKNOWN_SONG: &str = "Unknown song";

impl PagePlayer {
    /// How long the page says the native engine's `url` is; 0 when it doesn't know. By URL: the
    /// engine goes on to the next song while the page sleeps, and hears of a new one before the
    /// page says more about it.
    fn native_length(&self, url: &str) -> u64 {
        match &self.lengths {
            Some(l) => l.iter().find(|(u, _)| u == url).map_or(0, |(_, ms)| *ms),
            None if self.native => self.duration_ms,
            None => 0,
        }
    }

    /// What the song the native engine plays is called; never another song's name. By URL where
    /// the page says it so. An older page names only the song it is at: that holds until the
    /// engine goes on by itself and the page, asleep, hasn't followed.
    fn native_song(&self, n: &NativePlayback) -> Song {
        let behind = n.went_on.is_some_and(|to| self.advanced.is_none_or(|at| at < to));
        let said = match &self.songs {
            Some(songs) if !n.url.is_empty() => {
                songs.iter().find(|(u, _)| *u == n.url).map(|(_, s)| s.clone())
            }
            None if behind => None,
            _ => Some(Song {
                title: self.title.clone(),
                artist: self.artist.clone(),
                album: self.album.clone(),
                art: self.art.clone(),
            }),
        };
        said.unwrap_or_else(|| Song {
            title: UNKNOWN_SONG.into(),
            ..Song::default()
        })
    }

    /// Keep what `before` said of `url`, the song the engine still plays, when the page speaks
    /// only of the songs it is at now: another one was tapped, and the old one sounds until the
    /// new one does.
    pub fn keep_song(&mut self, before: &PagePlayer, url: &str) {
        keep(&mut self.songs, &before.songs, url);
        keep(&mut self.lengths, &before.lengths, url);
    }

    pub fn playing(&self) -> bool {
        !self.paused && !self.title.is_empty()
    }
}

/// `before`'s entry for `url`, when `now` has none.
fn keep<T: Clone>(now: &mut Option<Vec<(String, T)>>, before: &Option<Vec<(String, T)>>, url: &str) {
    let (Some(now), Some(before)) = (now, before) else {
        return;
    };
    if !now.iter().any(|(u, _)| u == url) {
        now.extend(before.iter().find(|(u, _)| u == url).cloned());
    }
}

/// The WebView player as the session ("This phone").
pub fn session_for_page(p: &PagePlayer, zone_name: &str) -> Session {
    let has = |h: &str| p.handlers.iter().any(|x| x == h);
    let state = if p.title.is_empty() {
        "stopped"
    } else if p.paused {
        "paused"
    } else {
        "playing"
    };
    Session {
        active: !p.title.is_empty(),
        zone: BROWSER.into(),
        zone_name: zone_name.into(),
        title: p.title.clone(),
        artist: p.artist.clone(),
        album: p.album.clone(),
        duration_ms: p.duration_ms,
        position_ms: p.position_ms,
        state,
        speed: if state == "playing" { 1.0 } else { 0.0 },
        can_prev: has("previoustrack"),
        can_next: has("nexttrack"),
        can_seek: has("seekto") && p.duration_ms > 0,
        volume: SessionVolume::Local,
        art: p.art.clone(),
    }
}

/// Native timing is authoritative even when the DOM audio element remains paused, or the
/// WebView is suspended. Next/previous handlers still belong to the page's queue, and the names
/// come from the page too, by the URL that plays.
#[derive(Debug, Clone, Default)]
pub struct NativePlayback {
    pub url: String,
    pub playing: bool,
    pub opening: bool,
    pub retrying: bool,
    pub position_ms: u64,
    pub duration_ms: u64,
    /// The engine's count of songs it went on to by itself.
    pub advanced: u64,
    /// That count as the engine came to `url`, when it went on to it by itself: the page may not
    /// know yet. `None` for a song the page opened.
    pub went_on: Option<u64>,
}

impl NativePlayback {
    /// This state as it follows `before`: how the engine came to the song it is at.
    pub fn after(mut self, before: Option<&NativePlayback>) -> Self {
        self.went_on = before.and_then(|b| {
            if b.url == self.url {
                b.went_on
            } else {
                (self.advanced > b.advanced).then_some(self.advanced)
            }
        });
        self
    }
}

pub fn session_for_native(p: &PagePlayer, n: &NativePlayback, volume: &Value) -> Session {
    let mut page = p.clone();
    let song = p.native_song(n);
    (page.title, page.artist, page.album, page.art) = (song.title, song.artist, song.album, song.art);
    page.paused = !n.playing;
    page.position_ms = n.position_ms;
    // (a stream that doesn't say its length, as TIDAL's: the page knows the song's)
    page.duration_ms = match n.duration_ms {
        0 => p.native_length(&n.url),
        ms => ms,
    };
    let mut s = session_for_page(&page, "This phone");
    // While native audio plays or opens a new song, keep Android's MediaSession active
    // (STATE_BUFFERING counts as active in AOSP PlaybackState.isActive()) so FGS stays linked.
    if n.opening && !n.playing {
        s.active = true;
        s.state = "buffering";
        s.speed = 0.0;
    } else if n.playing && !s.active {
        s.active = true;
        s.state = "playing";
        s.speed = 1.0;
    }
    s.can_seek = s.active && page.duration_ms > 0;
    s.volume = match volume.get("kind").and_then(Value::as_str) {
        Some("percent") => SessionVolume::Local,
        Some("db") => Scale::from_caps(volume)
            .and_then(|scale| {
                let level = serde_json::json!({"db": volume.get("value")?});
                Some(SessionVolume::Remote {
                    max: scale.steps(),
                    current: scale.step_of(&level)?,
                })
            })
            .unwrap_or(SessionVolume::Fixed),
        _ => SessionVolume::Fixed,
    };
    s
}

/// Reset both page and native session snapshots when a real document load starts.
pub fn page_started(page: &mut PagePlayer, native: &mut Option<NativePlayback>) {
    *page = PagePlayer::default();
    *native = None;
}

/// One read-back shape for the native slider and session; no volume means no slider.
pub fn phone_volume_value(kind: Option<pm_model::VolumeKind>, level: Option<pm_model::ZoneVolume>) -> Value {
    use pm_model::{VolumeKind, VolumeLevel};
    let (kind, min, max, step, value) = match kind {
        Some(VolumeKind::Percent) => (
            "percent",
            0.0,
            100.0,
            1.0,
            level.and_then(|v| match v.level {
                VolumeLevel::Percent(p) => Some(f32::from(p)),
                _ => None,
            }),
        ),
        Some(VolumeKind::Db { min, max, step }) => (
            "db",
            min,
            max,
            step,
            level.and_then(|v| match v.level {
                VolumeLevel::Db(db) => Some(db),
                _ => None,
            }),
        ),
        _ => return Value::Null,
    };
    serde_json::json!({"kind":kind, "min":min, "max":max, "step":step, "value":value, "muted":level.is_some_and(|v|v.muted)})
}

/// A button of the session (the notification, the lock screen, a headset).
#[derive(Debug, Clone, PartialEq)]
pub enum Command {
    Play,
    Pause,
    Toggle,
    Next,
    Previous,
    Stop,
    Seek(u64),
    /// The system's volume panel: to step `n`.
    VolumeTo(u32),
    /// A volume key: one step up or down.
    VolumeBy(i32),
    /// Android's mute keys on a zone with its own volume: mute, unmute, or toggle (`None`).
    Mute(Option<bool>),
}

impl Command {
    /// The node's `POST /v1/zones/{id}/transport` body; `None` for a volume.
    pub fn transport(&self) -> Option<Value> {
        let a = match self {
            Command::Play => "play",
            Command::Pause => "pause",
            Command::Toggle => "toggle",
            Command::Next => "next",
            Command::Previous => "previous",
            Command::Stop => "stop",
            Command::Seek(ms) => return Some(serde_json::json!({"action": "seek", "position_ms": ms})),
            Command::VolumeTo(_) | Command::VolumeBy(_) | Command::Mute(_) => return None,
        };
        Some(serde_json::json!({ "action": a }))
    }

    /// The page's Media Session action for it (the WebView player), with the seek time in seconds.
    pub fn page_action(&self) -> Option<(&'static str, Option<f64>)> {
        Some(match self {
            Command::Play => ("play", None),
            Command::Pause => ("pause", None),
            Command::Next => ("nexttrack", None),
            Command::Previous => ("previoustrack", None),
            Command::Stop => ("pause", None),
            Command::Seek(ms) => ("seekto", Some(*ms as f64 / 1000.0)),
            Command::Toggle | Command::VolumeTo(_) | Command::VolumeBy(_) | Command::Mute(_) => return None,
        })
    }
}

/// Android's audio focus changes (`AudioManager.AUDIOFOCUS_*`).
pub const FOCUS_GAIN: i64 = 1;
pub const FOCUS_LOSS: i64 = -1;
pub const FOCUS_LOSS_TRANSIENT: i64 = -2;
pub const FOCUS_LOSS_TRANSIENT_CAN_DUCK: i64 = -3;

/// What the app's side sends (one JSON object per `MediaControl.next`).
#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Command(Command),
    /// A message from a page, with the origin Android says it came from (main frame only).
    Page {
        origin: String,
        data: String,
    },
    Focus(i64),
    /// Headphones unplugged, a Bluetooth sink gone: Android's "becoming noisy".
    Noisy,
    /// Android's media volume or its route changed (`VOLUME_CHANGED_ACTION`, a device callback).
    MediaVolume,
    /// The app is on screen again.
    Resumed,
    /// The player service ended with the app out of sight (`PlayerService.kt`): Android may stop
    /// the app any moment now, and what its controls show then stays as it is.
    Asleep,
}

pub fn parse_event(s: &str) -> Option<Event> {
    if s.is_empty() || s.len() > PAGE_MAX + 4096 {
        return None;
    }
    let v: Value = serde_json::from_str(s).ok()?;
    Some(match v.get("k")?.as_str()? {
        "cmd" => Event::Command(match v.get("a")?.as_str()? {
            "play" => Command::Play,
            "pause" => Command::Pause,
            "toggle" => Command::Toggle,
            "next" => Command::Next,
            "previous" => Command::Previous,
            "stop" => Command::Stop,
            "seek" => Command::Seek(ms(v.get("ms"))?),
            "volume_to" => Command::VolumeTo(u32::try_from(v.get("v")?.as_u64()?).ok()?),
            // Only a step up or down: Android's mute codes (±100, 101) come as `mute`
            "volume_by" => match v.get("d")?.as_i64()? {
                1 => Command::VolumeBy(1),
                -1 => Command::VolumeBy(-1),
                _ => return None,
            },
            "mute" => Command::Mute(match v.get("m") {
                Some(Value::Bool(b)) => Some(*b),
                _ => None,
            }),
            _ => return None,
        }),
        "page" => {
            let data = v.get("data")?.as_str()?;
            if data.len() > PAGE_MAX {
                return None;
            }
            Event::Page {
                origin: v.get("origin")?.as_str()?.to_string(),
                data: data.to_string(),
            }
        }
        "focus" => Event::Focus(v.get("change")?.as_i64()?),
        "noisy" => Event::Noisy,
        "media_volume" => Event::MediaVolume,
        "resumed" => Event::Resumed,
        "asleep" => Event::Asleep,
        _ => return None,
    })
}

/// Short Android gesture haptics (`View.performHapticFeedback`), only for the three
/// gesture-takehold moments requested from the page.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HapticKind {
    Threshold,
    LongPress,
    DragStart,
}

impl HapticKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Threshold => "threshold",
            Self::LongPress => "long_press",
            Self::DragStart => "drag_start",
        }
    }
}

/// What a page may say (`window.OdeionAndroid`, set up by the app's init script).
#[derive(Debug, Clone, PartialEq)]
pub enum PageMsg {
    /// `OdeionAndroid.controlling(zoneId)`: the zone the page shows and controls.
    Controlling(String),
    /// `OdeionAndroid.setMediaVolume(percent)`: the WebView player's slider.
    SetMediaVolume(u8),
    /// The native player's actual output volume: STREAM_MUSIC or the DAC feature unit.
    SetPhoneVolume(pm_model::Volume),
    /// `OdeionAndroid.haptic(kind)`: short gesture feedback through Android's `performHapticFeedback`.
    Haptic(HapticKind),
    /// The page's Media Session API, mirrored (the WebView player).
    Player(Box<PagePlayer>),
}

/// An `http(s)` address of at most 2 kB, or nothing.
fn web_url(v: Option<&Value>) -> Option<String> {
    let s = v?.as_str()?;
    (s.len() <= 2048 && (s.starts_with("https://") || s.starts_with("http://") || s.starts_with('/')))
        .then(|| s.to_string())
}

/// A page's message, when it is one of the allowed kinds and within bounds.
pub fn parse_page(data: &str) -> Option<PageMsg> {
    if data.len() > PAGE_MAX {
        return None;
    }
    let v: Value = serde_json::from_str(data).ok()?;
    match v.get("t")?.as_str()? {
        "controlling" => {
            let z = v.get("zone")?.as_str()?;
            (z.len() <= ZONE_MAX && !z.chars().any(char::is_control)).then(|| PageMsg::Controlling(z.into()))
        }
        "haptic" => match v.get("kind")?.as_str()? {
            "threshold" => Some(PageMsg::Haptic(HapticKind::Threshold)),
            "long_press" => Some(PageMsg::Haptic(HapticKind::LongPress)),
            "drag_start" => Some(PageMsg::Haptic(HapticKind::DragStart)),
            _ => None,
        },
        "volume" => {
            if v.get("native").and_then(Value::as_bool) == Some(true) {
                use pm_model::Volume;
                let value = if let Some(m) = v.get("mute").and_then(Value::as_bool) {
                    Volume::Mute(m)
                } else if let Some(db) = v.get("db").and_then(Value::as_f64) {
                    if !db.is_finite() || !(-200.0..=60.0).contains(&db) {
                        return None;
                    }
                    Volume::Db(db as f32)
                } else {
                    let p = v.get("percent")?.as_f64()?;
                    if !p.is_finite() {
                        return None;
                    }
                    Volume::Percent(p.round().clamp(0.0, 100.0) as u8)
                };
                return Some(PageMsg::SetPhoneVolume(value));
            }
            let p = v.get("percent")?.as_f64()?;
            p.is_finite()
                .then(|| PageMsg::SetMediaVolume(p.round().clamp(0.0, 100.0) as u8))
        }
        "session" => {
            let meta = v.get("meta").filter(|m| m.is_object());
            let art = meta
                .and_then(|m| m.get("artwork"))
                .and_then(Value::as_array)
                .and_then(|a| a.iter().find_map(|x| web_url(Some(x))));
            let ms = |v: Option<&Value>| {
                v.and_then(Value::as_f64)
                    .filter(|x| x.is_finite() && *x >= 0.0)
                    .map_or(0, |x| (x * 1000.0) as u64)
            };
            let secs = |k: &str| ms(v.get(k));
            let lengths = v.get("lengths").and_then(Value::as_object).map(|l| {
                l.iter()
                    .filter(|(url, _)| url.len() <= 4096)
                    .take(4)
                    .map(|(url, s)| (url.clone(), ms(Some(s))))
                    .collect()
            });
            let song = |s: &Value| Song {
                title: text(s.get("title")),
                artist: text(s.get("artist")),
                album: text(s.get("album")),
                art: web_url(s.get("art")),
            };
            let songs = v.get("songs").and_then(Value::as_object).map(|l| {
                l.iter()
                    .filter(|(url, _)| url.len() <= 4096)
                    .take(4)
                    .map(|(url, s)| (url.clone(), song(s)))
                    .collect()
            });
            let handlers = v
                .get("handlers")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .filter(|h| h.len() <= 32)
                        .take(16)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            Some(PageMsg::Player(Box::new(PagePlayer {
                title: text(meta.and_then(|m| m.get("title"))),
                artist: text(meta.and_then(|m| m.get("artist"))),
                album: text(meta.and_then(|m| m.get("album"))),
                art,
                state: text(v.get("state")).chars().take(16).collect(),
                position_ms: secs("pos"),
                duration_ms: secs("dur"),
                paused: v.get("paused").and_then(Value::as_bool).unwrap_or(true),
                native: v.get("native").and_then(Value::as_bool).unwrap_or(false),
                lengths,
                songs,
                advanced: v.get("advanced").and_then(Value::as_u64),
                handlers,
            })))
        }
        _ => None,
    }
}

/// Whether a page message may be taken: from the node's page or the offline page (exactly their
/// origins), never another site's (Android hands over the main frame's origin only).
pub fn page_allowed(origin: &str, allowed: &[String]) -> bool {
    !origin.is_empty()
        && allowed
            .iter()
            .any(|a| !a.is_empty() && a == origin.trim_end_matches('/'))
}

/// The largest cover the app takes (the length header or, without one, the bytes read so far).
pub const ART_MAX: u64 = 2 * 1024 * 1024;
/// The most redirects one cover may take.
const ART_HOPS: usize = 5;

/// The cover's address as the app fetches it: the node's own (relative, or at its origin) with the
/// app's token; another site's only where [`off_node_art_allowed`] lets it, without the token.
/// `None`: not fetched.
pub fn art_request(art: &str, base: &str) -> Option<(String, bool)> {
    let base = base.trim_end_matches('/');
    if art.starts_with('/') && !art.starts_with("//") {
        return Some((format!("{base}{art}"), true));
    }
    let u = url::Url::parse(art).ok()?;
    let node = url::Url::parse(base).ok()?;
    if u.origin() == node.origin() {
        return Some((art.to_string(), true));
    }
    off_node_art_allowed(&u).then(|| (art.to_string(), false))
}

/// Whether a cover may come from `u` when it is not the node's: over https only, without user
/// info, and never from an address of the phone's own networks (loopback, private, link-local,
/// shared/CGNAT and the like). A name is fetched only from a server whose certificate holds it.
pub fn off_node_art_allowed(u: &url::Url) -> bool {
    if u.scheme() != "https" || !u.username().is_empty() || u.password().is_some() {
        return false;
    }
    match u.host() {
        Some(url::Host::Domain(d)) => {
            let d = d.trim_end_matches('.').to_ascii_lowercase();
            !d.is_empty() && d != "localhost" && !d.ends_with(".localhost")
        }
        Some(url::Host::Ipv4(a)) => public_v4(a),
        Some(url::Host::Ipv6(a)) => public_v6(a),
        None => false,
    }
}

fn public_v4(a: std::net::Ipv4Addr) -> bool {
    let [first, second, third, _] = a.octets();
    !(first == 0
        || a.is_loopback()
        || a.is_private()
        || a.is_link_local()
        || (first == 100 && second & 0xc0 == 64)
        || (first == 198 && second & 0xfe == 18)
        || (first, second, third) == (192, 0, 0)
        || a.is_documentation()
        || a.is_multicast()
        || first >= 240)
}

fn public_v6(a: std::net::Ipv6Addr) -> bool {
    if let Some(v4) = a.to_ipv4_mapped() {
        return public_v4(v4);
    }
    let s = a.segments();
    if s[..6] == [0x64, 0xff9b, 0, 0, 0, 0] {
        // NAT64: the IPv4 address it stands for
        return public_v4(std::net::Ipv4Addr::from(
            (u32::from(s[6]) << 16) | u32::from(s[7]),
        ));
    }
    // `::/96` (unspecified, loopback and the old IPv4-compatible form), unique local, link-local,
    // site-local and local-use NAT64
    !(s[..6] == [0; 6]
        || a.is_multicast()
        || s[0] & 0xfe00 == 0xfc00
        || s[0] & 0xffc0 == 0xfe80
        || s[0] & 0xffc0 == 0xfec0
        || s[..3] == [0x64, 0xff9b, 1])
}

/// Where one more redirect of a cover fetch may go: `Some(true)` within the node while the fetch
/// has not left it (`at_node`; the token goes with it), `Some(false)` to another site where
/// [`off_node_art_allowed`] lets it (without the token), `None` nowhere: the fetch ends. Once a
/// fetch has left the node it never comes back to it with the token.
pub fn art_hop(at_node: bool, next: &url::Url, base: &str) -> Option<bool> {
    hop(at_node, next, base, off_node_art_allowed)
}

/// [`art_hop`] with the rule for another site's address (tests stand a local server in for one).
fn hop(at_node: bool, next: &url::Url, base: &str, elsewhere: fn(&url::Url) -> bool) -> Option<bool> {
    let node = url::Url::parse(base.trim_end_matches('/')).ok()?;
    if at_node && next.origin() == node.origin() {
        return Some(true);
    }
    elsewhere(next).then_some(false)
}

/// The client covers are fetched with. It follows no redirect itself: [`fetch_art`] does, one by
/// one, so that each is checked and the token is sent only while the fetch is at the node.
pub fn art_client() -> Option<reqwest::Client> {
    reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(4))
        .timeout(std::time::Duration::from_secs(8))
        .user_agent(concat!("pubky-music-desktop/", env!("CARGO_PKG_VERSION")))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()
}

/// The cover at `art` (the queue item's art: a node path or an address), at most [`ART_MAX`]
/// bytes, within [`ART_WAIT`] in all. Redirects are followed here (at most [`ART_HOPS`]), each
/// checked with [`art_hop`]. `None`: not fetched, refused, or not the cover.
pub async fn fetch_art(art: &str, base: &str, token: &str) -> Option<Vec<u8>> {
    tokio::time::timeout(ART_WAIT, fetch_art_now(art, base, token, off_node_art_allowed))
        .await
        .ok()
        .flatten()
}

/// The longest one cover fetch takes, its redirects and body included.
const ART_WAIT: std::time::Duration = std::time::Duration::from_secs(10);

async fn fetch_art_now(
    art: &str,
    base: &str,
    token: &str,
    elsewhere: fn(&url::Url) -> bool,
) -> Option<Vec<u8>> {
    let (first, mut at_node) = art_request(art, base)?;
    let client = art_client()?;
    let mut url = url::Url::parse(&first).ok()?;
    let mut hops = 0;
    let mut resp = loop {
        let mut req = client.get(url.clone());
        if at_node {
            req = req.bearer_auth(token);
        }
        let resp = req.send().await.ok()?;
        if !resp.status().is_redirection() {
            break resp;
        }
        hops += 1;
        if hops > ART_HOPS {
            return None;
        }
        let location = resp.headers().get(reqwest::header::LOCATION)?.to_str().ok()?;
        let next = url.join(location).ok()?;
        at_node = hop(at_node, &next, base, elsewhere)?;
        url = next;
    };
    if !resp.status().is_success() || resp.content_length().is_some_and(|n| n > ART_MAX) {
        return None;
    }
    // Read up to the cap, whatever the length header says (or without one)
    let mut b = Vec::new();
    while let Some(chunk) = resp.chunk().await.ok()? {
        if (b.len() + chunk.len()) as u64 > ART_MAX {
            return None;
        }
        b.extend_from_slice(&chunk);
    }
    Some(b)
}

/// What one audio focus change does to the phone's own players. `ducks`: Android lowers this
/// player itself (shared playback); bit-perfect and Exclusive USB can't be lowered, so they pause.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FocusAction {
    /// Pause, and play again when the focus comes back (a call, a navigation prompt).
    PauseForNow,
    /// Pause for good (another app plays now).
    Pause,
    /// Play again, if it was paused for now.
    Resume,
    Nothing,
}

pub fn focus_action(change: i64, ducks: bool) -> FocusAction {
    match change {
        FOCUS_GAIN => FocusAction::Resume,
        FOCUS_LOSS => FocusAction::Pause,
        FOCUS_LOSS_TRANSIENT => FocusAction::PauseForNow,
        FOCUS_LOSS_TRANSIENT_CAN_DUCK if ducks => FocusAction::Nothing,
        FOCUS_LOSS_TRANSIENT_CAN_DUCK => FocusAction::PauseForNow,
        _ => FocusAction::Nothing,
    }
}

pub fn focus_action_held(change: i64, held: (bool, bool)) -> FocusAction {
    if !held.0 && change == FOCUS_LOSS_TRANSIENT_CAN_DUCK {
        return FocusAction::Nothing;
    }
    focus_action(change, held.1)
}

/// Whether Android may lower the phone's audio itself: only when no DAC is attached or all
/// modes the DAC allows are `Shared` (`BitPerfect` and `Exclusive` cannot be lowered by Android).
pub fn ducks_for_modes(modes: Option<&[pm_app_player::DeviceMode]>) -> bool {
    modes.is_none_or(|m| {
        !m.iter().any(|mode| {
            matches!(
                mode,
                pm_app_player::DeviceMode::BitPerfect | pm_app_player::DeviceMode::Exclusive
            )
        })
    })
}

/// Whether a zone paused for a call/prompt stays queued to resume when focus comes back.
pub fn keep_paused_for_now(zone: Option<&Value>, ours: Option<u64>) -> bool {
    let Some(z) = zone else {
        return false;
    };
    let Some(n) = ours else {
        return true;
    };
    let transport = z.get("transport").and_then(Value::as_str);
    let acked = z.get("acked").and_then(Value::as_u64).unwrap_or(0);
    if acked < n {
        return transport != Some("stopped");
    }
    transport == Some("paused") && acked <= n
}

/// Decide the next `(want, ducks)` focus state while keeping an already-held focus request stable
/// across ducking changes (a new ducking value takes effect on the next fresh request).
pub fn next_focus(
    held: (bool, bool),
    native: Option<&NativePlayback>,
    focus_pending: bool,
    phone_zone_playing: bool,
    paused_for_now: bool,
    modes: Option<&[pm_app_player::DeviceMode]>,
) -> (bool, bool) {
    let want = native.is_some_and(|n| n.playing || n.opening || n.retrying)
        || focus_pending
        || phone_zone_playing
        || paused_for_now;
    if !want {
        return (false, false);
    }
    if held.0 {
        return held;
    }
    (true, ducks_for_modes(modes))
}

/// The page's script for the app's side of the bridge, run before every page (the app's init
/// script, on Android only): `window.OdeionAndroid` with exactly `controlling(zoneId)`,
/// `setMediaVolume(value, kind?)`, and `haptic(kind)`, over the app's message port
/// (`OdeionAndroidPort`, which Android puts in the main frame of the node's page); and the page's
/// own Media Session API mirrored to the app (metadata, state, which actions it handles, the
/// `<audio>` element's play, pause, seek and duration, or native engine timing, with the lengths
/// the page gives for streams that don't say their own: `setPositionState`'s `lengths`, seconds by
/// URL, of this song and the next, and its `songs`, their names and covers by URL, sent at once
/// since a page out of sight may get no timer any more; for a page without `songs`, `advanced`:
/// how often the engine had gone on by itself when the page set the metadata), as Chrome does for
/// a site. The app's buttons come back as
/// `pmdesktop:media` and call the page's own action handlers. Nothing else crosses. Android's
/// WebView has no Media Session API (`navigator.mediaSession` and `MediaMetadata` are missing):
/// there the script puts in a stand-in that only keeps what the page sets, so the page's calls
/// reach the app all the same (in the page's own frame only: the app takes the main frame's
/// messages, and an embedded player in a frame keeps seeing no API, as before).
pub const BRIDGE_JS: &str = r#"(function(){if(window.OdeionAndroid)return;var post=function(m){try{var p=window.OdeionAndroidPort;if(p)p.postMessage(JSON.stringify(m));}catch(e){}};window.OdeionAndroid=Object.freeze({controlling:function(z){post({t:'controlling',zone:String(z==null?'':z)});},setMediaVolume:function(p,k){var m={t:'volume'};if(k){m.native=true;m[k]=k==='mute'?!!p:Number(p);}else m.percent=Number(p);post(m);},haptic:function(k){post({t:'haptic',kind:String(k==null?'':k)});}});var ms=navigator.mediaSession,md,sd,sa;if(ms){var P=typeof MediaSession==='function'?MediaSession.prototype:Object.getPrototypeOf(ms);md=Object.getOwnPropertyDescriptor(P,'metadata');sd=Object.getOwnPropertyDescriptor(P,'playbackState');sa=P.setActionHandler;}else{if(window.top!==window)return;var m0=null,s0='none',no=function(){};ms={setPositionState:no,setMicrophoneActive:no,setCameraActive:no};md={get:function(){return m0;},set:function(m){m0=m;}};sd={get:function(){return s0;},set:function(s){s0=String(s);}};sa=function(){};if(typeof window.MediaMetadata!=='function')window.MediaMetadata=function(o){o=o||{};this.title=String(o.title||'');this.artist=String(o.artist||'');this.album=String(o.album||'');this.artwork=Array.isArray(o.artwork)?o.artwork.slice():[];};try{Object.defineProperty(navigator,'mediaSession',{configurable:true,value:ms});}catch(e){return;}}var meta=null,st='none',hs={},timer=null,ns=null,pd=0,pl=null,sg=null,adv=null,at=null;var audio=function(){return document.querySelector('audio#browser')||document.querySelector('audio');};var send=function(){timer=null;var a=audio();post({t:'session',meta:meta,native:!!ns,state:ns?(ns.transport==='playing'?'playing':'paused'):st,pos:ns?ns.position_ms/1000:(a?a.currentTime:0),lengths:pl,songs:sg,advanced:at,dur:ns?(ns.duration_ms/1000||(pl?pl[ns.url]||0:pd)):(a&&isFinite(a.duration)?a.duration:0),paused:ns?ns.transport!=='playing':(a?a.paused:true),handlers:Object.keys(hs)});};var soon=function(){if(!timer)timer=setTimeout(send,50);};try{if(md&&md.set)Object.defineProperty(ms,'metadata',{configurable:true,get:function(){return md.get.call(ms);},set:function(m){md.set.call(ms,m);meta=m?{title:m.title||'',artist:m.artist||'',album:m.album||'',artwork:(m.artwork||[]).map(function(x){return x&&x.src;})}:null;at=adv;soon();}});if(sd&&sd.set)Object.defineProperty(ms,'playbackState',{configurable:true,get:function(){return sd.get.call(ms);},set:function(s){sd.set.call(ms,s);st=String(s);soon();}});var sp=ms.setPositionState;ms.setPositionState=function(o){if(sp)sp.call(ms,o);pl=o&&o.lengths||null;sg=o&&o.songs||null;pd=o&&o.duration>0&&isFinite(o.duration)?o.duration:0;if(sg)send();else soon();};if(sa)ms.setActionHandler=function(a,f){sa.call(ms,a,f);if(f)hs[a]=f;else delete hs[a];soon();};}catch(e){}['play','pause','seeked','durationchange','ended','emptied'].forEach(function(n){document.addEventListener(n,function(e){if(e.target&&e.target.tagName==='AUDIO')soon();},true);});window.addEventListener('pmdesktop:native',function(e){var n=e.detail;ns=n&&n.url&&!n.refused?n:null;if(n&&n.advanced>=0){adv=n.advanced;if(at==null)at=adv;}soon();});window.addEventListener('pmdesktop:media',function(e){var d=e.detail||{},h=hs[d.action];if(h)try{h(d.seekTime!=null?{action:d.action,seekTime:d.seekTime}:{action:d.action});}catch(_){}});})();"#;

/// `{base}/v1/zones/{id}/{what}`, the id as one path segment.
pub fn zone_url(base: &str, id: &str, what: &str) -> Option<String> {
    let mut u = url::Url::parse(base.trim_end_matches('/')).ok()?;
    u.path_segments_mut()
        .ok()?
        .pop_if_empty()
        .extend(["v1", "zones", id, what]);
    Some(u.to_string())
}

/// The page's script that says Android's media volume now.
pub fn media_volume_script(p: u8) -> String {
    format!("(function(p){{if(!window.pmDesktop)return;window.pmDesktop.mediaVolume=p;window.dispatchEvent(new Event('pmdesktop:mediavolume'));}})({p});")
}

/// The page's script for one of its own player's Media Session actions.
pub fn page_action_script(action: &str, seek: Option<f64>) -> String {
    let detail = match seek {
        Some(t) if t.is_finite() => serde_json::json!({ "action": action, "seekTime": t }),
        _ => serde_json::json!({ "action": action }),
    };
    format!("window.dispatchEvent(new CustomEvent('pmdesktop:media',{{detail:{detail}}}));")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn native_timing_overrides_paused_dom_audio_in_the_single_session() {
        let p = PagePlayer {
            title: "Native song".into(),
            paused: true,
            handlers: vec!["nexttrack".into(), "previoustrack".into(), "seekto".into()],
            ..Default::default()
        };
        let n = NativePlayback {
            url: "/a".into(),
            playing: true,
            opening: false,
            retrying: false,
            position_ms: 42_000,
            duration_ms: 180_000,
            ..Default::default()
        };
        let volume = phone_volume_value(
            Some(pm_model::VolumeKind::Db {
                min: -60.0,
                max: 0.0,
                step: 1.0,
            }),
            Some(pm_model::ZoneVolume {
                level: pm_model::VolumeLevel::Db(-24.0),
                muted: false,
            }),
        );
        let s = session_for_native(&p, &n, &volume);
        assert_eq!(
            (s.state, s.position_ms, s.duration_ms, s.speed),
            ("playing", 42_000, 180_000, 1.0)
        );
        assert!(s.active && s.can_next && s.can_prev && s.can_seek);
        assert_eq!(s.volume, SessionVolume::Remote { max: 60, current: 36 });
        // A stream that doesn't say its length (TIDAL's) has the one the page knows, if any: from an
        // older page the one it last said
        let unsaid = |url: &str| NativePlayback {
            url: url.into(),
            duration_ms: 0,
            ..n.clone()
        };
        for (length, native, want) in [(200_000, true, 200_000), (0, true, 0), (200_000, false, 0)] {
            let page = PagePlayer {
                duration_ms: length,
                native,
                ..p.clone()
            };
            let s = session_for_native(&page, &unsaid("/a"), &Value::Null);
            assert_eq!((s.duration_ms, s.can_seek), (want, want > 0));
        }
        // By URL otherwise: the next song's once the engine is on it, also while the page sleeps and
        // its last word is of the song before; a station has none, whatever played before it
        let Some(PageMsg::Player(page)) = parse_page(
            r#"{"t":"session","meta":{"title":"A"},"native":true,"dur":200,"lengths":{"/a":200,"/b":180.5},"handlers":["seekto"]}"#,
        ) else {
            panic!("a session message");
        };
        for (url, want) in [("/a", 200_000), ("/b", 180_500), ("/radio", 0)] {
            let s = session_for_native(&page, &unsaid(url), &Value::Null);
            assert_eq!((s.duration_ms, s.can_seek), (want, want > 0), "{url}");
        }
        let said = session_for_native(&page, &n, &Value::Null);
        assert_eq!(said.duration_ms, 180_000, "the stream's own comes first");
        let stopped = NativePlayback {
            playing: false,
            ..n.clone()
        };
        let paused = session_for_native(&p, &stopped, &Value::Null);
        assert_eq!(
            (paused.state, paused.speed, paused.position_ms),
            ("paused", 0.0, 42_000)
        );
        assert_eq!(paused.volume, SessionVolume::Fixed);
        assert_eq!(phone_volume_value(None, None), Value::Null);
        assert_eq!(
            parse_page(r#"{"t":"volume","native":true,"db":-24}"#),
            Some(PageMsg::SetPhoneVolume(pm_model::Volume::Db(-24.0)))
        );
        assert_eq!(
            parse_page(r#"{"t":"volume","native":true,"mute":true}"#),
            Some(PageMsg::SetPhoneVolume(pm_model::Volume::Mute(true)))
        );
        assert_eq!(parse_page(r#"{"t":"volume","native":true,"db":1e99}"#), None);
    }

    /// Two questions under way at once, answered the wrong way round.
    #[test]
    fn a_late_answer_never_replaces_newer_volume_scales() {
        let answer = |max| {
            let scale = Scale::Db {
                min: -80.0,
                max,
                step: 0.5,
            };
            std::collections::HashMap::from([("dac".to_string(), scale)])
        };
        let max = |s: &Scales| match s.get("dac") {
            Some(Scale::Db { max, .. }) => Some(*max),
            _ => None,
        };
        let mut s = Scales::default();
        let (first, second) = (s.ask(), s.ask());
        s.put(second, answer(-20.0));
        s.put(first, answer(0.0));
        assert_eq!(max(&s), Some(-20.0));
        let before = s.ask();
        s.clear();
        s.put(before, answer(0.0));
        assert_eq!(max(&s), None, "the node before this one");
        let now = s.ask();
        s.put(now, answer(-10.0));
        assert_eq!(max(&s), Some(-10.0));
    }

    fn said(page: &str) -> PagePlayer {
        match parse_page(page) {
            Some(PageMsg::Player(p)) => *p,
            other => panic!("a session message: {other:?}"),
        }
    }

    fn sounding(url: &str, advanced: u64) -> NativePlayback {
        NativePlayback {
            url: url.into(),
            playing: true,
            advanced,
            ..Default::default()
        }
    }

    fn shown(p: &PagePlayer, n: &NativePlayback) -> (String, String, String, Option<String>, u64) {
        let s = session_for_native(p, n, &Value::Null);
        assert!(s.active && s.state == "playing", "{s:?}");
        (s.title, s.artist, s.album, s.art, s.duration_ms)
    }

    /// The engine goes on to the song handed ahead while the page sleeps (out of sight) and its
    /// last word is of the song before.
    #[test]
    fn the_song_that_plays_has_its_own_name_while_the_page_sleeps() {
        let page = said(
            r#"{"t":"session","meta":{"title":"A","artist":"Ann","artwork":["/a.jpg"]},"native":true,"dur":200,"advanced":3,
                "lengths":{"/a":200,"/b":180},"handlers":["nexttrack"],
                "songs":{"/a":{"title":"A","artist":"Ann","album":"One","art":"/a.jpg"},"/b":{"title":"B","artist":"Ben","album":"Two","art":"/b.jpg"}}}"#,
        );
        let a = sounding("/a", 3).after(None);
        let b = sounding("/b", 4).after(Some(&a));
        let of = |t: &str, r: &str, l: &str, c: &str, ms| (t.into(), r.into(), l.into(), Some(c.into()), ms);
        assert_eq!(shown(&page, &a), of("A", "Ann", "One", "/a.jpg", 200_000));
        assert_eq!(shown(&page, &b), of("B", "Ben", "Two", "/b.jpg", 180_000));
        // One the page never named is not called by another's name, and has no cover of another's
        let c = sounding("/c", 5).after(Some(&b));
        assert_eq!(
            shown(&page, &c),
            (UNKNOWN_SONG.into(), String::new(), String::new(), None, 0)
        );
        // Another song tapped: the page speaks of that one while the old one still sounds
        let tap = r#"{"t":"session","meta":{"title":"D"},"native":true,"dur":0,"lengths":{"/d":60},"songs":{"/d":{"title":"D"}}}"#;
        let mut tapped = said(tap);
        tapped.keep_song(&page, "/b");
        assert_eq!(shown(&tapped, &b), of("B", "Ben", "Two", "/b.jpg", 180_000));
        assert_eq!(shown(&tapped, &sounding("/d", 4).after(Some(&b))).0, "D");
    }

    /// A page from before `songs` names only the song it is at.
    #[test]
    fn an_older_pages_name_stays_with_its_song() {
        let page = |title: &str, advanced: &str| {
            said(&format!(
                r#"{{"t":"session","meta":{{"title":"{title}"}},"native":true,"dur":200,"lengths":{{"/a":200,"/b":180}},"advanced":{advanced}}}"#
            ))
        };
        let a = sounding("/a", 3).after(None);
        assert_eq!(shown(&page("A", "3"), &a).0, "A");
        // The engine went on, the page sleeps; then it wakes and says the new name
        let b = sounding("/b", 4).after(Some(&a));
        let on = sounding("/b", 4).after(Some(&b));
        for n in [&b, &on] {
            assert_eq!(shown(&page("A", "3"), n).0, UNKNOWN_SONG);
            assert_eq!(shown(&page("B", "4"), n).0, "B");
        }
        // A song the page opened itself is the one it names, however often the engine went on
        // before; so is the same one again (repeat one)
        let opened = sounding("/c", 4).after(Some(&b));
        assert_eq!(shown(&page("C", "3"), &opened).0, "C");
        let again = sounding("/a", 4).after(Some(&a));
        assert_eq!(shown(&page("A", "3"), &again).0, "A");
        // Named before the engine said anything: not known to be this one's
        assert_eq!(shown(&page("A", "null"), &a).0, "A");
        assert_eq!(shown(&page("A", "null"), &b).0, UNKNOWN_SONG);
    }

    #[test]
    fn a_song_that_only_plays_on_is_not_told_again() {
        use std::time::Duration;
        let s = session_for_zone(&zone("playing", json!({"percent": 30})), false, None);
        let at = |ms| Session {
            position_ms: s.position_ms + ms,
            ..s.clone()
        };
        let after = Duration::from_secs(60);
        assert!(s.plays_on(&at(60_000), after) && s.plays_on(&at(59_200), after));
        assert!(!s.plays_on(&at(0), after), "it stood still");
        assert!(!s.plays_on(&at(90_000), after), "a seek");
        let other = Session {
            title: "Two".into(),
            ..at(60_000)
        };
        assert!(!s.plays_on(&other, after));
        let paused = session_for_zone(&zone("paused", json!({"percent": 30})), false, None);
        assert!(!s.plays_on(&paused, Duration::ZERO));
        assert!(
            paused.plays_on(&paused, after),
            "a paused song's position stands still"
        );
    }

    fn zone(transport: &str, volume: Value) -> Value {
        json!({
            "id": "linn-1", "name": "Living room", "output": "openhome:linn", "transport": transport,
            "queue": [{"uri": "a", "title": "One"}, {"uri": "b", "title": "Two"}],
            "queue_index": 0, "repeat": "off",
            "now_playing": {"item": {"uri": "a", "title": "One", "artist": "Artist", "album": "Album",
                "image": "/v1/library/albums/7/cover"}, "index": 0, "position_ms": 61000,
                "duration_ms": 200000},
            "volume": volume
        })
    }

    #[test]
    fn a_network_zone_is_the_session_with_its_own_volume() {
        let s = session_for_zone(
            &zone("playing", json!({"percent": 12, "muted": false})),
            false,
            Some(Scale::Percent),
        );
        assert!(s.active && s.state == "playing");
        assert_eq!(
            (s.title.as_str(), s.artist.as_str(), s.album.as_str()),
            ("One", "Artist", "Album")
        );
        assert_eq!((s.position_ms, s.duration_ms, s.speed), (61000, 200000, 1.0));
        assert!(s.can_prev && s.can_next && s.can_seek);
        assert_eq!(
            s.volume,
            SessionVolume::Remote {
                max: 100,
                current: 12
            }
        );
        assert_eq!(s.art.as_deref(), Some("/v1/library/albums/7/cover"));
        // Paused: the position stands still
        let p = session_for_zone(&zone("paused", json!({"percent": 12})), false, None);
        assert_eq!((p.state, p.speed), ("paused", 0.0));
        // The last item, no repeat: no next; repeat all: next wraps
        let mut last = zone("playing", json!({}));
        last["queue_index"] = json!(1);
        assert!(!session_for_zone(&last, false, None).can_next);
        last["repeat"] = json!("all");
        assert!(session_for_zone(&last, false, None).can_next);
        // A zone the node can't set the volume of: the panel's volume is fixed
        assert_eq!(
            session_for_zone(&zone("playing", Value::Null), false, None).volume,
            SessionVolume::Fixed
        );
        // Nothing queued: the session goes
        let empty = json!({"id": "z", "name": "Z", "transport": "stopped", "queue": [], "now_playing": null});
        assert!(!session_for_zone(&empty, false, None).active);
    }

    /// The phone's own player on a USB DAC, one volume per path (pm-out-local's `phone_kind`):
    /// Exclusive USB with a feature unit is the DAC's own volume in dB steps (a remote session
    /// volume: the keys and the panel set the unit); Android's bit-perfect (or shared) path is
    /// Android's media volume (a local session: the keys move it themselves, and Android hands it
    /// to the DAC's own volume); a DAC without a volume of its own is fixed (no slider, the keys
    /// do nothing).
    #[test]
    fn the_phones_session_volume_follows_the_dac_path() {
        use pm_model::{VolumeKind, VolumeLevel, ZoneVolume};
        let p = PagePlayer {
            title: "Song".into(),
            ..Default::default()
        };
        let n = NativePlayback {
            url: "/a".into(),
            playing: true,
            opening: false,
            retrying: false,
            position_ms: 0,
            duration_ms: 1_000,
            ..Default::default()
        };
        let db = VolumeKind::Db {
            min: -60.0,
            max: 0.0,
            step: 1.0,
        };
        let unit = phone_volume_value(
            Some(db),
            Some(ZoneVolume {
                level: VolumeLevel::Db(-40.0),
                muted: false,
            }),
        );
        assert_eq!(
            session_for_native(&p, &n, &unit).volume,
            SessionVolume::Remote { max: 60, current: 20 },
            "Exclusive USB: the DAC's unit"
        );
        let media = phone_volume_value(
            Some(VolumeKind::Percent),
            Some(ZoneVolume {
                level: VolumeLevel::Percent(20),
                muted: false,
            }),
        );
        assert_eq!(
            session_for_native(&p, &n, &media).volume,
            SessionVolume::Local,
            "Android's bit-perfect: Android's media volume"
        );
        let fixed = phone_volume_value(None, None);
        assert_eq!(fixed, Value::Null, "no slider");
        assert_eq!(session_for_native(&p, &n, &fixed).volume, SessionVolume::Fixed);
        // The node's view of the phone's own zone says the same
        let scale = Scale::Db {
            min: -60.0,
            max: 0.0,
            step: 1.0,
        };
        assert_eq!(
            session_for_zone(&zone("playing", json!({"db": -40.0})), true, Some(scale)).volume,
            SessionVolume::Remote { max: 60, current: 20 }
        );
        assert_eq!(
            session_for_zone(
                &zone("playing", json!({"percent": 20})),
                true,
                Some(Scale::Percent)
            )
            .volume,
            SessionVolume::Local
        );
        assert_eq!(
            session_for_zone(&zone("playing", Value::Null), true, None).volume,
            SessionVolume::Fixed
        );
    }

    #[test]
    fn the_phones_own_zone_keeps_androids_media_volume_unless_the_dac_has_its_own() {
        let pct = session_for_zone(
            &zone("playing", json!({"percent": 40})),
            true,
            Some(Scale::Percent),
        );
        assert_eq!(
            pct.volume,
            SessionVolume::Local,
            "the keys move STREAM_MUSIC themselves"
        );
        let none = session_for_zone(&zone("playing", json!({"percent": 100})), true, None);
        assert_eq!(
            none.volume,
            SessionVolume::Fixed,
            "no volume of its own: the keys do nothing"
        );
        let unit = Scale::Db {
            min: -127.0,
            max: 0.0,
            step: 0.5,
        };
        let dac = session_for_zone(&zone("playing", json!({"db": -30.0})), true, Some(unit));
        assert_eq!(
            dac.volume,
            SessionVolume::Remote {
                max: 100,
                current: 76
            },
            "Exclusive USB: the DAC's own volume, in steps"
        );
    }

    #[test]
    fn one_key_press_is_one_step_never_less_than_the_devices_own() {
        // Percent: one percent
        let p = Scale::Percent;
        assert_eq!(p.adjust(&json!({"percent": 4}), 1), Some(json!({"percent": 5})));
        assert_eq!(p.adjust(&json!({"percent": 0}), -1), None, "nothing below 0");
        assert_eq!(p.adjust(&json!({"percent": 100}), 1), None);
        assert_eq!(p.volume_at(37), json!({"percent": 37}));
        // dB, one panel step per device step (-60…0 in 1 dB: 60 steps)
        let d = Scale::Db {
            min: -60.0,
            max: 0.0,
            step: 1.0,
        };
        assert_eq!(d.steps(), 60);
        assert_eq!(d.adjust(&json!({"db": -20.0}), 1), Some(json!({"db": -19.0})));
        assert_eq!(d.adjust(&json!({"db": -20.0}), -1), Some(json!({"db": -21.0})));
        // A fine unit (-127…0 in 0.5 dB): 100 steps, each on the unit's own steps and larger
        let fine = Scale::Db {
            min: -127.0,
            max: 0.0,
            step: 0.5,
        };
        assert_eq!(fine.steps(), 100);
        let mut at = json!({"db": -127.0});
        let mut seen = vec![-127.0f64];
        while let Some(next) = fine.adjust(&at, 1) {
            let db = next["db"].as_f64().unwrap();
            assert!(db > *seen.last().unwrap(), "every press moves it: {seen:?}");
            assert_eq!((db * 2.0).fract(), 0.0, "on the unit's steps: {db}");
            seen.push(db);
            at = next;
        }
        assert_eq!(*seen.last().unwrap(), 0.0);
        assert_eq!(seen.len(), 101);
        // Down from the top comes back the same way
        assert_eq!(fine.adjust(&json!({"db": 0.0}), -1), Some(json!({"db": -1.5})));
        // The panel's position for a level, and back
        for n in 0..=100 {
            assert_eq!(fine.step_of(&fine.volume_at(n)), Some(n), "{n}");
        }
        // Scales from the outputs' caps
        assert_eq!(
            Scale::from_caps(&json!({"kind": "percent"})),
            Some(Scale::Percent)
        );
        assert_eq!(
            Scale::from_caps(&json!({"kind": "db", "min": -99999.0, "max": 0.0, "step": 1.0})),
            Some(Scale::Db {
                min: -60.0,
                max: 0.0,
                step: 1.0
            })
        );
        assert_eq!(Scale::from_caps(&json!({"kind": "incremental"})), None);
    }

    #[test]
    fn the_app_side_and_the_page_are_read_strictly() {
        assert_eq!(
            parse_event(r#"{"k":"cmd","a":"next"}"#),
            Some(Event::Command(Command::Next))
        );
        assert_eq!(
            parse_event(r#"{"k":"cmd","a":"seek","ms":5000}"#),
            Some(Event::Command(Command::Seek(5000)))
        );
        assert_eq!(
            parse_event(r#"{"k":"cmd","a":"volume_by","d":-1}"#),
            Some(Event::Command(Command::VolumeBy(-1)))
        );
        // Android's mute codes (ADJUST_MUTE -100, ADJUST_UNMUTE 100) never move the level
        for d in [-100, 100, 101, 0, 2] {
            assert_eq!(
                parse_event(&format!(r#"{{"k":"cmd","a":"volume_by","d":{d}}}"#)),
                None,
                "{d}"
            );
        }
        assert_eq!(
            parse_event(r#"{"k":"cmd","a":"mute","m":true}"#),
            Some(Event::Command(Command::Mute(Some(true))))
        );
        assert_eq!(
            parse_event(r#"{"k":"cmd","a":"mute"}"#),
            Some(Event::Command(Command::Mute(None))),
            "toggle"
        );
        assert_eq!(parse_event(r#"{"k":"cmd","a":"format"}"#), None);
        assert_eq!(parse_event("not json"), None);
        assert_eq!(
            parse_event(r#"{"k":"focus","change":-2}"#),
            Some(Event::Focus(-2))
        );
        // The page: the three messages, within bounds
        assert_eq!(
            parse_page(r#"{"t":"controlling","zone":"linn-1"}"#),
            Some(PageMsg::Controlling("linn-1".into()))
        );
        assert_eq!(
            parse_page(r#"{"t":"volume","percent":250}"#),
            Some(PageMsg::SetMediaVolume(100))
        );
        assert_eq!(parse_page(r#"{"t":"controlling","zone":"a\nb"}"#), None);
        assert_eq!(parse_page(r#"{"t":"exec","js":"x"}"#), None);
        assert_eq!(parse_page(&"x".repeat(PAGE_MAX + 1)), None);
        let Some(PageMsg::Player(p)) = parse_page(
            r#"{"t":"session","meta":{"title":"Song","artist":"A","album":"B","artwork":["javascript:x","/v1/library/albums/3/cover?token=t"]},"state":"playing","pos":12.5,"dur":180,"paused":false,"handlers":["play","pause","nexttrack"]}"#,
        ) else {
            panic!("a session")
        };
        assert_eq!(p.art.as_deref(), Some("/v1/library/albums/3/cover?token=t"));
        assert_eq!((p.position_ms, p.duration_ms), (12500, 180000));
        let s = session_for_page(&p, "This phone");
        assert!(s.active && s.state == "playing" && s.can_next && !s.can_prev && !s.can_seek);
        assert_eq!(s.volume, SessionVolume::Local);
        // Only the node's page (or the offline page), by its exact origin
        let allowed = ["http://192.168.1.10:7788".to_string()];
        assert!(page_allowed("http://192.168.1.10:7788", &allowed));
        assert!(page_allowed("http://192.168.1.10:7788/", &allowed));
        assert!(!page_allowed("http://192.168.1.10:7789", &allowed));
        assert!(!page_allowed("https://www.youtube.com", &allowed));
        assert!(!page_allowed("", &[String::new()]));
    }

    #[test]
    fn covers_come_from_the_node_with_the_token_or_elsewhere_over_https_without() {
        let base = "http://192.168.1.10:7788";
        assert_eq!(
            art_request("/v1/library/albums/7/cover", base),
            Some(("http://192.168.1.10:7788/v1/library/albums/7/cover".into(), true))
        );
        assert_eq!(
            art_request("http://192.168.1.10:7788/x.jpg", base),
            Some(("http://192.168.1.10:7788/x.jpg".into(), true))
        );
        assert_eq!(
            art_request("https://resources.tidal.com/images/a/640x640.jpg", base),
            Some(("https://resources.tidal.com/images/a/640x640.jpg".into(), false))
        );
        assert_eq!(art_request("http://other.example/x.jpg", base), None);
        assert_eq!(art_request("//other.example/x.jpg", base), None);
        assert_eq!(art_request("file:///etc/passwd", base), None);
    }

    #[test]
    fn covers_from_elsewhere_never_come_from_an_address_on_the_phones_networks() {
        let base = "http://192.168.1.10:7788";
        for art in [
            "https://127.0.0.1/x.jpg",
            "https://127.1/x.jpg",
            "https://2130706433/x.jpg",
            "https://0x7f.1/x.jpg",
            "https://0.0.0.0/x.jpg",
            "https://10.0.0.1/x.jpg",
            "https://172.16.0.1/x.jpg",
            "https://192.168.1.1/x.jpg",
            "https://169.254.169.254/x.jpg",
            "https://100.64.0.1/x.jpg",
            "https://100.127.255.254/x.jpg",
            "https://224.0.0.1/x.jpg",
            "https://255.255.255.255/x.jpg",
            "https://[::1]/x.jpg",
            "https://[::]/x.jpg",
            "https://[fe80::1]/x.jpg",
            "https://[fd00::1]/x.jpg",
            "https://[::ffff:127.0.0.1]/x.jpg",
            "https://[::ffff:192.168.1.1]/x.jpg",
            "https://[64:ff9b::a00:1]/x.jpg",
            "https://[64:ff9b:1::1]/x.jpg",
            "https://[::7f00:1]/x.jpg",
            "https://[fec0::1]/x.jpg",
            "https://198.18.0.1/x.jpg",
            "https://192.0.0.1/x.jpg",
            "https://１２７．０．０．１/x.jpg",
            "https://127。0。0。1/x.jpg",
            "https://ｌｏｃａｌｈｏｓｔ/x.jpg",
            "https://localhost/x.jpg",
            "https://LOCALHOST./x.jpg",
            "https://printer.localhost/x.jpg",
            "https://user@images.example/x.jpg",
            "https://user:pw@images.example/x.jpg",
        ] {
            assert_eq!(art_request(art, base), None, "{art}");
        }
        for art in [
            "https://8.8.8.8/x.jpg",
            "https://100.128.0.1/x.jpg",
            "https://[2606:4700::1111]/x.jpg",
            "https://coverartarchive.org/release/x/front-250",
        ] {
            assert_eq!(art_request(art, base), Some((art.into(), false)), "{art}");
        }
    }

    #[test]
    fn a_cover_redirect_is_followed_only_where_a_cover_may_come_from() {
        let base = "http://192.168.1.10:7788";
        let u = |s: &str| url::Url::parse(s).unwrap();
        // Within the node (with the token), or out to another site over https (without it)
        assert_eq!(
            art_hop(true, &u("http://192.168.1.10:7788/v1/art/7"), base),
            Some(true)
        );
        assert_eq!(
            art_hop(true, &u("https://ia800.us.archive.org/x.jpg"), base),
            Some(false)
        );
        assert_eq!(
            art_hop(false, &u("https://ia800.us.archive.org/x.jpg"), base),
            Some(false)
        );
        // Never to plain http elsewhere, nor to an address on the phone's networks
        for to in [
            "http://images.example/x.jpg",
            "http://192.168.1.10:7789/x",
            "https://127.0.0.1/x",
            "https://192.168.1.1/x",
            "https://[::1]/x",
        ] {
            assert_eq!(art_hop(true, &u(to), base), None, "{to}");
            assert_eq!(art_hop(false, &u(to), base), None, "{to}");
        }
        // Once it has left the node, it does not come back to it
        assert_eq!(art_hop(false, &u("http://192.168.1.10:7788/v1/x"), base), None);
    }

    /// A small HTTP server on 127.0.0.1: answers each request by its path with `answer`, and counts
    /// the connections it took.
    fn serve(
        answer: impl Fn(&str, &str) -> Vec<u8> + Send + Sync + 'static,
    ) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = hits.clone();
        let answer = std::sync::Arc::new(answer);
        std::thread::spawn(move || {
            for conn in listener.incoming() {
                let Ok(mut conn) = conn else { continue };
                counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let answer = answer.clone();
                std::thread::spawn(move || {
                    let mut reader = BufReader::new(conn.try_clone().unwrap());
                    let mut line = String::new();
                    if reader.read_line(&mut line).is_err() {
                        return;
                    }
                    let path = line.split(' ').nth(1).unwrap_or("").to_string();
                    let mut auth = String::new();
                    loop {
                        let mut h = String::new();
                        if reader.read_line(&mut h).unwrap_or(0) == 0 || h == "\r\n" {
                            break;
                        }
                        if h.to_ascii_lowercase().starts_with("authorization:") {
                            auth = h[14..].trim().to_string();
                        }
                    }
                    let _ = conn.write_all(&answer(&path, &auth));
                });
            }
        });
        (base, hits)
    }

    fn ok(body: &[u8]) -> Vec<u8> {
        let mut r = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: image/jpeg\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
            body.len()
        )
        .into_bytes();
        r.extend_from_slice(body);
        r
    }

    fn moved(to: &str) -> Vec<u8> {
        format!("HTTP/1.1 302 Found\r\nlocation: {to}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
            .into_bytes()
    }

    #[tokio::test]
    async fn the_nodes_cover_comes_with_the_token_and_redirects_within_the_node() {
        let (base, _) = serve(|path, auth| match (path, auth) {
            ("/v1/library/albums/7/cover", "Bearer t") => ok(b"img"),
            ("/v1/moved", "Bearer t") => moved("/v1/library/albums/7/cover"),
            _ => b"HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n".to_vec(),
        });
        assert_eq!(
            fetch_art("/v1/library/albums/7/cover", &base, "t")
                .await
                .as_deref(),
            Some(&b"img"[..])
        );
        assert_eq!(
            fetch_art("/v1/moved", &base, "t").await.as_deref(),
            Some(&b"img"[..])
        );
    }

    #[tokio::test]
    async fn a_cover_redirect_to_plain_http_or_a_local_address_is_not_followed() {
        // Another server on the phone's network, which would answer with a picture
        let (other, other_hits) = serve(|_, _| ok(b"local"));
        let other_port = other.rsplit(':').next().unwrap().to_string();
        let to_http = format!("{other}/x.jpg");
        let to_https = format!("https://127.0.0.1:{other_port}/x.jpg");
        let (base, _) = serve(move |path, _| match path {
            "/v1/to-http" => moved(&to_http),
            "/v1/to-local" => moved(&to_https),
            _ => ok(b"img"),
        });
        assert_eq!(fetch_art("/v1/to-http", &base, "t").await, None);
        assert_eq!(fetch_art("/v1/to-local", &base, "t").await, None);
        assert_eq!(
            other_hits.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "never asked"
        );
    }

    #[tokio::test]
    async fn the_token_never_follows_a_cover_off_the_node() {
        // Another site that redirects once more on itself; here a local server stands in for it
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = seen.clone();
        let (other, _) = serve(move |path, auth| {
            log.lock().unwrap().push(format!("{path} {auth}"));
            if path == "/a" {
                moved("/b")
            } else {
                ok(b"art")
            }
        });
        let to = format!("{other}/a");
        let (base, _) = serve(move |path, _| match path {
            "/v1/away" => moved(&to),
            _ => ok(b"img"),
        });
        let elsewhere = |u: &url::Url| u.host_str() == Some("127.0.0.1");
        let got = fetch_art_now("/v1/away", &base, "t", elsewhere).await;
        assert_eq!(got.as_deref(), Some(&b"art"[..]));
        assert_eq!(*seen.lock().unwrap(), ["/a ", "/b "], "no token on either hop");
    }

    #[tokio::test]
    async fn a_cover_over_the_size_cap_is_refused() {
        let big = vec![0u8; ART_MAX as usize + 1];
        let fits = vec![0u8; ART_MAX as usize];
        let (base, _) = serve(move |path, _| match path {
            "/v1/big" => ok(&big),
            "/v1/fits" => ok(&fits),
            // No length header: the body ends when the connection closes
            _ => {
                let mut r =
                    b"HTTP/1.1 200 OK\r\ncontent-type: image/jpeg\r\nconnection: close\r\n\r\n".to_vec();
                r.extend(std::iter::repeat_n(0u8, ART_MAX as usize + 1));
                r
            }
        });
        assert_eq!(fetch_art("/v1/big", &base, "t").await, None);
        assert_eq!(fetch_art("/v1/unsized", &base, "t").await, None);
        assert_eq!(
            fetch_art("/v1/fits", &base, "t").await.map(|b| b.len()),
            Some(ART_MAX as usize)
        );
    }

    #[test]
    fn audio_focus_pauses_the_phones_players_as_android_expects() {
        assert_eq!(focus_action(FOCUS_LOSS, true), FocusAction::Pause);
        assert_eq!(focus_action(FOCUS_LOSS_TRANSIENT, true), FocusAction::PauseForNow);
        // Shared playback: Android ducks it itself; bit-perfect or Exclusive USB: it can't
        assert_eq!(
            focus_action(FOCUS_LOSS_TRANSIENT_CAN_DUCK, true),
            FocusAction::Nothing
        );
        assert_eq!(
            focus_action(FOCUS_LOSS_TRANSIENT_CAN_DUCK, false),
            FocusAction::PauseForNow
        );
        assert_eq!(focus_action(FOCUS_GAIN, false), FocusAction::Resume);
    }

    #[test]
    fn the_bridge_script_offers_only_its_frozen_methods() {
        // The whole frozen object, so an unexpected method or changed message fails here:
        // `controlling(zoneId)`, `setMediaVolume(value, kind?)`, and `haptic(kind)`.
        const OBJECT: &str = "window.OdeionAndroid=Object.freeze({\
            controlling:function(z){post({t:'controlling',zone:String(z==null?'':z)});},\
            setMediaVolume:function(p,k){var m={t:'volume'};\
            if(k){m.native=true;m[k]=k==='mute'?!!p:Number(p);}else m.percent=Number(p);post(m);},\
            haptic:function(k){post({t:'haptic',kind:String(k==null?'':k)});}});";
        assert!(BRIDGE_JS.contains(OBJECT));
        assert_eq!(BRIDGE_JS.matches("Object.freeze(").count(), 1);
        assert_eq!(BRIDGE_JS.matches("window.OdeionAndroid=").count(), 1);
        assert!(!BRIDGE_JS.contains("addJavascriptInterface"));
        assert!(!BRIDGE_JS.contains("eval("));
        // Android's WebView has no Media Session API: a stand-in, never in place of a real one,
        // and only in the page's own frame (an embedded player's frame keeps seeing none)
        assert!(BRIDGE_JS.contains("if(ms){var P=typeof MediaSession==='function'?"));
        assert!(BRIDGE_JS.contains("else{if(window.top!==window)return;"));
        assert!(BRIDGE_JS.contains("if(typeof window.MediaMetadata!=='function')window.MediaMetadata="));
        assert!(BRIDGE_JS
            .contains("Object.defineProperty(navigator,'mediaSession',{configurable:true,value:ms})"));
        // What those calls post (JSON.stringify of the objects above) is what the app's side reads
        // `setMediaVolume(35)`
        assert_eq!(
            parse_page(r#"{"t":"volume","percent":35}"#),
            Some(PageMsg::SetMediaVolume(35))
        );
        // `setMediaVolume(35, 'percent')`, `(-24, 'db')`, `(1, 'mute')`, `(0, 'mute')`
        assert_eq!(
            parse_page(r#"{"t":"volume","native":true,"percent":35}"#),
            Some(PageMsg::SetPhoneVolume(pm_model::Volume::Percent(35)))
        );
        assert_eq!(
            parse_page(r#"{"t":"volume","native":true,"db":-24}"#),
            Some(PageMsg::SetPhoneVolume(pm_model::Volume::Db(-24.0)))
        );
        assert_eq!(
            parse_page(r#"{"t":"volume","native":true,"mute":true}"#),
            Some(PageMsg::SetPhoneVolume(pm_model::Volume::Mute(true)))
        );
        assert_eq!(
            parse_page(r#"{"t":"volume","native":true,"mute":false}"#),
            Some(PageMsg::SetPhoneVolume(pm_model::Volume::Mute(false)))
        );
        // `haptic('threshold' | 'long_press' | 'drag_start')` — unknown kinds are rejected
        assert_eq!(
            parse_page(r#"{"t":"haptic","kind":"threshold"}"#),
            Some(PageMsg::Haptic(HapticKind::Threshold))
        );
        assert_eq!(
            parse_page(r#"{"t":"haptic","kind":"long_press"}"#),
            Some(PageMsg::Haptic(HapticKind::LongPress))
        );
        assert_eq!(
            parse_page(r#"{"t":"haptic","kind":"drag_start"}"#),
            Some(PageMsg::Haptic(HapticKind::DragStart))
        );
        assert_eq!(parse_page(r#"{"t":"haptic","kind":"play"}"#), None);
        assert_eq!(parse_page(r#"{"t":"haptic","kind":1}"#), None);
    }

    #[test]
    fn zone_addresses_keep_the_id_as_one_segment() {
        assert_eq!(
            zone_url(
                "http://192.168.1.10:7788/",
                "net:10.0.0.5:7790/cpal:Speaker",
                "volume"
            )
            .as_deref(),
            Some("http://192.168.1.10:7788/v1/zones/net:10.0.0.5:7790%2Fcpal:Speaker/volume")
        );
        assert_eq!(
            page_action_script("seekto", Some(12.5)),
            r#"window.dispatchEvent(new CustomEvent('pmdesktop:media',{detail:{"action":"seekto","seekTime":12.5}}));"#
        );
        let v = media_volume_script(42);
        assert!(v.contains("mediaVolume=p") && v.ends_with("(42);"), "{v}");
    }

    #[test]
    fn native_playing_keeps_media_session_active_until_real_page_load() {
        let mut page = PagePlayer::default();
        let mut native = Some(NativePlayback {
            url: "/a".into(),
            playing: true,
            opening: false,
            retrying: false,
            position_ms: 1_200,
            duration_ms: 30_000,
            ..Default::default()
        });
        let s = session_for_native(&page, native.as_ref().unwrap(), &Value::Null);
        assert!(s.active && s.state == "playing", "{s:?}");
        let buffering = NativePlayback {
            url: "/b".into(),
            playing: false,
            opening: true,
            retrying: false,
            position_ms: 0,
            duration_ms: 0,
            ..Default::default()
        };
        let sb = session_for_native(&page, &buffering, &Value::Null);
        assert!(sb.active && sb.state == "buffering" && sb.speed == 0.0, "{sb:?}");
        page_started(&mut page, &mut native);
        assert!(native.is_none());
        assert!(!session_for_page(&page, "This phone").active);
    }

    #[test]
    fn a_change_of_ducking_never_gives_up_a_held_focus() {
        use pm_app_player::DeviceMode;

        // Idle: no focus wanted.
        assert_eq!(
            next_focus((false, false), None, false, false, false, None),
            (false, false)
        );
        // Opening on Exclusive USB (even before confirmed=true) starts with ducks=false.
        let opening = NativePlayback {
            url: "/b".into(),
            playing: false,
            opening: true,
            retrying: false,
            position_ms: 0,
            duration_ms: 0,
            ..Default::default()
        };
        let first = next_focus(
            (false, false),
            Some(&opening),
            false,
            false,
            false,
            Some(&[DeviceMode::Shared, DeviceMode::Exclusive]),
        );
        assert_eq!(
            first,
            (true, false),
            "unconfirmed Exclusive must start non-ducking"
        );

        // Once held, a change of mode or confirmation never drops/re-requests focus.
        assert_eq!(
            next_focus(
                (true, true),
                Some(&opening),
                false,
                false,
                false,
                Some(&[DeviceMode::Shared, DeviceMode::Exclusive]),
            ),
            (true, true),
            "held focus must not flip ducks while opening"
        );
        let playing = NativePlayback {
            url: "/b".into(),
            playing: true,
            opening: false,
            retrying: false,
            position_ms: 500,
            duration_ms: 30_000,
            ..Default::default()
        };
        assert_eq!(
            next_focus(
                (true, false),
                Some(&playing),
                false,
                false,
                false,
                Some(&[DeviceMode::Shared]),
            ),
            (true, false),
            "held focus must not flip ducks while playing"
        );
        // Retry grace keeps focus held too.
        let retrying = NativePlayback {
            url: "/b".into(),
            playing: false,
            opening: false,
            retrying: true,
            position_ms: 500,
            duration_ms: 30_000,
            ..Default::default()
        };
        assert_eq!(
            next_focus(
                (false, false),
                Some(&retrying),
                false,
                false,
                false,
                Some(&[DeviceMode::Shared, DeviceMode::BitPerfect]),
            ),
            (true, false)
        );
        // Focus ends when nothing plays/opens/retries/resumes.
        assert_eq!(
            next_focus(
                (true, false),
                None,
                false,
                false,
                false,
                Some(&[DeviceMode::Shared]),
            ),
            (false, false)
        );
        // Next fresh request picks up the new mode.
        assert_eq!(
            next_focus(
                (false, false),
                Some(&playing),
                false,
                false,
                false,
                Some(&[DeviceMode::Shared]),
            ),
            (true, true)
        );
    }

    #[test]
    fn a_dac_that_can_play_unchanged_never_asks_to_be_lowered() {
        use pm_app_player::DeviceMode;

        let dac = pm_app_player::OutputDevice {
            name: "FiiO KA17".into(),
            kind: pm_app_player::DeviceKind::UsbDac,
            summary: String::new(),
            rates: vec![44_100],
            bits: vec![16],
            max_rate: 44_100,
            max_bits: 16,
            channels: 2,
            hardware_volume: false,
            // Nothing played on the DAC yet, so `mode` is still Shared while `modes` offers Exclusive.
            mode: DeviceMode::Shared,
            modes: vec![DeviceMode::Shared, DeviceMode::Exclusive],
            ..Default::default()
        };
        assert!(!ducks_for_modes(Some(&dac.modes)));
        let opening = NativePlayback {
            url: "/a".into(),
            playing: false,
            opening: true,
            retrying: false,
            position_ms: 0,
            duration_ms: 0,
            ..Default::default()
        };
        assert_eq!(
            next_focus(
                (false, false),
                Some(&opening),
                false,
                false,
                false,
                Some(&dac.modes),
            ),
            (true, false),
            "fresh request on a DAC offering Exclusive must not ask Android to lower it"
        );
        assert!(ducks_for_modes(Some(&[DeviceMode::Shared])));
        assert!(ducks_for_modes(None));
    }

    #[test]
    fn a_prompt_is_answered_by_the_held_request() {
        // Held non-ducking request pauses even if today's output became Shared.
        assert_eq!(
            focus_action_held(FOCUS_LOSS_TRANSIENT_CAN_DUCK, (true, false)),
            FocusAction::PauseForNow
        );
        // Held ducking request lets Android duck.
        assert_eq!(
            focus_action_held(FOCUS_LOSS_TRANSIENT_CAN_DUCK, (true, true)),
            FocusAction::Nothing
        );
        // With no request held, a "may lower" event does nothing even when held.1 is false.
        assert_eq!(
            focus_action_held(FOCUS_LOSS_TRANSIENT_CAN_DUCK, (false, false)),
            FocusAction::Nothing
        );
    }

    #[test]
    fn a_zone_state_from_before_our_pause_keeps_the_zone_for_the_calls_end() {
        let playing_old = serde_json::json!({ "transport": "playing", "acked": 4 });
        let playing_same = serde_json::json!({ "transport": "playing", "acked": 5 });
        let paused_same = serde_json::json!({ "transport": "paused", "acked": 5 });
        let paused_newer = serde_json::json!({ "transport": "paused", "acked": 6 });
        let playing_newer = serde_json::json!({ "transport": "playing", "acked": 6 });
        let stopped_zero = serde_json::json!({ "transport": "stopped", "acked": 0 });

        // acked < ours: zone state is from before our pause -> keep while playing/paused, drop if stopped (node restarted).
        assert!(keep_paused_for_now(Some(&playing_old), Some(5)));
        assert!(!keep_paused_for_now(Some(&stopped_zero), Some(5)));
        // acked == ours: keep only while it says paused.
        assert!(keep_paused_for_now(Some(&paused_same), Some(5)));
        assert!(!keep_paused_for_now(Some(&playing_same), Some(5)));
        // acked > ours: someone else chose -> drop regardless of transport.
        assert!(!keep_paused_for_now(Some(&paused_newer), Some(5)));
        assert!(!keep_paused_for_now(Some(&playing_newer), Some(5)));
        // ours = None (pause request in flight): keep while zone exists; drop if zone vanished.
        assert!(keep_paused_for_now(Some(&playing_old), None));
        assert!(!keep_paused_for_now(None, None));
    }
}
