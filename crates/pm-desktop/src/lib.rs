//! The Odeion app: one native window around the node's web UI (the same UI
//! on every platform), built with Tauri 2 for macOS, Windows, Linux and
//! Android. The window starts on a small connect page (`ui/`): approving in
//! Pubky Ring lets the app find the node's address and token through the
//! owner's homeserver, or an address and token are typed by hand. Once
//! connected the window shows the node's own page.
//!
//! The app is also a player (`player`): it serves this machine's DACs (on
//! Android, whatever the phone plays through) to the node as a `pm-endpoint`
//! and registers them, so they are zones like any other.

#[cfg(target_os = "android")]
mod android;
mod crash;
mod diag;
// The system's media controls on Android (the decisions; tested on every host)
#[cfg(any(test, target_os = "android"))]
mod media;
#[cfg(target_os = "android")]
mod media_live;
mod node;
mod offline;
mod phone;
// The page's own player played by the app (Android; built everywhere the player is)
#[cfg(any(desktop, target_os = "android"))]
mod native;
#[cfg(any(desktop, target_os = "android"))]
mod player;
mod ring_wait;
mod settings;
#[cfg(any(desktop, target_os = "android"))]
mod update;
#[cfg(any(test, target_os = "android"))]
mod update_apk;
// When the app checks and asks (the decisions; tested on every host)
#[cfg(any(desktop, target_os = "android"))]
mod update_flow;
#[cfg(all(
    target_os = "android",
    feature = "phone-youtube",
    any(target_arch = "aarch64", target_arch = "x86_64")
))]
mod youtube_py;

use serde::Serialize;
use settings::Settings;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

const MAIN: &str = "main";

/// The capability the app asks Ring for on desktop: read the node location.
const RING_CAPS: &str = "/priv/pubky.music/:r";

/// Where Pubky Ring returns to, added only when opening it on this same device (`open_ring`):
/// `/done`, `/error` or `/cancel`, then the sign-in's key (`ring_wait::return_key`).
const RING_RETURN: &str = "odeion://ring";
/// How long the homeserver gets to say where the node is (the Pubky client has no limit itself).
const RECORD_WAIT: std::time::Duration = std::time::Duration::from_secs(30);

struct NodeSession {
    hs: pm_pubky::homeserver::PubkySession,
    /// True for a fresh Step 1 session started by Pubky Ring; false when restored from phone
    /// mode's kept `pubky-session`, which must never be ended on the homeserver.
    owned: bool,
}

impl NodeSession {
    fn from_ring(hs: pm_pubky::homeserver::PubkySession) -> Self {
        Self { hs, owned: true }
    }

    fn kept(hs: pm_pubky::homeserver::PubkySession) -> Self {
        Self { hs, owned: false }
    }

    fn into_owned(self) -> Option<pm_pubky::homeserver::PubkySession> {
        self.owned.then_some(self.hs)
    }
}

enum PendingSignIn {
    /// Step 1 approved; reading the node location failed (network/homeserver error), so we can retry.
    NeedsRecord {
        hs: pm_pubky::homeserver::NodeHomeserver,
        session: NodeSession,
    },
    /// Node found; reaching/signing in to the node failed because the node did not answer.
    NodeUnreachable {
        session: NodeSession,
        node: Settings,
        node_name: String,
    },
    /// The node belongs to someone else than who signs in, or nobody said who signs in: the page
    /// names its owner (`node.owner`) and Pubky Ring is asked only after the person says yes there
    /// ([`sign_in_there`]). No session when there was no Step 1 (by address, a saved node).
    OthersNode {
        session: Option<NodeSession>,
        node: Settings,
        node_name: String,
    },
}

impl PendingSignIn {
    fn session(self) -> Option<NodeSession> {
        match self {
            PendingSignIn::NeedsRecord { session, .. } | PendingSignIn::NodeUnreachable { session, .. } => {
                Some(session)
            }
            PendingSignIn::OthersNode { session, .. } => session,
        }
    }
}

struct AppState {
    /// Shared with the navigation guard, which runs outside commands.
    settings: Arc<Mutex<Option<Settings>>>,
    path: PathBuf,
    /// Tracks whether settings changed since startup so the window's fixed init script never
    /// overwrites a newer sign-in token or hands an old node's token to another node at the same
    /// address.
    token_sync: Arc<TokenSync>,
    #[cfg(any(desktop, target_os = "android"))]
    player: Option<Arc<player::Player>>,
    /// The iroh tunnel to the node, while the node is reached through it (ADR 0013).
    tunnel: tokio::sync::Mutex<Option<pm_remote::ClientTunnel>>,
    /// Music kept on this device (`pm-offline`); `None` when its folder can't be opened.
    offline: Option<Arc<offline::Offline>>,
    /// The remembered node at the address a node claiming its id answered from on the LAN.
    moved: Mutex<Option<Settings>>,
    /// The local server's origin (the offline page's or phone mode's), for the navigation guard
    /// and the media controls.
    local_origin: Arc<Mutex<Option<String>>>,
    /// Pending Step 1 session kept across a failed lookup or unreachable node for Try again /
    /// Use on this phone for now.
    pending_sign_in: Mutex<Option<PendingSignIn>>,
    /// Account left via phone mode or leaving a node in this app run, so the connect page can
    /// reuse its kept phone session or return to phone mode without a second Ring start.
    left_phone: Mutex<Option<String>>,
}

/// Raised when the offline page opens and when a node's page does: only the newest opening of the
/// offline page waits for the node to come back.
static RETURNING: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

impl AppState {
    /// The local server the window may show now (phone mode's, or none).
    fn set_local_origin(&self, origin: Option<String>) {
        *self.local_origin.lock().unwrap_or_else(PoisonError::into_inner) = origin;
    }

    fn set_left_phone(&self, pubky: Option<String>) {
        *self.left_phone.lock().unwrap_or_else(PoisonError::into_inner) = pubky.filter(|p| !p.is_empty());
    }

    fn store_left_phone(&self, app: &AppHandle, pubky: Option<String>) {
        let cleaned = pubky.filter(|p| !p.is_empty());
        if let Err(e) = phone::store_left(app, cleaned.as_deref()) {
            tracing::warn!("could not save kept account: {e}");
        }
        self.set_left_phone(cleaned);
    }

    fn left_phone(&self) -> Option<String> {
        self.left_phone
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn current(&self) -> Option<Settings> {
        self.settings.lock().ok()?.clone()
    }

    /// Save `s` and make it the current settings, both under the settings lock: a registration's
    /// [`AppState::store_if_node`] can't write its file between this save and this set.
    fn store(&self, s: Option<Settings>) {
        store_in(&self.settings, &self.path, s.clone());
        self.token_sync.note(s.as_ref());
    }

    /// Save `s` and mark the webview window when settings changed from startup without an immediate
    /// navigation (such as [`forget`]) so its init script drops the startup token next time.
    fn store_and_mark(&self, app: &AppHandle, s: Option<Settings>) {
        self.store(s);
        if let Some(js) = self.token_sync.mark_script() {
            if let Some(w) = app.get_webview_window(MAIN) {
                let _ = w.eval(js);
            }
        }
    }

    /// Store `s` only while the current settings still name `node_url` and its person: the check and the store
    /// under one lock, so a registration that finishes after the app connected to another node
    /// never writes that node's settings over the new one's. Whether it was stored.
    fn store_if_node(&self, node_url: &str, s: Settings) -> bool {
        store_if_node(&self.settings, &self.path, node_url, s)
    }
}

/// [`AppState::store`] on the settings cell itself (also for tests).
fn store_in(cell: &Mutex<Option<Settings>>, path: &std::path::Path, s: Option<Settings>) {
    let mut cur = cell.lock().unwrap_or_else(PoisonError::into_inner);
    if let Err(e) = settings::save(path, s.as_ref()) {
        tracing::warn!("cannot save the app settings: {e}");
    }
    *cur = s;
}

/// [`AppState::store_if_node`] on the settings cell itself (also for tests).
fn store_if_node(
    cell: &Mutex<Option<Settings>>,
    path: &std::path::Path,
    node_url: &str,
    s: Settings,
) -> bool {
    let Ok(mut cur) = cell.lock() else {
        return false;
    };
    // (the same node with another person since is another connection, with a token of its own)
    if !cur
        .as_ref()
        .is_some_and(|c| c.node_url == node_url && c.account == s.account)
    {
        return false;
    }
    if let Err(e) = settings::save(path, Some(&s)) {
        tracing::warn!("cannot save the app settings: {e}");
    }
    *cur = Some(s);
    true
}

/// Links that would open a second window (`target="_blank"`, a
/// cross-origin `window.open`) become plain navigations, which the
/// navigation guard sends to the system browser. WebKitGTK does not always
/// raise a new-window request for them, and Android never does. An `about:`
/// window (`about:blank`, origin "null") opens nothing: as a navigation it
/// would replace the app's own page, which the guard allows.
const EXTERNAL_LINKS_JS: &str = "document.addEventListener('click',function(e){var a=e.target&&e.target.closest&&e.target.closest('a[target=_blank]');if(a&&a.href&&!e.defaultPrevented){e.preventDefault();location.assign(a.href);}});var wo=window.open;window.open=function(u){try{var x=new URL(u,location.href);if(x.protocol==='about:')return null;if(x.origin!==location.origin){location.assign(x.href);return null;}}catch(e){}return wo.apply(window,arguments);};";

/// Tracks token generation across settings changes within a single app run.
struct TokenSync {
    boot_id: String,
    last: Mutex<(Option<(String, String)>, u64)>,
}

fn next_boot_id() -> String {
    let ns = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{}-{ns:x}", std::process::id())
}

impl TokenSync {
    fn new(initial: Option<&Settings>) -> Self {
        Self::with_id(initial, next_boot_id())
    }

    fn with_id(initial: Option<&Settings>, boot_id: impl Into<String>) -> Self {
        let pair = initial.and_then(|s| Some((s.origin()?, s.token.clone())));
        Self {
            boot_id: boot_id.into(),
            last: Mutex::new((pair, 0)),
        }
    }

    fn note(&self, s: Option<&Settings>) -> u64 {
        let now = s.and_then(|s| Some((s.origin()?, s.token.clone())));
        let mut guard = self.last.lock().unwrap_or_else(PoisonError::into_inner);
        if guard.0 != now {
            guard.0 = now;
            guard.1 += 1;
        }
        guard.1
    }

    fn current_gen(&self) -> u64 {
        self.last.lock().unwrap_or_else(PoisonError::into_inner).1
    }

    fn mark_script(&self) -> Option<String> {
        let gen = self.current_gen();
        (gen > 0).then(|| window_mark_script(&self.boot_id, gen))
    }

    fn mark_and_navigate_script(&self, url: &str) -> Option<String> {
        let gen = self.current_gen();
        (gen > 0).then(|| mark_and_navigate_script(&self.boot_id, gen, url))
    }

    fn sync_script(&self, token: &str) -> String {
        token_sync_script(token, &self.boot_id, self.current_gen())
    }
}

/// Run before every page: the node's page gets the token in the
/// localStorage key the web UI reads (only on the node's origin, once per startup session while
/// settings have not changed), and every page can see it runs inside the app, which build this is
/// (`version`, the one an update is compared with) and its update channel. Apps from before
/// `channel` gave the crate's own version there, never the build's: a page shows `version` only
/// with a `channel` beside it.
fn init_script(s: Option<&Settings>, version: &str, boot_id: &str) -> String {
    let (origin, token) = s
        .and_then(|s| Some((s.origin()?, s.token.clone())))
        .unwrap_or_default();
    // Android: the page's calls to the app (`window.OdeionAndroid`), its Media Session
    // mirrored to the system's media controls (`media::BRIDGE_JS`), and the playback log feature flag.
    #[cfg(target_os = "android")]
    let (bridge, extra) = (media::BRIDGE_JS, ",playbackLog:true");
    // CI's update test: a page that asks for the install all the time, with no press
    #[cfg(all(target_os = "android", feature = "update-feed-fixture"))]
    let bridge = format!("{bridge}{}", update::HOSTILE_PAGE_JS);
    #[cfg(not(target_os = "android"))]
    let (bridge, extra) = ("", "");
    #[cfg(any(desktop, target_os = "android"))]
    let (channel, button) = (update::channel().unwrap_or_default(), update::button());
    #[cfg(not(any(desktop, target_os = "android")))]
    let (channel, button) = ("", false);
    format!(
        "(function(){{var o={o},t={t},b={b};try{{var ho=location.hostname,pr=location.protocol,ap=pr==='tauri:'||ho==='tauri.localhost'||pr==='about:',wn=window.name||'',kp='pm.token.gen:'+b+':',sk='pm.token.gen:'+b,sg=sessionStorage.getItem(sk);if(!ap){{if(wn.indexOf(kp)===0){{var gv=wn.slice(kp.length);if(sg!==gv){{localStorage.removeItem('pm.token');}}}}else if(o&&location.origin===o&&sg!=='0'){{localStorage.setItem('pm.token',t);sessionStorage.setItem(sk,'0');}}}}}}catch(e){{}}window.pmDesktop={{version:{v},channel:{c},platform:{p}{updates}{phone}{extra}}};{EXTERNAL_LINKS_JS}}})();{bridge}",
        o = serde_json::to_string(&origin).unwrap_or_default(),
        t = serde_json::to_string(&token).unwrap_or_default(),
        b = serde_json::to_string(boot_id).unwrap_or_default(),
        v = serde_json::to_string(version).unwrap_or_default(),
        c = serde_json::to_string(channel).unwrap_or_default(),
        updates = if button { ",updates:true" } else { "" },
        phone = if phone::AVAILABLE { ",phoneAvailable:true" } else { "" },
        p = serde_json::to_string(std::env::consts::OS).unwrap_or_default(),
        extra = extra,
    )
}

/// Tells the page the app plays its music itself (`window.pmDesktop.nativePlayer`), where it does.
fn native_init_js() -> &'static str {
    #[cfg(any(desktop, target_os = "android"))]
    if native::on() {
        return "if(window.pmDesktop)window.pmDesktop.nativePlayer=true;";
    }
    ""
}

/// Marks the window without navigating so [`init_script`] clears any prior node's token on the
/// next visit after settings changed from startup.
fn window_mark_script(boot_id: &str, gen: u64) -> String {
    format!(
        "(function(b,g){{try{{window.name='pm.token.gen:'+b+':'+g;}}catch(e){{}}}})({},{gen});",
        serde_json::to_string(boot_id).unwrap_or_default(),
    )
}

/// Atomically marks the window and navigates to `url` in one JS call so [`init_script`] never
/// sees an unmarked window when settings changed from startup.
fn mark_and_navigate_script(boot_id: &str, gen: u64, url: &str) -> String {
    format!(
        "(function(b,g,u){{try{{window.name='pm.token.gen:'+b+':'+g;location.replace(u);}}catch(e){{}}}})({},{gen},{});",
        serde_json::to_string(boot_id).unwrap_or_default(),
        serde_json::to_string(url).unwrap_or_default(),
    )
}

/// Syncs `token` at most once per settings generation on an origin so web-UI logouts, 401 session
/// resets, and password rotations on the page are never overwritten back to the app's token.
fn token_sync_script(token: &str, boot_id: &str, gen: u64) -> String {
    format!(
        "(function(t,b,g){{try{{var sk='pm.token.gen:'+b,gs=String(g);if(g>0){{window.name='pm.token.gen:'+b+':'+gs;}}if(sessionStorage.getItem(sk)!==gs){{sessionStorage.setItem(sk,gs);if(localStorage.getItem('pm.token')!==t){{localStorage.setItem('pm.token',t);location.reload();}}}}}}catch(e){{}}}})({},{},{gen});",
        serde_json::to_string(token).unwrap_or_default(),
        serde_json::to_string(boot_id).unwrap_or_default(),
    )
}

/// Whether reaching the node failed because it wants a new sign-in from this device (it refused
/// the saved one, or there is none): trying again won't help, signing in again does.
fn needs_new_sign_in(error: &str) -> bool {
    error == node::REFUSED || error == node::NEEDS_SIGN_IN
}

/// The app's connect page (`ui/index.html`), where the window starts.
fn connect_page() -> url::Url {
    let page = if cfg!(any(windows, target_os = "android")) {
        "http://tauri.localhost/index.html"
    } else {
        "tauri://localhost/index.html"
    };
    url::Url::parse(page).expect("a fixed URL")
}

/// The app's own pages: `tauri://localhost` on macOS and Linux,
/// `http(s)://tauri.localhost` on Windows and Android.
fn is_app_page(u: &url::Url) -> bool {
    u.scheme() == "tauri" || u.host_str() == Some("tauri.localhost") || u.scheme() == "about"
}

/// Navigation stays on the app's pages and the node's origin; anything else
/// (an "Open on …" link, a streaming service's sign-in) opens in the
/// system browser.
fn allow_navigation(
    app: &AppHandle,
    current: &Arc<Mutex<Option<Settings>>>,
    offline_origin: &Arc<Mutex<Option<String>>>,
    u: &url::Url,
) -> bool {
    tracing::debug!(to = %link_for_log(u), "navigation");
    if is_app_page(u) {
        return true;
    }
    // The offline page (pm-offline's server on 127.0.0.1)
    let here = u.origin().ascii_serialization();
    if offline_origin.lock().ok().and_then(|o| o.clone()).as_deref() == Some(here.as_str()) {
        return true;
    }
    let node_origin = current.lock().ok().and_then(|s| s.as_ref()?.origin());
    if node_origin.as_deref() == Some(u.origin().ascii_serialization().as_str()) {
        return true;
    }
    if matches!(
        u.scheme(),
        "http" | "https" | "mailto" | "pubkyauth" | "pubkyring"
    ) {
        open_external(app, u.as_str());
    }
    false
}

/// A link as the log names it: its scheme and host. Never the whole link: a sign-in request
/// (Pubky Ring's, Passport's) carries its relay secret in it.
fn link_for_log(u: &url::Url) -> String {
    format!("{}://{}", u.scheme(), u.host_str().unwrap_or(""))
}

/// A Log in screen's "Log in with Pubky Passport": a node's sign-in request opened at a web
/// authenticator (`https://<Passport>/authorize#d=pubkyauth%3A…`, built by the page from the
/// node's `passport` origin). Told by its shape, so the app needs no copy of the node's setting.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn is_passport_link(u: &url::Url) -> bool {
    u.scheme() == "https"
        && u.path() == "/authorize"
        && u.query().is_none()
        && u.fragment()
            .and_then(|f| f.get(..14))
            .is_some_and(|h| h.eq_ignore_ascii_case("d=pubkyauth%3a"))
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn is_qobuz_signin_link(u: &url::Url) -> bool {
    u.scheme() == "https" && u.host_str() == Some("www.qobuz.com") && u.path() == "/signin/oauth"
}

/// Open a link in the system browser or the app that handles it (Pubky Ring for `pubkyauth://`).
/// The opener is a mobile plugin on Android: its call runs on the main thread and waits there for
/// the answer, so it is never called from a main-thread callback (navigation, new-window, sync
/// commands) but from a blocking worker, and the caller returns at once.
/// On Android a Passport link opens in a Custom Tab instead (`CustomTab.open`,
/// tools/release/android/CustomTab.kt): over the app, in Chrome's storage, which keeps Passport's
/// identity between log ins; closing it comes back to the waiting Log in screen.
fn open_external(app: &AppHandle, url: &str) {
    #[cfg(target_os = "android")]
    if let Ok(u) = url::Url::parse(url) {
        if is_passport_link(&u) && android::open_custom_tab(app, url.to_string()).is_ok() {
            return;
        }
        if is_qobuz_signin_link(&u) {
            android::hold_player_for_sign_in(app);
        }
    }
    let app = app.clone();
    let url = url.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(e) = app.opener().open_url(&url, None::<&str>) {
            let to = url::Url::parse(&url)
                .map(|u| link_for_log(&u))
                .unwrap_or_default();
            tracing::warn!(%to, "cannot open externally: {e}");
        }
    });
}

pub(crate) fn navigate_window(app: &AppHandle, state: &AppState, url: url::Url) -> Result<(), String> {
    let w = app
        .get_webview_window(MAIN)
        .ok_or_else(|| "the window is gone".to_string())?;
    if let Some(js) = state.token_sync.mark_and_navigate_script(url.as_str()) {
        if w.eval(js).is_ok() {
            return Ok(());
        }
    }
    w.navigate(url).map_err(|e| e.to_string())
}

fn show_node(app: &AppHandle, state: &AppState, s: &Settings) -> Result<(), String> {
    let u = url::Url::parse(&format!("{}/", s.base())).map_err(|e| format!("Not an address: {e}"))?;
    navigate_window(app, state, u)
}

/// How the player service runs for a connection: its notification's text, and whether the phone
/// is a zone of the node (the node reaches its player directly: the service runs while connected)
/// or the app plays the music itself (through the tunnel, on someone else's node, or without a
/// player: the service ends after a while with nothing playing out of sight). Started either way.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn player_service(node_name: &str, direct: bool, native_player: bool) -> (String, bool) {
    let node = if node_name.is_empty() {
        "your node"
    } else {
        node_name
    };
    if direct && native_player {
        (format!("This phone is a zone of {node}"), true)
    } else {
        (format!("Plays music from {node}"), false)
    }
}

/// Connected: remember the node, show it and register the player.
fn connected(app: &AppHandle, state: &AppState, mut s: Settings, info: &node::Info) -> Result<(), String> {
    take_moved(state);
    // Connected some other way (by address) while a sign-in waits: its late approval must not take
    // the app to another node
    ring_wait::cancel();
    RETURNING.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    clear_pending_sign_in(state);
    if !info.id.is_empty() {
        s.node_id = info.id.clone();
    }
    if let Some(old) = state.current() {
        if old.node_url == s.node_url {
            s.player_address = old.player_address;
        }
    }
    state.store(Some(s.clone()));
    // The node's page may use the app's own player (its origin: the node's, or the tunnel's)
    #[cfg(any(desktop, target_os = "android"))]
    native::allow_page(app, &s.origin().unwrap_or_default(), native::Page::Node);
    show_node(app, state, &s)?;
    // Keep this device's downloads in step with the current node (read again at every round);
    // the offline page's server, if one ran, stops: the node's page is shown now
    if let Some(o) = &state.offline {
        let app = app.clone();
        o.spawn_sync(move || app.state::<AppState>().current());
        if let Some(open) = o.running() {
            let o = o.clone();
            tauri::async_runtime::spawn(async move { o.stop_page(open).await });
        }
    }
    // The player service keeps the app playing in the background (from Android 12 a cached app
    // is frozen within seconds): the phone's own zone needs it, and so does the in-app player,
    // through the tunnel too, where the service used to be left out and the music stopped a few
    // seconds after leaving the app (TASK-android-background-playback-1105).
    #[cfg(target_os = "android")]
    {
        let direct = s.via.is_empty() && !s.listener();
        let (text, zone) = player_service(&info.name, direct, state.player.is_some());
        android::start_player_service(app, text, zone);
        // The system's media controls follow this node's zones
        media_live::connected(s.clone());
    }
    // Through the tunnel the node is far away and cannot reach this machine's player. (Someone
    // else's node gets no player: `player::register` ends the one of a node before it.)
    #[cfg(any(desktop, target_os = "android"))]
    if s.via.is_empty() || s.listener() {
        tauri::async_runtime::spawn(register_player(app.clone(), s));
    }
    Ok(())
}

/// Register the player with the node in `s`, keep its address, and tell the node's page which
/// output is this app's (`player::output_script`). Again whenever the phone's USB DAC changes, so
/// the node learns it.
#[cfg(any(desktop, target_os = "android"))]
async fn register_player(app: AppHandle, s: Settings) {
    let player = app.state::<AppState>().player.clone();
    let s = player::register(s, player).await;
    let state = app.state::<AppState>();
    let node_url = s.node_url.clone();
    if state.store_if_node(&node_url, s) {
        let script = player::output_script();
        if let (false, Some(w)) = (script.is_empty(), app.get_webview_window(MAIN)) {
            let _ = w.eval(script);
        }
    }
}

/// Whether this device keeps any music (the connect page offers it while the node is away).
#[tauri::command]
fn has_downloads(state: State<'_, AppState>) -> bool {
    let node_id = state.current().map(|s| s.downloads_id()).unwrap_or_default();
    state.offline.as_ref().is_some_and(|o| o.has_downloads(&node_id))
}

/// Whether the node remembered `now` is still the one the offline page waits for (`then`).
fn waits_for_node(now: Option<&Settings>, then: &Settings) -> bool {
    now.is_some_and(|n| n.node_url == then.node_url && n.node_id == then.node_id && n.account == then.account)
}

/// What the offline page's wait does every 30 s.
#[derive(Debug, PartialEq)]
enum Round {
    /// Reach the node now.
    Reach,
    /// Not now: the connect page is open or something else is on its way. The offline page can come
    /// back without being opened anew (Forward, a try that failed), so the wait goes on.
    Skip,
    /// Over: a newer opening waits, a node's page was shown, or the node is no longer the one
    /// remembered.
    End,
}

/// `newest`: no later opening and no node's page since; `same`: [`waits_for_node`]; `busy`: a
/// sign-in or a try of the saved node runs; `shown`: the offline page is on screen.
fn offline_round(newest: bool, same: bool, busy: bool, shown: bool) -> Round {
    match (newest && same, busy, shown) {
        (false, ..) => Round::End,
        (true, false, true) => Round::Reach,
        (true, ..) => Round::Skip,
    }
}

/// Whether the window shows the offline page (an address that can't be read now: not).
fn shows_offline_page(app: &AppHandle, state: &AppState) -> bool {
    let shown = app.get_webview_window(MAIN).and_then(|w| w.url().ok());
    match (shown, &state.offline) {
        (Some(u), Some(o)) => o.key_for(&u.origin().ascii_serialization()).is_some(),
        _ => false,
    }
}

/// What `fut` gives, while `still` holds (looked at every 250 ms, and once more when it is done);
/// else `None`, and `fut` is dropped where it is.
async fn while_waiting<T>(still: impl Fn() -> bool, fut: impl std::future::Future<Output = T>) -> Option<T> {
    tokio::pin!(fut);
    loop {
        tokio::select! {
            r = &mut fut => return still().then_some(r),
            _ = tokio::time::sleep(std::time::Duration::from_millis(250)) => {
                if !still() {
                    return None;
                }
            }
        }
    }
}

/// The node is out of reach: play what this device keeps, and go back to the node as soon as it
/// answers again.
#[tauri::command]
async fn open_offline(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let o = state
        .offline
        .clone()
        .ok_or("Offline music is off on this device")?;
    let node_id = state.current().map(|s| s.downloads_id()).unwrap_or_default();
    if !o.has_downloads(&node_id) {
        return Err("Nothing is downloaded to this device yet".into());
    }
    let page = url::Url::parse(&o.page(&node_id).await?).map_err(|e| e.to_string())?;
    #[cfg(any(desktop, target_os = "android"))]
    native::allow_page(&app, &page.origin().ascii_serialization(), native::Page::Offline);
    app.get_webview_window(MAIN)
        .ok_or("the window is gone")?
        .navigate(page)
        .map_err(|e| e.to_string())?;
    // The offline app plays in the page too: the service keeps it going in the background
    #[cfg(target_os = "android")]
    android::start_player_service(&app, "Plays the music kept on this phone".into(), false);
    let mine = RETURNING.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    let Some(then) = state.current() else {
        return Ok(());
    };
    tauri::async_runtime::spawn(async move {
        let newest = || RETURNING.load(std::sync::atomic::Ordering::SeqCst) == mine;
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            let state = app.state::<AppState>();
            let same = || waits_for_node(state.current().as_ref(), &then);
            // (read before the look at what runs: one that begins after it is seen below)
            let begun = ring_wait::begun();
            let busy = ring_wait::return_key().is_some();
            match offline_round(newest(), same(), busy, shows_offline_page(&app, &state)) {
                Round::Reach => {}
                Round::Skip => continue,
                Round::End => break,
            }
            // Not in the middle of a song: back to the node once nothing plays (the page would
            // be replaced, and the song with it)
            #[cfg(any(desktop, target_os = "android"))]
            if native::playing() {
                continue;
            }
            let Some(s) = state.current() else { break };
            // (reaching it can take 30 s; given up at once when the person goes on to something
            // else, before it puts its tunnel in the place of the one now used)
            let waits =
                || newest() && same() && ring_wait::begun() == begun && ring_wait::return_key().is_none();
            let Some(answer) = while_waiting(waits, reach(&app, &state, s)).await else {
                continue;
            };
            // (left meanwhile for the connect page, where an address may be on its way)
            if !shows_offline_page(&app, &state) {
                continue;
            }
            match answer {
                // (a song started while the node was reached: after it)
                #[cfg(any(desktop, target_os = "android"))]
                Ok(_) if native::playing() => continue,
                Ok((s, info)) => {
                    if let Err(e) = connected(&app, &state, s, &info) {
                        tracing::warn!("back from offline: {e}");
                    }
                    break;
                }
                // The node answers but no longer takes this device's sign-in (a new token, the
                // one-time change after the update): trying again never helps. Back to the
                // connect page, which reconnects and signs in again (`open_saved`)
                Err(e) if needs_new_sign_in(&e) => {
                    tracing::info!("back from offline: the node asks for a new sign-in");
                    // (the offline page goes: its server stops too)
                    if let Some(o) = &state.offline {
                        if let Some(open) = o.running() {
                            o.stop_page(open).await;
                        }
                    }
                    if let Some(w) = app.get_webview_window(MAIN) {
                        if let Err(e) = w.navigate(connect_page()) {
                            tracing::warn!("back from offline: {e}");
                        }
                    }
                    break;
                }
                Err(_) => {}
            }
        }
    });
    Ok(())
}

/// The crash report from last time, for the connect page (`crash.rs`).
#[tauri::command]
fn crash_report() -> Option<String> {
    crash::read()
}

#[tauri::command]
fn crash_dismiss() {
    crash::clear();
}

/// The system share sheet (Android); elsewhere the page copies the text itself.
#[tauri::command]
#[allow(unused_variables)]
fn crash_share(app: AppHandle, text: String) -> Result<(), String> {
    #[cfg(target_os = "android")]
    return android::share_text(&app, text, "Odeion crash report", "Share the crash report");
    #[cfg(not(target_os = "android"))]
    Err("copy the report instead".into())
}

/// Recent sanitized playback diagnostic events (`service`, `session`, `focus`, `transport`), for Settings.
#[tauri::command]
fn playback_log(webview: tauri::Webview) -> Result<String, String> {
    native::check_page(&webview)?;
    Ok(diag::export(env!("CARGO_PKG_VERSION"), std::env::consts::OS))
}

/// Share the playback diagnostic log through Android's share sheet (Settings › Playback log).
#[tauri::command]
#[allow(unused_variables)]
fn playback_share(app: AppHandle, webview: tauri::Webview) -> Result<(), String> {
    native::check_page(&webview)?;
    let text = diag::export(env!("CARGO_PKG_VERSION"), std::env::consts::OS);
    #[cfg(target_os = "android")]
    return android::share_text(&app, text, "Odeion playback log", "Share playback log");
    #[cfg(not(target_os = "android"))]
    Err("copy the log instead".into())
}

#[derive(Serialize)]
struct Saved {
    node_url: String,
}

/// The node remembered from last time, if any.
#[tauri::command]
fn saved(state: State<'_, AppState>) -> Option<Saved> {
    state.current().map(|s| Saved { node_url: s.node_url })
}

/// Reconnect to the remembered node: check it answers, then show it. A node that refuses this
/// device's sign-in (it ended there: Make a new token, or the node signed in as someone else) gets
/// a new one, with one approval in Pubky Ring, instead of a dead end.
#[tauri::command]
async fn open_saved(app: AppHandle, state: State<'_, AppState>) -> Result<SignInOutcome, String> {
    let s = state.current().ok_or("No node yet")?;
    let again = s.clone();
    // From here on another choice (Connect to another node, an address, a new sign-in) ends this
    // one: a node that answers late neither takes the app back nor asks for a sign-in
    let stop = ring_wait::Stop::begin(ring_wait::DEADLINE);
    match ring_wait::unless_stopped(&stop, reach(&app, &state, s)).await? {
        Ok((s, info)) => {
            connected(&app, &state, s, &info)?;
            Ok(SignInOutcome::Connected)
        }
        // The node refused this device's sign-in, or now asks for one it never had: a new one
        Err(e) if needs_new_sign_in(&e) => {
            if again.account.is_empty() {
                // Saved before the app knew who signs in (or connected with a token): find the
                // node again, so its sign-in is checked against them
                return find_and_connect(&app, &state, &stop).await;
            }
            let mut s = again;
            s.token.clear();
            s.via.clear();
            // (a node that belongs to someone else now is asked about first)
            connect_found_node(&app, &state, &stop, None, s, String::new()).await
        }
        Err(e) => Err(e),
    }
}

/// Reach the node: at its address; else through the iroh tunnel when its record carries a key
/// (away from home, or moved: the tunnel dials the node by its key, so it proves the node is this
/// one); else, when a node on the LAN claims its id from another address, ask the person
/// ([`MOVED`], then [`follow_moved`]).
async fn reach(app: &AppHandle, state: &AppState, mut s: Settings) -> Result<(Settings, node::Info), String> {
    // TLS (an https node, the iroh relays, pkarr) needs the platform verifier, set up on the UI thread
    #[cfg(target_os = "android")]
    android::tls_ready().await;
    s.via.clear();
    let msg = match node::probe(&s).await {
        Ok(info) => {
            state.tunnel.lock().await.take();
            return Ok((s, info));
        }
        Err(node::ProbeError::Unreachable(msg)) => msg,
        Err(e) => return Err(e.into()),
    };
    let mut moved = None;
    if !s.node_id.is_empty() {
        let found = discover(app).await;
        match after_lan_search(&state.moved, &s, &found).await {
            Some(Ok(done)) => return Ok(done),
            Some(Err(ask)) => moved = Some(ask),
            None => {}
        }
    }
    match through_tunnel(state, s, msg).await {
        Ok(done) => {
            take_moved(state);
            Ok(done)
        }
        Err(e) => Err(moved.unwrap_or(e)),
    }
}

/// The node through the iroh tunnel, when its record carries a key; `msg` says why the address
/// did not do.
async fn through_tunnel(
    state: &AppState,
    mut s: Settings,
    msg: String,
) -> Result<(Settings, node::Info), String> {
    if s.iroh.is_empty() {
        return Err(msg);
    }
    let id: pm_remote::EndpointId = s.iroh.parse().map_err(|_| msg.clone())?;
    let tunnel = pm_remote::ClientTunnel::start(id, &pm_remote::Relays::Public)
        .await
        .map_err(|e| format!("{msg}, and remote access failed: {e}"))?;
    let route = tunnel
        .connect()
        .await
        .map_err(|e| format!("{msg}, and the node did not answer remotely either: {e}"))?;
    tracing::info!(?route, "reaching the node over iroh");
    s.via = format!("http://{}", tunnel.local_addr());
    let info = node::probe(&s).await?;
    if let Some(old) = state.tunnel.lock().await.replace(tunnel) {
        old.close().await;
    }
    Ok((s, info))
}

/// Starts the error that asks the connect page whether to use a new address; the address follows.
const MOVED: &str = "Moved: ";

/// After the LAN search, for a remembered node that did not answer at its address: a node that
/// claims its id from another address. The id is announced in the clear (mDNS, SSDP), so anyone on
/// the network can claim it, and a probe there would hand over the saved token. So nothing is sent
/// there: the address is kept for the person to confirm on the connect page ([`follow_moved`])
/// (security review 2026-10-27, #3).
async fn after_lan_search(
    moved: &Mutex<Option<Settings>>,
    s: &Settings,
    found: &[pm_discovery::FoundNode],
) -> Option<Result<(Settings, node::Info), String>> {
    let n = found.iter().find(|n| n.id == s.node_id && n.url != s.node_url)?;
    tracing::info!(from = %s.node_url, to = %n.url, "a node claims the remembered id at another address; asking first");
    let mut next = s.clone();
    next.node_url = n.url.clone();
    *moved.lock().unwrap_or_else(PoisonError::into_inner) = Some(next);
    Some(Err(format!("{MOVED}{}", n.url)))
}

fn take_moved(state: &AppState) -> Option<Settings> {
    state.moved.lock().unwrap_or_else(PoisonError::into_inner).take()
}

/// The person said yes to the new address the connect page showed: the token goes there now, and
/// the node there must have the remembered id.
#[tauri::command]
async fn follow_moved(
    app: AppHandle,
    state: State<'_, AppState>,
    node_url: String,
) -> Result<String, String> {
    let s = take_moved(&state)
        .filter(|m| m.node_url == node_url)
        .ok_or("That address is no longer on offer. Try again.")?;
    let info = node::probe(&s).await?;
    if !s.node_id.is_empty() && info.id != s.node_id {
        return Err(format!("The node at {} is a different node", s.node_url));
    }
    connected(&app, &state, s, &info)?;
    Ok(info.name)
}

/// Nodes on the LAN (mDNS and SSDP, `pm-discovery`).
async fn discover(app: &AppHandle) -> Vec<pm_discovery::FoundNode> {
    #[cfg(target_os = "android")]
    let lock = android::MulticastLock::acquire(app).await;
    #[cfg(not(target_os = "android"))]
    let _ = app;
    let found =
        tauri::async_runtime::spawn_blocking(|| pm_discovery::browse(std::time::Duration::from_millis(2500)))
            .await
            .unwrap_or_default();
    #[cfg(target_os = "android")]
    drop(lock);
    found
}

/// The connect page's "On this network" list.
#[tauri::command]
async fn discover_nodes(app: AppHandle) -> Vec<pm_discovery::FoundNode> {
    discover(&app).await
}

/// An address and token typed by hand. Without a token, a node that wants a sign-in says whose it
/// is, and the page asks before Pubky Ring is.
#[tauri::command]
async fn connect_manual(
    app: AppHandle,
    state: State<'_, AppState>,
    node_url: String,
    token: String,
    expect_id: Option<String>,
) -> Result<SignInOutcome, String> {
    if node_url.trim().is_empty() {
        return Err("Enter the node's address".into());
    }
    let s = Settings::new(&node_url, &token);
    let info = if s.token.is_empty() && expect_id.is_none() {
        // This may become a sign-in, so it is one from the start: it ends an earlier one, and one
        // begun after it ends this one, however late the node answers
        let stop = ring_wait::Stop::begin(ring_wait::DEADLINE);
        match ring_wait::unless_stopped(&stop, node::probe(&s)).await? {
            Err(node::ProbeError::NeedsSignIn) => {
                return connect_found_node(&app, &state, &stop, None, s, String::new()).await;
            }
            r => r?,
        }
    } else {
        node::probe(&s).await?
    };
    // The node found on the network, tried at 127.0.0.1: only when the node there is that one
    if let Some(want) = expect_id.as_deref() {
        if !same_node(want, &info.id) {
            return Err(NOT_THAT_NODE.into());
        }
    }
    connected(&app, &state, s, &info)?;
    Ok(SignInOutcome::Connected)
}

/// What `connect_manual` answers when the node at the address isn't the one asked for.
const NOT_THAT_NODE: &str = "Another node answers on this computer";

/// Whether the node that answered (`got`, its `/v1/info` id) is the one found on the network
/// (`want`). A node without an id is never taken for another.
fn same_node(want: &str, got: &str) -> bool {
    !want.is_empty() && want == got
}

#[derive(Clone, Serialize)]
struct RingUrl {
    /// Plain `pubkyauth://` request (no return links; used for the QR code and Passport).
    url: String,
    /// The plain URL as a QR code, for Ring on another phone.
    qr_svg: String,
    /// The plain request at Pubky Passport (`https://<passport>/authorize#d=...`), no return link.
    passport_url: String,
    /// Announced on Step 2 when connecting to a node ("Step 2 of 2: let this phone in to <node>").
    #[serde(skip_serializing_if = "Option::is_none")]
    step: Option<String>,
    /// Whether Android should open Pubky Ring by itself once on screen (Step 2).
    auto_open: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
enum SignInOutcome {
    Connected,
    PhoneNotice {
        notice: String,
    },
    NoNodeDesktop,
    NodeUnreachable {
        node_name: String,
        node_url: String,
        message: String,
        phone_available: bool,
    },
    RecordFailed {
        message: String,
    },
    /// The node belongs to someone else, or the app doesn't know who signs in: the page says whose
    /// it is and asks ([`sign_in_there`]).
    OthersNode {
        node_name: String,
        node_url: String,
        /// The owner's key, for [`sign_in_there`], and how the page names them.
        owner: String,
        owner_name: String,
        owner_key: String,
        /// Who signs in (their name, else the short key); empty when the app doesn't know.
        account: String,
    },
}

/// Pure outcome classification for [`sign_in`] after Step 1 approval, testable without Tauri/network.
#[derive(Debug, Clone, PartialEq, Eq)]
enum OutcomeDecision<T> {
    ConnectNode(T),
    OpenPhone,
    NoNodeDesktop,
    RecordFailed(String),
}

fn decide_after_record<T>(record: Result<Option<T>, String>, phone_available: bool) -> OutcomeDecision<T> {
    match record {
        Ok(Some(node)) => OutcomeDecision::ConnectNode(node),
        Ok(None) if phone_available => OutcomeDecision::OpenPhone,
        Ok(None) => OutcomeDecision::NoNodeDesktop,
        Err(e) => OutcomeDecision::RecordFailed(format!("Couldn’t check your account: {e}")),
    }
}

fn is_node_unreachable_error(err: &str) -> bool {
    err.starts_with("Can't reach ") || err.starts_with("The node answered 5")
}

fn step2_label(node_name: &str, android: bool) -> String {
    let device = if android { "this phone" } else { "this computer" };
    let target = if node_name.trim().is_empty() {
        "your node".to_string()
    } else {
        node_name.trim().to_string()
    };
    format!("Step 2 of 2: let {device} in to {target}")
}

/// Percent-encode a string the way JS `encodeURIComponent` does (UTF-8, RFC 3986 unreserved
/// characters plus `!'()*~._-` kept unencoded), so the Passport fragment decodes once cleanly.
fn encode_uri_component(s: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(s.len());
    for &b in s.as_bytes() {
        if b.is_ascii_alphanumeric()
            || matches!(b, b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')')
        {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
    }
    out
}

/// Build the Pubky Passport URL for a plain `pubkyauth://` request (no return links).
pub(crate) fn passport_authorize_url(auth_url: &str) -> String {
    format!(
        "{}/authorize#d={}",
        pm_pubky::config::PASSPORT_BASE.trim_end_matches('/'),
        encode_uri_component(auth_url)
    )
}

/// Add `x-success`, `x-error` and `x-cancel` return links (percent-encoded once) to a
/// `pubkyauth://` URL opened on this device (`open_ring`); `key` names the sign-in it belongs to.
pub(crate) fn ring_open_url(url: &str, key: Option<&str>) -> Result<String, String> {
    if !url.starts_with("pubkyauth://") {
        return Err("not a Pubky Ring link".into());
    }
    let mut parsed = url::Url::parse(url).map_err(|_| "not a Pubky Ring link".to_string())?;
    let pairs: Vec<(String, String)> = parsed
        .query_pairs()
        .filter(|(k, _)| !matches!(k.as_ref(), "x-success" | "x-error" | "x-cancel"))
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    {
        let mut q = parsed.query_pairs_mut();
        q.clear();
        for (k, v) in &pairs {
            q.append_pair(k, v);
        }
        for (param, kind) in [
            ("x-success", "done"),
            ("x-error", "error"),
            ("x-cancel", "cancel"),
        ] {
            let link = match key {
                Some(k) => format!("{RING_RETURN}/{kind}/{k}"),
                None => format!("{RING_RETURN}/{kind}"),
            };
            q.append_pair(param, &link);
        }
    }
    Ok(parsed.to_string())
}

impl RingUrl {
    /// The page's copy of a request: the plain one in the QR code and for Passport, which open on
    /// another device or in a browser.
    fn of(url: String, step: Option<String>, auto_open: bool) -> Self {
        RingUrl {
            qr_svg: qr_svg(&url),
            passport_url: passport_authorize_url(&url),
            url,
            step,
            auto_open,
        }
    }
}

fn emit_ring_url(app: &AppHandle, url: String, step: Option<String>, auto_open: bool) {
    let _ = app.emit("ring-url", RingUrl::of(url, step, auto_open));
}

fn take_pending_sign_in(state: &AppState) -> Option<PendingSignIn> {
    state
        .pending_sign_in
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .take()
}

fn set_pending_sign_in(state: &AppState, pending: PendingSignIn) {
    let old = state
        .pending_sign_in
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .replace(pending);
    if let Some(old) = old {
        end_node_session(old.session());
    }
}

fn clear_pending_sign_in(state: &AppState) {
    if let Some(old) = take_pending_sign_in(state) {
        end_node_session(old.session());
    }
}

fn end_node_session(session: Option<NodeSession>) {
    let Some(s) = session else { return };
    end_homeserver_session(s.into_owned());
}

/// Ends a sign-in's session on the homeserver, in the background: the page never waits for a
/// homeserver that doesn't answer (best effort, one try of at most a minute).
fn end_homeserver_session(session: impl Into<Option<pm_pubky::homeserver::PubkySession>>) {
    let Some(session) = session.into() else { return };
    tauri::async_runtime::spawn(async move {
        match tokio::time::timeout(std::time::Duration::from_secs(60), session.signout()).await {
            Ok(Ok(_)) => {}
            Ok(Err((e, _))) => tracing::warn!("could not end sign-in session on homeserver: {e}"),
            Err(_) => tracing::warn!("could not end sign-in session on homeserver: no answer"),
        }
    });
}

fn qr_svg(data: &str) -> String {
    qrcode::QrCode::new(data.as_bytes())
        .map(|c| {
            c.render::<qrcode::render::svg::Color>()
                .min_dimensions(220, 220)
                .quiet_zone(true)
                .build()
        })
        .unwrap_or_default()
}

/// Sign in with Pubky Ring or Passport: asks for phone permissions on Android and read-only
/// node discovery elsewhere, checks for a node, and handles all four outcomes.
#[tauri::command]
async fn sign_in(app: AppHandle, state: State<'_, AppState>) -> Result<SignInOutcome, String> {
    let stop = ring_wait::Stop::begin(ring_wait::DEADLINE);
    clear_pending_sign_in(&state);
    let caps = if phone::AVAILABLE {
        pm_pubky::homeserver::PHONE_CAPABILITIES
    } else {
        RING_CAPS
    };
    let (hs, session) = ring_session(&app, &state, caps, &stop).await?;
    finish_after_session(&app, &state, &stop, hs, NodeSession::from_ring(session)).await
}

/// Where the person's node is: the answer, or why it couldn't be read ([`RECORD_WAIT`] at most);
/// the outer error when the sign-in was stopped meanwhile.
async fn node_record(
    stop: &ring_wait::Stop,
    hs: &pm_pubky::homeserver::NodeHomeserver,
    session: &pm_pubky::homeserver::PubkySession,
) -> Result<Result<Option<pm_pubky::homeserver::NodeRecord>, String>, String> {
    let read = tokio::time::timeout(RECORD_WAIT, hs.read_node_record(session));
    Ok(match ring_wait::unless_stopped(stop, read).await? {
        Ok(r) => r.map_err(|e| e.to_string()),
        Err(_) => Err("your homeserver didn’t answer".into()),
    })
}

/// Phone mode with the approved session, which is phone mode's own from then on: also when it
/// doesn't open now (the next start opens it), so it isn't ended then. `no_node`: the person has
/// none, so one saved before (it refused this device) is forgotten; it would come first at the next
/// start.
async fn into_phone_mode(
    app: &AppHandle,
    state: &AppState,
    session: NodeSession,
    no_node: bool,
) -> Result<SignInOutcome, String> {
    let pubky = session.hs.public_key().z32();
    let saved = if !session.owned && phone::has_session(app, &pubky) {
        if no_node {
            state.store(None);
        }
        return Ok(match phone::open_account(app, state, &pubky).await? {
            Some(notice) => SignInOutcome::PhoneNotice { notice },
            None => SignInOutcome::Connected,
        });
    } else {
        match phone::keep_session(app, &session.hs).await {
            Ok(saved) => saved,
            Err(e) => {
                end_node_session(Some(session));
                return Err(e);
            }
        }
    };
    if no_node {
        state.store(None);
    }
    Ok(match phone::open_kept(app, state, &saved).await? {
        Some(notice) => SignInOutcome::PhoneNotice { notice },
        None => SignInOutcome::Connected,
    })
}

async fn finish_after_session(
    app: &AppHandle,
    state: &AppState,
    stop: &ring_wait::Stop,
    hs: pm_pubky::homeserver::NodeHomeserver,
    session: NodeSession,
) -> Result<SignInOutcome, String> {
    let record = match node_record(stop, &hs, &session.hs).await {
        Ok(record) => record,
        Err(stopped) => {
            end_node_session(Some(session));
            return Err(stopped);
        }
    };
    match decide_after_record(record, phone::AVAILABLE) {
        OutcomeDecision::RecordFailed(message) => {
            set_pending_sign_in(state, PendingSignIn::NeedsRecord { hs, session });
            Ok(SignInOutcome::RecordFailed { message })
        }
        OutcomeDecision::OpenPhone => into_phone_mode(app, state, session, true).await,
        OutcomeDecision::NoNodeDesktop => {
            end_node_session(Some(session));
            Ok(SignInOutcome::NoNodeDesktop)
        }
        OutcomeDecision::ConnectNode(record) => {
            drop(hs);
            let mut s = Settings::new(&record.api_url, "");
            s.iroh = record.iroh.clone();
            s.account = session.hs.public_key().z32();
            connect_found_node(app, state, stop, Some(session), s, record.name).await
        }
    }
}

/// Sign in at the node in `s` and show it, or say what the page asks or shows instead. `session` is
/// Step 1's, when there was one.
async fn connect_found_node(
    app: &AppHandle,
    state: &AppState,
    stop: &ring_wait::Stop,
    session: Option<NodeSession>,
    s: Settings,
    node_name: String,
) -> Result<SignInOutcome, String> {
    let step2 = session.is_some().then_some(node_name.as_str());
    match (
        sign_in_and_connect(app, state, stop, s.clone(), step2).await,
        session,
    ) {
        (Ok(None), session) => {
            // D1: end an ephemeral Step 1 session once the node is connected; a kept phone session stays valid.
            end_node_session(session);
            Ok(SignInOutcome::Connected)
        }
        (Ok(Some(whose)), session) => ask_whose_node(state, stop, session, s, node_name, whose).await,
        (Err(e), Some(session)) if is_node_unreachable_error(&e) => {
            let node_url = s.node_url.clone();
            set_pending_sign_in(
                state,
                PendingSignIn::NodeUnreachable {
                    session,
                    node: s,
                    node_name: node_name.clone(),
                },
            );
            Ok(SignInOutcome::NodeUnreachable {
                node_name,
                node_url,
                message: e,
                phone_available: phone::AVAILABLE,
            })
        }
        (Err(e), session) => {
            end_node_session(session);
            Err(e)
        }
    }
}

/// The page names the node's owner and asks; the sign-in waits for the answer ([`sign_in_there`])
/// or Back. Nothing went to Pubky Ring for this node.
async fn ask_whose_node(
    state: &AppState,
    stop: &ring_wait::Stop,
    session: Option<NodeSession>,
    mut node: Settings,
    mut node_name: String,
    whose: node::SignInStarted,
) -> Result<SignInOutcome, String> {
    let account = match node.account.as_str() {
        "" => String::new(),
        key => match ring_wait::unless_stopped(stop, profile_name(key)).await {
            Ok(name) => name.unwrap_or_else(|| node::short(key)),
            Err(stopped) => {
                end_node_session(session);
                return Err(stopped);
            }
        },
    };
    if node_name.trim().is_empty() {
        node_name = whose.node_name.clone();
    }
    node_name = node::one_line(&node_name);
    node.owner = whose.owner.clone();
    let ask = SignInOutcome::OthersNode {
        node_name: node_name.clone(),
        node_url: node.node_url.clone(),
        owner: node.owner.clone(),
        owner_name: whose.owner_name(),
        owner_key: node::short(&node.owner),
        account,
    };
    set_pending_sign_in(
        state,
        PendingSignIn::OthersNode {
            session,
            node,
            node_name,
        },
    );
    Ok(ask)
}

/// The name on someone's public Pubky profile, when their homeserver says it within a few seconds.
async fn profile_name(key: &str) -> Option<String> {
    const PATHS: [&str; 2] = ["/pub/social/v1/profile.json", "/pub/pubky.app/profile.json"];
    let hs = pm_pubky::homeserver::NodeHomeserver::new(pm_pubky::Network::Mainnet).ok()?;
    let read = async {
        for path in PATHS {
            let Ok(body) = hs.get_bytes(key, path, pm_pubky::Visibility::Public, None).await else {
                continue;
            };
            let profile: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
            let name = node::one_line(profile["name"].as_str().unwrap_or_default());
            if !name.is_empty() {
                return Some(name);
            }
        }
        None
    };
    tokio::time::timeout(std::time::Duration::from_secs(4), read)
        .await
        .ok()
        .flatten()
}

/// The person said yes to signing in at `node_url`, the node of `owner`, as the page showed it: now Pubky Ring
/// is asked. A node that names yet another owner by then is asked about again.
#[tauri::command]
async fn sign_in_there(
    app: AppHandle,
    state: State<'_, AppState>,
    owner: String,
    node_url: String,
) -> Result<SignInOutcome, String> {
    let stop = ring_wait::Stop::begin(ring_wait::DEADLINE);
    match take_pending_sign_in(&state) {
        Some(PendingSignIn::OthersNode {
            session,
            node,
            node_name,
        }) if node.owner == owner && node.node_url == node_url => {
            connect_found_node(&app, &state, &stop, session, node, node_name).await
        }
        other => {
            end_node_session(other.and_then(PendingSignIn::session));
            Err("No sign-in is waiting; sign in again".into())
        }
    }
}

/// Retry after a failed homeserver read or an unreachable node, reusing the Step 1 approval.
#[tauri::command]
async fn retry_sign_in(app: AppHandle, state: State<'_, AppState>) -> Result<SignInOutcome, String> {
    let stop = ring_wait::Stop::begin(ring_wait::DEADLINE);
    match take_pending_sign_in(&state) {
        Some(PendingSignIn::NeedsRecord { hs, session }) => {
            finish_after_session(&app, &state, &stop, hs, session).await
        }
        Some(PendingSignIn::NodeUnreachable {
            session,
            node,
            node_name,
        }) => connect_found_node(&app, &state, &stop, Some(session), node, node_name).await,
        // (that one waits for its own answer, `sign_in_there`)
        Some(asked @ PendingSignIn::OthersNode { .. }) => {
            end_node_session(asked.session());
            sign_in(app, state).await
        }
        None => sign_in(app, state).await,
    }
}

/// Node was found but unreachable: open phone mode for now using the already-approved session.
#[tauri::command]
async fn use_phone_for_now(app: AppHandle, state: State<'_, AppState>) -> Result<SignInOutcome, String> {
    match take_pending_sign_in(&state) {
        Some(PendingSignIn::NodeUnreachable { session, .. }) => {
            into_phone_mode(&app, &state, session, false).await
        }
        other => {
            if let Some(p) = other {
                end_node_session(p.session());
            }
            Err("No sign-in is waiting; sign in again".into())
        }
    }
}

/// The user went back to the start screen: a pending Step 1 session is discarded, and a Try again
/// that still runs ends.
#[tauri::command]
fn clear_sign_in(state: State<'_, AppState>) {
    ring_wait::cancel();
    clear_pending_sign_in(&state);
}

/// Sign in with Pubky Ring, asking only to read the node's private folder;
/// the URL goes to the page as a `ring-url` event; on approval the owner's
/// node gives the address and token.
#[tauri::command]
async fn ring_connect(app: AppHandle, state: State<'_, AppState>) -> Result<SignInOutcome, String> {
    let stop = ring_wait::Stop::begin(ring_wait::DEADLINE);
    find_and_connect(&app, &state, &stop).await
}

/// [`ring_connect`] as part of the sign-in `stop` ends.
async fn find_and_connect(
    app: &AppHandle,
    state: &AppState,
    stop: &ring_wait::Stop,
) -> Result<SignInOutcome, String> {
    let (hs, session) = ring_session(app, state, RING_CAPS, stop).await?;
    let record = match node_record(stop, &hs, &session).await.and_then(|r| r) {
        Ok(Some(r)) => r,
        Ok(None) => {
            end_homeserver_session(session);
            return Err(
                "This account has no node yet: sign the node in once on its web page (Settings › Account)"
                    .into(),
            );
        }
        Err(e) => {
            end_homeserver_session(session);
            return Err(e);
        }
    };
    // The node location says where the node is, never how to sign in to it: this device signs in
    // to the node itself with Pubky Ring and gets a credential of its own (ADR 0008)
    let mut s = Settings::new(&record.api_url, "");
    s.iroh = record.iroh;
    // Only they sign this device in, on their own node or on someone's who gave them music access
    s.account = session.public_key().z32();
    match sign_in_and_connect(app, state, stop, s.clone(), Some(&record.name)).await {
        Ok(Some(whose)) => {
            ask_whose_node(
                state,
                stop,
                Some(NodeSession::from_ring(session)),
                s,
                record.name,
                whose,
            )
            .await
        }
        res => {
            end_homeserver_session(session);
            res.map(|_| SignInOutcome::Connected)
        }
    }
}

/// A Pubky Ring sign-in asking for `caps`: the address goes to the page as `ring-url` (and its
/// progress as `ring-state`); the session once the person approves. `stop` ends the wait (its
/// deadline, or the page's Cancel, `ring_cancel`).
async fn ring_session(
    app: &AppHandle,
    state: &AppState,
    caps: &str,
    stop: &ring_wait::Stop,
) -> Result<
    (
        pm_pubky::homeserver::NodeHomeserver,
        pm_pubky::homeserver::PubkySession,
    ),
    String,
> {
    #[cfg(target_os = "android")]
    android::tls_ready().await;
    let hs =
        pm_pubky::homeserver::NodeHomeserver::new(pm_pubky::Network::Mainnet).map_err(|e| e.to_string())?;
    // The newest homeserver records first (the identity this device connected with before, when
    // known), so the grant exchange routes on them and not on the first record a node answered
    let identity = state
        .current()
        .and_then(|c| pm_pubky::homeserver::PublicKey::try_from(c.account.as_str()).ok());
    let records =
        ring_wait::unless_stopped(stop, hs.fresh_for_sign_in(identity.as_ref(), None, false)).await??;
    tracing::info!(?records, "Ring: homeserver records before the sign-in");
    let flow = hs
        .start_login_with("pubky-music-desktop", caps)
        .map_err(|e| e.to_string())?;
    // The relay listener runs from here: trips away from now on can stop it.
    let since_trip = ring_wait::trips();
    let url = flow.url().to_string();
    let relay = ring_wait::relay_host(&url);
    emit_ring_url(app, url, None, false);
    // Only on screen and online: Android 15+ cuts a backgrounded app's network (see ring_wait).
    let page = app.clone();
    let session = ring_wait::approval(
        RingFlow {
            flow,
            hs: hs.clone(),
            identity,
        },
        since_trip,
        &relay,
        443,
        stop,
        move |s| {
            let _ = page.emit("ring-state", s);
        },
    )
    .await?;
    Ok((hs, session))
}

/// Reach the node at `s` (its address, else through the iroh tunnel) without a token, sign this
/// device in with Pubky Ring, and show it (`None`). A node that asks for no token (on this computer)
/// is shown at once. A node of an owner the person doesn't know of yet: whose it is, for the page to
/// ask; Pubky Ring is not. Nothing is shown once `stop` ended the sign-in.
async fn sign_in_and_connect(
    app: &AppHandle,
    state: &AppState,
    stop: &ring_wait::Stop,
    mut s: Settings,
    step2_name: Option<&str>,
) -> Result<Option<node::SignInStarted>, String> {
    match ring_wait::unless_stopped(stop, node::probe(&s)).await? {
        Ok(info) => {
            state.tunnel.lock().await.take();
            connected(app, state, s, &info)?;
            return Ok(None);
        }
        Err(node::ProbeError::NeedsSignIn) => {
            state.tunnel.lock().await.take();
        }
        Err(node::ProbeError::Unreachable(msg)) => {
            s = ring_wait::unless_stopped(stop, tunnel_for_sign_in(state, s, msg)).await??;
        }
        Err(e) => return Err(e.into()),
    }
    let ring = |url, step, auto_open| emit_ring_url(app, url, step, auto_open);
    match sign_in_at_node(stop, &s, step2_name, ring).await? {
        AtNode::SignedIn(done) => s = done,
        AtNode::Ask(whose) => return Ok(Some(whose)),
    }
    let info = ring_wait::unless_stopped(stop, node::probe(&s)).await??;
    connected(app, state, s, &info)?;
    Ok(None)
}

/// How [`sign_in_at_node`] ends.
#[derive(Debug)]
enum AtNode {
    /// The settings with this device's own credential, who it is for and whose node it is.
    SignedIn(Settings),
    /// An owner the person doesn't know of yet ([`node::SignInStarted::expected`]).
    Ask(node::SignInStarted),
}

/// The node found through the homeserver, reached over iroh when its address doesn't answer from
/// here, before this device has signed in to it ([`through_tunnel`] for a device that has).
async fn tunnel_for_sign_in(state: &AppState, mut s: Settings, msg: String) -> Result<Settings, String> {
    if s.iroh.is_empty() {
        return Err(msg);
    }
    let id: pm_remote::EndpointId = s.iroh.parse().map_err(|_| msg.clone())?;
    let tunnel = pm_remote::ClientTunnel::start(id, &pm_remote::Relays::Public)
        .await
        .map_err(|e| format!("{msg}, and remote access failed: {e}"))?;
    tunnel
        .connect()
        .await
        .map_err(|e| format!("{msg}, and the node did not answer remotely either: {e}"))?;
    s.via = format!("http://{}", tunnel.local_addr());
    match node::probe(&s).await {
        Ok(_) | Err(node::ProbeError::NeedsSignIn) => {}
        Err(e) => return Err(e.into()),
    }
    if let Some(old) = state.tunnel.lock().await.replace(tunnel) {
        old.close().await;
    }
    Ok(s)
}

/// Signs this device in to the node with Pubky Ring (the node's own sign-in, as its web page
/// does): `ring` puts the QR and link on the page (a `ring-url` event, like the homeserver step's),
/// only for a node whose owner the person expects. Waits until they approve, the page's Cancel, or
/// [`ring_wait::DEADLINE`]; polls only while the app is on screen (Android cuts a backgrounded app's
/// network).
async fn sign_in_at_node(
    stop: &ring_wait::Stop,
    s: &Settings,
    step2_name: Option<&str>,
    ring: impl FnOnce(String, Option<String>, bool),
) -> Result<AtNode, String> {
    stop.next(ring_wait::DEADLINE);
    // (Cancel pressed meanwhile: Pubky Ring isn't opened for a request nobody waits for)
    let started = ring_wait::unless_stopped(stop, node::start_sign_in(s)).await??;
    if !started.expected(s) {
        return Ok(AtNode::Ask(started));
    }
    let step = step2_name.map(|n| step2_label(n, cfg!(target_os = "android")));
    ring(
        started.url.clone(),
        step,
        step2_name.is_some() && cfg!(target_os = "android"),
    );
    loop {
        if let Some(why) = stop.reason() {
            return Err(why.to_string());
        }
        if ring_wait::on_screen() {
            if let Some((token, who)) = node::poll_sign_in(s, &started).await? {
                // Cancel pressed while that answer was on its way: not connected
                if let Some(why) = stop.reason() {
                    return Err(why.to_string());
                }
                return Ok(AtNode::SignedIn(Settings {
                    token,
                    account: who,
                    owner: started.owner.clone(),
                    ..s.clone()
                }));
            }
        }
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    }
}

/// A Ring sign-in in progress, for [`ring_wait::approval`].
struct RingFlow {
    flow: pm_pubky::homeserver::LoginFlow,
    /// The client the flow runs on (its records are the ones the exchange routes on).
    hs: pm_pubky::homeserver::NodeHomeserver,
    /// The identity this device connected with before, when known.
    identity: Option<pm_pubky::homeserver::PublicKey>,
}

impl ring_wait::Pending for RingFlow {
    type Done = pm_pubky::homeserver::PubkySession;
    /// An error that came before the poll waited for anything is the relay listener's own (no
    /// grant was sent): see [`ring_wait::at_once`].
    async fn poll(&self) -> Result<Option<Self::Done>, ring_wait::Failed> {
        let (r, at_once) = ring_wait::at_once(self.flow.poll()).await;
        r.map_err(|e| {
            ring_wait::Failed::sort(
                ring_wait::chain(&e),
                at_once,
                e.is_transient(),
                e.is_server_error(),
                &ring_wait::relay_host(self.flow.url()),
            )
        })
    }
    /// A fresh client: nothing it holds comes from the time in the background.
    fn resume(&self) -> Result<Self, String> {
        let hs = pm_pubky::homeserver::NodeHomeserver::new(pm_pubky::Network::Mainnet)
            .map_err(|e| e.to_string())?;
        let flow = hs.resume_login(&self.flow).map_err(|e| e.to_string())?;
        Ok(RingFlow {
            flow,
            hs,
            identity: self.identity.clone(),
        })
    }
    /// Back on screen: the newest records again before the exchange (the ones held from before
    /// the app went away, and pubky's transport choice on them, may be behind).
    async fn returned(&self) -> Result<(), String> {
        let records = self
            .hs
            .fresh_for_sign_in(self.identity.as_ref(), None, false)
            .await?;
        tracing::info!(?records, "Ring: homeserver records on return");
        Ok(())
    }
}

/// The connect page's Cancel: the running Ring sign-in stops waiting (`ring_connect` then fails
/// with [`ring_wait::CANCELLED`]).
#[tauri::command]
fn ring_cancel() {
    ring_wait::cancel();
}

/// Hand a `pubkyauth://` link to Pubky Ring on this device, adding return links so Ring brings
/// Odeion back to the front once approved, cancelled or errored.
/// Async so that it never blocks the IPC thread (the UI thread on desktop) while the opener waits
/// for Android's main thread (see [`open_external`]).
#[tauri::command]
async fn open_ring(app: AppHandle, url: String) -> Result<(), String> {
    let url = ring_open_url(&url, ring_wait::return_key().as_deref())?;
    let log_target = url::Url::parse(&url)
        .map(|u| link_for_log(&u))
        .unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || app.opener().open_url(url, None::<&str>))
        .await
        .map_err(|_| "Couldn’t open Pubky Ring on this device".to_string())?
        .map_err(|e| {
            // Never return or log the full URL (it carries the relay secret).
            let _ = e;
            tracing::warn!(to = %log_target, "cannot open Pubky Ring on this device");
            "Couldn’t open Pubky Ring on this device".to_string()
        })
}

#[derive(Serialize, Clone, Debug, PartialEq)]
struct KeptAccount {
    pubky: String,
    short_key: String,
    has_phone_session: bool,
}

fn app_page_only(webview: &tauri::Webview) -> Result<(), String> {
    let ok = webview.url().is_ok_and(|u| is_app_page(&u));
    if !ok {
        return Err("only the connect page may use this".into());
    }
    Ok(())
}

fn leave_origin_allowed(
    url: &url::Url,
    node_origin: Option<&str>,
    local_origin: Option<&str>,
    phone_origin: Option<&str>,
) -> bool {
    if is_app_page(url) {
        return true;
    }
    let here = url.origin().ascii_serialization();
    if node_origin == Some(here.as_str()) {
        return true;
    }
    local_origin == Some(here.as_str()) && phone_origin != Some(here.as_str())
}

/// Account kept from phone mode or a left node in this app run, so the connect page can
/// offer to find its node or return to phone mode without a second Ring start.
#[tauri::command]
fn phone_account(
    app: AppHandle,
    webview: tauri::Webview,
    state: State<'_, AppState>,
) -> Result<Option<KeptAccount>, String> {
    app_page_only(&webview)?;
    let Some(pubky) = state.left_phone() else {
        return Ok(None);
    };
    let has_phone_session = phone::AVAILABLE && phone::has_session(&app, &pubky);
    Ok(Some(KeptAccount {
        short_key: node::short(&pubky),
        pubky,
        has_phone_session,
    }))
}

const KEPT_RESTORE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

async fn restore_kept_with_stop<F, T, E>(
    stop: &ring_wait::Stop,
    limit: std::time::Duration,
    fut: F,
) -> Result<T, String>
where
    F: std::future::Future<Output = Result<T, E>>,
{
    match ring_wait::unless_stopped(stop, tokio::time::timeout(limit, fut)).await {
        Ok(Ok(Ok(s))) => Ok(s),
        Ok(Ok(Err(_))) => Err("Your kept sign-in couldn’t be reused; sign in with Pubky Ring.".into()),
        Ok(Err(_)) => {
            Err("Your homeserver didn’t answer in time; try again or sign in with Pubky Ring.".into())
        }
        Err(why) => Err(why),
    }
}

/// Revoke `old`'s device token when reachable and only then run `close_tunnel` (e.g., an iroh
/// tunnel whose local listener `old.via` uses to reach the node).
async fn revoke_then_close_tunnel<F, Fut>(old: Option<Settings>, close_tunnel: F)
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    if let Some(old_s) = old {
        node::revoke_token_best_effort(old_s).await;
    }
    close_tunnel().await;
}

/// Find and connect to the kept account's node using phone mode's saved homeserver session (no
/// second Ring start for node lookup).
#[tauri::command]
async fn connect_with_kept(
    app: AppHandle,
    webview: tauri::Webview,
    state: State<'_, AppState>,
) -> Result<SignInOutcome, String> {
    app_page_only(&webview)?;
    let pubky = state
        .left_phone()
        .ok_or_else(|| "Sign in with Pubky Ring first".to_string())?;
    let secret = phone::load_session_secret(&app, &pubky)
        .ok_or_else(|| "Sign in with Pubky Ring to find your node".to_string())?;
    let stop = ring_wait::Stop::begin(ring_wait::DEADLINE);
    clear_pending_sign_in(&state);
    let hs =
        pm_pubky::homeserver::NodeHomeserver::new(pm_pubky::Network::Mainnet).map_err(|e| e.to_string())?;
    let session = restore_kept_with_stop(&stop, KEPT_RESTORE_TIMEOUT, hs.restore_session(&secret)).await?;
    finish_after_session(&app, &state, &stop, hs, NodeSession::kept(session)).await
}

/// Return directly to phone mode for the kept account using its saved session (no Ring prompt).
#[tauri::command]
async fn resume_phone(
    app: AppHandle,
    webview: tauri::Webview,
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    app_page_only(&webview)?;
    let pubky = state
        .left_phone()
        .ok_or_else(|| "Sign in with Pubky Ring to use this phone".to_string())?;
    phone::open_account(&app, &state, &pubky).await
}

/// Leave the current node cleanly, even when it cannot be reached: clears local node settings
/// immediately, revokes its bearer token in the background when reachable, and either returns to
/// phone mode (if requested and available) or opens the connect page.
#[tauri::command]
async fn node_leave(
    app: AppHandle,
    webview: tauri::Webview,
    state: State<'_, AppState>,
    use_phone: Option<bool>,
) -> Result<Option<String>, String> {
    let url = webview.url().map_err(|e| e.to_string())?;
    let old = state.current();
    let node_orig = old.as_ref().and_then(|s| s.origin());
    let local_orig = state
        .local_origin
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone();
    let phone_orig = phone::origin();
    if !leave_origin_allowed(
        &url,
        node_orig.as_deref(),
        local_orig.as_deref(),
        phone_orig.as_deref(),
    ) {
        return Err("only the current node page may leave this node".into());
    }
    ring_wait::cancel();
    clear_pending_sign_in(&state);
    state.store_and_mark(&app, None);
    state.set_local_origin(None);
    let tunnel = state.tunnel.lock().await.take();
    #[cfg(target_os = "android")]
    {
        android::stop_player_service(&app);
        media_live::forget();
    }
    let acct = old.as_ref().map(|s| s.account.clone()).filter(|a| !a.is_empty());
    if acct.is_some() {
        state.store_left_phone(&app, acct.clone());
    }
    if old.is_some() {
        tauri::async_runtime::spawn(revoke_then_close_tunnel(old, move || async move {
            if let Some(tunnel) = tunnel {
                tunnel.close().await;
            }
        }));
    } else if let Some(tunnel) = tunnel {
        tunnel.close().await;
    }
    if use_phone.unwrap_or(false) && phone::AVAILABLE {
        if let Some(ref a) = acct {
            if phone::has_session(&app, a) {
                return phone::open_account(&app, &state, a).await;
            }
        }
    }
    navigate_window(&app, &state, connect_page())?;
    Ok(None)
}

/// Forget the node (the connect page's "Connect to another node").
#[tauri::command]
fn forget(app: AppHandle, state: State<'_, AppState>) {
    ring_wait::cancel();
    clear_pending_sign_in(&state);
    let old = state.current();
    state.store_and_mark(&app, None);
    if let Some(old_s) = old {
        if !old_s.account.is_empty() {
            state.store_left_phone(&app, Some(old_s.account.clone()));
        }
        tauri::async_runtime::spawn(async move {
            node::revoke_token_best_effort(old_s).await;
        });
    }
    // No node: the player service ends (and isn't started again when the app comes back)
    #[cfg(target_os = "android")]
    {
        android::stop_player_service(&app);
        media_live::forget();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // First, while this is the only thread: ODEION_ settings onto the PM_ names the code reads.
    // Not on Android, where the app starts on a thread of a running process and reads no settings.
    #[cfg(not(target_os = "android"))]
    let env_compat = pm_model::brand::apply_env_compat();
    crash::install_hook();
    // WebKitGTK's DMA-BUF renderer crashes the web process on some Linux
    // GPU stacks (NVIDIA, some Wayland compositors); the software path is
    // reliable and fast enough for this UI. An explicit setting wins.
    #[cfg(target_os = "linux")]
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
    let filter = || tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into());
    #[cfg(not(target_os = "android"))]
    let _ = tracing_subscriber::fmt().with_env_filter(filter()).try_init();
    #[cfg(target_os = "android")]
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter())
        .with_writer(android::Logcat)
        .with_ansi(false)
        .without_time()
        .try_init();
    #[cfg(not(target_os = "android"))]
    for line in env_compat.log_lines() {
        tracing::info!("{line}");
    }

    let builder = tauri::Builder::default().plugin(tauri_plugin_opener::init());
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init());
    let app = builder
        .invoke_handler(tauri::generate_handler![
            saved,
            open_saved,
            connect_manual,
            follow_moved,
            discover_nodes,
            sign_in,
            sign_in_there,
            retry_sign_in,
            use_phone_for_now,
            clear_sign_in,
            ring_connect,
            phone::phone_saved,
            phone::phone_available,
            phone::phone_ring,
            phone::open_phone,
            phone::phone_leave,
            phone_account,
            connect_with_kept,
            resume_phone,
            node_leave,
            ring_cancel,
            open_ring,
            forget,
            has_downloads,
            open_offline,
            crash_report,
            crash_dismiss,
            crash_share,
            playback_log,
            playback_share,
            update::update_state,
            update::update_check,
            update::update_install,
            native::native_load,
            native::native_ahead,
            native::native_play,
            native::native_pause,
            native::native_seek,
            native::native_stop,
            native::native_status,
            offline::downloads_state,
            offline::downloads_keep,
            offline::downloads_remove_all,
            offline::downloads_limit
        ])
        .setup(|app| {
            if let Ok(dir) = app.path().app_local_data_dir() {
                crash::set_dir(dir);
            }
            #[cfg(feature = "phone-mode-fixture")]
            phone::seed_fixture(app.handle());
            let path = app.path().app_config_dir()?.join("node.json");
            // ODEION_NODE/ODEION_TOKEN (or PM_NODE/PM_TOKEN) for scripts, then this app's file, then the
            // wry shell's file from before.
            let initial = std::env::var("PM_NODE")
                .ok()
                .map(|n| Settings::new(&n, &std::env::var("PM_TOKEN").unwrap_or_default()))
                .or_else(|| settings::load(&path))
                .or_else(|| settings::legacy_path().and_then(|p| settings::load(&p)));
            #[cfg(any(desktop, target_os = "android"))]
            let player = crash::guarded("the in-app player", player::start).flatten();
            // The page's own player, on the same output and owner as the phone's zone
            #[cfg(target_os = "android")]
            if let Some(p) = player.as_ref() {
                native::start(app.handle(), p.endpoint());
            }
            let shared = Arc::new(Mutex::new(initial.clone()));
            let token_sync = Arc::new(TokenSync::new(initial.as_ref()));
            let offline_origin: Arc<Mutex<Option<String>>> = Arc::default();
            let offline = app
                .path()
                .app_local_data_dir()
                .ok()
                .and_then(|d| offline::Offline::open(d.join("offline"), offline_origin.clone()));
            // The page hears what this device keeps and how its downloads go; the app's player
            // plays the songs kept here from their copy
            #[cfg(target_os = "android")]
            native::play_downloads(app.handle());
            if let Some(o) = &offline {
                let h = app.handle().clone();
                o.on_change(move || offline::push_state(&h));
            }
            app.manage(AppState {
                settings: shared.clone(),
                path,
                token_sync: token_sync.clone(),
                #[cfg(any(desktop, target_os = "android"))]
                player,
                tunnel: Default::default(),
                offline,
                moved: Mutex::new(None),
                local_origin: offline_origin.clone(),
                pending_sign_in: Mutex::new(None),
                left_phone: Mutex::new(
                    app.path()
                        .app_config_dir()
                        .ok()
                        .and_then(|d| phone::load_left_in(&d)),
                ),
            });

            let handle = app.handle().clone();
            let guard = shared.clone();
            let loads = shared;
            let sync_loads = token_sync.clone();
            #[cfg(target_os = "android")]
            let media_origin = offline_origin.clone();
            #[allow(unused_mut)]
            let mut builder = WebviewWindowBuilder::new(app, MAIN, WebviewUrl::App("index.html".into()))
                .initialization_script(init_script(
                    initial.as_ref(),
                    &app.package_info().version.to_string(),
                    &token_sync.boot_id,
                ))
                .initialization_script(native_init_js())
                .on_navigation(move |u| allow_navigation(&handle, &guard, &offline_origin, u))
                .on_page_load(move |w, payload| {
                    // Another page (or the same again): what its player played ends with it
                    #[cfg(any(desktop, target_os = "android"))]
                    if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                        native::page_changed();
                        #[cfg(target_os = "android")]
                        if let Some(m) = media_live::get() {
                            m.page_started();
                        }
                    }
                    if !matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                        return;
                    }
                    let s = loads.lock().ok().and_then(|s| s.clone());
                    let here = payload.url().origin().ascii_serialization();
                    // Phone mode's page: its backend's key, as a node's page gets its token
                    let phone_key = phone::key_for(&here);
                    let node_page = phone_key.is_some()
                        || s.as_ref()
                            .is_some_and(|s| s.origin().as_deref() == Some(here.as_str()));
                    // Back never leaves the node's page for the connect page before it (which would
                    // connect again and register the phone's player once more)
                    #[cfg(target_os = "android")]
                    android::page_finished(&w, node_page);
                    if let Some(key) = phone_key {
                        let _ = w.eval(sync_loads.sync_script(&key));
                        #[cfg(target_os = "android")]
                        if let Some(m) = media_live::get() {
                            m.page_loaded();
                        }
                        return;
                    }
                    // The offline page: its local server's key, the same way
                    let offline_key = w
                        .try_state::<AppState>()
                        .and_then(|st| st.offline.as_ref()?.key_for(&here));
                    if let Some(key) = offline_key {
                        let _ = w.eval(sync_loads.sync_script(&key));
                        return;
                    }
                    let Some(s) = s else {
                        return;
                    };
                    if node_page {
                        let _ = w.eval(sync_loads.sync_script(&s.token));
                        // Android's media volume, for the page's own player's slider
                        #[cfg(target_os = "android")]
                        if let Some(m) = media_live::get() {
                            m.page_loaded();
                        }
                        // Which output is this app's (a phone's USB DAC shows in its Settings)
                        #[cfg(any(desktop, target_os = "android"))]
                        {
                            let script = player::output_script();
                            if !script.is_empty() {
                                let _ = w.eval(script);
                            }
                        }
                    }
                });
            #[cfg(desktop)]
            {
                // `target="_blank"` and `window.open` (every "Open on …" link
                // in the UI): the system browser, never a second app window.
                // Android has no such request; its WebView navigates instead,
                // which the navigation guard above handles.
                let handle = app.handle().clone();
                builder = builder.on_new_window(move |u, _features| {
                    tracing::debug!(to = %link_for_log(&u), "new window requested");
                    if matches!(u.scheme(), "http" | "https" | "mailto") {
                        open_external(&handle, u.as_str());
                    }
                    tauri::webview::NewWindowResponse::Deny
                });
                builder = builder
                    .title("Odeion")
                    .inner_size(1280.0, 840.0)
                    .min_inner_size(420.0, 600.0);
            }
            #[allow(unused_variables)]
            let window = builder.build()?;
            #[cfg(any(desktop, target_os = "android"))]
            update::spawn(app.handle());
            #[cfg(target_os = "android")]
            android::init_tls(&window);
            // A USB DAC plugged in or out: the player registers again, so the node and its page learn it
            #[cfg(target_os = "android")]
            {
                // The level each USB DAC last played at lives with the app, next to its settings
                if let Ok(dir) = app.path().app_local_data_dir() {
                    let _ = std::fs::create_dir_all(&dir);
                    pm_out_local::usb_dac::keep_settings_in(dir.join("usb-dac.json"));
                }
                // A confirmation withdrawn while playing (Android's mixer changed): the node learns it
                let h2 = app.handle().clone();
                pm_out_local::usb_dac::on_change(move || {
                    let app = h2.clone();
                    if let Some(s) = app.state::<AppState>().current() {
                        if s.via.is_empty() {
                            tauri::async_runtime::spawn(register_player(app, s));
                        }
                    }
                });
                // The system's media controls (MediaControl.kt): before the node's page loads
                android::start_media(app.handle(), media_origin);
                let handle = app.handle().clone();
                android::watch_usb_audio(app.handle(), move || {
                    let app = handle.clone();
                    let Some(s) = app.state::<AppState>().current() else {
                        return;
                    };
                    if s.via.is_empty() {
                        tauri::async_runtime::spawn(register_player(app, s));
                    }
                });
            }
            Ok(())
        })
        .build(tauri::generate_context!());
    match app {
        Ok(app) => app.run(|app, event| {
            // The Ring sign-in waits for the screen (ring_wait): Android onPause / onResume. Not on
            // iOS, whose Suspended (willResignActive) and Resumed (willEnterForeground) do not pair.
            #[cfg(target_os = "android")]
            if let tauri::RunEvent::WindowEvent { event, .. } = &event {
                match event {
                    tauri::WindowEvent::Suspended => {
                        ring_wait::left();
                        phone::screen_changed();
                        page_event(app, "pmdesktop:suspended");
                    }
                    tauri::WindowEvent::Resumed => {
                        ring_wait::back();
                        phone::screen_changed();
                        // The page hears it too: the WebView doesn't always tell it it was out of
                        // sight (the in-app player checks its sound came back, app.js)
                        page_event(app, "pmdesktop:resumed");
                        // If Ring brought us back via `odeion://ring/...`: a cancel or an error
                        // ends the sign-in it belongs to, or the Log in page hears of it.
                        let app_handle = app.clone();
                        android::take_ring_return(app, move |what| {
                            if let Some(event) = ring_wait::returned(&what) {
                                page_event(&app_handle, event);
                            }
                        });
                        // On screen again: the player service as it was (refused from the background,
                        // or ended after a while with nothing playing)
                        android::resume_player_service(app);
                        // Android keeps the app for days: a new version is looked for here too
                        update::back(app);
                        // The media controls look again (Android's volume, Auto's USB permission)
                        if let Some(m) = media_live::get() {
                            m.send(media::Event::Resumed);
                        }
                    }
                    _ => {}
                }
            }
            #[cfg(not(target_os = "android"))]
            let _ = (app, event);
        }),
        Err(e) => {
            tracing::error!("cannot start: {e}");
            std::process::exit(1);
        }
    }
}

/// An event for the page in the main window (`window.dispatchEvent(new Event(name))`).
#[cfg(target_os = "android")]
fn page_event(app: &tauri::AppHandle, name: &str) {
    if let Some(w) = app.get_webview_window(MAIN) {
        let _ = w.eval(format!("window.dispatchEvent(new Event({name:?}))"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The Log in screen's Passport link goes to a Custom Tab on Android; every other link (a
    /// streaming service's sign-in, an "Open on …" link, Pubky Ring's) opens as before.
    #[test]
    fn only_a_passport_sign_in_request_is_a_passport_link() {
        let is = |s: &str| is_passport_link(&url::Url::parse(s).unwrap());
        let req =
            "pubkyauth://signin?caps=/pub/pubky.app/:r&relay=https://httprelay.pubky.app/inbox/x&secret=c2Vj";
        let enc: String = url::form_urlencoded::byte_serialize(req.as_bytes()).collect();
        // encodeURIComponent's form (%20, not +; the request has no spaces)
        assert!(is(&format!("https://passport.pubky.app/authorize#d={enc}")));
        assert!(is(&format!(
            "https://passport.staging.pubky.app/authorize#d={enc}"
        )));
        assert!(is(
            "https://passport.pubky.app/authorize#d=pubkyauth%3a%2f%2fsignin"
        ));
        assert!(
            !is(&format!("http://passport.pubky.app/authorize#d={enc}")),
            "https only"
        );
        assert!(
            !is(&format!("https://passport.pubky.app/authorize?x=1#d={enc}")),
            "Passport refuses a query"
        );
        assert!(!is(&format!("https://passport.pubky.app/#d={enc}")));
        assert!(!is(
            "https://passport.pubky.app/authorize#d=https%3A%2F%2Fexample.com"
        ));
        assert!(!is("https://passport.pubky.app/authorize"));
        assert!(!is("https://login.tidal.com/authorize?client_id=x"));
        assert!(!is(req));
    }

    /// The log names a link by its scheme and host only: a sign-in request's secret never
    /// reaches it.
    #[test]
    fn a_logged_link_has_no_secret() {
        let at = |s: &str| link_for_log(&url::Url::parse(s).unwrap());
        assert_eq!(
            at("https://passport.pubky.app/authorize#d=pubkyauth%3A%2F%2Fsignin%3Fsecret%3Dc2Vj"),
            "https://passport.pubky.app"
        );
        assert_eq!(
            at("pubkyauth://signin?caps=/pub/x/:r&secret=c2Vj&relay=https://r.example/"),
            "pubkyauth://signin"
        );
    }

    /// Connecting saves and sets the settings under the settings lock: while it is held, nothing
    /// is written (a late registration's store can't land between this save and this set).
    #[test]
    fn connecting_saves_and_sets_under_the_settings_lock() {
        let dir = std::env::temp_dir().join(format!("pm-desktop-store-in-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("settings.json");
        let cell = std::sync::Arc::new(Mutex::new(None::<Settings>));
        let held = cell.lock().unwrap();
        let writer = {
            let (cell, path) = (cell.clone(), path.clone());
            std::thread::spawn(move || {
                store_in(
                    &cell,
                    &path,
                    Some(Settings {
                        node_url: "http://b:7788".into(),
                        ..Settings::default()
                    }),
                )
            })
        };
        std::thread::sleep(std::time::Duration::from_millis(150));
        assert!(!path.exists(), "saved before the lock was taken");
        drop(held);
        writer.join().unwrap();
        let saved: Settings = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved.node_url, "http://b:7788");
        assert_eq!(cell.lock().unwrap().as_ref().unwrap().node_url, "http://b:7788");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A registration that ends after the app connected to another node never writes that
    /// node's settings over the new one's: the check and the store happen under one lock.
    #[test]
    fn a_late_registration_never_replaces_a_newer_connection() {
        let dir = std::env::temp_dir().join(format!("pm-desktop-store-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("settings.json");
        let node = |url: &str, player: &str| Settings {
            node_url: url.into(),
            player_address: player.into(),
            ..Settings::default()
        };
        let cell = Mutex::new(Some(node("http://b:7788", "")));
        // A's registration, late: refused, B stays
        assert!(!store_if_node(
            &cell,
            &path,
            "http://a:7788",
            node("http://a:7788", "a-player")
        ));
        assert_eq!(cell.lock().unwrap().as_ref().unwrap().node_url, "http://b:7788");
        assert!(!path.exists(), "nothing written");
        // B's own, from when someone else was signed in there: refused
        let mut before = node("http://b:7788", "b-player");
        before.account = "olga".into();
        assert!(!store_if_node(&cell, &path, "http://b:7788", before));
        assert!(!path.exists(), "nothing written");
        // B's own: stored
        assert!(store_if_node(
            &cell,
            &path,
            "http://b:7788",
            node("http://b:7788", "b-player")
        ));
        assert_eq!(cell.lock().unwrap().as_ref().unwrap().player_address, "b-player");
        let saved: Settings = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved.player_address, "b-player");
        // No side file left behind
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Stands in at the claimed address: answers `/v1/info` as the node would, and hands every
    /// request it gets to the test.
    fn claimant() -> (String, std::sync::mpsc::Receiver<String>) {
        use std::io::{Read, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for mut c in l.incoming().flatten() {
                let mut buf = [0u8; 4096];
                let n = c.read(&mut buf).unwrap_or(0);
                let _ = tx.send(String::from_utf8_lossy(&buf[..n]).into_owned());
                let body = r#"{"name":"Living room","id":"node-1"}"#;
                let _ = c.write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                );
            }
        });
        (url, rx)
    }

    /// The node's id is announced in the clear, so anyone on the LAN can claim it from another
    /// address: nothing goes there, the token least of all, until the person says so (security
    /// review 2026-10-27, #3).
    #[tokio::test]
    async fn a_node_claiming_the_id_elsewhere_gets_no_token_until_the_person_says_so() {
        let (url, seen) = claimant();
        // A test token, built at run time
        let mut s = Settings::new("http://127.0.0.1:9", &["saved", "token"].join("-"));
        s.node_id = "node-1".into();
        let found = vec![pm_discovery::FoundNode {
            id: "node-1".into(),
            name: "Living room".into(),
            url: url.clone(),
            version: String::new(),
            token_required: true,
            via: vec!["mdns".into()],
        }];
        let slot = Mutex::new(None);
        let r = after_lan_search(&slot, &s, &found).await;
        if let Ok(req) = seen.recv_timeout(std::time::Duration::from_millis(300)) {
            panic!("the claimed address got a request before the person said yes:\n{req}");
        }
        match r {
            Some(Err(msg)) => assert_eq!(msg, format!("{MOVED}{url}")),
            other => panic!("expected the page to be asked, got {other:?}"),
        }
        let kept = slot
            .lock()
            .unwrap()
            .clone()
            .expect("the address is kept for the person");
        assert_eq!(
            (kept.node_url.as_str(), kept.token.as_str()),
            (url.as_str(), s.token.as_str())
        );
        // A node at the remembered address, or with another id, is not a move.
        let mut same = found.clone();
        same[0].url = s.node_url.clone();
        assert!(after_lan_search(&slot, &s, &same).await.is_none());
        let mut other = found.clone();
        other[0].id = "node-2".into();
        assert!(after_lan_search(&slot, &s, &other).await.is_none());
    }

    #[test]
    fn the_token_goes_only_to_the_node_origin() {
        let s = Settings::new("http://nas.local:7788", "se\"cret");
        let js = init_script(Some(&s), "0.2.4-729", "boot-1");
        assert!(
            js.contains(r#"var o="http://nas.local:7788",t="se\"cret",b="boot-1""#),
            "{js}"
        );
        assert!(js.contains("location.origin===o"));
        // Nothing to hand over before the first connection.
        assert!(init_script(None, "0.2.4-729", "boot-1").contains(r#"var o="",t="",b="boot-1""#));
    }

    #[test]
    fn token_sync_tracks_changes_without_reverting_to_startup_token() {
        let initial = Settings::new("http://nas.local:7788", "old-token");
        let sync = TokenSync::with_id(Some(&initial), "boot-1");
        assert_eq!(sync.current_gen(), 0);
        assert!(sync.mark_script().is_none());
        assert!(sync.mark_and_navigate_script("http://nas.local:7788/").is_none());

        // Same origin + same token keeps generation 0.
        assert_eq!(sync.note(Some(&initial)), 0);
        assert!(sync.mark_script().is_none());

        // Startup init script only seeds the initial token once per session (`sg!=='0'`) and clears
        // `pm.token` once `window.name` carries a newer generation not yet synced in sessionStorage.
        let init_js = init_script(Some(&initial), "0.2.4-729", "boot-1");
        assert!(init_js.contains("if(wn.indexOf(kp)===0)"), "{init_js}");
        assert!(
            init_js.contains("localStorage.removeItem('pm.token')"),
            "{init_js}"
        );
        assert!(init_js.contains("sg!=='0'"), "{init_js}");
        assert!(init_js.contains("sessionStorage.setItem(sk,'0')"), "{init_js}");

        // New sign-in at the same address advances generation and emits atomic mark+navigate + once-per-gen sync.
        let renewed = Settings::new("http://nas.local:7788", "new-token");
        assert_eq!(sync.note(Some(&renewed)), 1);
        let mark = sync.mark_script().expect("mark script emitted");
        assert!(mark.contains("'pm.token.gen:'+b+':'+g"), "{mark}");
        assert!(mark.contains(r#"("boot-1",1);"#), "{mark}");

        let nav_js = sync
            .mark_and_navigate_script("http://nas.local:7788/")
            .expect("atomic mark and navigate script emitted");
        assert!(
            nav_js.contains("window.name='pm.token.gen:'+b+':'+g;location.replace(u);"),
            "{nav_js}"
        );
        assert!(
            nav_js.contains(r#"("boot-1",1,"http://nas.local:7788/");"#),
            "{nav_js}"
        );

        let sync_js = sync.sync_script("new-token");
        assert!(sync_js.contains("sessionStorage.getItem(sk)!==gs"), "{sync_js}");
        assert!(sync_js.contains(r#"("new-token","boot-1",1);"#), "{sync_js}");

        // Forgetting and connecting to another node at the same private address advances again,
        // even if the token happens to match an earlier value, so init_script clears the prior node's token.
        assert_eq!(sync.note(None), 2);
        assert_eq!(sync.note(Some(&initial)), 3);
        assert!(sync.mark_script().unwrap().contains(r#"("boot-1",3);"#));
    }

    /// Settings › This device names the build (0.2.4-729), not this crate's version, and offers the
    /// button only where the app updates itself.
    #[test]
    fn the_page_learns_the_builds_version_and_channel() {
        let js = init_script(None, "0.2.4-729", "boot-1");
        let channel = serde_json::to_string(update::channel().unwrap_or_default()).unwrap();
        assert!(
            js.contains(&format!(
                r#"window.pmDesktop={{version:"0.2.4-729",channel:{channel},platform:"#
            )),
            "{js}"
        );
        assert_eq!(js.contains(",updates:true"), update::button());
        assert!(
            !js.contains(&format!("version:\"{}\"", env!("CARGO_PKG_VERSION"))),
            "{js}"
        );
    }

    #[test]
    fn a_blank_window_does_not_replace_the_app_page() {
        // about:blank's origin is "null", never the page's: the override must stop it before the
        // cross-origin branch, whose navigation the guard would allow (an app page)
        let js = init_script(None, "0.2.4-729", "boot-1");
        let blank = js
            .find("x.protocol==='about:')return null;")
            .expect("about: is refused");
        let away = js
            .find("x.origin!==location.origin")
            .expect("other origins go out");
        assert!(blank < away, "{js}");
        assert!(is_app_page(&url::Url::parse("about:blank").unwrap()));
    }

    #[test]
    fn app_pages_are_recognised() {
        for u in [
            "tauri://localhost/index.html",
            "http://tauri.localhost/index.html",
            "about:blank",
        ] {
            assert!(is_app_page(&url::Url::parse(u).unwrap()), "{u}");
        }
        assert!(!is_app_page(&url::Url::parse("https://tidal.com/").unwrap()));
    }

    /// The player service's mode for each connection: a zone of the node when the node reaches
    /// the phone's player directly, else the app playing the music itself, through the tunnel too
    /// (the owner's case: TASK-android-background-playback-1105). This checks the choice only, not
    /// its call sites (`connected`, `open_offline`); both modes run on the emulator
    /// (tools/android-background-probe.py, parts A, B, D and E).
    #[test]
    fn the_player_service_mode_for_each_connection() {
        assert_eq!(
            player_service("NUC", true, true),
            ("This phone is a zone of NUC".to_string(), true)
        );
        // Through the tunnel the node can't reach the phone's player: the app plays itself
        assert_eq!(
            player_service("NUC", false, true),
            ("Plays music from NUC".to_string(), false)
        );
        assert_eq!(
            player_service("", true, false),
            ("Plays music from your node".to_string(), false)
        );
    }

    /// The node found on the network is taken at 127.0.0.1 only when the node there has its id;
    /// a node without an id is never taken for another.
    #[test]
    fn only_the_found_node_is_taken_at_this_computers_address() {
        assert!(same_node("node-1", "node-1"));
        assert!(!same_node("node-1", "node-2"), "another node on this computer");
        assert!(!same_node("node-1", ""), "a node that names no id");
        assert!(!same_node("", ""), "nothing to compare");
    }

    /// Another node chosen (or none): the offline page no longer waits for the old one.
    #[test]
    fn the_offline_page_waits_only_for_the_remembered_node() {
        // A newer opening, a node's page or another node ends the wait, whatever else goes on;
        // something under way, or another page on screen, only puts it off
        for (busy, shown) in [(false, true), (true, true), (false, false), (true, false)] {
            assert_eq!(offline_round(false, true, busy, shown), Round::End);
            assert_eq!(offline_round(true, false, busy, shown), Round::End);
            let go = if !busy && shown { Round::Reach } else { Round::Skip };
            assert_eq!(offline_round(true, true, busy, shown), go);
        }
        let node = |url: &str, id: &str| {
            let mut s = Settings::new(url, "");
            s.node_id = id.into();
            s
        };
        let then = node("http://192.168.1.20:7788", "node-1");
        let mut same = then.clone();
        same.player_address = "192.168.1.5:9000".into();
        assert!(waits_for_node(Some(&same), &then));
        assert!(!waits_for_node(None, &then), "the node was forgotten");
        same.account = "anna".into();
        assert!(
            !waits_for_node(Some(&same), &then),
            "someone else signed in there"
        );
        for (url, id) in [
            ("http://192.168.1.30:7788", "node-1"),
            ("http://192.168.1.20:7788", "node-2"),
        ] {
            assert!(!waits_for_node(Some(&node(url, id)), &then), "{url} {id}");
        }
    }

    /// A node that answers late, after the person went elsewhere: its answer isn't taken, and
    /// reaching it is given up where it is.
    #[tokio::test]
    async fn a_late_answer_after_another_choice_is_dropped() {
        use std::sync::atomic::{AtomicBool, Ordering};
        struct Reaching<'a>(&'a AtomicBool);
        impl Drop for Reaching<'_> {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }
        let (still, given_up) = (AtomicBool::new(true), AtomicBool::new(false));
        let waits = || still.load(Ordering::SeqCst);
        assert_eq!(while_waiting(waits, async { 1 }).await, Some(1));
        let reaching = async {
            let _tunnel = Reaching(&given_up);
            std::future::pending::<()>().await;
        };
        let elsewhere = async {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            still.store(false, Ordering::SeqCst);
        };
        let (r, ()) = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            tokio::join!(while_waiting(waits, reaching), elsewhere)
        })
        .await
        .expect("the wait ends");
        assert_eq!(r, None);
        assert!(
            given_up.load(Ordering::SeqCst),
            "nothing goes on in the background"
        );
        // An answer that comes together with the other choice isn't taken either
        assert_eq!(while_waiting(waits, async { 1 }).await, None);
    }

    /// Back from offline: a refused or missing sign-in sends the app to its connect page, which
    /// signs in again; a node that doesn't answer is tried again later.
    #[test]
    fn a_refused_sign_in_ends_the_offline_wait() {
        assert!(needs_new_sign_in(node::REFUSED));
        assert!(needs_new_sign_in(node::NEEDS_SIGN_IN));
        assert!(!needs_new_sign_in("Can't reach http://192.168.1.10:7788"));
        assert!(!needs_new_sign_in("The node answered 503"));
        assert!(is_app_page(&connect_page()), "the connect page is the app's own");
        assert!(connect_page().path().ends_with("/index.html"));
    }

    /// A node of `owner` that signs in `who` as `role`, once Pubky Ring's request was shown.
    fn node_of(owner: &str, who: &str, role: &str) -> String {
        use std::io::{Read, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        let mut ring = url::Url::parse("pubkyauth://signin").unwrap();
        ring.query_pairs_mut()
            .append_pair("caps", pm_pubky::homeserver::CONTROLLER_CAPABILITIES);
        let start =
            serde_json::json!({"id": "s1", "url": ring.as_str(), "owner": owner, "node_name": "Living room"});
        let poll = serde_json::json!({"status": "ok", "token": "theirs", "user": who, "role": role});
        std::thread::spawn(move || {
            for mut c in l.incoming().flatten() {
                let mut buf = [0u8; 4096];
                let n = c.read(&mut buf).unwrap_or(0);
                let poll_asked = String::from_utf8_lossy(&buf[..n]).starts_with("GET /v1/auth/pubky/poll");
                let body = if poll_asked {
                    poll.to_string()
                } else {
                    start.to_string()
                };
                let _ = c.write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                );
            }
        });
        url
    }

    /// Someone else's node: the first look names its owner and Pubky Ring is not asked; after the
    /// yes on the page it is, and the settings then keep the person apart from the owner. The
    /// owner's own sign-in asks Ring at once, as before.
    #[tokio::test]
    async fn pubky_ring_is_asked_for_someone_elses_node_only_after_the_yes() {
        const OLGA: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        const ANNA: &str = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        async fn go(s: &Settings) -> (Result<AtNode, String>, Vec<(String, Option<String>, bool)>) {
            let stop = ring_wait::Stop::begin(std::time::Duration::from_secs(20));
            let mut asked = Vec::new();
            let ring = |url, step, auto| asked.push((url, step, auto));
            let r = sign_in_at_node(&stop, s, Some("Living room"), ring).await;
            (r, asked)
        }
        // (the sign-in counter is shared)
        let _one = ring_wait::tests::SERIAL.lock().await;
        let mut s = Settings::new(&node_of(OLGA, ANNA, "listener"), "");
        s.account = ANNA.into();
        let (r, asked) = go(&s).await;
        match r {
            Ok(AtNode::Ask(whose)) => assert_eq!(
                (whose.owner.as_str(), whose.node_name.as_str()),
                (OLGA, "Living room")
            ),
            other => panic!("the page asks first, got {other:?}"),
        }
        assert!(asked.is_empty(), "Pubky Ring was asked before the yes: {asked:?}");
        // The yes keeps the owner the page named
        s.owner = OLGA.into();
        let (r, asked) = go(&s).await;
        assert_eq!(asked.len(), 1);
        match r {
            Ok(AtNode::SignedIn(done)) => {
                assert_eq!(
                    (done.token.as_str(), done.account.as_str(), done.owner.as_str()),
                    ("theirs", ANNA, OLGA)
                );
                assert!(done.listener());
            }
            other => panic!("signed in as someone with music access, got {other:?}"),
        }
        // The owner: at once
        let mut s = Settings::new(&node_of(OLGA, OLGA, "owner"), "");
        s.account = OLGA.into();
        let (r, asked) = go(&s).await;
        assert_eq!(asked.len(), 1);
        assert!(matches!(r, Ok(AtNode::SignedIn(done)) if !done.listener() && done.owner == OLGA));
        // Saved as the owner, and the node is someone else's now: asked about, not signed in to
        let mut s = Settings::new(&node_of(OLGA, ANNA, "listener"), "");
        (s.account, s.owner) = (ANNA.into(), ANNA.into());
        let (r, asked) = go(&s).await;
        assert!(matches!(r, Ok(AtNode::Ask(_))) && asked.is_empty());
    }

    #[test]
    fn return_links_are_added_only_when_opened_on_this_device() {
        let plain = "pubkyauth://signin?caps=%2Fpriv%2Fpubky.music%2F%3Ar&relay=https%3A%2F%2Fhttprelay.pubky.app%2Finbox%2Fx&secret=abc";
        // What the page gets: the QR code and Passport keep the plain request, none of the links
        let page = RingUrl::of(plain.to_string(), None, false);
        let key = "00112233445566aa";
        assert_eq!(page.url, plain);
        assert!(page.qr_svg.contains("<svg"), "QR code generated");
        assert_eq!(page.qr_svg, qr_svg(plain));
        assert_ne!(
            page.qr_svg,
            qr_svg(&ring_open_url(plain, Some(key)).unwrap()),
            "another code with the links"
        );
        let passport = page.passport_url;
        assert!(passport.starts_with("https://passport.pubky.app/authorize#d="));
        assert!(is_passport_link(&url::Url::parse(&passport).unwrap()));
        let decoded_fragment = passport.split_once("#d=").unwrap().1;
        assert!(!decoded_fragment.contains("x-success"));
        assert!(!decoded_fragment.contains("x-error"));
        assert!(!decoded_fragment.contains("x-cancel"));

        // open_ring adds x-success, x-error, x-cancel percent-encoded once.
        let opened = ring_open_url(plain, Some(key)).unwrap();
        assert!(opened.starts_with("pubkyauth://signin?"));
        for (param, kind) in [
            ("x-success", "done"),
            ("x-error", "error"),
            ("x-cancel", "cancel"),
        ] {
            let link = format!("{param}=odeion%3A%2F%2Fring%2F{kind}%2F{key}");
            assert!(opened.split(['?', '&']).any(|p| p == link), "{link} in {opened}");
        }
        assert!(
            !opened.contains("%253A"),
            "percent-encoded once, never twice: {opened}"
        );
        // Calling twice does not duplicate callback params.
        let opened_twice = ring_open_url(&opened, None).unwrap();
        assert_eq!(opened_twice.matches("x-success=").count(), 1);

        // Only Qobuz's own sign-in OAuth page activates the Android background hold.
        assert!(is_qobuz_signin_link(&url::Url::parse("https://www.qobuz.com/signin/oauth?ext_app_id=100000000&redirect_url=http://127.0.0.1:9/qobuz/callback/n").unwrap()));
        assert!(!is_qobuz_signin_link(
            &url::Url::parse("http://www.qobuz.com/signin/oauth").unwrap()
        ));
        assert!(!is_qobuz_signin_link(
            &url::Url::parse("https://evil.qobuz.com/signin/oauth").unwrap()
        ));
        assert!(!is_qobuz_signin_link(
            &url::Url::parse("https://www.qobuz.com/album/123").unwrap()
        ));
        // No sign-in of the app's own (the Log in page opens Ring): the plain links
        assert!(
            opened_twice.ends_with("x-cancel=odeion%3A%2F%2Fring%2Fcancel"),
            "{opened_twice}"
        );
        assert!(ring_open_url("https://example.com", None).is_err());
    }

    #[test]
    fn sign_in_outcomes_cover_all_four_cases_and_read_errors() {
        // 1. Node found and answering (both phone and desktop)
        assert_eq!(
            decide_after_record(Ok(Some("node-1")), true),
            OutcomeDecision::ConnectNode("node-1")
        );
        assert_eq!(
            decide_after_record(Ok(Some("node-1")), false),
            OutcomeDecision::ConnectNode("node-1")
        );
        // 2. No node on phone -> phone mode
        assert_eq!(
            decide_after_record::<&str>(Ok(None), true),
            OutcomeDecision::OpenPhone
        );
        // 4. No node on desktop -> desktop no-node guide
        assert_eq!(
            decide_after_record::<&str>(Ok(None), false),
            OutcomeDecision::NoNodeDesktop
        );
        // 5. Failed read -> error (NOT no node), plain wording
        match decide_after_record::<&str>(Err("homeserver timed out".into()), true) {
            OutcomeDecision::RecordFailed(msg) => {
                assert!(msg.contains("homeserver timed out"));
                let lower = msg.to_lowercase();
                assert!(
                    !lower.contains("identity")
                        && !lower.contains("record")
                        && !lower.contains("capabilities"),
                    "{msg}"
                );
            }
            other => panic!("expected RecordFailed, got {other:?}"),
        }
        // Unreachable classification
        assert!(is_node_unreachable_error("Can't reach http://192.168.1.10:7788"));
        assert!(is_node_unreachable_error("The node answered 503"));
        assert!(!is_node_unreachable_error(
            "That account has no music access on this node"
        ));
        assert!(!is_node_unreachable_error(ring_wait::CANCELLED));
        // Step 2 label
        let s2_phone = step2_label("Living room", true);
        assert_eq!(s2_phone, "Step 2 of 2: let this phone in to Living room");
        assert_eq!(
            step2_label("", true),
            "Step 2 of 2: let this phone in to your node"
        );
        assert_eq!(
            step2_label("Living room", false),
            "Step 2 of 2: let this computer in to Living room"
        );
    }

    #[test]
    fn kept_phone_session_and_account_isolation() {
        const ANN: &str = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const BO: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let base = std::env::temp_dir().join(format!("pm-desktop-kept-session-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let ann_dir = base.join("phone").join(ANN);
        std::fs::create_dir_all(&ann_dir).unwrap();
        std::fs::write(ann_dir.join("pubky-session"), "anna-session-secret\n").unwrap();
        let ann_marker =
            br#"{"bookmarks":2,"collections":1,"tags":3,"services":["tidal"],"history":["song-1"]}"#;
        std::fs::write(ann_dir.join("state.json"), ann_marker).unwrap();

        assert!(phone::has_session_in(&base, ANN));
        assert_eq!(
            phone::load_session_secret_in(&base, ANN).as_deref(),
            Some("anna-session-secret")
        );
        assert!(!phone::has_session_in(&base, BO));
        assert_eq!(phone::load_session_secret_in(&base, BO), None);
        assert!(!phone::has_session_in(&base, "../escape"));
        assert_eq!(phone::load_session_secret_in(&base, "../escape"), None);

        // Another account connects/stores on the same device: Anna's kept session and data stay intact.
        let bo_dir = base.join("phone").join(BO);
        std::fs::create_dir_all(&bo_dir).unwrap();
        std::fs::write(bo_dir.join("pubky-session"), "bo-session-secret").unwrap();
        std::fs::write(bo_dir.join("state.json"), br#"{"bookmarks":0}"#).unwrap();

        assert_eq!(
            phone::load_session_secret_in(&base, ANN).as_deref(),
            Some("anna-session-secret")
        );
        assert_eq!(std::fs::read(ann_dir.join("state.json")).unwrap(), ann_marker);
        assert_eq!(
            phone::load_session_secret_in(&base, BO).as_deref(),
            Some("bo-session-secret")
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn leave_unreachable_node_and_origin_guard() {
        let app_url = connect_page();
        let node_origin = Some("http://192.168.1.20:7788");
        let local_origin = Some("http://127.0.0.1:41001");
        let phone_origin = Some("http://127.0.0.1:41002");

        assert!(leave_origin_allowed(
            &app_url,
            node_origin,
            local_origin,
            phone_origin
        ));
        assert!(leave_origin_allowed(
            &url::Url::parse("http://192.168.1.20:7788/settings/device").unwrap(),
            node_origin,
            local_origin,
            phone_origin,
        ));
        assert!(leave_origin_allowed(
            &url::Url::parse("http://127.0.0.1:41001/settings").unwrap(),
            node_origin,
            local_origin,
            phone_origin,
        ));
        assert!(!leave_origin_allowed(
            &url::Url::parse("http://127.0.0.1:41002/settings").unwrap(),
            node_origin,
            local_origin,
            phone_origin,
        ));
        assert!(!leave_origin_allowed(
            &url::Url::parse("https://evil.example/settings/device").unwrap(),
            node_origin,
            local_origin,
            phone_origin,
        ));

        // Bind then drop an ephemeral port so the node is closed/unreachable; leaving completes quickly.
        let closed = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            format!("http://{}", l.local_addr().unwrap())
        };
        let s = Settings {
            via: closed,
            token: "pml_unreachable_tok".into(),
            ..Default::default()
        };
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            node::revoke_token_best_effort(s),
        )
        .await
        .expect("leaving an unreachable node completes promptly");
    }

    #[tokio::test]
    async fn old_node_without_new_fields_works_with_app() {
        use std::io::{Read, Write};
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        const OLGA: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let revokes = Arc::new(AtomicUsize::new(0));
        let revokes_srv = revokes.clone();
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        let mut ring = url::Url::parse("pubkyauth://signin").unwrap();
        ring.query_pairs_mut()
            .append_pair("caps", pm_pubky::homeserver::CONTROLLER_CAPABILITIES);
        let ring_url = ring.to_string();

        std::thread::spawn(move || {
            for mut c in l.incoming().flatten() {
                let mut buf = [0u8; 4096];
                let n = c.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let (status, body) = if req.starts_with("GET /v1/info ") {
                    ("200 OK", serde_json::json!({"name": "Old box"}).to_string())
                } else if req.starts_with("POST /v1/auth/pubky/start ") {
                    (
                        "200 OK",
                        serde_json::json!({"id": "old-1", "url": ring_url, "owner": OLGA}).to_string(),
                    )
                } else if req.starts_with("DELETE /v1/me/token ") {
                    if req.to_ascii_lowercase().contains("authorization: bearer old-tok") {
                        revokes_srv.fetch_add(1, Ordering::SeqCst);
                    }
                    (
                        "404 Not Found",
                        serde_json::json!({"error": "not found"}).to_string(),
                    )
                } else {
                    ("404 Not Found", "{}".to_string())
                };
                let _ = c.write_all(
                    format!(
                        "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                );
            }
        });

        let s = Settings {
            via: url,
            token: "old-tok".into(),
            ..Default::default()
        };
        let info = node::probe(&s).await.expect("old node /v1/info parses");
        assert_eq!(info.name, "Old box");
        assert_eq!(info.id, "");

        let started = node::start_sign_in(&s)
            .await
            .expect("old node /v1/auth/pubky/start without node_name parses");
        assert_eq!(started.id, "old-1");
        assert_eq!(started.owner, OLGA);

        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            node::revoke_token_best_effort(s),
        )
        .await
        .expect("404 on older node /v1/me/token still finishes cleanly");
        assert_eq!(revokes.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn tauri_acl_lists_every_connect_and_leave_command() {
        let build = include_str!("../build.rs");
        for cmd in ["phone_account", "connect_with_kept", "resume_phone", "node_leave"] {
            assert!(
                build.contains(&format!("\"{cmd}\"")),
                "build.rs COMMANDS must list {cmd}"
            );
        }
        let default_cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        let perms: Vec<&str> = default_cap["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        for perm in [
            "allow-phone-account",
            "allow-connect-with-kept",
            "allow-resume-phone",
            "allow-node-leave",
        ] {
            assert!(
                perms.contains(&perm),
                "capabilities/default.json must include {perm}"
            );
        }
        assert!(native::PAGE_COMMANDS.contains(&"node_leave"));
    }

    #[tokio::test]
    async fn leave_revokes_through_tunnel_before_closing() {
        use std::io::{Read, Write};
        use std::sync::{
            atomic::{AtomicBool, AtomicUsize, Ordering},
            Arc,
        };
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let via = format!("http://{}", l.local_addr().unwrap());
        let closed = Arc::new(AtomicBool::new(false));
        let closed_srv = closed.clone();
        let revoked_while_open = Arc::new(AtomicUsize::new(0));
        let rwo_srv = revoked_while_open.clone();

        std::thread::spawn(move || {
            if let Ok((mut c, _)) = l.accept() {
                let mut buf = [0u8; 2048];
                let n = c.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                if req.starts_with("DELETE /v1/me/token ") && !closed_srv.load(Ordering::SeqCst) {
                    rwo_srv.fetch_add(1, Ordering::SeqCst);
                }
                let _ = c.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}");
            }
        });

        let s = Settings {
            via,
            token: "pml_tunneled".into(),
            ..Default::default()
        };
        let closed_cb = closed.clone();
        revoke_then_close_tunnel(Some(s), move || async move {
            closed_cb.store(true, Ordering::SeqCst);
        })
        .await;
        assert!(closed.load(Ordering::SeqCst));
        assert_eq!(revoked_while_open.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn connect_with_kept_stalled_restore_times_out_and_cancels() {
        let _one = ring_wait::tests::SERIAL.lock().await;
        let stop = ring_wait::Stop::begin(std::time::Duration::from_secs(5));
        let err = restore_kept_with_stop(
            &stop,
            std::time::Duration::from_millis(30),
            std::future::pending::<Result<(), ()>>(),
        )
        .await
        .unwrap_err();
        assert!(
            err.contains("didn’t answer in time"),
            "stalled restore must fail with retryable timeout message: {err}"
        );

        let stop2 = ring_wait::Stop::begin(std::time::Duration::from_secs(5));
        let waiter = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
            ring_wait::cancel();
        });
        let canceled = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            restore_kept_with_stop(
                &stop2,
                std::time::Duration::from_secs(30),
                std::future::pending::<Result<(), ()>>(),
            ),
        )
        .await
        .expect("cancel must stop stalled restore promptly")
        .unwrap_err();
        let _ = waiter.await;
        assert!(!canceled.is_empty());
    }

    #[test]
    fn left_account_survives_restart_without_auto_opening_phone_mode() {
        const ANN: &str = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        let dir = std::env::temp_dir().join(format!("pm-desktop-left-restart-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        phone::store_left_in(&dir, Some(ANN)).unwrap();
        assert_eq!(phone::load_left_in(&dir).as_deref(), Some(ANN));
        assert_eq!(phone::load_saved(&dir.join("phone.json")), None);
        assert!(phone::store_left_in(&dir, Some("../bad")).is_ok());
        assert_eq!(phone::load_left_in(&dir), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
