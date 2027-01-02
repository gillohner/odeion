//! Music kept on this device (STEWARD-DOWNLOADS.md), through `pm-offline`: a sync with the node
//! while it is reachable, and the web UI from a local server while it isn't. Each node keeps its
//! own folder (`offline/<node id>/`), and on someone else's node each person their own
//! ([`Settings::downloads_id`]), so one node's or person's plays, hearts and keeps never reach another.

use crate::settings::Settings;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// How often the device syncs while connected.
const SYNC_EVERY: Duration = Duration::from_secs(15 * 60);
/// The downloads' limit until the person sets one.
pub const DEFAULT_LIMIT: u64 = 10_000_000_000;
/// Downloads never leave less than this free on the device.
pub const KEEP_FREE: u64 = 1_000_000_000;

/// The local server, for one node's store.
struct Server {
    node_id: String,
    origin: String,
    task: tokio::task::JoinHandle<()>,
}

/// The running local server's origin and key, for the page it opens (read as the page loads),
/// and which opening of the page it is (raised by every [`Offline::page`], a server used again
/// too: a stop meant for an earlier opening leaves it alone).
type PageKey = Option<(String, String, u64)>;

pub struct Offline {
    /// `offline/` in the app's data folder; each node's store is in a folder under it.
    base: PathBuf,
    /// Every store opened in this run, by node id: the sync loop and the local server share
    /// them, so a node's folder is never open twice (each `Store` holds its own queue lock and
    /// index).
    open: Mutex<HashMap<String, Arc<pm_offline::Store>>>,
    server: tokio::sync::Mutex<Option<Server>>,
    /// The running server's origin and key ([`Offline::key_for`]): the page gets the key as a
    /// node's page gets its token. A new one at every start; never logged.
    page_key: Mutex<PageKey>,
    /// `http://127.0.0.1:<port>` while the local server runs; the navigation guard reads it.
    origin: Arc<Mutex<Option<String>>>,
    /// Raised by every [`Offline::spawn_sync`]: an older loop sees it and stops.
    generation: Arc<AtomicU64>,
    /// One sync at a time, also while a replaced loop finishes its last one.
    syncing: tokio::sync::Mutex<()>,
    /// Where the current (or last) sync stands, for the storage screen.
    /// (with the id of the node it syncs with)
    progress: Arc<Mutex<(String, pm_offline::Progress)>>,
    /// Told when what the device keeps or the sync's progress changed (the page hears it).
    changed: Arc<Mutex<Option<Hook>>>,
}

/// Who hears of changes to the downloads.
type Hook = Arc<dyn Fn() + Send + Sync>;

/// The device's own settings for downloads (`offline/settings.json`).
#[derive(serde::Serialize, serde::Deserialize, Default)]
struct Prefs {
    /// The limit in bytes; `None` for none; missing: [`DEFAULT_LIMIT`].
    #[serde(default = "default_limit")]
    limit: Option<u64>,
}

fn default_limit() -> Option<u64> {
    Some(DEFAULT_LIMIT)
}

/// What the storage screen shows (`downloads_state`).
#[derive(serde::Serialize)]
pub struct DownloadsState {
    #[serde(flatten)]
    pub summary: pm_offline::Summary,
    pub limit: Option<u64>,
    /// What the device keeps for other nodes (it counts against the limit too).
    pub other_bytes: u64,
    pub free: Option<u64>,
    pub keep_free: u64,
    pub progress: pm_offline::Progress,
    /// After Remove download of a song: it stays on the device, kept by its album, a playlist or
    /// the favourites.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub still_kept: Option<bool>,
}

impl Offline {
    /// Offline music in `base`, or `None` when the folder can't be made (offline music is then
    /// off; everything else works).
    pub fn open(base: PathBuf, origin: Arc<Mutex<Option<String>>>) -> Option<Arc<Self>> {
        if let Err(e) = std::fs::create_dir_all(&base) {
            tracing::warn!("offline music is off: {e}");
            return None;
        }
        Some(Arc::new(Self {
            base,
            open: Mutex::default(),
            server: Default::default(),
            page_key: Mutex::default(),
            origin,
            generation: Arc::default(),
            syncing: Default::default(),
            progress: Arc::default(),
            changed: Arc::default(),
        }))
    }

    /// Who hears of changes to the downloads (the page, `pmdesktop:downloads`).
    pub fn on_change(&self, f: impl Fn() + Send + Sync + 'static) {
        *self.changed.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(f));
    }

    fn tell(&self) {
        let f = self.changed.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some(f) = f {
            f();
        }
    }

    fn prefs(&self) -> Prefs {
        std::fs::read(self.base.join("settings.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or(Prefs {
                limit: default_limit(),
            })
    }

    /// The downloads' limit in bytes (`None`: none of their own; the disk's 1 GB still holds).
    pub fn set_limit(&self, limit: Option<u64>) -> Result<(), String> {
        let b = serde_json::to_vec(&Prefs { limit }).map_err(|e| e.to_string())?;
        std::fs::write(self.base.join("settings.json"), b)
            .map_err(|e| format!("Can't save the limit: {e}"))?;
        self.tell();
        Ok(())
    }

    /// What this device keeps from the node with this id, with the limit and the sync's progress.
    pub fn state(&self, node_id: &str) -> DownloadsState {
        let summary = self
            .store(node_id)
            .map(|s| {
                let mut summary = pm_offline::summary(&s.index());
                summary.bytes = pm_offline::sync::download_bytes(s.dir()).unwrap_or(summary.bytes);
                summary
            })
            .unwrap_or_default();
        DownloadsState {
            summary,
            limit: self.prefs().limit,
            other_bytes: self.other_bytes(node_id),
            free: pm_offline::sync::free_bytes(&self.base),
            keep_free: KEEP_FREE,
            still_kept: None,
            // Another node's sync is not this one's
            progress: {
                let p = self.progress.lock().unwrap_or_else(|e| e.into_inner());
                if p.0 == node_id {
                    p.1.clone()
                } else {
                    pm_offline::Progress::default()
                }
            },
        }
    }

    /// Keep `item` on the device (or stop keeping it); the caller syncs next.
    pub fn keep(
        &self,
        node_id: &str,
        item: &pm_offline::KeepItem,
        on: bool,
        label: Option<pm_offline::Label>,
    ) -> Result<(), String> {
        let store = self.store(node_id).ok_or("Downloads are off on this device")?;
        store
            .keep(item, on, label)
            .map_err(|e| format!("Can't save it: {e}"))?;
        self.tell();
        Ok(())
    }

    /// The copy of a library song this device keeps from the node with this id, if any (with
    /// `original_only`, only an original).
    pub fn track_file(&self, node_id: &str, track_id: i64, original_only: bool) -> Option<PathBuf> {
        let (path, format) = self.store(node_id)?.track_copy(track_id)?;
        (!original_only || format == "original")
            .then_some(path)
            .filter(|p| p.is_file())
    }

    /// Whether a song stays on the device when it alone is let go (see
    /// [`pm_offline::kept_otherwise`]).
    pub fn kept_otherwise(&self, node_id: &str, track_id: i64) -> bool {
        self.store(node_id)
            .is_some_and(|s| pm_offline::kept_otherwise(&s.index(), track_id))
    }

    /// Keep nothing: the next sync removes the device's copies (only those).
    pub fn keep_nothing(&self, node_id: &str) -> Result<(), String> {
        let store = self.store(node_id).ok_or("Downloads are off on this device")?;
        store.keep_nothing().map_err(|e| format!("Can't save it: {e}"))?;
        self.tell();
        Ok(())
    }

    /// The store with this id (here and below `node_id` is [`Settings::downloads_id`]: the node's, and
    /// a person's own on someone else's node), opened once. `None` without an id (a node that never
    /// answered) or when it can't be opened.
    fn store(&self, node_id: &str) -> Option<Arc<pm_offline::Store>> {
        if node_id.is_empty() {
            return None;
        }
        let mut open = self.open.lock().ok()?;
        if let Some(s) = open.get(node_id) {
            return Some(s.clone());
        }
        match pm_offline::Store::open(pm_offline::node_dir(&self.base, node_id)) {
            Ok(s) => {
                let s = Arc::new(s);
                open.insert(node_id.to_string(), s.clone());
                Some(s)
            }
            Err(e) => {
                tracing::warn!("offline music for this node is off: {e}");
                None
            }
        }
    }

    /// Whether this device keeps music from the node with this id. Doesn't make its folder.
    pub fn has_downloads(&self, node_id: &str) -> bool {
        !node_id.is_empty()
            && pm_offline::node_dir(&self.base, node_id)
                .join("index.json")
                .is_file()
            && self.store(node_id).is_some_and(|s| !s.index().tracks.is_empty())
    }

    /// Start the local server for this node's store (once; again for another node) and give the
    /// address of its Downloads page.
    pub async fn page(&self, node_id: &str) -> Result<String, String> {
        let store = self
            .store(node_id)
            .ok_or("Nothing is downloaded from this node")?;
        let mut server = self.server.lock().await;
        let reused = server
            .as_ref()
            .is_some_and(|s| s.node_id == node_id && !s.task.is_finished());
        let origin = match server.as_ref() {
            Some(s) if reused => {
                if let Some(pk) = self.page_key.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
                    pk.2 += 1;
                }
                s.origin.clone()
            }
            _ => {
                if let Some(old) = server.take() {
                    old.task.abort();
                }
                let served = pm_offline::server::serve(store)
                    .await
                    .map_err(|e| format!("Can't start offline playback: {e}"))?;
                let origin = format!("http://{}", served.addr);
                let mut pk = self.page_key.lock().unwrap_or_else(|e| e.into_inner());
                let opened = pk.as_ref().map_or(0, |p| p.2) + 1;
                *pk = Some((origin.clone(), served.key, opened));
                drop(pk);
                *server = Some(Server {
                    node_id: node_id.to_string(),
                    origin: origin.clone(),
                    task: served.task,
                });
                origin
            }
        };
        if let Ok(mut cur) = self.origin.lock() {
            *cur = Some(origin.clone());
        }
        Ok(format!("{origin}/downloads"))
    }

    /// The key of the offline page at `origin`, if that is the running local server's.
    pub fn key_for(&self, origin: &str) -> Option<String> {
        self.page_key
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .filter(|(o, ..)| o == origin)
            .map(|(_, k, _)| k.clone())
    }

    /// The running local server's key and which opening of the page it is, if one runs (for
    /// [`Offline::stop_page`]).
    pub fn running(&self) -> Option<(String, u64)> {
        self.page_key
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|(_, k, n)| (k.clone(), *n))
    }

    /// Back on the node (or on the connect page): the local server stops, its key with it, so
    /// nothing else on the device reads the downloads through it meanwhile; only if it is still
    /// the one [`Offline::running`] gave (`key`, opening `opened`): a page opened since (a new
    /// server, or this one again) keeps it. The next [`Offline::page`] starts a new one.
    pub async fn stop_page(&self, (key, opened): (String, u64)) {
        // (Under the server's lock, as `page` sets both)
        let mut server = self.server.lock().await;
        let origin = {
            let mut pk = self.page_key.lock().unwrap_or_else(|e| e.into_inner());
            match pk.as_ref() {
                Some((_, k, n)) if *k == key && *n == opened => pk.take().map(|(o, ..)| o),
                _ => None,
            }
        };
        let Some(origin) = origin else {
            return;
        };
        if let Some(old) = server.take() {
            old.task.abort();
        }
        drop(server);
        if let Ok(mut cur) = self.origin.lock() {
            if cur.as_deref() == Some(origin.as_str()) {
                *cur = None;
            }
        }
        #[cfg(any(desktop, target_os = "android"))]
        crate::native::leave_page(crate::native::Page::Offline);
    }

    /// Completed and partial song bytes for the other nodes on this device.
    fn other_bytes(&self, node_id: &str) -> u64 {
        let mine = pm_offline::node_dir(&self.base, node_id);
        let Ok(dirs) = std::fs::read_dir(&self.base) else {
            return 0;
        };
        dirs.flatten()
            .map(|d| d.path())
            .filter(|p| p.is_dir() && *p != mine)
            .map(|p| pm_offline::sync::download_bytes(&p).unwrap_or(u64::MAX))
            .fold(0, u64::saturating_add)
    }

    /// How a sync of the node with this id runs: the limit, the other nodes' bytes, its progress
    /// for the page, and a stop once a newer sync was asked for (what to keep changed).
    fn options(&self, node_id: &str, generation: u64) -> pm_offline::SyncOptions {
        let (progress, changed) = (self.progress.clone(), self.changed.clone());
        let node = node_id.to_string();
        let current = self.generation.clone();
        pm_offline::SyncOptions {
            cap_bytes: self.prefs().limit,
            keep_free: KEEP_FREE,
            other_bytes: self.other_bytes(node_id),
            stop: Some(pm_offline::StopCheck(Arc::new(move || {
                current.load(Ordering::SeqCst) != generation
            }))),
            progress: Some(pm_offline::ProgressSink(Arc::new(move |p| {
                *progress.lock().unwrap_or_else(|e| e.into_inner()) = (node.clone(), p.clone());
                let f = changed.lock().unwrap_or_else(|e| e.into_inner()).clone();
                if let Some(f) = f {
                    f();
                }
            }))),
            ..Self::device()
        }
    }

    fn device() -> pm_offline::SyncOptions {
        let (name, kind) = match std::env::consts::OS {
            "android" => ("This phone", "android"),
            "ios" => ("This phone", "ios"),
            _ => ("This computer", "desktop"),
        };
        pm_offline::SyncOptions {
            name: name.into(),
            kind: kind.into(),
            ..Default::default()
        }
    }

    /// Sync now and then every [`SYNC_EVERY`], with the settings `current` gives at each round
    /// (the node's address, the tunnel's port and the token may change between rounds). A newer
    /// call replaces this loop; it stops when there is no node any more.
    pub fn spawn_sync(self: &Arc<Self>, current: impl Fn() -> Option<Settings> + Send + 'static) {
        let mine = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let me = self.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                {
                    let _one = me.syncing.lock().await;
                    if me.generation.load(Ordering::SeqCst) != mine {
                        break;
                    }
                    let Some(s) = current() else { break };
                    me.sync_once(&s, mine).await;
                }
                tokio::time::sleep(SYNC_EVERY).await;
                if me.generation.load(Ordering::SeqCst) != mine {
                    break;
                }
            }
        });
    }

    async fn sync_once(&self, s: &Settings, generation: u64) {
        let node_id = s.downloads_id();
        let Some(store) = self.store(&node_id) else {
            tracing::info!("offline: no sync without the node's id");
            return;
        };
        match pm_offline::Node::new(s.base(), &s.token) {
            Ok(node) => match pm_offline::sync(&store, &node, &self.options(&node_id, generation)).await {
                Ok(r) => tracing::info!(
                    downloaded = r.downloaded.len(),
                    removed = r.removed.len(),
                    sent = r.sent,
                    failed = r.failed.len(),
                    full = r.full.as_deref().unwrap_or(""),
                    "offline: synced"
                ),
                Err(e) => tracing::info!("offline: sync stopped: {e}"),
            },
            Err(e) => tracing::warn!("offline: {e}"),
        }
    }
}

/// The node in use and this device's downloads from it.
fn offline_of(state: &crate::AppState) -> Result<(Arc<Offline>, String), String> {
    let o = state.offline.clone().ok_or("Downloads are off on this device")?;
    let node_id = state.current().map(|s| s.downloads_id()).unwrap_or_default();
    if node_id.is_empty() {
        return Err("Connect to your node first".into());
    }
    Ok((o, node_id))
}

/// Sync now (a new loop; the running one ends after its round).
fn sync_now(app: &tauri::AppHandle, o: &Arc<Offline>) {
    use tauri::Manager;
    let app = app.clone();
    o.spawn_sync(move || app.state::<crate::AppState>().current());
}

/// Run file work off the app's main thread.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

/// The storage screen: what this device keeps from the node in use, the limit, the sync.
#[tauri::command]
pub async fn downloads_state(
    webview: tauri::Webview,
    state: tauri::State<'_, crate::AppState>,
) -> Result<DownloadsState, String> {
    crate::native::check_page(&webview)?;
    let (o, node_id) = offline_of(&state)?;
    blocking(move || Ok(o.state(&node_id))).await
}

/// Download (`on`) a song, a library album or a playlist to this device, or remove its download;
/// `title`, `sub` and `songs` (an album's count) name it on the storage screen until its songs
/// arrive. A sync starts now (a running one stops before its next song).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn downloads_keep(
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
    kind: String,
    id: String,
    on: bool,
    title: Option<String>,
    sub: Option<String>,
    songs: Option<u32>,
) -> Result<DownloadsState, String> {
    crate::native::check_page(&webview)?;
    let (o, node_id) = offline_of(&state)?;
    let item =
        pm_offline::KeepItem::parse(&kind, &id).ok_or("Only songs, albums and playlists of your library")?;
    let label = title.map(|t| pm_offline::Label {
        title: t.chars().take(200).collect(),
        sub: sub.unwrap_or_default().chars().take(200).collect(),
        songs,
    });
    let o2 = o.clone();
    let st = blocking(move || {
        o2.keep(&node_id, &item, on, label)?;
        let mut st = o2.state(&node_id);
        if let (false, pm_offline::KeepItem::Track(id)) = (on, &item) {
            st.still_kept = Some(o2.kept_otherwise(&node_id, *id));
        }
        Ok(st)
    })
    .await?;
    sync_now(&app, &o);
    Ok(st)
}

#[tauri::command]
pub async fn downloads_remove_all(
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
) -> Result<DownloadsState, String> {
    crate::native::check_page(&webview)?;
    let (o, node_id) = offline_of(&state)?;
    let o2 = o.clone();
    let st = blocking(move || {
        o2.keep_nothing(&node_id)?;
        Ok(o2.state(&node_id))
    })
    .await?;
    sync_now(&app, &o);
    Ok(st)
}

#[tauri::command]
pub async fn downloads_limit(
    webview: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
    bytes: Option<u64>,
) -> Result<DownloadsState, String> {
    crate::native::check_page(&webview)?;
    let (o, node_id) = offline_of(&state)?;
    let o2 = o.clone();
    let st = blocking(move || {
        o2.set_limit(bytes.map(|b| b.max(100_000_000)))?;
        Ok(o2.state(&node_id))
    })
    .await?;
    sync_now(&app, &o);
    Ok(st)
}

/// The page hears the downloads changed (`pmdesktop:downloads`, with the storage screen's state),
/// built on a blocking thread (it reads the stores and the disk).
pub fn push_state(app: &tauri::AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || push_state_now(&app));
}

fn push_state_now(app: &tauri::AppHandle) {
    use tauri::Manager;
    // One at a time, read and sent in the same order: a later state never arrives first
    static ORDER: Mutex<()> = Mutex::new(());
    let _one = ORDER.lock().unwrap_or_else(|e| e.into_inner());
    let state = app.state::<crate::AppState>();
    let Ok((o, node_id)) = offline_of(&state) else {
        return;
    };
    let st = o.state(&node_id);
    if let Some(w) = app.get_webview_window(crate::MAIN) {
        let _ = w.eval(format!(
            "window.dispatchEvent(new CustomEvent('pmdesktop:downloads',{{detail:{}}}));",
            serde_json::to_string(&st).unwrap_or_else(|_| "null".into())
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_limit_is_ten_gb_until_set_and_kept_across_runs() {
        let dir = tempfile_dir();
        let o = Offline::open(dir.clone(), Arc::default()).unwrap();
        assert_eq!(o.prefs().limit, Some(DEFAULT_LIMIT));
        o.set_limit(Some(5_000_000_000)).unwrap();
        let again = Offline::open(dir.clone(), Arc::default()).unwrap();
        assert_eq!(again.prefs().limit, Some(5_000_000_000));
        again.set_limit(None).unwrap();
        assert_eq!(again.prefs().limit, None);
        let opts = again.options("node-1", 0);
        assert_eq!((opts.cap_bytes, opts.keep_free), (None, KEEP_FREE));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// While the node answers only an original stands in for its stream; offline any copy plays.
    #[test]
    fn only_an_original_stands_in_while_connected() {
        let dir = tempfile_dir();
        let o = Offline::open(dir.clone(), Arc::default()).unwrap();
        let store = o.store("node-1").unwrap();
        for (id, format) in [(1, "original"), (2, "aac")] {
            let file = format!("{id}.{}", if format == "aac" { "m4a" } else { "flac" });
            std::fs::write(store.dir().join("files").join(&file), b"x").unwrap();
            store
                .update(|ix| {
                    ix.tracks.insert(
                        id,
                        pm_offline::KeptTrack {
                            track: serde_json::json!({"id": id}),
                            file,
                            bytes: 1,
                            format: format.into(),
                        },
                    )
                })
                .unwrap();
        }
        assert!(o.track_file("node-1", 1, true).is_some());
        assert!(o.track_file("node-1", 1, false).is_some());
        assert!(
            o.track_file("node-1", 2, true).is_none(),
            "a smaller copy doesn't stand in"
        );
        assert!(o.track_file("node-1", 2, false).is_some(), "offline it plays");
        assert!(o.track_file("node-1", 3, false).is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn keeping_shows_on_the_storage_screen_and_tells_the_page() {
        let dir = tempfile_dir();
        let o = Offline::open(dir.clone(), Arc::default()).unwrap();
        let told = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let t2 = told.clone();
        o.on_change(move || {
            t2.fetch_add(1, Ordering::SeqCst);
        });
        let label = pm_offline::Label {
            title: "Journey".into(),
            sub: "Sefa".into(),
            songs: Some(9),
        };
        o.keep("node-1", &pm_offline::KeepItem::Album(7), true, Some(label))
            .unwrap();
        let st = o.state("node-1");
        assert!(st.summary.album_ids.is_empty(), "nothing here yet");
        assert_eq!(
            (st.summary.items[0].title.as_str(), st.summary.items[0].songs),
            ("Journey", 9)
        );
        assert_eq!(st.limit, Some(DEFAULT_LIMIT));
        o.keep_nothing("node-1").unwrap();
        assert!(o.state("node-1").summary.items.is_empty());
        assert_eq!(told.load(Ordering::SeqCst), 2);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn partial_songs_count_in_storage_and_the_other_nodes_budget() {
        let dir = tempfile_dir();
        let o = Offline::open(dir.clone(), Arc::default()).unwrap();
        let mine = o.store("node-1").unwrap();
        let other = o.store("node-2").unwrap();
        std::fs::write(mine.dir().join("files/1.flac.part"), [0u8; 200]).unwrap();
        std::fs::write(other.dir().join("files/2.flac.part"), [0u8; 500]).unwrap();
        std::fs::write(other.dir().join("files/2.flac.etag"), "etag").unwrap();
        let st = o.state("node-1");
        assert_eq!((st.summary.bytes, st.other_bytes), (200, 500));
        assert_eq!(o.options("node-1", 0).other_bytes, 500);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A folder of its own for one test.
    /// The offline page's server has its own key, handed only for its origin; back on the node
    /// it stops (a server started since keeps running).
    #[tokio::test]
    async fn the_offline_page_has_its_key_and_its_server_stops() {
        let dir = tempfile_dir();
        let origin: Arc<Mutex<Option<String>>> = Arc::default();
        let o = Offline::open(dir.clone(), origin.clone()).unwrap();
        assert!(o.running().is_none());
        let page = url::Url::parse(&o.page("node-1").await.unwrap()).unwrap();
        let here = page.origin().ascii_serialization();
        let (key, opened) = o.running().expect("a server runs");
        assert_eq!(key.len(), 64);
        assert_eq!(o.key_for(&here).as_deref(), Some(key.as_str()));
        assert_eq!(o.key_for("http://127.0.0.1:1"), None, "only for its own origin");
        assert_eq!(origin.lock().unwrap().as_deref(), Some(here.as_str()));
        let info = format!("{here}/v1/info");
        let get = |auth: Option<String>| {
            let info = info.clone();
            async move {
                let mut r = reqwest::Client::new().get(&info);
                if let Some(k) = auth {
                    r = r.bearer_auth(k);
                }
                r.send().await.map(|r| r.status().as_u16())
            }
        };
        assert_eq!(get(None).await.unwrap(), 401);
        assert_eq!(get(Some(key.clone())).await.unwrap(), 200);
        // A stop for another server leaves this one alone, and so does one for an earlier opening
        // of this page (it was opened again since)
        o.stop_page(("not-this-one".into(), opened)).await;
        o.page("node-1").await.unwrap();
        let again = o.running().unwrap();
        assert_eq!(again.0, key, "the same server, used again");
        o.stop_page((key.clone(), opened)).await;
        assert_eq!(o.running(), Some(again.clone()), "still running");
        assert_eq!(get(Some(key.clone())).await.unwrap(), 200);
        o.stop_page(again).await;
        assert!(o.running().is_none() && o.key_for(&here).is_none());
        assert!(
            origin.lock().unwrap().is_none(),
            "the navigation guard forgets it"
        );
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        assert!(get(Some(key.clone())).await.is_err(), "the server is gone");
        // Opened again: a new key
        o.page("node-1").await.unwrap();
        assert_ne!(o.running().unwrap().0, key);
        let _ = std::fs::remove_dir_all(dir);
    }

    fn tempfile_dir() -> PathBuf {
        static N: AtomicU64 = AtomicU64::new(0);
        std::env::temp_dir().join(format!(
            "pm-desktop-offline-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::SeqCst)
        ))
    }
}
