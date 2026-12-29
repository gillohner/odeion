//! Phone-mode YouTube & YouTube Music (Option B APK only, off by default).
//!
//! Zero network calls while turned off. Delegates extraction to the injected native backend
//! ([`pm_sources::youtube::Backend`], absent in `.aab` / Play builds). No sign-in, no cookies, no
//! Google API key, and no workarounds against bot checks or HTTP 403 refusals.

use super::{err, source_err, store, Phone};
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_sources::youtube::{
    parse_sha256_sums, valid_video, Cancel, SearchBases, RELEASES_BASE, SOURCE_ID, WARNING,
};
use pm_sources::{
    types::{SourceHit, SourceItem},
    SessionStore, SourceError,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Digest;
use std::path::PathBuf;
use std::sync::Arc;

pub const STATE_KEY: &str = "youtube.unofficial";
const RELEASE_ASSET: &str = "yt-dlp";

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct ModeState {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub health: Option<Health>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Health {
    pub ok: bool,
    pub detail: String,
    pub at: i64,
}

fn load_state(store: &store::FileStore) -> ModeState {
    SessionStore::get(store, STATE_KEY)
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_state(store: &store::FileStore, st: &ModeState) -> Result<(), SourceError> {
    let val = serde_json::to_string(st)
        .map_err(|e| SourceError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    store
        .put(STATE_KEY, Some(&val))
        .map_err(|e| SourceError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}

pub(crate) fn is_enabled(p: &Phone) -> bool {
    p.youtube_available() && load_state(p.store.as_ref()).enabled
}

pub(crate) fn set_enabled(p: &Phone, enabled: bool) -> Result<(), SourceError> {
    if !p.youtube_available() {
        return Err(SourceError::not_found("YouTube is not included in this build"));
    }
    let mut st = load_state(p.store.as_ref());
    st.enabled = enabled;
    if enabled {
        st.health = None;
    }
    save_state(p.store.as_ref(), &st)?;
    if !enabled {
        p.cancel_youtube_ops();
        p.streams.cancel_source(SOURCE_ID);
    }
    Ok(())
}

pub(crate) fn source_row(p: &Phone) -> Value {
    let st = load_state(p.store.as_ref());
    let health = st.health.as_ref();
    let status = if !st.enabled {
        "off".to_string()
    } else if let Some(h) = health.filter(|h| !h.ok) {
        let detail = h.detail.trim();
        if detail.is_empty() {
            "error".to_string()
        } else {
            format!("error: {detail}")
        }
    } else {
        "ready".to_string()
    };
    json!({
        "id": SOURCE_ID,
        "name": "YouTube",
        "description": "YouTube and YouTube Music audio without an account (unofficial); off until you switch it on",
        "status": status,
        "enabled": st.enabled,
        "features": ["search", "play"],
        "stage": "unofficial",
        "downloadable": false,
        "healthy": st.enabled && !health.is_some_and(|h| !h.ok),
    })
}

fn override_dir(p: &Phone) -> PathBuf {
    p.dir.join("youtube")
}

pub(crate) fn override_zip_path(p: &Phone) -> PathBuf {
    override_dir(p).join(RELEASE_ASSET)
}

fn current_ytdlp_origin(p: &Phone) -> Option<PathBuf> {
    let ov = override_zip_path(p);
    ov.is_file().then_some(ov)
}

pub(crate) fn record_result(p: &Phone, res: &Result<(), String>) {
    let mut st = load_state(p.store.as_ref());
    st.health = Some(Health {
        ok: res.is_ok(),
        detail: match res {
            Ok(()) => "YouTube audio is playing".into(),
            Err(e) => e.clone(),
        },
        at: pm_sources::now_unix(),
    });
    let _ = save_state(p.store.as_ref(), &st);
}

fn require_backend(p: &Phone) -> Result<Arc<dyn pm_sources::youtube::Backend>, SourceError> {
    p.youtube_backend()
        .ok_or_else(|| SourceError::not_found("YouTube runtime is not included in this build"))
}

fn require_enabled(p: &Phone) -> Result<Arc<dyn pm_sources::youtube::Backend>, SourceError> {
    let b = require_backend(p)?;
    if !load_state(p.store.as_ref()).enabled {
        return Err(SourceError::not_found(
            "YouTube is turned off in Settings › Music services",
        ));
    }
    Ok(b)
}

fn bases_of(p: &Phone) -> SearchBases {
    p.youtube_bases()
}

struct CancelOnDrop(Option<Cancel>);

impl CancelOnDrop {
    fn disarm(&mut self) {
        self.0 = None;
    }
}

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        if let Some(c) = self.0.take() {
            c.cancel();
        }
    }
}

fn off_err() -> SourceError {
    SourceError::not_found("YouTube is turned off in Settings › Music services")
}

fn check_lookup_active(p: &Phone, cancel: &Cancel, yt_gen: Option<u64>) -> Result<(), SourceError> {
    if !is_enabled(p) {
        cancel.cancel();
        return Err(off_err());
    }
    if !p.is_youtube_open_gen(yt_gen) || cancel.is_cancelled() {
        cancel.cancel();
        return Err(SourceError::new(
            StatusCode::PRECONDITION_FAILED,
            "YouTube lookup cancelled",
        ));
    }
    Ok(())
}

pub(crate) async fn search(
    p: &Arc<Phone>,
    q: &str,
    limit: u32,
    yt_gen: Option<u64>,
) -> Result<Vec<SourceHit>, SourceError> {
    if !p.is_youtube_open_gen(yt_gen) {
        return Err(SourceError::new(
            StatusCode::PRECONDITION_FAILED,
            "YouTube lookup cancelled",
        ));
    }
    let backend = require_enabled(p)?;
    #[cfg(any(test, feature = "test-hooks"))]
    p.wait_youtube_pre_register().await;
    let bases = bases_of(p);
    let q = q.to_string();
    let cancel = Cancel::new();
    let mut drop_cancel = CancelOnDrop(Some(cancel.clone()));
    let _op_guard = p.register_youtube_op(&cancel, yt_gen);
    check_lookup_active(p, &cancel, yt_gen)?;
    let p_c = p.clone();
    let cancel_c = cancel.clone();
    let res = tokio::task::spawn_blocking(move || backend.search(&q, limit, &bases, &cancel_c))
        .await
        .map_err(|_| SourceError::new(StatusCode::BAD_GATEWAY, "YouTube search stopped"))?;
    drop_cancel.disarm();
    check_lookup_active(&p_c, &cancel, yt_gen)?;
    match res {
        Ok(entries) => {
            record_result(&p_c, &Ok(()));
            Ok(entries.into_iter().filter_map(|e| e.into_hit()).collect())
        }
        Err(raw) => {
            let clean = pm_sources::youtube::classify_refusal(&raw);
            record_result(&p_c, &Err(clean.clone()));
            Err(SourceError::new(StatusCode::BAD_GATEWAY, clean))
        }
    }
}

pub(crate) async fn item(p: &Arc<Phone>, id: &str, yt_gen: Option<u64>) -> Result<SourceItem, SourceError> {
    if !p.is_youtube_open_gen(yt_gen) {
        return Err(SourceError::new(
            StatusCode::PRECONDITION_FAILED,
            "YouTube lookup cancelled",
        ));
    }
    let vid = valid_video(id)?.to_string();
    let backend = require_enabled(p)?;
    #[cfg(any(test, feature = "test-hooks"))]
    p.wait_youtube_pre_register().await;
    let bases = bases_of(p);
    let vid_c = vid.clone();
    let cancel = Cancel::new();
    let mut drop_cancel = CancelOnDrop(Some(cancel.clone()));
    let _op_guard = p.register_youtube_op(&cancel, yt_gen);
    check_lookup_active(p, &cancel, yt_gen)?;
    let p_c = p.clone();
    let cancel_c = cancel.clone();
    let res = tokio::task::spawn_blocking(move || backend.resolve(&vid_c, &bases, &cancel_c))
        .await
        .map_err(|_| SourceError::new(StatusCode::BAD_GATEWAY, "YouTube lookup stopped"))?;
    drop_cancel.disarm();
    check_lookup_active(&p_c, &cancel, yt_gen)?;
    match res {
        Ok(tr) => {
            record_result(&p_c, &Ok(()));
            let entry = pm_sources::youtube::SearchEntry {
                id: tr.id,
                title: tr.title,
                artist: tr.artist,
                album: None,
                duration_ms: tr.duration_ms,
                thumbnail: tr.thumbnail,
                year: None,
                music_site: false,
            };
            entry
                .into_item()
                .ok_or_else(|| SourceError::bad_request("bad YouTube video id"))
        }
        Err(raw) => {
            let clean = pm_sources::youtube::classify_refusal(&raw);
            record_result(&p_c, &Err(clean.clone()));
            Err(SourceError::new(StatusCode::BAD_GATEWAY, clean))
        }
    }
}

pub(crate) fn resolve_stream_blocking(
    p: &Phone,
    id: &str,
    cancel: &Cancel,
    yt_gen: Option<u64>,
) -> Result<pm_sources::youtube::ResolvedTrack, String> {
    let vid = valid_video(id).map_err(|e| e.message)?;
    let backend = require_backend(p).map_err(|e| e.message)?;
    if !p.is_youtube_open_gen(yt_gen) || cancel.is_cancelled() || !is_enabled(p) {
        return Err("YouTube playback stopped".into());
    }
    let bases = bases_of(p);
    let res = backend.resolve(vid, &bases, cancel);
    if !p.is_youtube_open_gen(yt_gen) || cancel.is_cancelled() || !is_enabled(p) {
        return Err("YouTube playback stopped".into());
    }
    match res {
        Ok(tr) => {
            pm_sources::guarded::parse_public_http_url(&tr.stream_url, &p.test_origins)
                .map_err(|e| e.message)?;
            record_result(p, &Ok(()));
            Ok(tr)
        }
        Err(raw) => {
            let clean = pm_sources::youtube::classify_refusal(&raw);
            record_result(p, &Err(clean.clone()));
            Err(clean)
        }
    }
}

async fn status_view(p: &Arc<Phone>) -> Result<Value, SourceError> {
    let backend = require_backend(p)?;
    let st = load_state(p.store.as_ref());
    let ov = current_ytdlp_origin(p);
    let from = if ov.is_some() { "downloaded" } else { "bundled" };
    // Never initialize Python while YouTube is turned off, even if an override file exists on disk.
    let version = if st.enabled {
        let b = backend.clone();
        tokio::task::spawn_blocking(move || b.version())
            .await
            .ok()
            .flatten()
    } else {
        None
    };
    Ok(json!({
        "enabled": st.enabled,
        "ytdlp": {
            "path": ov.as_ref().map(|p| p.display().to_string()).unwrap_or_else(|| "bundled APK runtime".into()),
            "from": from,
            "version": version,
        },
        "can_download": true,
        "health": st.health,
        "warning": WARNING,
    }))
}

pub(crate) async fn get_status(State(p): State<Arc<Phone>>) -> Response {
    match status_view(&p).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => source_err(e),
    }
}

#[derive(Deserialize)]
pub(crate) struct PutBody {
    pub enabled: Option<bool>,
}

pub(crate) async fn put_status(State(p): State<Arc<Phone>>, Json(body): Json<PutBody>) -> Response {
    if let Err(e) = require_backend(&p) {
        return source_err(e);
    }
    if let Some(enabled) = body.enabled {
        if let Err(e) = set_enabled(&p, enabled) {
            return source_err(e);
        }
        super::home::clear_cache();
    }
    match status_view(&p).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => source_err(e),
    }
}

fn sha256_hex(b: &[u8]) -> String {
    sha2::Sha256::digest(b)
        .iter()
        .map(|x| format!("{x:02x}"))
        .collect()
}

async fn fetch_release_bytes(p: &Phone, url: String, cap: usize) -> Result<Vec<u8>, String> {
    pm_sources::guarded::parse_shared_https_url(&url, &p.test_origins).map_err(|e| e.message)?;
    let resp = p
        .guarded_http
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("Downloading yt-dlp: {}", e.without_url()))?;
    if pm_sources::guarded::parse_shared_https_url(resp.url().as_str(), &p.test_origins).is_err() {
        return Err("Downloading yt-dlp refused redirect away from https://".to_string());
    }
    if !resp.status().is_success() {
        return Err(format!("Downloading yt-dlp: server answered {}", resp.status()));
    }
    pm_sources::capped::bytes(resp, cap)
        .await
        .map_err(|e| format!("Downloading yt-dlp: {e}"))
}

fn next_unique_suffix() -> u64 {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// `POST /v1/sources/youtube/unofficial/ytdlp`: user-initiated download of pure-Python `yt-dlp`
/// zipimport bundle from official GitHub releases verified against `SHA2-256SUMS`.
pub(crate) async fn install_update(State(p): State<Arc<Phone>>) -> Response {
    let backend = match require_backend(&p) {
        Ok(b) => b,
        Err(e) => return source_err(e),
    };
    let _update_guard = p.youtube_update_lock.lock().await;
    let bases = bases_of(&p);
    let base = bases
        .releases_base
        .unwrap_or_else(|| RELEASES_BASE.to_string())
        .trim_end_matches('/')
        .to_string();
    let sums_bytes = match fetch_release_bytes(&p, format!("{base}/SHA2-256SUMS"), 1024 * 1024).await {
        Ok(b) => b,
        Err(m) => return err(StatusCode::BAD_GATEWAY, &m),
    };
    let want = match parse_sha256_sums(&String::from_utf8_lossy(&sums_bytes), RELEASE_ASSET) {
        Some(h) => h,
        None => {
            return err(
                StatusCode::BAD_GATEWAY,
                "Downloading yt-dlp: the release lists no checksum for yt-dlp",
            )
        }
    };
    let bin = match fetch_release_bytes(&p, format!("{base}/{RELEASE_ASSET}"), 16 * 1024 * 1024).await {
        Ok(b) => b,
        Err(m) => return err(StatusCode::BAD_GATEWAY, &m),
    };
    if sha256_hex(&bin) != want {
        return err(
            StatusCode::BAD_GATEWAY,
            "Downloading yt-dlp: checksum did not match SHA2-256SUMS; nothing was installed",
        );
    }
    if !bin.windows(4).any(|w| w == b"PK\x03\x04") {
        return err(
            StatusCode::BAD_GATEWAY,
            "Downloading yt-dlp: release file is not a valid zipimport bundle; nothing was installed",
        );
    }
    let dest = override_zip_path(&p);
    let suffix = next_unique_suffix();
    let part = dest.with_file_name(format!(".yt-dlp.{}.{}.part", std::process::id(), suffix));
    let bak = dest.with_file_name(format!(".yt-dlp.{}.{}.bak", std::process::id(), suffix));
    let install_res = tokio::task::spawn_blocking(move || -> Result<(), (StatusCode, String)> {
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        }
        let had_prev = dest.is_file();
        if had_prev {
            std::fs::copy(&dest, &bak).map_err(|e| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("Backing up yt-dlp: {e}"),
                )
            })?;
        }
        let write_res = (|| -> std::io::Result<()> {
            use std::io::Write;
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut f = opts.open(&part)?;
            f.write_all(&bin)?;
            f.sync_all()?;
            std::fs::rename(&part, &dest)
        })();
        if let Err(e) = write_res {
            let _ = std::fs::remove_file(&part);
            let _ = std::fs::remove_file(&bak);
            return Err((StatusCode::INTERNAL_SERVER_ERROR, format!("Saving yt-dlp: {e}")));
        }
        if let Err(e) = backend.set_ytdlp_override(Some(dest.clone())) {
            if had_prev && bak.is_file() {
                let _ = std::fs::rename(&bak, &dest);
            } else {
                let _ = std::fs::remove_file(&dest);
                let _ = std::fs::remove_file(&bak);
            }
            return Err((StatusCode::INTERNAL_SERVER_ERROR, e));
        }
        let _ = std::fs::remove_file(&bak);
        Ok(())
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "yt-dlp update stopped".to_string(),
        )
    });
    match install_res {
        Ok(Ok(())) => {}
        Ok(Err((st, msg))) | Err((st, msg)) => return err(st, &msg),
    }
    match status_view(&p).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => source_err(e),
    }
}

/// `DELETE /v1/sources/youtube/unofficial/ytdlp`: removes the user-updated zipimport overlay and
/// falls back to the APK's bundled `yt-dlp`.
pub(crate) async fn remove_update(State(p): State<Arc<Phone>>) -> Response {
    let backend = match require_backend(&p) {
        Ok(b) => b,
        Err(e) => return source_err(e),
    };
    let _update_guard = p.youtube_update_lock.lock().await;
    let dest = override_zip_path(&p);
    let suffix = next_unique_suffix();
    let bak = dest.with_file_name(format!(".yt-dlp.{}.{}.bak", std::process::id(), suffix));
    let remove_res = tokio::task::spawn_blocking(move || -> Result<(), String> {
        let had_prev = dest.is_file();
        if had_prev {
            std::fs::rename(&dest, &bak).map_err(|e| format!("Removing yt-dlp: {e}"))?;
        }
        if let Err(e) = backend.set_ytdlp_override(None) {
            if had_prev && bak.is_file() {
                let _ = std::fs::rename(&bak, &dest);
            }
            return Err(e);
        }
        let _ = std::fs::remove_file(&bak);
        Ok(())
    })
    .await
    .map_err(|_| "yt-dlp remove stopped".to_string());
    match remove_res {
        Ok(Ok(())) => {}
        Ok(Err(msg)) | Err(msg) => return err(StatusCode::INTERNAL_SERVER_ERROR, &msg),
    }
    match status_view(&p).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => source_err(e),
    }
}
