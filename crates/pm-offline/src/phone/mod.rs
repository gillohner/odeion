//! Phone mode: the app without a node. A server on `127.0.0.1` serves the web UI the app carries
//! ([`ui`]) and the node's `/v1` routes the UI needs, in the node's shapes, from this phone:
//! search, item pages and streams of the person's own TIDAL and Qobuz (`pm-sources`, the same
//! code the node runs), played by the app's own player. `GET /v1/info` says `mode: "phone"` and
//! lists what it can do (`capabilities`); the UI shows only that.
//!
//! The server takes requests only for itself by name (as the offline server) and only with the
//! key it made at start ([`Phone::key`]): the app hands that key to the page it opens, as it hands
//! a node's token to the node's page. Other apps on the phone can reach `127.0.0.1` too.

pub mod account;
pub mod ai;
pub mod artist;
pub mod collections;
pub mod data;
pub mod describe;
pub mod files;
pub mod home;
pub mod item;
pub mod library;
pub mod lyrics;
pub mod media_servers;
pub mod qobuz;
pub mod radio_podcasts;
pub mod search;
pub mod smart;
pub mod song_ids;
pub mod song_suggestions;
pub mod songs;
pub mod store;
pub mod stream;
pub mod suggested;
pub mod svc_downloads;
pub mod tags;
pub mod tidal;
pub mod ui;
pub mod vault;
pub mod youtube;

#[cfg(test)]
mod stalled;

use crate::server::new_key;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{any, delete, get, post, put};
use axum::{Json, Router};
use pm_sources::tidal::full::{BrowserClient, Client};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;

/// What phone mode can do in this version (`GET /v1/info` `capabilities`).
pub const CAPABILITIES: &[&str] = &[
    "search",
    "items",
    "sources",
    "radio",
    "podcasts",
    "bookmarks",
    "collections",
    "tags",
    "listens",
    "songs",
    "add-songs",
    "homeserver-files",
    "service-library",
    "home",
    "service-downloads",
    "lyrics",
    "suggested-tags",
    "ai",
];

pub(crate) fn err(status: StatusCode, msg: &str) -> Response {
    (status, Json(json!({ "error": msg }))).into_response()
}

pub(crate) fn source_err(e: pm_sources::SourceError) -> Response {
    err(e.status, &e.message)
}

/// Where TIDAL is reached (tests point it at a mock) and the clients this build carries.
#[derive(Clone)]
pub struct TidalConf {
    pub auth_base: String,
    pub login_base: String,
    pub v1_base: String,
    pub browser: Option<BrowserClient>,
    pub device: Option<Client>,
}

impl Default for TidalConf {
    fn default() -> Self {
        Self {
            auth_base: "https://auth.tidal.com".into(),
            login_base: "https://login.tidal.com".into(),
            v1_base: "https://api.tidal.com/v1".into(),
            browser: BrowserClient::built_in(),
            device: pm_sources::tidal::built_in_device_client().map(|(id, secret)| Client {
                id,
                secret,
                from: "builtin".into(),
            }),
        }
    }
}

/// How the app starts phone mode.
pub struct Config {
    /// The app's own folder for phone mode, one per person (`<app data>/phone/<pubky>`): their
    /// sign-ins never meet another person's.
    pub dir: PathBuf,
    /// Where TIDAL tracks are cached while they play (the app's cache folder, which the system
    /// may empty).
    pub cache: PathBuf,
    /// The app's version (`/v1/info`).
    pub version: String,
    /// The person's Pubky (z32), from their Ring sign-in.
    pub pubky: Option<String>,
    pub tidal: TidalConf,
}

type NetworkProbe = Arc<dyn Fn() -> NetworkIdentity + Send + Sync>;

/// Coarse OS network identity used to gate plain `http://` personal media servers across roaming.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct NetworkIdentity {
    /// Stable per-network fingerprint when the OS can distinguish networks (`Some`), else `None`.
    pub fingerprint: Option<String>,
    /// Coarse OS network handle or epoch so ephemeral trust on an unidentifiable network resets on switch.
    pub handle: Option<String>,
}

impl From<(Option<String>, Option<String>)> for NetworkIdentity {
    fn from((fingerprint, handle): (Option<String>, Option<String>)) -> Self {
        Self { fingerprint, handle }
    }
}

pub struct Phone {
    pub(crate) dir: PathBuf,
    key: String,
    pub(crate) store: Arc<store::FileStore>,
    pub(crate) http: reqwest::Client,
    pub(crate) tidal: TidalConf,
    version: String,
    pubky: Option<String>,
    pub(crate) streams: stream::Streams,
    /// Songs downloaded from TIDAL and Qobuz into the songs ([`svc_downloads`]).
    pub(crate) downloads: svc_downloads::Downloads,
    /// Songs added to the phone.
    pub(crate) songs: songs::Songs,
    /// Cached names of bookmarked links (`bookmark-names.json`, separate from `data.json`).
    pub(crate) names: describe::NameCache,
    /// Cached lyrics from LRCLIB.
    pub(crate) lyrics: lyrics::Cache,
    /// The TIDAL and Qobuz artists looked at lately, with their songs (in memory only).
    pub(crate) artists: artist::Artists,
    /// LRCLIB origin (tests point it at a mock server).
    pub(crate) lrclib_base: std::sync::RwLock<String>,
    /// The person's Pubky account, once its session is restored.
    account: tokio::sync::RwLock<Option<Arc<account::Account>>>,
    /// Asks the vault sync to run now (a sign-in made or ended here).
    sync_now: Arc<tokio::sync::Notify>,
    /// A Bookmark, listen or quality change waits to be written (that alone, no vault pass).
    data_now: Arc<tokio::sync::Notify>,
    /// One vault step at a time.
    pub(crate) vault_lock: tokio::sync::Mutex<()>,
    /// One TIDAL renewal at a time, through the vault or here (`tidal::session`).
    pub(crate) tidal_renewal: tokio::sync::Mutex<()>,
    /// One streaming-quality step at a time (never held across an await): a quality set here
    /// with its write queued, or one from another device applied (`data::apply_if_newer`), so a
    /// sync never applies another device's quality between the two halves of a change here.
    pub(crate) quality_lock: std::sync::Mutex<()>,
    /// Whether the person's homeserver is the one installed with their node, as last known.
    pub(crate) bundled_here: std::sync::Mutex<Option<bool>>,
    /// Songs being copied to the homeserver.
    pub(crate) copier: files::Copier,
    /// One change at a time to what the phone keeps of the person's data (`data.json`).
    pub(crate) data_lock: std::sync::Mutex<()>,
    /// A TIDAL renewal the phone couldn't save yet (`tidal::session` saves it at the next try).
    pub(crate) tidal_unsaved: std::sync::Mutex<Option<tidal::Unsaved>>,
    /// How long one TIDAL renewal request may take ([`tidal::RENEW_FOR`]; tests shorten it).
    pub(crate) tidal_renew_for_ms: std::sync::atomic::AtomicU64,
    /// MusicBrainz web service origin (tests point it at a mock server).
    pub(crate) mb_base: std::sync::RwLock<String>,
    /// Pinakes base URL (the default, or the person's; tests override) and epoch behind ONE lock.
    pinakes: std::sync::RwLock<PinakesState>,
    /// Prevents concurrent background suggested-tag passes.
    pub(crate) suggested_busy: std::sync::atomic::AtomicBool,
    /// The slow resolves for suggested tags since the app started.
    pub(crate) suggested_resolves: std::sync::atomic::AtomicU32,
    /// The app is off the screen ([`Phone::set_on_screen`]), and suggested tags wait for it.
    pub(crate) off_screen: std::sync::atomic::AtomicBool,
    pub(crate) suggested_waits: std::sync::atomic::AtomicBool,
    /// Whether phone mode was left, and whether its sync runs.
    life: std::sync::Mutex<Life>,
    /// Last data sync failure message (e.g. homeserver unreachable or missing permission).
    pub(crate) sync_error: std::sync::Mutex<Option<String>>,
    /// Capabilities missing from the restored Pubky session relative to `PHONE_CAPABILITIES`.
    pub(crate) missing_caps: std::sync::Mutex<Vec<String>>,
    /// In-flight AI request (at most one on this phone; Stop cancels via watch).
    pub(crate) ai_inflight: std::sync::Mutex<Option<(u64, tokio::sync::watch::Sender<bool>)>>,
    pub(crate) ai_req_seq: std::sync::atomic::AtomicU64,
    pub(crate) ai_timeout: std::sync::RwLock<std::time::Duration>,
    hs_override: std::sync::OnceLock<pm_pubky::homeserver::NodeHomeserver>,
    /// Port this phone backend serves on (`127.0.0.1:<port>`).
    listen_port: std::sync::atomic::AtomicU16,
    /// Waiting Qobuz browser sign-in (one at a time, in memory only).
    pub(crate) qobuz_pending: std::sync::Mutex<Option<qobuz::PhonePending>>,
    /// Pending Plex PIN sign-ins keyed by PIN id, owning the single baseline and gated HTTP
    /// client created in `plex_start_pin`.
    pub(crate) plex_pins: std::sync::Mutex<Vec<(u64, media_servers::PendingPlexPin)>>,
    nexus_notice: std::sync::RwLock<Option<pm_pubky::NexusNotice>>,
    sources_lock: std::sync::Mutex<()>,
    network_probe: std::sync::RwLock<NetworkProbe>,
    network_probe_set: std::sync::atomic::AtomicBool,
    #[cfg(test)]
    pub(crate) gate_all_plain_http: std::sync::atomic::AtomicBool,
    pub(crate) ephemeral_net_trust: std::sync::Mutex<std::collections::HashMap<String, Option<String>>>,
    media_net: std::sync::Mutex<MediaNetPool>,
    pub(crate) archive_base: std::sync::RwLock<String>,
    pub(crate) audius_base: std::sync::RwLock<String>,
    pub(crate) jamendo: pm_sources::jamendo::SharedEndpoints,
    pub(crate) podcasts_lock: std::sync::Mutex<()>,
    pub(crate) radio_dir_base: std::sync::RwLock<String>,
    pub(crate) somafm_url: std::sync::RwLock<String>,
    pub(crate) itunes_base: std::sync::RwLock<String>,
    pub(crate) test_origins: pm_sources::guarded::TestAllow,
    pub(crate) guarded_http: reqwest::Client,
    pub(crate) guarded_radio_http: reqwest::Client,
    guarded_blocking_http: GuardedBlockingClient,
    pub(crate) plex_tv_base: std::sync::RwLock<String>,
    youtube_backend: std::sync::RwLock<Option<Arc<dyn pm_sources::youtube::Backend>>>,
    youtube_bases: std::sync::RwLock<pm_sources::youtube::SearchBases>,
    pub(crate) youtube_update_lock: tokio::sync::Mutex<()>,
    youtube_ops: std::sync::Mutex<Vec<(u64, pm_sources::youtube::Cancel)>>,
    youtube_op_seq: std::sync::atomic::AtomicU64,
    #[cfg(any(test, feature = "test-hooks"))]
    youtube_pre_register_hook: std::sync::Mutex<Option<Arc<YoutubePreRegisterHook>>>,
}

#[cfg(any(test, feature = "test-hooks"))]
/// Test-only async pause point inserted after handler entry checks and right before
/// `register_youtube_op`, so integration tests can drive close/reopen deterministically.
#[derive(Default)]
pub struct YoutubePreRegisterHook {
    entered: std::sync::atomic::AtomicUsize,
    arrived: tokio::sync::Notify,
    released: std::sync::atomic::AtomicBool,
    gate: tokio::sync::Notify,
}

#[cfg(any(test, feature = "test-hooks"))]
impl YoutubePreRegisterHook {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub async fn wait_entered(&self, n: usize) {
        loop {
            let ntf = self.arrived.notified();
            if self.entered.load(std::sync::atomic::Ordering::SeqCst) >= n {
                return;
            }
            ntf.await;
        }
    }

    pub fn release(&self) {
        self.released.store(true, std::sync::atomic::Ordering::SeqCst);
        self.gate.notify_waiters();
    }

    pub async fn pause(&self) {
        self.entered.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.arrived.notify_waiters();
        loop {
            let ntf = self.gate.notified();
            if self.released.load(std::sync::atomic::Ordering::SeqCst) {
                return;
            }
            ntf.await;
        }
    }
}

pub(crate) struct YoutubeOpGuard<'a> {
    phone: &'a Phone,
    id: u64,
}

impl Drop for YoutubeOpGuard<'_> {
    fn drop(&mut self) {
        let mut ops = self.phone.youtube_ops.lock().unwrap_or_else(|e| e.into_inner());
        ops.retain(|(id, _)| *id != self.id);
    }
}

/// Offloads `reqwest::blocking::Client::drop` (`h.join()`) off Tokio async worker threads.
#[derive(Default)]
struct GuardedBlockingClient(std::sync::OnceLock<reqwest::blocking::Client>);

#[derive(Default)]
struct MediaNetPool {
    generation: u64,
    last_net: Option<NetworkIdentity>,
    async_clients: std::collections::HashMap<(String, u64), reqwest::Client>,
    blocking_clients: std::collections::HashMap<(String, u64), reqwest::blocking::Client>,
}

fn drop_blocking_clients(clients: Vec<reqwest::blocking::Client>) {
    if clients.is_empty() {
        return;
    }
    if tokio::runtime::Handle::try_current().is_ok() {
        std::thread::spawn(move || drop(clients));
    } else {
        drop(clients);
    }
}

impl Drop for MediaNetPool {
    fn drop(&mut self) {
        self.async_clients.clear();
        let clients: Vec<_> = self.blocking_clients.drain().map(|(_, c)| c).collect();
        drop_blocking_clients(clients);
    }
}

impl Drop for GuardedBlockingClient {
    fn drop(&mut self) {
        if let Some(client) = self.0.take() {
            if tokio::runtime::Handle::try_current().is_ok() {
                std::thread::spawn(move || drop(client));
            } else {
                drop(client);
            }
        }
    }
}

#[derive(Default, Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ActiveSources {
    pub tidal: bool,
    pub qobuz: bool,
    pub jamendo: bool,
    pub audius: bool,
    pub archive: bool,
    pub subsonic: bool,
    pub jellyfin: bool,
    pub plex: bool,
    pub podcasts: bool,
    pub radio: bool,
    pub youtube: bool,
}

impl ActiveSources {
    pub(crate) fn has(&self, svc: &str) -> bool {
        match svc {
            "tidal" => self.tidal,
            "qobuz" => self.qobuz,
            "jamendo" => self.jamendo,
            "audius" => self.audius,
            "archive" => self.archive,
            "subsonic" => self.subsonic,
            "jellyfin" => self.jellyfin,
            "plex" => self.plex,
            "podcasts" => self.podcasts,
            "radio" => self.radio,
            "youtube" => self.youtube,
            _ => false,
        }
    }

    pub(crate) fn any(&self) -> bool {
        self.tidal
            || self.qobuz
            || self.jamendo
            || self.audius
            || self.archive
            || self.subsonic
            || self.jellyfin
            || self.plex
            || self.podcasts
            || self.radio
            || self.youtube
    }

    pub(crate) fn cache_key(&self) -> String {
        format!(
            "{}{}{}{}{}{}{}{}{}{}{}",
            u8::from(self.tidal),
            u8::from(self.qobuz),
            u8::from(self.jamendo),
            u8::from(self.audius),
            u8::from(self.archive),
            u8::from(self.subsonic),
            u8::from(self.jellyfin),
            u8::from(self.plex),
            u8::from(self.podcasts),
            u8::from(self.radio),
            u8::from(self.youtube)
        )
    }
}

#[derive(Clone)]
struct PinakesState {
    epoch: u64,
    base: String,
}

#[derive(Default)]
struct Life {
    /// Phone mode was left ([`Phone::close`]) and not opened again.
    closed: bool,
    /// The sync loop runs (one at a time, also after phone mode was opened again).
    syncing: bool,
    /// Counts the starts after phone mode was left: a Pubky session restored for an earlier
    /// start is not kept.
    opened: u64,
    /// Bumped on every [`Phone::close`]; pre-close YouTube requests bind the entry value and are
    /// rejected if `serve` reopens phone mode before they register.
    youtube_gen: u64,
}

/// The phone backends alive now, one per person's folder ([`Phone::open`]).
static OPEN: std::sync::Mutex<Vec<(PathBuf, std::sync::Weak<Phone>)>> = std::sync::Mutex::new(Vec::new());

/// Where the phone notes the set-aside copies the person was told of ([`Phone::set_aside_seen`]).
const SET_ASIDE_TOLD: &str = "phone.set_aside_told";

impl Phone {
    pub(crate) fn guarded_blocking_client(&self) -> &reqwest::blocking::Client {
        self.guarded_blocking_http.0.get_or_init(|| {
            pm_sources::guarded::blocking_client(
                std::time::Duration::from_secs(120),
                self.test_origins.clone(),
            )
        })
    }

    /// Phone mode for the person whose folder is `c.dir`. While a backend for that folder is still
    /// alive (phone mode was left, and a renewal, a sync step or a request of it still runs), that
    /// one comes back: one backend per folder, so two never hold their own copies of the sign-ins
    /// and write them over each other's.
    pub fn open(c: Config) -> std::io::Result<Arc<Self>> {
        let mut open = OPEN.lock().unwrap_or_else(|e| e.into_inner());
        open.retain(|(_, w)| w.strong_count() > 0);
        if let Some(p) = open
            .iter()
            .find(|(d, _)| *d == c.dir)
            .and_then(|(_, w)| w.upgrade())
        {
            tracing::info!("phone mode: the backend still running for this person is used again");
            return Ok(p);
        }
        let p = Self::new(c)?;
        open.push((p.dir.clone(), Arc::downgrade(&p)));
        Ok(p)
    }

    fn new(c: Config) -> std::io::Result<Arc<Self>> {
        let store = Arc::new(store::FileStore::open(&c.dir)?);
        let streams = stream::Streams::open(&c.cache)?;
        let songs = songs::Songs::open(&c.dir)?;
        let names = describe::NameCache::open(&c.dir);
        let lyrics = lyrics::Cache::open(&c.dir);
        let http = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(10))
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .map_err(std::io::Error::other)?;
        let test_origins = pm_sources::guarded::TestAllow::default();
        let guarded_http =
            pm_sources::guarded::async_client(Some(std::time::Duration::from_secs(30)), test_origins.clone());
        let guarded_radio_http = pm_sources::guarded::async_client(None, test_origins.clone());
        let p = Arc::new(Self {
            dir: c.dir,
            key: new_key(),
            store,
            http,
            tidal: c.tidal,
            version: c.version,
            pubky: c.pubky,
            streams,
            downloads: Default::default(),
            songs,
            names,
            lyrics,
            artists: Default::default(),
            lrclib_base: std::sync::RwLock::new(pm_sources::lrclib::DEFAULT_BASE.into()),
            account: Default::default(),
            sync_now: Default::default(),
            data_now: Default::default(),
            vault_lock: Default::default(),
            tidal_renewal: Default::default(),
            quality_lock: Default::default(),
            data_lock: Default::default(),
            bundled_here: Default::default(),
            copier: Default::default(),
            tidal_unsaved: Default::default(),
            tidal_renew_for_ms: (tidal::RENEW_FOR.as_millis() as u64).into(),
            mb_base: std::sync::RwLock::new(pm_library::musicbrainz::DEFAULT_BASE.into()),
            pinakes: std::sync::RwLock::new(PinakesState {
                epoch: 0,
                base: pm_pubky::config::DEFAULT_PINAKES_BASE.into(),
            }),
            suggested_busy: std::sync::atomic::AtomicBool::new(false),
            suggested_resolves: Default::default(),
            off_screen: Default::default(),
            suggested_waits: Default::default(),
            life: Default::default(),
            sync_error: Default::default(),
            missing_caps: Default::default(),
            ai_inflight: Default::default(),
            ai_req_seq: Default::default(),
            ai_timeout: std::sync::RwLock::new(pm_pubky::ai::AI_DEFAULT_TIMEOUT),
            hs_override: std::sync::OnceLock::new(),
            listen_port: std::sync::atomic::AtomicU16::new(0),
            qobuz_pending: std::sync::Mutex::new(None),
            plex_pins: std::sync::Mutex::new(Vec::new()),
            nexus_notice: std::sync::RwLock::new(None),
            sources_lock: std::sync::Mutex::new(()),
            network_probe: std::sync::RwLock::new(Arc::new(NetworkIdentity::default)),
            network_probe_set: std::sync::atomic::AtomicBool::new(false),
            #[cfg(test)]
            gate_all_plain_http: std::sync::atomic::AtomicBool::new(false),
            ephemeral_net_trust: Default::default(),
            media_net: Default::default(),
            archive_base: std::sync::RwLock::new(pm_sources::archive::DEFAULT_BASE.into()),
            audius_base: std::sync::RwLock::new(String::new()),
            jamendo: Default::default(),
            podcasts_lock: std::sync::Mutex::new(()),
            radio_dir_base: std::sync::RwLock::new(pm_sources::radio::DEFAULT_DIRECTORY.into()),
            somafm_url: std::sync::RwLock::new(pm_sources::radio::DEFAULT_SOMAFM.into()),
            itunes_base: std::sync::RwLock::new(pm_sources::podcasts::DEFAULT_ITUNES.into()),
            test_origins,
            guarded_http,
            guarded_radio_http,
            guarded_blocking_http: Default::default(),
            plex_tv_base: std::sync::RwLock::new(pm_sources::plex::PLEX_TV.into()),
            youtube_backend: Default::default(),
            youtube_bases: Default::default(),
            youtube_update_lock: Default::default(),
            youtube_ops: Default::default(),
            youtube_op_seq: Default::default(),
            #[cfg(any(test, feature = "test-hooks"))]
            youtube_pre_register_hook: Default::default(),
        });
        if p.songs.needs_repair() {
            // Songs kept before their length could be read (they showed 0:00): worked out beside
            // everything else. It ends with phone mode: nobody else holds the backend then
            let phone = p.clone();
            p.songs.repair_starts();
            let started = std::thread::Builder::new()
                .name("phone-songs-repair".into())
                .spawn(move || {
                    phone
                        .songs
                        .repair_missing_durations(&|| Arc::strong_count(&phone) > 1);
                });
            if let Err(e) = started {
                tracing::warn!("phone mode: the songs' lengths wait for the next start: {e}");
                p.songs.repair_missing_durations(&|| false);
            }
        }
        if let Ok(l) = data::load(&p) {
            if let Some(saved) = l
                .suggested_pinakes_base
                .as_deref()
                .map(pm_pubky::config::current_pinakes_base)
                .filter(|s| !s.is_empty())
            {
                p.pinakes.write().unwrap().base = saved.to_string();
            }
        }
        Ok(p)
    }

    pub(crate) fn pinakes_snapshot(&self) -> (u64, String) {
        let g = self.pinakes.read().unwrap();
        (g.epoch, g.base.clone())
    }

    pub(crate) fn pinakes_epoch(&self) -> u64 {
        self.pinakes.read().unwrap().epoch
    }

    pub(crate) fn switch_pinakes_base(&self, base: &str) {
        let next = base.trim().trim_end_matches('/').to_string();
        let mut g = self.pinakes.write().unwrap();
        g.epoch = g.epoch.saturating_add(1);
        g.base = next;
    }

    /// Override Pinakes base URL (used in tests and settings switches).
    pub fn set_pinakes_base(&self, base: &str) {
        let next = base.trim().trim_end_matches('/').to_string();
        let mut g = self.pinakes.write().unwrap();
        if g.base != next {
            g.epoch = g.epoch.saturating_add(1);
            g.base = next;
            home::clear_cache();
        }
    }

    pub fn set_archive_base(&self, base: &str) {
        self.test_origins.allow_origin(base);
        *self.archive_base.write().unwrap() = base.trim().trim_end_matches('/').to_string();
    }

    pub fn set_audius_base(&self, base: &str) {
        self.test_origins.allow_origin(base);
        *self.audius_base.write().unwrap() = base.trim().trim_end_matches('/').to_string();
    }

    pub fn set_jamendo(&self, base: &str, client_id: &str) {
        self.test_origins.allow_origin(base);
        let mut g = self.jamendo.write().unwrap();
        g.base = base.trim().trim_end_matches('/').to_string();
        g.creds.client_id = client_id.trim().to_string();
    }

    pub fn set_radio_bases(&self, dir_base: &str, somafm_url: &str) {
        self.test_origins.allow_origin(dir_base);
        self.test_origins.allow_origin(somafm_url);
        *self.radio_dir_base.write().unwrap() = dir_base.trim().trim_end_matches('/').to_string();
        *self.somafm_url.write().unwrap() = somafm_url.trim().to_string();
    }

    pub fn set_itunes_base(&self, base: &str) {
        self.test_origins.allow_origin(base);
        *self.itunes_base.write().unwrap() = base.trim().to_string();
    }

    pub fn set_plex_tv(&self, base: &str) {
        *self.plex_tv_base.write().unwrap() = base.trim().trim_end_matches('/').to_string();
    }

    pub fn set_youtube_backend(&self, backend: Option<Arc<dyn pm_sources::youtube::Backend>>) {
        self.cancel_youtube_ops();
        self.names.set_youtube_available(backend.is_some());
        *self.youtube_backend.write().unwrap() = backend;
    }

    #[cfg(any(test, feature = "test-hooks"))]
    pub fn set_youtube_pre_register_hook(&self, hook: Option<Arc<YoutubePreRegisterHook>>) {
        *self
            .youtube_pre_register_hook
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = hook;
    }

    #[cfg(any(test, feature = "test-hooks"))]
    pub(crate) async fn wait_youtube_pre_register(&self) {
        let hook = self
            .youtube_pre_register_hook
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(h) = hook {
            h.pause().await;
        }
    }

    pub(crate) fn youtube_open_gen(&self) -> Option<u64> {
        let l = self.life.lock().unwrap_or_else(|e| e.into_inner());
        (!l.closed).then_some(l.youtube_gen)
    }

    pub(crate) fn is_youtube_open_gen(&self, gen: Option<u64>) -> bool {
        let Some(g) = gen else {
            return false;
        };
        let l = self.life.lock().unwrap_or_else(|e| e.into_inner());
        !l.closed && l.youtube_gen == g
    }

    pub(crate) fn register_youtube_op(
        &self,
        cancel: &pm_sources::youtube::Cancel,
        expected_gen: Option<u64>,
    ) -> YoutubeOpGuard<'_> {
        let id = self
            .youtube_op_seq
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        self.youtube_ops
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push((id, cancel.clone()));
        // Serialize with `Phone::close`: `close` marks `life.closed = true` and bumps `youtube_gen`
        // before locking `youtube_ops`, so checking `is_youtube_open_gen(expected_gen)` after
        // inserting rejects both closed phones and pre-close requests resumed after a reopen.
        if !self.is_youtube_open_gen(expected_gen) {
            cancel.cancel();
        }
        YoutubeOpGuard { phone: self, id }
    }

    pub(crate) fn cancel_youtube_ops(&self) {
        let ops: Vec<pm_sources::youtube::Cancel> = self
            .youtube_ops
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(|(_, c)| c.clone())
            .collect();
        for c in ops {
            c.cancel();
        }
    }

    pub fn set_youtube_bases(&self, bases: pm_sources::youtube::SearchBases) {
        if let Some(u) = &bases.music_base {
            self.test_origins.allow_origin(u);
        }
        if let Some(u) = &bases.web_base {
            self.test_origins.allow_origin(u);
        }
        if let Some(u) = &bases.watch_base {
            self.test_origins.allow_origin(u);
        }
        if let Some(u) = &bases.releases_base {
            self.test_origins.allow_origin(u);
        }
        *self.youtube_bases.write().unwrap() = bases;
    }

    pub fn youtube_override_path(&self) -> PathBuf {
        youtube::override_zip_path(self)
    }

    pub fn test_origins(&self) -> &pm_sources::guarded::TestAllow {
        &self.test_origins
    }

    pub(crate) fn youtube_available(&self) -> bool {
        self.youtube_backend.read().unwrap().is_some()
    }

    pub(crate) fn youtube_backend(&self) -> Option<Arc<dyn pm_sources::youtube::Backend>> {
        self.youtube_backend.read().unwrap().clone()
    }

    pub(crate) fn youtube_bases(&self) -> pm_sources::youtube::SearchBases {
        self.youtube_bases.read().unwrap().clone()
    }

    pub(crate) fn jamendo_configured(&self) -> bool {
        self.jamendo.read().unwrap().creds.configured()
    }

    pub(crate) fn source_enabled(&self, id: &str) -> bool {
        if id == pm_sources::youtube::SOURCE_ID {
            return youtube::is_enabled(self);
        }
        if !PHONE_SOURCES.contains(&id) {
            return false;
        }
        let off: Vec<String> = pm_sources::SessionStore::get(self.store.as_ref(), SOURCES_OFF_KEY)
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default();
        !off.iter().any(|x| x == id)
    }

    pub(crate) fn set_source_enabled(&self, id: &str, enabled: bool) -> Result<(), pm_sources::SourceError> {
        if id == pm_sources::youtube::SOURCE_ID {
            youtube::set_enabled(self, enabled)?;
            home::clear_cache();
            return Ok(());
        }
        if !PHONE_SOURCES.contains(&id) {
            return Err(pm_sources::SourceError::not_found(format!("unknown source {id}")));
        }
        {
            let _g = self.sources_lock.lock().unwrap_or_else(|e| e.into_inner());
            let mut off: Vec<String> = pm_sources::SessionStore::get(self.store.as_ref(), SOURCES_OFF_KEY)
                .and_then(|raw| serde_json::from_str(&raw).ok())
                .unwrap_or_default();
            if enabled {
                off.retain(|x| x != id);
            } else if !off.iter().any(|x| x == id) {
                off.push(id.to_string());
            }
            let val = if off.is_empty() {
                None
            } else {
                Some(serde_json::to_string(&off).map_err(|e| {
                    pm_sources::SourceError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
                })?)
            };
            self.store.put(SOURCES_OFF_KEY, val.as_deref()).map_err(|e| {
                pm_sources::SourceError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
            })?;
        }
        if !enabled && id == pm_sources::plex::SOURCE_ID {
            self.plex_pins.lock().unwrap_or_else(|e| e.into_inner()).clear();
        }
        home::clear_cache();
        Ok(())
    }

    pub(crate) fn ensure_source_on(&self, id: &str) -> Result<(), pm_sources::SourceError> {
        if id == pm_sources::jamendo::SOURCE_ID && !self.jamendo_configured() {
            return Err(pm_sources::SourceError::not_found(
                "this build has no built-in Jamendo app",
            ));
        }
        if id == pm_sources::youtube::SOURCE_ID && !self.youtube_available() {
            return Err(pm_sources::SourceError::not_found(
                "YouTube runtime is not included in this build",
            ));
        }
        if self.source_enabled(id) {
            Ok(())
        } else {
            Err(pm_sources::SourceError::not_found(format!(
                "{id} is turned off in Settings › Music services"
            )))
        }
    }

    pub(crate) fn is_source_active(&self, id: &str) -> bool {
        if !self.source_enabled(id) {
            return false;
        }
        match id {
            "tidal" => tidal::streams(self),
            "qobuz" => qobuz::streams(self),
            "jamendo" => self.jamendo_configured(),
            "subsonic" => media_servers::subsonic_streams(self),
            "jellyfin" => media_servers::jellyfin_streams(self),
            "plex" => media_servers::plex_streams(self),
            "audius" | "archive" | "podcasts" | "radio" | "youtube" => true,
            _ => false,
        }
    }

    pub(crate) fn active_sources(&self) -> ActiveSources {
        ActiveSources {
            tidal: self.is_source_active("tidal"),
            qobuz: self.is_source_active("qobuz"),
            jamendo: self.is_source_active("jamendo"),
            audius: self.is_source_active("audius"),
            archive: self.is_source_active("archive"),
            subsonic: self.is_source_active("subsonic"),
            jellyfin: self.is_source_active("jellyfin"),
            plex: self.is_source_active("plex"),
            podcasts: self.is_source_active("podcasts"),
            radio: self.is_source_active("radio"),
            youtube: self.is_source_active("youtube"),
        }
    }

    fn source_row_for(&self, id: &str) -> Option<Value> {
        match id {
            "tidal" => Some(tidal::source_row(self)),
            "qobuz" => Some(qobuz::source_row(self)),
            "jamendo" => self.jamendo_configured().then(|| jamendo_source_row(self)),
            "audius" => Some(audius_source_row(self)),
            "archive" => Some(archive_source_row(self)),
            "subsonic" => Some(media_servers::subsonic_source_row(self)),
            "jellyfin" => Some(media_servers::jellyfin_source_row(self)),
            "plex" => Some(media_servers::plex_source_row(self)),
            "podcasts" => Some(radio_podcasts::podcasts_source_row(self)),
            "radio" => Some(radio_podcasts::radio_source_row(self)),
            "youtube" => self.youtube_available().then(|| youtube::source_row(self)),
            _ => None,
        }
    }

    /// Wire an OS network fingerprint probe (Android `LinkProperties` or test mock).
    pub fn set_network_probe<F>(&self, f: F)
    where
        F: Fn() -> NetworkIdentity + Send + Sync + 'static,
    {
        *self.network_probe.write().unwrap_or_else(|e| e.into_inner()) = Arc::new(f);
        self.network_probe_set
            .store(true, std::sync::atomic::Ordering::Release);
    }

    pub(crate) fn has_network_probe(&self) -> bool {
        self.network_probe_set.load(std::sync::atomic::Ordering::Acquire)
    }

    #[cfg(test)]
    pub(crate) fn gate_all_plain_http_for_test(&self, on: bool) {
        self.gate_all_plain_http
            .store(on, std::sync::atomic::Ordering::Release);
    }

    pub(crate) fn current_network_identity_and_gen(&self) -> (NetworkIdentity, u64) {
        let probe = self
            .network_probe
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let id = probe();
        let (changed, gen) = {
            let mut pool = self.media_net.lock().unwrap_or_else(|e| e.into_inner());
            let prev = pool.last_net.clone();
            let changed = if prev.as_ref() != Some(&id) {
                pool.last_net = Some(id.clone());
                if prev.is_some() {
                    pool.generation = pool.generation.saturating_add(1);
                    pool.async_clients.clear();
                    let clients: Vec<_> = pool.blocking_clients.drain().map(|(_, c)| c).collect();
                    drop_blocking_clients(clients);
                    true
                } else {
                    false
                }
            } else {
                false
            };
            (changed, pool.generation)
        };
        if changed {
            media_servers::on_network_change_with_identity(self, &id);
        }
        (id, gen)
    }

    pub(crate) fn current_network_identity(&self) -> NetworkIdentity {
        self.current_network_identity_and_gen().0
    }

    /// Invoked immediately by the OS network callback (or on explicit transition) to bump the
    /// connection generation, evict all pooled plain-`http://` clients, and cancel any active
    /// transfers on now-untrusted networks.
    pub fn on_network_change(&self) {
        let probe = self
            .network_probe
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let id = probe();
        {
            let mut pool = self.media_net.lock().unwrap_or_else(|e| e.into_inner());
            pool.last_net = Some(id.clone());
            pool.generation = pool.generation.saturating_add(1);
            pool.async_clients.clear();
            let clients: Vec<_> = pool.blocking_clients.drain().map(|(_, c)| c).collect();
            drop_blocking_clients(clients);
        }
        media_servers::on_network_change_with_identity(self, &id);
    }

    #[cfg(test)]
    pub(crate) fn net_generation(&self) -> u64 {
        self.media_net
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .generation
    }

    pub(crate) fn cached_async_media_client(
        &self,
        key: (String, u64),
        build: impl FnOnce() -> reqwest::Client,
    ) -> reqwest::Client {
        let mut pool = self.media_net.lock().unwrap_or_else(|e| e.into_inner());
        pool.async_clients.entry(key).or_insert_with(build).clone()
    }

    pub(crate) fn cached_blocking_media_client(
        &self,
        key: (String, u64),
        build: impl FnOnce() -> reqwest::blocking::Client,
    ) -> reqwest::blocking::Client {
        let mut pool = self.media_net.lock().unwrap_or_else(|e| e.into_inner());
        pool.blocking_clients.entry(key).or_insert_with(build).clone()
    }

    pub(crate) fn evict_media_http_pools(&self) {
        let mut pool = self.media_net.lock().unwrap_or_else(|e| e.into_inner());
        pool.generation = pool.generation.saturating_add(1);
        pool.async_clients.clear();
        let clients: Vec<_> = pool.blocking_clients.drain().map(|(_, c)| c).collect();
        drop_blocking_clients(clients);
    }

    /// Override the AI upstream request timeout (for integration tests).
    pub fn set_ai_timeout_for_test(&self, d: std::time::Duration) {
        *self.ai_timeout.write().unwrap_or_else(|e| e.into_inner()) = d;
    }

    /// Phone mode was left (Settings › Connect to a node): its sync ends, a code sign-in waiting
    /// for its approval stops waiting, and no more songs are copied. A renewal or a request under
    /// way ends as it would (TIDAL's new tokens are never dropped). Opened again while any of it
    /// still runs, this backend comes back ([`Phone::open`], [`serve`]).
    pub fn close(&self) {
        {
            let mut l = self.life.lock().unwrap_or_else(|e| e.into_inner());
            l.closed = true;
            l.youtube_gen = l.youtube_gen.wrapping_add(1);
        }
        *self.qobuz_pending.lock().unwrap_or_else(|e| e.into_inner()) = None;
        self.plex_pins.lock().unwrap_or_else(|e| e.into_inner()).clear();
        self.cancel_youtube_ops();
        self.streams.cancel_source(pm_sources::youtube::SOURCE_ID);
        // A sync waiting for its next pass sees it now
        self.sync_now.notify_one();
    }

    /// The app left the screen, or is back on it (only Android says so): off the screen nothing is
    /// asked for suggested tags, and what was left goes on when it is back. That starts a task:
    /// call it with `true` inside the async runtime.
    pub fn set_on_screen(self: &Arc<Self>, on: bool) {
        use std::sync::atomic::Ordering::SeqCst;
        self.off_screen.store(!on, SeqCst);
        // (a pass still running goes on by itself)
        if on && !self.suggested_busy.load(SeqCst) && suggested::resumed(self) {
            suggested::spawn_if_idle(self);
        }
    }

    /// Whether phone mode was left ([`Phone::close`]).
    pub fn closed(&self) -> bool {
        self.life.lock().unwrap_or_else(|e| e.into_inner()).closed
    }

    /// What the person is told when phone mode holds sign-ins it couldn't read, set aside
    /// ([`store::FileStore::open`]): the file was kept whole under another name, and those
    /// services are signed out on this phone, never on the person's other devices, until signed
    /// in again. Said until the person has seen it ([`Phone::set_aside_seen`]); `None` then, or
    /// with nothing set aside.
    pub fn set_aside_notice(&self) -> Option<String> {
        let (names, kept) = self.set_aside_now();
        let told = pm_sources::SessionStore::get(self.store.as_ref(), SET_ASIDE_TOLD).unwrap_or_default();
        if kept.is_empty() || kept.iter().all(|k| told.lines().any(|t| t == k)) {
            return None;
        }
        // Settings lost with them: the copy choice reads as off ([`store::SETTINGS_SET_ASIDE`])
        let off = if files::off_until_chosen(self) {
            " Keeping the songs you add on your homeserver is off until you choose again in Settings."
        } else {
            ""
        };
        let (what, them) = match names.as_slice() {
            [] => {
                return Some(format!(
                    "Some settings on this phone couldn't be read. The file was kept as {} in the \
                     app's storage.{off}",
                    kept.join(", ")
                ))
            }
            [one] => (format!("Your {one} sign-in"), "it"),
            _ => ("Your streaming sign-ins".to_string(), "them"),
        };
        Some(format!(
            "{what} on this phone couldn't be read. The file was kept as {} in the app's \
             storage, and you are signed out of {them} on this phone only: your other devices \
             keep {them}. Sign in again in Settings › Music services.{off}",
            kept.join(", ")
        ))
    }

    /// The person saw [`Phone::set_aside_notice`] (Continue on the connect page): not said again
    /// for those copies.
    pub fn set_aside_seen(&self) -> std::io::Result<()> {
        let (_, kept) = self.set_aside_now();
        if kept.is_empty() {
            return Ok(());
        }
        self.store.put(SET_ASIDE_TOLD, Some(&kept.join("\n")))
    }

    /// The services set aside now (their names), and the copies kept with them (and with settings
    /// lost at the same time).
    fn set_aside_now(&self) -> (Vec<&'static str>, Vec<String>) {
        let (mut names, mut kept) = (Vec::new(), Vec::new());
        for (key, name) in [
            (pm_sources::tidal::full::STATE_KEY, "TIDAL"),
            (pm_sources::qobuz::STATE_KEY, "Qobuz"),
            (pm_sources::opensubsonic::SETTING, "OpenSubsonic server"),
            (pm_sources::jellyfin::SETTING, "Jellyfin"),
            (pm_sources::plex::SETTING, "Plex"),
        ] {
            if let Some(k) = pm_sources::SessionStore::get(self.store.as_ref(), &store::set_aside_key(key)) {
                names.push(name);
                if !kept.contains(&k) {
                    kept.push(k);
                }
            }
        }
        if let Some(k) = pm_sources::SessionStore::get(self.store.as_ref(), store::SETTINGS_SET_ASIDE) {
            if !kept.contains(&k) {
                kept.push(k);
            }
        }
        (names, kept)
    }

    /// The key every `/v1` request needs (made at start, never stored).
    pub fn key(&self) -> &str {
        &self.key
    }

    #[doc(hidden)]
    pub fn set_homeserver_for_test(&self, hs: pm_pubky::homeserver::NodeHomeserver) {
        let _ = self.hs_override.set(hs);
    }

    #[doc(hidden)]
    pub fn age_qobuz_pending(&self, by: std::time::Duration) {
        qobuz::age_pending(self, by);
    }

    pub(crate) fn port(&self) -> u16 {
        self.listen_port.load(std::sync::atomic::Ordering::Acquire)
    }

    pub(crate) fn test_homeserver(&self) -> Option<&pm_pubky::homeserver::NodeHomeserver> {
        self.hs_override.get()
    }

    /// Phone mode's folder on the phone.
    pub fn dir(&self) -> &std::path::Path {
        &self.dir
    }

    /// The songs added to the phone.
    pub fn songs(&self) -> &songs::Songs {
        &self.songs
    }

    /// The cache of TIDAL tracks.
    pub fn streams(&self) -> &stream::Streams {
        &self.streams
    }

    /// The person's Pubky account, when its session is restored.
    pub async fn account(&self) -> Option<Arc<account::Account>> {
        self.account.read().await.clone()
    }

    /// Tell Nexus when the person writes something public ([`pm_pubky::NexusNotice`]). Only the app
    /// asks for it: a test's phone never reaches a real Nexus.
    pub fn enable_nexus_notice(&self) {
        match pm_pubky::NexusNotice::from_config(&data::pubky_config()) {
            Ok(notice) => self.set_nexus_notice(notice),
            Err(e) => tracing::warn!("Nexus isn't told about public writes: {e}"),
        }
    }

    #[doc(hidden)]
    pub fn set_nexus_notice(&self, notice: Option<pm_pubky::NexusNotice>) {
        *self.nexus_notice.write().unwrap_or_else(|e| e.into_inner()) = notice.clone();
        if let Ok(guard) = self.account.try_read() {
            if let Some(acct) = guard.as_ref() {
                acct.hs.set_nexus_notice(notice);
            }
        }
    }

    fn nexus_notice(&self) -> Option<pm_pubky::NexusNotice> {
        self.nexus_notice
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Use this account (the app's own sign-in, or a test's).
    pub async fn set_account(&self, a: account::Account) {
        if let Some(notice) = self.nexus_notice() {
            a.hs.set_nexus_notice(Some(notice));
        }
        let caps = a.missing_caps();
        let has_follows = !caps.iter().any(|c| c.contains("follows"));
        *self.missing_caps.lock().unwrap_or_else(|e| e.into_inner()) = caps;
        *self.account.write().await = Some(Arc::new(a));
        if has_follows {
            data::promote_follow_aside(self);
        }
        self.sync_now.notify_one();
    }

    pub(crate) fn set_sync_error(&self, err: Option<String>) {
        *self.sync_error.lock().unwrap_or_else(|e| e.into_inner()) = err;
    }

    pub(crate) fn add_missing_cap(&self, cap: &str) {
        let mut guard = self.missing_caps.lock().unwrap_or_else(|e| e.into_inner());
        if !guard.iter().any(|c| c == cap) {
            guard.push(cap.to_string());
        }
    }

    /// Runs the vault sync now.
    pub fn sync_soon(&self) {
        self.sync_now.notify_one();
    }

    /// Writes the Bookmarks, listens and quality changes waiting here now (not a whole sync).
    pub fn data_soon(&self) {
        self.data_now.notify_one();
    }

    /// The streaming sign-ins kept on the phone.
    pub fn store(&self) -> &Arc<store::FileStore> {
        &self.store
    }

    /// Point LRCLIB lookups for this phone instance at a mock server (tests).
    pub fn set_lrclib_base(&self, url: &str) {
        *self.lrclib_base.write().unwrap_or_else(|e| e.into_inner()) = url.trim_end_matches('/').to_string();
    }

    /// Point MusicBrainz lookups for this phone instance at a mock server (tests).
    pub fn set_musicbrainz_base(&self, url: &str) {
        *self.mb_base.write().unwrap_or_else(|e| e.into_inner()) = url.trim_end_matches('/').to_string();
    }
}

/// Whether a request carries the server's key: `Authorization: Bearer <key>`, or `token=<key>`
/// in the query (the audio element and the app's player fetch streams by address).
fn has_key(headers: &HeaderMap, query: Option<&str>, key: &str) -> bool {
    crate::server::has_key(headers, query, key, true)
}

/// The routes, over a phone.
pub fn router(phone: Arc<Phone>) -> Router {
    Router::new()
        .route("/v1/info", get(info))
        .route("/v1/me", get(me))
        .route("/v1/zones", get(|| async { Json(json!([])) }))
        .route("/v1/play-order", get(play_order).put(put_play_order))
        .route("/v1/sources", get(sources))
        .route("/v1/search", get(search::search))
        .route("/v1/discover/describe", post(describe::describe))
        .route(
            "/v1/favourites",
            get(data::bookmarks).put(data::add).delete(data::remove),
        )
        .route(
            "/v1/bookmarks",
            get(data::bookmarks).put(data::add).delete(data::remove),
        )
        .route("/v1/playlists", get(collections::list).post(collections::create))
        .route(
            "/v1/collections",
            get(collections::list).post(collections::create),
        )
        .route("/v1/playlists/from-queue", post(collections::from_queue))
        .route("/v1/collections/from-queue", post(collections::from_queue))
        .route(
            "/v1/playlists/{id}",
            get(collections::get)
                .put(collections::update)
                .delete(collections::delete),
        )
        .route(
            "/v1/collections/{id}",
            get(collections::get)
                .put(collections::update)
                .delete(collections::delete),
        )
        .route("/v1/playlists/{id}/visibility", put(collections::visibility))
        .route("/v1/collections/{id}/visibility", put(collections::visibility))
        .route("/v1/playlists/{id}/items", post(collections::add_items))
        .route("/v1/collections/{id}/items", post(collections::add_items))
        .route(
            "/v1/playlists/{id}/items/{index}",
            delete(collections::remove_item),
        )
        .route(
            "/v1/collections/{id}/items/{index}",
            delete(collections::remove_item),
        )
        .route("/v1/playlists/{id}/play-from", get(collections::play_from))
        .route("/v1/collections/{id}/play-from", get(collections::play_from))
        .route(
            "/v1/playlists/{id}/suggestions",
            get(song_suggestions::playlist_suggestions),
        )
        .route(
            "/v1/collections/{id}/suggestions",
            get(song_suggestions::playlist_suggestions),
        )
        .route(
            "/v1/playlists/{id}/suggestions/dismiss",
            post(song_suggestions::dismiss_playlist_suggestion),
        )
        .route(
            "/v1/collections/{id}/suggestions/dismiss",
            post(song_suggestions::dismiss_playlist_suggestion),
        )
        .route("/v1/shared/following", get(collections::following))
        .route("/v1/shared/resolve", get(collections::resolve_shared))
        .route("/v1/shared/{user}/playlists", get(collections::list_shared))
        .route("/v1/shared/{user}/collections", get(collections::list_shared))
        .route("/v1/shared/{user}/playlists/{id}", get(collections::get_shared))
        .route("/v1/shared/{user}/collections/{id}", get(collections::get_shared))
        .route(
            "/v1/shared/{user}/playlists/{id}/play-from",
            get(collections::shared_play_from),
        )
        .route(
            "/v1/shared/{user}/collections/{id}/play-from",
            get(collections::shared_play_from),
        )
        .route(
            "/v1/shared/{user}/collections/{id}/duplicate",
            post(collections::duplicate),
        )
        .route(
            "/v1/shared/{user}/playlists/{id}/duplicate",
            post(collections::duplicate),
        )
        .route("/v1/profiles", get(collections::profiles_batch))
        .route("/v1/profiles/{id}", get(collections::profile))
        .route(
            "/v1/profiles/{id}/follow",
            put(collections::follow).delete(collections::unfollow),
        )
        .route("/v1/smart", get(smart::list).post(smart::create))
        .route("/v1/smart/preview", post(smart::preview))
        .route(
            "/v1/smart/{id}",
            get(smart::get).put(smart::update).delete(smart::delete),
        )
        .route("/v1/smart/{id}/tracks", get(smart::tracks))
        .route(
            "/v1/smart/{id}/suggestions",
            get(song_suggestions::smart_suggestions),
        )
        .route(
            "/v1/smart/{id}/suggestions/dismiss",
            post(song_suggestions::dismiss_smart_suggestion),
        )
        .route("/v1/smart/{id}/pin", post(smart::pin))
        .route("/v1/tags", get(tags::list).put(tags::put).delete(tags::delete))
        .route("/v1/tags/tracks", post(tags::tracks))
        .route("/v1/tags/bulk", post(tags::bulk))
        .route("/v1/tags/rename", post(tags::rename))
        .route("/v1/tags/merge", post(tags::merge))
        .route("/v1/tags/suggestions", get(tags::suggestions))
        .route("/v1/tags/suggested", get(suggested::list_for_item))
        .route("/v1/tags/suggested/status", get(suggested::status))
        .route(
            "/v1/tags/suggested/settings",
            get(suggested::status).put(suggested::set_enabled),
        )
        .route("/v1/search/tags", get(tags::search_tags))
        .route("/v1/discover/uri", get(tags::discover_uri))
        .route("/v1/discover/tag/{label}", get(tags::discover_tag))
        .route("/v1/discover/co-tags", get(tags::co_tags))
        .route("/v1/pubky/sync", post(pubky_sync))
        .route("/v1/me/prefs", get(data::get_prefs).put(data::put_prefs))
        .route("/v1/library/home", get(home::library_home))
        .route("/v1/library/history", post(data::played))
        .route("/v1/offline", get(songs::listing))
        .route("/v1/phone/storage", get(files::status).put(files::choose))
        .route("/v1/library/uploads", post(songs::start))
        .route(
            "/v1/library/uploads/{id}",
            get(songs::get)
                .put(songs::put_part)
                .layer(axum::extract::DefaultBodyLimit::max(
                    songs::CHUNK as usize + 64 * 1024,
                )),
        )
        .route("/v1/library/tracks/{id}", get(songs::track))
        .route("/v1/library/tracks/{id}/lyrics", get(lyrics::track))
        .route("/v1/library/tracks/{id}/file", get(songs::file))
        .route("/v1/lyrics", get(lyrics::get))
        .route("/v1/library/albums/{id}/cover", get(songs::cover))
        .route("/v1/item/{kind}/{id}", get(item::item))
        .route("/v1/item/{kind}/{id}/extras", get(item::extras))
        .route(
            "/v1/sources/{source}/enabled",
            axum::routing::put(set_source_enabled),
        )
        .route("/v1/sources/{source}/search", get(search::source_search))
        .route("/v1/sources/{source}/items/{id}", get(item::source_item))
        .route("/v1/sources/{source}/library/{kind}", get(library::page))
        .route("/v1/sources/{source}/discover", get(library::discover))
        .route("/v1/home/{section}", get(home::section))
        .route("/v1/discover/explore/{section}", get(home::explore_section))
        .route(
            "/v1/sources/{source}/downloads",
            axum::routing::post(svc_downloads::start),
        )
        .route("/v1/sources/downloads", get(svc_downloads::list))
        .route(
            "/v1/sources/downloads/{id}",
            axum::routing::delete(svc_downloads::cancel),
        )
        .route("/v1/sources/{source}/artists/{id}", get(item::source_artist))
        .route(
            "/v1/sources/{source}/signin",
            get(signin).put(signin_choose).delete(signin_out),
        )
        .route("/v1/sources/tidal/unofficial", get(tidal::status).put(tidal::put))
        .route(
            "/v1/sources/tidal/unofficial/login",
            post(tidal::login).delete(tidal::logout),
        )
        .route("/v1/sources/tidal/unofficial/browser", post(tidal::start_browser))
        .route(
            "/v1/sources/tidal/unofficial/browser/finish",
            post(tidal::finish_browser),
        )
        .route("/v1/sources/tidal/stream/{id}", get(stream::tidal))
        .route("/v1/sources/qobuz/unofficial", get(qobuz::status).put(qobuz::put))
        .route(
            "/v1/sources/qobuz/unofficial/login",
            post(qobuz::login).delete(qobuz::logout),
        )
        .route("/v1/sources/qobuz/unofficial/browser", post(qobuz::start_browser))
        .route(
            "/v1/sources/qobuz/unofficial/browser/finish",
            post(qobuz::finish_browser),
        )
        .route("/qobuz/callback/{nonce}", get(qobuz::callback))
        .route("/v1/sources/qobuz/stream/{id}", get(stream::qobuz))
        .route("/v1/sources/jamendo/stream/{id}", get(stream::jamendo))
        .route("/v1/sources/audius/stream/{id}", get(stream::audius))
        .route("/v1/sources/archive/stream/{id}", get(stream::archive))
        .route("/v1/sources/radio/stream/{id}", get(stream::radio))
        .route("/v1/sources/podcasts/stream/{id}", get(stream::podcasts))
        .route(
            "/v1/sources/youtube/unofficial",
            get(youtube::get_status).put(youtube::put_status),
        )
        .route(
            "/v1/sources/youtube/unofficial/ytdlp",
            post(youtube::install_update).delete(youtube::remove_update),
        )
        .route("/v1/sources/youtube/stream/{id}", get(stream::youtube))
        .route(
            "/v1/sources/subsonic/server",
            get(media_servers::subsonic_get)
                .put(media_servers::subsonic_set)
                .delete(media_servers::subsonic_forget),
        )
        .route("/v1/sources/subsonic/stream/{id}", get(stream::subsonic))
        .route(
            "/v1/sources/subsonic/cover/{id}",
            get(media_servers::subsonic_cover),
        )
        .route(
            "/v1/sources/subsonic/playlists",
            get(media_servers::subsonic_playlists),
        )
        .route(
            "/v1/sources/subsonic/playlists/{id}/import",
            post(media_servers::subsonic_import_playlist),
        )
        .route(
            "/v1/sources/jellyfin/server",
            get(media_servers::jellyfin_get)
                .put(media_servers::jellyfin_sign_in)
                .delete(media_servers::jellyfin_sign_out),
        )
        .route("/v1/sources/jellyfin/stream/{id}", get(stream::jellyfin))
        .route(
            "/v1/sources/jellyfin/cover/{id}",
            get(media_servers::jellyfin_cover),
        )
        .route(
            "/v1/sources/jellyfin/playlists",
            get(media_servers::jellyfin_playlists),
        )
        .route(
            "/v1/sources/jellyfin/playlists/{id}/import",
            post(media_servers::jellyfin_import_playlist),
        )
        .route(
            "/v1/sources/plex/server",
            get(media_servers::plex_get)
                .put(media_servers::plex_connect)
                .delete(media_servers::plex_disconnect),
        )
        .route("/v1/sources/plex/pin", post(media_servers::plex_start_pin))
        .route("/v1/sources/plex/pin/{id}", get(media_servers::plex_poll_pin))
        .route("/v1/sources/plex/stream/{id}", get(stream::plex))
        .route(
            "/v1/sources/plex/cover/{id}/{ver}",
            get(media_servers::plex_cover),
        )
        .route(
            "/v1/sources/{source}/trust-network",
            axum::routing::post(media_servers::trust_network),
        )
        .route("/v1/radio/search", get(radio_podcasts::radio_search))
        .route("/v1/radio/curated", get(radio_podcasts::radio_curated))
        .route("/v1/radio/countries", get(radio_podcasts::radio_countries))
        .route("/v1/radio/tags", get(radio_podcasts::radio_tags))
        .route(
            "/v1/radio/stations",
            get(radio_podcasts::radio_saved).put(radio_podcasts::radio_save),
        )
        .route("/v1/radio/stations/{id}", delete(radio_podcasts::radio_remove))
        .route("/v1/podcasts/search", get(radio_podcasts::podcasts_search))
        .route(
            "/v1/podcasts/subscriptions",
            get(radio_podcasts::podcasts_subscriptions).post(radio_podcasts::podcasts_subscribe),
        )
        .route(
            "/v1/podcasts/subscriptions/{id}",
            get(radio_podcasts::podcasts_subscription).delete(radio_podcasts::podcasts_unsubscribe),
        )
        .route("/v1/podcasts/new", get(radio_podcasts::podcasts_newest))
        .route("/v1/podcasts/refresh", post(radio_podcasts::podcasts_refresh))
        .route(
            "/v1/podcasts/progress/{episode}",
            put(radio_podcasts::podcasts_set_progress),
        )
        .route("/v1/ai/settings", get(ai::get_settings).put(ai::put_settings))
        .route("/v1/ai/test", post(ai::test_settings))
        .route("/v1/ai/status", get(ai::status))
        .route("/v1/ai/ask", post(ai::ask))
        .route("/v1/ai/stop", post(ai::stop))
        .route("/v1/ai/tag-proposals", post(ai::tag_proposals))
        .route("/v1/ai/tags/apply", post(ai::tags_apply))
        .route("/v1/ai/tags/undo", post(ai::tags_undo))
        .route("/v1/ai/library-review", get(ai::library_review))
        .route("/v1/ai/library-review/ask", post(ai::library_review_ask))
        .route("/v1/ai/library-review/dismiss", post(ai::library_review_dismiss))
        .route(
            "/v1/ai/library-review/not-this",
            post(ai::library_review_not_this),
        )
        .route(
            "/v1/{*rest}",
            any(|| async {
                err(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "This needs an Odeion node. Connect one in Settings.",
                )
            }),
        )
        .fallback(|uri: axum::http::Uri| async move { ui::file(uri.path()) })
        .with_state(phone)
}

/// Where the port phone mode last served on is kept (in the person's folder).
const PORT_FILE: &str = "port";

/// Serve on `127.0.0.1` (a free port). Returns the address and the server's task. Only requests
/// for this server by its own name are answered (403 otherwise), and `/v1` only with the key.
pub async fn serve(
    phone: Arc<Phone>,
) -> std::io::Result<(std::net::SocketAddr, tokio::task::JoinHandle<()>)> {
    // The port this person's phone mode had before, so the page keeps its origin (and with it what
    // it keeps in the browser: the queue, the theme, the layout); another if that one is taken
    let saved = phone.dir.join(PORT_FILE);
    let before = std::fs::read_to_string(&saved)
        .ok()
        .and_then(|p| p.trim().parse::<u16>().ok());
    let listener = match before {
        Some(p) if p != 0 => match tokio::net::TcpListener::bind(("127.0.0.1", p)).await {
            Ok(l) => l,
            Err(_) => tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?,
        },
        _ => tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?,
    };
    let addr = listener.local_addr()?;
    let port = addr.port();
    phone
        .listen_port
        .store(port, std::sync::atomic::Ordering::Release);
    if before != Some(port) {
        let _ = std::fs::write(&saved, port.to_string());
    }
    let key = phone.key.clone();
    // Opened again (left before): its Pubky session is restored again (a new Ring sign-in may
    // have kept a new one); the sync starts unless the one from before still runs
    let (was_closed, start_sync) = {
        let mut l = phone.life.lock().unwrap_or_else(|e| e.into_inner());
        let was = std::mem::replace(&mut l.closed, false);
        (was, !std::mem::replace(&mut l.syncing, true))
    };
    if was_closed {
        let mut acct = phone.account.write().await;
        phone.life.lock().unwrap_or_else(|e| e.into_inner()).opened += 1;
        *acct = None;
    }
    // (Started here, not on the server's task: one that ends before it runs never leaves the
    // sync marked as running)
    if start_sync {
        tokio::spawn(sync_loop(Arc::downgrade(&phone)));
    }
    // A sign-in made or ended here goes to the vault at once
    {
        let weak = Arc::downgrade(&phone);
        phone.store.on_change(move |key| {
            // Only a change the vault would carry (a sign-in, a sign-out, a renewal), not a
            // health note written as a song starts
            if let Some(form) = vault::FORMS.iter().find(|f| f.carry.iter().any(|c| c.key == key)) {
                if let Some(p) = weak.upgrade() {
                    if vault::changed_here(&p, form) {
                        p.sync_soon();
                    }
                }
            }
        });
    }
    let app = router(phone).layer(axum::middleware::from_fn(move |req: Request, next: Next| {
        let key = key.clone();
        async move {
            if !crate::server::is_local(req.headers(), port) {
                return err(StatusCode::FORBIDDEN, "not for this address");
            }
            if req.uri().path().starts_with("/v1/") && !has_key(req.headers(), req.uri().query(), &key) {
                return err(StatusCode::UNAUTHORIZED, "phone mode: this needs the app's key");
            }
            next.run(req).await
        }
    }));
    let task = tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, app).await {
            tracing::warn!("phone mode server stopped: {e}");
        }
    });
    Ok((addr, task))
}

async fn pubky_sync(State(p): State<Arc<Phone>>) -> Response {
    p.sync_soon();
    Json(json!({ "ok": true })).into_response()
}

/// `GET /v1/info`: what this is and what it can do.
async fn info(State(p): State<Arc<Phone>>) -> Json<Value> {
    let sync_error = p.sync_error.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let missing_capabilities = p.missing_caps.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let sync_pending = data::load(&p).map_or(0, |l| l.pending.len());
    let mut capabilities: Vec<&'static str> = CAPABILITIES.to_vec();
    if p.youtube_available() {
        capabilities.push("youtube-stream");
    }
    Json(json!({
        "id": Value::Null,
        "name": "This phone",
        "version": p.version,
        "api": "v1",
        "mode": "phone",
        "capabilities": capabilities,
        "offline": false,
        "sync_pending": sync_pending,
        "sync_error": sync_error,
        "missing_capabilities": missing_capabilities,
        "library": {
            "tracks": 0, "albums": 0, "artists": 0, "files": 0, "missing_files": 0,
            "total_duration_ms": 0,
        },
        "zones": 0,
        "outputs": 0,
        "scanning": false,
    }))
}

/// `GET /v1/me`: the one person phone mode is for.
async fn me(State(p): State<Arc<Phone>>) -> Json<Value> {
    Json(json!({ "role": "owner", "zones": [], "pubky": p.pubky }))
}

const PLAY_ORDER_KEY: &str = "phone.play_order";
const SOURCES_OFF_KEY: &str = "sources.off";
const PHONE_SOURCES: [&str; 11] = [
    "tidal", "qobuz", "jamendo", "audius", "archive", "subsonic", "jellyfin", "plex", "podcasts", "radio",
    "youtube",
];
const DEFAULT_PLAY_ORDER: [&str; 9] = [
    "tidal", "qobuz", "jamendo", "audius", "archive", "subsonic", "jellyfin", "plex", "youtube",
];

pub(crate) fn stored_play_order(store: &store::FileStore) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(raw) = pm_sources::SessionStore::get(store, PLAY_ORDER_KEY) {
        if let Ok(saved) = serde_json::from_str::<Vec<String>>(&raw) {
            for id in saved {
                if DEFAULT_PLAY_ORDER.contains(&id.as_str()) && !out.contains(&id) {
                    out.push(id);
                }
            }
        }
    }
    for id in DEFAULT_PLAY_ORDER {
        if !out.iter().any(|x| x == id) {
            out.push(id.to_string());
        }
    }
    out
}

pub(crate) fn visible_play_order(p: &Phone, mut order: Vec<String>) -> Vec<String> {
    if !p.jamendo_configured() {
        order.retain(|id| id != pm_sources::jamendo::SOURCE_ID);
    }
    if !p.youtube_available() {
        order.retain(|id| id != pm_sources::youtube::SOURCE_ID);
    }
    order
}

fn play_order_json(p: &Phone, order: Vec<String>) -> Value {
    let order = visible_play_order(p, order);
    let services: Vec<Value> = order
        .iter()
        .map(|id| {
            json!({
                "id": id,
                "name": item::label(id),
                "connected": p.is_source_active(id),
            })
        })
        .collect();
    json!({ "order": order, "services": services })
}

#[derive(serde::Deserialize)]
struct SetPlayOrder {
    order: Vec<String>,
}

/// `GET /v1/play-order`: the services songs play from, in order.
async fn play_order(State(p): State<Arc<Phone>>) -> Json<Value> {
    let order = stored_play_order(p.store.as_ref());
    Json(play_order_json(&p, order))
}

/// `PUT /v1/play-order {order}`: persist the phone's play order in its local store.
async fn put_play_order(State(p): State<Arc<Phone>>, Json(body): Json<SetPlayOrder>) -> Response {
    let mut order = Vec::new();
    for id in body.order {
        if !DEFAULT_PLAY_ORDER.contains(&id.as_str()) {
            return err(
                StatusCode::BAD_REQUEST,
                "phone mode has TIDAL, Qobuz, Jamendo, Audius, Internet Archive, and your own servers",
            );
        }
        if !order.contains(&id) {
            order.push(id);
        }
    }
    for id in DEFAULT_PLAY_ORDER {
        if !order.iter().any(|x| x == id) {
            order.push(id.to_string());
        }
    }
    let json_val = match serde_json::to_string(&order) {
        Ok(s) => s,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    if let Err(e) = p.store.put(PLAY_ORDER_KEY, Some(&json_val)) {
        return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string());
    }
    home::clear_cache();
    Json(play_order_json(&p, order)).into_response()
}

fn jamendo_source_row(p: &Phone) -> Value {
    let enabled = p.source_enabled("jamendo");
    json!({
        "id": pm_sources::jamendo::SOURCE_ID,
        "name": "Jamendo",
        "description": "Independent Creative Commons music, full length and lossless; no account needed",
        "status": "ready",
        "enabled": enabled,
        "features": ["search", "play"],
        "downloadable": false,
        "healthy": enabled,
    })
}

fn audius_source_row(p: &Phone) -> Value {
    let enabled = p.source_enabled("audius");
    json!({
        "id": pm_sources::audius::SOURCE_ID,
        "name": "Audius",
        "description": "Independent artists on a decentralised platform; streams without an account",
        "status": "ready",
        "enabled": enabled,
        "features": ["search", "play"],
        "downloadable": false,
        "healthy": enabled,
    })
}

fn archive_source_row(p: &Phone) -> Value {
    let enabled = p.source_enabled("archive");
    json!({
        "id": pm_sources::archive::SOURCE_ID,
        "name": "Internet Archive",
        "description": "Live Music Archive, netlabels and public-domain recordings; no account needed",
        "status": "ready",
        "enabled": enabled,
        "features": ["search", "play", "downloads"],
        "downloadable": true,
        "healthy": enabled,
    })
}

#[derive(serde::Deserialize)]
struct EnabledBody {
    enabled: bool,
}

/// `PUT /v1/sources/{source}/enabled` `{enabled}`: switch a source on or off on this phone.
async fn set_source_enabled(
    State(p): State<Arc<Phone>>,
    axum::extract::Path(source): axum::extract::Path<String>,
    Json(body): Json<EnabledBody>,
) -> Response {
    if p.source_row_for(&source).is_none() {
        return err(StatusCode::NOT_FOUND, "unknown source");
    }
    if let Err(e) = p.set_source_enabled(&source, body.enabled) {
        return source_err(e);
    }
    match p.source_row_for(&source) {
        Some(row) => Json(row).into_response(),
        None => err(StatusCode::NOT_FOUND, "unknown source"),
    }
}

/// `GET /v1/sources`: sources on this phone, in the node's shape. (The web UI keeps this list
/// too, as `PHONE_SERVICES` in `crates/pm-web/ui/app/15-search-run-keys.js`: change both together.)
async fn sources(State(p): State<Arc<Phone>>) -> Json<Value> {
    Json(Value::Array(
        PHONE_SOURCES
            .iter()
            .filter_map(|id| p.source_row_for(id))
            .collect(),
    ))
}

/// `GET /v1/sources/{source}/signin`: the ways to sign in, in the node's shape.
async fn signin(
    State(p): State<Arc<Phone>>,
    axum::extract::Path(source): axum::extract::Path<String>,
) -> Response {
    match source.as_str() {
        "tidal" => Json(tidal::sign_in(&p)).into_response(),
        "qobuz" => Json(qobuz::sign_in(&p)).into_response(),
        _ => err(StatusCode::NOT_FOUND, "phone mode has TIDAL and Qobuz"),
    }
}

/// `PUT /v1/sources/{source}/signin {way}`: the way picked (nothing to keep on a phone).
async fn signin_choose(
    State(p): State<Arc<Phone>>,
    axum::extract::Path(source): axum::extract::Path<String>,
) -> Response {
    signin(State(p), axum::extract::Path(source)).await
}

/// `DELETE /v1/sources/{source}/signin`: sign out of that service on this phone.
async fn signin_out(
    State(p): State<Arc<Phone>>,
    axum::extract::Path(source): axum::extract::Path<String>,
) -> Response {
    match source.as_str() {
        "tidal" => match tidal::sign_out(&p) {
            Ok(()) => Json(tidal::sign_in(&p)).into_response(),
            Err(e) => source_err(e),
        },
        "qobuz" => match qobuz::sign_out(&p) {
            Ok(()) => Json(qobuz::sign_in(&p)).into_response(),
            Err(e) => source_err(e),
        },
        _ => err(StatusCode::NOT_FOUND, "phone mode has TIDAL and Qobuz"),
    }
}

/// How often phone mode syncs with the vault while the app runs.
const SYNC_EVERY: std::time::Duration = std::time::Duration::from_secs(15 * 60);
/// The most a vault pass may take.
const PASS_FOR: std::time::Duration = std::time::Duration::from_secs(120);
/// How long it waits before trying the homeserver again.
const RETRY: std::time::Duration = std::time::Duration::from_secs(60);
/// The most the person's data may take in one pass (the waiting writes; on a whole pass also the
/// Bookmarks and prefs.json read back), as a vault pass.
const DATA_FOR: std::time::Duration = PASS_FOR;

/// The data part of a pass within [`DATA_FOR`] (`None`: it took too long; the rest waits for the
/// next pass). Cut off anywhere, nothing is lost: each change to what the phone keeps is made
/// whole between two homeserver calls, a listen has its id saved before its first try, a write
/// goes to the same path every try, and a write leaves the queue only once the homeserver took it.
async fn data_pass(p: &Phone, acct: &account::Account, full: bool) -> Option<data::Report> {
    let pass = async {
        if full {
            data::sync(p, acct).await
        } else {
            data::write_pending(p, acct).await
        }
    };
    tokio::time::timeout(DATA_FOR, pass).await.ok()
}

/// The Pubky account restored, then a vault sync now and every [`SYNC_EVERY`], and whenever a
/// sign-in changed here; until the phone backend is gone. Nothing without a session.
/// Waits for the next pass: `true` for a whole one (asked for, or `next_full` reached), `false`
/// for the waiting writes only. Writes don't move `next_full`, so listening all day still syncs.
async fn next_wake(
    now: &tokio::sync::Notify,
    data: &tokio::sync::Notify,
    next_full: tokio::time::Instant,
) -> bool {
    tokio::select! {
        _ = now.notified() => true,
        _ = data.notified() => false,
        _ = tokio::time::sleep_until(next_full) => true,
    }
}

/// Marks the sync as ended should it stop on a panic (then `serve` starts one again).
struct SyncRuns(std::sync::Weak<Phone>);

impl Drop for SyncRuns {
    fn drop(&mut self) {
        if std::thread::panicking() {
            if let Some(p) = self.0.upgrade() {
                p.life.lock().unwrap_or_else(|e| e.into_inner()).syncing = false;
            }
        }
    }
}

async fn sync_loop(weak: std::sync::Weak<Phone>) {
    let _runs = SyncRuns(weak.clone());
    // A whole pass (the vault, the person's data read back) at start, every SYNC_EVERY and when a
    // sign-in changed; only the waiting writes when the page changed something
    let mut full = true;
    // When the next whole pass is due (a write in between doesn't move it)
    let mut next_full = tokio::time::Instant::now();
    loop {
        let Some(p) = weak.upgrade() else { return };
        // Phone mode left: the sync ends (opened again, `serve` starts it again)
        {
            let mut l = p.life.lock().unwrap_or_else(|e| e.into_inner());
            if l.closed {
                l.syncing = false;
                return;
            }
        }
        let opened = p.life.lock().unwrap_or_else(|e| e.into_inner()).opened;
        let acct = match p.account().await {
            Some(a) => a,
            None => match account::Account::restore(&p.dir).await {
                Ok(Some(a)) => {
                    if let Some(notice) = p.nexus_notice() {
                        a.hs.set_nexus_notice(Some(notice));
                    }
                    let a = Arc::new(a);
                    // Phone mode left and opened again meanwhile: restored again for that start
                    // (an account set meanwhile, a new Ring sign-in, is the one used)
                    let mut kept = p.account.write().await;
                    if kept.is_some() || p.life.lock().unwrap_or_else(|e| e.into_inner()).opened != opened {
                        continue;
                    }
                    tracing::info!("phone mode: Pubky session restored");
                    let caps = a.missing_caps();
                    let has_follows = !caps.iter().any(|c| c.contains("follows"));
                    *p.missing_caps.lock().unwrap_or_else(|e| e.into_inner()) = caps;
                    *kept = Some(a.clone());
                    drop(kept);
                    if has_follows {
                        data::promote_follow_aside(&p);
                    }
                    a
                }
                // No session (yet): wait to be told (set_account) or try again later
                Ok(None) => {
                    p.set_sync_error(Some(
                        "Not signed in with Pubky yet; sign in with Pubky in Settings".into(),
                    ));
                    let now = p.sync_now.clone();
                    drop(p);
                    tokio::select! {
                        _ = now.notified() => {}
                        _ = tokio::time::sleep(SYNC_EVERY) => {}
                    }
                    continue;
                }
                Err(e) => {
                    tracing::warn!("phone mode: Pubky not reachable now: {e}");
                    p.set_sync_error(Some(format!("Pubky did not answer: {e}")));
                    // (Phone mode left meanwhile: it ends at once)
                    let now = p.sync_now.clone();
                    drop(p);
                    tokio::select! {
                        _ = now.notified() => {}
                        _ = tokio::time::sleep(RETRY) => {}
                    }
                    continue;
                }
            },
        };
        if full {
            next_full = tokio::time::Instant::now() + SYNC_EVERY;
            // Within a limit: a dead connection (a network switch) never holds the vault, and
            // with it TIDAL's renewal, until the app restarts
            match tokio::time::timeout(PASS_FOR, vault::pass(&p, &acct)).await {
                Ok(Ok(r)) if r != vault::Report::default() => tracing::info!(?r, "phone mode: vault synced"),
                Ok(Ok(_)) => {}
                Ok(Err(e)) => tracing::warn!("phone mode: vault: {e}"),
                Err(_) => tracing::warn!("phone mode: the vault sync took too long; next time"),
            }
        }
        // Within a limit too: a stalled write never stops the vault passes, the other writes or
        // the songs' copy
        match data_pass(&p, &acct, full).await {
            Some(r) => {
                p.set_sync_error(r.error.clone());
                if r != data::Report::default() {
                    tracing::info!(?r, "phone mode: Pubky data synced");
                }
            }
            None => {
                p.set_sync_error(Some("The homeserver took too long to answer".into()));
                tracing::warn!("phone mode: the homeserver took too long with the person's data; next time")
            }
        }
        if full {
            files::start(&p, &acct);
        }
        let (now, data_now) = (p.sync_now.clone(), p.data_now.clone());
        drop(p);
        drop(acct);
        full = next_wake(&now, &data_now, next_full).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::header;

    #[tokio::test]
    async fn writes_in_between_dont_put_off_the_whole_sync() {
        let (now, data) = (
            Arc::new(tokio::sync::Notify::new()),
            Arc::new(tokio::sync::Notify::new()),
        );
        let due = tokio::time::Instant::now() + std::time::Duration::from_millis(150);
        // A song starts every 40 ms (a listen to write each time)
        let d2 = data.clone();
        let songs = tokio::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_millis(40)).await;
                d2.notify_one();
            }
        });
        let mut writes = 0;
        while !next_wake(&now, &data, due).await {
            writes += 1;
            assert!(writes < 20, "the whole sync never came");
        }
        songs.abort();
        assert!(writes >= 2, "the writes went in between ({writes})");
        assert!(tokio::time::Instant::now() >= due);
    }

    #[tokio::test]
    async fn a_homeserver_that_never_answers_doesnt_hold_the_data_sync() {
        let dir = tempfile::tempdir().unwrap();
        let p = Phone::open(Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: None,
            tidal: Default::default(),
        })
        .unwrap();
        let wait = data::Pending::Bookmark {
            url: "https://tidal.com/browse/track/1".into(),
            on: true,
            at: 5,
        };
        data::change(&p, |l| l.pending.push(wait.clone())).unwrap();
        let s = stalled::homeserver().await;
        let acct = s.account();
        tokio::time::pause();
        for full in [false, true] {
            let started = tokio::time::Instant::now();
            let r = tokio::time::timeout(std::time::Duration::from_secs(3600), data_pass(&p, &acct, full))
                .await
                .expect("the data pass ends by itself");
            assert_eq!(r, None, "given up");
            assert!(started.elapsed() <= DATA_FOR + std::time::Duration::from_secs(1));
            // The write still waits, for the next pass
            assert_eq!(data::load(&p).unwrap().pending, std::slice::from_ref(&wait));
        }
        assert!(s.taken.load(std::sync::atomic::Ordering::SeqCst) > 0);
    }

    fn config(dir: &std::path::Path) -> Config {
        Config {
            dir: dir.to_path_buf(),
            cache: dir.join("streams"),
            version: "test".into(),
            pubky: None,
            tidal: Default::default(),
        }
    }

    #[test]
    fn phone_mode_opened_again_is_the_same_backend() {
        let dir = tempfile::tempdir().unwrap();
        let old = Phone::open(config(dir.path())).unwrap();
        vault::tidal_due_in_step(&old);
        // Left while a step of it still runs (a renewal, a code sign-in waiting: it holds `old`),
        // then opened again
        old.close();
        let new = Phone::open(config(dir.path())).unwrap();
        let same = Arc::ptr_eq(&old, &new);
        // Signed out of TIDAL now; then the old step writes what it holds (a Qobuz note, say)
        tidal::sign_out(&new).unwrap();
        qobuz::update(&old, |st| st.enabled = true);
        drop((old, new));
        // The sign-out stays (the next start reads the file)
        let again = Phone::open(config(dir.path())).unwrap();
        assert!(
            tidal::state(&again).session.is_none(),
            "the sign-out wasn't undone"
        );
        assert!(qobuz::state(&again).enabled);
        assert!(same, "one backend for the person's folder");
        // Gone, another person's folder, or a new start: a backend of its own
        let other = tempfile::tempdir().unwrap();
        assert!(!Arc::ptr_eq(&again, &Phone::open(config(other.path())).unwrap()));
    }

    #[tokio::test]
    async fn leaving_ends_the_sync_and_opening_again_starts_it() {
        let dir = tempfile::tempdir().unwrap();
        let p = Phone::open(config(dir.path())).unwrap();
        let syncing = |p: &Phone| p.life.lock().unwrap().syncing;
        let (_addr, task) = serve(p.clone()).await.unwrap();
        assert!(syncing(&p));
        // Settings › Connect to a node
        task.abort();
        p.close();
        let ended = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while syncing(&p) {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await;
        assert!(ended.is_ok(), "the sync ended");
        // Opened again: the same backend, one sync again
        let again = Phone::open(config(dir.path())).unwrap();
        assert!(Arc::ptr_eq(&p, &again));
        let (_addr, _task) = serve(again.clone()).await.unwrap();
        assert!(!again.closed());
        assert!(syncing(&again));
        // And it runs: leaving again ends it
        again.close();
        let ended = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while syncing(&again) {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await;
        assert!(ended.is_ok(), "a sync ran after opening again");
    }

    #[tokio::test]
    async fn leaving_while_pubky_isnt_reachable_ends_the_sync_at_once() {
        let dir = tempfile::tempdir().unwrap();
        // A session the homeserver can't restore: the sync waits RETRY (a minute) between tries
        std::fs::write(dir.path().join(account::SESSION_FILE), "not a session").unwrap();
        let p = Phone::open(config(dir.path())).unwrap();
        let syncing = |p: &Phone| p.life.lock().unwrap().syncing;
        let (_addr, task) = serve(p.clone()).await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        assert!(p.account().await.is_none());
        task.abort();
        p.close();
        let ended = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while syncing(&p) {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await;
        assert!(ended.is_ok(), "the sync ended without waiting out its retry");
    }

    #[test]
    fn the_key_is_needed_and_compared_whole() {
        let key = new_key();
        assert_eq!(key.len(), 64);
        assert_ne!(key, new_key(), "a new key at every start");
        let mut h = HeaderMap::new();
        assert!(!has_key(&h, None, &key));
        assert!(has_key(&h, Some(&format!("a=1&token={key}")), &key));
        assert!(!has_key(&h, Some("token=x"), &key));
        assert!(!has_key(&h, Some(&format!("token={}", &key[..63])), &key));
        h.insert(header::AUTHORIZATION, format!("Bearer {key}").parse().unwrap());
        assert!(has_key(&h, None, &key));
        h.insert(header::AUTHORIZATION, "Bearer nope".parse().unwrap());
        assert!(!has_key(&h, None, &key));
    }

    #[tokio::test]
    async fn play_order_persists_and_rejects_unknown() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = || Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: None,
            tidal: Default::default(),
        };
        let phone = Phone::open(cfg()).unwrap();
        let initial = play_order(State(Arc::clone(&phone))).await.0;
        let has_jam_env = pm_sources::jamendo::built_in_client_id().is_some();
        let expected_initial = if has_jam_env {
            json!(["tidal", "qobuz", "jamendo", "audius", "archive", "subsonic", "jellyfin", "plex"])
        } else {
            json!(["tidal", "qobuz", "audius", "archive", "subsonic", "jellyfin", "plex"])
        };
        assert_eq!(initial["order"], expected_initial);
        phone.set_jamendo("http://127.0.0.1:9", "unit-key");
        let with_jam = play_order(State(Arc::clone(&phone))).await.0;
        assert_eq!(
            with_jam["order"],
            json!(["tidal", "qobuz", "jamendo", "audius", "archive", "subsonic", "jellyfin", "plex"])
        );
        let resp = put_play_order(
            State(Arc::clone(&phone)),
            Json(SetPlayOrder {
                order: vec!["qobuz".into(), "tidal".into()],
            }),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK);
        phone.close();
        drop(phone);
        let reloaded = Phone::open(cfg()).unwrap();
        reloaded.set_jamendo("http://127.0.0.1:9", "unit-key");
        let after = play_order(State(Arc::clone(&reloaded))).await.0;
        assert_eq!(
            after["order"],
            json!(["qobuz", "tidal", "jamendo", "audius", "archive", "subsonic", "jellyfin", "plex"])
        );
        let bad = put_play_order(
            State(Arc::clone(&reloaded)),
            Json(SetPlayOrder {
                order: vec!["unknown".into()],
            }),
        )
        .await;
        assert_eq!(bad.status(), StatusCode::BAD_REQUEST);
        reloaded.close();
    }

    #[tokio::test]
    async fn register_youtube_op_after_close_cancels_token_and_reopen_works() {
        let dir = tempfile::tempdir().unwrap();
        let p = Phone::open(config(dir.path())).unwrap();
        let pre_gen = p.youtube_open_gen();
        let open_tok = pm_sources::youtube::Cancel::new();
        {
            let _g = p.register_youtube_op(&open_tok, pre_gen);
            assert!(!open_tok.is_cancelled());
        }
        p.close();
        assert!(p.youtube_open_gen().is_none());
        let late_tok = pm_sources::youtube::Cancel::new();
        let _late_guard = p.register_youtube_op(&late_tok, pre_gen);
        assert!(
            late_tok.is_cancelled(),
            "registering a YouTube op after Phone::close must cancel its token"
        );
        drop(_late_guard);

        let (_addr, task) = serve(p.clone()).await.unwrap();
        let stale_reopen_tok = pm_sources::youtube::Cancel::new();
        let _stale_guard = p.register_youtube_op(&stale_reopen_tok, pre_gen);
        assert!(
            stale_reopen_tok.is_cancelled(),
            "pre-close generation must stay cancelled after Phone reopens"
        );
        drop(_stale_guard);

        let reopened_tok = pm_sources::youtube::Cancel::new();
        let _reopened_guard = p.register_youtube_op(&reopened_tok, p.youtube_open_gen());
        assert!(
            !reopened_tok.is_cancelled(),
            "reopening phone mode via serve must allow fresh YouTube ops"
        );
        task.abort();
        p.close();
    }
}
