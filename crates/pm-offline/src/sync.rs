//! Bringing a device up to date with its node (STEWARD-DOWNLOADS.md): send what was done offline,
//! say what the device keeps and has (`PUT /v1/devices/{id}/downloads`), fetch what the node
//! says it still wants, drop what nothing keeps any more, and refresh the kept playlists,
//! favourites, covers and the web UI.

use crate::store::{now, Event, Format, KeptTrack, Store};
use reqwest::{header, Method, StatusCode};
use serde::Serialize;
use serde_json::{json, Value};
use std::time::Duration;
use tokio::io::AsyncWriteExt;

/// What can stop a sync.
#[derive(Debug, thiserror::Error)]
pub enum SyncError {
    #[error("the node can't be reached: {0}")]
    Unreachable(String),
    #[error("the node answered {0}: {1}")]
    Status(u16, String),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error("unexpected answer from the node: {0}")]
    Format(String),
    /// A song's download waited too long (a slow transcode, a stalled answer). Only that song
    /// fails; the partial file is kept for the next sync.
    #[error("the download timed out: {0}")]
    TimedOut(String),
    /// The store belongs to another node: nothing was sent or changed.
    #[error("this device's downloads are from another node ({kept}), not this one ({node})")]
    OtherNode { kept: String, node: String },
}

impl From<reqwest::Error> for SyncError {
    fn from(e: reqwest::Error) -> Self {
        // reqwest's message names the URL, never the bearer token
        Self::Unreachable(e.to_string())
    }
}

type Result<T> = std::result::Result<T, SyncError>;

/// How long a small JSON request, a cover or a web UI file may take.
const JSON_TIMEOUT: Duration = Duration::from_secs(30);
/// How long the node may stay silent in the middle of an answer (a dropped Wi-Fi without a
/// reset): the sync then stops, keeps what it has, and the next one goes on from there. For a
/// download, a stall this long fails only that song.
const READ_TIMEOUT: Duration = Duration::from_secs(60);
/// How long a download may wait for the node's first answer: the node makes a smaller copy
/// before it answers, which takes minutes for a long song on a small machine.
const DOWNLOAD_WAIT: Duration = Duration::from_secs(15 * 60);

/// The web UI's files, kept for offline use: the node's path and the file name in `ui/`.
/// A node without one of them (older than the install script) leaves it out; the rest are kept.
/// Every script and style sheet the page loads has to be here (pm-web's tests compare this list
/// with the page): one that is missing would not be there offline.
pub const UI_FILES: [(&str, &str); 10] = [
    ("/", "index.html"),
    ("/app.js", "app.js"),
    ("/app.css", "app.css"),
    ("/icon.svg", "icon.svg"),
    ("/manifest.webmanifest", "manifest.webmanifest"),
    ("/pwa.js", "pwa.js"),
    ("/pwa.css", "pwa.css"),
    ("/usage.js", "usage.js"),
    ("/feedback.js", "feedback.js"),
    ("/feedback.css", "feedback.css"),
];

/// The node, with this device's token.
pub struct Node {
    base: String,
    token: String,
    http: reqwest::Client,
    /// For song files: no read timeout from reqwest (it would also cut the wait for the
    /// answer); `download` bounds the wait and each read itself.
    files: reqwest::Client,
    download_wait: Duration,
    read_timeout: Duration,
}

impl Node {
    /// `base` like `http://192.168.1.20:7788`.
    pub fn new(base: &str, token: &str) -> Result<Self> {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(READ_TIMEOUT)
            .build()?;
        let files = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .build()?;
        Ok(Self {
            base: base.trim_end_matches('/').to_string(),
            token: token.to_string(),
            http,
            files,
            download_wait: DOWNLOAD_WAIT,
            read_timeout: READ_TIMEOUT,
        })
    }

    /// Change how long a download waits for the node's answer and for each part of the file
    /// (15 minutes and 60 seconds by default).
    pub fn with_download_timeouts(mut self, wait: Duration, read: Duration) -> Self {
        self.download_wait = wait;
        self.read_timeout = read;
        self
    }

    fn req(&self, m: Method, path: &str) -> reqwest::RequestBuilder {
        self.http
            .request(m, format!("{}{path}", self.base))
            .bearer_auth(&self.token)
    }

    async fn checked(rb: reqwest::RequestBuilder) -> Result<reqwest::Response> {
        let r = rb.send().await?;
        if r.status().is_success() {
            return Ok(r);
        }
        let code = r.status().as_u16();
        let text = r.text().await.unwrap_or_default();
        let msg = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|v| v.get("error").and_then(Value::as_str).map(str::to_string))
            .unwrap_or_else(|| text.chars().take(200).collect());
        Err(SyncError::Status(code, msg))
    }

    async fn json(&self, m: Method, path: &str, body: Option<Value>) -> Result<Value> {
        let mut rb = self.req(m, path).timeout(JSON_TIMEOUT);
        if let Some(b) = body {
            rb = rb.json(&b);
        }
        let r = Self::checked(rb).await?;
        if r.status() == StatusCode::NO_CONTENT {
            return Ok(Value::Null);
        }
        let b = r.bytes().await?;
        if b.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_slice(&b).map_err(|e| SyncError::Format(e.to_string()))
    }

    async fn get(&self, path: &str) -> Result<Value> {
        self.json(Method::GET, path, None).await
    }
}

/// Who this install is, for the node's device list, and how much it may keep.
#[derive(Debug, Clone, Default)]
pub struct SyncOptions {
    /// Shown in Settings, e.g. "Pixel 8".
    pub name: String,
    /// `android`, `ios`, `desktop` or `browser`.
    pub kind: String,
    /// The most the downloads may take, in bytes (`None`: no limit of their own).
    pub cap_bytes: Option<u64>,
    /// Never leave less than this free on the device's disk.
    pub keep_free: u64,
    /// Told where the sync stands after each song (a storage screen shows it).
    pub progress: Option<ProgressSink>,
    /// Bytes the device keeps for other nodes: they count against the limit too.
    pub other_bytes: u64,
    /// Asked before each song and body write: true when what to keep changed meanwhile (the
    /// sync stops there, keeps what it has, and the next one goes on with the new list).
    pub stop: Option<StopCheck>,
}

/// See [`SyncOptions::stop`].
#[derive(Clone)]
pub struct StopCheck(pub std::sync::Arc<dyn Fn() -> bool + Send + Sync>);

impl std::fmt::Debug for StopCheck {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("StopCheck")
    }
}

/// Where a sync stands.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct Progress {
    pub running: bool,
    /// Songs to download in this sync, and their size (the originals').
    pub wanted: usize,
    pub bytes_wanted: u64,
    pub done: usize,
    pub bytes_done: u64,
    pub failed: usize,
    /// Smaller copies the node is still making (fetched at a later sync).
    pub preparing: usize,
    /// The song downloading now.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current: Option<String>,
    /// Why downloading stopped short (the limit, the disk).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub full: Option<String>,
}

/// Where [`Progress`] goes.
#[derive(Clone)]
pub struct ProgressSink(pub std::sync::Arc<dyn Fn(&Progress) + Send + Sync>);

impl std::fmt::Debug for ProgressSink {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ProgressSink")
    }
}

impl SyncOptions {
    fn tell(&self, p: &Progress) {
        if let Some(s) = &self.progress {
            (s.0)(p);
        }
    }

    fn should_stop(&self) -> bool {
        self.stop.as_ref().is_some_and(|s| (s.0)())
    }
}

/// Says the sync is over (running: false) however it ends.
struct Finish<'a> {
    opts: &'a SyncOptions,
    progress: Progress,
}

impl Drop for Finish<'_> {
    fn drop(&mut self) {
        if self.progress.running {
            self.progress.running = false;
            self.progress.current = None;
            self.opts.tell(&self.progress);
        }
    }
}

/// Free bytes on the disk holding `path` (`None` where it can't be read).
#[cfg(unix)]
pub fn free_bytes(path: &std::path::Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let path = path.ancestors().find(|p| p.exists())?;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: a valid C string and a zeroed struct for the call to fill
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
        return None;
    }
    Some(st.f_bavail as u64 * st.f_frsize as u64)
}

#[cfg(not(unix))]
pub fn free_bytes(_: &std::path::Path) -> Option<u64> {
    None
}

/// Bytes held by completed and partial song files in one node's store. Partial downloads from
/// earlier attempts consume the same limit as completed songs; ETag sidecars are not songs.
pub fn download_bytes(dir: &std::path::Path) -> std::io::Result<u64> {
    let mut bytes = 0u64;
    for entry in std::fs::read_dir(dir.join("files"))? {
        let entry = entry?;
        if entry.file_type()?.is_file() && !entry.file_name().to_string_lossy().ends_with(".etag") {
            bytes = bytes.saturating_add(entry.metadata()?.len());
        }
    }
    Ok(bytes)
}

/// Whether one more song of `bytes` fits: under the limit with what the device has, and leaving
/// `keep_free` on the disk; else why not.
pub fn fits(
    have: u64,
    bytes: u64,
    cap: Option<u64>,
    free: Option<u64>,
    keep_free: u64,
) -> std::result::Result<(), String> {
    if let Some(c) = cap {
        if have.checked_add(bytes).is_none_or(|sum| sum > c) {
            return Err(format!(
                "Downloads stopped at the limit of {}: raise it or remove something.",
                size_words(c)
            ));
        }
    }
    if free.is_some_and(|f| bytes.checked_add(keep_free).is_none_or(|need| f < need)) {
        return Err(format!(
            "Downloads stopped: this device would have less than {} free.",
            size_words(keep_free)
        ));
    }
    Ok(())
}

/// "10 GB", "500 MB".
pub fn size_words(b: u64) -> String {
    if b >= 1_000_000_000 {
        let gb = b as f64 / 1e9;
        if (gb - gb.round()).abs() < 0.05 {
            format!("{} GB", gb.round() as u64)
        } else {
            format!("{gb:.1} GB")
        }
    } else {
        format!("{} MB", (b as f64 / 1e6).round() as u64)
    }
}

/// What one sync did.
#[derive(Debug, Default, Serialize, PartialEq)]
pub struct SyncReport {
    /// Plays and hearts sent from the queue.
    pub sent: usize,
    pub downloaded: Vec<i64>,
    /// Smaller copies the node is still making (fetched at a later sync).
    pub preparing: Vec<i64>,
    pub removed: Vec<i64>,
    /// Songs that failed, and why.
    pub failed: Vec<(i64, String)>,
    /// Downloading stopped short, and why (the limit, the disk); the rest waits.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub full: Option<String>,
}

/// Is this refusal for good (drop the event) rather than "try again later"? A 409 waits: a
/// listener's heart before they connect their homeserver (`needs_connect`) lands once they do.
fn refused_for_good(e: &SyncError) -> bool {
    matches!(e, SyncError::Status(c, _) if (400..500).contains(c) && ![401, 403, 408, 409, 429].contains(c))
}

/// The node's id from its `/v1/info`. A store that has none yet becomes this node's; a store
/// of another node is refused ([`SyncError::OtherNode`]) before anything is sent.
fn ensure_node(store: &Store, info: &Value) -> Result<()> {
    let id = info
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if id.is_empty() {
        return Err(SyncError::Format("the node doesn't say its id (/v1/info)".into()));
    }
    let kept = store.index().node_id;
    if kept.is_empty() {
        store.update(|ix| ix.node_id = id)?;
    } else if kept != id {
        return Err(SyncError::OtherNode { kept, node: id });
    }
    Ok(())
}

/// Send what was done offline, oldest first, after checking the store is this node's. Stops at
/// the first error that may pass (the node went away); what wasn't sent stays queued. Returns
/// how many were sent or refused for good.
pub async fn flush(store: &Store, node: &Node) -> Result<usize> {
    ensure_node(store, &node.get("/v1/info").await?)?;
    let me = node.get("/v1/me").await.ok();
    flush_queue(store, node, keeps_plays(me.as_ref())).await
}

/// Whether the node keeps this person's plays (`/v1/me`): the play history is its owner's
/// (`owner_music` in `can`). A node that doesn't say is sent them, as before.
fn keeps_plays(me: Option<&Value>) -> bool {
    me.and_then(|m| m.get("can")?.as_array())
        .is_none_or(|can| can.iter().any(|c| c == "owner_music"))
}

async fn flush_queue(store: &Store, node: &Node, keeps_plays: bool) -> Result<usize> {
    let events = store.queued();
    let mut done = 0;
    let mut stop = None;
    for e in &events {
        let r = match e {
            // Sent, it would be refused, and hold up everything queued after it
            Event::Play { .. } if !keeps_plays => Ok(()),
            Event::Play { track_id, at } => node
                .json(
                    Method::POST,
                    "/v1/library/history",
                    Some(json!({"track_id": track_id, "zone": "offline", "played_at": at})),
                )
                .await
                .map(drop),
            // With the time of the change: the node skips a clear older than the heart it has
            Event::Favourite {
                track_id,
                on: true,
                at,
            } => node
                .json(
                    Method::PUT,
                    "/v1/favourites",
                    Some(json!({ "track_id": track_id, "at": at })),
                )
                .await
                .map(drop),
            Event::Favourite {
                track_id,
                on: false,
                at,
            } => node
                .json(
                    Method::DELETE,
                    &format!("/v1/favourites?track_id={track_id}&at={at}"),
                    None,
                )
                .await
                .map(drop),
        };
        match r {
            Ok(()) => done += 1,
            Err(e) if refused_for_good(&e) => {
                tracing::info!("offline: the node refused a queued {e:?}; dropped");
                done += 1;
            }
            Err(e) => {
                stop = Some(e);
                break;
            }
        }
    }
    store.drop_sent(done)?;
    // The hearts still waiting are what the offline index shows on top of the node's list
    let waiting = store.queued();
    store.update(|ix| {
        ix.favourite_changes = waiting
            .iter()
            .filter_map(|e| match e {
                Event::Favourite { track_id, on, .. } => Some((*track_id, *on)),
                _ => None,
            })
            .collect();
    })?;
    match stop {
        Some(e) => Err(e),
        None => Ok(done),
    }
}

/// A file extension from the node's container name.
fn ext_of(container: &str) -> String {
    match container {
        "aac" | "alac" | "m4a" | "mp4" => "m4a".into(),
        "vorbis" | "ogg" => "ogg".into(),
        c if !c.is_empty() && c.len() <= 5 && c.bytes().all(|b| b.is_ascii_alphanumeric()) => {
            c.to_ascii_lowercase()
        }
        _ => "bin".into(),
    }
}

/// `Content-Range: bytes <first>-<last>/<total>`: the first byte, and the total length when the
/// node knows it.
fn content_range(h: &header::HeaderMap) -> Option<(u64, Option<u64>)> {
    let v = h.get(header::CONTENT_RANGE)?.to_str().ok()?;
    let (range, total) = v.trim().strip_prefix("bytes ")?.split_once('/')?;
    let (first, last) = range.split_once('-')?;
    let first: u64 = first.trim().parse().ok()?;
    let last: u64 = last.trim().parse().ok()?;
    if last < first {
        return None;
    }
    let total = match total.trim() {
        "*" => None,
        t => Some(t.parse::<u64>().ok().filter(|t| *t > last)?),
    };
    Some((first, total.or(Some(last + 1))))
}

enum Got {
    Done(KeptTrack),
    /// 202: the node is still making the smaller copy.
    Preparing,
    Full(String),
    Stopped,
}

/// Download one song (resuming a partial file), with the node's answer for it.
async fn download(
    store: &Store,
    node: &Node,
    id: i64,
    fmt: Option<&Format>,
    opts: &SyncOptions,
) -> Result<Got> {
    let mut track = node.get(&format!("/v1/library/tracks/{id}")).await?;
    // The device keeps the name, not where the owner keeps the file
    if let Some(Value::String(p)) = track.pointer_mut("/file/path") {
        *p = p.rsplit(['/', '\\']).next().unwrap_or_default().to_string();
    }
    let container = track
        .pointer("/file/container")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let (ext, format, query) = match fmt {
        None => (ext_of(&container), "original".to_string(), String::new()),
        Some(f) => (
            f.ext().to_string(),
            f.format.clone(),
            format!(
                "?format={}{}",
                f.format,
                f.bitrate.map(|b| format!("&bitrate={b}")).unwrap_or_default()
            ),
        ),
    };
    let files = store.files_dir();
    let name = format!("{id}.{ext}");
    let dest = files.join(&name);
    let part = files.join(format!("{name}.part"));
    let etag_file = files.join(format!("{name}.etag"));
    let have = tokio::fs::metadata(&part).await.map_or(0, |m| m.len());
    let etag = tokio::fs::read_to_string(&etag_file).await.ok();
    let mut rb = node
        .files
        .get(format!("{}/v1/library/tracks/{id}/download{query}", node.base))
        .bearer_auth(&node.token);
    if let (true, Some(et)) = (have > 0, etag.as_deref()) {
        rb = rb
            .header(header::RANGE, format!("bytes={have}-"))
            .header(header::IF_RANGE, et.trim());
    }
    let mut resp = tokio::time::timeout(node.download_wait, rb.send())
        .await
        .map_err(|_| SyncError::TimedOut(format!("no answer for song {id}")))??;
    // Whether the answer continues the partial file, and the whole file's length if known
    let (append, total) = match resp.status() {
        StatusCode::ACCEPTED => return Ok(Got::Preparing),
        StatusCode::PARTIAL_CONTENT => match content_range(resp.headers()) {
            Some((first, total)) if first == have => (true, total),
            _ => {
                // Not the rest of what the device has: ask for the whole file next time
                let _ = tokio::fs::remove_file(&etag_file).await;
                return Err(SyncError::Format(format!(
                    "the node sent another part of song {id} than asked for"
                )));
            }
        },
        StatusCode::OK => (false, resp.content_length()),
        StatusCode::RANGE_NOT_SATISFIABLE => {
            // The partial file doesn't fit the node's any more: start again next time
            let _ = tokio::fs::remove_file(&part).await;
            let _ = tokio::fs::remove_file(&etag_file).await;
            return Err(SyncError::Status(
                416,
                "the partial download no longer fits".into(),
            ));
        }
        s => {
            let text = resp.text().await.unwrap_or_default();
            return Err(SyncError::Status(s.as_u16(), text.chars().take(200).collect()));
        }
    };
    // The manifest's size can be stale, and a chunked response has no size at all. Check the
    // actual response and every write. Count other partials, while replacing an old complete
    // copy only once against the cap (both copies still count against actual free disk space).
    let old_bytes = store
        .track_file(id)
        .and_then(|p| std::fs::metadata(p).ok())
        .map_or(0, |m| m.len());
    let base_bytes = download_bytes(store.dir())?
        .saturating_sub(have)
        .saturating_sub(old_bytes)
        .saturating_add(opts.other_bytes);
    let mut written = if append { have } else { 0 };
    let mut available = free_bytes(store.dir());
    if let Err(why) = fits(base_bytes, total.unwrap_or(written), opts.cap_bytes, None, 0).and_then(|()| {
        fits(
            0,
            total.unwrap_or(written).saturating_sub(written),
            None,
            available,
            opts.keep_free,
        )
    }) {
        return Ok(Got::Full(why));
    }
    if opts.should_stop() {
        return Ok(Got::Stopped);
    }
    if let Some(et) = resp.headers().get(header::ETAG).and_then(|v| v.to_str().ok()) {
        tokio::fs::write(&etag_file, et).await?;
    }
    let mut f = tokio::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .append(append)
        .truncate(!append)
        .open(&part)
        .await?;
    loop {
        let next = tokio::time::timeout(node.read_timeout, resp.chunk())
            .await
            .map_err(|_| SyncError::TimedOut(format!("song {id} stalled")))?;
        let Some(chunk) = next? else { break };
        if opts.should_stop() {
            f.flush().await?;
            return Ok(Got::Stopped);
        }
        let bytes = chunk.len() as u64;
        let free = match (available, free_bytes(store.dir())) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
        if let Err(why) = fits(
            base_bytes.saturating_add(written),
            bytes,
            opts.cap_bytes,
            free,
            opts.keep_free,
        ) {
            f.flush().await?;
            return Ok(Got::Full(why));
        }
        f.write_all(&chunk).await?;
        written = written.saturating_add(bytes);
        available = free.map(|n| n.saturating_sub(bytes));
    }
    f.flush().await?;
    f.sync_all().await?;
    drop(f);
    let bytes = tokio::fs::metadata(&part).await?.len();
    match total {
        Some(t) if bytes < t => {
            // Cut short: the partial file stays, and the next sync resumes it
            return Err(SyncError::Format(format!(
                "song {id} stopped at {bytes} of {t} bytes"
            )));
        }
        Some(t) if bytes > t => {
            let _ = tokio::fs::remove_file(&part).await;
            let _ = tokio::fs::remove_file(&etag_file).await;
            return Err(SyncError::Format(format!(
                "song {id} came to {bytes} bytes, not {t}"
            )));
        }
        _ => {}
    }
    tokio::fs::rename(&part, &dest).await?;
    let _ = tokio::fs::remove_file(&etag_file).await;
    Ok(Got::Done(KeptTrack {
        track,
        file: name,
        bytes,
        format,
    }))
}

/// Partial downloads (`<id>.<ext>.part`, `.etag`) of songs not in `wanted`.
async fn remove_stray_parts(store: &Store, wanted: &std::collections::BTreeSet<i64>) {
    let Ok(mut dir) = tokio::fs::read_dir(store.files_dir()).await else {
        return;
    };
    while let Ok(Some(e)) = dir.next_entry().await {
        let name = e.file_name().to_string_lossy().into_owned();
        if !(name.ends_with(".part") || name.ends_with(".etag")) {
            continue;
        }
        let id = name.split('.').next().and_then(|n| n.parse::<i64>().ok());
        if id.is_some_and(|id| !wanted.contains(&id)) {
            let _ = tokio::fs::remove_file(e.path()).await;
        }
    }
}

/// An album's cover, once per album; none is fine.
async fn fetch_cover(store: &Store, node: &Node, album: i64) -> Result<()> {
    if store.index().covers.contains_key(&album) {
        return Ok(());
    }
    let r = node
        .req(Method::GET, &format!("/v1/library/albums/{album}/cover"))
        .timeout(JSON_TIMEOUT)
        .send()
        .await?;
    if !r.status().is_success() {
        return Ok(());
    }
    let ext = match r
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
    {
        t if t.contains("png") => "png",
        t if t.contains("webp") => "webp",
        _ => "jpg",
    };
    let bytes = r.bytes().await?;
    let name = format!("{album}.{ext}");
    tokio::fs::write(store.art_dir().join(&name), &bytes).await?;
    store.update(|ix| {
        ix.covers.insert(album, name);
    })?;
    Ok(())
}

/// The web UI the node serves, kept for offline use (failures keep the previous copy). Each file's
/// `ETag` is kept beside it, so a file the node still has the same is not sent again: this runs at
/// every start of the app, next to the page loading the same files.
async fn cache_ui(store: &Store, node: &Node) {
    for (path, file) in UI_FILES {
        let (at, tag_at) = (
            store.ui_dir().join(file),
            store.ui_dir().join(format!("{file}.etag")),
        );
        let tag = match at.is_file() {
            true => tokio::fs::read_to_string(&tag_at).await.ok(),
            false => None,
        };
        let got = async {
            let mut rb = node.req(Method::GET, path).timeout(JSON_TIMEOUT);
            if let Some(tag) = tag.and_then(|t| header::HeaderValue::from_str(&t).ok()) {
                rb = rb.header(header::IF_NONE_MATCH, tag);
            }
            let r = rb.send().await?;
            if r.status() == StatusCode::NOT_MODIFIED {
                return Ok(None);
            }
            if !r.status().is_success() {
                return Err(SyncError::Status(r.status().as_u16(), String::new()));
            }
            let tag = r.headers().get(header::ETAG).cloned();
            Ok::<_, SyncError>(Some((r.bytes().await?, tag)))
        }
        .await;
        match got {
            Ok(None) => {}
            Ok(Some((b, tag))) => {
                let tmp = store.ui_dir().join(format!("{file}.tmp"));
                if tokio::fs::write(&tmp, &b).await.is_err() {
                    continue;
                }
                // The old tag goes before its file and the new one comes after: stopped in between,
                // the file is only fetched once more
                match tokio::fs::remove_file(&tag_at).await {
                    Err(e) if e.kind() != std::io::ErrorKind::NotFound => continue,
                    _ => {}
                }
                if tokio::fs::rename(&tmp, &at).await.is_ok() {
                    if let Some(tag) = tag.as_ref().and_then(|t| t.to_str().ok()) {
                        let _ = tokio::fs::write(&tag_at, tag).await;
                    }
                }
            }
            Err(e) => tracing::info!("offline: kept the old {file}: {e}"),
        }
    }
}

/// Tell the node what the device keeps and has. Songs whose file is gone (the system or the
/// person cleared it) are dropped from the index first, so the node asks for them again.
async fn put_manifest(store: &Store, node: &Node) -> Result<Value> {
    let files = store.files_dir();
    let gone: Vec<i64> = store
        .index()
        .tracks
        .iter()
        .filter(|(_, t)| !files.join(&t.file).is_file())
        .map(|(id, _)| *id)
        .collect();
    if !gone.is_empty() {
        tracing::info!("offline: {} kept songs lost their file", gone.len());
        store.update(|ix| {
            for id in &gone {
                ix.tracks.remove(id);
            }
        })?;
    }
    let ix = store.index();
    let have: Vec<Value> = ix
        .tracks
        .iter()
        .map(|(id, t)| {
            // The node's record of the file when it was fetched: the node compares it with its
            // record now, so a replaced or re-tagged file is fetched again
            json!({
                "track_id": id, "bytes": t.bytes, "format": t.format,
                "src_size": t.track.pointer("/file/size_bytes").and_then(Value::as_u64),
                "src_mtime": t.track.pointer("/file/mtime_unix").and_then(Value::as_i64),
            })
        })
        .collect();
    node.json(
        Method::PUT,
        &format!("/v1/devices/{}/downloads", ix.device_id),
        Some(json!({ "keep": ix.keep, "have": have })),
    )
    .await
}

/// One sync with the node. Per-song failures are in the report; an error means the node went
/// away (what was done so far is kept, and the next sync goes on from there).
pub async fn sync(store: &Store, node: &Node, opts: &SyncOptions) -> Result<SyncReport> {
    let info = node.get("/v1/info").await?;
    // Never another node's plays, hearts or keeps
    ensure_node(store, &info)?;
    let me = node.get("/v1/me").await.ok();
    let device = store.index().device_id;
    node.json(
        Method::PUT,
        &format!("/v1/devices/{device}"),
        Some(json!({ "name": opts.name, "kind": opts.kind })),
    )
    .await?;
    let mut report = SyncReport {
        sent: flush_queue(store, node, keeps_plays(me.as_ref())).await?,
        ..Default::default()
    };
    cache_ui(store, node).await;

    let manifest = put_manifest(store, node).await?;
    let ids = |k: &str| -> Vec<i64> {
        manifest
            .get(k)
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_i64().or_else(|| x.get("track_id").and_then(Value::as_i64)))
                    .collect()
            })
            .unwrap_or_default()
    };
    for id in ids("unkept") {
        if let Some(path) = store.track_file(id) {
            let _ = tokio::fs::remove_file(path).await;
        }
        store.update(|ix| ix.tracks.remove(&id))?;
        report.removed.push(id);
    }
    let format = store.index().keep.format;
    // The songs to fetch with their size (the original's), and what the screen shows meanwhile
    let wanted: Vec<(i64, u64, String)> = manifest
        .get("wanted")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|w| {
                    let id = w.as_i64().or_else(|| w.get("track_id").and_then(Value::as_i64))?;
                    let bytes = w.get("bytes").and_then(Value::as_u64).unwrap_or(0);
                    let title = w
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    Some((id, bytes, title))
                })
                .collect()
        })
        .unwrap_or_default();
    // Partial downloads of songs no longer wanted (let go, or kept no more) go
    remove_stray_parts(store, &wanted.iter().map(|w| w.0).collect()).await;
    let mut fin = Finish {
        opts,
        progress: Progress {
            running: true,
            wanted: wanted.len(),
            bytes_wanted: wanted.iter().map(|w| w.1).sum(),
            ..Progress::default()
        },
    };
    opts.tell(&fin.progress);
    for (id, _, title) in wanted {
        // What to keep changed meanwhile (Remove, Remove all, another limit): the next sync goes
        // on with the new list
        if opts.should_stop() {
            tracing::info!("offline: what to keep changed; this sync stops here");
            break;
        }
        fin.progress.current = Some(title);
        opts.tell(&fin.progress);
        let got = download(store, node, id, format.as_ref(), opts).await;
        fin.progress.current = None;
        match &got {
            Ok(Got::Done(k)) => {
                fin.progress.done += 1;
                fin.progress.bytes_done += k.bytes;
            }
            Ok(Got::Preparing) => fin.progress.preparing += 1,
            Ok(Got::Full(_)) | Ok(Got::Stopped) => {}
            Err(_) => fin.progress.failed += 1,
        }
        match got {
            Ok(Got::Done(kept)) => {
                let album = kept.track.pointer("/album/id").and_then(Value::as_i64);
                let old = store.update(|ix| ix.tracks.insert(id, kept.clone()))?;
                if let Some(old) = old.filter(|o| o.file != kept.file) {
                    let _ = tokio::fs::remove_file(store.files_dir().join(old.file)).await;
                }
                if let Some(a) = album {
                    let _ = fetch_cover(store, node, a).await;
                }
                report.downloaded.push(id);
            }
            Ok(Got::Preparing) => report.preparing.push(id),
            Ok(Got::Full(why)) => {
                fin.progress.full = Some(why.clone());
                report.full = Some(why);
                break;
            }
            Ok(Got::Stopped) => break,
            Err(e @ SyncError::Unreachable(_)) => return Err(e),
            Err(e) => report.failed.push((id, e.to_string())),
        }
        opts.tell(&fin.progress);
    }
    // Covers for songs kept before a cover could be fetched
    let albums: Vec<i64> = store
        .index()
        .tracks
        .values()
        .filter_map(|t| t.track.pointer("/album/id").and_then(Value::as_i64))
        .collect();
    for a in albums {
        let _ = fetch_cover(store, node, a).await;
    }

    let ix = store.index();
    let keep = ix.keep;
    let mut playlists = std::collections::BTreeMap::new();
    for p in &keep.playlists {
        match node.get(&format!("/v1/playlists/{p}")).await {
            Ok(v) => {
                playlists.insert(p.clone(), v);
            }
            Err(e @ SyncError::Unreachable(_)) => return Err(e),
            // Deleted on the node: nothing to keep
            Err(SyncError::Status(404, _)) => {}
            // Anything else may pass: keep what the device had
            Err(e) => {
                tracing::info!("offline: kept the old playlist {p}: {e}");
                if let Some(old) = ix.playlists.get(p) {
                    playlists.insert(p.clone(), old.clone());
                }
            }
        }
    }
    let favourites = if keep.favourites {
        Some(node.get("/v1/favourites").await?)
    } else {
        None
    };
    store.update(|ix| {
        ix.playlists = playlists;
        ix.favourites = favourites;
        ix.node = Some(info);
        ix.me = me;
    })?;
    // Tell the node what the device has now
    put_manifest(store, node).await?;
    store.update(|ix| ix.synced_at = Some(now()))?;
    // The final notification sees the completed files AND collection metadata. The guard still
    // reports completion on every early error, with whatever state was actually saved.
    drop(fin);
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extensions() {
        assert_eq!(ext_of("flac"), "flac");
        assert_eq!(ext_of("alac"), "m4a");
        assert_eq!(ext_of("vorbis"), "ogg");
        assert_eq!(ext_of("../x"), "bin");
        assert_eq!(ext_of(""), "bin");
    }

    #[test]
    fn content_ranges() {
        let h = |v: &str| {
            let mut m = header::HeaderMap::new();
            m.insert(header::CONTENT_RANGE, v.parse().unwrap());
            m
        };
        assert_eq!(content_range(&h("bytes 300-999/1000")), Some((300, Some(1000))));
        assert_eq!(content_range(&h("bytes 300-999/*")), Some((300, Some(1000))));
        assert_eq!(content_range(&h("bytes 300-999/500")), None);
        assert_eq!(content_range(&h("bytes 9-3/10")), None);
        assert_eq!(content_range(&h("bytes */1000")), None);
        assert_eq!(content_range(&header::HeaderMap::new()), None);
    }

    #[test]
    fn what_is_refused_for_good() {
        assert!(refused_for_good(&SyncError::Status(404, String::new())));
        assert!(refused_for_good(&SyncError::Status(400, String::new())));
        assert!(!refused_for_good(&SyncError::Status(401, String::new())));
        assert!(
            !refused_for_good(&SyncError::Status(409, String::new())),
            "a listener not connected yet"
        );
        assert!(!refused_for_good(&SyncError::Status(503, String::new())));
        assert!(
            refused_for_good(&SyncError::Status(422, String::new())),
            "a listener's homeserver won't take it"
        );
        assert!(!refused_for_good(&SyncError::Status(502, String::new())));
        assert!(!refused_for_good(&SyncError::Unreachable(String::new())));
    }
}
