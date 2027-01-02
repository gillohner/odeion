//! The page's own player ("This phone") played by the app itself (`pm-app-player`), on Android:
//! the node's stream or file is decoded here and played through the phone's output with the same
//! path choice as the phone's own zone (Auto, bit-perfect, Exclusive USB, shared), instead of
//! through the web view's `<audio>`, which always goes through Android's mixer.
//!
//! The page calls the `native_*` commands (only those: the node's origin gets a capability for
//! them and nothing else, see [`allow_page`]), and hears the player's [`Status`] as a
//! `pmdesktop:native` event. The player takes the phone's output through the endpoint's owner, so
//! it and the node's zone on the same output never play at once.

use pm_app_player::{AppPlayer, LoadError, Status};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Manager};

/// Commands always safe to allow on the app's node/offline/phone page, even without `PLAYER`.
const DIAG_COMMANDS: &[&str] = &[
    "playback_log",
    "playback_share",
    "update_state",
    "update_check",
    "update_install",
    "node_leave",
];

/// The commands the node's page (and the offline page) may call: the player's, the playback log's,
/// the app's own update's (src/update.rs), leaving the node, and the downloads' (src/offline.rs).
/// build.rs lists them with the connect page's in the app's manifest; [`allow_page`] allows only
/// these for the page's origin.
pub const PAGE_COMMANDS: &[&str] = &[
    "native_load",
    "native_ahead",
    "native_play",
    "native_pause",
    "native_seek",
    "native_stop",
    "native_status",
    "playback_log",
    "playback_share",
    "update_state",
    "update_check",
    "update_install",
    "node_leave",
    "downloads_state",
    "downloads_keep",
    "downloads_remove_all",
    "downloads_limit",
];

static PLAYER: OnceLock<AppPlayer> = OnceLock::new();
/// The origins the page may play from: the node's in use (its address, or the tunnel's) and the
/// offline page's. Each is replaced when it changes, so an old node's page plays nothing here.
static ORIGINS: Mutex<Origins> = Mutex::new(Origins {
    node: None,
    offline: None,
    phone: None,
});

struct Origins {
    node: Option<String>,
    offline: Option<String>,
    /// Phone mode's page (src/phone.rs).
    phone: Option<String>,
}

impl Origins {
    fn has(&self, origin: &str) -> bool {
        [&self.node, &self.offline, &self.phone]
            .into_iter()
            .flatten()
            .any(|o| o == origin)
    }
}

/// Which page [`allow_page`] is for.
#[derive(Clone, Copy)]
pub enum Page {
    Node,
    Offline,
    /// Phone mode's page: also [`crate::phone::PHONE_COMMANDS`] (Android only).
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    Phone,
}
/// Whether the player said it plays (PlayerService keeps the app awake for it).
static PLAYING: AtomicBool = AtomicBool::new(false);

/// Whether the app plays the page's music itself on this platform (Android only for now; the
/// desktop app's page keeps `<audio>`).
pub fn on() -> bool {
    cfg!(target_os = "android") && PLAYER.get().is_some()
}

/// The single engine also serves Android's session/focus controls while the page sleeps.
#[cfg(target_os = "android")]
pub(crate) fn media_player() -> Option<AppPlayer> {
    PLAYER.get().cloned()
}

/// The player on the endpoint's output (the phone has one), with the endpoint's owner.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub fn start(app: &AppHandle, endpoint: &Arc<pm_endpoint::Endpoint>) {
    let Some(output) = endpoint
        .outputs
        .list()
        .first()
        .and_then(|o| endpoint.outputs.get(&o.id))
    else {
        tracing::warn!("no output for the app's own player");
        return;
    };
    let player = AppPlayer::new(output, endpoint.owner().clone());
    let handle = app.clone();
    player.on_change(Arc::new(move |st: &Status| push(&handle, st)));
    if PLAYER.set(player).is_err() {
        tracing::debug!("the app's own player was already there");
    }
}

/// Songs downloaded to this device play from their copy (no network: offline, or saving mobile
/// data), for the node in use and the offline page.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub fn play_downloads(app: &AppHandle) {
    let Some(p) = PLAYER.get() else { return };
    let app = app.clone();
    p.sources().set_local(Some(Box::new(move |url: &str| {
        let (id, offline) = kept_track_id(url, &ORIGINS.lock().unwrap_or_else(|e| e.into_inner()))?;
        let state = app.state::<crate::AppState>();
        let node_id = state.current()?.downloads_id();
        // While the node answers, only an original stands in for its stream (a smaller copy is
        // what plays offline)
        state.offline.as_ref()?.track_file(&node_id, id, !offline)
    })));
}

/// The library song a URL is the node's file of (`/v1/library/tracks/{id}/file` on the node's
/// origin in use, or the offline page's), and whether it is the offline page's.
fn kept_track_id(url: &str, origins: &Origins) -> Option<(i64, bool)> {
    let u = url::Url::parse(url).ok()?;
    let id: i64 = u
        .path()
        .strip_prefix("/v1/library/tracks/")?
        .strip_suffix("/file")?
        .parse()
        .ok()?;
    let origin = u.origin().ascii_serialization();
    if !origins.has(&origin) {
        return None;
    }
    Some((id, origins.offline.as_deref() == Some(origin.as_str())))
}

/// Whether the app's own player plays now (the way back from offline waits for it).
pub fn playing() -> bool {
    PLAYING.load(Ordering::SeqCst)
}

/// The page hears the player (and the player service whether it plays).
fn push(app: &AppHandle, st: &Status) {
    #[cfg(target_os = "android")]
    if let Some(m) = crate::media_live::get() {
        m.native_changed(st);
    }
    let active = st.transport == pm_app_player::Transport::Playing || st.opening || st.retrying;
    let playing = st.transport == pm_app_player::Transport::Playing;
    let diag = diag_line(st);
    let transport_changed = LAST_TRANSPORT
        .get_or_init(|| Mutex::new(String::new()))
        .lock()
        .map(|mut prev| {
            let changed = *prev != diag;
            if changed {
                *prev = diag.clone();
            }
            changed
        })
        .unwrap_or(false);
    if transport_changed {
        crate::diag::record("transport", &diag);
    }
    let line = log_line(st);
    let edge_changed = PLAYING.swap(active, Ordering::SeqCst) != active;
    if edge_changed {
        #[cfg(target_os = "android")]
        crate::android::app_playing(app, active);
        LOGGED_HERE.store(st.from_device, Ordering::SeqCst);
        tracing::info!("{}", line);
    } else if transport_changed {
        LOGGED_HERE.store(st.from_device, Ordering::SeqCst);
        tracing::info!("{}", line);
    } else if playing && st.from_device != LOGGED_HERE.swap(st.from_device, Ordering::SeqCst) {
        tracing::info!("{}", line);
    } else if playing && LOGGED.swap(st.position_ms / 5_000, Ordering::SeqCst) != st.position_ms / 5_000 {
        // Where it is every 5 s (tools/android-endpoint.py measures the pace from these)
        tracing::info!(position_ms = st.position_ms, "the app's own player at");
    }
    if let Some(w) = app.get_webview_window(crate::MAIN) {
        let _ = w.eval(event_script(st));
    }
}

/// Last formatted transport status line recorded in [`crate::diag`].
static LAST_TRANSPORT: OnceLock<Mutex<String>> = OnceLock::new();

/// Whether the last song logged played from the device's copy.
static LOGGED_HERE: AtomicBool = AtomicBool::new(false);
/// Which 5 s stretch the position was last logged in.
static LOGGED: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(u64::MAX);

fn scrub_diag_error(err: &str, device_name: Option<&str>) -> String {
    for marker in [
        " is no longer where this phone plays",
        " was unplugged",
        " is not where Android plays",
        " went back to Android",
        " went while going back to Android",
        " is going back to Android",
    ] {
        if err.contains(marker) {
            return "output device gone".to_string();
        }
    }
    if err.starts_with("open ")
        || err.starts_with("write to ")
        || err.starts_with("flush: ")
        || err.starts_with("drain: ")
    {
        return "output device error".to_string();
    }
    let mut s = err.to_string();
    if let Some(name) = device_name.filter(|n| !n.is_empty()) {
        s = s.replace(name, "usb");
    }
    s
}

fn format_line(st: &Status, include_device_name: bool) -> String {
    let what = st
        .url
        .as_deref()
        .and_then(|u| url::Url::parse(u).ok())
        .map(|u| u.path().to_string())
        .unwrap_or_default();
    let path = st.now_playing.as_ref().map(|np| {
        format!(
            ", {} -> {}, path {}",
            np.source_format,
            np.output_format,
            serde_json::to_value(np.signal_path.headline())
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_default()
        )
    });
    let dev = st.device.as_ref().map(|d| {
        let name = if include_device_name {
            d.name.as_str()
        } else {
            "usb"
        };
        format!(
            ", to {name} ({:?}{})",
            d.mode,
            if d.confirmed { ", confirmed" } else { "" }
        )
    });
    let here = if st.from_device { ", from this device" } else { "" };
    let state_label = if st.opening && st.transport != pm_app_player::Transport::Playing {
        "opening".to_string()
    } else {
        serde_json::to_value(st.transport)
            .ok()
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_default()
    };
    let err = st.error.as_deref().map(|e| {
        if include_device_name {
            format!(" ({e})")
        } else {
            format!(
                " ({})",
                scrub_diag_error(e, st.device.as_ref().map(|d| d.name.as_str()))
            )
        }
    });
    format!(
        "the app's own player: {} {what}{here}{}{}{}",
        state_label,
        path.unwrap_or_default(),
        dev.unwrap_or_default(),
        err.unwrap_or_default(),
    )
}

/// "the app's own player: playing /v1/library/tracks/3/file, 44.1 kHz/16 → 44.1 kHz/16, path
/// bit_perfect, to FiiO KA17 (bit_perfect)" (the URL's path only: its query has the token).
fn log_line(st: &Status) -> String {
    format_line(st, true)
}

/// Same transport line for the shareable playback log, without the hardware device name.
fn diag_line(st: &Status) -> String {
    format_line(st, false)
}

fn event_script(st: &Status) -> String {
    format!(
        "window.dispatchEvent(new CustomEvent('pmdesktop:native',{{detail:{}}}));",
        serde_json::to_string(st).unwrap_or_else(|_| "null".into())
    )
}

/// A page (re)loads: the player stops with the page that played it, as `<audio>` would.
pub fn page_changed() {
    if let Some(p) = PLAYER.get() {
        // A first load has no URL yet; stopping still invalidates its generation and focus
        // entitlement so a page that has gone away cannot start it later.
        p.stop();
    }
}

/// Escape colons in an IPv6 bracketed host (`http://[::1]:7788` -> `http://[\:\:1]:7788/*`)
/// so `urlpattern` does not reject `:` as a malformed named parameter and panic `tauri-utils`.
fn remote_pattern(origin: &str) -> String {
    let base = origin.trim_end_matches('/');
    let Some((scheme, rest)) = base.split_once("://") else {
        return format!("{base}/*");
    };
    let escaped = if let Some(after_open) = rest.strip_prefix('[') {
        if let Some((addr, tail)) = after_open.split_once(']') {
            format!("[{}]{tail}", addr.replace(':', "\\:"))
        } else {
            rest.to_string()
        }
    } else {
        rest.to_string()
    };
    format!("{scheme}://{escaped}/*")
}

/// Whether `page` belongs to the node, offline, or phone origin currently allowed.
pub(crate) fn page_allowed(page: &str) -> bool {
    let Some(origin) = url::Url::parse(page)
        .ok()
        .filter(|u| matches!(u.scheme(), "http" | "https"))
        .map(|u| u.origin().ascii_serialization())
    else {
        return false;
    };
    ORIGINS.lock().unwrap_or_else(|e| e.into_inner()).has(&origin)
}

/// Reject IPC calls from pages that are no longer the active node, offline, or phone origin.
pub(crate) fn check_page(webview: &tauri::Webview) -> Result<(), String> {
    let page = webview.url().map(|u| u.to_string()).unwrap_or_default();
    if page_allowed(&page) {
        Ok(())
    } else {
        Err("this page cannot use this part of the app".into())
    }
}

static GRANTED: Mutex<Vec<(String, u8)>> = Mutex::new(Vec::new());

fn page_slot(o: &mut Origins, page: Page) -> &mut Option<String> {
    match page {
        Page::Node => &mut o.node,
        Page::Offline => &mut o.offline,
        Page::Phone => &mut o.phone,
    }
}

/// Clear the allowed origin slot for `page` when leaving that page/stopping its server.
pub fn leave_page(page: Page) {
    let mut o = ORIGINS.lock().unwrap_or_else(|e| e.into_inner());
    *page_slot(&mut o, page) = None;
}

/// The page at `origin` may use the player (the node's page, or the offline page, each in place
/// of the one before): its own URLs may play, and its origin gets a capability for
/// [`PAGE_COMMANDS`] (or [`DIAG_COMMANDS`] when the player is off) plus [`crate::phone::PHONE_COMMANDS`]
/// for phone mode; desktop builds grant `node_leave` for the active node/offline page. Tauri keeps
/// a capability once added; the commands check the origin.
pub fn allow_page(app: &AppHandle, origin: &str, page: Page) {
    if origin.is_empty() {
        return;
    }
    let cmds = commands_for_platform(page, on(), cfg!(target_os = "android"));
    if cmds.is_empty() {
        return;
    }
    let role = page as u8;
    {
        let mut o = ORIGINS.lock().unwrap_or_else(|e| e.into_inner());
        *page_slot(&mut o, page) = Some(origin.to_string());
    }
    {
        let mut granted = GRANTED.lock().unwrap_or_else(|e| e.into_inner());
        if granted.iter().any(|(o, r)| o == origin && *r == role) {
            return;
        }
        granted.push((origin.to_string(), role));
    }
    let cap_name = format!("page-player-{role}-{origin}");
    let mut cap = tauri::ipc::CapabilityBuilder::new(cap_name)
        .remote(remote_pattern(origin))
        .window(crate::MAIN);
    for c in cmds {
        cap = cap.permission(format!("allow-{}", c.replace('_', "-")));
    }
    if let Err(e) = app.add_capability(cap) {
        tracing::warn!(%origin, "the page can't reach the app's commands: {e}");
    }
}

fn commands_for_platform(page: Page, player_on: bool, android: bool) -> Vec<&'static str> {
    if !android {
        return match page {
            Page::Node | Page::Offline => vec!["node_leave"],
            Page::Phone => Vec::new(),
        };
    }
    commands_for(page, player_on)
}

fn commands_for(page: Page, player_on: bool) -> Vec<&'static str> {
    let base: &[&str] = if player_on { PAGE_COMMANDS } else { DIAG_COMMANDS };
    let phone: &[&str] = match page {
        Page::Phone => crate::phone::PHONE_COMMANDS,
        _ => &[],
    };
    base.iter()
        .copied()
        .filter(|c| !(matches!(page, Page::Phone) && *c == "node_leave"))
        .chain(phone.iter().copied())
        .collect()
}

/// Whether the page at `page` may play `url`: the URL is on the page's own origin, and that is
/// the node's in use or the offline page's.
fn may_play(url: &str, page: &str, origins: &Origins) -> bool {
    let origin = |s: &str| {
        url::Url::parse(s)
            .ok()
            .map(|u| (u.scheme().to_string(), u.origin().ascii_serialization()))
    };
    match (origin(url), origin(page)) {
        (Some((scheme, u)), Some((_, p))) => {
            matches!(scheme.as_str(), "http" | "https") && u == p && origins.has(&u)
        }
        _ => false,
    }
}

fn player() -> Result<&'static AppPlayer, String> {
    PLAYER.get().ok_or_else(|| "the app's player is off".into())
}

fn checked(url: &str, page: &tauri::Webview) -> Result<(), String> {
    let page = page.url().map(|u| u.to_string()).unwrap_or_default();
    if may_play(url, &page, &ORIGINS.lock().unwrap_or_else(|e| e.into_inner())) {
        Ok(())
    } else {
        Err("only the node's own streams play here".into())
    }
}

fn failed(message: impl Into<String>) -> LoadError {
    LoadError {
        refused: false,
        overtaken: false,
        taken: false,
        message: message.into(),
    }
}

/// Not for the app's player at all (it is off, or the URL isn't the page's node's): the page
/// plays it itself.
fn not_here(message: impl Into<String>) -> LoadError {
    LoadError {
        refused: true,
        overtaken: false,
        taken: false,
        message: message.into(),
    }
}

/// Play `url` from `at_ms`, `ahead` after it. `Err` with `refused`: something the app can't play
/// itself (the page plays it); else why it didn't start (the page tries again).
#[tauri::command]
pub async fn native_load(
    webview: tauri::Webview,
    url: String,
    at_ms: Option<u64>,
    ahead: Option<String>,
) -> Result<(), LoadError> {
    checked(&url, &webview).map_err(not_here)?;
    let ahead = ahead.filter(|a| checked(a, &webview).is_ok());
    let p = player().map_err(not_here)?.clone();
    #[cfg(target_os = "android")]
    crate::android::resume_player_service(webview.app_handle());
    tauri::async_runtime::spawn_blocking(move || p.load(&url, at_ms.unwrap_or(0), ahead.as_deref()))
        .await
        .map_err(|e| failed(e.to_string()))?
}

pub(crate) fn stop_player() -> Result<(), String> {
    player()?.stop();
    Ok(())
}

#[tauri::command]
pub fn native_ahead(webview: tauri::Webview, url: Option<String>) -> Result<(), String> {
    check_page(&webview)?;
    let url = url.filter(|u| checked(u, &webview).is_ok());
    player()?.ahead(url.as_deref());
    Ok(())
}

#[tauri::command]
pub async fn native_play(webview: tauri::Webview) -> Result<(), LoadError> {
    check_page(&webview).map_err(failed)?;
    let p = player().map_err(failed)?.clone();
    tauri::async_runtime::spawn_blocking(move || p.play())
        .await
        .map_err(|e| failed(e.to_string()))?
}

#[tauri::command]
pub fn native_pause(webview: tauri::Webview) -> Result<(), String> {
    check_page(&webview)?;
    player()?.pause();
    Ok(())
}

#[tauri::command]
pub fn native_seek(webview: tauri::Webview, ms: u64) -> Result<(), String> {
    check_page(&webview)?;
    player()?.seek(ms);
    Ok(())
}

#[tauri::command]
pub fn native_stop(webview: tauri::Webview) -> Result<(), String> {
    check_page(&webview)?;
    stop_player()
}

#[tauri::command]
pub fn native_status(webview: tauri::Webview) -> Result<Status, String> {
    check_page(&webview)?;
    Ok(player()?.status())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_pages_own_origins_play() {
        let o = Origins {
            node: Some("http://192.168.1.5:7788".into()),
            offline: Some("http://127.0.0.1:41234".into()),
            phone: None,
        };
        let node = "http://192.168.1.5:7788/album/lib-7";
        let offline = "http://127.0.0.1:41234/downloads";
        assert!(may_play(
            "http://192.168.1.5:7788/v1/library/tracks/3/file?token=x",
            node,
            &o
        ));
        assert!(may_play(
            "http://127.0.0.1:41234/v1/library/tracks/3/file",
            offline,
            &o
        ));
        // Another origin than the page's own, even an allowed one
        assert!(!may_play(
            "http://127.0.0.1:41234/v1/library/tracks/3/file",
            node,
            &o
        ));
        assert!(!may_play(
            "http://192.168.1.5:7789/v1/library/tracks/3/file",
            node,
            &o
        ));
        assert!(!may_play(
            "http://other.example/x.flac",
            "http://other.example/",
            &o
        ));
        assert!(!may_play("file:///data/x.flac", node, &o));
        assert!(
            !may_play("/v1/library/tracks/3/file", node, &o),
            "absolute URLs only"
        );
        // An old node's page, after another node was connected
        let now = Origins {
            node: Some("http://192.168.1.9:7788".into()),
            offline: None,
            phone: None,
        };
        assert!(!may_play("http://192.168.1.5:7788/x", node, &now));
    }

    static ORIGINS_TEST_SERIAL: Mutex<()> = Mutex::new(());

    #[test]
    fn leave_page_clears_slot_so_stale_origin_is_rejected() {
        let _one = ORIGINS_TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let saved = {
            let mut o = ORIGINS.lock().unwrap_or_else(|e| e.into_inner());
            let prev = o.offline.clone();
            o.offline = Some("http://127.0.0.1:41555".into());
            prev
        };
        assert!(page_allowed("http://127.0.0.1:41555/downloads"));
        leave_page(Page::Offline);
        let rejected = !page_allowed("http://127.0.0.1:41555/downloads");
        ORIGINS.lock().unwrap_or_else(|e| e.into_inner()).offline = saved;
        assert!(rejected);
    }

    #[test]
    fn the_event_carries_the_status_as_data() {
        let st = Status {
            url: Some("http://n/x?</script>'\"".into()),
            transport: pm_app_player::Transport::Playing,
            opening: false,
            retrying: false,
            position_ms: 5,
            duration_ms: None,
            ended: 2,
            advanced: 1,
            error: None,
            missed_seeks: 0,
            refused: None,
            taken: false,
            broke: false,
            from_device: false,
            now_playing: None,
            output: pm_app_player::OutputId::new("cpal", "Speaker or headphones"),
            device: None,
        };
        let s = event_script(&st);
        assert!(s.starts_with("window.dispatchEvent(new CustomEvent('pmdesktop:native',{detail:{"));
        assert!(s.contains(r#""url":"http://n/x?</script>'\"""#), "{s}");
        assert!(s.contains(r#""transport":"playing""#) && s.contains(r#""ended":2"#));
    }

    #[test]
    fn the_log_line_names_the_path_never_the_token() {
        let f = pm_model::AudioFormat::pcm(44_100, 16, 2);
        let mut path = pm_model::SignalPath::new();
        path.push(pm_model::PathStage::passthrough("decode", f));
        let st = Status {
            url: Some("http://192.168.1.5:7788/v1/library/tracks/3/file?token=secret-token".into()),
            transport: pm_app_player::Transport::Playing,
            opening: false,
            retrying: false,
            position_ms: 0,
            duration_ms: Some(1000),
            ended: 0,
            advanced: 0,
            error: None,
            missed_seeks: 0,
            refused: None,
            taken: false,
            broke: false,
            from_device: false,
            now_playing: Some(pm_app_player::Playing {
                source_format: f,
                output_format: f,
                signal_path: path,
                format: None,
            }),
            output: pm_app_player::OutputId::new("cpal", "Speaker or headphones"),
            device: None,
        };
        let l = log_line(&st);
        assert!(
            l.starts_with("the app's own player: playing /v1/library/tracks/3/file, "),
            "{l}"
        );
        assert!(l.contains("path bit_perfect"), "{l}");
        assert!(!l.contains("secret-token"), "{l}");
        let here = log_line(&Status {
            from_device: true,
            ..st.clone()
        });
        assert!(
            here.contains("/v1/library/tracks/3/file, from this device, "),
            "{here}"
        );
        let opening = log_line(&Status {
            transport: pm_app_player::Transport::Stopped,
            opening: true,
            ..st
        });
        assert!(
            opening.starts_with("the app's own player: opening /v1/library/tracks/3/file, "),
            "{opening}"
        );
    }

    #[test]
    fn phone_page_keeps_phone_leave_even_without_player() {
        let cmds = commands_for(Page::Phone, false);
        assert!(cmds.contains(&"playback_log"));
        assert!(cmds.contains(&"playback_share"));
        assert!(cmds.contains(&"update_check"), "updates don't need the player");
        assert!(cmds.contains(&"phone_leave"));
        assert!(!cmds.contains(&"node_leave"));
        assert!(!cmds.contains(&"native_load"));
        let node_cmds = commands_for(Page::Node, false);
        assert!(!node_cmds.contains(&"phone_leave"));
        assert!(node_cmds.contains(&"node_leave"));
        let node_on = commands_for(Page::Node, true);
        assert!(node_on.contains(&"node_leave"));
        let desktop_node = commands_for_platform(Page::Node, false, false);
        assert_eq!(desktop_node, ["node_leave"]);
        let phone_on = commands_for(Page::Phone, true);
        assert!(phone_on.contains(&"native_load"));
        assert!(phone_on.contains(&"phone_leave"));
        assert!(!phone_on.contains(&"node_leave"));
    }

    #[test]
    fn only_the_nodes_file_urls_map_to_a_copy() {
        let o = Origins {
            node: Some("http://192.168.1.5:7788".into()),
            offline: Some("http://127.0.0.1:41234".into()),
            phone: None,
        };
        assert_eq!(
            kept_track_id("http://192.168.1.5:7788/v1/library/tracks/3/file?token=x", &o),
            Some((3, false))
        );
        assert_eq!(
            kept_track_id("http://127.0.0.1:41234/v1/library/tracks/3/file", &o),
            Some((3, true))
        );
        for no in [
            "http://192.168.1.9:7788/v1/library/tracks/3/file",
            "http://192.168.1.5:7788/v1/library/tracks/3/download",
            "http://192.168.1.5:7788/v1/library/tracks/x/file",
            "http://192.168.1.5:7788/x/v1/library/tracks/3/file",
            "http://192.168.1.5:7788/v1/sources/tidal/stream/3",
            "not a url",
        ] {
            assert_eq!(kept_track_id(no, &o), None, "{no}");
        }
    }

    #[test]
    fn remote_pattern_escapes_ipv6_origins_for_tauri_urlpattern() {
        for (origin, sample) in [
            ("http://[::1]:7788", "http://[::1]:7788/v1/info"),
            ("http://[fd00::5]:7788", "http://[fd00::5]:7788/settings"),
            ("https://[2001:db8::1]", "https://[2001:db8::1]/"),
            ("http://192.168.1.10:7788", "http://192.168.1.10:7788/v1/info"),
        ] {
            let pat = remote_pattern(origin);
            let parsed: tauri::utils::acl::RemoteUrlPattern = pat
                .parse()
                .unwrap_or_else(|e| panic!("pattern {pat} rejected: {e}"));
            assert!(
                parsed.test(&url::Url::parse(sample).unwrap()),
                "{pat} vs {sample}"
            );
            assert!(
                !parsed.test(&url::Url::parse("http://other.example:7788/").unwrap()),
                "{pat}"
            );
        }
    }

    #[test]
    fn diag_line_omits_usb_dac_name() {
        let f = pm_model::AudioFormat::pcm(44_100, 16, 2);
        let mut path = pm_model::SignalPath::new();
        path.push(pm_model::PathStage::passthrough("decode", f));
        let st = Status {
            url: Some("http://192.168.1.5:7788/v1/library/tracks/3/file?token=secret-token".into()),
            transport: pm_app_player::Transport::Playing,
            opening: false,
            retrying: false,
            position_ms: 0,
            duration_ms: Some(1000),
            ended: 0,
            advanced: 0,
            error: None,
            missed_seeks: 0,
            refused: None,
            taken: false,
            broke: false,
            from_device: false,
            now_playing: Some(pm_app_player::Playing {
                source_format: f,
                output_format: f,
                signal_path: path,
                format: None,
            }),
            output: pm_app_player::OutputId::new("cpal", "Speaker"),
            device: Some(pm_app_player::OutputDevice {
                name: "FiiO KA17".into(),
                kind: pm_app_player::DeviceKind::UsbDac,
                summary: "FiiO KA17".into(),
                rates: vec![44_100],
                bits: vec![16],
                max_rate: 44_100,
                max_bits: 16,
                channels: 2,
                hardware_volume: false,
                mode: pm_app_player::DeviceMode::BitPerfect,
                modes: vec![pm_app_player::DeviceMode::BitPerfect],
                confirmed: true,
                format: Some(f),
                ..Default::default()
            }),
        };
        assert!(log_line(&st).contains("to FiiO KA17"), "{}", log_line(&st));
        let diag = diag_line(&st);
        assert!(!diag.contains("FiiO"), "{diag}");
        assert!(diag.contains("to usb (BitPerfect, confirmed)"), "{diag}");
        let gone_err = diag_line(&Status {
            device: None,
            error: Some("FiiO KA17 is no longer where this phone plays: paused".into()),
            ..st.clone()
        });
        assert!(
            !gone_err.contains("FiiO") && gone_err.contains("(output device gone)"),
            "{gone_err}"
        );
        let unplug_err = diag_line(&Status {
            device: None,
            error: Some("FiiO KA17 was unplugged".into()),
            ..st
        });
        assert!(
            !unplug_err.contains("FiiO") && unplug_err.contains("(output device gone)"),
            "{unplug_err}"
        );
    }

    #[test]
    fn diag_line_uses_fixed_text_for_any_output_or_dac_error() {
        let st = Status {
            url: Some("http://192.168.1.5:7788/v1/library/tracks/3/file?token=secret".into()),
            transport: pm_app_player::Transport::Paused,
            opening: false,
            retrying: false,
            position_ms: 0,
            duration_ms: Some(1000),
            ended: 0,
            advanced: 0,
            error: None,
            missed_seeks: 0,
            refused: None,
            taken: false,
            broke: false,
            from_device: false,
            now_playing: None,
            output: pm_app_player::OutputId::new("cpal", "Speaker"),
            device: None,
        };
        for msg in [
            "FiiO KA17 is no longer where this phone plays: paused",
            "FiiO KA17 was unplugged",
            "FiiO KA17 is not where Android plays now (busy)",
            "FiiO KA17 went back to Android",
            "FiiO KA17 went while going back to Android",
            "FiiO KA17 is going back to Android: press Play again in a moment",
        ] {
            let line = diag_line(&Status {
                error: Some(msg.into()),
                ..st.clone()
            });
            assert!(!line.contains("FiiO"), "{msg} -> {line}");
            assert!(
                line.contains("(output device gone)"),
                "expected fixed text for '{msg}': {line}"
            );
        }
        for err_msg in [
            "open cpal: FiiO KA17 busy",
            "write to usb:1: timed out",
            "flush: FiiO KA17 unplugged",
            "drain: USB audio error",
        ] {
            let line = diag_line(&Status {
                error: Some(err_msg.into()),
                ..st.clone()
            });
            assert!(!line.contains("FiiO"), "{err_msg} -> {line}");
            assert!(
                line.contains("(output device error)"),
                "expected fixed text for '{err_msg}': {line}"
            );
        }
    }

    #[test]
    fn page_allowed_checks_active_origins() {
        let _one = ORIGINS_TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let mut guard = ORIGINS.lock().unwrap_or_else(|e| e.into_inner());
        let saved = std::mem::replace(
            &mut *guard,
            Origins {
                node: Some("http://127.0.0.1:7788".into()),
                offline: Some("http://127.0.0.1:41234".into()),
                phone: Some("http://127.0.0.1:41235".into()),
            },
        );
        drop(guard);
        let ok_node = page_allowed("http://127.0.0.1:7788/settings");
        let ok_off = page_allowed("http://127.0.0.1:41234/");
        let ok_phone = page_allowed("http://127.0.0.1:41235/settings");
        let bad_other = page_allowed("http://192.168.1.99:7788/settings");
        let bad_scheme = page_allowed("tauri://localhost/index.html");
        *ORIGINS.lock().unwrap_or_else(|e| e.into_inner()) = saved;
        assert!(ok_node && ok_off && ok_phone);
        assert!(!bad_other && !bad_scheme);
    }

    /// Every page command is in the app's manifest (build.rs), or its capability names nothing.
    #[test]
    fn the_manifest_lists_the_page_commands() {
        let build = include_str!("../build.rs");
        for c in PAGE_COMMANDS
            .iter()
            .chain(DIAG_COMMANDS)
            .chain(crate::phone::PHONE_COMMANDS)
        {
            assert!(build.contains(&format!("\"{c}\"")), "{c} missing from build.rs");
        }
    }
}
