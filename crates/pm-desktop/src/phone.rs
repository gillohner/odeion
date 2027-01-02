//! Phone mode (Android): the app without a node. After a Pubky Ring sign-in, `pm-offline`'s phone
//! backend runs on `127.0.0.1` and the window shows the web UI the app carries, with the person's
//! own TIDAL and Qobuz, played by the app's own player. The choice is remembered
//! (`phone.json` beside `node.json`), so the app opens in phone mode again until the person
//! connects a node (Settings › Connect to a node).
//!
//! The phone page gets the player's and the downloads' commands like the node's page, plus
//! [`PHONE_COMMANDS`], only for its own origin. The backend's key reaches the page the way a
//! node's token does: in `localStorage`, only on that origin.

use crate::AppState;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};

/// The commands only the phone page may call (besides the player's and the downloads').
pub const PHONE_COMMANDS: &[&str] = &["phone_leave"];

/// Phone mode runs on this platform.
pub const AVAILABLE: bool = cfg!(target_os = "android");

/// The person phone mode runs for.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
pub struct Saved {
    /// Their Pubky (z32).
    pub pubky: String,
}

/// The running backend: whose it is, its origin and key.
struct Running {
    pubky: String,
    origin: String,
    key: String,
    task: tokio::task::JoinHandle<()>,
    /// The backend itself (leaving phone mode ends its sync and its waits).
    phone: std::sync::Weak<pm_offline::phone::Phone>,
}

impl Running {
    /// Phone mode ends here: the server stops, and the backend's own tasks end
    /// (`Phone::close`). Opened again while a step of it still runs, the same backend comes back
    /// (`Phone::open`): never two for one person's folder.
    fn stop(self) {
        self.task.abort();
        if let Some(p) = self.phone.upgrade() {
            p.close();
        }
    }
}

static RUNNING: Mutex<Option<Running>> = Mutex::new(None);

/// The activity paused or resumed: the backend asks for no suggested tags while it is away.
#[cfg(target_os = "android")]
pub fn screen_changed() {
    let running = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
    let Some(p) = running.as_ref().and_then(|r| r.phone.upgrade()) else {
        return;
    };
    if crate::ring_wait::on_screen() {
        // (it may start a task, and the app's event loop runs outside the async runtime)
        tauri::async_runtime::spawn(async move { p.set_on_screen(crate::ring_wait::on_screen()) });
    } else {
        p.set_on_screen(false);
    }
}

/// One open at a time ([`open`]): two at once (a double tap, Ring's answer while the page opens it
/// again) would each start a server, the second rewriting the port the page is kept under, and
/// the first left running where nothing can stop it.
static OPENING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The backend in `slot` when it is `pubky`'s and still serves, else one `start` starts (an old
/// one ends first), one open at a time (`opening`): its origin and the backend.
async fn running_or_started<F, Fut>(
    slot: &Mutex<Option<Running>>,
    opening: &tokio::sync::Mutex<()>,
    pubky: &str,
    start: F,
) -> Result<(String, std::sync::Weak<pm_offline::phone::Phone>, bool), String>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<Running, String>>,
{
    let _one = opening.lock().await;
    {
        let mut r = slot.lock().unwrap_or_else(|e| e.into_inner());
        if r.as_ref()
            .is_some_and(|r| r.pubky != pubky || r.task.is_finished())
        {
            if let Some(old) = r.take() {
                old.stop();
            }
        }
        if let Some(r) = r.as_ref() {
            return Ok((r.origin.clone(), r.phone.clone(), false));
        }
    }
    let new = start().await?;
    let got = (new.origin.clone(), new.phone.clone(), true);
    // (Nothing else starts one meanwhile; were one there, it ends rather than run on unseen)
    if let Some(old) = slot.lock().unwrap_or_else(|e| e.into_inner()).replace(new) {
        old.stop();
    }
    Ok(got)
}

fn saved_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("phone.json"))
}

/// Persisted last-left account (`phone-account.json` beside `phone.json`, using the same `Saved`
/// JSON layout without auto-opening phone mode) so **Connect to my node** and **Use on this
/// phone** survive an app restart.
pub fn load_left_in(config_dir: &std::path::Path) -> Option<String> {
    load_saved(&config_dir.join("phone-account.json")).map(|s| s.pubky)
}

pub fn store_left_in(config_dir: &std::path::Path, pubky: Option<&str>) -> Result<(), String> {
    let cleaned = pubky
        .map(bare)
        .filter(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_alphanumeric()));
    let path = config_dir.join("phone-account.json");
    if cleaned.is_some() && !ensure_readable_or_missing(&path)? {
        return Err("kept phone account file cannot be read".into());
    }
    let saved = cleaned.map(|p| Saved { pubky: p.to_string() });
    store_saved(&path, saved.as_ref())
}

pub fn store_left(app: &AppHandle, pubky: Option<&str>) -> Result<(), String> {
    let Some(dir) = app.path().app_config_dir().ok() else {
        return Ok(());
    };
    store_left_in(&dir, pubky)
}

/// Phone mode's folder for one person (their Pubky): their sign-ins, vault records and Pubky
/// session, apart from anyone else who used phone mode on this device.
fn dir(app: &AppHandle, pubky: &str) -> Result<PathBuf, String> {
    let base = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    person_dir(&base, pubky)
}

/// `<base>/phone/<pubky>`; only a Pubky's own letters and digits make a folder name. Before
/// 2026-12-14 the folder was named `pubky<z32>`: a person who has one keeps it (their sign-ins,
/// vault records and session are there), so a key without the prefix finds it too.
fn person_dir(base: &std::path::Path, pubky: &str) -> Result<PathBuf, String> {
    if pubky.is_empty() || !pubky.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err("not a Pubky".into());
    }
    let z32 = bare(pubky);
    let dir = base.join("phone").join(z32);
    let before = base.join("phone").join(format!("pubky{z32}"));
    Ok(if !dir.exists() && before.is_dir() {
        before
    } else {
        dir
    })
}

/// A Pubky's 52 characters, without the `pubky` prefix the SDK writes before them.
fn bare(pubky: &str) -> &str {
    pubky
        .strip_prefix("pubky")
        .filter(|k| k.len() == 52)
        .unwrap_or(pubky)
}

/// Where one person's TIDAL tracks are cached while they play: the app's cache folder (the
/// system may empty it).
fn cache_dir(app: &AppHandle, pubky: &str) -> Result<PathBuf, String> {
    let base = app.path().app_cache_dir().map_err(|e| e.to_string())?;
    Ok(person_dir(&base, pubky)?.with_file_name(format!("{}-streams", bare(pubky))))
}

pub fn load_saved(path: &std::path::Path) -> Option<Saved> {
    std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .filter(|s: &Saved| !s.pubky.is_empty())
        // Saved before 2026-12-14 with the `pubky` prefix: the plain key, as it is shown
        .map(|mut s| {
            s.pubky = bare(&s.pubky).to_string();
            s
        })
}

fn ensure_readable_or_missing(path: &std::path::Path) -> Result<bool, String> {
    match std::fs::read(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(true),
        Err(e) => {
            tracing::warn!(?path, "cannot read kept phone file: {e}");
            Ok(false)
        }
    }
}

fn store_saved(path: &std::path::Path, s: Option<&Saved>) -> Result<(), String> {
    match s {
        Some(s) => {
            let bytes = serde_json::to_vec(s).map_err(|e| e.to_string())?;
            crate::settings::write_atomic_0600(path, &bytes)
                .map_err(|e| format!("Can't remember phone mode: {e}"))
        }
        None => match std::fs::remove_file(path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        },
    }
}

/// Writes the Pubky session's secret (it works like a password) readable by the app alone.
fn keep_session_secret(dir: &std::path::Path, secret: &str) -> Result<(), String> {
    crate::settings::write_atomic_0600(&dir.join("pubky-session"), secret.as_bytes())
        .map_err(|e| e.to_string())
}

/// Whether phone mode already holds a saved homeserver session for `pubky` on this device.
pub fn has_session_in(base: &std::path::Path, pubky: &str) -> bool {
    person_dir(base, pubky)
        .ok()
        .and_then(|d| std::fs::read_to_string(d.join("pubky-session")).ok())
        .is_some_and(|s| !s.trim().is_empty())
}

pub fn has_session(app: &AppHandle, pubky: &str) -> bool {
    app.path()
        .app_local_data_dir()
        .ok()
        .is_some_and(|base| has_session_in(&base, pubky))
}

/// Read phone mode's kept homeserver session secret for `pubky` without touching its files.
pub fn load_session_secret_in(base: &std::path::Path, pubky: &str) -> Option<String> {
    let d = person_dir(base, pubky).ok()?;
    let secret = std::fs::read_to_string(d.join("pubky-session")).ok()?;
    let trimmed = secret.trim().to_string();
    (!trimmed.is_empty()).then_some(trimmed)
}

pub fn load_session_secret(app: &AppHandle, pubky: &str) -> Option<String> {
    let base = app.path().app_local_data_dir().ok()?;
    load_session_secret_in(&base, pubky)
}

/// The key and account of the phone page at `origin`, if that is the running backend's.
pub fn running_for(origin: &str) -> Option<(String, String)> {
    RUNNING
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .filter(|r| r.origin == origin)
        .map(|r| (r.key.clone(), r.pubky.clone()))
}

/// The phone page's origin while phone mode runs.
pub fn origin() -> Option<String> {
    RUNNING
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .map(|r| r.origin.clone())
}

/// Whether phone mode was chosen on this device (the connect page opens it again).
#[tauri::command]
pub fn phone_saved(app: AppHandle) -> Option<Saved> {
    if !AVAILABLE {
        return None;
    }
    saved_path(&app).and_then(|p| load_saved(&p))
}

/// Whether this build offers phone mode (the connect page then offers it without a node).
#[tauri::command]
pub fn phone_available() -> bool {
    AVAILABLE
}

/// Phone mode on its own: Pubky Ring first (phone mode keeps settings, sign-ins and data on the
/// person's homeserver), then phone mode. The Ring address reaches the page as `ring-url`.
#[tauri::command]
pub async fn phone_ring(app: AppHandle, state: State<'_, AppState>) -> Result<Option<String>, String> {
    if !AVAILABLE {
        return Err("Phone mode is in the Android app".into());
    }
    let stop = crate::ring_wait::Stop::begin(crate::ring_wait::DEADLINE);
    let (hs, session) =
        crate::ring_session(&app, &state, pm_pubky::homeserver::PHONE_CAPABILITIES, &stop).await?;
    drop(hs);
    match keep_session(&app, &session).await {
        Ok(saved) => open(&app, &state, &saved, false).await,
        Err(e) => {
            crate::end_homeserver_session(session);
            Err(e)
        }
    }
}

/// Keeps an approved Pubky session secret for `pubky` without marking phone mode as the next
/// startup screen (`phone.json` is written only when phone mode actually opens).
pub(crate) async fn keep_session_only(
    app: &AppHandle,
    session: &pm_pubky::homeserver::PubkySession,
) -> Result<Saved, String> {
    if !AVAILABLE {
        return Err("Phone mode is in the Android app".into());
    }
    let saved = Saved {
        pubky: session.public_key().z32(),
    };
    if let Some(secret) = pm_pubky::homeserver::export_session_secret(session).await {
        keep_session_secret(&dir(app, &saved.pubky)?, &secret)?;
    }
    Ok(saved)
}

/// Keeps an approved Pubky session as phone mode's own and remembers phone mode: from here the app
/// starts in it, so the session must not be ended any more.
pub async fn keep_session(
    app: &AppHandle,
    session: &pm_pubky::homeserver::PubkySession,
) -> Result<Saved, String> {
    let saved = keep_session_only(app, session).await?;
    let path = saved_path(app).ok_or("no folder for the app's settings")?;
    store_saved(&path, Some(&saved))?;
    tracing::info!("phone mode: signed in with Pubky Ring");
    Ok(saved)
}

/// Opens phone mode for `pubky` using its kept session secret (when already kept on disk)
/// without restarting Pubky Ring.
pub async fn open_account(app: &AppHandle, state: &AppState, pubky: &str) -> Result<Option<String>, String> {
    if !AVAILABLE {
        return Err("Phone mode is in the Android app".into());
    }
    if !has_session(app, pubky) {
        return Err("Sign in with Pubky Ring to use this phone".into());
    }
    let saved = Saved {
        pubky: bare(pubky).to_string(),
    };
    let path = saved_path(app).ok_or("no folder for the app's settings")?;
    store_saved(&path, Some(&saved))?;
    match open(app, state, &saved, false).await {
        Ok(res) => Ok(res),
        Err(e) => {
            let _ = store_saved(&path, None);
            Err(e)
        }
    }
}

/// Where TIDAL is: TIDAL itself, or (Android emulator CI only, feature `phone-mode-fixture`)
/// the runner's stand-in at `ODEION_PHONE_FIXTURE_TIDAL`, with no built-in clients.
fn tidal_conf() -> pm_offline::phone::TidalConf {
    #[cfg(feature = "phone-mode-fixture")]
    {
        let base = env!("ODEION_PHONE_FIXTURE_TIDAL").trim_end_matches('/');
        pm_offline::phone::TidalConf {
            auth_base: base.into(),
            login_base: base.into(),
            v1_base: format!("{base}/v1"),
            browser: None,
            device: None,
        }
    }
    #[cfg(not(feature = "phone-mode-fixture"))]
    Default::default()
}

/// Android emulator CI only (feature `phone-mode-fixture`, tools/android-phone-mode.py): phone
/// mode is chosen and a TIDAL full-tracks session is on the phone before the first start, so the
/// check runs without Pubky Ring or a TIDAL account. Never in releases.
#[cfg(feature = "phone-mode-fixture")]
pub fn seed_fixture(app: &AppHandle) {
    use pm_sources::SessionStore;
    let Some(path) = saved_path(app) else { return };
    if load_saved(&path).is_some() {
        return;
    }
    let fixture = Saved {
        pubky: "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo".into(),
    };
    let seeded = dir(app, &fixture.pubky).and_then(|d| {
        let store = pm_offline::phone::store::FileStore::open(&d).map_err(|e| e.to_string())?;
        let st = pm_sources::tidal::full::ModeState {
            enabled: true,
            quality: "high".into(),
            session: Some(pm_sources::tidal::full::Session {
                access_token: "phone-mode-fixture-token".into(),
                expires_at: pm_sources::now_unix() + 30 * 24 * 3600,
                country: "US".into(),
                ..Default::default()
            }),
            ..Default::default()
        };
        let v = serde_json::to_string(&st).map_err(|e| e.to_string())?;
        store.update(pm_sources::tidal::full::STATE_KEY, &mut |_| Some(v.clone()));
        store_saved(&path, Some(&fixture))
    });
    match seeded {
        Ok(()) => tracing::info!("phone mode fixture: phone mode chosen, a TIDAL session seeded"),
        Err(e) => tracing::warn!("phone mode fixture: {e}"),
    }
}

/// Open phone mode as it was chosen before. `Some`: what the connect page tells the person first
/// (sign-ins set aside: `Phone::set_aside_notice`); phone mode runs, and this again with `seen`
/// (they saw it) shows its page.
#[tauri::command]
pub async fn open_phone(
    app: AppHandle,
    state: State<'_, AppState>,
    seen: Option<bool>,
) -> Result<Option<String>, String> {
    let saved = phone_saved(app.clone()).ok_or("Phone mode isn't set up on this device")?;
    open(&app, &state, &saved, seen.unwrap_or(false)).await
}

/// Starts the backend once and shows its page; or, while it holds sign-ins it couldn't read (set
/// aside: `Phone::set_aside_notice`) that the person hasn't seen yet (`seen`), says so first
/// (`Some`: shown on the connect page, whose Continue opens it again with `seen`).
async fn open(
    app: &AppHandle,
    state: &AppState,
    saved: &Saved,
    seen: bool,
) -> Result<Option<String>, String> {
    #[cfg(target_os = "android")]
    crate::android::tls_ready().await;
    // The running backend is this person's and still serves; else a new one (the old one ends)
    let (origin, phone, started_new) = running_or_started(&RUNNING, &OPENING, &saved.pubky, || async {
        let phone = pm_offline::phone::Phone::open(pm_offline::phone::Config {
            dir: dir(app, &saved.pubky)?,
            cache: cache_dir(app, &saved.pubky)?,
            version: env!("CARGO_PKG_VERSION").into(),
            pubky: Some(saved.pubky.clone()),
            tidal: tidal_conf(),
        })
        .map_err(|e| format!("Phone mode can't start: {e}"))?;
        #[cfg(target_os = "android")]
        {
            phone.set_network_probe(|| {
                let (fingerprint, handle) = crate::android::network_identity();
                pm_offline::phone::NetworkIdentity { fingerprint, handle }
            });
            crate::android::set_network_change_phone(std::sync::Arc::downgrade(&phone));
        }
        #[cfg(feature = "phone-mode-fixture")]
        {
            let fixture_base = env!("ODEION_PHONE_FIXTURE_TIDAL").trim_end_matches('/');
            phone.set_archive_base(fixture_base);
            phone.set_audius_base(fixture_base);
            phone.set_jamendo(fixture_base, "fixture-jamendo");
            phone.set_radio_bases(
                &format!("{fixture_base}/json"),
                &format!("{fixture_base}/somafm/channels.json"),
            );
            phone.set_itunes_base(&format!("{fixture_base}/search"));
        }
        #[cfg(all(
            target_os = "android",
            feature = "phone-youtube",
            any(target_arch = "aarch64", target_arch = "x86_64")
        ))]
        {
            let ov = phone.youtube_override_path();
            let ov = ov.is_file().then_some(ov);
            phone.set_youtube_backend(Some(std::sync::Arc::new(
                crate::youtube_py::YoutubePyBackend::new(app.clone(), phone.test_origins().clone(), ov),
            )));
            #[cfg(feature = "phone-mode-fixture")]
            {
                let fixture_base = env!("ODEION_PHONE_FIXTURE_TIDAL").trim_end_matches('/');
                phone.set_youtube_bases(pm_sources::youtube::SearchBases {
                    music_base: Some(format!("{fixture_base}/yt")),
                    web_base: Some(format!("{fixture_base}/yt")),
                    watch_base: Some(format!("{fixture_base}/yt")),
                    releases_base: Some(format!("{fixture_base}/yt-releases")),
                });
            }
        }
        phone.enable_nexus_notice();
        let key = phone.key().to_string();
        let weak = std::sync::Arc::downgrade(&phone);
        let (addr, task) = pm_offline::phone::serve(phone)
            .await
            .map_err(|e| format!("Phone mode can't start: {e}"))?;
        Ok(Running {
            pubky: saved.pubky.clone(),
            origin: format!("http://127.0.0.1:{}", addr.port()),
            key,
            task,
            phone: weak,
        })
    })
    .await?;
    if started_new {
        state.token_sync.bump();
    }
    // Sign-ins set aside (they couldn't be read): said before its page, until seen
    if let Some(p) = phone.upgrade() {
        if seen {
            if let Err(e) = p.set_aside_seen() {
                tracing::warn!("phone mode: {e}");
            }
        } else if let Some(notice) = p.set_aside_notice() {
            state.store_left_phone(app, Some(saved.pubky.clone()));
            return Ok(Some(notice));
        }
    }
    state.store_left_phone(app, Some(saved.pubky.clone()));
    // The navigation guard and the media controls know the local server by this
    state.set_local_origin(Some(origin.clone()));
    #[cfg(target_os = "android")]
    {
        crate::native::allow_page(app, &origin, crate::native::Page::Phone);
        crate::android::start_player_service(app, "Plays your music on this phone".into(), false);
    }
    let page = url::Url::parse(&format!("{origin}/search")).map_err(|e| e.to_string())?;
    crate::navigate_window(app, state, page)?;
    tracing::info!("phone mode: started");
    Ok(None)
}

/// Settings › Connect to a node: phone mode ends (its sign-ins stay on the phone for next time)
/// and the connect page opens. Only the phone page may ask.
#[tauri::command]
pub fn phone_leave(
    app: AppHandle,
    webview: tauri::Webview,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let here = webview
        .url()
        .map(|u| u.origin().ascii_serialization())
        .unwrap_or_default();
    if origin().as_deref() != Some(here.as_str()) {
        return Err("only the phone page leaves phone mode".into());
    }
    if let Some(p) = saved_path(&app) {
        store_saved(&p, None)?;
    }
    let pubky = RUNNING.lock().unwrap_or_else(|e| e.into_inner()).take().map(|r| {
        let k = r.pubky.clone();
        r.stop();
        k
    });
    if let Err(e) = store_left(&app, pubky.as_deref()) {
        tracing::warn!("could not remember kept phone account: {e}");
    }
    state.set_local_origin(None);
    state.set_left_phone(pubky);
    state.token_sync.bump();
    #[cfg(any(desktop, target_os = "android"))]
    crate::native::leave_page(crate::native::Page::Phone);
    #[cfg(target_os = "android")]
    let _ = crate::native::stop_player();
    crate::navigate_window(&app, &state, crate::connect_page())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_choice_is_remembered_until_the_person_connects_a_node() {
        let dir = std::env::temp_dir().join(format!("pm-phone-saved-{}", std::process::id()));
        let path = dir.join("phone.json");
        assert_eq!(load_saved(&path), None);
        let s = Saved {
            pubky: "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo".into(),
        };
        store_saved(&path, Some(&s)).unwrap();
        assert_eq!(load_saved(&path), Some(s));
        store_saved(&path, None).unwrap();
        assert_eq!(load_saved(&path), None);
        store_saved(&path, None).unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn two_opens_at_once_start_one_server() {
        let slot = Mutex::new(None);
        let opening = tokio::sync::Mutex::new(());
        let started = std::sync::atomic::AtomicUsize::new(0);
        let start = || async {
            let n = started.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            // Opening the backend and its server takes a while
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            Ok(Running {
                pubky: "a".into(),
                origin: format!("http://127.0.0.1:{}", 1000 + n),
                key: "k".into(),
                task: tokio::spawn(std::future::pending()),
                phone: std::sync::Weak::new(),
            })
        };
        let (one, two) = tokio::join!(
            running_or_started(&slot, &opening, "a", start),
            running_or_started(&slot, &opening, "a", start),
        );
        assert_eq!(started.load(std::sync::atomic::Ordering::SeqCst), 1, "one server");
        let (one, two) = (one.unwrap(), two.unwrap());
        assert_eq!(one.0, two.0, "one origin for the page");
        assert!(one.2 ^ two.2, "only the starter reports started_new=true");
        let running = slot.lock().unwrap().take().unwrap();
        assert!(!running.task.is_finished());
        running.stop();
        // Another person's: the one there ends, a new one starts
        let first = running_or_started(&slot, &opening, "a", start).await.unwrap();
        let task_of =
            |slot: &Mutex<Option<Running>>| slot.lock().unwrap().as_ref().unwrap().task.abort_handle();
        let old = task_of(&slot);
        let other = running_or_started(&slot, &opening, "b", start).await.unwrap();
        assert_ne!(first.0, other.0);
        for _ in 0..100 {
            if old.is_finished() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(old.is_finished(), "the old server stopped");
    }

    #[test]
    fn each_person_has_a_folder_of_their_own() {
        let base = std::path::Path::new("/data");
        let a = person_dir(base, "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo").unwrap();
        let b = person_dir(base, "8pinxxgqs41n4aididenw5apqp1urfmzdztr8jt4abrkdn435ewo").unwrap();
        assert_ne!(a, b);
        assert!(a.starts_with("/data/phone"));
        for bad in ["", "..", "a/b", "../x"] {
            assert!(person_dir(base, bad).is_err(), "{bad}");
        }
    }

    /// The plain key names a person's folder now; one who has a folder from before, named with
    /// the `pubky` prefix, keeps it (nothing is moved or lost), and a saved choice from before
    /// reads as the plain key.
    #[test]
    fn a_folder_named_with_the_old_prefix_is_kept() {
        const K: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let base = std::env::temp_dir().join(format!("pm-desktop-phone-prefix-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        assert_eq!(person_dir(&base, K).unwrap(), base.join("phone").join(K));
        assert_eq!(
            person_dir(&base, &format!("pubky{K}")).unwrap(),
            base.join("phone").join(K)
        );
        std::fs::create_dir_all(base.join("phone").join(format!("pubky{K}"))).unwrap();
        assert_eq!(
            person_dir(&base, K).unwrap(),
            base.join("phone").join(format!("pubky{K}"))
        );
        // Once the plain one exists (made by hand, or a later version), it is the one
        std::fs::create_dir_all(base.join("phone").join(K)).unwrap();
        assert_eq!(person_dir(&base, K).unwrap(), base.join("phone").join(K));
        let saved = base.join("phone.json");
        std::fs::write(&saved, format!(r#"{{"pubky":"pubky{K}"}}"#)).unwrap();
        assert_eq!(load_saved(&saved).unwrap().pubky, K);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn the_pubky_session_is_readable_by_the_app_alone() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("pm-phone-secret-{}", std::process::id()));
        keep_session_secret(&dir, "secret").unwrap();
        let mode = std::fs::metadata(dir.join("pubky-session"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o077, 0, "{mode:o}");
        let _ = std::fs::remove_dir_all(dir);
    }
}
