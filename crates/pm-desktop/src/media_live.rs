//! Android: the media session's feed and its buttons ([`crate::media`] decides; this runs it).
//!
//! * The zone the page controls (`OdeionAndroid.controlling`) is followed on the node's
//!   `/v1/events` WebSocket (a 3 s zone poll for an https node), and its state goes to the app's
//!   side (`MediaControl.kt`) whenever it changes: metadata, state, position, volume. A node that
//!   falls silent is noticed within a minute ([`crate::media_feed`]) and its zones are read again;
//!   while it can't be reached, or once Android may stop the app (`Asleep`), a node zone has no
//!   controls: no song rather than an old one. The cover is
//!   fetched here ([`media::fetch_art`]: the node's own with the app's token; another site's over
//!   https only, never from a local address, each redirect checked the same way, size-capped).
//! * The session's buttons (notification, lock screen, headset, Bluetooth) and the volume keys
//!   call the node as the page does (`POST /v1/zones/{id}/transport`, `/volume`); for the page's
//!   native player transport reaches the engine directly; next/previous still use the page's
//!   queue through `pmdesktop:media`. The WebView fallback keeps its page action handlers.
//! * Android's media volume (the WebView player's slider, `OdeionAndroid.setMediaVolume`) is set
//!   and read through pm-out-local's `media_volume`; every change goes to the page as
//!   `window.pmDesktop.mediaVolume` + `pmdesktop:mediavolume`, and the phone's own zone tells the
//!   node at once (the slider on every controller follows).
//! * Audio focus for the native player and phone's own zone (the WebView fallback takes its own):
//!   a call pauses playback and it plays on afterwards only while still entitled; another
//!   app taking over pauses it; Android ducks shared playback itself, bit-perfect and Exclusive USB
//!   pause instead. "Becoming noisy" (headphones out) pauses both of the phone's players. Native
//!   timing and actual output-volume readback reach the same session without WebView timers.

use crate::media::{self, Command, Event, FocusAction, PageMsg, Session};
use crate::media_feed::{self, Heard};
use crate::settings::Settings;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

/// What the app's side does (`MediaControl.kt`, over JNI).
pub trait Native: Send + Sync {
    /// The session as [`Session`] JSON.
    fn update(&self, session: &str);
    /// The cover for `url` (empty: none).
    fn art(&self, url: &str, bytes: &[u8]);
    /// Hold Android's audio focus (the phone's own zone plays), or let it go; `ducks`: Android
    /// may lower it itself during a short prompt (shared playback).
    fn focus(&self, want: bool, ducks: bool);
    /// Short gesture haptic feedback through Android's `View.performHapticFeedback`.
    fn haptic(&self, kind: media::HapticKind);
}

pub struct Media {
    app: AppHandle,
    native: Arc<dyn Native>,
    offline_origin: Arc<Mutex<Option<String>>>,
    st: Mutex<State>,
    /// Every event, handled one after another; audio focus and "becoming noisy" on a queue of
    /// their own (a call's pause and its end's play never cross, and never wait behind a slow
    /// request for something else).
    queue: tokio::sync::mpsc::UnboundedSender<Event>,
    focus_queue: tokio::sync::mpsc::UnboundedSender<Event>,
    /// Read the zones again now (the app is back, a button was pressed).
    check: tokio::sync::Notify,
}

#[derive(Default)]
struct State {
    settings: Option<Settings>,
    /// Counts connections: a feed for an older one ends.
    feed: u64,
    /// The node said its zones on the connection tried last.
    answered: bool,
    /// The zones may be old: the node can't be reached, or the app was asleep.
    lost: bool,
    /// The player service ended out of sight ([`Event::Asleep`]), until the app is back.
    asleep: bool,
    controlled: Option<String>,
    zones: HashMap<String, Value>,
    /// Each output's volume scale (`GET /v1/outputs`, the owner's).
    scales: media::Scales,
    page: media::PagePlayer,
    native_player: Option<media::NativePlayback>,
    phone_volume: Value,
    /// Changing the output mode/consent or DAC during a call revokes automatic resume.
    native_focus_route: Option<u64>,
    native_request: u64,
    /// The session as the app's side has it, and since when.
    pushed: Option<(Session, Instant)>,
    session_diag: Option<(bool, &'static str, &'static str, u64)>,
    art: Option<String>,
    /// The audio focus as last asked: held, and whether Android may duck it.
    focus: (bool, bool),
    /// The phone's zone paused by a call (or a prompt): it plays on when that ends, unless anyone
    /// sent it a command meanwhile (from any controller: the zone's `acked` count moved past the
    /// one the node answered our pause with), or it isn't paused any more. `None` while our pause
    /// is on its way.
    paused_for_now: Vec<(String, Option<u64>)>,
    /// Counts media volume changes: only the newest tells the node.
    volume_seq: u64,
}

static MEDIA: OnceLock<Arc<Media>> = OnceLock::new();

/// The running media feed, once [`init`] ran.
pub fn get() -> Option<Arc<Media>> {
    MEDIA.get().cloned()
}

/// A connection made before [`init`] ran (the activity's thread runs it a moment after start).
static PENDING: Mutex<Option<Settings>> = Mutex::new(None);

pub fn init(
    app: &AppHandle,
    native: Arc<dyn Native>,
    offline_origin: Arc<Mutex<Option<String>>>,
) -> Arc<Media> {
    let m = MEDIA
        .get_or_init(|| {
            let (queue, mut rx) = tokio::sync::mpsc::unbounded_channel::<Event>();
            let (focus_queue, mut focus_rx) = tokio::sync::mpsc::unbounded_channel::<Event>();
            let m = Arc::new(Media {
                app: app.clone(),
                native,
                offline_origin,
                st: Mutex::new(State::default()),
                queue,
                focus_queue,
                check: tokio::sync::Notify::new(),
            });
            let me = m.clone();
            tauri::async_runtime::spawn(async move {
                while let Some(ev) = rx.recv().await {
                    me.clone().handle(ev).await;
                }
            });
            let me = m.clone();
            tauri::async_runtime::spawn(async move {
                while let Some(ev) = focus_rx.recv().await {
                    me.clone().handle(ev).await;
                }
            });
            m
        })
        .clone();
    if let Some(s) = PENDING.lock().unwrap_or_else(|e| e.into_inner()).take() {
        m.connected(s);
    }
    m
}

/// No node any more (forgotten): no feed, now or once it starts.
pub fn forget() {
    PENDING.lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Some(m) = get() {
        m.forget();
    }
}

/// Connected to a node: the media feed follows it (now, or once it starts).
pub fn connected(s: Settings) {
    match get() {
        Some(m) => m.connected(s),
        None => *PENDING.lock().unwrap_or_else(|e| e.into_inner()) = Some(s),
    }
}

impl Media {
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.st.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn eval(&self, js: String) {
        if let Some(w) = self.app.get_webview_window(crate::MAIN) {
            let _ = w.eval(js);
        }
    }

    /// An event from the app's side, in its turn. Gesture haptics dispatch immediately once the
    /// sender origin is verified so they never wait behind zone HTTP requests in `queue`.
    pub fn send(&self, ev: Event) {
        if let Event::Page { ref origin, ref data } = ev {
            if let Some(PageMsg::Haptic(kind)) = media::parse_page(data) {
                if self.page_allowed(origin) {
                    self.native.haptic(kind);
                }
                return;
            }
        }
        let _ = match ev {
            // At once: Android may stop the app before a slow request ahead of it is through
            Event::Asleep => {
                self.state().asleep = true;
                self.push();
                return;
            }
            Event::Focus(_) | Event::Noisy => self.focus_queue.send(ev),
            _ => self.queue.send(ev),
        };
    }

    fn page_allowed(&self, origin: &str) -> bool {
        let allowed = {
            let st = self.state();
            let mut a: Vec<String> = st
                .settings
                .as_ref()
                .and_then(Settings::origin)
                .into_iter()
                .collect();
            if let Some(o) = self.offline_origin.lock().ok().and_then(|o| o.clone()) {
                a.push(o);
            }
            a
        };
        if !media::page_allowed(origin, &allowed) {
            tracing::info!(%origin, ?allowed, "media controls: a message from another page, ignored");
            return false;
        }
        true
    }

    /// Called by the engine, independently of WebView timers/events (also in the background).
    pub fn native_changed(self: &Arc<Self>, n: &pm_app_player::Status) {
        {
            let mut st = self.state();
            if ((n.url.is_some() || n.opening || n.retrying) && n.refused.is_none())
                || st.native_player.is_some()
            {
                if n.url.is_none() && !n.opening && !n.retrying && n.refused.is_none() {
                    st.native_player = None;
                } else {
                    let now = media::NativePlayback {
                        url: n.url.clone().unwrap_or_default(),
                        playing: n.transport == pm_app_player::Transport::Playing,
                        opening: n.opening,
                        retrying: n.retrying,
                        position_ms: n.position_ms,
                        duration_ms: n.duration_ms.unwrap_or(0),
                        advanced: n.advanced,
                        went_on: None,
                    };
                    st.native_player = Some(now.after(st.native_player.as_ref()));
                }
            }
        }
        self.push();
        self.volume_soon();
    }

    /// Connected to a node (again): follow its zones.
    pub fn connected(self: &Arc<Self>, s: Settings) {
        let gen = {
            let mut st = self.state();
            st.settings = Some(s);
            st.feed += 1;
            st.zones.clear();
            st.scales.clear();
            st.paused_for_now.clear();
            st.lost = false;
            st.feed
        };
        // (a feed of the connection before ends at once instead of at its next ping)
        self.check.notify_waiters();
        let me = self.clone();
        tauri::async_runtime::spawn(async move { me.feed(gen).await });
    }

    /// No node any more: no zone, no session.
    pub fn forget(&self) {
        {
            let mut st = self.state();
            st.settings = None;
            st.feed += 1;
            st.zones.clear();
            st.scales.clear();
            st.controlled = None;
            st.paused_for_now.clear();
        }
        self.push();
    }

    /// The phone's own zone: the zone that plays on this app's output.
    fn phone_zone(st: &State) -> Option<&Value> {
        let outs = crate::player::output_ids();
        st.zones.values().find(|z| {
            z.get("output")
                .and_then(Value::as_str)
                .is_some_and(|o| outs.iter().any(|x| x == o))
        })
    }

    /// The zone the session is for: the one the page controls; while that is the page's own
    /// player with nothing in it, the phone's own zone when something is queued there (what this
    /// phone plays, started from another controller).
    fn target(st: &State) -> String {
        let zone = st.controlled.as_deref().unwrap_or(media::BROWSER);
        if zone == media::BROWSER && st.page.title.is_empty() && st.native_player.is_none() {
            if let Some(z) = Self::phone_zone(st) {
                let queued = z
                    .get("queue")
                    .and_then(Value::as_array)
                    .is_some_and(|q| !q.is_empty());
                if queued {
                    if let Some(id) = z.get("id").and_then(Value::as_str) {
                        return id.to_string();
                    }
                }
            }
        }
        zone.to_string()
    }

    fn session(st: &State) -> Session {
        let zone = Self::target(st);
        let zone = zone.as_str();
        if zone == media::BROWSER {
            if let Some(n) = &st.native_player {
                return media::session_for_native(&st.page, n, &st.phone_volume);
            }
            return media::session_for_page(&st.page, "This phone");
        }
        let Some(z) = st.zones.get(zone).filter(|_| !st.lost && !st.asleep) else {
            return Session::none();
        };
        let output = z.get("output").and_then(Value::as_str).unwrap_or("");
        let phone = crate::player::output_ids().iter().any(|o| o == output);
        let scale = if phone {
            match pm_out_local::media_volume::phone_kind() {
                Some(pm_model::VolumeKind::Db { min, max, step }) => {
                    Some(media::Scale::Db { min, max, step })
                }
                Some(pm_model::VolumeKind::Percent) => Some(media::Scale::Percent),
                _ => None,
            }
        } else {
            st.scales.get(output).copied()
        };
        media::session_for_zone(z, phone, scale)
    }

    /// What kind of zone the session describes, without exposing its id or name in shared logs.
    fn session_zone_kind(st: &State, zone: &str) -> &'static str {
        if zone == media::BROWSER {
            "browser"
        } else if Self::phone_zone(st)
            .and_then(|z| z.get("id").and_then(Value::as_str))
            .is_some_and(|id| id == zone)
        {
            "phone"
        } else {
            "other"
        }
    }
    /// The phone's own zone, when it plays now (its id).
    fn phone_zone_playing(st: &State) -> Option<String> {
        let z = Self::phone_zone(st)?;
        (z.get("transport").and_then(Value::as_str) == Some("playing"))
            .then(|| z.get("id").and_then(Value::as_str).map(str::to_string))
            .flatten()
    }

    /// The phone's own players playing now: its zone's id, and `browser` for the WebView player.
    fn phone_playing(st: &State) -> Vec<String> {
        let mut v: Vec<String> = Self::phone_zone_playing(st).into_iter().collect();
        if st
            .native_player
            .as_ref()
            .map_or_else(|| st.page.playing(), |n| n.playing || n.opening)
        {
            v.push(media::BROWSER.into());
        }
        v
    }

    /// The session to the app's side when it changed; the cover when it is another; the audio
    /// focus while the phone's own players play (or wait for a call to end).
    fn push(&self) {
        let art = {
            let mut st = self.state();
            // A zone a call paused: any command since ours (from any controller), or another state at
            // that count, means the listener chose; an older poll (`acked < n`) stays queued.
            let zones = std::mem::take(&mut st.zones);
            st.paused_for_now
                .retain(|(z, ours)| media::keep_paused_for_now(zones.get(z.as_str()), *ours));
            st.zones = zones;
            let s = Self::session(&st);
            let changed = !st
                .pushed
                .as_ref()
                .is_some_and(|(shown, at)| shown.plays_on(&s, at.elapsed()));
            if changed {
                st.pushed = Some((s.clone(), Instant::now()));
            }
            let art = (s.art != st.art).then(|| s.art.clone());
            if let Some(a) = &art {
                st.art = a.clone();
            }
            let focus_pending = crate::native::media_player().is_some_and(|p| p.focus_pending());
            let now = media::next_focus(
                st.focus,
                st.native_player.as_ref(),
                focus_pending,
                Self::phone_zone_playing(&st).is_some(),
                !st.paused_for_now.is_empty(),
                pm_out_local::usb_dac::current()
                    .as_ref()
                    .map(|d| d.modes.as_slice()),
            );
            let focus = (now != st.focus).then_some(now);
            if let Some(f) = focus {
                st.focus = f;
            }
            let zone_kind = Self::session_zone_kind(&st, &Self::target(&st));
            let diag_key = (s.active, zone_kind, s.state, s.duration_ms);
            let diag_changed = st.session_diag.as_ref() != Some(&diag_key);
            if diag_changed {
                st.session_diag = Some(diag_key);
            }
            // Handed over under the lock: two pushes at once (the feed, the queues) reach the
            // app's side in the order they were decided (both calls only post to its main thread)
            if diag_changed {
                crate::diag::record(
                    "session",
                    &format!(
                        "active={} zone={} state={} pos_ms={} dur_ms={}",
                        s.active, zone_kind, s.state, s.position_ms, s.duration_ms
                    ),
                );
            }
            if changed {
                self.native.update(&serde_json::to_string(&s).unwrap_or_default());
            }
            if let Some((want, ducks)) = focus {
                crate::diag::record("focus", &format!("request want={want} ducks={ducks}"));
                self.native.focus(want, ducks);
            }
            art
        };
        if let Some(art) = art {
            self.fetch_art(art);
        }
    }

    fn fetch_art(&self, art: Option<String>) {
        let native = self.native.clone();
        let Some(art) = art else {
            return;
        };
        let s = self.state().settings.clone();
        tauri::async_runtime::spawn(async move {
            let bytes = match s {
                Some(s) => media::fetch_art(&art, s.base(), &s.token).await,
                None => None,
            }
            .unwrap_or_default();
            native.art(&art, &bytes);
        });
    }

    /// What the app's side sent.
    async fn handle(self: Arc<Self>, ev: Event) {
        match ev {
            Event::Command(c) => self.command(c).await,
            Event::Page { origin, data } => self.page(&origin, &data).await,
            Event::Focus(change) => self.focus_changed(change).await,
            Event::Noisy => {
                crate::diag::record("focus", "becoming_noisy");
                self.native_notice("pause");
                if let Some(p) = crate::native::media_player() {
                    p.pause_for_focus(false);
                }
                let playing = Self::phone_playing(&self.state());
                self.state().paused_for_now.clear();
                for z in playing {
                    let _ = self.pause(&z).await;
                }
                self.push();
            }
            // Reads only (a burst of key presses: the last counts), apart from the queue
            Event::MediaVolume => self.volume_soon(),
            Event::Resumed => {
                let _ = tauri::async_runtime::spawn_blocking(pm_out_local::exclusive::auto_ask).await;
                {
                    let mut st = self.state();
                    st.pushed = None;
                    // (what the zones were before the app slept says nothing of now)
                    st.lost |= std::mem::take(&mut st.asleep);
                }
                self.check.notify_one();
                self.push();
                self.volume_soon();
            }
            // (never queued: [`Self::send`])
            Event::Asleep => {}
        }
    }

    /// POST to the node; its answer (JSON, or null) when it took it.
    async fn post(&self, url: Option<String>, body: Value) -> Result<Value, ()> {
        let Some(s) = self.state().settings.clone() else {
            return Err(());
        };
        let (Some(url), Some(c)) = (url, crate::node::client().ok()) else {
            return Err(());
        };
        match c.post(url).bearer_auth(&s.token).json(&body).send().await {
            Ok(r) if r.status().is_success() => Ok(crate::node::read_json(r, crate::node::ZONES_MAX)
                .await
                .unwrap_or(Value::Null)),
            Ok(r) => {
                tracing::info!(status = %r.status(), "media controls: the node said no");
                Err(())
            }
            Err(e) => {
                tracing::info!("media controls: the node did not answer: {e}");
                Err(())
            }
        }
    }

    /// A transport command; the zone's state after it, as the node answers.
    async fn transport(&self, zone: &str, body: Value) -> Result<Value, ()> {
        let base = self.state().settings.as_ref().map(|s| s.base().to_string());
        let url = base.and_then(|b| media::zone_url(&b, zone, "transport"));
        self.post(url, body).await
    }

    async fn pause(&self, zone: &str) -> Result<Value, ()> {
        if zone == media::BROWSER {
            if self.state().native_player.is_some() {
                if let Some(p) = crate::native::media_player() {
                    p.pause();
                }
                return Ok(Value::Null);
            }
            self.eval(media::page_action_script("pause", None));
            Ok(Value::Null)
        } else {
            self.transport(zone, serde_json::json!({"action": "pause"})).await
        }
    }

    async fn play(&self, zone: &str) {
        if zone == media::BROWSER {
            if self.state().native_player.is_some() {
                if let Some(p) = crate::native::media_player() {
                    let _ = tauri::async_runtime::spawn_blocking(move || p.play()).await;
                }
                return;
            }
            self.eval(media::page_action_script("play", None));
        } else {
            let _ = self.transport(zone, serde_json::json!({"action": "play"})).await;
        }
    }

    async fn command(&self, c: Command) {
        let zone = Self::target(&self.state());
        if zone == media::BROWSER {
            if self.state().native_player.is_some() {
                self.native_command(c).await;
                self.push();
                return;
            }
            if let Some((a, t)) = c.page_action() {
                self.eval(media::page_action_script(a, t));
            }
            return;
        }
        if let Some(body) = c.transport() {
            // The listener chose: a call's end doesn't play it again
            self.state().paused_for_now.retain(|(z, _)| *z != zone);
            let _ = self.transport(&zone, body).await;
            // The command got through on a connection of its own (or didn't): the one the zones
            // come on may be dead, so what it did is read now
            self.check.notify_one();
            return;
        }
        if let Command::Mute(m) = c {
            let muted = self
                .state()
                .zones
                .get(&zone)
                .and_then(|z| z.get("volume")?.get("muted")?.as_bool())
                .unwrap_or(false);
            let base = self.state().settings.as_ref().map(|s| s.base().to_string());
            let url = base.and_then(|b| media::zone_url(&b, &zone, "volume"));
            let _ = self
                .post(url, serde_json::json!({"volume": {"mute": m.unwrap_or(!muted)}}))
                .await;
            return;
        }
        // A volume key or the system's panel on a zone with a volume of its own
        let body = {
            let mut st = self.state();
            let Some(z) = st.zones.get(&zone) else { return };
            let output = z.get("output").and_then(Value::as_str).unwrap_or("").to_string();
            let level = z.get("volume").cloned().unwrap_or(Value::Null);
            let scale = if crate::player::output_ids().contains(&output) {
                match pm_out_local::media_volume::phone_kind() {
                    Some(pm_model::VolumeKind::Db { min, max, step }) => {
                        Some(media::Scale::Db { min, max, step })
                    }
                    _ => None,
                }
            } else {
                st.scales
                    .get(&output)
                    .copied()
                    .or_else(|| media::Scale::of_level(&level))
            };
            let Some(scale) = scale else { return };
            let body = match c {
                Command::VolumeTo(n) => Some(scale.volume_at(n)),
                Command::VolumeBy(d) => scale.adjust(&level, d),
                _ => None,
            };
            let Some(body) = body else { return };
            // Shown at once; the node's read-back follows (and a refused set puts it back)
            let mut v = level.as_object().cloned().unwrap_or_default();
            v.remove("percent");
            v.remove("db");
            if let Some(o) = body.as_object() {
                v.extend(o.clone());
            }
            let shown = Value::Object(v);
            if let Some(z) = st.zones.get_mut(&zone) {
                z["volume"] = shown.clone();
            }
            (
                body,
                st.settings.as_ref().map(|s| s.base().to_string()),
                level,
                shown,
            )
        };
        let (body, base, was, shown) = body;
        self.push();
        let url = base.and_then(|b| media::zone_url(&b, &zone, "volume"));
        if self
            .post(url, serde_json::json!({ "volume": body }))
            .await
            .is_err()
        {
            // Put back only what this set showed: a newer level (the node's, another
            // controller's) stays
            if let Some(z) = self.state().zones.get_mut(&zone) {
                if z.get("volume") == Some(&shown) {
                    z["volume"] = was;
                }
            }
            self.push();
        }
    }

    async fn set_phone_volume(&self, v: pm_model::Volume) {
        let result = tauri::async_runtime::spawn_blocking(move || {
            let kind = pm_out_local::media_volume::phone_kind();
            pm_out_local::media_volume::phone_set(kind, v)
        })
        .await;
        if let Ok(Err(e)) = result {
            tracing::info!(?e, "native media volume was not set");
        }
        self.send(Event::MediaVolume);
    }

    async fn native_command(&self, c: Command) {
        use pm_model::Volume;
        let Some(p) = crate::native::media_player() else {
            return;
        };
        // Metadata/queue actions still belong to the page; immediate transport and focus
        // entitlement belong to the engine and work with a suspended WebView.
        match c {
            Command::Play => {
                self.native_play(p).await;
            }
            Command::Pause | Command::Stop => {
                self.native_notice("pause");
                p.pause();
            }
            Command::Seek(ms) => {
                self.native_notice("seek");
                p.seek(ms);
            }
            Command::Toggle => {
                let st = p.status();
                if st.transport == pm_app_player::Transport::Playing || st.opening {
                    self.native_notice("pause");
                    p.pause();
                } else {
                    self.native_play(p).await;
                }
            }
            Command::Next | Command::Previous => {
                self.native_notice("queue");
                p.cancel_focus_resume();
                if let Some((action, time)) = c.page_action() {
                    self.eval(media::page_action_script(action, time));
                }
            }
            Command::VolumeTo(_) | Command::VolumeBy(_) => {
                // A fresh hardware read before an adjustment: successive key presses cannot
                // repeatedly adjust a stale UI cache. Android moves shared STREAM_MUSIC itself.
                let v = tauri::async_runtime::spawn_blocking(move || {
                    let kind = pm_out_local::media_volume::phone_kind();
                    let level = pm_out_local::media_volume::phone_read(kind)?;
                    let pm_model::VolumeKind::Db { min, max, step } = kind? else {
                        return None;
                    };
                    let scale = media::Scale::Db { min, max, step };
                    let level = serde_json::to_value(level).ok()?;
                    let body = match c {
                        Command::VolumeTo(n) => Some(scale.volume_at(n)),
                        Command::VolumeBy(d) => scale.adjust(&level, d),
                        _ => None,
                    }?;
                    serde_json::from_value::<Volume>(body).ok()
                })
                .await
                .ok()
                .flatten();
                if let Some(v) = v {
                    self.set_phone_volume(v).await;
                }
            }
            Command::Mute(m) => {
                let mute = match m {
                    Some(m) => Some(m),
                    None => tauri::async_runtime::spawn_blocking(|| {
                        pm_out_local::media_volume::phone_read(pm_out_local::media_volume::phone_kind())
                            .map(|v| !v.muted)
                    })
                    .await
                    .ok()
                    .flatten(),
                };
                if let Some(m) = mute {
                    self.set_phone_volume(Volume::Mute(m)).await;
                }
            }
        }
    }

    /// Keep the page's retry cancellation in step with direct engine commands. The request id
    /// and the page's own command sequence discard a late failure after any newer choice.
    fn native_notice(&self, action: &str) -> u64 {
        let id = {
            let mut st = self.state();
            st.native_request += 1;
            st.native_request
        };
        let detail = serde_json::json!({"id":id,"action":action});
        self.eval(format!(
            "window.dispatchEvent(new CustomEvent('pmdesktop:native-command',{{detail:{detail}}}));"
        ));
        id
    }

    async fn native_play(&self, p: pm_app_player::AppPlayer) {
        let before = p.status();
        if before.url.is_none() {
            // A previous open failed: only the page still has its queue entry and retry policy.
            self.eval(media::page_action_script("play", None));
            return;
        }
        let id = self.native_notice("play");
        let result = tauri::async_runtime::spawn_blocking(move || p.play()).await;
        let error = match result {
            Ok(Err(e)) if !e.overtaken => e,
            Err(e) => pm_app_player::LoadError {
                refused: false,
                overtaken: false,
                taken: false,
                message: format!("the app's play request did not finish: {e}"),
            },
            _ => return,
        };
        let detail = serde_json::json!({"id":id,"url":before.url,"at":before.position_ms as f64 / 1000.0,"error":error});
        self.eval(format!(
            "window.dispatchEvent(new CustomEvent('pmdesktop:native-failed',{{detail:{detail}}}));"
        ));
    }

    async fn page(&self, origin: &str, data: &str) {
        if !self.page_allowed(origin) {
            return;
        }
        match media::parse_page(data) {
            Some(PageMsg::Controlling(z)) => {
                tracing::info!(zone = %z, "media controls: the page controls this zone");
                {
                    let mut st = self.state();
                    if st.controlled.as_deref().unwrap_or(media::BROWSER) != z {
                        if let Some(p) = crate::native::media_player() {
                            p.cancel_focus_resume();
                        }
                        st.native_focus_route = None;
                    }
                    st.controlled = Some(z);
                }
                self.push();
            }
            Some(PageMsg::SetMediaVolume(p)) => {
                let set = tauri::async_runtime::spawn_blocking(move || {
                    pm_out_local::media_volume::set(pm_model::Volume::Percent(p))
                })
                .await;
                if let Ok(Err(e)) = set {
                    tracing::info!("media volume: {e}");
                }
                // The level Android took (its own steps), in its turn
                self.send(Event::MediaVolume);
            }
            Some(PageMsg::SetPhoneVolume(v)) => {
                if crate::native::on() {
                    self.set_phone_volume(v).await;
                }
            }
            Some(PageMsg::Haptic(kind)) => self.native.haptic(kind),
            Some(PageMsg::Player(mut p)) => {
                let mut st = self.state();
                if let Some(n) = &st.native_player {
                    p.keep_song(&st.page, &n.url);
                }
                // An actual WebView fallback clears the native snapshot only once its page
                // state arrives; a stopped native engine cannot expose stale PLAYING meanwhile.
                if !p.native
                    && crate::native::media_player().is_none_or(|p| {
                        let s = p.status();
                        s.url.is_none() && !s.opening && !s.retrying
                    })
                {
                    st.native_player = None;
                }
                st.page = *p;
                drop(st);
                self.push();
            }
            None => tracing::debug!("media controls: a page message that isn't one of ours"),
        }
    }

    async fn focus_changed(&self, change: i64) {
        // Answer prompts according to the held focus request (not a later mode flip).
        let held = self.state().focus;
        let action = media::focus_action_held(change, held);
        crate::diag::record("focus", &format!("change={change} action={action:?}"));
        tracing::info!(change, ?action, "audio focus");
        match action {
            FocusAction::PauseForNow | FocusAction::Pause => {
                self.native_notice("pause");
                if action == FocusAction::Pause {
                    self.state().native_focus_route = None;
                } else {
                    self.state()
                        .native_focus_route
                        .get_or_insert_with(pm_out_local::usb_dac::generation);
                }
                if let Some(p) = crate::native::media_player() {
                    p.pause_for_focus(action == FocusAction::PauseForNow);
                }
                let playing: Vec<String> = Self::phone_zone_playing(&self.state()).into_iter().collect();
                {
                    let mut st = self.state();
                    if action == FocusAction::PauseForNow {
                        for z in &playing {
                            if !st.paused_for_now.iter().any(|(x, _)| x == z) {
                                st.paused_for_now.push((z.clone(), None));
                            }
                        }
                    } else {
                        st.paused_for_now.clear();
                    }
                }
                for z in playing {
                    let answer = self.pause(&z).await;
                    let mut st = self.state();
                    // The command count our pause left: any later one is someone's choice
                    match answer.as_ref().ok().and_then(|v| v.get("acked")?.as_u64()) {
                        Some(a) => {
                            for (x, ours) in st.paused_for_now.iter_mut() {
                                if *x == z && ours.is_none() {
                                    *ours = Some(a);
                                }
                            }
                        }
                        // Not paused (or no answer to tell): never played again by the call's end
                        None => st.paused_for_now.retain(|(x, _)| *x != z),
                    }
                }
            }
            FocusAction::Resume => {
                if let Some(p) = crate::native::media_player() {
                    let route = self.state().native_focus_route.take();
                    if route == Some(pm_out_local::usb_dac::generation()) {
                        if p.focus_pending() {
                            self.native_notice("resume");
                        }
                        p.resume_after_focus();
                    } else {
                        p.cancel_focus_resume();
                    }
                }
                let again = std::mem::take(&mut self.state().paused_for_now);
                for (z, _) in again {
                    self.play(&z).await;
                }
            }
            FocusAction::Nothing => {}
        }
        self.push();
    }

    /// [`Self::media_volume_changed`] on its own task.
    fn volume_soon(self: &Arc<Self>) {
        let me = self.clone();
        tauri::async_runtime::spawn(async move { me.media_volume_changed().await });
    }

    /// Android's media volume changed (a key, the panel, the slider, another route): the page
    /// hears it, and the node reads the phone's own zone's level again at once. Never a set: one
    /// arriving after a newer key press would undo it (louder).
    pub async fn media_volume_changed(&self) {
        let seq = {
            let mut st = self.state();
            st.volume_seq += 1;
            st.volume_seq
        };
        // Key presses come in bursts: the last one counts
        tokio::time::sleep(Duration::from_millis(250)).await;
        if self.state().volume_seq != seq {
            return;
        }
        let read = tauri::async_runtime::spawn_blocking(|| {
            let kind = pm_out_local::media_volume::phone_kind();
            (
                pm_out_local::media_volume::read(),
                media::phone_volume_value(kind, pm_out_local::media_volume::phone_read(kind)),
            )
        })
        .await
        .ok();
        let Some((read, phone)) = read else { return };
        {
            let mut st = self.state();
            if st.volume_seq != seq {
                return;
            }
            st.phone_volume = phone.clone();
        }
        self.eval(format!("if(window.pmDesktop){{window.pmDesktop.phoneVolume={phone};window.dispatchEvent(new Event('pmdesktop:mediavolume'));}}"));
        self.push();
        let Some(v) = read else { return };
        let pm_model::VolumeLevel::Percent(p) = v.level else {
            return;
        };
        self.eval(media::media_volume_script(p));
        // The phone's own zone on Android's media volume: the node reads it from the phone now
        let stale = {
            let st = self.state();
            Self::phone_zone(&st).and_then(|z| {
                let shown = z
                    .get("volume")
                    .and_then(|v| v.get("percent"))
                    .and_then(Value::as_u64);
                let id = z.get("id")?.as_str()?.to_string();
                (shown != Some(u64::from(p))).then_some(id)
            })
        };
        let media = matches!(
            pm_out_local::media_volume::phone_kind(),
            Some(pm_model::VolumeKind::Percent)
        );
        if let (Some(id), true) = (stale, media) {
            let s = self.state().settings.clone();
            let url = s.as_ref().and_then(|s| media::zone_url(s.base(), &id, "volume"));
            if let (Some(s), Some(url), Some(c)) = (s, url, crate::node::client().ok()) {
                if let Err(e) = c.get(url).bearer_auth(&s.token).send().await {
                    tracing::debug!("media controls: the node's read of the phone's level: {e}");
                }
            }
        }
    }

    /// A real document load started: clear page/native session state until the new page reports.
    pub fn page_started(self: &Arc<Self>) {
        {
            let mut st = self.state();
            let st = &mut *st;
            media::page_started(&mut st.page, &mut st.native_player);
        }
        self.push();
    }

    /// A page finished loading (including `history.pushState` navigations): refresh Android's
    /// media volume without clearing SPA session metadata.
    pub fn page_loaded(self: &Arc<Self>) {
        self.volume_soon();
    }

    fn current(&self, gen: u64) -> Option<Settings> {
        let st = self.state();
        (st.feed == gen).then(|| st.settings.clone()).flatten()
    }

    /// The connection to follow, as another try begins; `None` once it is another's turn.
    fn another_try(&self, gen: u64) -> Option<Settings> {
        let mut st = self.state();
        if st.feed != gen {
            return None;
        }
        st.answered = false;
        st.settings.clone()
    }

    /// Follow the node's zones while connected to it (until the next connection).
    async fn feed(self: Arc<Self>, gen: u64) {
        let mut wait = Duration::from_secs(1);
        while let Some(s) = self.another_try(gen) {
            // (the zones matter more than the steps of their volume: not long)
            let _ = tokio::time::timeout(Duration::from_secs(4), self.load_scales(&s, gen)).await;
            let r = if s.base().starts_with("http://") {
                self.events(&s, gen).await
            } else {
                self.poll(&s, gen).await
            };
            if let Err(e) = r {
                tracing::info!("media controls: the node's events: {e}");
            }
            if self.current(gen).is_none() {
                return;
            }
            if self.state().answered {
                wait = Duration::from_secs(1);
            } else {
                // A whole try without the zones: what plays there isn't known any more
                self.state().lost = true;
                self.push();
                wait = (wait * 2).min(Duration::from_secs(30));
            }
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = self.check.notified() => {}
            }
        }
    }

    /// Every zone as the node says it now.
    fn zones_now(&self, zones: Vec<Value>) {
        let mut st = self.state();
        st.zones = zones
            .into_iter()
            .filter_map(|z| Some((z.get("id")?.as_str()?.to_string(), z)))
            .collect();
        st.answered = true;
        st.lost = false;
    }

    async fn load_scales(&self, s: &Settings, gen: u64) {
        let asked = {
            let mut st = self.state();
            // (for a node that is not followed any more)
            if st.feed != gen {
                return;
            }
            // Only the owner sees the outputs: for anyone else the scales come from the levels themselves
            if s.listener() {
                st.scales.clear();
                return;
            }
            st.scales.ask()
        };
        let url = format!("{}/v1/outputs", s.base().trim_end_matches('/'));
        let Some(c) = crate::node::client().ok() else {
            return;
        };
        let Ok(r) = c.get(url).bearer_auth(&s.token).send().await else {
            return;
        };
        if !r.status().is_success() {
            return;
        }
        let Ok(list) = crate::node::read_json::<Vec<Value>>(r, crate::node::OUTPUTS_MAX).await else {
            return;
        };
        let scales = list
            .iter()
            .filter_map(|o| {
                let id = o.get("id")?.as_str()?.to_string();
                let caps = o.get("live_caps").or_else(|| o.get("caps"))?;
                Some((id, media::Scale::from_caps(caps.get("hw_volume")?)?))
            })
            .collect();
        self.state().scales.put(asked, scales);
    }

    /// One event-stream connection, until it ends, falls silent or another connection begins.
    async fn events(self: &Arc<Self>, s: &Settings, gen: u64) -> Result<(), String> {
        let heard = |h: Heard| {
            match h {
                Heard::Snapshot(zones) => self.zones_now(zones),
                Heard::Zone(z) => {
                    if let Some(id) = z.get("id").and_then(Value::as_str).map(str::to_string) {
                        self.state().zones.insert(id, z);
                    }
                }
                Heard::Removed(id) => {
                    self.state().zones.remove(&id);
                }
                Heard::Outputs => {
                    let (me, s) = (self.clone(), s.clone());
                    tauri::async_runtime::spawn(async move {
                        me.load_scales(&s, gen).await;
                        me.push();
                    });
                    return;
                }
            }
            self.push();
        };
        let wanted = || self.current(gen).is_some();
        let limits = media_feed::LIMITS;
        media_feed::follow(s.base(), s.origin(), &s.token, limits, &self.check, wanted, heard).await
    }

    /// An https node: its zones every 3 s instead (the app speaks plain ws:// only).
    async fn poll(&self, s: &Settings, gen: u64) -> Result<(), String> {
        let url = format!("{}/v1/zones", s.base().trim_end_matches('/'));
        let c = crate::node::client().map_err(|e| e.to_string())?;
        while self.current(gen).is_some() {
            let r = c
                .get(&url)
                .bearer_auth(&s.token)
                .send()
                .await
                .map_err(|e| e.to_string())?
                .error_for_status()
                .map_err(|e| e.to_string())?;
            if !r.status().is_success() {
                return Err(format!("The node answered {}", r.status().as_u16()));
            }
            let zones: Vec<Value> = crate::node::read_json(r, crate::node::ZONES_MAX).await?;
            self.zones_now(zones);
            self.push();
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(3)) => {}
                _ = self.check.notified() => {}
            }
        }
        Ok(())
    }
}
