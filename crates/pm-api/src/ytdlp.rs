//! YouTube for the node's zones, unofficial mode (STEWARD-DUAL-MODE.md): the audio comes through
//! **yt-dlp as an external program**, never our own reimplementation of YouTube's signature
//! handling. The owner points the node at a yt-dlp they installed, or lets the node download it
//! from yt-dlp's official GitHub releases (checked against the release's SHA2-256SUMS). Opt-in
//! behind a warning; This browser keeps YouTube's official player.
//!
//! A `youtube:video:<id>` on a zone asks yt-dlp for the audio URL (AAC in MP4, which the decoder
//! reads) and streams it like any HTTP source.

use crate::state::NodeState;
use crate::{ApiError, ApiResult};
use axum::extract::State;
use axum::http::StatusCode;
use axum::Json;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const STATE_KEY: &str = "youtube.unofficial";
/// What the page says before the mode is switched on.
pub const WARNING: &str = "This plays YouTube on your speakers through yt-dlp, outside YouTube's own player. YouTube does not allow that in its terms, it can stop working at any time, and there are no ads to support the artists.";
const RELEASES: &str = "https://github.com/yt-dlp/yt-dlp/releases/latest/download";
/// The audio formats the decoder reads: AAC in MP4 first.
const FORMAT: &str = "bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]";
const RESOLVE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(45);
const SEARCH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
const MAX_YTDLP_STDOUT: usize = 8 * 1024 * 1024;
const MAX_YTDLP_STDERR: usize = 512 * 1024;

fn drain_pipe<R: std::io::Read + Send + 'static>(
    mut pipe: R,
    cap: usize,
) -> std::thread::JoinHandle<std::io::Result<(Vec<u8>, bool)>> {
    std::thread::spawn(move || {
        use std::io::Read;
        let mut buf = Vec::new();
        let mut limited = (&mut pipe).take((cap + 1) as u64);
        limited.read_to_end(&mut buf)?;
        let too_big = buf.len() > cap;
        if too_big {
            buf.truncate(cap);
        }
        Ok((buf, too_big))
    })
}

fn run_ytdlp(
    bin: &Path,
    args: &[&str],
    timeout: std::time::Duration,
) -> Result<std::process::Output, String> {
    let mut cmd = std::process::Command::new(bin);
    // Do not load another application's config (which may name a browser or a cookie jar).
    cmd.args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("yt-dlp did not start: {e}"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "yt-dlp missing stdout pipe".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "yt-dlp missing stderr pipe".to_string())?;
    // Drain stdout and stderr concurrently so large --dump-single-json answers never deadlock on OS pipe buffers.
    let out_h = drain_pipe(stdout, MAX_YTDLP_STDOUT);
    let err_h = drain_pipe(stderr, MAX_YTDLP_STDERR);
    let started = std::time::Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) if started.elapsed() > timeout => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = out_h.join();
                let _ = err_h.join();
                return Err("yt-dlp took too long".into());
            }
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(50)),
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = out_h.join();
                let _ = err_h.join();
                return Err(format!("yt-dlp: {e}"));
            }
        }
    };
    let (stdout, out_big) = out_h
        .join()
        .map_err(|_| "yt-dlp stdout reader stopped".to_string())?
        .map_err(|e| format!("yt-dlp: {e}"))?;
    let (stderr, _) = err_h
        .join()
        .map_err(|_| "yt-dlp stderr reader stopped".to_string())?
        .map_err(|e| format!("yt-dlp: {e}"))?;
    if out_big {
        return Err("yt-dlp answer exceeded size limit".into());
    }
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

fn format_ytdlp_err(stderr: &[u8]) -> String {
    let err = String::from_utf8_lossy(stderr);
    let last = err
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("no answer")
        .trim();
    let classified = pm_sources::youtube::classify_refusal(last);
    if classified.starts_with("YouTube refused") && !last.is_empty() {
        classified
    } else {
        format!("yt-dlp: {}", last.trim_start_matches("ERROR: "))
    }
}

fn parse_search_entry(v: &serde_json::Value, music_site: bool) -> Option<pm_sources::youtube::SearchEntry> {
    let raw_id = v["id"].as_str().or_else(|| v["url"].as_str()).unwrap_or_default();
    let id = pm_sources::youtube::valid_video(raw_id).ok()?.to_string();
    let title = v["title"].as_str()?.trim().to_string();
    if title.is_empty() {
        return None;
    }
    let artist = v["artists"]
        .as_array()
        .and_then(|arr| {
            let names: Vec<&str> = arr.iter().filter_map(|x| x.as_str()).collect();
            (!names.is_empty()).then(|| names.join(", "))
        })
        .or_else(|| v["artist"].as_str().map(str::to_string))
        .or_else(|| v["channel"].as_str().map(str::to_string))
        .or_else(|| v["uploader"].as_str().map(str::to_string))
        .map(|s| s.trim_end_matches(" - Topic").to_string())
        .filter(|s| !s.is_empty());
    let duration_ms = v["duration"]
        .as_f64()
        .filter(|d| d.is_finite() && *d > 0.0)
        .map(|d| (d * 1000.0).round() as u64);
    let thumbnail = v["thumbnail"]
        .as_str()
        .or_else(|| {
            v["thumbnails"]
                .as_array()
                .and_then(|arr| arr.last())
                .and_then(|t| t["url"].as_str())
        })
        .filter(|u| u.starts_with("http://") || u.starts_with("https://"))
        .map(str::to_string);
    Some(pm_sources::youtube::SearchEntry {
        id,
        title,
        artist,
        album: v["album"].as_str().map(str::to_string),
        duration_ms,
        thumbnail,
        year: v["release_year"].as_i64().map(|y| y as i32),
        music_site,
    })
}

fn percent_encode_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(*b as char),
            _ => {
                use std::fmt::Write;
                let _ = write!(&mut out, "%{b:02X}");
            }
        }
    }
    out
}

/// Keyless YouTube / YouTube Music search through `yt-dlp` (never uses cookies or external config).
pub fn search_blocking(
    bin: &Path,
    term: &str,
    limit: u32,
) -> Result<Vec<pm_sources::types::SourceHit>, String> {
    let lim = limit.clamp(1, 25) as usize;
    let music_url = format!(
        "https://music.youtube.com/search?q={}&sp=EgWKAQIIAWoKEAoQAxAEEAkQBQ%3D%3D",
        percent_encode_component(term.trim())
    );
    let fallback_url = format!("ytsearch{}:{term}", lim);
    for (music_site, target) in [(true, music_url), (false, fallback_url)] {
        let playlist_end = lim.to_string();
        let out = run_ytdlp(
            bin,
            &[
                "--ignore-config",
                "--no-warnings",
                "--dump-single-json",
                "--flat-playlist",
                "--playlist-end",
                &playlist_end,
                "--skip-download",
                "--",
                &target,
            ],
            SEARCH_TIMEOUT,
        );
        let Ok(out) = out else {
            if !music_site {
                return Err(out.unwrap_err());
            }
            continue;
        };
        if !out.status.success() {
            let msg = format_ytdlp_err(&out.stderr);
            if !music_site {
                return Err(msg);
            }
            continue;
        }
        let Ok(v) = serde_json::from_slice::<serde_json::Value>(&out.stdout) else {
            continue;
        };
        let entries = v["entries"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|e| parse_search_entry(e, music_site)?.into_hit())
            .take(lim)
            .collect::<Vec<_>>();
        if !entries.is_empty() || !music_site {
            return Ok(entries);
        }
    }
    Ok(Vec::new())
}

/// Keyless YouTube video metadata lookup through `yt-dlp` when the node has no Data API key.
pub fn item_blocking(bin: &Path, id: &str) -> Result<pm_sources::types::SourceItem, String> {
    let vid = pm_sources::youtube::valid_video(id).map_err(|e| e.message)?;
    let url = pm_sources::youtube::watch_url(vid);
    let out = run_ytdlp(
        bin,
        &[
            "--ignore-config",
            "--no-playlist",
            "--no-warnings",
            "--dump-single-json",
            "--skip-download",
            "--",
            &url,
        ],
        SEARCH_TIMEOUT,
    )?;
    if !out.status.success() {
        return Err(format_ytdlp_err(&out.stderr));
    }
    let v: serde_json::Value =
        serde_json::from_slice(&out.stdout).map_err(|e| format!("yt-dlp JSON parse: {e}"))?;
    let entry = parse_search_entry(&v, false).ok_or_else(|| "YouTube has no such video".to_string())?;
    entry
        .into_item()
        .ok_or_else(|| "YouTube has no such video".to_string())
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Health {
    pub ok: bool,
    pub detail: String,
    pub at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct ModeState {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub health: Option<Health>,
}

fn now() -> i64 {
    pm_library::db::now_unix()
}

pub fn load(lib: &pm_library::Library) -> ModeState {
    lib.get_setting(STATE_KEY)
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_str(&v).ok())
        .unwrap_or_default()
}

fn save(lib: &pm_library::Library, st: &ModeState) {
    let _ = lib.set_setting(STATE_KEY, &serde_json::to_string(st).expect("state serializes"));
}

// ---- where yt-dlp is ------------------------------------------------------------------------------

struct Paths {
    /// `[youtube] ytdlp` / `PM_YTDLP`.
    config: Option<PathBuf>,
    /// `<data_dir>/bin`, where a download goes.
    bin_dir: Option<PathBuf>,
    /// Tests: GitHub's release downloads stood in.
    releases: Option<String>,
    /// `<data_dir>/youtube/cookies.txt`: the cookies file the person picked (`crate::imports`).
    cookies: Option<PathBuf>,
}

/// The cookies file yt-dlp runs with, when the person put one there.
pub(crate) fn cookies_path() -> Option<PathBuf> {
    paths().read().expect("ytdlp paths").cookies.clone()
}

fn paths() -> &'static std::sync::RwLock<Paths> {
    static P: std::sync::OnceLock<std::sync::RwLock<Paths>> = std::sync::OnceLock::new();
    P.get_or_init(|| {
        std::sync::RwLock::new(Paths {
            config: std::env::var("PM_YTDLP")
                .ok()
                .filter(|v| !v.trim().is_empty())
                .map(PathBuf::from),
            bin_dir: None,
            releases: None,
            cookies: None,
        })
    })
}

/// The yt-dlp named in node.toml (`[youtube] ytdlp`), set at start-up.
pub fn set_config_path(p: &str) {
    if !p.trim().is_empty() {
        paths().write().expect("ytdlp paths").config = Some(PathBuf::from(p.trim()));
    }
}

/// Where a downloaded yt-dlp lives: `<data_dir>/bin`.
pub fn set_data_dir(d: &Path) {
    let mut p = paths().write().expect("ytdlp paths");
    p.bin_dir = Some(d.join("bin"));
    p.cookies = Some(d.join("youtube").join("cookies.txt"));
}

#[cfg(test)]
pub(crate) static API_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Tests: download from here instead of GitHub.
pub fn set_releases_base(url: &str) {
    paths().write().expect("ytdlp paths").releases = Some(url.trim_end_matches('/').to_string());
}

fn downloaded_path() -> Option<PathBuf> {
    let name = if cfg!(windows) { "yt-dlp.exe" } else { "yt-dlp" };
    paths()
        .read()
        .expect("ytdlp paths")
        .bin_dir
        .as_ref()
        .map(|d| d.join(name))
}

fn on_path() -> Option<PathBuf> {
    let name = if cfg!(windows) { "yt-dlp.exe" } else { "yt-dlp" };
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|d| d.join(name))
        .find(|p| p.is_file())
}

/// The yt-dlp to run and where it came from: `config`, `downloaded` or `path`.
pub fn binary() -> Option<(PathBuf, &'static str)> {
    let cfg = paths().read().expect("ytdlp paths").config.clone();
    if let Some(p) = cfg.filter(|p| p.is_file()) {
        return Some((p, "config"));
    }
    if let Some(p) = downloaded_path().filter(|p| p.is_file()) {
        return Some((p, "downloaded"));
    }
    on_path().map(|p| (p, "path"))
}

/// The mode is on and yt-dlp is there: zones can play YouTube.
pub fn zones_on_lib(lib: &pm_library::Library) -> bool {
    load(lib).enabled && binary().is_some()
}

pub fn zones_on(s: &NodeState) -> bool {
    zones_on_lib(&s.library.lock().expect("library poisoned"))
}

fn version_of(bin: &Path) -> Option<String> {
    let out = std::process::Command::new(bin).arg("--version").output().ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
        .filter(|v| !v.is_empty())
}

// ---- playback -------------------------------------------------------------------------------------

struct CookieCopy(PathBuf);

impl Drop for CookieCopy {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Ask yt-dlp for the audio URL of a video, for `who`. Blocking (the audio thread). The saved
/// cookies are the owner's YouTube sign-in: only the owner's plays go with them, anyone else's
/// without (what is public).
pub fn resolve_blocking(bin: &Path, id: &str, who: &crate::accounts::Who) -> Result<String, String> {
    resolve_with_cookies(bin, id, cookies_for(who, cookies_path()).as_deref())
}

/// The saved cookies (the owner's YouTube sign-in) for the owner's lookups only.
fn cookies_for(who: &crate::accounts::Who, saved: Option<PathBuf>) -> Option<PathBuf> {
    saved.filter(|_| who.is_owner())
}

fn resolve_with_cookies(bin: &Path, id: &str, cookies: Option<&Path>) -> Result<String, String> {
    if id.len() != 11
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("bad YouTube video id".into());
    }
    // yt-dlp writes its jar back on exit. Give each lookup a disposable private copy so a
    // lookup finishing after Sign out cannot recreate the saved cookies.
    let copy = match cookies {
        Some(path) => match std::fs::read(path) {
            Ok(bytes) => {
                let copy = CookieCopy(path.with_file_name(format!(".cookies-{}.txt", uuid::Uuid::new_v4())));
                crate::imports::write_private(&copy.0, &bytes)
                    .map_err(|_| "Could not prepare the cookies for yt-dlp")?;
                Some(copy)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return Err("Could not read the saved cookies for yt-dlp".into()),
        },
        None => None,
    };
    let mut args = vec![
        "--ignore-config",
        "--no-playlist",
        "--no-warnings",
        "--quiet",
        "-f",
        FORMAT,
        "-g",
    ];
    let cookie_arg = copy.as_ref().map(|c| c.0.to_string_lossy().into_owned());
    if let Some(c) = cookie_arg.as_deref() {
        args.push("--cookies");
        args.push(c);
    }
    let watch = format!("https://www.youtube.com/watch?v={id}");
    args.push("--");
    args.push(&watch);
    let out = run_ytdlp(bin, &args, RESOLVE_TIMEOUT)?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let url = stdout
        .lines()
        .map(str::trim)
        .find(|l| l.starts_with("https://") || l.starts_with("http://"));
    match (out.status.success(), url) {
        (true, Some(u)) => Ok(u.to_string()),
        _ if copy.is_some() => {
            Err("yt-dlp could not play with the saved cookies. Export a new file or try another way".into())
        }
        _ => Err(format_ytdlp_err(&out.stderr)),
    }
}

fn record(library: &pm_library::LibraryLock, r: &Result<String, String>) {
    let Ok(lib) = library.lock() else { return };
    let mut st = load(&lib);
    st.health = Some(Health {
        ok: r.is_ok(),
        detail: match r {
            Ok(_) => "YouTube is playing on the speakers".into(),
            Err(e) => e.clone(),
        },
        at: now(),
    });
    save(&lib, &st);
}

/// A `youtube:video:<id>` for a zone.
pub(crate) fn open_blocking(
    library: &pm_library::LibraryLock,
    id: &str,
    who: &crate::accounts::Who,
) -> Result<Box<dyn pm_zones::FrameSource>, pm_zones::SourceError> {
    let fail = |reason: String| pm_zones::SourceError::Open {
        uri: format!("{}{id}", crate::youtube::VIDEO_URI_PREFIX),
        reason,
    };
    let (bin, _) = binary()
        .ok_or_else(|| fail("yt-dlp is not on this node any more (Settings › Music services)".into()))?;
    let r = resolve_blocking(&bin, id, who);
    // How the owner's setup does: someone else's play without the cookies says nothing about it
    if who.is_owner() {
        record(library, &r);
    }
    crate::sources::open_http_stream(&r.map_err(fail)?)
        .map_err(|_| fail("the YouTube stream did not open".into()))
}

// ---- status, settings, download --------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct YtDlp {
    pub path: String,
    /// `config`, `downloaded` or `path`.
    pub from: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ZonesStatus {
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ytdlp: Option<YtDlp>,
    /// The node can download yt-dlp for this machine.
    pub can_download: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub health: Option<Health>,
    pub warning: String,
}

/// The official release asset for this machine.
fn asset() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => Some("yt-dlp_linux"),
        ("linux", "aarch64") => Some("yt-dlp_linux_aarch64"),
        ("linux", "arm") => Some("yt-dlp_linux_armv7l"),
        ("macos", _) => Some("yt-dlp_macos"),
        ("windows", "x86_64") => Some("yt-dlp.exe"),
        _ => None,
    }
}

async fn view(s: &NodeState) -> ZonesStatus {
    set_data_dir(&s.data_dir());
    let st = load(&s.library.lock().expect("library poisoned"));
    let found = binary();
    let ytdlp = match found {
        Some((p, from)) => {
            let pc = p.clone();
            let version = tokio::task::spawn_blocking(move || version_of(&pc))
                .await
                .ok()
                .flatten();
            Some(YtDlp {
                path: p.display().to_string(),
                from: from.into(),
                version,
            })
        }
        None => None,
    };
    ZonesStatus {
        enabled: st.enabled,
        ytdlp,
        can_download: asset().is_some(),
        health: st.health,
        warning: WARNING.into(),
    }
}

/// `GET /v1/sources/youtube/unofficial`.
pub(crate) async fn get_status(State(s): State<Arc<NodeState>>) -> ApiResult<ZonesStatus> {
    Ok(Json(view(&s).await))
}

#[derive(Debug, Deserialize)]
pub struct ZonesUpdate {
    pub enabled: Option<bool>,
}

/// `PUT /v1/sources/youtube/unofficial {enabled}`.
pub(crate) async fn put(
    State(s): State<Arc<NodeState>>,
    Json(u): Json<ZonesUpdate>,
) -> ApiResult<ZonesStatus> {
    if let Some(e) = u.enabled {
        let lib = s.library.lock().expect("library poisoned");
        let mut st = load(&lib);
        st.enabled = e;
        if e {
            st.health = None;
        }
        save(&lib, &st);
    }
    Ok(Json(view(&s).await))
}

fn sha256_hex(b: &[u8]) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(b)
        .iter()
        .map(|x| format!("{x:02x}"))
        .collect()
}

/// `POST /v1/sources/youtube/unofficial/ytdlp`: download yt-dlp for this machine from its
/// official GitHub releases into `<data_dir>/bin`, after checking it against the release's
/// SHA2-256SUMS. The owner asked for it on the page; nothing downloads on its own.
pub(crate) async fn install(State(s): State<Arc<NodeState>>) -> ApiResult<ZonesStatus> {
    set_data_dir(&s.data_dir());
    let name = asset().ok_or_else(|| {
        ApiError::bad_request(
            "yt-dlp has no ready-made download for this machine: install it yourself and restart",
        )
    })?;
    let base = paths()
        .read()
        .expect("ytdlp paths")
        .releases
        .clone()
        .unwrap_or_else(|| RELEASES.into());
    let fetch = |url: String, max: usize| {
        let c = s.http_client();
        async move {
            let r = c
                .get(&url)
                .send()
                .await
                .map_err(|e| e.without_url().to_string())?;
            if !r.status().is_success() {
                return Err(format!(
                    "{} answered {}",
                    url.rsplit('/').next().unwrap_or(""),
                    r.status()
                ));
            }
            crate::capped::bytes(r, max).await.map_err(|e| e.to_string())
        }
    };
    let up = |e: String| ApiError::new(StatusCode::BAD_GATEWAY, format!("Downloading yt-dlp: {e}"));
    let sums = fetch(format!("{base}/SHA2-256SUMS"), crate::capped::SMALL_JSON_MAX)
        .await
        .map_err(up)?;
    let want = String::from_utf8_lossy(&sums)
        .lines()
        .find_map(|l| {
            let (h, f) = l.split_once(char::is_whitespace)?;
            (f.trim().trim_start_matches('*') == name).then(|| h.trim().to_ascii_lowercase())
        })
        .ok_or_else(|| up(format!("the release lists no checksum for {name}")))?;
    // yt-dlp standalone release binaries are ~25-35 MiB; 64 MiB leaves generous room
    let bin = fetch(format!("{base}/{name}"), crate::capped::MEDIA_SERVER_MAX)
        .await
        .map_err(up)?;
    if sha256_hex(&bin) != want {
        return Err(up(
            "the download doesn't match the release's checksum; nothing was installed".into(),
        ));
    }
    let dest = downloaded_path().expect("data dir set");
    let part = dest.with_extension("part");
    let write = || -> std::io::Result<()> {
        std::fs::create_dir_all(dest.parent().expect("bin dir"))?;
        std::fs::write(&part, &bin)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&part, std::fs::Permissions::from_mode(0o755))?;
        }
        std::fs::rename(&part, &dest)
    };
    write().map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, format!("Saving yt-dlp: {e}")))?;
    tracing::info!(path = %dest.display(), "yt-dlp downloaded from its official releases");
    Ok(Json(view(&s).await))
}

/// `DELETE /v1/sources/youtube/unofficial/ytdlp`: remove the downloaded yt-dlp (one the owner
/// installed elsewhere stays).
pub(crate) async fn uninstall(State(s): State<Arc<NodeState>>) -> ApiResult<ZonesStatus> {
    set_data_dir(&s.data_dir());
    if let Some(p) = downloaded_path().filter(|p| p.is_file()) {
        std::fs::remove_file(&p)
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, format!("Removing yt-dlp: {e}")))?;
    }
    Ok(Json(view(&s).await))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn lookup_uses_a_private_copy_and_cannot_restore_signed_out_cookies() {
        let dir = tempfile::tempdir().unwrap();
        let cookies = dir.path().join("cookies.txt");
        let bin = dir.path().join("yt-dlp");
        std::fs::write(&cookies, "synthetic cookie data").unwrap();
        std::fs::write(
            &bin,
            r#"#!/bin/sh
[ "$1" = "--ignore-config" ] || exit 1
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--cookies" ]; then shift; cookie="$1"; fi
  shift
done
[ -n "$cookie" ] || exit 2
[ "$(stat -c %a "$cookie" 2>/dev/null || stat -f %Lp "$cookie")" = 600 ] || exit 3
[ "$(cat "$cookie")" = 'synthetic cookie data' ] || exit 4
rm "${cookie%/*}/cookies.txt"
printf 'refreshed cookies' > "$cookie"
printf 'https://example.org/audio\n'
"#,
        )
        .unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            resolve_with_cookies(&bin, "5NV6Rdv1a3I", Some(&cookies)).unwrap(),
            "https://example.org/audio"
        );
        assert!(!cookies.exists(), "an in-flight lookup must not undo Sign out");
        assert_eq!(
            std::fs::read_dir(dir.path()).unwrap().count(),
            1,
            "the working copy is removed"
        );
    }

    /// The owner's YouTube cookies go with the owner's lookups only: a listener's (or anyone
    /// else's) YouTube item plays what is public, never with the owner's Google account.
    #[test]
    fn only_the_owners_lookups_use_the_saved_cookies() {
        use crate::accounts::Who;
        let saved = Some(PathBuf::from("/data/youtube/cookies.txt"));
        assert_eq!(cookies_for(&Who::Owner, saved.clone()), saved);
        assert_eq!(cookies_for(&Who::Listener("abc".into()), saved.clone()), None);
        assert_eq!(cookies_for(&Who::Nobody, saved), None);
    }

    #[tokio::test]
    async fn oversized_checksums_is_refused() {
        let _api_guard = API_TEST_LOCK.lock().await;
        let Some(name) = super::asset() else { return };
        let payload = b"#!/bin/sh\n";
        let sum = super::sha256_hex(payload);
        let line = format!("{sum}  {name}\n");
        let base = crate::capped::test_http::serve(move |req| {
            if req.starts_with("GET /SHA2-256SUMS") {
                crate::capped::test_http::MockReply::Oversized {
                    status: "200 OK",
                    content_type: "text/plain",
                    stated_len: true,
                    prefix: Box::leak(line.clone().into_bytes().into_boxed_slice()),
                    suffix: b"",
                    total_len: crate::capped::SMALL_JSON_MAX + 1,
                }
            } else {
                crate::capped::test_http::MockReply::Small(
                    "200 OK",
                    "application/octet-stream",
                    payload.to_vec(),
                )
            }
        });
        set_releases_base(&base);
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let err = super::install(State(s)).await.unwrap_err();
        let needle = format!("longer than {} KiB", crate::capped::SMALL_JSON_MAX >> 10);
        assert!(err.message.contains(&needle), "{}", err.message);
    }

    #[test]
    fn keyless_search_and_item_lookup_use_ignore_config_without_cookies() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("yt-dlp");
        std::fs::write(
            &bin,
            r#"#!/bin/sh
[ "$1" = "--ignore-config" ] || exit 11
has_cookies=0
for a in "$@"; do
  [ "$a" = "--cookies" ] && has_cookies=1
  last="$a"
done
[ "$has_cookies" = 0 ] || exit 12
case "$last" in
  https://music.youtube.com/search*)
    printf '{"entries":[{"id":"5NV6Rdv1a3I","title":"Get Lucky","artists":["Daft Punk"],"album":"RAM","duration":248.0}]}\n'
    ;;
  https://www.youtube.com/watch?v=5NV6Rdv1a3I)
    printf '{"id":"5NV6Rdv1a3I","title":"Get Lucky","artist":"Daft Punk","duration":248.0}\n'
    ;;
  https://www.youtube.com/watch?v=botblock123)
    printf "ERROR: [youtube] botblock123: Sign in to confirm you're not a bot.\n" >&2
    exit 1
    ;;
  *)
    printf '{"entries":[]}\n'
    ;;
esac
"#,
        )
        .unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let hits = search_blocking(&bin, "get lucky", 5).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].uri.as_deref(), Some("youtube:video:5NV6Rdv1a3I"));
        assert_eq!(hits[0].url, "https://music.youtube.com/watch?v=5NV6Rdv1a3I");
        assert_eq!(hits[0].duration_ms, Some(248_000));
        let item = item_blocking(&bin, "5NV6Rdv1a3I").unwrap();
        assert_eq!(item.title, "Get Lucky");
        assert_eq!(item.tracks[0].url, "youtube:video:5NV6Rdv1a3I");
        let err = item_blocking(&bin, "botblock123").unwrap_err();
        assert_eq!(err, "YouTube refused this request");
    }

    #[test]
    fn large_stdout_above_pipe_buffer_does_not_deadlock() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("yt-dlp");
        std::fs::write(
            &bin,
            r#"#!/bin/sh
printf '{"entries":['
i=0
while [ "$i" -lt 800 ]; do
  [ "$i" -gt 0 ] && printf ','
  printf '{"id":"5NV6Rdv1a3I","title":"Track Number %04d With Extra Padding To Exceed OS Pipe Buffer Capacity Cleanly","artist":"Daft Punk","duration":248.0}' "$i"
  i=$((i + 1))
done
printf ']}\n'
"#,
        )
        .unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let hits = search_blocking(&bin, "get lucky", 25).unwrap();
        assert_eq!(hits.len(), 25);
    }
}
