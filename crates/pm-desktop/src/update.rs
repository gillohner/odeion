//! App updates. A release build checks the feed of the channel it was built for
//! (`ODEION_UPDATE_CHANNEL`, or its pre-Odeion name `PM_UPDATE_CHANNEL`, at build time: `edge`
//! for builds of main, `latest` for tagged releases) at start. When a newer version is there
//! it asks; on yes it installs. Local builds have no channel and never check.
//!
//! Desktops use the Tauri updater: the feed (`latest.json`, written by the release workflow) lists
//! a signed bundle per platform; the app installs only bundles signed with the
//! project's key, and only for the version the signature names
//! (`tauri.{linux,macos,windows}.conf.json`, `plugins.updater`: kept out of
//! the shared config, which Android builds read too), then restarts. Linux updates
//! itself only as an AppImage: a .deb is the package manager's to update.
//!
//! Android (the Tauri updater has no Android support) reads the same feed's `android` entry
//! (`update_apk`): a higher versionCode is offered, the APK is downloaded to the app's cache,
//! checked against the feed's SHA-256 and handed to Android's installer (`android::Updater`),
//! which asks the user to confirm and installs only over an app signed with the same key.
//! Builds without the installer part (the .aab, for stores) never check. When it checks by itself
//! and when it asks: `update_flow`.
//!
//! Settings › This device shows how that goes and has a button, through three commands
//! ([`update_state`], [`update_check`], [`update_install`]) and the `pmdesktop:update` event. The
//! page can come from a node far away, so the commands take nothing from it: which feed, which
//! file and which SHA-256 are the app's own to know, and `update_flow` limits how often a page may
//! ask. An install also needs a press the app's own window saw.

use crate::update_flow::Status;
use tauri::AppHandle;
#[cfg(desktop)]
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
#[cfg(desktop)]
use tauri_plugin_updater::UpdaterExt;

// compat: pre-Odeion repository name: installed apps read this feed, so it stays where it is
const RELEASES: &str = "https://github.com/gillohner/pubky-music-node/releases";

/// The update dialog's title.
const TITLE: &str = "Update Odeion";

/// The update dialog's question.
#[cfg_attr(not(desktop), allow(dead_code))]
fn question(new: &str, current: &str) -> String {
    format!("Odeion {new} is available (this is {current}).\n\nInstall it now? The app restarts.")
}

/// The question on Android, where the system asks once more and the app does not restart itself.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn question_apk(new: &str, current: &str) -> String {
    format!("Odeion {new} is available (this is {current}).\n\nInstall it now?")
}

/// The channel this build follows, if any.
pub fn channel() -> Option<&'static str> {
    pm_model::brand::build_env(
        option_env!("ODEION_UPDATE_CHANNEL"),
        option_env!("PM_UPDATE_CHANNEL"),
    )
    .filter(|c| !c.is_empty())
}

/// Where a channel's feed is. `latest` is GitHub's latest release, never a pre-release.
pub fn feed(channel: &str) -> String {
    match channel {
        "edge" => format!("{RELEASES}/download/edge/latest.json"),
        _ => format!("{RELEASES}/latest/download/latest.json"),
    }
}

/// The feed a build with this channel checks; `None` for a local build (no channel).
/// CI's update test (feature `update-feed-fixture`, never in releases) names its own feed.
pub fn feed_for(channel: Option<&str>) -> Option<String> {
    let channel = channel?;
    #[cfg(feature = "update-feed-fixture")]
    if let Some(f) = option_env!("ODEION_UPDATE_FEED") {
        return Some(f.to_string());
    }
    Some(feed(channel))
}

/// Check once in the background; ask before installing anything.
#[cfg(desktop)]
pub fn spawn(app: &AppHandle) {
    let Some(channel) = channel() else {
        tracing::info!("updates: off (a local build)");
        return;
    };
    #[cfg(target_os = "linux")]
    if std::env::var_os("APPIMAGE").is_none() {
        tracing::info!("updates: through the package manager (not an AppImage)");
        return;
    }
    let Some(url) = feed_for(Some(channel)) else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = check(&app, channel, &url).await {
            tracing::warn!(channel, "update check failed: {e}");
        }
    });
}

#[cfg(desktop)]
async fn check(app: &AppHandle, channel: &str, url: &str) -> anyhow::Result<()> {
    let updater = app.updater_builder().endpoints(vec![url.parse()?])?.build()?;
    let Some(update) = updater.check().await? else {
        tracing::info!(channel, "updates: this is the newest version");
        return Ok(());
    };
    tracing::info!(channel, version = %update.version, "updates: a newer version is available");
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .message(question(
            &update.version.to_string(),
            &update.current_version.to_string(),
        ))
        .title(TITLE)
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Install and restart".into(),
            "Later".into(),
        ))
        .show(move |yes| {
            let _ = tx.send(yes);
        });
    if !rx.await.unwrap_or(false) {
        tracing::info!("updates: later");
        return Ok(());
    }
    update.download_and_install(|_, _| {}, || {}).await?;
    tracing::info!(version = %update.version, "updates: installed; restarting");
    app.restart();
}

/// Check in the background (Android); ask before installing anything. [`back`] checks again.
#[cfg(target_os = "android")]
pub use apk::{back, spawn};

/// Whether this build has the button in Settings (`window.pmDesktop.updates`). Desktops have none:
/// they ask at start, and a node's page may call nothing in the desktop app.
pub fn button() -> bool {
    cfg!(target_os = "android") && channel().is_some()
}

/// CI's update test (feature `update-feed-fixture`, never in releases; tools/android-update-probe.py):
/// what a hostile node's page would do. It asks for the install every 2 s without a press, also once
/// a download has failed, and stops after 5 answers to that, before the test presses the real button.
#[cfg(all(target_os = "android", feature = "update-feed-fixture"))]
pub const HOSTILE_PAGE_JS: &str = "(function(){if(window!==window.top)return;var n=0,t=setInterval(function(){var i=window.__TAURI_INTERNALS__;if(!i||!i.invoke)return;i.invoke('update_state').then(function(s){if(s.state==='nodownload'&&++n>5){clearInterval(t);return;}return i.invoke('update_install');}).catch(function(){});},2000);})();";

#[cfg(not(target_os = "android"))]
const NOT_HERE: &str = "this app has no update button";

/// How the update is going, for Settings.
#[tauri::command]
pub fn update_state(webview: tauri::Webview) -> Result<Status, String> {
    crate::native::check_page(&webview)?;
    #[cfg(target_os = "android")]
    return Ok(apk::state());
    #[cfg(not(target_os = "android"))]
    Ok(Status::Off)
}

/// Check now. The answer comes as `pmdesktop:update`.
#[tauri::command]
#[allow(unused_variables)]
pub fn update_check(app: AppHandle, webview: tauri::Webview) -> Result<Status, String> {
    crate::native::check_page(&webview)?;
    #[cfg(target_os = "android")]
    return Ok(apk::check_now(&app));
    #[cfg(not(target_os = "android"))]
    Err(NOT_HERE.into())
}

/// Download and install the version the app found. Android asks the person to confirm.
#[tauri::command]
#[allow(unused_variables)]
pub async fn update_install(app: AppHandle, webview: tauri::Webview) -> Result<Status, String> {
    crate::native::check_page(&webview)?;
    #[cfg(target_os = "android")]
    return Ok(apk::install_now(&app, page_origin(&webview)).await);
    #[cfg(not(target_os = "android"))]
    Err(NOT_HERE.into())
}

#[cfg(target_os = "android")]
fn page_origin(webview: &tauri::Webview) -> Option<String> {
    webview
        .url()
        .ok()
        .map(|u| u.origin().ascii_serialization())
        .filter(|o| o != "null")
}

#[cfg(any(target_os = "android", test))]
type OfferSummary = Option<(String, u64, u64)>;

#[cfg(any(target_os = "android", test))]
fn offer_changed(
    last: &std::sync::Mutex<Option<OfferSummary>>,
    installed: u64,
    version: Option<(&str, u64)>,
) -> bool {
    let summary = version.map(|(v, code)| (v.to_string(), code, installed));
    let mut prev = last.lock().unwrap_or_else(|e| e.into_inner());
    let diff = prev.as_ref() != Some(&summary);
    if diff {
        *prev = Some(summary);
    }
    diff
}

#[cfg(any(target_os = "android", test))]
async fn wait_while(
    mut active: impl FnMut() -> bool,
    step: std::time::Duration,
    limit: std::time::Duration,
) -> bool {
    let deadline = tokio::time::Instant::now() + limit;
    while active() {
        if tokio::time::Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(step).await;
    }
    true
}

#[cfg(any(target_os = "android", test))]
async fn prepare_question_for_ring(
    flow: &std::sync::Mutex<crate::update_flow::Flow>,
    mut now_fn: impl FnMut() -> u64,
    version_code: u64,
    mut ring_active: impl FnMut() -> bool,
    step_dur: std::time::Duration,
    limit: std::time::Duration,
) -> bool {
    if !ring_active() {
        return true;
    }
    flow.lock().unwrap_or_else(|e| e.into_inner()).pause_ask();
    if !wait_while(&mut ring_active, step_dur, limit).await {
        flow.lock().unwrap_or_else(|e| e.into_inner()).cancel_paused_ask();
        return false;
    }
    let now = now_fn();
    let resumed = flow
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .resume_ask(now, version_code);
    if !resumed {
        return false;
    }
    if ring_active() {
        flow.lock().unwrap_or_else(|e| e.into_inner()).answered(
            now,
            version_code,
            crate::update_flow::Answer::NotShown,
        );
        return false;
    }
    true
}

#[cfg(any(target_os = "android", test))]
async fn hold_install_for_ring(
    flow: &std::sync::Mutex<crate::update_flow::Flow>,
    mut now_fn: impl FnMut() -> u64,
    version: &str,
    after: crate::update_flow::AfterRing,
    mut ring_active: impl FnMut() -> bool,
    (step_dur, limit): (std::time::Duration, std::time::Duration),
    on_hold: impl FnOnce(&crate::update_flow::Status),
) -> bool {
    if ring_active() {
        let held = {
            let mut g = flow.lock().unwrap_or_else(|e| e.into_inner());
            g.begin_ring_hold(version);
            g.status(now_fn())
        };
        on_hold(&held);
        if !wait_while(&mut ring_active, step_dur, limit).await {
            let now = now_fn();
            flow.lock()
                .unwrap_or_else(|e| e.into_inner())
                .timeout_ring_hold(now, version);
            return false;
        }
        flow.lock()
            .unwrap_or_else(|e| e.into_inner())
            .finish_ring_hold(after, version)
    } else {
        flow.lock()
            .unwrap_or_else(|e| e.into_inner())
            .enter_install_prompt(after, version)
    }
}

#[cfg(target_os = "android")]
mod apk {
    use crate::android::Updater;
    use crate::update_apk::{self, Offer, MAX_APK, MAX_FEED};
    use crate::update_flow::{event_script, AfterRing, Answer, Flow, Later, Next, Status};
    use anyhow::Context;
    use std::io::Write;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tauri::{AppHandle, Manager};

    /// Plain http only for CI's fixture feed.
    const ALLOW_HTTP: bool = cfg!(feature = "update-feed-fixture");
    /// The longest one check takes, whatever hangs.
    const CHECK_LIMIT: Duration = Duration::from_secs(60);

    static FLOW: Mutex<Flow> = Mutex::new(Flow::new());

    fn now() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs())
    }

    pub fn state() -> Status {
        FLOW.lock().unwrap_or_else(|e| e.into_inner()).status(now())
    }

    /// One step of the update; the page hears when it changed something.
    fn step<T>(app: &AppHandle, f: impl FnOnce(&mut Flow) -> T) -> T {
        let (out, changed) = {
            let mut flow = FLOW.lock().unwrap_or_else(|e| e.into_inner());
            let was = flow.status(now());
            let out = f(&mut flow);
            let is = flow.status(now());
            (out, (is != was).then_some(is))
        };
        if let (Some(st), Some(w)) = (changed, app.get_webview_window(crate::MAIN)) {
            let _ = w.eval(event_script(&st));
        }
        out
    }

    /// Where *Later* is kept.
    fn later_path(app: &AppHandle) -> Option<PathBuf> {
        app.path().app_config_dir().ok().map(|d| d.join("update.json"))
    }

    fn keep_later(app: &AppHandle, later: &Later) {
        let kept = later_path(app)
            .ok_or_else(|| anyhow::anyhow!("no folder"))
            .and_then(|p| {
                if let Some(d) = p.parent() {
                    std::fs::create_dir_all(d)?;
                }
                Ok(std::fs::write(p, serde_json::to_vec(later)?)?)
            });
        if let Err(e) = kept {
            tracing::warn!("updates: Later is not remembered: {e}");
        }
    }

    /// At start.
    pub fn spawn(app: &AppHandle) {
        if super::channel().is_none() {
            tracing::info!("updates: off (a local build)");
            step(app, Flow::off);
            return;
        }
        let later = later_path(app)
            .and_then(|p| std::fs::read(p).ok())
            .and_then(|b| serde_json::from_slice(&b).ok());
        step(app, |f| f.remember(later));
        back(app);
    }

    /// On the screen again: look for a new version when the last answer is old.
    pub fn back(app: &AppHandle) {
        if step(app, |f| f.begin_by_itself(now())) {
            spawn_check(app);
        }
    }

    pub fn check_now(app: &AppHandle) -> Status {
        match step(app, |f| f.page_check(now())) {
            Ok(true) => spawn_check(app),
            Ok(false) => {}
            Err(instead) => return instead,
        }
        state()
    }

    pub async fn install_now(app: &AppHandle, origin: Option<String>) -> Status {
        let Some(phone) = Updater::get(app).await else {
            return state();
        };
        let pressed = phone.take_press().await;
        match step(app, |f| f.page_install_for(now(), pressed, origin.as_deref())) {
            Ok(version) => {
                tracing::info!(%version, "updates: install asked for in Settings");
                let app = app.clone();
                tauri::async_runtime::spawn(async move { page_install(app, phone, version).await });
                state()
            }
            Err(instead) => {
                // (only for CI's check: a page could fill the log with it)
                #[cfg(feature = "update-feed-fixture")]
                tracing::info!(pressed, "updates: a page's install is not begun: {instead:?}");
                instead
            }
        }
    }

    fn emit(app: &AppHandle, st: &Status) {
        if let Some(w) = app.get_webview_window(crate::MAIN) {
            let _ = w.eval(event_script(st));
        }
    }

    async fn wait_ring_for_question(app: &AppHandle, version_code: u64) -> bool {
        let was = state();
        let ok = super::prepare_question_for_ring(
            &FLOW,
            now,
            version_code,
            || crate::ring_wait::return_key().is_some(),
            Duration::from_millis(500),
            crate::ring_wait::DEADLINE + Duration::from_secs(30),
        )
        .await;
        let is = state();
        if is != was {
            emit(app, &is);
        }
        ok
    }

    async fn wait_ring_for_install(app: &AppHandle, version: &str, after: AfterRing) -> bool {
        let mut last = state();
        let ok = super::hold_install_for_ring(
            &FLOW,
            now,
            version,
            after,
            || crate::ring_wait::return_key().is_some(),
            (
                Duration::from_millis(500),
                crate::ring_wait::DEADLINE + Duration::from_secs(30),
            ),
            |st| {
                if *st != last {
                    last = st.clone();
                    emit(app, st);
                }
            },
        )
        .await;
        let is = state();
        if is != last {
            emit(app, &is);
        }
        ok
    }

    /// An install from Settings, begun. Android's "Install unknown apps" comes before the download
    /// here: a page must not cost a whole download for each time the person says no to it.
    async fn page_install(app: AppHandle, phone: Arc<Updater>, version: String) {
        if !phone.may_install().await {
            if !wait_ring_for_install(&app, &version, AfterRing::Allowing).await {
                return;
            }
            if !phone.allow().await {
                tracing::info!("updates: not downloaded: installing apps is not allowed");
                let why = "installing apps from Odeion is not allowed";
                return step(&app, |f| f.handed(now(), &version, Some(why.into())));
            }
            step(&app, |f| f.allowed(&version));
        }
        install(app, version, false).await;
    }

    /// The check that has begun, and the question when it is one to ask.
    fn spawn_check(app: &AppHandle) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let found = match read(&app).await {
                Ok(found) => found,
                Err(e) => {
                    tracing::warn!("update check failed: {e:#}");
                    return step(&app, Flow::check_failed);
                }
            };
            let newer = found.offer.as_ref().map(|o| (o.version_code, o.version.as_str()));
            let ask = step(&app, |f| f.checked(now(), newer));
            if let (true, Some(offer)) = (ask, found.offer) {
                question(app, found.phone, offer).await;
            }
        });
    }

    /// What the feed has for this phone.
    struct Found {
        phone: Arc<Updater>,
        client: reqwest::Client,
        offer: Option<Offer>,
    }

    /// Read the feed. Always ends: after [`CHECK_LIMIT`], and in a task of its own, so that a panic
    /// in it (a TLS handshake's) is a failed check.
    async fn read(app: &AppHandle) -> anyhow::Result<Found> {
        let app = app.clone();
        let task = tauri::async_runtime::spawn(async move {
            tokio::time::timeout(CHECK_LIMIT, read_feed(&app))
                .await
                .map_err(|_| anyhow::anyhow!("no answer in {} s", CHECK_LIMIT.as_secs()))?
        });
        task.await.map_err(|e| anyhow::anyhow!("{e}"))?
    }

    async fn read_feed(app: &AppHandle) -> anyhow::Result<Found> {
        let url = super::feed_for(super::channel()).context("a local build has no feed")?;
        // The feed is fetched over TLS, whose verifier is set up on the UI thread: without it a
        // handshake panics, so no check then (it only costs Ring sign-in otherwise).
        crate::android::tls_ready().await;
        if !crate::android::tls_ok() {
            anyhow::bail!("the TLS verifier is not ready");
        }
        // An APK from an earlier update (installed or not) is not needed any more: Android has its
        // own copy of one it was handed.
        let _ = std::fs::remove_dir_all(folder(app)?);
        let phone = Updater::get(app).await.context("no installer in this build")?;
        let installed = phone.installed_version_code().await?;
        #[cfg(feature = "update-feed-fixture")]
        probe_marker(app, installed);
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(60))
            .build()?;
        let feed = read_capped(
            client.get(url).timeout(Duration::from_secs(30)).send().await?,
            MAX_FEED,
        )
        .await?;
        let arm64 = cfg!(target_arch = "aarch64");
        let offer = update_apk::offer(&feed, installed, arm64, ALLOW_HTTP)?;
        static LAST_OFFER: Mutex<Option<super::OfferSummary>> = Mutex::new(None);
        if super::offer_changed(
            &LAST_OFFER,
            installed,
            offer.as_ref().map(|o| (o.version.as_str(), o.version_code)),
        ) {
            match &offer {
                Some(o) => {
                    tracing::info!(version = %o.version, code = o.version_code, installed, "updates: a newer version is available")
                }
                None => tracing::info!(installed, "updates: this is the newest version"),
            }
        }
        Ok(Found { phone, client, offer })
    }

    /// Where a download is kept until Android has it.
    fn folder(app: &AppHandle) -> anyhow::Result<PathBuf> {
        Ok(app.path().app_cache_dir()?.join("updates"))
    }

    /// The dialog of a check the app made by itself.
    async fn question(app: AppHandle, phone: Arc<Updater>, offer: Offer) {
        if !wait_ring_for_question(&app, offer.version_code).await {
            return;
        }
        let current = app.package_info().version.to_string();
        let text = super::question_apk(&offer.version, &current);
        let answer = phone
            .ask(super::TITLE, &text, "Install", "Later")
            .await
            .unwrap_or_else(|e| {
                tracing::warn!("updates: no question ({e})");
                Answer::NotShown
            });
        match step(&app, |f| f.answered(now(), offer.version_code, answer)) {
            Next::Nothing => tracing::info!("updates: the question was not shown; asked again later"),
            Next::Keep(later) => {
                tracing::info!("updates: later");
                keep_later(&app, &later);
            }
            Next::Install(version) => install(app, version, true).await,
        }
    }

    /// A message at the bottom of the screen, for an install asked for in the dialog: Settings is
    /// not there to show how it goes.
    async fn tell(app: &AppHandle, by_dialog: bool, message: &str) {
        if !by_dialog {
            return;
        }
        if let Some(phone) = Updater::get(app).await {
            phone.tell(message).await;
        }
    }

    /// The install that has begun, to its end.
    async fn install(app: AppHandle, version: String, by_dialog: bool) {
        if !wait_ring_for_install(&app, &version, AfterRing::Downloading).await {
            let why = crate::update_flow::RING_HOLD_WHY;
            tracing::warn!("updates: not installed: {why}");
            tell(&app, by_dialog, &format!("Odeion was not updated: {why}.")).await;
            return;
        }
        let (phone, offer, file) = match fetch_newest(&app, &version, by_dialog).await {
            Ok(Some(got)) => got,
            Ok(None) => return,
            Err(e) => {
                tracing::warn!("updates: not installed: {e:#}");
                step(&app, |f| f.download_failed(now()));
                let why = "Odeion was not updated: the download failed or did not match the update.";
                return tell(&app, by_dialog, why).await;
            }
        };
        if !wait_ring_for_install(&app, &offer.version, AfterRing::Installing).await {
            let why = crate::update_flow::RING_HOLD_WHY;
            tracing::warn!("updates: not installed: {why}");
            tell(&app, by_dialog, &format!("Odeion was not updated: {why}.")).await;
            return;
        }
        tracing::info!(version = %offer.version, "updates: downloaded and checked; handing it to Android");
        let why = phone.install(&file, &offer.sha256).await.unwrap_or_else(|e| {
            tracing::warn!("updates: the installer: {e:#}");
            Some("Android’s installer did not answer".into())
        });
        if let Some(why) = &why {
            tracing::warn!("updates: not installed: {why}");
            tell(&app, by_dialog, &format!("Odeion was not updated: {why}.")).await;
        }
        step(&app, |f| f.handed(now(), &offer.version, why));
    }

    /// The newest APK, downloaded and checked. The feed is read once more first: edge replaces its
    /// APK under the same address with every build, so the SHA-256 of an answer from some time ago is
    /// another file's. `None` when there is nothing to install after all.
    async fn fetch_newest(
        app: &AppHandle,
        version: &str,
        by_dialog: bool,
    ) -> anyhow::Result<Option<(Arc<Updater>, Offer, PathBuf)>> {
        tell(app, by_dialog, &format!("Downloading Odeion {version}…")).await;
        let found = read(app).await?;
        let Some(offer) = found.offer else {
            step(app, |f| f.nothing_newer(now()));
            return Ok(None);
        };
        step(app, |f| f.downloading(offer.version_code, &offer.version));
        let file = download(&found.client, &offer, &folder(app)?).await?;
        Ok(Some((found.phone, offer, file)))
    }

    /// A response body, refused once it is longer than `max`.
    async fn read_capped(mut resp: reqwest::Response, max: usize) -> anyhow::Result<Vec<u8>> {
        let resp_status = resp.status();
        if !resp_status.is_success() {
            anyhow::bail!("the feed answered {resp_status}");
        }
        let mut body = Vec::new();
        while let Some(chunk) = resp.chunk().await? {
            if body.len() + chunk.len() > max {
                anyhow::bail!("the feed is over {max} bytes");
            }
            body.extend_from_slice(&chunk);
        }
        Ok(body)
    }

    /// The offered APK in the app's cache, kept only when its SHA-256 is the feed's.
    async fn download(
        client: &reqwest::Client,
        offer: &Offer,
        dir: &std::path::Path,
    ) -> anyhow::Result<PathBuf> {
        std::fs::create_dir_all(dir)?;
        let path = dir.join(format!("odeion-{}.apk", offer.version_code));
        let r = fetch(client, offer, &path).await;
        if r.is_err() {
            let _ = std::fs::remove_file(&path);
        }
        r.map(|()| path)
    }

    async fn fetch(client: &reqwest::Client, offer: &Offer, path: &std::path::Path) -> anyhow::Result<()> {
        let mut resp = client.get(&offer.url).send().await?.error_for_status()?;
        if resp.content_length().is_some_and(|n| n > MAX_APK) {
            anyhow::bail!("the APK is over {MAX_APK} bytes");
        }
        let mut file = std::fs::File::create(path)?;
        let mut hash = update_apk::Hasher::default();
        let mut len = 0u64;
        while let Some(chunk) = resp.chunk().await? {
            len += chunk.len() as u64;
            if len > MAX_APK {
                anyhow::bail!("the APK is over {MAX_APK} bytes");
            }
            hash.update(&chunk);
            file.write_all(&chunk)?;
        }
        file.sync_all()?;
        hash.check(&offer.sha256)
    }

    /// CI's update test: a file in the app's data that the next build must still find there. Said
    /// once per start.
    #[cfg(feature = "update-feed-fixture")]
    fn probe_marker(app: &AppHandle, installed: u64) {
        static SAID: std::sync::Once = std::sync::Once::new();
        let mut first = false;
        SAID.call_once(|| first = true);
        if !first {
            return;
        }
        let Ok(dir) = app.path().app_config_dir() else {
            return;
        };
        let path = dir.join("update-probe.txt");
        let found = std::fs::read_to_string(&path).ok();
        if found.is_none() {
            let _ = std::fs::create_dir_all(&dir);
            let _ = std::fs::write(&path, format!("written by versionCode {installed}"));
        }
        tracing::info!(
            "UPDATEPROBE {}",
            serde_json::json!({"installed": installed, "marker": found})
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn feeds() {
        assert_eq!(
            feed("edge"),
            "https://github.com/gillohner/pubky-music-node/releases/download/edge/latest.json"
        );
        assert_eq!(
            feed("latest"),
            "https://github.com/gillohner/pubky-music-node/releases/latest/download/latest.json"
        );
        // A local build (no ODEION_UPDATE_CHANNEL or PM_UPDATE_CHANNEL at build time) never checks.
        if option_env!("ODEION_UPDATE_CHANNEL").is_none() && option_env!("PM_UPDATE_CHANNEL").is_none() {
            assert_eq!(channel(), None);
        }
    }

    #[test]
    fn a_build_checks_its_own_channel_and_a_local_build_never_checks() {
        assert_eq!(feed_for(None), None, "no channel: a local build");
        #[cfg(not(feature = "update-feed-fixture"))]
        {
            assert_eq!(feed_for(Some("edge")).as_deref(), Some(feed("edge").as_str()));
            assert_eq!(feed_for(Some("latest")).as_deref(), Some(feed("latest").as_str()));
            // Stable stays stable: anything but edge reads GitHub's latest release.
            assert_eq!(feed_for(Some("v0.3.0")).as_deref(), Some(feed("latest").as_str()));
        }
        if option_env!("ODEION_UPDATE_CHANNEL").is_none() && option_env!("PM_UPDATE_CHANNEL").is_none() {
            assert_eq!(feed_for(channel()), None);
        }
    }

    #[test]
    fn the_android_question_matches_the_desktop_one() {
        let q = question_apk("0.3.0-12", "0.3.0-11");
        assert!(
            q.starts_with("Odeion 0.3.0-12 is available (this is 0.3.0-11)."),
            "{q}"
        );
        assert_eq!(q.lines().next(), question("0.3.0-12", "0.3.0-11").lines().next());
    }

    /// The feed with its Android entry (tools/release/updater-manifest.py) still reads as
    /// before on installed desktops: Tauri's own parser, the same version and platforms.
    #[cfg(desktop)]
    #[test]
    fn desktops_read_a_feed_with_an_android_entry() {
        let feed = r#"{"version": "0.3.0-12", "notes": "See the release notes on GitHub.",
          "pub_date": "2026-11-05T00:00:00Z",
          "platforms": {"linux-x86_64": {"signature": "c2ln", "url": "https://x/pubky-music-linux-x86_64.AppImage"}},
          "android": {"version": "0.3.0-12", "versionCode": 3000012, "apks": {
            "arm64-v8a": {"url": "https://x/pubky-music-android-arm64.apk", "sha256": "00"},
            "universal": {"url": "https://x/pubky-music-android-universal.apk", "sha256": "00"}}}}"#;
        let r: tauri_plugin_updater::RemoteRelease = serde_json::from_str(feed).expect("Tauri reads it");
        assert_eq!(r.version.to_string(), "0.3.0-12");
        assert_eq!(
            r.download_url("linux-x86_64").unwrap().as_str(),
            "https://x/pubky-music-linux-x86_64.AppImage"
        );
        assert!(r.download_url("android").is_err(), "android is no Tauri platform");
    }

    #[test]
    fn the_update_question_says_odeion() {
        assert_eq!(TITLE, "Update Odeion");
        let q = question("0.3.0", "0.2.2");
        assert!(q.starts_with("Odeion 0.3.0 is available (this is 0.2.2)."), "{q}");
        assert!(!q.contains("Pubky Music"), "{q}"); // compat: pre-Odeion name must be gone
    }

    #[test]
    fn check_log_runs_only_when_offer_changes() {
        let last = std::sync::Mutex::new(None);
        assert!(offer_changed(&last, 100, None));
        assert!(!offer_changed(&last, 100, None));
        assert!(offer_changed(&last, 100, Some(("0.3.0-1", 101))));
        assert!(!offer_changed(&last, 100, Some(("0.3.0-1", 101))));
        assert!(offer_changed(&last, 100, Some(("0.3.0-2", 102))));
        assert!(offer_changed(&last, 100, None));
    }

    #[tokio::test]
    async fn wait_while_holds_until_condition_clears_or_times_out() {
        let mut checks = 0usize;
        assert!(
            wait_while(
                || {
                    checks += 1;
                    checks < 3
                },
                std::time::Duration::from_millis(10),
                std::time::Duration::from_millis(200),
            )
            .await
        );
        assert_eq!(checks, 3);

        let started = tokio::time::Instant::now();
        assert!(
            !wait_while(
                || true,
                std::time::Duration::from_millis(10),
                std::time::Duration::from_millis(45),
            )
            .await
        );
        assert!(started.elapsed() >= std::time::Duration::from_millis(40));
    }

    #[tokio::test]
    async fn question_and_install_release_flow_while_ring_waits_and_abort_on_timeout() {
        use crate::update_flow::{Flow, Status};
        let t = 1_800_000_000;
        let flow = std::sync::Mutex::new(Flow::new());
        {
            let mut g = flow.lock().unwrap();
            assert!(g.begin_by_itself(t));
            assert!(g.checked(t, Some((11, "0.3.0-11"))));
        }

        // While Ring is active, question pauses asking so Settings page checks work, `back()` does
        // not spawn a duplicate check, and if a page check supersedes it meanwhile, resume_ask declines.
        let mut checks = 0usize;
        let ok = prepare_question_for_ring(
            &flow,
            || t + 5,
            11,
            || {
                checks += 1;
                if checks == 2 {
                    let mut g = flow.lock().unwrap();
                    assert!(
                        !g.begin_by_itself(t + 1),
                        "back() does not duplicate paused check"
                    );
                    assert_eq!(g.page_check(t + 1), Ok(true));
                }
                checks < 3
            },
            std::time::Duration::from_millis(5),
            std::time::Duration::from_millis(100),
        )
        .await;
        assert!(!ok);

        // Clean path: Ring clears while status remains Available -> resume_ask succeeds and arms asking.
        let flow = std::sync::Mutex::new(Flow::new());
        {
            let mut g = flow.lock().unwrap();
            assert!(g.begin_by_itself(t));
            assert!(g.checked(t, Some((11, "0.3.0-11"))));
        }
        let mut polls = 0usize;
        let armed = prepare_question_for_ring(
            &flow,
            || t + 5,
            11,
            || {
                polls += 1;
                polls < 3
            },
            std::time::Duration::from_millis(5),
            std::time::Duration::from_millis(100),
        )
        .await;
        assert!(armed);
        assert_eq!(
            flow.lock().unwrap().page_install(t + 6, true),
            Err(Status::Available {
                version: "0.3.0-11".into()
            }),
            "asking is re-armed while dialog runs"
        );

        // Hold install for Ring: timeout while Ring stays active records NoInstall and ended_at (WAITS backoff).
        let flow = std::sync::Mutex::new(Flow::new());
        {
            let mut g = flow.lock().unwrap();
            assert!(g.begin_by_itself(t));
            assert!(
                !g.checked(t, Some((11, "0.3.0-11")))
                    || g.answered(t, 11, crate::update_flow::Answer::Later)
                        != crate::update_flow::Next::Nothing
            );
            assert_eq!(g.page_install(t + 1, true).as_deref(), Ok("0.3.0-11"));
        }
        let mut held_on_timeout = None;
        let proceeded = hold_install_for_ring(
            &flow,
            || t + 100,
            "0.3.0-11",
            crate::update_flow::AfterRing::Installing,
            || true,
            (
                std::time::Duration::from_millis(5),
                std::time::Duration::from_millis(25),
            ),
            |st| held_on_timeout = Some(st.clone()),
        )
        .await;
        assert!(!proceeded);
        assert_eq!(
            held_on_timeout,
            Some(Status::Available {
                version: "0.3.0-11".into()
            }),
            "held state is emitted immediately when entering Ring hold"
        );
        assert!(matches!(
            flow.lock().unwrap().status(t + 100),
            Status::NoInstall { .. }
        ));

        // Hold install before download (repeat updates where may_install is already true):
        // holds in Available, emits Available immediately, and resumes to Downloading.
        let flow = std::sync::Mutex::new(Flow::new());
        {
            let mut g = flow.lock().unwrap();
            assert!(g.begin_by_itself(t));
            g.checked(t, Some((11, "0.3.0-11")));
            g.answered(t, 11, crate::update_flow::Answer::Later);
            assert_eq!(g.page_install(t + 1, true).as_deref(), Ok("0.3.0-11"));
        }
        let mut dl_polls = 0usize;
        let dl_held = std::sync::Arc::new(std::sync::Mutex::new(None));
        let dl_held_cb = dl_held.clone();
        let proceeded = hold_install_for_ring(
            &flow,
            || t + 10,
            "0.3.0-11",
            crate::update_flow::AfterRing::Downloading,
            || {
                dl_polls += 1;
                if dl_polls == 2 {
                    assert_eq!(
                        *dl_held.lock().unwrap(),
                        Some(Status::Available {
                            version: "0.3.0-11".into()
                        })
                    );
                }
                dl_polls < 3
            },
            (
                std::time::Duration::from_millis(5),
                std::time::Duration::from_millis(100),
            ),
            |st| *dl_held_cb.lock().unwrap() = Some(st.clone()),
        )
        .await;
        assert!(proceeded);
        assert_eq!(
            flow.lock().unwrap().status(t + 10),
            Status::Downloading {
                version: "0.3.0-11".into()
            }
        );

        // Hold install for Ring: while waiting, duplicate page_install/page_check/resume_ask are blocked;
        // when Ring clears, status moves to Installing and installer proceeds.
        let flow = std::sync::Mutex::new(Flow::new());
        {
            let mut g = flow.lock().unwrap();
            assert!(g.begin_by_itself(t));
            g.checked(t, Some((11, "0.3.0-11")));
            g.answered(t, 11, crate::update_flow::Answer::Later);
            assert_eq!(g.page_install(t + 1, true).as_deref(), Ok("0.3.0-11"));
        }
        let mut ring_polls = 0usize;
        let held_state = std::sync::Arc::new(std::sync::Mutex::new(None));
        let held_state_cb = held_state.clone();
        let proceeded = hold_install_for_ring(
            &flow,
            || t + 20,
            "0.3.0-11",
            crate::update_flow::AfterRing::Installing,
            || {
                ring_polls += 1;
                if ring_polls == 2 {
                    assert_eq!(
                        *held_state.lock().unwrap(),
                        Some(Status::Available {
                            version: "0.3.0-11".into()
                        }),
                        "Settings is notified before wait_while sleeps"
                    );
                    let mut g = flow.lock().unwrap();
                    assert_eq!(
                        g.status(t + 2),
                        Status::Available {
                            version: "0.3.0-11".into()
                        },
                        "Downloading spinner is not held while waiting for Ring"
                    );
                    assert_eq!(
                        g.page_install(t + 2, true),
                        Err(Status::NoInstall {
                            version: "0.3.0-11".into(),
                            why: "finish signing in with Pubky Ring first".into(),
                        }),
                        "duplicate install while held returns explicit Ring message"
                    );
                    assert!(g.page_check(t + 2).is_err(), "page check blocked while held");
                    assert!(!g.begin_by_itself(t + 2), "background check blocked while held");
                }
                ring_polls < 3
            },
            (
                std::time::Duration::from_millis(5),
                std::time::Duration::from_millis(100),
            ),
            |st| *held_state_cb.lock().unwrap() = Some(st.clone()),
        )
        .await;
        assert!(proceeded);
        assert_eq!(
            flow.lock().unwrap().status(t + 20),
            Status::Installing {
                version: "0.3.0-11".into()
            }
        );
    }
}
