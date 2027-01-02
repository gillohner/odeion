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
#[cfg(any(test, target_os = "android"))]
mod media_feed;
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

use serde::{Deserialize, Serialize};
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
    /// The iroh tunnel to the node and the local address its page is shown at (ADR 0013).
    remote: tokio::sync::Mutex<Remote>,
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
    /// Device sign-outs that were not confirmed when leaving a node: each pending sign-out is the
    /// moved `node.json` (mode `0600`) inside `pending-signouts/`.
    pending_sign_outs: PendingSignOuts,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct PendingFile {
    #[serde(flatten)]
    settings: Settings,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    api_token_kept: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
struct LeaveNotice {
    node: String,
    #[serde(default)]
    api_token: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    unreadable: bool,
}

#[derive(Clone, Debug)]
enum PendingItem {
    SignOut {
        path: PathBuf,
        settings: Box<Settings>,
        node: String,
        api_token_kept: bool,
    },
    UnreadableFile(PathBuf),
    UnreadableFolder,
}

impl From<&PendingItem> for LeaveNotice {
    fn from(item: &PendingItem) -> Self {
        match item {
            PendingItem::SignOut {
                node, api_token_kept, ..
            } => Self {
                node: node.clone(),
                api_token: *api_token_kept,
                unreadable: false,
            },
            PendingItem::UnreadableFile(_) | PendingItem::UnreadableFolder => Self {
                node: String::new(),
                api_token: false,
                unreadable: true,
            },
        }
    }
}

#[derive(Serialize, Clone, Debug, PartialEq)]
struct RetryLeaveOutcome {
    ok: bool,
    #[serde(default)]
    api_token: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    next: Option<LeaveNotice>,
}

struct PendingSignOuts {
    dir: PathBuf,
    items: Mutex<Vec<PendingItem>>,
}

fn ensure_pending_dir(dir: &std::path::Path) -> std::io::Result<()> {
    let mut b = std::fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        b.mode(0o700);
    }
    b.create(dir)
}

fn is_api_token_file(path: &std::path::Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.ends_with(".api-token.json"))
}

fn remove_pending_file(path: &std::path::Path) -> std::io::Result<()> {
    match std::fs::remove_file(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        r => r,
    }
}

fn load_pending_file(path: PathBuf) -> PendingItem {
    let Ok(bytes) = std::fs::read(&path) else {
        return PendingItem::UnreadableFile(path);
    };
    let Ok(mut pf) = serde_json::from_slice::<PendingFile>(&bytes) else {
        return PendingItem::UnreadableFile(path);
    };
    if is_api_token_file(&path) {
        pf.api_token_kept = true;
        pf.settings.token.clear();
    }
    if pf.settings.node_url.trim().is_empty() || (!pf.api_token_kept && pf.settings.token.trim().is_empty()) {
        return PendingItem::UnreadableFile(path);
    }
    pf.settings.node_url = settings::normalize_url(&pf.settings.node_url);
    pf.settings.token = pf.settings.token.trim().to_string();
    pf.settings.iroh = pf.settings.iroh.trim().to_string();
    pf.settings.via.clear();
    let node = node_label(&pf.settings);
    PendingItem::SignOut {
        path,
        settings: Box::new(pf.settings),
        node,
        api_token_kept: pf.api_token_kept,
    }
}

fn load_pending_dir(dir: &std::path::Path) -> std::io::Result<Vec<PendingItem>> {
    let rd = match std::fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    let mut paths = Vec::new();
    let mut read_err = false;
    for entry in rd {
        match entry {
            Ok(e) => paths.push(e.path()),
            Err(_) => read_err = true,
        }
    }
    paths.sort();
    let mut items: Vec<PendingItem> = paths.into_iter().map(load_pending_file).collect();
    if read_err {
        items.push(PendingItem::UnreadableFolder);
    }
    Ok(items)
}

fn same_pending_connection(disk: &Settings, mem: &Settings) -> bool {
    !disk.node_url.trim().is_empty()
        && settings::normalize_url(&disk.node_url) == settings::normalize_url(&mem.node_url)
        && disk.token.trim() == mem.token.trim()
        && disk.iroh.trim() == mem.iroh.trim()
        && disk.node_name == mem.node_name
}

impl PendingSignOuts {
    fn lock_items(&self) -> std::sync::MutexGuard<'_, Vec<PendingItem>> {
        self.items.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn open(dir: PathBuf) -> Self {
        let items = load_pending_dir(&dir).unwrap_or_else(|e| {
            tracing::warn!(?dir, "cannot open pending sign-outs folder: {e}");
            vec![PendingItem::UnreadableFolder]
        });
        Self {
            dir,
            items: Mutex::new(items),
        }
    }

    fn move_node_file(&self, node_path: &std::path::Path, old_s: &Settings) -> std::io::Result<PathBuf> {
        static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        ensure_pending_dir(&self.dir)?;
        let ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dest = self
            .dir
            .join(format!("{ms:013}-{}-{seq}.json", std::process::id()));
        match std::fs::read(node_path) {
            Ok(bytes) => {
                let matches = serde_json::from_slice::<Settings>(&bytes)
                    .ok()
                    .is_some_and(|disk| same_pending_connection(&disk, old_s));
                if !matches {
                    settings::save(node_path, Some(old_s)).map_err(std::io::Error::other)?;
                }
                std::fs::rename(node_path, &dest)?;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let bytes = serde_json::to_vec_pretty(old_s).map_err(std::io::Error::other)?;
                settings::write_atomic_0600_via(&dest, self.dir.parent().unwrap_or(&self.dir), &bytes)?;
            }
            Err(_) => {
                settings::save(node_path, Some(old_s)).map_err(std::io::Error::other)?;
                std::fs::rename(node_path, &dest)?;
            }
        }
        let mut retry_s = old_s.clone();
        retry_s.via.clear();
        self.lock_items().push(PendingItem::SignOut {
            path: dest.clone(),
            settings: Box::new(retry_s),
            node: node_label(old_s),
            api_token_kept: false,
        });
        Ok(dest)
    }

    fn finish(&self, target: &std::path::Path, outcome: &node::RevokeOutcome) -> Result<(), String> {
        let mut guard = self.lock_items();
        let Some(idx) = guard
            .iter()
            .position(|item| matches!(item, PendingItem::SignOut { path, .. } if path == target))
        else {
            return Ok(());
        };
        match outcome {
            node::RevokeOutcome::Confirmed => {
                if let PendingItem::SignOut { path, .. } = &guard[idx] {
                    remove_pending_file(path).map_err(|e| {
                        format!("Signed out on the node, but couldn’t remove the pending note: {e}")
                    })?;
                    guard.remove(idx);
                }
            }
            node::RevokeOutcome::ApiTokenKept => {
                if let PendingItem::SignOut {
                    path,
                    settings,
                    api_token_kept,
                    ..
                } = &mut guard[idx]
                {
                    *api_token_kept = true;
                    settings.token.clear();
                    let pf = PendingFile {
                        settings: (**settings).clone(),
                        api_token_kept: true,
                    };
                    let tmp_dir = self.dir.parent().unwrap_or(&self.dir);
                    if let Err(e) = serde_json::to_vec_pretty(&pf)
                        .map_err(std::io::Error::other)
                        .and_then(|b| settings::write_atomic_0600_via(path, tmp_dir, &b))
                    {
                        tracing::warn!(?path, "cannot rewrite pending API-token sign-out: {e}");
                        let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("signout");
                        let api_path = path.with_file_name(format!("{stem}.api-token.json"));
                        if !is_api_token_file(path) && std::fs::rename(&*path, &api_path).is_ok() {
                            *path = api_path;
                        }
                    }
                }
            }
            node::RevokeOutcome::Failed(_) => {}
        }
        Ok(())
    }

    fn dismiss_first(&self) -> Result<Option<LeaveNotice>, String> {
        let mut guard = self.lock_items();
        match guard.first() {
            None => Ok(None),
            Some(PendingItem::SignOut { path, .. } | PendingItem::UnreadableFile(path)) => {
                remove_pending_file(path)
                    .map_err(|e| format!("Couldn’t dismiss the pending sign-out: {e}"))?;
                guard.remove(0);
                Ok(guard.first().map(LeaveNotice::from))
            }
            Some(PendingItem::UnreadableFolder) => {
                *guard = load_pending_dir(&self.dir)
                    .map_err(|e| format!("Couldn’t read pending sign-outs: {e}"))?;
                Ok(guard.first().map(LeaveNotice::from))
            }
        }
    }

    fn first_notice(&self) -> Option<LeaveNotice> {
        self.lock_items().first().map(LeaveNotice::from)
    }

    fn first_retry(&self) -> Option<Result<(PathBuf, Settings), bool>> {
        self.lock_items().first().map(|item| match item {
            PendingItem::SignOut {
                path,
                settings,
                api_token_kept: false,
                ..
            } => Ok((path.clone(), (**settings).clone())),
            PendingItem::SignOut {
                api_token_kept: true, ..
            } => Err(true),
            PendingItem::UnreadableFile(_) | PendingItem::UnreadableFolder => Err(false),
        })
    }

    fn has_pending(&self) -> bool {
        !self.lock_items().is_empty()
    }
}

/// The node away from home.
#[derive(Default)]
struct Remote {
    /// The iroh tunnel, while the node is reached through it.
    tunnel: Option<pm_remote::ClientTunnel>,
    /// The local addresses the node's page was shown at in this run, and for whom; the tunnel is behind
    /// one of them at most. The app holds each for the whole run, also once another person or node has
    /// one, and only ever shows a page there while it does: nobody else on this device can answer at an
    /// address the page kept a sign-in for.
    doors: Vec<(Shown, pm_remote::LocalDoor)>,
}

/// Whose pages a local address shows: the node's iroh key and the person signed in there. With a
/// pasted token nobody knows whose it is, so each token counts as a person of its own.
#[derive(Clone, PartialEq)]
struct Shown {
    node: String,
    account: String,
    pasted: String,
}

impl Shown {
    fn of(s: &Settings) -> Self {
        Shown {
            node: s.iroh.clone(),
            account: s.account.clone(),
            pasted: match s.account.is_empty() {
                true => s.token.clone(),
                false => String::new(),
            },
        }
    }
}

impl Remote {
    /// At the app's start: the port the remembered node was last shown at, taken before anything else
    /// can have it. Without one, or with that port taken, a door is opened when it is needed.
    async fn at_start(s: Option<&Settings>) -> Self {
        let mut doors = Vec::new();
        if let Some((s, port)) = s.and_then(|s| Some((s, s.tunnel_port()?))) {
            match pm_remote::LocalDoor::open_at(port).await {
                Ok(d) => doors.push((Shown::of(s), d)),
                Err(e) => tracing::info!(port, "the node's kept local port is taken: {e}"),
            }
        }
        Remote { tunnel: None, doors }
    }

    /// `http://127.0.0.1:{port}` for the node and person in `s`, when the app holds one.
    fn origin_for(&self, s: &Settings) -> Option<String> {
        let shown = Shown::of(s);
        let (_, door) = self.doors.iter().find(|(whose, _)| *whose == shown)?;
        Some(format!("http://{}", door.local_addr()))
    }

    /// The node answers at its address: no tunnel any more.
    fn leave(&mut self) {
        self.doors.iter().for_each(|(_, door)| door.shut());
        self.tunnel.take();
    }

    /// Shut every held local address and hand over the active tunnel so the caller can revoke this
    /// device's token over it before closing.
    fn take_for_leave(&mut self) -> Option<pm_remote::ClientTunnel> {
        self.doors.iter().for_each(|(_, door)| door.shut());
        self.tunnel.take()
    }

    /// The node in `s` is reached through `tunnel` from now on: `s` gets the local address to show it
    /// at, the same as before for the same node and person. `before` is the connection remembered.
    async fn keep(
        &mut self,
        tunnel: pm_remote::ClientTunnel,
        s: &mut Settings,
        before: Option<&Settings>,
    ) -> Result<(), String> {
        let shown = Shown::of(s);
        if !self.doors.iter().any(|(whose, _)| *whose == shown) {
            let port = s.tunnel_port().or_else(|| {
                before
                    .filter(|b| Shown::of(b) == shown)
                    .and_then(Settings::tunnel_port)
            });
            let door = pm_remote::LocalDoor::open(port)
                .await
                .map_err(|e| format!("No local address for remote access: {e}"))?;
            self.doors.push((shown.clone(), door));
        }
        for (whose, door) in &self.doors {
            if *whose != shown {
                door.shut();
                continue;
            }
            door.lead_to(&tunnel);
            s.via = format!("http://{}", door.local_addr());
            s.keep_tunnel_port(door.local_addr().port());
        }
        if let Some(old) = self.tunnel.replace(tunnel) {
            old.close().await;
        }
        Ok(())
    }
}

/// Raised when the offline page opens and when a node's page does: only the newest opening of the
/// offline page waits for the node to come back.
static RETURNING: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

impl AppState {
    /// The local server the window may show now (phone mode's, or none).
    fn set_local_origin(&self, origin: Option<String>) {
        *self.local_origin.lock().unwrap_or_else(PoisonError::into_inner) = origin;
    }

    fn local_origin_string(&self) -> Option<String> {
        self.local_origin
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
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

    /// Store `s` only while the current settings still name `node_url` and its person: the check and the store
    /// under one lock, so a registration that finishes after the app connected to another node
    /// never writes that node's settings over the new one's. Whether it was stored.
    fn store_if_node(&self, node_url: &str, s: Settings) -> bool {
        store_if_node(&self.settings, &self.path, node_url, s)
    }
}

/// Save `s` and make it the current settings under the settings lock (also for tests).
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

struct SyncState {
    target: Option<(String, String)>,
    gen: u64,
    who: String,
}

/// Tracks token generation across settings changes within a single app run.
struct TokenSync {
    boot_id: String,
    /// The origins the window's [`init_script_with`] hands the startup token to ([`start_origins`]),
    /// and that token: the node shown at one of them for the first time in this run is no change.
    start: (Vec<String>, String),
    /// The origins shown so far. Back at one, the page may hold the token of someone who logged in
    /// there meanwhile, so that is a change like any other.
    shown: Mutex<Vec<String>>,
    last: Mutex<SyncState>,
    /// Origins recently left via `node_leave` or `forget`, mapped to a leave id so the next page
    /// load at that origin wipes per-person `localStorage` keys once even if `pm.token` matched or
    /// the app restarted before another user connected.
    left_origins: Mutex<Vec<(String, String)>>,
    wipe_path: Option<PathBuf>,
    wipe_unreadable: bool,
}

/// Where the remembered node's page may open at the start with its token already there: at its
/// address, and at the local address the app holds for it (`door`, [`Remote::origin_for`]).
fn start_origins(s: Option<&Settings>, door: Option<String>) -> Vec<String> {
    let Some(at) = s.and_then(Settings::origin) else {
        return Vec::new();
    };
    std::iter::once(at).chain(door).collect()
}

fn next_boot_id() -> String {
    let ns = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{}-{ns:x}", std::process::id())
}

fn collect_left_origins(old: Option<&Settings>, extra_origin: Option<&str>) -> Vec<String> {
    let mut origins = Vec::new();
    let mut push = |o: String| {
        if !o.is_empty() && !origins.contains(&o) {
            origins.push(o);
        }
    };
    if let Some(s) = old {
        if let Some(o) = s.origin() {
            push(o);
        }
        if !s.node_url.is_empty() {
            if let Some(o) = Settings::new(&s.node_url, "").origin() {
                push(o);
            }
        }
        if let Some(port) = s.tunnel_port() {
            push(format!("http://127.0.0.1:{port}"));
        }
    }
    if let Some(extra) = extra_origin {
        push(extra.to_string());
    }
    origins
}

fn hash32_pair(s: &str) -> String {
    let (mut a, mut c) = (5381u32, 52711u32);
    for b in s.as_bytes() {
        a = a.wrapping_mul(33) ^ (*b as u32);
        c = c.wrapping_mul(33) ^ (*b as u32);
    }
    format!("{a:x}.{c:x}")
}

fn who_tag_parts(account: &str, node_id: &str, iroh: &str) -> String {
    if account.is_empty() && node_id.is_empty() && iroh.is_empty() {
        return String::new();
    }
    let h = |s: &str| {
        if s.is_empty() {
            String::new()
        } else {
            hash32_pair(s)
        }
    };
    format!("{}:{}:{}", h(account), h(node_id), h(iroh))
}

fn who_tag(s: Option<&Settings>) -> String {
    let Some(s) = s else {
        return String::new();
    };
    who_tag_parts(&s.account, &s.node_id, &s.iroh)
}

fn load_left_origins_checked(path: &std::path::Path) -> (Vec<(String, String)>, bool) {
    match std::fs::read(path) {
        Ok(bytes) => match serde_json::from_slice(&bytes) {
            Ok(v) => (v, false),
            Err(e) => {
                tracing::warn!(?path, "cannot parse left-origins file: {e}");
                (Vec::new(), true)
            }
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (Vec::new(), false),
        Err(e) => {
            tracing::warn!(?path, "cannot read left-origins file: {e}");
            (Vec::new(), true)
        }
    }
}

#[cfg(test)]
fn load_left_origins(path: &std::path::Path) -> Vec<(String, String)> {
    load_left_origins_checked(path).0
}

fn save_left_origins(path: &std::path::Path, entries: &[(String, String)], unreadable: bool) {
    if unreadable {
        return;
    }
    if entries.is_empty() {
        let _ = std::fs::remove_file(path);
        return;
    }
    if let Ok(bytes) = serde_json::to_vec(entries) {
        if let Err(e) = settings::write_atomic_0600(path, &bytes) {
            tracing::warn!(?path, "cannot write left-origins file: {e}");
        }
    }
}

impl TokenSync {
    fn with_wipe(
        initial: Option<&Settings>,
        origins: Vec<String>,
        left_origins: (Vec<(String, String)>, bool),
        wipe_path: Option<PathBuf>,
    ) -> Self {
        Self::with_id_and_wipe_state(
            initial,
            origins,
            next_boot_id(),
            left_origins.0,
            wipe_path,
            left_origins.1,
        )
    }

    #[cfg(test)]
    fn with_id(initial: Option<&Settings>, origins: Vec<String>, boot_id: impl Into<String>) -> Self {
        Self::with_id_and_wipe_state(initial, origins, boot_id, Vec::new(), None, false)
    }

    #[cfg(test)]
    fn with_id_and_wipe(
        initial: Option<&Settings>,
        origins: Vec<String>,
        boot_id: impl Into<String>,
        left_origins: Vec<(String, String)>,
        wipe_path: Option<PathBuf>,
    ) -> Self {
        Self::with_id_and_wipe_state(initial, origins, boot_id, left_origins, wipe_path, false)
    }

    fn with_id_and_wipe_state(
        initial: Option<&Settings>,
        origins: Vec<String>,
        boot_id: impl Into<String>,
        left_origins: Vec<(String, String)>,
        wipe_path: Option<PathBuf>,
        wipe_unreadable: bool,
    ) -> Self {
        let target = initial.and_then(|s| Some((s.origin()?, s.token.clone())));
        let who = who_tag(initial);
        Self {
            boot_id: boot_id.into(),
            start: (origins, initial.map(|s| s.token.clone()).unwrap_or_default()),
            shown: Mutex::new(target.iter().map(|(origin, _)| origin.clone()).collect()),
            last: Mutex::new(SyncState { target, gen: 0, who }),
            left_origins: Mutex::new(left_origins),
            wipe_path,
            wipe_unreadable,
        }
    }

    fn bump(&self) -> u64 {
        let mut guard = self.last.lock().unwrap_or_else(PoisonError::into_inner);
        guard.gen += 1;
        guard.gen
    }

    fn note(&self, s: Option<&Settings>) -> u64 {
        let now = s.and_then(|s| Some((s.origin()?, s.token.clone())));
        let who = who_tag(s);
        let mut guard = self.last.lock().unwrap_or_else(PoisonError::into_inner);
        guard.who = who;
        if guard.target != now {
            // Still as at the start, only reached the other way: the page gets its token as it loads
            let (origins, token) = &self.start;
            let mut shown = self.shown.lock().unwrap_or_else(PoisonError::into_inner);
            let known = now.as_ref().is_some_and(|(origin, t)| {
                let first = !shown.contains(origin);
                if first {
                    shown.push(origin.clone());
                }
                first && guard.gen == 0 && origins.contains(origin) && t == token
            });
            guard.target = now;
            if !known {
                guard.gen += 1;
            }
        }
        guard.gen
    }

    fn record_leave(&self, origins: &[String]) {
        if origins.is_empty() {
            return;
        }
        static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let id = format!(
            "{}-{}",
            self.boot_id,
            SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        );
        let mut guard = self.left_origins.lock().unwrap_or_else(PoisonError::into_inner);
        for o in origins {
            if o.is_empty() {
                continue;
            }
            guard.retain(|(existing, _)| existing != o);
            guard.push((o.clone(), id.clone()));
        }
        if guard.len() > 16 {
            let excess = guard.len() - 16;
            guard.drain(..excess);
        }
        if let Some(ref path) = self.wipe_path {
            save_left_origins(path, &guard, self.wipe_unreadable);
        }
    }

    fn left_origins_snapshot(&self) -> Vec<(String, String)> {
        self.left_origins
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn leave_id_for(&self, origin: &str) -> String {
        self.left_origins
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .iter()
            .find(|(o, _)| o == origin)
            .map(|(_, id)| id.clone())
            .unwrap_or_default()
    }

    fn current_gen(&self) -> u64 {
        self.last.lock().unwrap_or_else(PoisonError::into_inner).gen
    }

    fn current_who(&self) -> String {
        self.last
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .who
            .clone()
    }

    fn mark_script(&self) -> Option<String> {
        let gen = self.current_gen();
        (gen > 0).then(|| window_mark_script(&self.boot_id, gen))
    }

    fn mark_and_navigate_script(&self, url: &str) -> Option<String> {
        let gen = self.current_gen();
        (gen > 0).then(|| mark_and_navigate_script(&self.boot_id, gen, url))
    }

    #[cfg(test)]
    fn sync_script(&self, token: &str) -> String {
        token_sync_script_with(token, &self.boot_id, self.current_gen(), "", "")
    }

    fn sync_script_for(&self, origin: &str, token: &str) -> String {
        token_sync_script_with(
            token,
            &self.boot_id,
            self.current_gen(),
            &self.current_who(),
            &self.leave_id_for(origin),
        )
    }

    fn sync_phone_script(&self, key: &str, pubky: &str) -> String {
        token_sync_script_with(
            key,
            &self.boot_id,
            self.current_gen(),
            &who_tag_parts(pubky, "", ""),
            "",
        )
    }
}

/// What the page keeps in the browser for the person signed in there: `ACCOUNT_KEYS` in the web UI's
/// `05-login.js`, and the prefixes its log out removes.
const PERSONS_KEYS: [&str; 16] = [
    "pm.token",
    "pm.zone",
    "pm.zoneName",
    "pm.zoneGroup",
    "pm.zoneGone",
    "pm.alongHome",
    "pm.zonePicked",
    "pm.browserQueue",
    "pm.browserAt",
    "pm.setupHidden",
    "pm.bar",
    "pm.pendingLogin",
    "pm.tagPublicNoticeSeen",
    "pm.repeat",
    "pm.shuffle",
    "pm.homeCounts",
];
const PERSONS_PREFIXES: [&str; 7] = [
    "pm.up.",
    "pm.srcmine.",
    "pm.svclib.",
    "pm.svchome.",
    "pm.searches.",
    "pm.eqOn.",
    "pm.list.",
];

/// Disarms `saveBrowserQueue()` in `07-zones-volume.js` whenever an origin wipe fires so
/// `pagehide` never writes the prior account's queue back over cleared storage.
const WIPE_EVENT_JS: &str =
    "window.__pmAppWiped=true;try{window.dispatchEvent(new Event('pm:appwipe'));}catch(e){}";

/// Scripts for `pm.app.gave`: which token the app handed to the page at this address last, as a short
/// hash (the page's log out leaves it). Another token there is from someone who logged in on the page
/// itself; the app's own renewed token is not, wherever it was renewed.
const GAVE_JS: &str = "gk='pm.app.gave',gh=function(s){var a=5381,c=52711;for(var i=0;i<s.length;i++){var x=s.charCodeAt(i);a=(a*33)^x;c=(c*33)^x;}return(a>>>0).toString(36)+'.'+(c>>>0).toString(36);}";

/// Run before every page: the node's page gets the token in the
/// localStorage key the web UI reads (only on the node's `origins`, [`start_origins`], once per
/// startup session while settings have not changed), and every page can see it runs inside the app,
/// which build this is (`version`, the one an update is compared with) and its update channel. What
/// someone else who logged in on that page since keeps there goes first ([`GAVE_JS`]). Apps from
/// before `channel` gave the crate's own version there, never the build's: a page shows `version`
/// only with a `channel` beside it.
#[cfg(test)]
fn init_script(s: Option<&Settings>, origins: &[String], version: &str, boot_id: &str) -> String {
    init_script_with(s, origins, &[], version, boot_id)
}

fn init_script_with(
    s: Option<&Settings>,
    origins: &[String],
    left_origins: &[(String, String)],
    version: &str,
    boot_id: &str,
) -> String {
    let token = s.map(|s| s.token.clone()).unwrap_or_default();
    let who = who_tag(s);
    let left_map: std::collections::BTreeMap<&str, &str> = left_origins
        .iter()
        .map(|(o, id)| (o.as_str(), id.as_str()))
        .collect();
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
        "(function(){{var o={o},t={t},b={b},pk={pk},pp={pp},w={w},wl={wl};try{{var ho=location.hostname,pr=location.protocol,ap=pr==='tauri:'||ho==='tauri.localhost'||pr==='about:',wn=window.name||'',kp='pm.token.gen:'+b+':',sk='pm.token.gen:'+b,sg=sessionStorage.getItem(sk),{GAVE_JS},lw=wl[location.origin]||'',wipe=function(){{{WIPE_EVENT_JS};Object.keys(localStorage).forEach(function(k){{if(pk.indexOf(k)>=0||pp.some(function(x){{return k.indexOf(x)===0;}}))localStorage.removeItem(k);}});localStorage.removeItem('pm.app.gave');localStorage.removeItem('pm.app.who');if(lw)localStorage.setItem('pm.app.wiped',lw);}},whoDiff=function(curW){{var wasW=localStorage.getItem('pm.app.who')||'';if(!wasW)return false;var a=wasW.split(':'),n=curW?curW.split(':'):['','',''];if(a.length<3)return (a[0]&&!n[0]&&!!t)||(a[0]&&n[0]&&a[0]!==n[0])||(a[1]&&n[1]&&a[1]!==n[1]);return Boolean(a[0])!==Boolean(n[0])||(a[0]&&a[0]!==n[0])||(a[1]&&n[1]&&a[1]!==n[1])||(a[2]&&n[2]&&a[2]!==n[2]);}},other=function(checkWho){{var was=localStorage.getItem('pm.token'),gave=localStorage.getItem(gk);if((lw&&localStorage.getItem('pm.app.wiped')!==lw)||(checkWho&&whoDiff(w))||(was&&gave&&gh(was)!==gave))wipe();}};if(!ap){{if(wn.indexOf(kp)===0){{var gv=wn.slice(kp.length);if(sg!==gv){{other(false);localStorage.removeItem('pm.token');}}}}else if(o.indexOf(location.origin)>=0&&sg!=='0'){{other(true);localStorage.setItem('pm.token',t);localStorage.setItem(gk,gh(t));if(w)localStorage.setItem('pm.app.who',w);else localStorage.removeItem('pm.app.who');if(lw)localStorage.setItem('pm.app.wiped',lw);sessionStorage.setItem(sk,'0');}}}}}}catch(e){{}}window.pmDesktop={{version:{v},channel:{c},platform:{p}{updates}{phone}{node_leave}{extra}}};{EXTERNAL_LINKS_JS}}})();{bridge}",
        o = serde_json::to_string(origins).unwrap_or_default(),
        pk = serde_json::to_string(&PERSONS_KEYS).unwrap_or_default(),
        pp = serde_json::to_string(&PERSONS_PREFIXES).unwrap_or_default(),
        w = serde_json::to_string(&who).unwrap_or_default(),
        wl = serde_json::to_string(&left_map).unwrap_or_default(),
        t = serde_json::to_string(&token).unwrap_or_default(),
        b = serde_json::to_string(boot_id).unwrap_or_default(),
        v = serde_json::to_string(version).unwrap_or_default(),
        c = serde_json::to_string(channel).unwrap_or_default(),
        updates = if button { ",updates:true" } else { "" },
        phone = if phone::AVAILABLE { ",phoneAvailable:true" } else { "" },
        node_leave = ",nodeLeave:true",
        p = serde_json::to_string(std::env::consts::OS).unwrap_or_default(),
        extra = extra,
    )
}

/// Immediately clears per-person `localStorage` and session token generation markers on the current
/// webview origin (e.g., when leaving a node from its page or offline page).
fn wipe_origin_script(boot_id: &str) -> String {
    format!(
        "(function(pk,pp,b){{try{{{WIPE_EVENT_JS};Object.keys(localStorage).forEach(function(k){{if(pk.indexOf(k)>=0||pp.some(function(x){{return k.indexOf(x)===0;}}))localStorage.removeItem(k);}});localStorage.removeItem('pm.app.gave');localStorage.removeItem('pm.app.who');sessionStorage.removeItem('pm.token.gen:'+b);}}catch(e){{}}}})({},{},{});",
        serde_json::to_string(&PERSONS_KEYS).unwrap_or_default(),
        serde_json::to_string(&PERSONS_PREFIXES).unwrap_or_default(),
        serde_json::to_string(boot_id).unwrap_or_default(),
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

/// Marks the window without navigating so [`init_script_with`] clears any prior node's token on
/// the next visit after settings changed from startup.
fn window_mark_script(boot_id: &str, gen: u64) -> String {
    format!(
        "(function(b,g){{try{{window.name='pm.token.gen:'+b+':'+g;}}catch(e){{}}}})({},{gen});",
        serde_json::to_string(boot_id).unwrap_or_default(),
    )
}

/// Atomically marks the window and navigates to `url` in one JS call so [`init_script_with`] never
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
/// Wipes prior per-person `localStorage` first when returning to a left origin, changing account/node,
/// or overwriting a different session logged in on the page.
fn token_sync_script_with(token: &str, boot_id: &str, gen: u64, who: &str, leave_id: &str) -> String {
    format!(
        "(function(t,b,g){{try{{var pk={pk},pp={pp},w={w},lw={lw},sk='pm.token.gen:'+b,gs=String(g);if(g>0){{window.name='pm.token.gen:'+b+':'+gs;}}if(sessionStorage.getItem(sk)!==gs){{var {GAVE_JS},was=localStorage.getItem('pm.token'),gave=localStorage.getItem(gk),wasW=localStorage.getItem('pm.app.who')||'',a=wasW.split(':'),n=w?w.split(':'):['','',''],whoDiff=!!wasW&&(a.length<3?((a[0]&&!n[0]&&!!t)||(a[0]&&n[0]&&a[0]!==n[0])||(a[1]&&n[1]&&a[1]!==n[1])):(Boolean(a[0])!==Boolean(n[0])||(a[0]&&a[0]!==n[0])||(a[1]&&n[1]&&a[1]!==n[1])||(a[2]&&n[2]&&a[2]!==n[2]))),needWipe=(lw&&localStorage.getItem('pm.app.wiped')!==lw)||whoDiff||(was&&gave&&gh(was)!==gave);if(needWipe){{{WIPE_EVENT_JS};Object.keys(localStorage).forEach(function(k){{if(pk.indexOf(k)>=0||pp.some(function(x){{return k.indexOf(x)===0;}}))localStorage.removeItem(k);}});localStorage.removeItem('pm.app.gave');localStorage.removeItem('pm.app.who');}}if(lw)localStorage.setItem('pm.app.wiped',lw);sessionStorage.setItem(sk,gs);localStorage.setItem(gk,gh(t));if(w)localStorage.setItem('pm.app.who',w);else localStorage.removeItem('pm.app.who');if(localStorage.getItem('pm.token')!==t){{localStorage.setItem('pm.token',t);location.reload();}}}}}}catch(e){{}}}})({},{},{gen});",
        serde_json::to_string(token).unwrap_or_default(),
        serde_json::to_string(boot_id).unwrap_or_default(),
        pk = serde_json::to_string(&PERSONS_KEYS).unwrap_or_default(),
        pp = serde_json::to_string(&PERSONS_PREFIXES).unwrap_or_default(),
        w = serde_json::to_string(who).unwrap_or_default(),
        lw = serde_json::to_string(leave_id).unwrap_or_default(),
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
    navigate_window_after(app, state, url, "")
}

fn navigate_window_after(
    app: &AppHandle,
    state: &AppState,
    url: url::Url,
    before_js: &str,
) -> Result<(), String> {
    let w = app
        .get_webview_window(MAIN)
        .ok_or_else(|| "the window is gone".to_string())?;
    if let Some(js) = state.token_sync.mark_and_navigate_script(url.as_str()) {
        let combined = if before_js.is_empty() {
            js
        } else {
            format!("{before_js}{js}")
        };
        if w.eval(combined).is_ok() {
            return Ok(());
        }
    } else if !before_js.is_empty() {
        let _ = w.eval(before_js);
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

/// Save `s` and update the device-verified kept phone account on connect (`connected()`).
/// Never drops any pending sign-out from an earlier node.
fn store_connected_settings(
    settings_cell: &Mutex<Option<Settings>>,
    settings_path: &std::path::Path,
    token_sync: &TokenSync,
    left_phone_cell: &Mutex<Option<String>>,
    config_dir: Option<&std::path::Path>,
    mut s: Settings,
    info: &node::Info,
) -> Settings {
    if !info.id.is_empty() {
        s.node_id = info.id.clone();
    }
    if !info.name.is_empty() {
        s.node_name = info.name.clone();
    }
    if let Some(old) = settings_cell.lock().ok().and_then(|g| g.clone()) {
        // (the local port of the same node and person, for the next time away from home)
        if s.tunnel_port().is_none() && Shown::of(&old) == Shown::of(&s) {
            s.tunnel_at = old.tunnel_at.clone();
        }
        if old.node_url == s.node_url {
            s.player_address = old.player_address;
        }
    }
    store_in(settings_cell, settings_path, Some(s.clone()));
    let _ = ensure_pending_dir(&settings_path.with_file_name("pending-signouts"));
    token_sync.note(Some(&s));
    let kept = kept_account_for_settings(&s);
    if let Some(dir) = config_dir {
        if let Err(e) = phone::store_left_in(dir, kept.as_deref()) {
            tracing::warn!("could not save kept account: {e}");
        }
    }
    *left_phone_cell.lock().unwrap_or_else(PoisonError::into_inner) = kept;
    s
}

/// Connected: remember the node, show it and register the player.
fn connected(app: &AppHandle, state: &AppState, s: Settings, info: &node::Info) -> Result<(), String> {
    take_moved(state);
    // Connected some other way (by address) while a sign-in waits: its late approval must not take
    // the app to another node
    ring_wait::cancel();
    RETURNING.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    clear_pending_sign_in(state);
    let config_dir = app.path().app_config_dir().ok();
    let s = store_connected_settings(
        &state.settings,
        &state.path,
        &state.token_sync,
        &state.left_phone,
        config_dir.as_deref(),
        s,
        info,
    );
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

/// How long the node's address is asked alone. At home it has answered by then, and nothing else is
/// started.
const ADDRESS_ALONE: std::time::Duration = std::time::Duration::from_millis(250);
/// How long the node's address has precedence over the tunnel: at home the connection must be by
/// address (only then is this device's player a zone of the node). A little over a second, the time a
/// lost first packet costs before it is sent again.
const ADDRESS_FIRST: std::time::Duration = std::time::Duration::from_millis(1200);

/// Which way the node answered ([`first_way`]).
enum Way<T, E> {
    /// At its address: yes, or a no that another way doesn't change.
    Address(Result<node::Info, node::ProbeError>),
    /// The other way; the address hadn't answered by then.
    Other(T),
    /// Neither: why not at its address, and why not the other way.
    Neither(String, E),
}

/// The node at its address, with another way tried beside it. The address is asked alone first
/// ([`ADDRESS_ALONE`]) and has precedence for a while ([`ADDRESS_FIRST`]); after that, whichever
/// answers first. Any answer at the address but "nobody there" ends it: a refused sign-in isn't tried
/// again the other way. What isn't used is dropped where it is.
async fn first_way<T, E>(
    address: impl std::future::Future<Output = Result<node::Info, node::ProbeError>>,
    other: impl std::future::Future<Output = Result<T, E>>,
) -> Way<T, E> {
    let (alone, first) = (
        tokio::time::sleep(ADDRESS_ALONE),
        tokio::time::sleep(ADDRESS_FIRST),
    );
    tokio::pin!(address, other, alone, first);
    let (mut asked_alone, mut precedence) = (true, true);
    let mut nobody: Option<String> = None;
    let mut answer: Option<Result<T, E>> = None;
    loop {
        tokio::select! {
            biased;
            r = &mut address, if nobody.is_none() => match r {
                Err(node::ProbeError::Unreachable(why)) => nobody = Some(why),
                r => return Way::Address(r),
            },
            () = &mut alone, if asked_alone => asked_alone = false,
            () = &mut first, if precedence => precedence = false,
            r = &mut other, if answer.is_none() && (!asked_alone || nobody.is_some()) => answer = Some(r),
        }
        match (answer, nobody) {
            (Some(Ok(t)), why) if why.is_some() || !precedence => return Way::Other(t),
            (Some(Err(e)), Some(why)) => return Way::Neither(why, e),
            still => (answer, nobody) = still,
        }
    }
}

/// Why [`reach_either`] didn't reach the node.
enum NotReached {
    /// It answered, and said no.
    Said(node::ProbeError),
    /// Nobody answered; and what the LAN search found.
    Away(String, Vec<pm_discovery::FoundNode>),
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
    let (app, named) = (app.clone(), !s.node_id.is_empty());
    let search = async move {
        if !named {
            return Vec::new();
        }
        // (a task of its own: given up halfway, it still gives the Wi-Fi multicast lock back)
        let found = tauri::async_runtime::spawn(async move { discover(&app).await });
        found.await.unwrap_or_default()
    };
    let before = state.current();
    match reach_either(&state.remote, s.clone(), before.as_ref(), dial(&s.iroh), search).await {
        Ok(done) => Ok(done),
        Err(NotReached::Said(no)) => Err(no.into()),
        Err(NotReached::Away(why, found)) => match after_lan_search(&state.moved, &s, &found).await {
            Some(moved) => moved,
            None => Err(why),
        },
    }
}

/// [`reach`] with the tunnel (`dial`) and the LAN `search` handed in (also for tests). Both run beside
/// the address; the search counts only when neither the address nor the tunnel answered.
async fn reach_either(
    remote: &tokio::sync::Mutex<Remote>,
    mut s: Settings,
    before: Option<&Settings>,
    dial: impl std::future::Future<Output = Result<pm_remote::ClientTunnel, String>>,
    search: impl std::future::Future<Output = Vec<pm_discovery::FoundNode>>,
) -> Result<(Settings, node::Info), NotReached> {
    let asked = s.clone();
    // (on the heap, like the parts of [`dial`]: together they are too much for a thread's stack)
    let beside = Box::pin(async {
        let tunnel = through_tunnel(dial, asked.clone());
        tokio::pin!(tunnel, search);
        let mut found = None;
        loop {
            tokio::select! {
                r = &mut tunnel => match (r, found) {
                    (Ok(answer), _) => return Ok(answer),
                    (Err(why), Some(found)) => return Err((why, found)),
                    (Err(why), None) => return Err((why, search.await)),
                },
                f = &mut search, if found.is_none() => found = Some(f),
            }
        }
    });
    match first_way(Box::pin(node::probe(&asked)), beside).await {
        Way::Address(Ok(info)) => {
            remote.lock().await.leave();
            Ok((s, info))
        }
        Way::Address(Err(no)) | Way::Other((_, Err(no))) => Err(NotReached::Said(no)),
        Way::Other((tunnel, Ok(info))) => {
            let kept = remote.lock().await.keep(tunnel, &mut s, before).await;
            kept.map_err(|e| NotReached::Away(e, Vec::new()))?;
            Ok((s, info))
        }
        Way::Neither(why, (remotely, found)) => Err(NotReached::Away(neither(why, &remotely), found)),
    }
}

/// What the page says when the node answered neither at its address (`why`) nor through the tunnel
/// (`remotely`; empty: there is no key to dial).
fn neither(why: String, remotely: &str) -> String {
    if remotely.is_empty() {
        why
    } else {
        format!("{why}, and {remotely}")
    }
}

/// An iroh tunnel to the node with this key, connected; else why not (empty: no key).
async fn dial(iroh: &str) -> Result<pm_remote::ClientTunnel, String> {
    let id: pm_remote::EndpointId = iroh.parse().map_err(|_| String::new())?;
    let tunnel = Box::pin(pm_remote::ClientTunnel::start(id, &pm_remote::Relays::Public))
        .await
        .map_err(|e| format!("remote access failed: {e}"))?;
    let route = Box::pin(tunnel.connect())
        .await
        .map_err(|e| format!("the node did not answer remotely either: {e}"))?;
    tracing::info!(?route, "the node answers over iroh");
    Ok(tunnel)
}

/// The node in `s` asked through the tunnel `dial` gives, and its answer; an error when it wasn't
/// reached. Nothing uses the tunnel yet ([`Remote::keep`]).
async fn through_tunnel(
    dial: impl std::future::Future<Output = Result<pm_remote::ClientTunnel, String>>,
    mut s: Settings,
) -> Result<(pm_remote::ClientTunnel, Result<node::Info, node::ProbeError>), String> {
    let tunnel = dial.await?;
    s.via = format!("http://{}", tunnel.local_addr());
    match Box::pin(node::probe(&s)).await {
        Err(node::ProbeError::Unreachable(_)) => Err("the node did not answer remotely either".into()),
        // (not a word about the sign-in: what the LAN search found still counts)
        Err(node::ProbeError::Other(why)) => Err(format!("through remote access: {why}")),
        answer => Ok((tunnel, answer)),
    }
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
    LeaveNotice,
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

fn into_phone_mode_decision(
    pubky: String,
    left_phone_cell: &Mutex<Option<String>>,
    config_dir: Option<&std::path::Path>,
    pending_sign_outs: &PendingSignOuts,
) -> Option<SignInOutcome> {
    if let Some(dir) = config_dir {
        if let Err(e) = phone::store_left_in(dir, Some(&pubky)) {
            tracing::warn!("could not save kept account: {e}");
        }
    }
    *left_phone_cell.lock().unwrap_or_else(PoisonError::into_inner) = Some(pubky);
    pending_sign_outs
        .has_pending()
        .then_some(SignInOutcome::LeaveNotice)
}

/// Phone mode with the approved session, which is phone mode's own from then on: also when it
/// doesn't open now (a pending sign-out from a left node sends the person to the connect page, or
/// the next start opens phone mode), so it isn't ended then. `no_node`: the person has none, so
/// one saved before (it refused this device) is forgotten; it would come first at the next start.
async fn into_phone_mode(
    app: &AppHandle,
    state: &AppState,
    session: NodeSession,
    no_node: bool,
) -> Result<SignInOutcome, String> {
    let pubky = session.hs.public_key().z32();
    let use_existing = !session.owned && phone::has_session(app, &pubky);
    if !use_existing {
        if let Err(e) = phone::keep_session_only(app, &session.hs).await {
            end_node_session(Some(session));
            return Err(e);
        }
    }
    if no_node {
        clear_active_node(app, state, state.local_origin_string().as_deref(), false).await?;
    }
    let config_dir = app.path().app_config_dir().ok();
    if let Some(leave_notice) = into_phone_mode_decision(
        pubky.clone(),
        &state.left_phone,
        config_dir.as_deref(),
        &state.pending_sign_outs,
    ) {
        return Ok(leave_notice);
    }
    Ok(match phone::open_account(app, state, &pubky).await? {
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
            let pubky = session.hs.public_key().z32();
            s.account = pubky.clone();
            s.verified_account = pubky;
            s.node_name = record.name.clone();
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
    let pubky = session.public_key().z32();
    s.account = pubky.clone();
    s.verified_account = pubky;
    s.node_name = record.name.clone();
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
    let asked = s.clone();
    let ways = first_way(
        Box::pin(node::probe(&asked)),
        Box::pin(through_tunnel(dial(&asked.iroh), asked.clone())),
    );
    match ring_wait::unless_stopped(stop, ways).await? {
        Way::Address(Ok(info)) => {
            state.remote.lock().await.leave();
            connected(app, state, s, &info)?;
            return Ok(None);
        }
        Way::Address(Err(node::ProbeError::NeedsSignIn)) => state.remote.lock().await.leave(),
        // Away from home, before this device has signed in to the node
        Way::Other((tunnel, Ok(_) | Err(node::ProbeError::NeedsSignIn))) => {
            let before = state.current();
            let mut remote = state.remote.lock().await;
            ring_wait::unless_stopped(stop, remote.keep(tunnel, &mut s, before.as_ref())).await??;
        }
        Way::Address(Err(no)) | Way::Other((_, Err(no))) => return Err(no.into()),
        Way::Neither(why, remotely) => return Err(neither(why, &remotely)),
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
                    account: if s.account.is_empty() {
                        who
                    } else {
                        s.account.clone()
                    },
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

fn kept_account_for_settings(s: &Settings) -> Option<String> {
    s.verified().map(str::to_string)
}

fn node_label(s: &Settings) -> String {
    let name = node::one_line(&s.node_name);
    if !name.is_empty() {
        name
    } else {
        s.node_url.clone()
    }
}

async fn retry_revoke_settings(mut s: Settings) -> node::RevokeOutcome {
    s.via.clear();
    if s.token.is_empty() {
        return node::RevokeOutcome::Confirmed;
    }
    let direct = node::revoke_token_best_effort(s.clone()).await;
    if direct.is_confirmed() || matches!(direct, node::RevokeOutcome::ApiTokenKept) || s.iroh.is_empty() {
        return direct;
    }
    if let Ok(Ok(tunnel)) = tokio::time::timeout(std::time::Duration::from_secs(5), dial(&s.iroh)).await {
        s.via = format!("http://{}", tunnel.local_addr());
        let res = node::revoke_token_best_effort(s).await;
        let _ = tokio::time::timeout(std::time::Duration::from_secs(2), tunnel.close()).await;
        return res;
    }
    direct
}

/// Revoke `old`'s device token when reachable (over `tunnel_via` directly if a tunnel is active,
/// since `Remote::take_for_leave` shuts every held local door before revoking) and then run
/// `close_tunnel`.
async fn revoke_then_close_tunnel<F, Fut>(
    old: Option<Settings>,
    tunnel_via: Option<std::net::SocketAddr>,
    close_tunnel: F,
) -> node::RevokeOutcome
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let res = if let Some(mut old_s) = old {
        if !old_s.via.is_empty() {
            if let Some(addr) = tunnel_via {
                old_s.via = format!("http://{addr}");
            }
        }
        node::revoke_token_best_effort(old_s).await
    } else {
        node::RevokeOutcome::Confirmed
    };
    close_tunnel().await;
    res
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

/// Atomically move `node.json` into `pending-signouts/` before clearing active settings or sending
/// `DELETE /v1/me/token`. If the move fails, nothing is cleared and no request goes out.
fn begin_leave_in(
    settings_cell: &Mutex<Option<Settings>>,
    settings_path: &std::path::Path,
    pending_sign_outs: &PendingSignOuts,
) -> Result<Option<(Settings, Option<PathBuf>)>, String> {
    let mut cur = settings_cell.lock().unwrap_or_else(PoisonError::into_inner);
    let Some(old_s) = cur.clone() else {
        return Ok(None);
    };
    let moved_path = if old_s.token.trim().is_empty() {
        settings::save(settings_path, None).map_err(|e| format!("Couldn’t leave this node: {e}"))?;
        None
    } else {
        Some(
            pending_sign_outs
                .move_node_file(settings_path, &old_s)
                .map_err(|e| format!("Couldn’t leave this node: {e}"))?,
        )
    };
    *cur = None;
    Ok(Some((old_s, moved_path)))
}

#[allow(clippy::too_many_arguments)]
async fn finish_leave_core<F, Fut>(
    moved: Option<(Settings, Option<PathBuf>)>,
    token_sync: &TokenSync,
    left_phone_cell: &Mutex<Option<String>>,
    config_dir: Option<&std::path::Path>,
    pending_sign_outs: &PendingSignOuts,
    extra_origin: Option<&str>,
    tunnel_via: Option<std::net::SocketAddr>,
    close_tunnel: F,
) -> Option<String>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let old = moved.as_ref().map(|(s, _)| s);
    token_sync.record_leave(&collect_left_origins(old, extra_origin));
    token_sync.note(None);
    let acct = old.and_then(kept_account_for_settings);
    if let Some((old_s, pending_path)) = moved {
        if let Some(dir) = config_dir {
            if let Err(e) = phone::store_left_in(dir, acct.as_deref()) {
                tracing::warn!("could not save kept account: {e}");
            }
        }
        *left_phone_cell.lock().unwrap_or_else(PoisonError::into_inner) = acct.clone();
        if let Some(path) = pending_path {
            let outcome = revoke_then_close_tunnel(Some(old_s), tunnel_via, close_tunnel).await;
            if let Err(e) = pending_sign_outs.finish(&path, &outcome) {
                tracing::warn!("{e}");
            }
        } else {
            close_tunnel().await;
        }
    } else {
        close_tunnel().await;
    }
    acct
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
async fn clear_active_node_core<F, Fut>(
    settings_cell: &Mutex<Option<Settings>>,
    settings_path: &std::path::Path,
    token_sync: &TokenSync,
    left_phone_cell: &Mutex<Option<String>>,
    config_dir: Option<&std::path::Path>,
    pending_sign_outs: &PendingSignOuts,
    extra_origin: Option<&str>,
    tunnel_via: Option<std::net::SocketAddr>,
    close_tunnel: F,
) -> Result<Option<String>, String>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let moved = begin_leave_in(settings_cell, settings_path, pending_sign_outs)?;
    Ok(finish_leave_core(
        moved,
        token_sync,
        left_phone_cell,
        config_dir,
        pending_sign_outs,
        extra_origin,
        tunnel_via,
        close_tunnel,
    )
    .await)
}

/// Shared teardown when leaving or replacing the active node (`node_leave`, `forget`, and
/// `into_phone_mode(..., no_node: true)`): moves `node.json` into `pending-signouts/` first, then
/// cancels waits, stops offline page/player state, waits briefly to revoke the device token
/// (removing the moved file only when confirmed), and closes any tunnel. Returns the device-verified
/// kept account pubky if any.
async fn clear_active_node(
    app: &AppHandle,
    state: &AppState,
    extra_origin: Option<&str>,
    stop_service: bool,
) -> Result<Option<String>, String> {
    let moved = begin_leave_in(&state.settings, &state.path, &state.pending_sign_outs)?;
    RETURNING.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    ring_wait::cancel();
    clear_pending_sign_in(state);
    if let Some(o) = &state.offline {
        if let Some(open) = o.running() {
            let o = o.clone();
            tauri::async_runtime::spawn(async move { o.stop_page(open).await });
        }
    }
    #[cfg(any(desktop, target_os = "android"))]
    native::leave_page(native::Page::Node);
    state.set_local_origin(None);
    let tunnel = state.remote.lock().await.take_for_leave();
    let tunnel_via = tunnel.as_ref().map(|t| t.local_addr());
    #[cfg(target_os = "android")]
    {
        if stop_service {
            android::stop_player_service(app);
        }
        media_live::forget();
    }
    #[cfg(not(target_os = "android"))]
    let _ = stop_service;
    let config_dir = app.path().app_config_dir().ok();
    let acct = finish_leave_core(
        moved,
        &state.token_sync,
        &state.left_phone,
        config_dir.as_deref(),
        &state.pending_sign_outs,
        extra_origin,
        tunnel_via,
        move || async move {
            if let Some(tunnel) = tunnel {
                let _ = tokio::time::timeout(std::time::Duration::from_secs(2), tunnel.close()).await;
            }
        },
    )
    .await;
    if let Some(js) = state.token_sync.mark_script() {
        if let Some(w) = app.get_webview_window(MAIN) {
            let _ = w.eval(js);
        }
    }
    Ok(acct)
}

#[tauri::command]
fn leave_notice(webview: tauri::Webview, state: State<'_, AppState>) -> Result<Option<LeaveNotice>, String> {
    app_page_only(&webview)?;
    Ok(state.pending_sign_outs.first_notice())
}

#[tauri::command]
fn dismiss_leave_notice(
    webview: tauri::Webview,
    state: State<'_, AppState>,
) -> Result<Option<LeaveNotice>, String> {
    app_page_only(&webview)?;
    state.pending_sign_outs.dismiss_first()
}

async fn retry_leave_sign_out_in(pending_sign_outs: &PendingSignOuts) -> RetryLeaveOutcome {
    let (path, settings) = match pending_sign_outs.first_retry() {
        None => {
            return RetryLeaveOutcome {
                ok: true,
                api_token: false,
                message: None,
                next: None,
            }
        }
        Some(Err(true)) => {
            return RetryLeaveOutcome {
                ok: false,
                api_token: true,
                message: Some(
                    "This node’s own API token still works and has to be replaced on the node.".into(),
                ),
                next: None,
            };
        }
        Some(Err(false)) => {
            return RetryLeaveOutcome {
                ok: false,
                api_token: false,
                message: Some("A sign-out could not be read; dismiss it after checking the node.".into()),
                next: None,
            };
        }
        Some(Ok(pair)) => pair,
    };
    match retry_revoke_settings(settings).await {
        node::RevokeOutcome::Confirmed => {
            match pending_sign_outs.finish(&path, &node::RevokeOutcome::Confirmed) {
                Ok(()) => RetryLeaveOutcome {
                    ok: true,
                    api_token: false,
                    message: None,
                    next: pending_sign_outs.first_notice(),
                },
                Err(why) => RetryLeaveOutcome {
                    ok: false,
                    api_token: false,
                    message: Some(why),
                    next: None,
                },
            }
        }
        node::RevokeOutcome::ApiTokenKept => {
            let _ = pending_sign_outs.finish(&path, &node::RevokeOutcome::ApiTokenKept);
            RetryLeaveOutcome {
                ok: false,
                api_token: true,
                message: Some(
                    "This node’s own API token still works and has to be replaced on the node.".into(),
                ),
                next: None,
            }
        }
        node::RevokeOutcome::Failed(why) => RetryLeaveOutcome {
            ok: false,
            api_token: false,
            message: Some(why),
            next: None,
        },
    }
}

#[tauri::command]
async fn retry_leave_sign_out(
    webview: tauri::Webview,
    state: State<'_, AppState>,
) -> Result<RetryLeaveOutcome, String> {
    app_page_only(&webview)?;
    Ok(retry_leave_sign_out_in(&state.pending_sign_outs).await)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum LeaveTarget {
    OpenPhone(String),
    ConnectPage,
}

fn decide_leave_target(
    use_phone: bool,
    phone_available: bool,
    acct: Option<&str>,
    has_phone_session: impl FnOnce(&str) -> bool,
    pending_sign_outs: &PendingSignOuts,
) -> LeaveTarget {
    if use_phone && phone_available && !pending_sign_outs.has_pending() {
        if let Some(a) = acct {
            if has_phone_session(a) {
                return LeaveTarget::OpenPhone(a.to_string());
            }
        }
    }
    LeaveTarget::ConnectPage
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
async fn leave_node_core<F, Fut, S>(
    settings_cell: &Mutex<Option<Settings>>,
    settings_path: &std::path::Path,
    token_sync: &TokenSync,
    left_phone_cell: &Mutex<Option<String>>,
    config_dir: Option<&std::path::Path>,
    pending_sign_outs: &PendingSignOuts,
    extra_origin: Option<&str>,
    tunnel_via: Option<std::net::SocketAddr>,
    close_tunnel: F,
    use_phone: bool,
    phone_available: bool,
    has_phone_session: S,
) -> Result<LeaveTarget, String>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = ()>,
    S: FnOnce(&str) -> bool,
{
    let acct = clear_active_node_core(
        settings_cell,
        settings_path,
        token_sync,
        left_phone_cell,
        config_dir,
        pending_sign_outs,
        extra_origin,
        tunnel_via,
        close_tunnel,
    )
    .await?;
    Ok(decide_leave_target(
        use_phone,
        phone_available,
        acct.as_deref(),
        has_phone_session,
        pending_sign_outs,
    ))
}

/// Leave the current node cleanly, even when it cannot be reached: moves `node.json` into
/// `pending-signouts/` first, clears local node settings, waits briefly to revoke its bearer token
/// when reachable (over the active tunnel before closing it), and either returns to phone mode (only
/// when requested, available, and sign-out is confirmed) or opens the connect page with the note.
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
    let local_orig = state.local_origin_string();
    let phone_orig = phone::origin();
    if !leave_origin_allowed(
        &url,
        node_orig.as_deref(),
        local_orig.as_deref(),
        phone_orig.as_deref(),
    ) {
        return Err("only the current node page may leave this node".into());
    }
    let here_non_app = (!is_app_page(&url)).then(|| url.origin().ascii_serialization());
    let extra = here_non_app.as_deref().or(local_orig.as_deref());
    let acct = clear_active_node(&app, &state, extra, true).await?;
    let wipe_js = if here_non_app.is_some() {
        wipe_origin_script(&state.token_sync.boot_id)
    } else {
        String::new()
    };
    if let LeaveTarget::OpenPhone(a) = decide_leave_target(
        use_phone.unwrap_or(false),
        phone::AVAILABLE,
        acct.as_deref(),
        |a| phone::has_session(&app, a),
        &state.pending_sign_outs,
    ) {
        if !wipe_js.is_empty() {
            let _ = webview.eval(&wipe_js);
        }
        return match phone::open_account(&app, &state, &a).await {
            Ok(None) => Ok(None),
            Ok(Some(_)) => {
                // Sign-ins set aside require `#aside` on `connect.html`, whose `openPhone()` shows it.
                navigate_window(&app, &state, connect_page())?;
                Ok(None)
            }
            Err(e) => {
                let _ = navigate_window(&app, &state, connect_page());
                Err(e)
            }
        };
    }
    navigate_window_after(&app, &state, connect_page(), &wipe_js)?;
    Ok(None)
}

/// Forget the node (the connect page's "Connect to another node").
#[tauri::command]
async fn forget(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let offline_orig = state.local_origin_string();
    clear_active_node(&app, &state, offline_orig.as_deref(), true).await?;
    Ok(())
}

struct StartupState {
    initial: Option<Settings>,
    left_origins: (Vec<(String, String)>, bool),
    left_phone: Option<String>,
    pending_sign_outs: PendingSignOuts,
    #[cfg_attr(not(test), allow(dead_code))]
    auto_open_phone: bool,
}

fn load_startup_state(
    config_dir: &std::path::Path,
    node_path: &std::path::Path,
    env_initial: Option<Settings>,
    legacy_initial: Option<Settings>,
    phone_available: bool,
) -> StartupState {
    let initial = env_initial
        .or_else(|| settings::load(node_path))
        .or(legacy_initial);
    let left_origins = load_left_origins_checked(&node_path.with_file_name("left-origins.json"));
    let left_phone = phone::load_left_in(config_dir);
    let pending_sign_outs = PendingSignOuts::open(node_path.with_file_name("pending-signouts"));
    let auto_open_phone = initial.is_none()
        && !pending_sign_outs.has_pending()
        && phone_available
        && phone::load_saved(&config_dir.join("phone.json")).is_some();
    StartupState {
        initial,
        left_origins,
        left_phone,
        pending_sign_outs,
        auto_open_phone,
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
            leave_notice,
            retry_leave_sign_out,
            dismiss_leave_notice,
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
            let config_dir = app.path().app_config_dir()?;
            let path = config_dir.join("node.json");
            let env_initial = std::env::var("PM_NODE")
                .ok()
                .map(|n| Settings::new(&n, &std::env::var("PM_TOKEN").unwrap_or_default()));
            let legacy_initial = settings::legacy_path().and_then(|p| settings::load(&p));
            let startup =
                load_startup_state(&config_dir, &path, env_initial, legacy_initial, phone::AVAILABLE);
            let initial = startup.initial;
            #[cfg(any(desktop, target_os = "android"))]
            let player = crash::guarded("the in-app player", player::start).flatten();
            // The page's own player, on the same output and owner as the phone's zone
            #[cfg(target_os = "android")]
            if let Some(p) = player.as_ref() {
                native::start(app.handle(), p.endpoint());
            }
            let shared = Arc::new(Mutex::new(initial.clone()));
            // Before anything else of the app takes a local port
            let remote = tauri::async_runtime::block_on(Remote::at_start(initial.as_ref()));
            let door = initial.as_ref().and_then(|s| remote.origin_for(s));
            let origins = start_origins(initial.as_ref(), door);
            let wipe_path = path.with_file_name("left-origins.json");
            let token_sync = Arc::new(TokenSync::with_wipe(
                initial.as_ref(),
                origins.clone(),
                startup.left_origins,
                Some(wipe_path),
            ));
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
                remote: tokio::sync::Mutex::new(remote),
                offline,
                moved: Mutex::new(None),
                local_origin: offline_origin.clone(),
                pending_sign_in: Mutex::new(None),
                left_phone: Mutex::new(startup.left_phone),
                pending_sign_outs: startup.pending_sign_outs,
            });

            let handle = app.handle().clone();
            let guard = shared.clone();
            let loads = shared;
            let sync_loads = token_sync.clone();
            #[cfg(target_os = "android")]
            let media_origin = offline_origin.clone();
            #[allow(unused_mut)]
            let mut builder = WebviewWindowBuilder::new(app, MAIN, WebviewUrl::App("index.html".into()))
                .initialization_script(init_script_with(
                    initial.as_ref(),
                    &origins,
                    &token_sync.left_origins_snapshot(),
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
                    let phone_running = phone::running_for(&here);
                    let node_page = phone_running.is_some()
                        || s.as_ref()
                            .is_some_and(|s| s.origin().as_deref() == Some(here.as_str()));
                    // Back never leaves the node's page for the connect page before it (which would
                    // connect again and register the phone's player once more)
                    #[cfg(target_os = "android")]
                    android::page_finished(&w, node_page);
                    if let Some((key, pubky)) = phone_running {
                        let _ = w.eval(sync_loads.sync_phone_script(&key, &pubky));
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
                        let _ = w.eval(sync_loads.sync_script_for(&here, &key));
                        return;
                    }
                    let Some(s) = s else {
                        return;
                    };
                    if node_page {
                        let _ = w.eval(sync_loads.sync_script_for(&here, &s.token));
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

    /// A node that says hello to every request after `after`, with `status`; the requests it got.
    fn hello(
        after: std::time::Duration,
        status: &'static str,
    ) -> (String, std::sync::mpsc::Receiver<String>) {
        use std::io::{Read, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for mut c in l.incoming().flatten() {
                let mut buf = [0u8; 4096];
                let n = c.read(&mut buf).unwrap_or(0);
                let _ = tx.send(String::from_utf8_lossy(&buf[..n]).into_owned());
                std::thread::sleep(after);
                let body = r#"{"name":"Living room","id":"node-1"}"#;
                let _ = c.write_all(
                    format!(
                        "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                );
            }
        });
        (url, rx)
    }

    const NOW: std::time::Duration = std::time::Duration::ZERO;

    /// A node that answers only through its tunnel: the node's end, and a way to dial it that notes
    /// the local address of each tunnel.
    struct AwayNode {
        end: pm_remote::NodeTunnel,
        dialed: Arc<Mutex<Vec<std::net::SocketAddr>>>,
    }

    impl AwayNode {
        async fn start(status: &'static str) -> Self {
            let (url, _) = hello(NOW, status);
            let at = url.trim_start_matches("http://").parse().unwrap();
            let end =
                pm_remote::NodeTunnel::start(pm_remote::SecretKey::generate(), &pm_remote::Relays::Off, at)
                    .await
                    .unwrap();
            AwayNode {
                end,
                dialed: Arc::default(),
            }
        }

        fn dial(&self) -> impl std::future::Future<Output = Result<pm_remote::ClientTunnel, String>> {
            let (node, dialed) = (self.end.addr(), self.dialed.clone());
            async move {
                let t = Box::pin(pm_remote::ClientTunnel::start(node, &pm_remote::Relays::Off))
                    .await
                    .map_err(|e| e.to_string())?;
                dialed.lock().unwrap().push(t.local_addr());
                Box::pin(t.connect()).await.map_err(|e| e.to_string())?;
                Ok(t)
            }
        }

        /// The settings of the person signed in on this node, whose address is `url`.
        fn saved(&self, url: &str) -> Settings {
            Settings {
                node_id: "node-1".into(),
                iroh: self.end.id().to_string(),
                account: "anna".into(),
                ..Settings::new(url, "tok")
            }
        }
    }

    /// An address where the connection is taken and nothing is ever said (away from home nobody even
    /// does that; both only cost time). It lasts as long as the listener.
    fn silent() -> (std::net::TcpListener, String) {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        (l, url)
    }

    /// Nothing listens there.
    fn nobody() -> String {
        silent().1
    }

    fn no_search() -> impl std::future::Future<Output = Vec<pm_discovery::FoundNode>> {
        std::future::pending()
    }

    fn said<T>(r: Result<T, NotReached>) -> String {
        match r {
            Ok(_) => "reached".into(),
            Err(NotReached::Said(no)) => no.into(),
            Err(NotReached::Away(why, _)) => why,
        }
    }

    /// `fut`, with a time limit.
    async fn in_time<T>(fut: impl std::future::Future<Output = T>) -> T {
        tokio::time::timeout(std::time::Duration::from_secs(20), fut)
            .await
            .expect("an answer within 20 s")
    }

    /// [`reach_either`], which must get there.
    async fn reached(
        remote: &tokio::sync::Mutex<Remote>,
        s: Settings,
        before: Option<&Settings>,
        dial: impl std::future::Future<Output = Result<pm_remote::ClientTunnel, String>>,
        search: impl std::future::Future<Output = Vec<pm_discovery::FoundNode>>,
    ) -> (Settings, node::Info) {
        in_time(reach_either(remote, s, before, dial, search))
            .await
            .unwrap_or_else(|why| panic!("{}", said::<()>(Err(why))))
    }

    /// Nobody listens at `at` any more (soon: it is let go of on another task).
    async fn let_go_of(at: std::net::SocketAddr) {
        let gone = async {
            while tokio::net::TcpStream::connect(at).await.is_ok() {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        };
        tokio::time::timeout(std::time::Duration::from_secs(5), gone)
            .await
            .expect("a tunnel that isn't used stops listening");
    }

    /// Away from home the saved address just never answers. The tunnel is taken a little over a second
    /// later, not after the address ran out of time, and a LAN search that still goes on doesn't hold
    /// it up. The page's address is one the app holds, and the same at the next start.
    #[tokio::test]
    async fn a_silent_address_does_not_hold_the_tunnel_up() {
        let node = AwayNode::start("200 OK").await;
        let (_silent, url) = silent();
        let remote = tokio::sync::Mutex::new(Remote::default());
        let begun = std::time::Instant::now();
        let (s, info) = reached(&remote, node.saved(&url), None, node.dial(), no_search()).await;
        let took = begun.elapsed();
        assert_eq!(info.id, "node-1");
        assert!(took >= ADDRESS_FIRST, "the address has precedence: {took:?}");
        assert!(
            took < std::time::Duration::from_millis(3500),
            "the address's 4 s (8 s for an answer) are not waited for: {took:?}"
        );
        assert_eq!(
            remote.lock().await.origin_for(&s),
            s.origin(),
            "shown where the app listens"
        );
        assert!(node::probe(&s).await.is_ok(), "and the node answers there");

        // Again in the same run, and at the next start: the same address
        let (again, _) = reached(&remote, node.saved(&url), Some(&s), node.dial(), no_search()).await;
        assert_eq!(again.via, s.via);
        assert!(node::probe(&again).await.is_ok());
        drop(remote);
        let_go_of(s.via.trim_start_matches("http://").parse().unwrap()).await;
        let remote = Remote::at_start(Some(&s)).await;
        assert_eq!(remote.origin_for(&s), s.origin(), "held from the start");
    }

    /// At home, with Wi-Fi that takes its time: the address answers after the tunnel is up, and the
    /// connection is by address all the same. Nothing of the tunnel is left.
    #[tokio::test]
    async fn a_slow_address_still_comes_before_the_tunnel() {
        let node = AwayNode::start("200 OK").await;
        let (url, _) = hello(std::time::Duration::from_millis(700), "200 OK");
        let remote = tokio::sync::Mutex::new(Remote::default());
        let (s, _) = reached(&remote, node.saved(&url), None, node.dial(), no_search()).await;
        assert_eq!(s.via, "", "by address: the device is a zone of the node");
        let dialed = node.dialed.lock().unwrap().clone();
        assert_eq!(dialed.len(), 1, "the tunnel was tried beside it");
        let_go_of(dialed[0]).await;
        assert!(remote.lock().await.tunnel.is_none());
    }

    /// Back home: the tunnel used until now goes, its local address stays the app's.
    #[tokio::test]
    async fn the_address_ends_the_tunnel_but_the_local_address_stays_held() {
        let node = AwayNode::start("200 OK").await;
        let remote = tokio::sync::Mutex::new(Remote::default());
        let (away, _) = reached(&remote, node.saved(&nobody()), None, node.dial(), no_search()).await;
        assert!(!away.via.is_empty());
        let (url, _) = hello(NOW, "200 OK");
        let (home, _) = reached(&remote, node.saved(&url), Some(&away), node.dial(), no_search()).await;
        assert_eq!(home.via, "");
        assert!(remote.lock().await.tunnel.is_none());
        assert!(node::probe(&away).await.is_err(), "nothing answers there");
        let at: std::net::SocketAddr = away.via.trim_start_matches("http://").parse().unwrap();
        assert!(std::net::TcpListener::bind(at).is_err(), "and nobody else can");
    }

    /// Neither answers: the LAN search is waited for and its find handed on, with nothing sent there
    /// ([`after_lan_search`] asks the person). The reason starts as the connect page reads it.
    #[tokio::test]
    async fn with_both_gone_the_lan_search_counts() {
        let (claimed, seen) = hello(NOW, "200 OK");
        let found = pm_discovery::FoundNode {
            id: "node-1".into(),
            name: "Living room".into(),
            url: claimed,
            version: String::new(),
            token_required: true,
            via: vec!["mdns".into()],
        };
        let node = AwayNode::start("200 OK").await;
        let remote = tokio::sync::Mutex::new(Remote::default());
        let search = async {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            vec![found]
        };
        let dial = async { Err("the node did not answer remotely either: timed out".to_string()) };
        match in_time(reach_either(&remote, node.saved(&nobody()), None, dial, search)).await {
            Err(NotReached::Away(why, found)) => {
                assert!(is_node_unreachable_error(&why), "{why}");
                assert!(
                    why.ends_with(", and the node did not answer remotely either: timed out"),
                    "{why}"
                );
                assert_eq!(found.len(), 1);
            }
            r => panic!("{}", said(r)),
        }
        assert!(
            seen.recv_timeout(std::time::Duration::from_millis(300)).is_err(),
            "the address that claims to be the node got a request"
        );
    }

    /// The tunnel's end answers, but with an error of its own: what the LAN search found still counts.
    #[tokio::test]
    async fn an_error_through_the_tunnel_does_not_hide_the_lan_search() {
        let node = AwayNode::start("503 Service Unavailable").await;
        let found = pm_discovery::FoundNode {
            id: "node-1".into(),
            name: "Living room".into(),
            url: "http://192.168.1.9:7788".into(),
            version: String::new(),
            token_required: true,
            via: vec!["mdns".into()],
        };
        let remote = tokio::sync::Mutex::new(Remote::default());
        let search = async { vec![found] };
        match in_time(reach_either(
            &remote,
            node.saved(&nobody()),
            None,
            node.dial(),
            search,
        ))
        .await
        {
            Err(NotReached::Away(why, found)) => {
                assert!(why.contains("through remote access"), "{why}");
                assert_eq!(found.len(), 1);
            }
            r => panic!("{}", said(r)),
        }
    }

    /// A node that no longer takes this device's sign-in says so once: at its address the tunnel isn't
    /// tried instead, and through the tunnel the LAN search isn't.
    #[tokio::test]
    async fn a_refused_sign_in_is_not_tried_the_other_way() {
        let node = AwayNode::start("200 OK").await;
        let (url, _) = hello(std::time::Duration::from_millis(600), "401 Unauthorized");
        let remote = tokio::sync::Mutex::new(Remote::default());
        let asked = reach_either(&remote, node.saved(&url), None, node.dial(), no_search());
        let r = in_time(asked).await;
        assert_eq!(said(r), node::REFUSED);
        assert!(remote.lock().await.tunnel.is_none());

        let node = AwayNode::start("401 Unauthorized").await;
        let asked = reach_either(&remote, node.saved(&nobody()), None, node.dial(), no_search());
        let r = in_time(asked).await;
        assert_eq!(said(r), node::REFUSED);
        assert!(remote.lock().await.tunnel.is_none() && remote.lock().await.doors.is_empty());
    }

    /// Something else on this device has the port the node was shown at: the page opens at another one,
    /// which the app holds, and that one is kept from then on.
    #[tokio::test]
    async fn a_taken_port_is_left_to_whoever_has_it() {
        let node = AwayNode::start("200 OK").await;
        let (theirs, taken) = silent();
        let taken_port = theirs.local_addr().unwrap().port();
        let mut saved = node.saved(&nobody());
        saved.keep_tunnel_port(taken_port);
        let start = Remote::at_start(Some(&saved)).await;
        assert_eq!(
            start_origins(Some(&saved), start.origin_for(&saved)),
            [saved.node_url.clone()],
            "the token isn't for the page at an address the app doesn't hold"
        );
        let remote = tokio::sync::Mutex::new(start);
        let (s, _) = reached(&remote, saved.clone(), Some(&saved), node.dial(), no_search()).await;
        assert_ne!(s.via, taken);
        assert_eq!(remote.lock().await.origin_for(&s), s.origin());
        assert!(node::probe(&s).await.is_ok());
        assert_ne!(s.tunnel_port(), Some(taken_port));
        assert!(s.tunnel_port().is_some());
    }

    /// Another person on the same node, or another node, is shown at another local address: nothing the
    /// page kept for the one before is there.
    #[tokio::test]
    async fn another_person_or_node_gets_another_local_address() {
        let (a, b) = (AwayNode::start("200 OK").await, AwayNode::start("200 OK").await);
        let remote = tokio::sync::Mutex::new(Remote::default());
        let (anna, _) = reached(&remote, a.saved(&nobody()), None, a.dial(), no_search()).await;
        // (the first one's port is still in the settings it is made from)
        let mut otto = anna.clone();
        (otto.account, otto.via) = ("otto".into(), String::new());
        let (otto, _) = reached(&remote, otto, Some(&anna), a.dial(), no_search()).await;
        let (other, _) = reached(&remote, b.saved(&nobody()), Some(&otto), b.dial(), no_search()).await;
        // Two pasted tokens: nobody knows whether they are one person's
        let pasted = |token: &str| Settings {
            account: String::new(),
            token: token.into(),
            ..b.saved(&nobody())
        };
        let (one, _) = reached(&remote, pasted("one"), Some(&other), b.dial(), no_search()).await;
        let (two, _) = reached(&remote, pasted("two"), Some(&one), b.dial(), no_search()).await;
        let all = [&anna, &otto, &other, &one, &two].map(|s| s.via.as_str());
        let shown: std::collections::HashSet<_> = all.into_iter().collect();
        assert_eq!(shown.len(), 5, "{all:?}");
        // All stay the app's, and only the last one leads to the node
        for s in [&anna, &otto, &other, &one] {
            let at: std::net::SocketAddr = s.via.trim_start_matches("http://").parse().unwrap();
            assert!(
                std::net::TcpListener::bind(at).is_err(),
                "nobody else can have {at}"
            );
            assert!(node::probe(s).await.is_err(), "{at} still leads to a node");
        }
        assert!(node::probe(&two).await.is_ok());
        // The first one again: the same address as before
        let (again, _) = reached(&remote, a.saved(&nobody()), Some(&two), a.dial(), no_search()).await;
        assert_eq!(again.via, anna.via);
    }

    /// Given up halfway, with the tunnel already up: nothing of it is left, and the one in use before
    /// stays as it was.
    #[tokio::test]
    async fn giving_up_halfway_leaves_no_tunnel_and_keeps_the_one_in_use() {
        let node = AwayNode::start("200 OK").await;
        let remote = tokio::sync::Mutex::new(Remote::default());
        let (used, _) = reached(&remote, node.saved(&nobody()), None, node.dial(), no_search()).await;
        let (_silent, url) = silent();
        let given_up = tokio::time::timeout(
            std::time::Duration::from_millis(900),
            reach_either(&remote, node.saved(&url), Some(&used), node.dial(), no_search()),
        );
        assert!(given_up.await.is_err(), "the address still has precedence");
        let dialed = node.dialed.lock().unwrap().clone();
        assert_eq!(dialed.len(), 2, "a second tunnel was on its way");
        let_go_of(dialed[1]).await;
        assert!(
            node::probe(&used).await.is_ok(),
            "the one in use still leads to the node"
        );
    }

    /// When each way counts, by the clock: `address` and `other` answer after that many ms.
    #[tokio::test(start_paused = true)]
    async fn the_address_has_precedence_for_a_little_over_a_second() {
        type Answer = Result<node::Info, node::ProbeError>;
        let yes = || -> Answer { Ok(node::Info::default()) };
        let nobody = || -> Answer { Err(node::ProbeError::Unreachable("nobody".into())) };
        let refused = || -> Answer { Err(node::ProbeError::Refused) };
        // (what, the address after ms, its answer, the other way after ms, whether it works, who, when)
        let cases = [
            ("at home", 20, yes(), 0, true, "address", 20),
            ("slow at home", 1100, yes(), 400, true, "address", 1100),
            ("silent", 4000, nobody(), 600, true, "other", 1200),
            ("both slow", 8000, nobody(), 2000, true, "other", 2250),
            ("refused connection", 5, nobody(), 600, true, "other", 605),
            ("very slow, no tunnel", 3000, yes(), 500, false, "address", 3000),
            ("both gone", 4000, nobody(), 9000, false, "neither", 9250),
            ("a no at the address", 900, refused(), 100, true, "address", 900),
            ("a no after the tunnel", 3000, refused(), 100, true, "other", 1200),
        ];
        for (what, after, says, other_after, works, want, want_ms) in cases {
            let ms = std::time::Duration::from_millis;
            let begun = tokio::time::Instant::now();
            let address = async {
                tokio::time::sleep(ms(after)).await;
                says
            };
            let other = async {
                tokio::time::sleep(ms(other_after)).await;
                works.then_some(()).ok_or(())
            };
            let got = match first_way(address, other).await {
                Way::Address(_) => "address",
                Way::Other(()) => "other",
                Way::Neither(..) => "neither",
            };
            let took = begun.elapsed().as_millis() as u64;
            assert_eq!(got, want, "{what}");
            assert!(took.abs_diff(want_ms) <= 3, "{what}: {took} ms, not {want_ms}");
        }
    }

    #[test]
    fn the_token_goes_only_to_the_node_origin() {
        let s = Settings::new("http://nas.local:7788", "se\"cret");
        let js = init_script(Some(&s), &start_origins(Some(&s), None), "0.2.4-729", "boot-1");
        assert!(
            js.contains(r#"var o=["http://nas.local:7788"],t="se\"cret",b="boot-1""#),
            "{js}"
        );
        assert!(js.contains("else if(o.indexOf(location.origin)>=0&&"));
        // And to the local address the app holds for that node
        let held = start_origins(Some(&s), Some("http://127.0.0.1:40123".into()));
        let js = init_script(Some(&s), &held, "0.2.4-729", "boot-1");
        assert!(
            js.contains(r#"var o=["http://nas.local:7788","http://127.0.0.1:40123"],t="#),
            "{js}"
        );
        // Nothing to hand over before the first connection.
        assert!(start_origins(None, None).is_empty());
        assert!(init_script(None, &[], "0.2.4-729", "boot-1").contains(r#"var o=[],t="",b="boot-1""#));
    }

    /// Someone else who logged in on the page meanwhile leaves nothing of theirs for the person the app
    /// starts for: the keys are the ones the page's own log out removes.
    #[test]
    fn what_goes_with_another_person_is_what_the_pages_log_out_removes() {
        let login = include_str!("../../pm-web/ui/app/05-login.js");
        let list = login.split("const ACCOUNT_KEYS = [").nth(1).unwrap();
        let list = list.split("];").next().unwrap();
        let keys: Vec<&str> = list.split(',').map(|k| k.trim().trim_matches('\'')).collect();
        assert_eq!(keys, PERSONS_KEYS);
        let prefixes: Vec<&str> = login
            .split("k.startsWith('")
            .skip(1)
            .map(|rest| rest.split('\'').next().unwrap())
            .collect();
        assert_eq!(prefixes, PERSONS_PREFIXES);
    }

    #[test]
    fn token_sync_tracks_changes_without_reverting_to_startup_token() {
        let initial = Settings::new("http://nas.local:7788", "old-token");
        let origins = start_origins(Some(&initial), Some("http://127.0.0.1:40123".into()));
        let sync = TokenSync::with_id(Some(&initial), origins.clone(), "boot-1");
        assert_eq!(sync.current_gen(), 0);
        assert!(sync.mark_script().is_none());
        assert!(sync.mark_and_navigate_script("http://nas.local:7788/").is_none());

        // Same origin + same token keeps generation 0.
        assert_eq!(sync.note(Some(&initial)), 0);
        assert!(sync.mark_script().is_none());

        // The same node and token at the local address the app held from the start: the page gets its
        // token as it loads, and is not loaded twice
        let mut away = initial.clone();
        away.via = "http://127.0.0.1:40123".into();
        assert_eq!(sync.note(Some(&away)), 0);
        assert!(sync.mark_and_navigate_script("http://127.0.0.1:40123/").is_none());
        // Back at an address shown before: someone may have logged in there on the page
        assert_eq!(sync.note(Some(&initial)), 1);
        assert_eq!(sync.note(Some(&away)), 2);
        let sync = TokenSync::with_id(Some(&initial), origins.clone(), "boot-1");
        // At any other local address, or with another token there, it is a change as before
        for (via, token) in [
            ("http://127.0.0.1:40124", "old-token"),
            ("http://127.0.0.1:40123", "new"),
        ] {
            let sync = TokenSync::with_id(Some(&initial), origins.clone(), "boot-1");
            let mut s = Settings::new(&initial.node_url, token);
            s.via = via.into();
            assert_eq!(sync.note(Some(&s)), 1, "{via} {token}");
        }

        // Startup init script only seeds the initial token once per session (`sg!=='0'`) and clears
        // `pm.token` once `window.name` carries a newer generation not yet synced in sessionStorage.
        let init_js = init_script(Some(&initial), &origins, "0.2.4-729", "boot-1");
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

    /// The scripts themselves, run by node with a browser's storage for each origin: `steps` is
    /// JavaScript that goes through the pages and throws when something is not as it should be.
    fn run_page_scripts(steps: &str) {
        const BROWSER: &str = r#"
            const window = { name: '', open() {} }, document = { addEventListener() {} }, disk = {}, tab = {};
            class Storage { getItem(k) { return Object.hasOwn(this, k) ? this[k] : null; } setItem(k, v) { this[k] = String(v); } removeItem(k) { delete this[k]; } }
            const at = (o) => { disk[o] ??= new Storage(); tab[o] ??= new Storage(); return disk[o]; };
            let loads = 0;
            // Runs `js` in the page of origin `o`; where it went to, if anywhere
            const run = (o, js) => {
              at(o); let to = null;
              const location = { origin: o, href: o + '/', protocol: 'http:', hostname: new URL(o).hostname, assign(u) { to = u; }, replace(u) { to = u; }, reload() { to = o; } };
              new Function('window', 'document', 'location', 'localStorage', 'sessionStorage', js)(window, document, location, disk[o], tab[o]);
              return to;
            };
            // Loads the page at `o` and what the app does once it is there
            const load = (o, init, sync) => { loads++; run(o, init); if (run(o, sync)) { loads++; run(o, init); run(o, sync); } };
            const is = (what, got, want) => { if (got !== want) throw new Error(`${what}: ${got}, not ${want}`); };
        "#;
        let out = std::process::Command::new("node")
            .args(["-e", &format!("{BROWSER}{steps}")])
            .output();
        match out {
            Ok(out) => assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr)),
            Err(e) if std::env::var_os("CI").is_none() => eprintln!("not run, no node here: {e}"),
            Err(e) => panic!("node: {e}"),
        }
    }

    /// Away from home and back in one run, while someone else logs in on the page in between: each
    /// address opens for the person the app is connected for, with nothing of the other one.
    #[test]
    fn going_away_and_back_never_shows_who_logged_in_meanwhile() {
        let js = |s: &str| serde_json::to_string(s).unwrap();
        let (home, door) = ("http://nas.local:7788", "http://127.0.0.1:40123");
        let at_home = Settings::new(home, "anna");
        let mut away = at_home.clone();
        away.via = door.into();
        let origins = start_origins(Some(&at_home), Some(door.into()));
        let sync = TokenSync::with_id(Some(&at_home), origins.clone(), "boot-1");
        let init = js(&init_script(Some(&at_home), &origins, "0.2.4-729", "boot-1"));
        let mut steps = format!(
            "const init = {init};
             load('{home}', init, {});
             is('at home', at('{home}').getItem('pm.token'), 'anna'); is('loads', loads, 1);
             at('{home}').setItem('pm.zone', 'kitchen');",
            js(&sync.sync_script("anna"))
        );
        // Otto logs in on the page, then the app finds its node the other way; three times
        for (from, to, s) in [(home, door, &away), (door, home, &at_home), (home, door, &away)] {
            sync.note(Some(s));
            let go = sync
                .mark_and_navigate_script(to)
                .unwrap_or_else(|| format!("location.replace({})", js(to)));
            steps += &format!(
                "at('{from}').setItem('pm.token', 'otto'); at('{from}').setItem('pm.browserQueue', 'his');
                 at('{from}').setItem('pm.up.1', 'his'); at('{from}').setItem('pm.theme', 'dark');
                 is('goes', run('{from}', {go}), '{to}');
                 load('{to}', init, {sync});
                 is('the token at {to}', at('{to}').getItem('pm.token'), 'anna');
                 is('the queue at {to}', at('{to}').getItem('pm.browserQueue'), null);
                 is('his upload at {to}', at('{to}').getItem('pm.up.1'), null);",
                go = js(&go),
                sync = js(&sync.sync_script(&s.token)),
            );
        }
        steps += &format!(
            "is('the device keeps its theme', at('{home}').getItem('pm.theme'), 'dark'); is('loads', loads, 6);"
        );
        run_page_scripts(&steps);
    }

    /// A person's own renewed token is not another person's: what they keep on the page stays, in the
    /// same run (away and back) and at the next start, also at the address that still has the old one.
    /// The same for phone mode's page, whose key is new at every start.
    #[test]
    fn signing_in_again_keeps_ones_own_things_on_the_page() {
        let js = |s: &str| serde_json::to_string(s).unwrap();
        let (home, door) = ("http://nas.local:7788", "http://127.0.0.1:40123");
        let by = |token: &str, via: &str| Settings {
            via: via.into(),
            ..Settings::new(home, token)
        };
        let first = by("old", "");
        let origins = start_origins(Some(&first), Some(door.into()));
        let sync = TokenSync::with_id(Some(&first), origins.clone(), "boot-1");
        let init = js(&init_script(Some(&first), &origins, "0.2.4-729", "boot-1"));
        let mut steps = format!("load('{home}', {init}, {});", js(&sync.sync_script("old")));
        for o in [home, door] {
            steps += &format!(
                "at('{o}').setItem('pm.browserQueue', 'mine'); at('{o}').setItem('pm.zone', 'kitchen');"
            );
        }
        // Away with the old token, signed in again there, back home with the new one
        for (from, to, s) in [
            (home, door, by("old", door)),
            (door, door, by("new", door)),
            (door, home, by("new", "")),
        ] {
            sync.note(Some(&s));
            let go = sync
                .mark_and_navigate_script(to)
                .unwrap_or_else(|| format!("location.replace({})", js(to)));
            steps += &format!(
                "run('{from}', {}); load('{to}', {init}, {});
                 is('the token', at('{to}').getItem('pm.token'), '{}');
                 is('the queue', at('{to}').getItem('pm.browserQueue'), 'mine');
                 is('the zone', at('{to}').getItem('pm.zone'), 'kitchen');",
                js(&go),
                js(&sync.sync_script(&s.token)),
                s.token
            );
        }
        // Signed in once more at home, then a new start of the app away from home: that address still
        // has the token before
        let saved = by("newest", "");
        let sync = TokenSync::with_id(Some(&saved), origins.clone(), "boot-2");
        let init = js(&init_script(Some(&saved), &origins, "0.2.4-729", "boot-2"));
        steps += &format!(
            "window.name = ''; tab['{door}'] = undefined; loads = 0; load('{door}', {init}, {});
             is('one load', loads, 1); is('the token', at('{door}').getItem('pm.token'), 'newest');
             is('the queue', at('{door}').getItem('pm.browserQueue'), 'mine');",
            js(&sync.sync_script("newest"))
        );
        // Phone mode at its own address, over two starts
        let phone = "http://127.0.0.1:40999";
        for (boot, key) in [("boot-3", "key-1"), ("boot-4", "key-2")] {
            let sync = TokenSync::with_id(None, Vec::new(), boot);
            sync.note(Some(&first));
            sync.note(None);
            steps += &format!(
                "window.name = ''; tab['{phone}'] = undefined; load('{phone}', {}, {});
                 is('the key', at('{phone}').getItem('pm.token'), '{key}');
                 at('{phone}').getItem('pm.browserQueue') ?? at('{phone}').setItem('pm.browserQueue', '{boot}');
                 is('the queue', at('{phone}').getItem('pm.browserQueue'), 'boot-3');",
                js(&init_script(None, &[], "0.2.4-729", boot)),
                js(&sync.sync_script(key))
            );
        }
        run_page_scripts(&steps);
    }

    /// Settings › This device names the build (0.2.4-729), not this crate's version, and offers the
    /// button only where the app updates itself.
    #[test]
    fn the_page_learns_the_builds_version_and_channel() {
        let js = init_script(None, &[], "0.2.4-729", "boot-1");
        let channel = serde_json::to_string(update::channel().unwrap_or_default()).unwrap();
        assert!(
            js.contains(&format!(
                r#"window.pmDesktop={{version:"0.2.4-729",channel:{channel},platform:"#
            )),
            "{js}"
        );
        assert_eq!(js.contains(",updates:true"), update::button());
        assert!(js.contains(",nodeLeave:true"), "{js}");
        assert!(
            !js.contains(&format!("version:\"{}\"", env!("CARGO_PKG_VERSION"))),
            "{js}"
        );
    }

    #[test]
    fn a_blank_window_does_not_replace_the_app_page() {
        // about:blank's origin is "null", never the page's: the override must stop it before the
        // cross-origin branch, whose navigation the guard would allow (an app page)
        let js = init_script(None, &[], "0.2.4-729", "boot-1");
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
        for bad in [
            "http://www.qobuz.com/signin/oauth",
            "https://evil.qobuz.com/signin/oauth",
            "https://www.qobuz.com/album/123",
        ] {
            assert!(!is_qobuz_signin_link(&url::Url::parse(bad).unwrap()), "{bad}");
        }
        assert!(
            opened_twice.ends_with("x-cancel=odeion%3A%2F%2Fring%2Fcancel"),
            "{opened_twice}"
        );
        assert!(ring_open_url("https://example.com", None).is_err());
    }

    #[test]
    fn sign_in_outcomes_cover_all_four_cases_and_read_errors() {
        assert_eq!(
            decide_after_record(Ok(Some("node-1")), true),
            OutcomeDecision::ConnectNode("node-1")
        );
        assert_eq!(
            decide_after_record(Ok(Some("node-1")), false),
            OutcomeDecision::ConnectNode("node-1")
        );
        assert_eq!(
            decide_after_record::<&str>(Ok(None), true),
            OutcomeDecision::OpenPhone
        );
        assert_eq!(
            decide_after_record::<&str>(Ok(None), false),
            OutcomeDecision::NoNodeDesktop
        );
        match decide_after_record::<&str>(Err("homeserver timed out".into()), true) {
            OutcomeDecision::RecordFailed(msg) => {
                let low = msg.to_lowercase();
                assert!(
                    msg.contains("homeserver timed out")
                        && !low.contains("identity")
                        && !low.contains("record")
                        && !low.contains("capabilities")
                );
            }
            other => panic!("expected RecordFailed, got {other:?}"),
        }
        assert!(is_node_unreachable_error("Can't reach http://192.168.1.10:7788"));
        assert!(is_node_unreachable_error("The node answered 503"));
        assert!(!is_node_unreachable_error(
            "That account has no music access on this node"
        ));
        assert!(!is_node_unreachable_error(ring_wait::CANCELLED));
        assert_eq!(
            step2_label("Living room", true),
            "Step 2 of 2: let this phone in to Living room"
        );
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
        let (ann_dir, bo_dir) = (base.join("phone").join(ANN), base.join("phone").join(BO));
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
        assert!(!phone::has_session_in(&base, BO) && phone::load_session_secret_in(&base, BO).is_none());
        assert!(
            !phone::has_session_in(&base, "../escape")
                && phone::load_session_secret_in(&base, "../escape").is_none()
        );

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
        let node_orig = Some("http://192.168.1.20:7788");
        let local_orig = Some("http://127.0.0.1:41001");
        let phone_orig = Some("http://127.0.0.1:41002");
        assert!(leave_origin_allowed(
            &connect_page(),
            node_orig,
            local_orig,
            phone_orig
        ));
        assert!(leave_origin_allowed(
            &url::Url::parse("http://192.168.1.20:7788/settings/device").unwrap(),
            node_orig,
            local_orig,
            phone_orig
        ));
        assert!(leave_origin_allowed(
            &url::Url::parse("http://127.0.0.1:41001/settings").unwrap(),
            node_orig,
            local_orig,
            phone_orig
        ));
        assert!(!leave_origin_allowed(
            &url::Url::parse("http://127.0.0.1:41002/settings").unwrap(),
            node_orig,
            local_orig,
            phone_orig
        ));
        assert!(!leave_origin_allowed(
            &url::Url::parse("https://evil.example/settings/device").unwrap(),
            node_orig,
            local_orig,
            phone_orig
        ));

        let s = Settings {
            via: test_closed_url(),
            token: "pml_unreachable_tok".into(),
            ..Default::default()
        };
        let outcome = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            node::revoke_token_best_effort(s),
        )
        .await
        .unwrap();
        assert!(matches!(outcome, node::RevokeOutcome::Failed(_)), "{outcome:?}");
    }

    #[tokio::test]
    async fn old_node_without_new_fields_works_with_app() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        const OLGA: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let revokes = Arc::new(AtomicUsize::new(0));
        let revokes_srv = revokes.clone();
        let mut ring = url::Url::parse("pubkyauth://signin").unwrap();
        ring.query_pairs_mut()
            .append_pair("caps", pm_pubky::homeserver::CONTROLLER_CAPABILITIES);
        let ring_url = ring.to_string();
        let url = test_http_server(move |req| {
            if req.starts_with("GET /v1/info ") {
                ("200 OK", r#"{"name":"Old box"}"#.into())
            } else if req.starts_with("POST /v1/auth/pubky/start ") {
                (
                    "200 OK",
                    serde_json::json!({"id": "old-1", "url": ring_url, "owner": OLGA}).to_string(),
                )
            } else if req.starts_with("DELETE /v1/me/token ") {
                if req.to_ascii_lowercase().contains("authorization: bearer old-tok") {
                    revokes_srv.fetch_add(1, Ordering::SeqCst);
                }
                ("404 Not Found", r#"{"error":"not found"}"#.into())
            } else {
                ("404 Not Found", "{}".into())
            }
        });
        let s = Settings {
            via: url,
            token: "old-tok".into(),
            ..Default::default()
        };
        let info = node::probe(&s).await.expect("old node /v1/info parses");
        assert_eq!((info.name.as_str(), info.id.as_str()), ("Old box", ""));
        let started = node::start_sign_in(&s).await.expect("old node start parses");
        assert_eq!((started.id.as_str(), started.owner.as_str()), ("old-1", OLGA));
        let outcome = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            node::revoke_token_best_effort(s),
        )
        .await
        .unwrap();
        assert!(matches!(outcome, node::RevokeOutcome::Failed(_)));
        assert_eq!(revokes.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn tauri_acl_lists_every_connect_and_leave_command() {
        let build = include_str!("../build.rs");
        for cmd in [
            "phone_account",
            "connect_with_kept",
            "resume_phone",
            "node_leave",
            "leave_notice",
            "retry_leave_sign_out",
            "dismiss_leave_notice",
        ] {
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
            "allow-leave-notice",
            "allow-retry-leave-sign-out",
            "allow-dismiss-leave-notice",
        ] {
            assert!(
                perms.contains(&perm),
                "capabilities/default.json must include {perm}"
            );
        }
        assert!(native::PAGE_COMMANDS.contains(&"node_leave"));
    }

    #[tokio::test]
    async fn unverified_node_who_never_sets_kept_account_or_opens_phone_mode() {
        const OLGA: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        const ANNA: &str = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const VICTIM: &str = "8um71us3fyw6h8wbcxb5ar3rwusy1a6u49956ikzojg3gcwd1dty";

        let _one = ring_wait::tests::SERIAL.lock().await;
        let stop = ring_wait::Stop::begin(std::time::Duration::from_secs(20));

        // 1. Connect by address (no Step 1 verification): node claims `user = VICTIM` in /poll.
        let mut by_addr = Settings::new(&node_of(OLGA, VICTIM, "listener"), "");
        by_addr.owner = OLGA.into();
        let AtNode::SignedIn(done) = sign_in_at_node(&stop, &by_addr, None, |_, _, _| {})
            .await
            .expect("connect by address completes")
        else {
            panic!("expected SignedIn after owner confirmation");
        };
        assert_eq!(done.account, VICTIM);
        assert_eq!(kept_account_for_settings(&done), None);

        // Existing kept phone account (from C's phone mode) is cleared when `connected()` runs
        // for an unverified connect, so neither `resume_phone` nor `node_leave(usePhone)` can open it.
        let env = LeaveEnv::new("m1");
        phone::store_left_in(&env.dir, Some(VICTIM)).unwrap();
        *env.left_phone.lock().unwrap() = Some(VICTIM.into());
        env.connect(done, "Olga box", "node-1");
        assert_eq!(
            (
                phone::load_left_in(&env.dir),
                env.left_phone.lock().unwrap().clone()
            ),
            (None, None)
        );
        assert_eq!(env.leave().await.unwrap(), None);
        assert_eq!(phone::load_left_in(&env.dir), None);

        std::fs::write(
            &env.node_path,
            format!(r#"{{"node_url":"http://b:2","token":"x","owner":"{VICTIM}"}}"#),
        )
        .unwrap();
        assert_eq!(
            kept_account_for_settings(&settings::load(&env.node_path).unwrap()),
            None
        );

        // 2. Step 1 verified key A: a node answering with different key VICTIM is rejected.
        let mut verified = Settings::new(&node_of(OLGA, VICTIM, "listener"), "");
        (verified.owner, verified.account, verified.verified_account) =
            (OLGA.into(), ANNA.into(), ANNA.into());
        assert!(sign_in_at_node(&stop, &verified, None, |_, _, _| {})
            .await
            .is_err());

        // 3. Step 1 verified key A matching node answer keeps A through connected() and clear_active_node.
        let mut ok_verified = Settings::new(&node_of(OLGA, ANNA, "listener"), "");
        (
            ok_verified.owner,
            ok_verified.account,
            ok_verified.verified_account,
        ) = (OLGA.into(), ANNA.into(), ANNA.into());
        let AtNode::SignedIn(ok_done) = sign_in_at_node(&stop, &ok_verified, None, |_, _, _| {})
            .await
            .unwrap()
        else {
            panic!("expected SignedIn");
        };
        env.connect(ok_done, "Olga box", "node-1");
        assert_eq!(phone::load_left_in(&env.dir).as_deref(), Some(ANNA));
        assert_eq!(env.leave().await.unwrap().as_deref(), Some(ANNA));
        assert_eq!(phone::load_left_in(&env.dir).as_deref(), Some(ANNA));
    }

    fn test_http_server(respond: impl Fn(&str) -> (&'static str, String) + Send + Sync + 'static) -> String {
        use std::io::{Read, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        std::thread::spawn(move || {
            for mut c in l.incoming().flatten() {
                let mut buf = [0u8; 2048];
                let n = c.read(&mut buf).unwrap_or(0);
                let (line, body) = respond(&String::from_utf8_lossy(&buf[..n]));
                let _ = c.write_all(
                    format!(
                        "HTTP/1.1 {line}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                );
            }
        });
        url
    }

    fn test_closed_url() -> String {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        format!("http://{}", l.local_addr().unwrap())
    }

    struct LeaveEnv {
        dir: PathBuf,
        node_path: PathBuf,
        pending_dir: PathBuf,
        cell: Mutex<Option<Settings>>,
        sync: TokenSync,
        left_phone: Mutex<Option<String>>,
        pending: PendingSignOuts,
    }

    impl LeaveEnv {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("pm-desktop-{tag}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let node_path = dir.join("node.json");
            let pending_dir = dir.join("pending-signouts");
            Self {
                pending: PendingSignOuts::open(pending_dir.clone()),
                dir,
                node_path,
                pending_dir,
                cell: Mutex::new(None),
                sync: TokenSync::with_id(None, Vec::new(), tag),
                left_phone: Mutex::new(None),
            }
        }

        fn save_node(&self, url: &str, tok: &str, name: &str, acct: Option<&str>) {
            let mut s = Settings::new(url, tok);
            s.node_name = name.into();
            if let Some(a) = acct {
                s.account = a.into();
                s.verified_account = a.into();
            }
            settings::save(&self.node_path, Some(&s)).unwrap();
            *self.cell.lock().unwrap() = Some(s);
        }

        async fn leave(&self) -> Result<Option<String>, String> {
            clear_active_node_core(
                &self.cell,
                &self.node_path,
                &self.sync,
                &self.left_phone,
                Some(&self.dir),
                &self.pending,
                None,
                None,
                || async {},
            )
            .await
        }

        async fn leave_with_phone(&self, use_phone: bool, acct: &str) -> Result<LeaveTarget, String> {
            leave_node_core(
                &self.cell,
                &self.node_path,
                &self.sync,
                &self.left_phone,
                Some(&self.dir),
                &self.pending,
                None,
                None,
                || async {},
                use_phone,
                true,
                |a| a == acct,
            )
            .await
        }

        fn restart(&self, phone_available: bool) -> StartupState {
            load_startup_state(&self.dir, &self.node_path, None, None, phone_available)
        }

        async fn finish_moved(&self, moved: (Settings, Option<PathBuf>), pending: &PendingSignOuts) {
            finish_leave_core(
                Some(moved),
                &self.sync,
                &self.left_phone,
                Some(&self.dir),
                pending,
                None,
                None,
                || async {},
            )
            .await;
        }

        fn connect(&self, s: Settings, name: &str, id: &str) {
            let info = node::Info {
                name: name.into(),
                id: id.into(),
            };
            store_connected_settings(
                &self.cell,
                &self.node_path,
                &self.sync,
                &self.left_phone,
                Some(&self.dir),
                s,
                &info,
            );
        }

        fn count_pending(&self) -> usize {
            std::fs::read_dir(&self.pending_dir).unwrap().count()
        }
    }

    impl Drop for LeaveEnv {
        fn drop(&mut self) {
            settings::set_fail_writes_in(&self.dir, false);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&self.dir, std::fs::Permissions::from_mode(0o700));
                let _ = std::fs::set_permissions(&self.pending_dir, std::fs::Permissions::from_mode(0o700));
            }
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn notice(node: &str, api_token: bool, unreadable: bool) -> Option<LeaveNotice> {
        Some(LeaveNotice {
            node: node.into(),
            api_token,
            unreadable,
        })
    }

    #[tokio::test]
    async fn revoke_reports_failure_and_keeps_leave_notice_without_blocking_leave() {
        use std::sync::atomic::{AtomicU16, Ordering};
        let env = LeaveEnv::new("revoke-fail");
        let code = Arc::new(AtomicU16::new(500));
        let code_srv = code.clone();
        let url = test_http_server(move |_| match code_srv.load(Ordering::SeqCst) {
            200 => ("200 OK", r#"{"signed_out":true,"ended":true}"#.into()),
            401 => ("401 Unauthorized", "{}".into()),
            _ => ("500 Internal Server Error", "{}".into()),
        });
        env.save_node(&url, "pml_leave_tok", "Living room", None);
        env.leave().await.unwrap();
        assert_eq!(env.pending.first_notice(), notice("Living room", false, false));
        assert!(!retry_leave_sign_out_in(&env.pending).await.ok);
        assert!(env.pending.has_pending());

        code.store(200, Ordering::SeqCst);
        assert!(retry_leave_sign_out_in(&env.pending).await.ok);
        assert!(!env.pending.has_pending());

        code.store(401, Ordering::SeqCst);
        assert!(
            node::revoke_token_best_effort(Settings::new(&url, "pml_leave_tok"))
                .await
                .is_confirmed()
        );

        // Tokenless node leaves without clearing an existing pending notice or adding a file.
        code.store(500, Ordering::SeqCst);
        env.save_node(&url, "pml_leave_tok", "Living room", None);
        env.leave().await.unwrap();
        env.save_node(&url, "", "Local", None);
        env.leave().await.unwrap();
        assert_eq!(env.count_pending(), 1);
        assert!(!env.node_path.exists());
    }

    #[tokio::test]
    async fn leave_aborts_without_clearing_or_sending_when_move_fails() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let env = LeaveEnv::new("move-fail");
        std::fs::write(&env.pending_dir, b"blocker").unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = hits.clone();
        let url = test_http_server(move |_| {
            hits_srv.fetch_add(1, Ordering::SeqCst);
            ("200 OK", r#"{"signed_out":true,"ended":true}"#.into())
        });
        env.save_node(&url, "pml_move_fail", "Living room", None);
        assert!(env.leave_with_phone(false, "").await.is_err());
        assert!(env.node_path.exists());
        assert!(env.cell.lock().unwrap().is_some());
        assert!(env.sync.left_origins_snapshot().is_empty());
        assert_eq!(hits.load(Ordering::SeqCst), 0);

        std::fs::remove_file(&env.pending_dir).unwrap();
        assert_eq!(
            env.leave_with_phone(false, "").await.unwrap(),
            LeaveTarget::ConnectPage
        );
        assert!(!env.node_path.exists());
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn pending_sign_out_moves_node_file_0600_before_request_and_survives_kill_and_restart() {
        use std::io::Read;
        const ANN: &str = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        let env = Arc::new(LeaveEnv::new("pending-wait"));
        std::fs::write(env.dir.join("phone.json"), format!(r#"{{"pubky":"{ANN}"}}"#)).unwrap();

        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        let (seen_tx, seen_rx) = tokio::sync::oneshot::channel();
        let (hold_tx, hold_rx) = std::sync::mpsc::channel::<()>();
        let srv = std::thread::spawn(move || {
            if let Ok((mut c, _)) = l.accept() {
                let mut buf = [0u8; 2048];
                let _ = c.read(&mut buf);
                let _ = seen_tx.send(());
                let _ = hold_rx.recv();
            }
        });

        let mut s = Settings::new(&url, "pml_mid_wait_tok");
        s.node_name = "Studio".into();
        s.iroh = "iroh-key-studio".into();
        settings::save(&env.node_path, Some(&s)).unwrap();
        *env.cell.lock().unwrap() = Some(s);

        let env_task = env.clone();
        let handle = tokio::spawn(async move {
            let _ = env_task.leave().await;
        });
        tokio::time::timeout(std::time::Duration::from_secs(10), seen_rx)
            .await
            .expect("DELETE /v1/me/token reaches server")
            .unwrap();

        assert!(!env.node_path.exists());
        assert!(!env.dir.join("pending-revoke.json").exists());
        let moved: Vec<PathBuf> = std::fs::read_dir(&env.pending_dir)
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect();
        assert_eq!(moved.len(), 1);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&moved[0]).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        handle.abort();
        let _ = hold_tx.send(());
        let _ = srv.join();

        let startup = env.restart(true);
        assert!(startup.initial.is_none());
        assert!(!startup.auto_open_phone);
        assert_eq!(
            startup.pending_sign_outs.first_notice(),
            notice("Studio", false, false)
        );

        let url2 = test_http_server(|_| ("200 OK", r#"{"signed_out":true,"ended":true}"#.into()));
        if let PendingItem::SignOut { settings, .. } = &mut startup.pending_sign_outs.items.lock().unwrap()[0]
        {
            settings.node_url = url2;
        }
        assert!(retry_leave_sign_out_in(&startup.pending_sign_outs).await.ok);
        assert_eq!(env.count_pending(), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn damaged_file_beside_good_and_unreadable_folder_block_phone_mode_and_keep_others() {
        use std::os::unix::fs::PermissionsExt;
        const ANN: &str = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        let env = LeaveEnv::new("damaged");
        std::fs::create_dir_all(&env.pending_dir).unwrap();
        std::fs::write(env.dir.join("phone.json"), format!(r#"{{"pubky":"{ANN}"}}"#)).unwrap();

        let bad = env.pending_dir.join("01-bad.json");
        let empty = env.pending_dir.join("02-empty.json");
        let good = env.pending_dir.join("03-good.json");
        std::fs::write(&bad, b"{bad").unwrap();
        std::fs::write(&empty, br#"{"node_url":"","token":""}"#).unwrap();
        let mut s = Settings::new(&test_closed_url(), "pml_good");
        s.node_name = "Living room".into();
        settings::save(&good, Some(&s)).unwrap();

        let startup = env.restart(true);
        assert!(!startup.auto_open_phone);
        assert_eq!(startup.pending_sign_outs.first_notice(), notice("", false, true));
        assert!(!retry_leave_sign_out_in(&startup.pending_sign_outs).await.ok);
        assert_eq!(std::fs::read(&bad).unwrap(), b"{bad");

        assert_eq!(
            startup.pending_sign_outs.dismiss_first().unwrap(),
            notice("", false, true)
        );
        assert!(!bad.exists() && empty.exists() && good.exists());
        assert_eq!(
            startup.pending_sign_outs.dismiss_first().unwrap(),
            notice("Living room", false, false)
        );
        assert!(!empty.exists() && good.exists());

        std::fs::set_permissions(&env.pending_dir, std::fs::Permissions::from_mode(0o000)).unwrap();
        let startup2 = env.restart(true);
        if startup2.pending_sign_outs.first_notice() == notice("", false, true) {
            assert!(!startup2.auto_open_phone);
            assert!(startup2.pending_sign_outs.dismiss_first().is_err());
            assert!(startup2.pending_sign_outs.has_pending());
            std::fs::set_permissions(&env.pending_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
            assert_eq!(
                startup2.pending_sign_outs.dismiss_first().unwrap(),
                notice("Living room", false, false)
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dismiss_and_confirm_remove_only_their_own_file_and_keep_note_if_delete_fails() {
        use std::os::unix::fs::PermissionsExt;
        let env = LeaveEnv::new("own-file");
        let url_ok = test_http_server(|_| ("200 OK", r#"{"signed_out":true,"ended":true}"#.into()));
        env.save_node(&test_closed_url(), "pml_a", "Node A", None);
        env.leave().await.unwrap();
        env.save_node(&url_ok, "pml_b", "Node B", None);
        let path_b = begin_leave_in(&env.cell, &env.node_path, &env.pending)
            .unwrap()
            .unwrap()
            .1
            .unwrap();
        assert_eq!(env.count_pending(), 2);

        let probe_dir = env.dir.join("probe-ro");
        std::fs::create_dir_all(&probe_dir).unwrap();
        std::fs::set_permissions(&probe_dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        let ro_enforced = std::fs::write(probe_dir.join("probe"), b"").is_err();
        std::fs::set_permissions(&probe_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let _ = std::fs::remove_dir_all(&probe_dir);
        if ro_enforced {
            std::fs::set_permissions(&env.pending_dir, std::fs::Permissions::from_mode(0o500)).unwrap();
            assert!(env.pending.dismiss_first().is_err());
            assert_eq!(env.pending.first_notice(), notice("Node A", false, false));
            assert!(env
                .pending
                .finish(&path_b, &node::RevokeOutcome::Confirmed)
                .is_err());
            assert_eq!(env.count_pending(), 2);
            std::fs::set_permissions(&env.pending_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        }

        assert_eq!(
            env.pending.dismiss_first().unwrap(),
            notice("Node B", false, false)
        );
        assert_eq!(env.count_pending(), 1);
        assert!(retry_leave_sign_out_in(&env.pending).await.ok);
        assert_eq!(env.count_pending(), 0);
    }

    #[tokio::test]
    async fn signing_in_again_at_same_node_with_new_token_is_not_signed_out_by_old_file() {
        use std::sync::Mutex as StdMutex;
        let env = LeaveEnv::new("re-signin");
        let seen: Arc<StdMutex<Vec<String>>> = Arc::default();
        let seen_srv = seen.clone();
        env.save_node(&test_closed_url(), "pml_old_tok", "Living room", None);
        env.leave().await.unwrap();

        let url = test_http_server(move |req| {
            let auth = req
                .lines()
                .find(|l| l.to_ascii_lowercase().starts_with("authorization:"))
                .unwrap_or("")
                .to_string();
            seen_srv.lock().unwrap().push(auth);
            ("200 OK", r#"{"signed_out":true,"ended":true}"#.into())
        });
        env.connect(Settings::new(&url, "pml_new_tok"), "Living room", "node-1");

        let startup = env.restart(true);
        assert_eq!(
            startup.initial.as_ref().map(|s| s.token.as_str()),
            Some("pml_new_tok")
        );
        if let PendingItem::SignOut { settings, .. } = &mut startup.pending_sign_outs.items.lock().unwrap()[0]
        {
            settings.node_url = url;
        }
        assert!(retry_leave_sign_out_in(&startup.pending_sign_outs).await.ok);
        assert_eq!(settings::load(&env.node_path).unwrap().token, "pml_new_tok");
        let toks = seen.lock().unwrap();
        assert!(toks.len() == 1 && toks[0].contains("pml_old_tok") && !toks[0].contains("pml_new_tok"));
    }

    #[tokio::test]
    async fn node_leave_with_use_phone_opens_connect_with_note_and_kept_when_node_unreachable() {
        const ANN: &str = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        let env = LeaveEnv::new("use-phone");
        env.save_node(
            &test_closed_url(),
            "pml_phone_leave_tok",
            "Living room",
            Some(ANN),
        );
        assert_eq!(
            env.leave_with_phone(true, ANN).await.unwrap(),
            LeaveTarget::ConnectPage
        );
        assert_eq!(env.pending.first_notice(), notice("Living room", false, false));
        assert_eq!(phone::load_left_in(&env.dir).as_deref(), Some(ANN));
        assert!(!env.node_path.exists());

        env.pending.dismiss_first().unwrap();
        let ok_url = test_http_server(|_| ("200 OK", r#"{"signed_out":true,"ended":true}"#.into()));
        env.save_node(&ok_url, "pml_phone_leave_ok", "Living room", Some(ANN));
        assert_eq!(
            env.leave_with_phone(true, ANN).await.unwrap(),
            LeaveTarget::OpenPhone(ANN.into())
        );
        assert!(!env.pending.has_pending());
        assert_eq!(env.count_pending(), 0);
    }

    #[tokio::test]
    async fn into_phone_mode_returns_leave_notice_when_pending_sign_out_remains() {
        const ANN: &str = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        let env = LeaveEnv::new("into-phone");
        env.save_node(&test_closed_url(), "pml_old_node_tok", "Den", None);
        env.leave().await.unwrap();
        assert_eq!(
            into_phone_mode_decision(ANN.into(), &env.left_phone, Some(&env.dir), &env.pending),
            Some(SignInOutcome::LeaveNotice)
        );
        assert_eq!(phone::load_left_in(&env.dir).as_deref(), Some(ANN));
        assert_eq!(env.count_pending(), 1);
        assert!(!env.dir.join("phone.json").exists());
        env.pending.dismiss_first().unwrap();
        assert_eq!(
            into_phone_mode_decision(ANN.into(), &env.left_phone, Some(&env.dir), &env.pending),
            None
        );
    }

    #[tokio::test]
    async fn revoke_treats_ended_false_as_api_token_kept_and_survives_disk_failure() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let env = LeaveEnv::new("api-tok");
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = hits.clone();
        let url = test_http_server(move |_| {
            hits_srv.fetch_add(1, Ordering::SeqCst);
            ("200 OK", r#"{"signed_out":true,"ended":false}"#.into())
        });
        env.save_node(&url, "node-api-secret-token", "Living room", None);
        assert_eq!(
            node::revoke_token_best_effort(Settings::new(&url, "node-api-secret-token")).await,
            node::RevokeOutcome::ApiTokenKept
        );
        env.leave().await.unwrap();
        assert_eq!(env.pending.first_notice(), notice("Living room", true, false));

        let startup = env.restart(true);
        assert_eq!(
            startup.pending_sign_outs.first_notice(),
            notice("Living room", true, false)
        );
        let before = hits.load(Ordering::SeqCst);
        let retry = retry_leave_sign_out_in(&startup.pending_sign_outs).await;
        assert!(!retry.ok && retry.api_token && hits.load(Ordering::SeqCst) == before);
        assert_eq!(startup.pending_sign_outs.dismiss_first().unwrap(), None);
        assert_eq!(env.count_pending(), 0);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // If rewriting JSON fails (read-only parent for temp file), rename fallback marks .api-token.json across restart.
            env.save_node(&url, "node-api-secret-token", "Study", None);
            let moved1 = begin_leave_in(&env.cell, &env.node_path, &startup.pending_sign_outs)
                .unwrap()
                .unwrap();
            std::fs::set_permissions(&env.dir, std::fs::Permissions::from_mode(0o500)).unwrap();
            env.finish_moved(moved1, &startup.pending_sign_outs).await;
            std::fs::set_permissions(&env.dir, std::fs::Permissions::from_mode(0o700)).unwrap();
            let after_rename = env.restart(true);
            assert_eq!(
                after_rename.pending_sign_outs.first_notice(),
                notice("Study", true, false)
            );
            after_rename.pending_sign_outs.dismiss_first().unwrap();

            // If even rename fails (read-only pending dir), the original file stays so the note still survives restart.
            env.save_node(&url, "node-api-secret-token", "Den", None);
            let moved2 = begin_leave_in(&env.cell, &env.node_path, &after_rename.pending_sign_outs)
                .unwrap()
                .unwrap();
            std::fs::set_permissions(&env.pending_dir, std::fs::Permissions::from_mode(0o500)).unwrap();
            env.finish_moved(moved2, &after_rename.pending_sign_outs).await;
            std::fs::set_permissions(&env.pending_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
            assert_eq!(
                after_rename.pending_sign_outs.first_notice(),
                notice("Den", true, false)
            );
            let after_fail = env.restart(true);
            assert_eq!(
                after_fail.pending_sign_outs.first_notice(),
                notice("Den", false, false)
            );
            assert!(after_fail.pending_sign_outs.has_pending());
            assert!(
                retry_leave_sign_out_in(&after_fail.pending_sign_outs)
                    .await
                    .api_token
            );
        }
    }

    #[tokio::test]
    async fn revoke_accepts_older_node_signed_out_without_ended_and_rejects_empty_or_oversized_200() {
        use std::sync::atomic::{AtomicU8, Ordering};
        let mode = Arc::new(AtomicU8::new(0));
        let mode_srv = mode.clone();
        let url = test_http_server(move |_| {
            let body = match mode_srv.load(Ordering::SeqCst) {
                0 => r#"{"signed_out":true}"#.to_string(),
                1 => "{}".to_string(),
                _ => format!(
                    r#"{{"signed_out":true,"pad":"{}"}}"#,
                    "x".repeat(node::SMALL_MAX + 64)
                ),
            };
            ("200 OK", body)
        });
        let s = Settings::new(&url, "pml_old_node");
        assert_eq!(
            node::revoke_token_best_effort(s.clone()).await,
            node::RevokeOutcome::Confirmed
        );
        mode.store(1, Ordering::SeqCst);
        assert!(matches!(
            node::revoke_token_best_effort(s.clone()).await,
            node::RevokeOutcome::Failed(_)
        ));
        mode.store(2, Ordering::SeqCst);
        assert!(matches!(
            node::revoke_token_best_effort(s).await,
            node::RevokeOutcome::Failed(_)
        ));
    }

    #[tokio::test]
    async fn connecting_to_second_node_preserves_first_nodes_pending_sign_out() {
        const ANN: &str = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        let env = LeaveEnv::new("two-nodes");
        env.save_node(&test_closed_url(), "pml_node_a", "Node A", Some(ANN));
        env.leave().await.unwrap();
        assert_eq!(env.pending.first_notice(), notice("Node A", false, false));

        let url_b = test_http_server(|_| ("200 OK", r#"{"signed_out":true,"ended":true}"#.into()));
        let mut node_b = Settings::new(&url_b, "pml_node_b");
        node_b.account = ANN.into();
        node_b.verified_account = ANN.into();
        env.connect(node_b, "Node B", "node-b");
        assert_eq!(env.pending.first_notice(), notice("Node A", false, false));

        assert_eq!(
            env.leave_with_phone(true, ANN).await.unwrap(),
            LeaveTarget::ConnectPage
        );
        assert_eq!(env.pending.first_notice(), notice("Node A", false, false));
        assert_eq!(env.count_pending(), 1);
    }

    fn test_toggle_node(
        reachable: Arc<std::sync::atomic::AtomicBool>,
        seen: Arc<std::sync::Mutex<Vec<String>>>,
    ) -> String {
        use std::io::{Read, Write};
        use std::sync::atomic::Ordering;
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        std::thread::spawn(move || {
            for mut c in l.incoming().flatten() {
                let mut buf = [0u8; 2048];
                let n = c.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                seen.lock().unwrap().push(req.clone());
                if !reachable.load(Ordering::SeqCst) {
                    continue;
                }
                let (line, body) = if req.contains("pml_tok_1") {
                    ("401 Unauthorized", "{}".to_string())
                } else if req.contains("pml_tok_2") {
                    ("200 OK", r#"{"signed_out":true,"ended":true}"#.to_string())
                } else {
                    ("500 Internal Server Error", "{}".to_string())
                };
                let _ = c.write_all(
                    format!(
                        "HTTP/1.1 {line}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                );
            }
        });
        url
    }

    #[tokio::test]
    async fn leave_errors_and_stays_connected_when_stale_node_save_still_fails_then_recovers() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let env = LeaveEnv::new("stale-save-fail");
        let reachable = Arc::new(AtomicBool::new(false));
        let seen: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
        let url = test_toggle_node(reachable.clone(), seen.clone());

        env.connect(Settings::new(&url, "pml_tok_1"), "Living room", "node-1");
        settings::set_fail_writes_in(&env.dir, true);
        env.connect(Settings::new(&url, "pml_tok_2"), "Living room", "node-1");
        assert_eq!(settings::load(&env.node_path).unwrap().token, "pml_tok_1");
        assert_eq!(env.cell.lock().unwrap().as_ref().unwrap().token, "pml_tok_2");

        // Saving still fails at leave: returns error, keeps T2 connected and T1 on disk, sends no request.
        assert!(env.leave_with_phone(false, "").await.is_err());
        assert_eq!(
            env.cell.lock().unwrap().as_ref().map(|s| s.token.as_str()),
            Some("pml_tok_2")
        );
        assert_eq!(settings::load(&env.node_path).unwrap().token, "pml_tok_1");
        assert_eq!(env.count_pending(), 0);
        assert!(seen.lock().unwrap().is_empty());

        // Space is back: next press on leave saves T2, moves it to pending-signouts, and leaves cleanly.
        settings::set_fail_writes_in(&env.dir, false);
        assert_eq!(
            env.leave_with_phone(false, "").await.unwrap(),
            LeaveTarget::ConnectPage
        );
        assert!(env.cell.lock().unwrap().is_none());
        assert!(!env.node_path.exists());
        assert_eq!(env.count_pending(), 1);

        let startup = env.restart(true);
        assert_eq!(
            startup.pending_sign_outs.first_notice(),
            notice("Living room", false, false)
        );
        reachable.store(true, Ordering::SeqCst);
        let outcome = retry_leave_sign_out_in(&startup.pending_sign_outs).await;
        assert!(outcome.ok);
        assert!(!startup.pending_sign_outs.has_pending());
        let reqs = seen.lock().unwrap();
        assert_eq!(reqs.len(), 2);
        assert!(reqs
            .iter()
            .all(|r| r.contains("pml_tok_2") && !r.contains("pml_tok_1")));
    }

    #[tokio::test]
    async fn leave_saves_in_memory_token_before_moving_stale_node_file_across_restart_and_retry() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let env = LeaveEnv::new("stale-save-recover");
        let reachable = Arc::new(AtomicBool::new(false));
        let seen: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
        let url = test_toggle_node(reachable.clone(), seen.clone());

        env.connect(Settings::new(&url, "pml_tok_1"), "Living room", "node-1");
        settings::set_fail_writes_in(&env.dir, true);
        env.connect(Settings::new(&url, "pml_tok_2"), "Living room", "node-1");
        settings::set_fail_writes_in(&env.dir, false);

        assert_eq!(
            env.leave_with_phone(false, "").await.unwrap(),
            LeaveTarget::ConnectPage
        );
        assert_eq!(env.count_pending(), 1);

        let startup = env.restart(true);
        assert_eq!(
            startup.pending_sign_outs.first_notice(),
            notice("Living room", false, false)
        );
        reachable.store(true, Ordering::SeqCst);
        let outcome = retry_leave_sign_out_in(&startup.pending_sign_outs).await;
        assert!(outcome.ok);
        assert!(!startup.pending_sign_outs.has_pending());
        {
            let reqs = seen.lock().unwrap();
            assert_eq!(reqs.len(), 2);
            assert!(reqs
                .iter()
                .all(|r| r.contains("pml_tok_2") && !r.contains("pml_tok_1")));
        }

        // Corrupt/unreadable node.json on disk is also replaced atomically with the in-memory settings before moving.
        reachable.store(false, Ordering::SeqCst);
        env.connect(Settings::new(&url, "pml_tok_2"), "Living room", "node-1");
        std::fs::write(&env.node_path, b"{bad").unwrap();
        assert_eq!(
            env.leave_with_phone(false, "").await.unwrap(),
            LeaveTarget::ConnectPage
        );
        let startup2 = env.restart(true);
        assert_eq!(
            startup2.pending_sign_outs.first_notice(),
            notice("Living room", false, false)
        );
        reachable.store(true, Ordering::SeqCst);
        assert!(retry_leave_sign_out_in(&startup2.pending_sign_outs).await.ok);
    }

    #[tokio::test]
    async fn leave_revokes_through_tunnel_before_closing() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        let closed = Arc::new(AtomicBool::new(false));
        let closed_srv = closed.clone();
        let revoked_while_open = Arc::new(AtomicUsize::new(0));
        let rwo_srv = revoked_while_open.clone();
        let via = test_http_server(move |req| {
            if req.starts_with("DELETE /v1/me/token ") && !closed_srv.load(Ordering::SeqCst) {
                rwo_srv.fetch_add(1, Ordering::SeqCst);
            }
            ("200 OK", r#"{"signed_out":true,"ended":true}"#.into())
        });
        let s = Settings {
            via,
            token: "pml_tunneled".into(),
            ..Default::default()
        };
        let closed_cb = closed.clone();
        let outcome = revoke_then_close_tunnel(Some(s), None, move || async move {
            closed_cb.store(true, Ordering::SeqCst);
        })
        .await;
        assert!(
            outcome.is_confirmed()
                && closed.load(Ordering::SeqCst)
                && revoked_while_open.load(Ordering::SeqCst) == 1
        );

        // Shutting LocalDoor via `Remote::take_for_leave` still revokes directly over ClientTunnel before closing.
        let (node_url, rx) = hello(NOW, "200 OK");
        let node_at: std::net::SocketAddr = node_url.trim_start_matches("http://").parse().unwrap();
        let end =
            pm_remote::NodeTunnel::start(pm_remote::SecretKey::generate(), &pm_remote::Relays::Off, node_at)
                .await
                .unwrap();
        let client = pm_remote::ClientTunnel::start(end.addr(), &pm_remote::Relays::Off)
            .await
            .unwrap();
        client.connect().await.unwrap();
        let mut remote = Remote::default();
        let mut remote_s = Settings {
            node_id: "node-1".into(),
            iroh: end.id().to_string(),
            account: "anna".into(),
            ..Settings::new("http://192.168.1.20:7788", "pml_real_tunnel")
        };
        remote.keep(client, &mut remote_s, None).await.unwrap();
        let door_origin = remote_s.origin().unwrap();
        let taken = remote.take_for_leave().expect("active tunnel returned");
        let tunnel_addr = taken.local_addr();
        assert!(node::probe(&Settings::new(&door_origin, "pml_real_tunnel"))
            .await
            .is_err());
        let _ = revoke_then_close_tunnel(Some(remote_s), Some(tunnel_addr), move || async move {
            taken.close().await;
        })
        .await;
        assert!(
            std::iter::from_fn(|| rx.recv_timeout(std::time::Duration::from_millis(500)).ok())
                .any(|req| req.starts_with("DELETE /v1/me/token "))
        );
        drop(end);
    }

    #[test]
    fn different_person_or_node_after_leave_wipes_origin_storage() {
        const ANN: &str = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const BO: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let js = |s: &str| serde_json::to_string(s).unwrap();
        let lan = "http://192.168.1.20:7788";
        let mk = |account: &str, token: &str| Settings {
            node_id: "node-1".into(),
            account: account.into(),
            ..Settings::new(lan, token)
        };
        let nav = |sync: &TokenSync, init: &str, tok: &str| {
            format!(
                "run('{lan}', {}); load('{lan}', {init}, {});",
                js(&sync.mark_and_navigate_script(lan).unwrap()),
                js(&sync.sync_script_for(lan, tok))
            )
        };

        let anna = mk(ANN, "anna-tok");
        let origins = start_origins(Some(&anna), None);
        let dir = std::env::temp_dir().join(format!("pm-desktop-wipe-origins-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let wipe_path = dir.join("left-origins.json");
        let sync = TokenSync::with_id_and_wipe(
            Some(&anna),
            origins.clone(),
            "boot-1",
            load_left_origins(&wipe_path),
            Some(wipe_path.clone()),
        );
        let init1 = js(&init_script_with(
            Some(&anna),
            &origins,
            &[],
            "0.2.4-729",
            "boot-1",
        ));
        let mut steps = format!(
            "load('{lan}', {init1}, {}); at('{lan}').setItem('pm.browserQueue', 'anna-q'); at('{lan}').setItem('pm.zone', 'anna-zone'); at('{lan}').setItem('pm.searches.{ANN}', 'anna-search'); at('{lan}').setItem('pm.theme', 'dark');",
            js(&sync.sync_script_for(lan, "anna-tok"))
        );

        sync.record_leave(&[lan.into()]);
        assert_eq!(load_left_origins(&wipe_path).len(), 1);
        sync.note(None);
        let bo = mk(BO, "bo-tok");
        sync.note(Some(&bo));
        steps += &format!(
            "{} is('Bo token', at('{lan}').getItem('pm.token'), 'bo-tok'); is('Anna queue wiped', at('{lan}').getItem('pm.browserQueue'), null); is('Anna zone wiped', at('{lan}').getItem('pm.zone'), null); is('Anna searches wiped', at('{lan}').getItem('pm.searches.{ANN}'), null); is('device theme kept', at('{lan}').getItem('pm.theme'), 'dark'); at('{lan}').setItem('pm.browserQueue', 'bo-q');",
            nav(&sync, &init1, "bo-tok")
        );

        let sync_renew = TokenSync::with_id_and_wipe(
            Some(&bo),
            origins.clone(),
            "boot-2",
            load_left_origins(&wipe_path),
            Some(wipe_path.clone()),
        );
        sync_renew.note(Some(&mk(BO, "bo-tok-2")));
        let init2 = js(&init_script_with(
            Some(&bo),
            &origins,
            &load_left_origins(&wipe_path),
            "0.2.4-729",
            "boot-2",
        ));
        steps += &format!(
            "{} is('Bo renewed token', at('{lan}').getItem('pm.token'), 'bo-tok-2'); is('Bo queue survives own renew', at('{lan}').getItem('pm.browserQueue'), 'bo-q');",
            nav(&sync_renew, &init2, "bo-tok-2")
        );

        sync_renew.note(Some(&anna));
        steps += &format!(
            "{} is('Anna token after switch', at('{lan}').getItem('pm.token'), 'anna-tok'); is('Bo queue wiped on switch', at('{lan}').getItem('pm.browserQueue'), null);",
            nav(&sync_renew, &init2, "anna-tok")
        );

        sync_renew.record_leave(&[lan.into()]);
        let sync_after_forget = TokenSync::with_id_and_wipe(
            None,
            Vec::new(),
            "boot-3",
            load_left_origins(&wipe_path),
            Some(wipe_path),
        );
        sync_after_forget.note(Some(&Settings::new(lan, "pasted-tok")));
        let init3 = js(&init_script_with(
            None,
            &[],
            &sync_after_forget.left_origins_snapshot(),
            "0.2.4-729",
            "boot-3",
        ));
        steps += &format!(
            "at('{lan}').setItem('pm.browserQueue', 'stale-q'); {} is('pasted token after forget', at('{lan}').getItem('pm.token'), 'pasted-tok'); is('stale queue wiped on restart after forget', at('{lan}').getItem('pm.browserQueue'), null);",
            nav(&sync_after_forget, &init3, "pasted-tok")
        );

        let _ = std::fs::remove_dir_all(&dir);
        run_page_scripts(&steps);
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
        assert!(err.contains("didn’t answer in time"), "{err}");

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

    #[test]
    fn phone_mode_bump_syncs_new_key_across_same_port_and_isolates_accounts() {
        const ANN: &str = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const BO: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let js = |s: &str| serde_json::to_string(s).unwrap();
        let phone = "http://127.0.0.1:41999";
        let sync = TokenSync::with_id(None, Vec::new(), "boot-phone");
        let init = js(&init_script_with(None, &[], &[], "0.2.4-729", "boot-phone"));
        let nav = |key: &str, acct: &str| {
            format!(
                "run('{phone}', {}); load('{phone}', {init}, {});",
                js(&sync.mark_and_navigate_script(phone).unwrap()),
                js(&sync.sync_phone_script(key, acct))
            )
        };
        let gen1 = sync.bump();
        let mut steps = format!(
            "{} is('Anna key1', at('{phone}').getItem('pm.token'), 'phone-key-1'); at('{phone}').setItem('pm.browserQueue', 'ann-phone-q');",
            nav("phone-key-1", ANN)
        );
        let gen2 = sync.bump();
        let gen3 = sync.bump();
        assert!(gen2 > gen1 && gen3 > gen2);
        steps += &format!(
            "{} is('Anna key2 synced even at zero-node restart', at('{phone}').getItem('pm.token'), 'phone-key-2'); is('Anna own queue kept', at('{phone}').getItem('pm.browserQueue'), 'ann-phone-q');",
            nav("phone-key-2", ANN)
        );
        assert!(sync.bump() > gen3);
        steps += &format!(
            "{} is('Bo phone key', at('{phone}').getItem('pm.token'), 'bo-phone-key'); is('Anna phone queue wiped for Bo', at('{phone}').getItem('pm.browserQueue'), null);",
            nav("bo-phone-key", BO)
        );
        run_page_scripts(&steps);
    }

    #[test]
    fn who_tag_lan_to_iroh_keeps_session_while_pasted_and_tokenless_switches_wipe() {
        const ANN: &str = "gujx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const BO: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let js = |s: &str| serde_json::to_string(s).unwrap();
        let lan = "http://192.168.1.20:7788";
        let mk = |iroh: &str, acct: &str, tok: &str| Settings {
            node_id: "uuid-1".into(),
            iroh: iroh.into(),
            account: acct.into(),
            ..Settings::new(lan, tok)
        };
        let lan_anna = mk("", ANN, "t1");
        let origins = start_origins(Some(&lan_anna), None);
        let sync = TokenSync::with_id(Some(&lan_anna), origins.clone(), "boot-w");
        let init = js(&init_script_with(
            Some(&lan_anna),
            &origins,
            &[],
            "0.2.4-729",
            "boot-w",
        ));
        let nav = |s: Option<&Settings>, tok: &str| {
            sync.note(s);
            format!(
                "run('{lan}', {}); load('{lan}', {init}, {});",
                js(&sync.mark_and_navigate_script(lan).unwrap()),
                js(&sync.sync_script_for(lan, tok))
            )
        };
        let mut steps = format!(
            "load('{lan}', {init}, {}); at('{lan}').setItem('pm.browserQueue', 'anna-q');",
            js(&sync.sync_script_for(lan, "t1"))
        );
        steps += &format!(
            "{} is('Anna queue kept on LAN->iroh', at('{lan}').getItem('pm.browserQueue'), 'anna-q');",
            nav(Some(&mk("iroh-key-1", ANN, "t2")), "t2")
        );
        steps += &format!("{} is('Anna queue wiped for pasted', at('{lan}').getItem('pm.browserQueue'), null); at('{lan}').setItem('pm.browserQueue', 'pasted-q');", nav(Some(&mk("", "", "t3")), "t3"));
        steps += &format!("{} is('pasted queue wiped for Bo', at('{lan}').getItem('pm.browserQueue'), null); at('{lan}').setItem('pm.browserQueue', 'bo-q');", nav(Some(&mk("", BO, "t4")), "t4"));
        steps += &format!(
            "{} is('Bo queue wiped on tokenless switch', at('{lan}').getItem('pm.browserQueue'), null);",
            nav(Some(&mk("", "", "")), "")
        );
        run_page_scripts(&steps);
    }

    #[test]
    fn pagehide_does_not_resurrect_wiped_browser_queue() {
        let lan = "http://192.168.1.20:7788";
        let wipe_js = wipe_origin_script("boot-wipe");
        let sync_js = token_sync_script_with("bo-tok", "boot-wipe", 2, "bo::", "leave-1");
        let mut script = String::from(
            r#"
            let listeners = {}, forgotten = false;
            const window = {
              name: '',
              __pmAppWiped: false,
              addEventListener(k, f) { (listeners[k] ??= []).push(f); },
              dispatchEvent(ev) { (listeners[ev.type] || []).forEach((f) => f(ev)); },
            };
            class Storage {
              getItem(k) { return Object.hasOwn(this, k) ? this[k] : null; }
              setItem(k, v) { this[k] = String(v); }
              removeItem(k) { delete this[k]; }
            }
            const localStorage = new Storage(), sessionStorage = new Storage();
            const location = { origin: 'http://192.168.1.20:7788', reload() { window.dispatchEvent({ type: 'pagehide' }); } };
            let stateQueue = [{ id: 1, title: 'Anna Song' }], stateIdx = 0;
            window.addEventListener('pm:appwipe', () => { forgotten = true; stateQueue = []; stateIdx = -1; });
            window.addEventListener('pagehide', () => {
              if (forgotten || window.__pmAppWiped) return;
              localStorage.setItem('pm.browserQueue', JSON.stringify(stateQueue));
              if (stateQueue[stateIdx]) localStorage.setItem('pm.browserAt', '10');
            });
            localStorage.setItem('pm.token', 'anna-tok');
            localStorage.setItem('pm.browserQueue', JSON.stringify(stateQueue));
            localStorage.setItem('pm.browserAt', '10');
            localStorage.setItem('pm.repeat', 'all');
            "#,
        );
        script.push_str(&format!(
            "new Function('window','location','localStorage','sessionStorage', {})(window, location, localStorage, sessionStorage);\n",
            serde_json::to_string(&wipe_js).unwrap()
        ));
        script.push_str(
            r#"
            window.dispatchEvent({ type: 'pagehide' });
            if (localStorage.getItem('pm.browserQueue') !== null || localStorage.getItem('pm.browserAt') !== null || localStorage.getItem('pm.repeat') !== null) {
              throw new Error('pagehide resurrected wiped storage on node_leave');
            }
            // Now test needWipe inside token_sync_script_with before reload
            forgotten = false;
            window.__pmAppWiped = false;
            stateQueue = [{ id: 2, title: 'Old' }];
            stateIdx = 0;
            localStorage.setItem('pm.browserQueue', JSON.stringify(stateQueue));
            localStorage.setItem('pm.browserAt', '20');
            "#,
        );
        script.push_str(&format!(
            "new Function('window','location','localStorage','sessionStorage', {})(window, location, localStorage, sessionStorage);\n",
            serde_json::to_string(&sync_js).unwrap()
        ));
        script.push_str(&format!(
            "if (localStorage.getItem('pm.browserQueue') !== null || localStorage.getItem('pm.browserAt') !== null) throw new Error('reload pagehide resurrected storage on {lan}');\n"
        ));
        let out = std::process::Command::new("node").args(["-e", &script]).output();
        match out {
            Ok(out) => assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr)),
            Err(e) if std::env::var_os("CI").is_none() => eprintln!("not run, no node here: {e}"),
            Err(e) => panic!("node: {e}"),
        }
    }

    #[test]
    fn note_left_origins_captures_tunnel_port_when_via_is_empty() {
        let dir = std::env::temp_dir().join(format!("pm-desktop-tunnel-wipe-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let sync = Arc::new(TokenSync::with_wipe(
            None,
            Vec::new(),
            load_left_origins_checked(&dir.join("left-origins.json")),
            Some(dir.join("left-origins.json")),
        ));
        let mut s = Settings::new("http://192.168.1.20:7788", "tok");
        s.keep_tunnel_port(40123);
        sync.record_leave(&collect_left_origins(Some(&s), Some("http://127.0.0.1:41000")));
        let snap = sync.left_origins_snapshot();
        for o in [
            "http://192.168.1.20:7788",
            "http://127.0.0.1:40123",
            "http://127.0.0.1:41000",
        ] {
            assert!(snap.iter().any(|(x, _)| x == o), "{o} in {snap:?}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
