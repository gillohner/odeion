//! Shared YouTube & YouTube Music definitions, refusal classification, and release checksum
//! verification used by both the node (`pm-api`) and phone mode (`pm-offline` / `pm-desktop`).

use crate::types::{SourceHit, SourceItem, SourceTrack};
use crate::SourceError;
use serde::{Deserialize, Serialize};

pub const SOURCE_ID: &str = "youtube";
pub const SOURCE_NAME: &str = "YouTube";
pub const VIDEO_URI_PREFIX: &str = "youtube:video:";
pub const WARNING: &str = "Plays audio from YouTube through yt-dlp outside YouTube’s own player. This is unofficial, against YouTube’s terms of service, and can stop working at any time. Nothing signs in and no cookies or account data leave your device.";
pub const RELEASES_BASE: &str = "https://github.com/yt-dlp/yt-dlp/releases/latest/download";
pub const AUDIO_FORMAT: &str = "bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio";

/// Validates an 11-character YouTube video id.
pub fn valid_video(id: &str) -> Result<&str, SourceError> {
    let raw = id.strip_prefix("video:").unwrap_or(id);
    if raw.len() != 11
        || !raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(SourceError::bad_request("bad YouTube video id"));
    }
    Ok(raw)
}

pub fn video_uri(id: &str) -> String {
    format!("{VIDEO_URI_PREFIX}{id}")
}

pub fn watch_url(id: &str) -> String {
    format!("https://www.youtube.com/watch?v={id}")
}

pub fn music_url(id: &str) -> String {
    format!("https://music.youtube.com/watch?v={id}")
}

/// Normalizes a third-party/bot-check/HTTP refusal from yt-dlp into plain Odeion wording.
/// Never advises proxies, cookies, or workarounds.
pub fn classify_refusal(raw: &str) -> String {
    let low = raw.to_ascii_lowercase();
    if low.contains("confirm you're not a bot")
        || low.contains("confirm you’re not a bot")
        || low.contains("sign in to confirm")
        || low.contains("http error 403")
        || low.contains("403 forbidden")
        || low.contains("http error 429")
        || low.contains("too many requests")
        || low.contains("login_required")
    {
        return "YouTube refused this request".to_string();
    }
    if low.contains("video unavailable") {
        return "YouTube refused: Video unavailable".to_string();
    }
    if low.contains("private video") || low.contains("members-only") || low.contains("not available") {
        return "YouTube refused this video (unavailable)".to_string();
    }
    let trimmed = raw.trim().trim_start_matches("ERROR: ").trim();
    if trimmed.is_empty() {
        "YouTube refused this request".to_string()
    } else if trimmed.to_ascii_lowercase().starts_with("youtube") {
        trimmed.chars().take(180).collect()
    } else {
        format!(
            "YouTube refused: {}",
            trimmed.chars().take(160).collect::<String>()
        )
    }
}

/// Extracts the expected lowercase hex SHA-256 digest for `asset_name` from `SHA2-256SUMS`.
pub fn parse_sha256_sums(sums: &str, asset_name: &str) -> Option<String> {
    sums.lines().find_map(|l| {
        let (hash, file) = l.split_once(char::is_whitespace)?;
        let h = hash.trim().to_ascii_lowercase();
        let ok_len = h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit());
        (ok_len && file.trim().trim_start_matches('*') == asset_name).then_some(h)
    })
}

#[derive(Debug, Clone, Default)]
pub struct SearchBases {
    pub music_base: Option<String>,
    pub web_base: Option<String>,
    pub watch_base: Option<String>,
    pub releases_base: Option<String>,
}

/// Outcome of blocking until either a condition produces a value or [`Cancel`] triggers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CancelWait {
    Cancelled,
    TimedOut,
}

/// Cooperative cancellation signal shared across one YouTube search, resolve, HTTP bridge call,
/// and stream open so stop, skip, or disabling YouTube aborts stale work promptly.
#[derive(Clone, Default)]
pub struct Cancel {
    inner: std::sync::Arc<CancelState>,
}

#[derive(Default)]
struct CancelState {
    flag: std::sync::atomic::AtomicBool,
    lock: std::sync::Mutex<()>,
    cv: std::sync::Condvar,
}

impl Cancel {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.inner.flag.store(true, std::sync::atomic::Ordering::SeqCst);
        let _g = self.inner.lock.lock().unwrap_or_else(|e| e.into_inner());
        self.inner.cv.notify_all();
    }

    /// Wakes threads blocked in [`Self::wait_until`] without marking this operation cancelled
    /// (used when a background worker writes a completion result).
    pub fn wake_waiters(&self) {
        let _g = self.inner.lock.lock().unwrap_or_else(|e| e.into_inner());
        self.inner.cv.notify_all();
    }

    pub fn is_cancelled(&self) -> bool {
        self.inner.flag.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Waits up to `timeout` until either `self.is_cancelled()` (`Err(CancelWait::Cancelled)`),
    /// `check()` returns `Some(T)` (`Ok(v)`), or `timeout` elapses (`Err(CancelWait::TimedOut)`).
    pub fn wait_until<T>(
        &self,
        timeout: std::time::Duration,
        mut check: impl FnMut() -> Option<T>,
    ) -> Result<T, CancelWait> {
        let deadline = std::time::Instant::now() + timeout;
        let mut g = self.inner.lock.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if self.is_cancelled() {
                return Err(CancelWait::Cancelled);
            }
            if let Some(v) = check() {
                return Ok(v);
            }
            let now = std::time::Instant::now();
            if now >= deadline {
                return Err(CancelWait::TimedOut);
            }
            let (ng, _) = self
                .inner
                .cv
                .wait_timeout(g, deadline.saturating_duration_since(now))
                .unwrap_or_else(|e| e.into_inner());
            g = ng;
        }
    }
}

/// Platform runtime that searches and resolves YouTube audio tracks (phone Option B APK).
pub trait Backend: Send + Sync {
    fn search(
        &self,
        query: &str,
        limit: u32,
        bases: &SearchBases,
        cancel: &Cancel,
    ) -> Result<Vec<SearchEntry>, String>;
    fn resolve(&self, video_id: &str, bases: &SearchBases, cancel: &Cancel) -> Result<ResolvedTrack, String>;
    fn version(&self) -> Option<String>;
    fn set_ytdlp_override(&self, _path: Option<std::path::PathBuf>) -> Result<(), String> {
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResolvedTrack {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub artist: Option<String>,
    #[serde(default)]
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub thumbnail: Option<String>,
    pub stream_url: String,
    #[serde(default)]
    pub mime: Option<String>,
    #[serde(default)]
    pub ext: Option<String>,
    #[serde(default)]
    pub user_agent: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchEntry {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub artist: Option<String>,
    #[serde(default)]
    pub album: Option<String>,
    #[serde(default)]
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub thumbnail: Option<String>,
    #[serde(default)]
    pub year: Option<i32>,
    #[serde(default)]
    pub music_site: bool,
}

impl SearchEntry {
    pub fn into_hit(self) -> Option<SourceHit> {
        let vid = valid_video(&self.id).ok()?.to_string();
        let url = if self.music_site {
            music_url(&vid)
        } else {
            watch_url(&vid)
        };
        Some(SourceHit {
            id: format!("video:{vid}"),
            title: self.title,
            creator: self.artist,
            year: self.year,
            downloads: None,
            image: self.thumbnail,
            kind: "track".into(),
            duration_ms: self.duration_ms,
            library_artist_id: None,
            isrc: None,
            upc: None,
            library_track_id: None,
            library_album_id: None,
            uri: Some(video_uri(&vid)),
            album: self.album,
            album_url: None,
            url,
        })
    }

    pub fn into_item(self) -> Option<SourceItem> {
        let vid = valid_video(&self.id).ok()?.to_string();
        let url = if self.music_site {
            music_url(&vid)
        } else {
            watch_url(&vid)
        };
        Some(SourceItem {
            source: SOURCE_ID.into(),
            id: format!("video:{vid}"),
            title: self.title.clone(),
            creator: self.artist.clone(),
            year: self.year,
            description: None,
            licence: None,
            image: self.thumbnail,
            url,
            tracks: vec![SourceTrack {
                title: self.title,
                track_no: None,
                disc_no: None,
                duration_ms: self.duration_ms,
                format: "YouTube audio (AAC/M4A)".into(),
                url: video_uri(&vid),
                artist: self.artist,
                ..Default::default()
            }],
            library_album_id: None,
            ..Default::default()
        })
    }
}

pub fn safe_audio_ext_and_mime(ext: Option<&str>, mime: Option<&str>) -> (&'static str, &'static str) {
    let m = mime.unwrap_or("").to_ascii_lowercase();
    let e = ext.unwrap_or("").to_ascii_lowercase();
    if m.contains("webm") || e == "webm" {
        ("webm", "audio/webm")
    } else if m.contains("ogg") || e == "opus" || e == "ogg" {
        ("ogg", "audio/ogg")
    } else {
        ("m4a", "audio/mp4")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_video_ids_and_checksums() {
        assert_eq!(valid_video("dQw4w9WgXcQ").unwrap(), "dQw4w9WgXcQ");
        assert_eq!(valid_video("video:dQw4w9WgXcQ").unwrap(), "dQw4w9WgXcQ");
        assert!(valid_video("../etc/passwd").is_err());
        assert!(valid_video("short").is_err());
        let sums =
            "deadbeef  other\n64dc23fcd1838b1c085d20b4e60c63add7d8847f93348f58f28dc91ddf9a07cf  yt-dlp\n";
        assert_eq!(
            parse_sha256_sums(sums, "yt-dlp").as_deref(),
            Some("64dc23fcd1838b1c085d20b4e60c63add7d8847f93348f58f28dc91ddf9a07cf")
        );
        assert_eq!(parse_sha256_sums(sums, "missing"), None);
    }

    #[test]
    fn bot_check_classification_refuses_without_bypasses() {
        let msg = classify_refusal("ERROR: [youtube] xyz: Sign in to confirm you're not a bot.");
        assert_eq!(msg, "YouTube refused this request");
        assert_eq!(
            classify_refusal("HTTP Error 403: Forbidden"),
            "YouTube refused this request"
        );
    }

    #[test]
    fn cancel_wakes_waiter_promptly_and_reports_completion() {
        use std::sync::{Arc, Mutex};
        use std::time::{Duration, Instant};

        // 1. Cancellation wakes a blocked wait_until promptly.
        let c1 = Cancel::new();
        let c1_w = c1.clone();
        let slot1: Arc<Mutex<Option<i32>>> = Arc::new(Mutex::new(None));
        let s1_w = slot1.clone();
        let h1 =
            std::thread::spawn(move || c1_w.wait_until(Duration::from_secs(5), || *s1_w.lock().unwrap()));
        let t0 = Instant::now();
        c1.cancel();
        assert_eq!(h1.join().unwrap(), Err(CancelWait::Cancelled));
        assert!(t0.elapsed() < Duration::from_millis(500));

        // 2. Completion via wake_waiters delivers value without marking cancelled.
        let c2 = Cancel::new();
        let c2_w = c2.clone();
        let slot2: Arc<Mutex<Option<i32>>> = Arc::new(Mutex::new(None));
        let s2_w = slot2.clone();
        let h2 =
            std::thread::spawn(move || c2_w.wait_until(Duration::from_secs(5), || *s2_w.lock().unwrap()));
        *slot2.lock().unwrap() = Some(42);
        c2.wake_waiters();
        assert_eq!(h2.join().unwrap(), Ok(42));
        assert!(!c2.is_cancelled());
    }
}
