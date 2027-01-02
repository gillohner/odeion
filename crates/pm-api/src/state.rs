//! Shared node state behind the API: library, outputs, zones, event fan-out.

use crate::sources::NodeSources;

/// A running sleep timer on a zone.
pub struct SleepTimer {
    /// Unix time in milliseconds when the zone pauses.
    pub ends_at_ms: u64,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for SleepTimer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
use crate::types::ApiEvent;
use pm_audio::PipelineConfig;
use pm_library::Library;
use pm_zones::{Output, OutputId, OutputRegistry, Zone, ZoneId, Zones};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tokio::sync::broadcast;

/// Static settings for [`NodeState::new`].
#[derive(Debug, Clone)]
pub struct NodeSettings {
    pub name: String,
    pub version: String,
    /// Path of the SQLite file, so a scan can use its own connection.
    pub db_path: PathBuf,
    pub scan_folders: Vec<PathBuf>,
    /// Where extracted cover art is written.
    pub art_dir: PathBuf,
    /// Where files from the homeserver's private storage are mirrored (a library folder).
    pub mirror_dir: PathBuf,
    pub pipeline: PipelineConfig,
    /// Optional bearer token; `None` = no auth (bind to localhost only).
    pub token: Option<String>,
    /// Username OpenSubsonic clients log in with (password = token).
    pub subsonic_user: String,
    /// Pinakes/Nexus settings; discovery is enabled when the contact validates.
    pub pubky: pm_pubky::PmPubkyConfig,
    /// How renderers reach this node's HTTP API (pull stream URLs); empty = `http://<listen>`.
    pub public_url: String,
    /// Discover UPnP/OpenHome renderers and offer them as outputs.
    pub upnp: bool,
    /// Discover Chromecast / Google Cast devices and offer them as outputs.
    pub cast: bool,
    /// Accept Squeezebox / squeezelite players (Slimproto) on this TCP port; 0 = off.
    pub slimproto_port: u16,
    /// Where a Pubky Ring sign-in stores the session secret (also read at start).
    pub session_secret_path: Option<PathBuf>,
    /// TIDAL developer app credentials; empty = TIDAL not offered.
    pub tidal: crate::tidal::TidalCredentials,
    pub spotify: crate::spotify::SpotifyCredentials,
    /// AcoustID application key (acoustid.org/new-application); empty = fingerprints
    /// are computed and cached but not looked up.
    pub acoustid_key: String,
    /// Jamendo developer app; empty = Jamendo not offered.
    pub jamendo: crate::jamendo::JamendoCredentials,
}

pub(crate) const CLEAR_UNDO_TTL: std::time::Duration = std::time::Duration::from_secs(5 * 60);

#[derive(Debug, Clone)]
pub(crate) struct SavedClearedQueue {
    pub cleared_at: std::time::Instant,
    pub zone_instance: u64,
    pub cleared: pm_zones::ClearedQueue,
    pub restored: bool,
    pub restored_version: Option<u64>,
}

pub struct NodeState {
    /// The config file the node was started with (a backup carries it, encrypted).
    config_file: Mutex<Option<PathBuf>>,
    /// The node's one Pubky client, built on first use and shared by every Pubky call.
    pubky_client: std::sync::OnceLock<pm_pubky::homeserver::NodeHomeserver>,
    /// See [`Self::enable_nexus_notice`].
    nexus_notice_enabled: std::sync::atomic::AtomicBool,
    /// The homeserver bundled with the node (deploy/bundle), managed through its admin API.
    bundled_homeserver: std::sync::OnceLock<crate::bundled::AdminEndpoint>,
    /// The folder shared with cloudflared and the homeserver config wrapper (deploy/bundle).
    tunnel_dir: std::sync::OnceLock<PathBuf>,
    /// The bundled homeserver's files folder, mounted read-only (`<dir>/<user>/<path>`).
    homeserver_files_dir: std::sync::OnceLock<PathBuf>,
    /// What auto-save last did (storage.rs).
    pub storage_save: Mutex<crate::storage::SaveState>,
    /// Uploads from the browser (add_music.rs).
    pub music_uploads: crate::add_music::Uploads,
    /// The background sync after a sign-in (or a restore), for the page.
    pub sync_activity: Mutex<crate::types::SyncActivity>,
    /// Zones a listener changed last (queue or transport): their plays are not the owner's
    /// listens until the owner changes the zone again (listens.rs).
    pub(crate) zones_in_listeners_hands: Mutex<std::collections::HashSet<String>>,
    /// Bounded idempotency cache for collection item Undo (`POST /playlists/{id}/items/restore`).
    pub(crate) collection_restore_ops:
        pm_pubky::collections_util::RestoreOpCache<crate::types::RestorePlaylistResult>,
    /// Last cleared queue per zone (in memory only, short TTL) for atomic Clear-queue Undo.
    pub(crate) cleared_queues: Mutex<HashMap<String, SavedClearedQueue>>,
    /// Serializes Undo per zone so concurrent duplicate requests cannot race.
    pub(crate) zone_undo_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Whether the background TTL eviction task for `cleared_queues` is currently scheduled.
    pub(crate) clear_undo_gc: std::sync::atomic::AtomicBool,
    /// The static sign-in return page for the project's apps (`[auth] return_page`).
    return_page: std::sync::RwLock<String>,
    /// What the last scan did (shown when it ends, and in Settings).
    pub last_scan: Mutex<Option<crate::types::LastScan>>,
    /// The node's sign-ins as a queue's own check reads them (`accounts::known_tokens`): read
    /// without the library lock while they haven't changed.
    pub(crate) known_tokens: std::sync::RwLock<Option<crate::accounts::KnownCache>>,
    /// The day each sign-in was last noted as used (`accounts::used_today`), by its hash: one
    /// write a day per sign-in.
    pub(crate) sign_ins_seen: Mutex<std::collections::HashMap<String, i64>>,
    pub name: String,
    /// Stable id of this node (a UUID kept in the library), for LAN discovery and controllers
    /// that remember a node across address changes.
    pub node_id: String,
    /// Remote access over iroh (ADR 0013): configuration and the running tunnel.
    pub remote: tokio::sync::Mutex<crate::remote::Remote>,
    /// The tunnel's key once it runs, for `/v1/info`.
    pub remote_id: std::sync::RwLock<Option<String>>,
    /// Keys the pull-stream URLs handed to renderers (`stream_key`), so a TV gets a URL for its
    /// own stream and never the API token. Kept in the library: URLs survive restarts.
    stream_secret: [u8; 32],
    /// Sonos players by output id, so a zone of Sonos players only groups them the Sonos way.
    pub sonos: Mutex<HashMap<OutputId, Arc<pm_out_upnp::UpnpOutput>>>,
    /// HEOS players (Denon, Marantz) among the renderers: a zone of them only is a HEOS group.
    pub heos: Mutex<HashMap<OutputId, Arc<pm_out_upnp::UpnpOutput>>>,
    /// Every UPnP renderer by output id: its zone follows the volume by event (upnp_events.rs).
    pub renderers: Mutex<HashMap<OutputId, Arc<pm_out_upnp::UpnpOutput>>>,
    /// The renderers' event subscriptions, by callback token.
    pub gena: crate::upnp_events::Gena,
    /// The snapserver whose groups are zones (`[outputs] snapcast`).
    snapcast: Mutex<Option<String>>,
    /// Offer AirPlay 1 receivers (`[outputs] airplay`).
    airplay: std::sync::atomic::AtomicBool,
    /// A proxy on this machine forwards to the node ([`Self::set_behind_proxy`]).
    behind_proxy: std::sync::atomic::AtomicBool,
    /// MPD servers to play to (`[outputs] mpd`).
    mpd: Mutex<Vec<pm_out_mpd::Server>>,
    /// Offer BluOS players (`[outputs] bluos`).
    bluos: std::sync::atomic::AtomicBool,
    /// BluOS players by output id: a zone of them only is a BluOS group.
    pub bluos_players: Mutex<HashMap<OutputId, Arc<pm_out_bluos::BluosOutput>>>,
    /// The zones as UPnP/DLNA MediaRenderers, once `start_renderer` ran.
    pub renderer: std::sync::OnceLock<Arc<pm_renderer::Renderer>>,
    /// The API port those renderers' descriptions are served on.
    renderer_port: std::sync::OnceLock<u16>,
    pub version: String,
    pub library: Arc<pm_library::LibraryLock>,
    /// Path of the SQLite file, so a scan can use its own connection.
    pub db_path: PathBuf,
    pub scan_folders: Vec<PathBuf>,
    pub art_dir: PathBuf,
    pub mirror_dir: PathBuf,
    pub outputs: OutputRegistry,
    pub zones: Zones,
    /// Optional bearer token; `None` = no auth (bind to localhost only). Read with
    /// [`NodeState::token`]; only [`crate::access_token`] changes it.
    pub(crate) token: std::sync::RwLock<Option<String>>,
    /// Bounded concurrency and in-flight coalescing for podcast RSS feed fetches (`podcasts.rs`).
    pub(crate) feed_fetch_gate: crate::podcasts::FeedFetchGate,
    /// Usage insights (usage.rs): off until the owner turns them on; their file is in the data
    /// folder, never in a backup. Tasks holding it weakly write and end what has run out.
    pub(crate) usage: Arc<crate::usage::Usage>,
    /// The file the token came from when the node made it itself (`<data_dir>/api-token`), so the
    /// owner may replace it; `None` when it is set in the config or there is none.
    token_file: std::sync::OnceLock<PathBuf>,
    /// Counts token replacements; the owner's event sockets end when it moves.
    pub(crate) token_changed: tokio::sync::watch::Sender<u64>,
    pub subsonic_user: String,
    pub public_url: String,
    pub upnp: bool,
    pub cast: bool,
    pub slimproto_port: u16,
    pub session_secret_path: Option<PathBuf>,
    pub pubky: pm_pubky::PmPubkyConfig,
    /// Pinakes/Nexus discovery, active Pinakes base URL, and monotonic epoch behind ONE lock so
    /// every reader snapshots `(epoch, client)` atomically without stale-address races.
    discovery_slot: std::sync::RwLock<DiscoverySlot>,
    /// The contact for outbound User-Agent strings: from the config, else the
    /// one saved through the API (`node.contact`), else empty.
    pub contact: std::sync::RwLock<String>,
    /// A sign-in in progress (POST /v1/pubky/login).
    pub login: tokio::sync::Mutex<Option<pm_pubky::homeserver::LoginFlow>>,
    /// Bulk uploads to the homeserver's private storage, by job id (files.rs).
    pub upload_jobs: std::sync::Mutex<std::collections::HashMap<String, crate::types::UploadProgress>>,
    /// What the Pinakes in use ships (the names of its `/v1/info` limits), asked at most every
    /// ten minutes (`home::pinakes_limits`).
    pub pinakes_caps: std::sync::Mutex<Option<(std::time::Instant, Vec<String>)>>,
    pub(crate) profile_cache: crate::profiles::ProfileCache,
    /// Short cache for profiles read straight from homeservers when Nexus failed (`follow_known = false`).
    pub(crate) hs_profile_cache: crate::profiles::HsProfileCache,
    /// Dead-homeserver negative cache (5 min TTL) for Discover/Home collection fetches (`f L-f`).
    pub(crate) dead_hs_cache: std::sync::Mutex<HashMap<String, std::time::Instant>>,
    /// Timestamp of the last Nexus failure/timeout; skipped for 30 s on lists, presence, and Ring login (`f M3`).
    pub(crate) nexus_failed_at: std::sync::Mutex<Option<std::time::Instant>>,
    /// Per-person in-flight tag-sync deduplication for Home/Discover (`f N2`).
    pub(crate) person_tag_fetches: crate::personal_tags::PersonTagFetches,
    #[cfg(test)]
    pub(crate) started_tag_fetches: std::sync::atomic::AtomicUsize,
    #[cfg(test)]
    pub(crate) hs_profile_reads: std::sync::atomic::AtomicUsize,
    /// Short per-viewer cache for `GET /v1/shared/following`, cleared on bookmark changes.
    /// Stores `(generation, Option<FollowingCacheEntry>)` so stale fetches don't overwrite invalidations.
    pub(crate) following_cache: Mutex<HashMap<String, (u64, Option<crate::shared::FollowingCacheEntry>)>>,
    /// Own closed collection posts whose `has_public_post` check timed out, retried last on the
    /// next tag pass with a longer per-post timeout (`l` closed-clean).
    pub(crate) closed_clean_timeouts: Mutex<std::collections::HashSet<(String, String)>>,
    /// Copies to the homeserver: the queue, kept across restarts (copy_jobs.rs).
    pub(crate) copy_jobs: crate::copy_jobs::CopyJobs,
    /// A fake homeserver and disk for the copy jobs' tests (copy_guard.rs); none in use.
    #[allow(clippy::type_complexity)]
    pub(crate) copy_seams: std::sync::Mutex<(
        Option<Arc<dyn crate::copy_guard::Target>>,
        Option<Arc<dyn crate::copy_guard::Room>>,
    )>,
    /// Controller sign-ins in progress: id → (flow, started, who asked: `lib::login_origin`,
    /// what is signing in (an app of the owner's or a browser, and what it said it is), the music
    /// access revision when it started).
    #[allow(clippy::type_complexity)]
    pub controller_logins: tokio::sync::Mutex<
        std::collections::HashMap<
            String,
            (
                Arc<pm_pubky::homeserver::LoginFlow>,
                std::time::Instant,
                String,
                crate::accounts::NewSignIn,
                u64,
            ),
        >,
    >,
    /// Per-sign-in poll locks: two browser tabs polling the same pending id serialize here
    /// instead of polling the relay concurrently, while different sign-ins never wait on each other.
    pub controller_poll_locks:
        tokio::sync::Mutex<std::collections::HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// When a controller log in last warmed the homeserver records (`lib::controller_login_start`,
    /// a route that needs no token): its lookups run one at a time and at most every
    /// `lib::CONTROLLER_WARM_EVERY`.
    pub controller_warmed: tokio::sync::Mutex<Option<std::time::Instant>>,
    /// Renewal codes the owner's page got for its next Pubky Ring log in (`POST
    /// /v1/auth/pubky/renewal`): code → when. Good until a renewal succeeds.
    pub renewals: std::sync::Mutex<std::collections::HashMap<String, std::time::Instant>>,
    /// Listeners' homeservers as a test stands them in (personal.rs); none: their grants.
    personal_homeserver: Mutex<Option<Arc<dyn crate::personal::PersonalHomeserver>>>,
    /// Owner identity override for offline tests (`home` & `profiles` owner-path coverage).
    #[cfg(test)]
    test_owner: Mutex<Option<String>>,
    /// The zones' source factory, also the per-output DSP registry.
    pub sources: Arc<NodeSources>,
    pub events: crate::events::EventBus,
    /// Homeserver sync, when the node has a Pubky session.
    pub sync: Mutex<Option<Arc<crate::sync::PubkySync>>>,
    /// Held across one sync of the node's sign-ins with the vault (`vault_cache`), and across
    /// "Sign out everywhere", so two never interleave.
    pub vault_pass: tokio::sync::Mutex<()>,
    /// One scheduled backup at a time (`backup::run_scheduled`).
    pub backup_run: Arc<tokio::sync::Mutex<()>>,
    /// Folder watcher, kept alive here.
    pub watcher: Mutex<Option<notify::RecommendedWatcher>>,
    /// Sleep timers: the zone pauses when its deadline passes.
    pub sleep: Mutex<HashMap<ZoneId, SleepTimer>>,
    /// Pull outputs by stream name (they are also in `outputs`).
    pub pulls: Mutex<HashMap<String, Arc<pm_zones::outputs::PullOutput>>>,
    /// Held while the people roster is read, changed and stored (`people::update`), so no change
    /// is made to a copy older than one stored meanwhile. Public so tests can stand for a change
    /// under way.
    pub roster: tokio::sync::Mutex<()>,
    /// Removals whose roster change has landed but whose cleanup is still running. Restore
    /// waits for these without holding the roster lock, so it cannot re-add someone midway.
    pub(crate) removing_people: Mutex<std::collections::HashSet<String>>,
    pub(crate) people_access: Mutex<crate::people::AccessRevisions>,
    /// Each listener's homeserver operations, and their membership changes, one at a time
    /// (personal.rs `person_lock`, `membership_lock`).
    pub(crate) person_locks: crate::personal::PersonLocks,
    pub(crate) membership_locks: crate::personal::PersonLocks,
    /// How to find outputs again (local devices, endpoints); set by the binary.
    #[allow(clippy::type_complexity)]
    pub discover: Mutex<Option<Arc<dyn Fn() -> Vec<Arc<dyn Output>> + Send + Sync>>>,
    /// The key of each registered endpoint, by address, shared with its outputs; loaded from
    /// `endpoint-keys.json` on first use.
    endpoint_keys: Mutex<Option<HashMap<String, pm_out_net::KeyCell>>>,
    #[cfg(test)]
    pub(crate) owner_hs: Mutex<Option<Arc<dyn crate::sync::OwnerSyncIo>>>,
    #[cfg(test)]
    pub(crate) owner_hs_pass: Arc<tokio::sync::Mutex<()>>,
    #[cfg(test)]
    #[allow(clippy::type_complexity)]
    pub(crate) following_read_hook: Mutex<
        Option<
            Arc<
                dyn Fn(
                        String,
                        String,
                    ) -> futures_util::future::BoxFuture<
                        'static,
                        Result<pm_pubky::Playlist, crate::ApiError>,
                    > + Send
                    + Sync,
            >,
        >,
    >,
    /// Cover Art Archive origin; tests point it at a local server.
    pub caa_base: std::sync::RwLock<String>,
    /// Internet Archive origin; tests point it at a local server.
    pub archive_base: std::sync::RwLock<String>,
    /// Audius discovery node; empty = resolve through api.audius.co.
    pub audius_base: std::sync::RwLock<String>,
    /// ListenBrainz API origin (tests point it at a mock).
    pub listenbrainz_base: std::sync::RwLock<String>,
    /// TIDAL: developer credentials and the API / auth / login origins (tests point them at a mock);
    /// shared with the source factory so the audio thread can resolve `tidal:track:` URIs.
    pub tidal: crate::tidal::SharedEndpoints,
    pub spotify: crate::spotify::SharedEndpoints,
    /// AcoustID key and origin (tests point it at a mock).
    pub acoustid: std::sync::RwLock<crate::identify::AcoustIdSettings>,
    /// MusicBrainz ws/2 origin for identification suggestions (tests: a mock).
    pub mb_base: std::sync::RwLock<String>,
    /// Per-node LRCLIB origin override (tests: a mock; `None` uses `crate::lrclib::base()`).
    pub lrclib_base: std::sync::RwLock<Option<String>>,
    /// The MusicBrainz proxy's cache and queue (`/mb/ws/2`, mbproxy.rs).
    pub mb_proxy: crate::mbproxy::Proxy,
    /// The TIDAL and Qobuz tracks on their way to browsers and the app's player (growing.rs).
    pub streams: crate::growing::Streams,
    /// OpenStreetMap Nominatim origin for the Home city (tests: a mock).
    pub nominatim_base: std::sync::RwLock<String>,
    /// The library identification job's progress.
    pub identify: Mutex<crate::identify::IdentifyProgress>,
    /// An automatic run waits for a scan or a run to end ([`crate::identify::after_scan`]): one
    /// waiter at a time.
    pub(crate) identify_waiting: std::sync::atomic::AtomicBool,
    /// WebDAV and drive scans going (they don't take the library folders' scan slot): an automatic
    /// run waits for them too.
    pub(crate) side_scans: std::sync::atomic::AtomicUsize,
    /// Held by every scan while it reads and writes the library (the folders', the watcher's, a
    /// WebDAV share's, a drive's) and by a match correction: a scan that read a file before a
    /// correction can't store what it read after it. Scans wait for it; a correction waits a
    /// while ([`crate::identify`]).
    pub(crate) scan_gate: Mutex<()>,
    /// A backup restore or a folder move going (they replace the library or move its paths):
    /// match corrections are refused meanwhile ([`Self::no_corrections`]).
    pub(crate) corrections_held: std::sync::atomic::AtomicUsize,
    /// Match corrections going, counted from before they look at [`Self::corrections_held`].
    pub(crate) correcting: std::sync::atomic::AtomicUsize,
    /// Settling left songs because a scan held the gate: the next scan's end settles again, also
    /// when it changed nothing ([`crate::identify::after_scan`]).
    pub(crate) settle_again: std::sync::atomic::AtomicBool,
    /// Tests: called by the library folders' scan with each file read, before its write.
    #[cfg(test)]
    pub(crate) scan_read_hook: Mutex<Option<pm_library::scan::AfterRead>>,
    /// Default Pinakes base URL from node configuration (preserved so clearing runtime override resets cleanly).
    pub default_pinakes_base: String,
    /// Incremented atomically inside `discovery_slot` whenever [`Self::set_pinakes_base`] switches
    /// Pinakes servers so in-flight readers and suggested-tags workers drop stale writes.
    pub(crate) pinakes_epoch: Arc<std::sync::atomic::AtomicU64>,
    /// Cooldown/wake coordination for the Pinakes suggested-tags background filler.
    pub(crate) suggested_running: std::sync::atomic::AtomicBool,
    pub(crate) suggested_wake: Arc<tokio::sync::Notify>,
    pub(crate) suggested_backfill_dirty: std::sync::atomic::AtomicBool,
    /// Pinakes cards for any link: by-uri, then paced resolves, cached.
    pub pinakes_reader: crate::pinakes_reader::PinakesReader,
    /// Explicit test origin allowlist for guarded listener podcast fetches (`pm_sources::guarded`).
    pub(crate) test_allow: pm_sources::guarded::TestAllow,
    /// Deezer API origin (tests point it at a mock).
    pub deezer_base: crate::deezer::SharedBase,
    /// Jamendo credentials and origin, shared with the audio thread.
    pub jamendo: crate::jamendo::SharedEndpoints,
    /// The user's own (Open)Subsonic server, shared with the audio thread.
    pub opensubsonic: crate::opensubsonic::Shared,
    /// The user's Jellyfin, shared with the audio thread.
    pub jellyfin: crate::jellyfin::Shared,
    /// The user's Plex, shared with the audio thread.
    pub plex: crate::plex::Shared,
    /// WebDAV shares that are library roots, shared with the audio thread.
    pub webdav: crate::webdav::Shared,
    /// Google Drive and OneDrive folders that are library roots, shared with the audio thread.
    pub drives: crate::drives::Shared,
    /// The user's Audiobookshelf, shared with the audio thread.
    pub audiobookshelf: crate::audiobookshelf::Shared,
    /// MusicBrainz / Wikidata / Wikipedia / Commons origins for artist info.
    pub info_bases: std::sync::RwLock<crate::artist_info::InfoBases>,
    /// `/v1/search`'s answers, cached a few minutes per query and source (search.rs).
    pub(crate) search_answers: crate::search::AnswerCache,
    /// Bumped each time the cached library answers are dropped (search.rs
    /// `forget_library_answers`), so a library answer made meanwhile isn't kept.
    pub(crate) search_library_epoch: std::sync::atomic::AtomicU64,
    /// In-flight AI requests keyed by caller slot (at most one per person; Stop cancels via watch).
    pub(crate) ai_inflight: Mutex<HashMap<String, (u64, tokio::sync::watch::Sender<bool>)>>,
    pub(crate) ai_req_seq: std::sync::atomic::AtomicU64,
    pub(crate) ai_timeout: std::sync::RwLock<std::time::Duration>,
    /// The services whose app node.toml or the environment sets, recorded before the admin's own
    /// apps are applied (apps.rs `from_config`).
    pub(crate) apps_from_config: std::sync::OnceLock<Vec<&'static str>>,
    /// Who on this node listens where, and the listen-along groups (presence.rs).
    pub presence: crate::presence::Presence,
    /// Shared async HTTP client for contact-requiring upstreams (MusicBrainz, Wikimedia,
    /// Nominatim, Pinakes), rebuilt when the contact (and so the User-Agent) changes: `(ua, client)`.
    http: Mutex<Option<(String, reqwest::Client)>>,
    scanning: Mutex<bool>,
    /// The node was asked to stop ([`Self::begin_stop`]): no new request is taken.
    stopping: std::sync::atomic::AtomicBool,
    /// Requests still being answered are ended ([`Self::end_requests`]).
    requests_ended: tokio::sync::watch::Sender<bool>,
    /// How many requests are being answered right now, on all listeners ([`Self::request_began`]).
    requests_in_flight: tokio::sync::watch::Sender<usize>,
    /// Sources the owner switched off (Sources page): hidden everywhere, sign-ins kept.
    sources_off: std::sync::RwLock<std::collections::HashSet<String>>,
    /// `public_url` was not configured: the binary picked this machine's network address for
    /// speakers. Browser-facing addresses (sign-in callbacks) then follow the request instead.
    public_url_guessed: std::sync::atomic::AtomicBool,
}

#[derive(Clone)]
pub(crate) struct DiscoverySlot {
    pub epoch: u64,
    pub base: String,
    pub discovery: Option<Arc<pm_pubky::Discovery>>,
}

/// Library setting: JSON list of the source ids switched off.
pub const SOURCES_OFF_KEY: &str = "sources.off";

fn load_sources_off(lib: &Library) -> std::collections::HashSet<String> {
    lib.get_setting(SOURCES_OFF_KEY)
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_str(&v).ok())
        .unwrap_or_default()
}

/// Outputs found on the network (discovery, Squeezebox players) are added while the node has
/// fewer outputs than this.
pub const MAX_FOUND_OUTPUTS: usize = 256;
/// Library setting: JSON list of renderer addresses added by hand.
const UPNP_ADDRESSES_KEY: &str = "outputs.upnp_addresses";
/// Each UPnP renderer that had a zone: its UDN → its description URL, so a start whose SSDP
/// search misses it (a lost datagram, a device slow to answer) still finds it.
const UPNP_KNOWN_KEY: &str = "outputs.upnp_known";

/// One mDNS look for AirPlay receivers and BluOS players ([`NodeState::spawn_mdns_passes`]). Blocking.
pub(crate) type MdnsBrowse =
    Arc<dyn Fn() -> (Vec<pm_out_airplay::Device>, Vec<pm_out_bluos::Player>) + Send + Sync>;

/// Where a UPnP renderer that had a zone was described, and when (Unix seconds) it was last seen.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct KnownRenderer {
    pub location: String,
    pub seen: u64,
}
/// Endpoint addresses (the desktop app's player) it registered.
const ENDPOINT_ADDRESSES_KEY: &str = "outputs.endpoint_addresses";
/// Their keys, by address, in the data folder (0600): `{"<host:port>": "<key>"}`. Not in the
/// library database, so a library backup or copy never carries them.
const ENDPOINT_KEYS_FILE: &str = "endpoint-keys.json";

/// The public page of a Pubky identity, usable as an upstream contact.
pub fn profile_url(z32: &str) -> String {
    format!("https://pubky.app/profile/{z32}")
}

impl NodeState {
    /// Whether a source is switched on. Off means hidden everywhere: search, Home, item pages,
    /// play-from order, menus. Its sign-in and settings stay. `library` is always on.
    pub fn source_enabled(&self, id: &str) -> bool {
        !self.sources_off.read().expect("sources_off lock").contains(id)
    }

    /// Switch a source on or off (persisted).
    pub fn set_source_enabled(&self, id: &str, on: bool) -> Result<(), pm_library::LibraryError> {
        let mut off = self.sources_off.write().expect("sources_off lock");
        if on {
            off.remove(id);
        } else {
            off.insert(id.to_string());
        }
        let mut list: Vec<&String> = off.iter().collect();
        list.sort();
        let json = serde_json::to_string(&list).expect("list serializes");
        self.library
            .lock()
            .expect("library poisoned")
            .set_setting(SOURCES_OFF_KEY, &json)
    }

    /// Read the switched-off sources again (after a restore replaced the settings).
    pub fn reload_sources_off(&self) {
        let fresh = load_sources_off(&self.library.lock().expect("library poisoned"));
        *self.sources_off.write().expect("sources_off lock") = fresh;
    }

    pub fn new(settings: NodeSettings, library: Library, outputs: OutputRegistry) -> Arc<Self> {
        // Usage insights keep their file next to the library (never in a backup)
        let usage = crate::usage::Usage::housekept(
            settings
                .db_path
                .parent()
                .unwrap_or_else(|| std::path::Path::new(".")),
        );
        // A key entered in Settings wins over the configured one
        let acoustid_key = library
            .get_setting(crate::identify::KEY_SETTING)
            .ok()
            .flatten()
            .filter(|k| !k.is_empty())
            .unwrap_or_else(|| settings.acoustid_key.clone());
        let node_id = node_id(&library);
        let stream_secret = stream_secret(&library);
        let library = Arc::new(pm_library::LibraryLock::new(library));
        let tidal: crate::tidal::SharedEndpoints =
            Arc::new(std::sync::RwLock::new(crate::tidal::TidalEndpoints {
                creds: settings.tidal.clone(),
                ..Default::default()
            }));
        let deezer_base = crate::deezer::shared_base();
        let jamendo: crate::jamendo::SharedEndpoints =
            Arc::new(std::sync::RwLock::new(crate::jamendo::JamendoEndpoints {
                creds: settings.jamendo.clone(),
                ..Default::default()
            }));
        let spotify: crate::spotify::SharedEndpoints =
            Arc::new(std::sync::RwLock::new(crate::spotify::SpotifyEndpoints {
                creds: settings.spotify.clone(),
                ..Default::default()
            }));
        let opensubsonic: crate::opensubsonic::Shared = Arc::new(std::sync::RwLock::new(
            crate::opensubsonic::load(&library.lock().expect("library poisoned")),
        ));
        let jellyfin: crate::jellyfin::Shared = Arc::new(std::sync::RwLock::new(crate::jellyfin::load(
            &library.lock().expect("library poisoned"),
        )));
        let plex: crate::plex::Shared = Arc::new(std::sync::RwLock::new(crate::plex::load(
            &library.lock().expect("library poisoned"),
        )));
        let webdav: crate::webdav::Shared = Arc::new(std::sync::RwLock::new(crate::webdav::load(
            &library.lock().expect("library poisoned"),
        )));
        let drives: crate::drives::Shared = Arc::new(std::sync::RwLock::new(crate::drives::load(
            &library.lock().expect("library poisoned"),
            Default::default(),
        )));
        let audiobookshelf: crate::audiobookshelf::Shared = Arc::new(std::sync::RwLock::new(
            crate::audiobookshelf::load(&library.lock().expect("library poisoned")),
        ));
        let sources = Arc::new(NodeSources::new(
            library.clone(),
            settings.pipeline,
            tidal.clone(),
            deezer_base.clone(),
            jamendo.clone(),
            opensubsonic.clone(),
            jellyfin.clone(),
            plex.clone(),
            audiobookshelf.clone(),
            webdav.clone(),
            drives.clone(),
        ));
        let events = crate::events::EventBus::new(1024);
        let sources_off =
            std::sync::RwLock::new(load_sources_off(&library.lock().expect("library poisoned")));
        // A contact saved through the API wins over an unset config value.
        let mut pubky = settings.pubky;
        // (a former default, in the config or saved, is the present one: `current_pinakes_base`)
        let default_pinakes_base = pm_pubky::config::current_pinakes_base(&pubky.pinakes_base).to_string();
        pubky.pinakes_base = default_pinakes_base.clone();
        let saved_pinakes_base = library
            .lock()
            .expect("library poisoned")
            .get_setting(PINAKES_BASE_KEY)
            .ok()
            .flatten()
            .map(|s| pm_pubky::config::current_pinakes_base(&s).to_string())
            .filter(|s| valid_http_url(s));
        if let Some(base) = saved_pinakes_base {
            pubky.pinakes_base = base;
        }
        let pinakes_base = pubky.pinakes_base.clone();
        if pubky.validate_contact().is_err() {
            if let Ok(Some(saved)) = library.lock().expect("library poisoned").get_setting(CONTACT_KEY) {
                if pm_pubky::config::validate_contact(&saved).is_ok() {
                    pubky.user_agent_contact = saved;
                }
            }
        }
        let contact = if pubky.validate_contact().is_ok() {
            pubky.user_agent_contact.clone()
        } else {
            String::new()
        };
        let discovery = match pubky.validate_contact() {
            Ok(()) => match (
                pm_pubky::PinakesClient::new(&pubky),
                pm_pubky::NexusClient::new(&pubky),
            ) {
                (Ok(p), Ok(n)) => Some(Arc::new(pm_pubky::Discovery::new(p, n))),
                _ => None,
            },
            Err(_) => None,
        };
        let node = Arc::new(Self {
            node_id,
            remote: Default::default(),
            remote_id: Default::default(),
            stream_secret,
            sonos: Default::default(),
            heos: Default::default(),
            renderers: Default::default(),
            gena: Default::default(),
            snapcast: Default::default(),
            airplay: Default::default(),
            behind_proxy: Default::default(),
            mpd: Default::default(),
            bluos: Default::default(),
            bluos_players: Default::default(),
            renderer: Default::default(),
            renderer_port: Default::default(),
            name: settings.name,
            version: settings.version,
            library,
            db_path: settings.db_path,
            scan_folders: settings.scan_folders,
            art_dir: settings.art_dir,
            mirror_dir: settings.mirror_dir,
            outputs,
            zones: Zones::new(sources.clone()),
            sources,
            token: std::sync::RwLock::new(settings.token),
            feed_fetch_gate: Default::default(),
            usage,
            token_file: std::sync::OnceLock::new(),
            token_changed: tokio::sync::watch::channel(0).0,
            subsonic_user: settings.subsonic_user,
            public_url: settings.public_url,
            upnp: settings.upnp,
            cast: settings.cast,
            slimproto_port: settings.slimproto_port,
            session_secret_path: settings.session_secret_path,
            pubky,
            discovery_slot: std::sync::RwLock::new(DiscoverySlot {
                epoch: 0,
                base: pinakes_base,
                discovery,
            }),
            contact: std::sync::RwLock::new(contact),
            default_pinakes_base,
            pinakes_epoch: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            suggested_running: Default::default(),
            suggested_wake: Arc::new(tokio::sync::Notify::new()),
            suggested_backfill_dirty: std::sync::atomic::AtomicBool::new(true),
            login: tokio::sync::Mutex::new(None),
            controller_logins: tokio::sync::Mutex::new(std::collections::HashMap::new()),
            controller_poll_locks: tokio::sync::Mutex::new(std::collections::HashMap::new()),
            controller_warmed: tokio::sync::Mutex::new(None),
            renewals: Default::default(),
            personal_homeserver: Mutex::new(None),
            #[cfg(test)]
            test_owner: Mutex::new(None),
            upload_jobs: Default::default(),
            pinakes_caps: Default::default(),
            profile_cache: Default::default(),
            hs_profile_cache: Default::default(),
            dead_hs_cache: Default::default(),
            nexus_failed_at: Default::default(),
            person_tag_fetches: Default::default(),
            #[cfg(test)]
            started_tag_fetches: Default::default(),
            #[cfg(test)]
            hs_profile_reads: Default::default(),
            copy_seams: Default::default(),
            copy_jobs: Default::default(),
            events,
            sources_off,
            sync: Mutex::new(None),
            vault_pass: tokio::sync::Mutex::new(()),
            backup_run: Arc::new(tokio::sync::Mutex::new(())),
            watcher: Mutex::new(None),
            sleep: Mutex::new(HashMap::new()),
            roster: tokio::sync::Mutex::new(()),
            removing_people: Mutex::new(Default::default()),
            people_access: Mutex::new(Default::default()),
            person_locks: Default::default(),
            membership_locks: Default::default(),
            discover: Mutex::new(None),
            endpoint_keys: Mutex::new(None),
            #[cfg(test)]
            owner_hs: Mutex::new(None),
            #[cfg(test)]
            owner_hs_pass: Arc::new(tokio::sync::Mutex::new(())),
            #[cfg(test)]
            following_read_hook: Mutex::new(None),
            pulls: Mutex::new(HashMap::new()),
            caa_base: std::sync::RwLock::new("https://coverartarchive.org".into()),
            info_bases: std::sync::RwLock::new(crate::artist_info::InfoBases::default()),
            archive_base: std::sync::RwLock::new("https://archive.org".into()),
            audius_base: std::sync::RwLock::new(String::new()),
            listenbrainz_base: std::sync::RwLock::new(crate::listenbrainz::API_BASE.to_string()),
            deezer_base,
            jamendo,
            opensubsonic,
            jellyfin,
            plex,
            audiobookshelf,
            webdav,
            drives,
            spotify,
            acoustid: std::sync::RwLock::new(crate::identify::AcoustIdSettings {
                api_key: acoustid_key,
                base_url: "https://api.acoustid.org".into(),
                configured: settings.acoustid_key.clone(),
            }),
            mb_base: std::sync::RwLock::new("https://musicbrainz.org/ws/2".into()),
            lrclib_base: std::sync::RwLock::new(None),
            mb_proxy: Default::default(),
            streams: Default::default(),
            nominatim_base: std::sync::RwLock::new("https://nominatim.openstreetmap.org".into()),
            identify: Mutex::new(Default::default()),
            identify_waiting: Default::default(),
            side_scans: Default::default(),
            scan_gate: Mutex::new(()),
            corrections_held: Default::default(),
            correcting: Default::default(),
            settle_again: Default::default(),
            #[cfg(test)]
            scan_read_hook: Mutex::new(None),
            pinakes_reader: Default::default(),
            test_allow: Default::default(),
            presence: Default::default(),
            search_answers: Default::default(),
            search_library_epoch: Default::default(),
            ai_inflight: Default::default(),
            ai_req_seq: Default::default(),
            ai_timeout: std::sync::RwLock::new(pm_pubky::ai::AI_DEFAULT_TIMEOUT),
            apps_from_config: Default::default(),
            tidal,
            http: Mutex::new(None),
            scanning: Mutex::new(false),
            stopping: Default::default(),
            requests_ended: tokio::sync::watch::channel(false).0,
            requests_in_flight: tokio::sync::watch::channel(0).0,
            public_url_guessed: Default::default(),
            config_file: Mutex::new(None),
            pubky_client: std::sync::OnceLock::new(),
            nexus_notice_enabled: std::sync::atomic::AtomicBool::new(false),
            bundled_homeserver: std::sync::OnceLock::new(),
            tunnel_dir: std::sync::OnceLock::new(),
            homeserver_files_dir: std::sync::OnceLock::new(),
            storage_save: Mutex::new(Default::default()),
            music_uploads: Default::default(),
            sync_activity: Mutex::new(Default::default()),
            zones_in_listeners_hands: Mutex::new(Default::default()),
            collection_restore_ops: Default::default(),
            cleared_queues: Mutex::new(Default::default()),
            zone_undo_locks: Mutex::new(Default::default()),
            clear_undo_gc: Default::default(),
            return_page: std::sync::RwLock::new(crate::project_apps::RETURN_PAGE.to_string()),
            last_scan: Mutex::new(None),
            known_tokens: std::sync::RwLock::new(None),
            sign_ins_seen: Mutex::new(Default::default()),
            following_cache: Default::default(),
            closed_clean_timeouts: Default::default(),
        });
        // A queue's links on the node lose their sign-in on the way in (pm_zones::node_link_path),
        // and a link under any other name loses the node's own sign-ins
        node.zones.set_node_origins(node.node_origins());
        let weak = Arc::downgrade(&node);
        node.zones.set_token_check(Some(Arc::new(move |t: &str| {
            weak.upgrade()
                .is_some_and(|s| crate::accounts::is_node_token_if_free(&s, t))
        })));
        // Every volume request for a zone is held to its volume limit (DSP settings) in the zone
        // itself, whoever asks: the pages, announcements, UPnP controllers, Subsonic clients
        let weak = Arc::downgrade(&node);
        node.zones
            .set_volume_limit(Some(Arc::new(move |o: &pm_zones::OutputId| {
                weak.upgrade().and_then(|s| s.sources.volume_limit(o))
            })));
        node
    }

    /// The node's own addresses for its links (`scheme://host[:port]` of `public_url`): a
    /// `/v1/…` link there is the node's, one on any other host is someone else's.
    pub fn node_origins(&self) -> Vec<String> {
        origin_of(&self.public_url).into_iter().collect()
    }

    /// Create a zone and forward its state and events to the API stream.
    /// Call from inside a tokio runtime. The zone's last queue (saved in the
    /// library settings on every queue change) is restored, stopped.
    pub fn create_zone(self: &Arc<Self>, name: &str, output: Arc<dyn Output>) -> Arc<Zone> {
        let zone = self.zones.create(name, output);
        // A zone made while the node stops (a player found, a Squeezebox connecting, a group
        // made by a request still being answered) is closed like the others: it is in the list
        // by now, and the stop sets its mark before it reads that list ([`Self::stop_for_exit`]),
        // so one of the two closes it
        if self.is_stopping() {
            zone.close();
        }
        self.restore_queue(&zone);
        // The zone's crossfade (`PUT /v1/zones/{id}/crossfade`), kept across restarts
        if let Ok(Some(ms)) = self
            .library
            .lock()
            .expect("library poisoned")
            .get_setting(&crossfade_key(zone.id()))
        {
            if let Ok(ms) = ms.parse::<u64>() {
                zone.set_crossfade_ms(ms);
            }
        }
        let events = self.events.clone();
        let library = self.library.clone();
        let key = queue_key(zone.id());
        let shuffled = zone.clone();
        let mut state_rx = zone.watch();
        // Every controller learns about the new zone at once, not on its first change.
        let initial = state_rx.borrow_and_update().clone();
        // The queue version saved so far, taken before the saving task below starts: the task
        // may first run only after the engine has published changes (a loaded machine), and
        // those must still be saved
        let mut saved_version = initial.queue_version;
        let _ = self.events.send(ApiEvent::Zone { state: initial });
        // The output's level, read back now and every few seconds (a Linn's own remote changes
        // it; the pages show what the device says), for outputs with a hardware volume. The
        // task ends with the zone.
        if zone.output().caps().hw_volume.is_some() {
            // A UPnP renderer that sends events: followed live; the poll steps aside meanwhile
            let following = Arc::new(crate::upnp_events::Following::default());
            let renderer = self
                .renderers
                .lock()
                .expect("renderers lock")
                .get(&zone.output().id())
                .cloned();
            if let Some(out) = renderer {
                crate::upnp_events::follow(self, &zone, out, following.clone());
            }
            let weak = Arc::downgrade(&zone);
            let node = Arc::downgrade(self);
            let zid = zone.id().clone();
            let bus = self.events.clone();
            tokio::spawn(async move {
                let every = volume_poll();
                let mut tick = tokio::time::interval(every);
                // A slow device doesn't get reads back to back (a set waits on the same lock)
                tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                let mut first = true;
                loop {
                    // A page that connects reads the level at once, not on the next tick
                    tokio::select! {
                        _ = tick.tick() => {}
                        _ = bus.first_watcher() => tick.reset(),
                    }
                    // Gone from the registry (ungrouped, the device left): the poll ends too
                    let Some(n) = node.upgrade() else { break };
                    if n.zones.get(&zid).is_none() {
                        break;
                    }
                    // Read once at the start; after that only while someone is looking and no
                    // events are coming
                    if !first
                        && (!n.events.watched() || following.live.load(std::sync::atomic::Ordering::Relaxed))
                    {
                        continue;
                    }
                    first = false;
                    drop(n);
                    let Some(z) = weak.upgrade() else { break };
                    // An unreachable device holds the lock no longer than this
                    let _ = tokio::time::timeout(
                        every.min(std::time::Duration::from_secs(4)),
                        z.refresh_volume(),
                    )
                    .await;
                }
            });
        }
        tokio::spawn(async move {
            while state_rx.changed().await.is_ok() {
                let state = state_rx.borrow_and_update().clone();
                if state.queue_version != saved_version {
                    // One look at the queue: the items and, while shuffled, their original
                    // order belong together (a change between two reads would save a wrong one)
                    let snap = shuffled.queue_snapshot();
                    saved_version = snap.version;
                    let saved = SavedQueue {
                        items: snap.items,
                        repeat: snap.repeat,
                        radio: snap.radio,
                        shuffle: snap.shuffle,
                        order: snap.order,
                    };
                    if let Ok(json) = serde_json::to_string(&saved) {
                        let lib = library.lock().expect("library poisoned");
                        if let Err(e) = lib.set_setting(&key, &json) {
                            tracing::warn!(error = %e, "saving queue");
                        }
                    }
                }
                let _ = events.send(ApiEvent::Zone { state });
            }
        });
        let events = self.events.clone();
        let mut ev_rx = zone.subscribe();
        let id = zone.id().clone();
        let library = self.library.clone();
        let zone_for_radio = zone.clone();
        let node = Arc::downgrade(self);
        tokio::spawn(async move {
            // A song left early for another one (Next, a row picked) is a skip, kept apart from plays
            let mut skips = SkipWatch::default();
            // The queue item that last really started (radio after a streaming song goes on only
            // from one that played, never from picks that all failed to open)
            let mut last_started: Option<u64> = None;
            loop {
                match ev_rx.recv().await {
                    Ok(event) => {
                        if let Some(uri) = skips.seen(&event, std::time::Instant::now()) {
                            if let Ok(lib) = library.lock() {
                                let _ = lib.record_skip(&uri);
                            }
                        }
                        if let pm_zones::ZoneEvent::TrackStarted { item, .. } = &event {
                            last_started = Some(item.id);
                            if let Some(n) = node.upgrade() {
                                on_zone_track_started(&n, &id.0, item);
                                if let Some(listener) =
                                    crate::personal_listens::zone_listener_of(&n, &id.0, item)
                                {
                                    crate::personal_listens::record_zone_play(&n, &listener, &id.0, item);
                                } else if item.by.is_none()
                                    && (crate::party::open_on(&n, &id.0)
                                        || !n
                                            .zones_in_listeners_hands
                                            .lock()
                                            .expect("zone hands")
                                            .contains(&id.0))
                                {
                                    // Preserve base SQLite play-count recording for unmarked party
                                    // plays (even after a listener controlled the zone) while
                                    // keeping owner listen posts and scrobbles suppressed.
                                    record_play(&library, &id, &item.uri);
                                }
                                if crate::listens::play_is_the_owners(&n, &id.0, item) {
                                    crate::listens::record_zone_play(
                                        &library.lock().expect("library poisoned"),
                                        &item.uri,
                                        item.duration_ms,
                                    );
                                    crate::listenbrainz::track_started(
                                        &n,
                                        zone_for_radio.clone(),
                                        item.clone(),
                                    );
                                    crate::lastfm::track_started(&n, zone_for_radio.clone(), item.clone());
                                }
                            } else {
                                record_play(&library, &id, &item.uri);
                            }
                        }
                        if let pm_zones::ZoneEvent::TrackEnded { item, .. } = &event {
                            if let Some(n) = node.upgrade() {
                                crate::listenbrainz::track_ended(&n, &id, item);
                                crate::lastfm::track_ended(&n, &id, item);
                            }
                        }
                        // Radio carries on when the queue ran out, not after a Stop (also the one
                        // before a queue is replaced, cleared or moved to another zone) or an error
                        if matches!(event, pm_zones::ZoneEvent::Stopped { queue_ended: true }) {
                            continue_radio(&library, &zone_for_radio, &node, last_started);
                        }
                        let _ = events.send(ApiEvent::ZoneEvent {
                            zone: id.clone(),
                            event,
                        });
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        });
        zone
    }

    /// The node was asked to stop: from now on every listener (the remote-access one too)
    /// answers new requests with 503, so nothing starts a zone again or begins a write while
    /// the node winds down. Requests already being answered go on.
    pub fn begin_stop(&self) {
        self.stopping.store(true, std::sync::atomic::Ordering::SeqCst);
    }

    pub fn is_stopping(&self) -> bool {
        self.stopping.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// The time requests got to finish is over ([`crate::STOP_GRACE`]): a request still being
    /// answered, on any listener, is ended where it waits and answered with 503
    /// (`peer::not_while_stopping`), so that no handler goes on while the node winds down.
    /// Streams already being sent (events, audio to a player) are no requests being answered:
    /// they end with the process, as does work a handler gave to a thread or a task of its own.
    pub fn end_requests(&self) {
        self.begin_stop();
        self.requests_ended.send_replace(true);
    }

    /// A request is being answered from now until the returned value is dropped
    /// (`peer::not_while_stopping` holds it while the handler runs, on every listener).
    pub(crate) fn request_began(&self) -> RequestInFlight<'_> {
        self.requests_in_flight.send_modify(|n| *n += 1);
        RequestInFlight(self)
    }

    /// Resolves once no request is being answered on any listener. A stop waits for this (at
    /// most [`crate::STOP_GRACE`]): a request on another listener than the one that was told to
    /// stop (remote access) gets the same time to finish.
    pub(crate) async fn requests_done(&self) {
        let mut in_flight = self.requests_in_flight.subscribe();
        if in_flight.wait_for(|n| *n == 0).await.is_err() {
            std::future::pending::<()>().await;
        }
    }

    /// Resolves once [`Self::end_requests`] was called.
    pub(crate) async fn requests_ended(&self) {
        let mut ended = self.requests_ended.subscribe();
        if ended.wait_for(|ended| *ended).await.is_err() {
            std::future::pending::<()>().await;
        }
    }

    /// Before the node exits: requests still being answered are ended ([`Self::end_requests`]),
    /// every zone stops for good (a player is told to stop, a device is closed; the queues are
    /// saved as they are; no later command starts one again, [`Zone::close`]), waiting at most
    /// `within` for all of them, and the library's write-ahead log is folded into its file.
    pub async fn stop_for_exit(&self, within: std::time::Duration) {
        self.end_requests();
        let zones: Vec<Arc<Zone>> = self
            .zones
            .list()
            .iter()
            .filter_map(|z| self.zones.get(&z.id))
            .collect();
        for zone in &zones {
            zone.close();
        }
        let stopped = async {
            for zone in &zones {
                zone.wait_stopped().await;
            }
        };
        if tokio::time::timeout(within, stopped).await.is_err() {
            tracing::warn!("a zone did not stop in time; exiting anyway");
        }
        // On a thread of its own and with a limit: a holder of the library, or a scan in the
        // middle of its writes, must not keep the node from exiting (the log is read at the
        // next start either way)
        let library = self.library.clone();
        let checkpoint =
            tokio::task::spawn_blocking(move || library.lock().expect("library poisoned").checkpoint());
        match tokio::time::timeout(std::time::Duration::from_secs(2), checkpoint).await {
            Ok(Ok(Ok(true))) => {}
            Ok(Ok(Ok(false))) => tracing::info!("part of the library's log stays for the next start"),
            Ok(Ok(Err(e))) => tracing::warn!("the library's log was not folded into its file: {e}"),
            Ok(Err(e)) => tracing::warn!("the library's log was not folded into its file: {e}"),
            Err(_) => tracing::warn!("the library was busy; its log is folded in at the next start"),
        }
    }

    /// Put the saved queue back into a freshly created zone (no playback).
    pub(crate) fn restore_queue(&self, zone: &Arc<Zone>) {
        let saved = {
            let lib = self.library.lock().expect("library poisoned");
            let json = lib.get_setting(&queue_key(zone.id())).ok().flatten();
            json.and_then(|j| serde_json::from_str::<SavedQueue>(&j).ok())
                .map(|mut saved| {
                    crate::song_identity::name_queue_items(&lib, &mut saved.items);
                    saved
                })
        };
        let Some(saved) = saved else {
            return;
        };
        if saved.items.is_empty() || !zone.queue().is_empty() {
            return;
        }
        let n = saved.items.len();
        if n > pm_zones::MAX_QUEUE_ITEMS {
            // Saved by a version without the limit: the rest is left out, and the next save
            // replaces this one
            tracing::warn!(
                zone = %zone.id(),
                saved = n,
                kept = pm_zones::MAX_QUEUE_ITEMS,
                "the saved queue is longer than a queue holds: only the first items are restored"
            );
        }
        zone.enqueue(saved.items, pm_zones::Insert::End);
        zone.set_repeat(saved.repeat);
        zone.set_radio(saved.radio);
        if saved.shuffle {
            zone.restore_shuffle(&saved.order);
        }
        tracing::info!(zone = %zone.id(), items = n, shuffle = saved.shuffle, "queue restored");
    }

    pub fn remove_zone(&self, id: &ZoneId) -> Option<Arc<Zone>> {
        let z = self.zones.remove(id)?;
        self.cleared_queues
            .lock()
            .expect("cleared queues poisoned")
            .retain(|k, v| k != &id.0 && v.cleared_at.elapsed() < CLEAR_UNDO_TTL);
        self.zone_undo_locks
            .lock()
            .expect("zone undo locks poisoned")
            .remove(&id.0);
        // Two zones on the same speakers share the group entry: it goes with the last of them
        let out = z.output().id();
        if self.zones.for_output(&out).is_none() {
            self.sources.forget_group(&out);
        }
        let _ = self.events.send(ApiEvent::ZoneRemoved { zone: id.clone() });
        Some(z)
    }

    /// One zone per output, named after the output.
    pub fn zones_for_all_outputs(self: &Arc<Self>) {
        for info in self.outputs.list() {
            if self.zones.for_output(&info.id).is_some() {
                continue;
            }
            if let Some(out) = self.outputs.get(&info.id) {
                self.create_zone(&info.name, out);
            }
        }
    }

    /// Scan `folders` in the background on a separate SQLite connection.
    /// `Ok(false)` when a scan is already running. Call inside a runtime.
    pub fn start_scan(self: &Arc<Self>, folders: Vec<PathBuf>) -> Result<bool, String> {
        if folders.is_empty() {
            return Err("no folders to scan".into());
        }
        if !self.begin_scan() {
            return Ok(false);
        }
        let state = self.clone();
        tokio::task::spawn_blocking(move || {
            let mut summary = crate::types::LastScan::default();
            // While it reads and writes: no match correction in between
            let gate = state.scan_gate();
            let result = (|| -> Result<(), pm_library::LibraryError> {
                let lib = pm_library::Library::open(&state.db_path)?;
                let scanner = pm_library::Scanner::new(&lib).with_art_dir(&state.art_dir);
                #[cfg(test)]
                let scanner = match state.scan_read_hook.lock().expect("hook").clone() {
                    Some(hook) => scanner.with_after_read(hook),
                    None => scanner,
                };
                for root in &folders {
                    lib.add_folder(root)?;
                    match scanner.scan(root) {
                        Ok(r) => {
                            tracing::info!(root = %root.display(), added = r.files_added, updated = r.files_updated, removed = r.files_removed, errors = r.errors.len(), "scan done");
                            summary.added += r.files_added;
                            summary.updated += r.files_updated;
                            summary.removed += r.files_removed;
                            summary.error_count += r.errors.len();
                            for (p, why) in r.errors {
                                tracing::warn!(path = %p.display(), "not read: {why}");
                                if summary.errors.len() < 20 {
                                    summary.errors.push((p.to_string_lossy().into_owned(), why));
                                }
                            }
                        }
                        Err(e) => {
                            tracing::warn!(root = %root.display(), "scan failed: {e}");
                            summary.error_count += 1;
                            summary
                                .errors
                                .push((root.to_string_lossy().into_owned(), e.to_string()));
                        }
                    }
                }
                Ok(())
            })();
            drop(gate);
            if let Err(e) = result {
                tracing::error!("scan: {e}");
            }
            summary.finished_at = time::OffsetDateTime::now_utc().unix_timestamp();
            let changed = summary.added + summary.updated;
            *state.last_scan.lock().expect("last scan lock") = Some(summary);
            state.end_scan();
            // New or changed songs are matched on their own ("Match new songs automatically")
            crate::identify::after_scan(&state, changed);
        });
        Ok(true)
    }

    /// Watch the configured folders and rescan after `quiet` without events.
    /// The contact used in outbound User-Agent strings (empty when none is set).
    pub fn contact(&self) -> String {
        self.contact.read().expect("contact lock").clone()
    }

    /// Point LRCLIB lookups for this node instance at a mock server (tests).
    pub fn set_lrclib_base(&self, url: &str) {
        *self.lrclib_base.write().expect("lrclib base") = Some(url.trim_end_matches('/').to_string());
    }

    /// The default User-Agent for outbound requests without personal contact:
    /// `pubky-music-node/<version>`.
    pub fn user_agent(&self) -> String {
        concat!("pubky-music-node/", env!("CARGO_PKG_VERSION")).to_string()
    }

    /// The User-Agent for services whose policy asks for a contact (MusicBrainz, Wikimedia,
    /// Nominatim, Pinakes, Nexus): `pubky-music-node/<version> (<contact>)`, or [`Self::user_agent`]
    /// when no contact is set.
    pub fn user_agent_with_contact(&self) -> String {
        let contact = self.contact();
        if contact.is_empty() {
            self.user_agent()
        } else {
            format!("pubky-music-node/{} ({contact})", env!("CARGO_PKG_VERSION"))
        }
    }

    /// The default async HTTP client (20 s timeout) carrying no personal contact. Use
    /// [`Self::http_client_with_contact`] only for services that ask for a contact.
    pub fn http_client(&self) -> reqwest::Client {
        static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
        CLIENT
            .get_or_init(|| {
                reqwest::Client::builder()
                    .user_agent(self.user_agent())
                    .timeout(std::time::Duration::from_secs(20))
                    .build()
                    .expect("http client")
            })
            .clone()
    }

    /// An async HTTP client carrying the node's contact in its User-Agent (20 s timeout), cached
    /// until the contact changes. Use only for services that ask for a contact (MusicBrainz,
    /// Wikimedia, Nominatim, Pinakes, Nexus).
    pub fn http_client_with_contact(&self) -> reqwest::Client {
        let ua = self.user_agent_with_contact();
        let mut slot = self.http.lock().expect("http client lock");
        if let Some((key, c)) = slot.as_ref() {
            if *key == ua {
                return c.clone();
            }
        }
        let c = reqwest::Client::builder()
            .user_agent(ua.clone())
            .timeout(std::time::Duration::from_secs(20))
            .build()
            .expect("http client");
        *slot = Some((ua, c.clone()));
        c
    }

    pub(crate) fn discovery_snapshot(&self) -> (u64, Option<Arc<pm_pubky::Discovery>>) {
        let slot = self.discovery_slot.read().expect("discovery slot lock");
        (slot.epoch, slot.discovery.clone())
    }

    pub fn discovery(&self) -> Option<Arc<pm_pubky::Discovery>> {
        self.discovery_slot
            .read()
            .expect("discovery slot lock")
            .discovery
            .clone()
    }

    pub fn pinakes_base(&self) -> String {
        self.discovery_slot
            .read()
            .expect("discovery slot lock")
            .base
            .clone()
    }

    pub fn pinakes_epoch(&self) -> u64 {
        self.pinakes_epoch.load(std::sync::atomic::Ordering::SeqCst)
    }

    #[cfg(test)]
    pub(crate) fn clear_discovery_for_test(&self) {
        self.discovery_slot
            .write()
            .expect("discovery slot lock")
            .discovery = None;
    }

    pub(crate) fn mark_suggested_backfill_dirty(&self) {
        self.suggested_backfill_dirty
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

    /// Set the Pinakes base URL at runtime (empty resets to the node config default).
    pub fn set_pinakes_base(&self, raw: &str) -> Result<(), String> {
        let trimmed = pm_pubky::config::current_pinakes_base(raw);
        let (store, effective) = if trimmed.is_empty() {
            (String::new(), self.default_pinakes_base.clone())
        } else {
            if !valid_http_url(trimmed) {
                return Err("pinakes_base must be an http:// or https:// URL".into());
            }
            (trimmed.to_string(), trimmed.to_string())
        };
        let mut cfg = self.pubky.clone();
        cfg.pinakes_base = effective.clone();
        cfg.user_agent_contact = self.contact();
        let discovery = if cfg.validate_contact().is_ok() {
            match (
                pm_pubky::PinakesClient::new(&cfg),
                pm_pubky::NexusClient::new(&cfg),
            ) {
                (Ok(p), Ok(n)) => Some(Arc::new(pm_pubky::Discovery::new(p, n))),
                (Err(e), _) => return Err(format!("pinakes client: {e}")),
                (_, Err(e)) => return Err(format!("nexus client: {e}")),
            }
        } else {
            None
        };
        {
            let lib = self.library.lock().expect("library poisoned");
            lib.set_setting(PINAKES_BASE_KEY, &store)
                .map_err(|e| e.to_string())?;
            let mut slot = self.discovery_slot.write().expect("discovery slot lock");
            let changed = slot.base != effective;
            if changed {
                let new_epoch = slot.epoch.saturating_add(1);
                slot.epoch = new_epoch;
                slot.base = effective;
                slot.discovery = discovery;
                self.pinakes_epoch
                    .store(new_epoch, std::sync::atomic::Ordering::SeqCst);
                drop(slot);
                let _ = lib.delete_setting(crate::suggested_tags::COOLDOWN_KEY);
                let _ = lib.delete_setting(crate::suggested_tags::CATALOGUE_ON_KEY);
                let _ = lib.delete_setting(crate::suggested_tags::LABELS_CHECK_KEY);
                let _ = lib.delete_setting(crate::suggested_tags::HOUR_BUDGET_KEY);
                let _ = lib.delete_setting(crate::suggested_tags::SOURCE_SIG_KEY);
                let _ = lib.clear_pinakes_cache();
                crate::song_identity::forget_pinakes_links(&lib);
                self.pinakes_reader.clear(new_epoch);
                crate::home::forget_tag_cache();
            } else {
                slot.discovery = discovery;
            }
        }
        *self.pinakes_caps.lock().expect("pinakes caps lock") = None;
        self.notify_library();
        self.suggested_wake.notify_one();
        Ok(())
    }

    /// Set the contact at runtime: validated, saved in the library settings,
    /// and discovery (Pinakes, Nexus) is built from it.
    pub fn set_contact(&self, contact: &str) -> Result<(), String> {
        self.set_contact_if(contact, &|| true)
    }

    pub(crate) fn set_contact_if(&self, contact: &str, still: &dyn Fn() -> bool) -> Result<(), String> {
        let contact = contact.trim().to_string();
        pm_pubky::config::validate_contact(&contact)?;
        let built_base = self.pinakes_base();
        let build_discovery = |base: &str| -> Result<Arc<pm_pubky::Discovery>, String> {
            let mut cfg = self.pubky.clone();
            cfg.pinakes_base = base.to_string();
            cfg.user_agent_contact = contact.clone();
            match (
                pm_pubky::PinakesClient::new(&cfg),
                pm_pubky::NexusClient::new(&cfg),
            ) {
                (Ok(p), Ok(n)) => Ok(Arc::new(pm_pubky::Discovery::new(p, n))),
                (Err(e), _) => Err(format!("pinakes client: {e}")),
                (_, Err(e)) => Err(format!("nexus client: {e}")),
            }
        };
        let mut discovery = build_discovery(&built_base)?;
        let lib = self.library.lock().expect("library poisoned");
        if !still() {
            return Err("another sign-in replaced this session".into());
        }
        let current_base = self.pinakes_base();
        if current_base != built_base {
            discovery = build_discovery(&current_base)?;
        }
        lib.set_setting(CONTACT_KEY, &contact)
            .map_err(|e| e.to_string())?;
        *self.contact.write().expect("contact lock") = contact;
        self.discovery_slot
            .write()
            .expect("discovery slot lock")
            .discovery = Some(discovery);
        *self.nexus_failed_at.lock().expect("nexus_failed_at") = None;
        drop(lib);
        self.refresh_nexus_notice();
        Ok(())
    }

    /// The configured folders plus the ones added through the API, in order,
    /// without duplicates.
    pub fn all_folders(&self) -> Vec<PathBuf> {
        let mut out: Vec<PathBuf> = self.scan_folders.clone();
        if let Ok(extra) = self.library.lock().expect("library poisoned").list_folders() {
            for (p, _) in extra {
                if !out.contains(&p) {
                    out.push(p);
                }
            }
        }
        out
    }

    /// Scan the config's folders that exist (`[library] folders`, `PM_FOLDERS` in Docker) in the
    /// background, at start. The scan is incremental: files with the same size and time are not
    /// opened again. When another scan holds the slot, this one waits for it.
    pub fn scan_config_folders(self: &Arc<Self>) {
        let folders: Vec<PathBuf> = self.scan_folders.iter().filter(|p| p.is_dir()).cloned().collect();
        for p in self.scan_folders.iter().filter(|p| !p.is_dir()) {
            tracing::warn!(folder = %p.display(), "library folder from the config not found; not scanned");
        }
        if folders.is_empty() {
            return;
        }
        let state = self.clone();
        tokio::spawn(async move {
            while let Ok(false) = state.start_scan(folders.clone()) {
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            }
        });
    }

    /// Whether `path` is one of the config's library folders (they come back at every start, so
    /// removing one needs the config).
    pub fn is_config_folder(&self, path: &std::path::Path) -> bool {
        self.scan_folders.iter().any(|p| p == path)
    }

    /// Start watching one more folder (after `watch_folders`); no-op without a watcher.
    pub fn watch_more(&self, folder: &std::path::Path) {
        use notify::Watcher as _;
        if let Some(w) = self.watcher.lock().expect("watcher lock").as_mut() {
            if let Err(e) = w.watch(folder, notify::RecursiveMode::Recursive) {
                tracing::warn!(folder = %folder.display(), "cannot watch: {e}");
            }
        }
    }

    pub fn unwatch(&self, folder: &std::path::Path) {
        use notify::Watcher as _;
        if let Some(w) = self.watcher.lock().expect("watcher lock").as_mut() {
            let _ = w.unwatch(folder);
        }
    }

    pub fn watch_folders(self: &Arc<Self>, quiet: std::time::Duration) {
        let folders = self.all_folders();
        if folders.is_empty() {
            return;
        }
        match crate::watch::spawn(self.clone(), folders, quiet) {
            Ok(w) => *self.watcher.lock().expect("watcher lock") = Some(w),
            Err(e) => tracing::warn!("folder watching unavailable: {e}"),
        }
    }

    pub fn set_discover(&self, f: Arc<dyn Fn() -> Vec<Arc<dyn Output>> + Send + Sync>) {
        *self.discover.lock().expect("discover lock") = Some(f);
    }

    /// The pull-stream URL renderers fetch for `name`, with that stream's key (renderers cannot
    /// send a bearer token, and must not get the API token).
    pub fn pull_url(&self, name: &str) -> String {
        format!(
            "{}{}",
            self.public_url.trim_end_matches('/'),
            self.pull_path(name)
        )
    }

    /// `/v1/outputs/pull/{name}/stream.wav?k=<key>`.
    pub fn pull_path(&self, name: &str) -> String {
        format!("/v1/outputs/pull/{name}/stream.wav?k={}", self.stream_key(name))
    }

    /// What a TV or speaker shows for a queue item: the item's own fields, filled from the library
    /// for library tracks, with cover art the device can fetch (a keyed node URL, or the source's
    /// own image).
    pub fn describe_for_renderers(self: &Arc<Self>) -> pm_zones::Describe {
        let state = Arc::downgrade(self);
        Arc::new(move |item: &pm_zones::QueueItem| {
            let mut meta = pm_zones::TrackMeta::from_item(item);
            let Some(s) = state.upgrade() else { return meta };
            // A node link (the web UI's queue items, relative or on the node's address) opens
            // only with a sign-in: a library cover becomes the keyed art link a renderer can
            // fetch, any other node link stays off the renderer
            let origins = s.node_origins();
            if let Some(path) = item
                .image
                .as_deref()
                .and_then(|i| pm_zones::node_link_path(i, &origins))
            {
                meta.image = cover_album_id(path).map(|aid| s.art_url(aid));
            }
            let id = item
                .uri
                .strip_prefix(crate::sources::TRACK_SCHEME)
                .and_then(|n| n.parse::<i64>().ok());
            if let Some(id) = id {
                let track = s
                    .library
                    .lock()
                    .ok()
                    .and_then(|l| l.get_track(pm_model::TrackId(id)).ok().flatten());
                if let Some(t) = track {
                    meta.title = meta.title.or(Some(t.title.clone()));
                    if meta.artist.is_none() && !t.artists.is_empty() {
                        meta.artist = Some(
                            t.artists
                                .iter()
                                .map(|a| a.name.as_str())
                                .collect::<Vec<_>>()
                                .join(", "),
                        );
                    }
                    if let Some(album) = &t.album {
                        meta.album = meta.album.or(Some(album.title.clone()));
                        if meta.image.is_none() {
                            meta.image = album.id.map(|aid| s.art_url(aid));
                        }
                    }
                }
            }
            meta
        })
    }

    /// An album cover URL a renderer can fetch without the API token.
    pub fn art_url(&self, album_id: i64) -> String {
        format!(
            "{}/v1/art/{album_id}?k={}",
            self.public_url.trim_end_matches('/'),
            self.stream_key(&format!("art:{album_id}"))
        )
    }

    /// The key that opens one pull stream (and nothing else).
    pub fn stream_key(&self, name: &str) -> String {
        let h = blake3::keyed_hash(&self.stream_secret, name.as_bytes());
        h.to_hex()[..32].to_string()
    }

    /// Whether `given` is [`Self::stream_key`] of `name`, compared in constant time.
    pub fn stream_key_ok(&self, name: &str, given: &str) -> bool {
        same_secret(&self.stream_key(name), given)
    }

    /// Create (or reuse) a pull output under `name`, registered for the HTTP route: for a
    /// renderer the node tells when to fetch ([`pm_zones::outputs::PullOutput::controlled`]).
    pub fn pull_output(self: &Arc<Self>, name: &str) -> Arc<pm_zones::outputs::PullOutput> {
        let mut pulls = self.pulls.lock().expect("pulls lock");
        pulls
            .entry(name.to_string())
            .or_insert_with(|| Arc::new(pm_zones::outputs::PullOutput::controlled(name)))
            .clone()
    }

    /// The pull output for a device found on the network: the one registered under `name`, or a new
    /// one that is registered only once the device is taken ([`Self::keep_pull`]). A device the node
    /// turns away (no room, already known, unreachable) leaves nothing behind.
    fn found_pull(&self, name: &str) -> Arc<pm_zones::outputs::PullOutput> {
        self.pulls
            .lock()
            .expect("pulls lock")
            .get(name)
            .cloned()
            .unwrap_or_else(|| Arc::new(pm_zones::outputs::PullOutput::controlled(name)))
    }

    /// Registers a found device's pull output ([`Self::found_pull`]) for the HTTP route, once the
    /// device was taken.
    fn keep_pull(&self, name: &str, pull: Arc<pm_zones::outputs::PullOutput>) {
        self.pulls
            .lock()
            .expect("pulls lock")
            .entry(name.to_string())
            .or_insert(pull);
    }

    /// Offer every zone as a UPnP/DLNA MediaRenderer (`pm-renderer`): SSDP on the LAN, the
    /// device and control routes on the API port (merged by `router`, no token). Call from
    /// inside the runtime, before building the router. The advertiser lives as long as the
    /// returned handle.
    pub fn start_renderer(
        self: &Arc<Self>,
        api_port: u16,
        announce: bool,
    ) -> Option<pm_renderer::ssdp::Advertiser> {
        let host = crate::renderer::ZoneRenderers::new(self);
        let r = pm_renderer::Renderer::new(host, &self.node_id, env!("CARGO_PKG_VERSION"));
        r.spawn_notifier();
        let _ = self.renderer.set(r.clone());
        let _ = self.renderer_port.set(api_port);
        tracing::info!(zones = r.zones().len(), "zones offered as UPnP/DLNA renderers");
        if announce {
            pm_renderer::ssdp::start(r, api_port)
        } else {
            None
        }
    }

    /// Whether one more output found on the network (discovery, Squeezebox players) may be added:
    /// at most [`MAX_FOUND_OUTPUTS`] outputs in all, so a network announcing endless devices
    /// can't fill the node with zones. Warns once each time the node is full.
    pub(crate) fn room_for_found_output(&self) -> bool {
        static FULL: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
        if self.outputs.len() < MAX_FOUND_OUTPUTS {
            FULL.store(false, std::sync::atomic::Ordering::Relaxed);
            return true;
        }
        if !FULL.swap(true, std::sync::atomic::Ordering::Relaxed) {
            tracing::warn!(
                outputs = self.outputs.len(),
                "no more outputs added from the network: the node has as many as it takes"
            );
        }
        false
    }

    /// Register `out`, found on the network, if [`Self::room_for_found_output`]; the check and the
    /// registration are one step, so outputs found at the same time can't pass the cap together.
    pub(crate) fn add_found_output(&self, out: Arc<dyn Output>) -> bool {
        static ADDING: Mutex<()> = Mutex::new(());
        let _one = ADDING.lock().unwrap_or_else(|e| e.into_inner());
        // (two passes at once, a rescan and the UPnP watch, found the same device: the first one wins)
        if self.outputs.get(&out.id()).is_some() || !self.room_for_found_output() {
            return false;
        }
        self.outputs.register(out);
        true
    }

    /// Start the Slimproto server (players connect to us) and the UDP discovery responder on one
    /// address (`None`: all of them). Call from inside the tokio runtime. Each connecting player
    /// becomes an output with a zone; its pull stream is registered for the HTTP route. On a
    /// loopback address the discovery responder stays off: only players on this machine can connect.
    pub fn start_slimproto_on(self: &Arc<Self>, bind: Option<std::net::IpAddr>) -> std::io::Result<()> {
        if self.slimproto_port == 0 {
            return Ok(());
        }
        let bind = bind.unwrap_or(std::net::IpAddr::V4(std::net::Ipv4Addr::UNSPECIFIED));
        let listener = std::net::TcpListener::bind((bind, self.slimproto_port))?;
        let web_port = url::Url::parse(&self.public_url)
            .ok()
            .and_then(|u| u.port_or_known_default())
            .unwrap_or(7788);
        let keys = self.clone();
        let stream_path: Arc<dyn Fn(&str) -> String + Send + Sync> =
            Arc::new(move |name| keys.pull_path(name));
        let state = self.clone();
        // Players connect on the server's own threads; zones need the runtime.
        let runtime = tokio::runtime::Handle::current();
        // Once per player: a player that reconnects keeps its output and zone. A player the node
        // has no room for is turned away, and offered again when it reconnects.
        let on_player: Arc<dyn Fn(Arc<pm_out_slimproto::SlimOutput>) -> bool + Send + Sync> =
            Arc::new(move |out| {
                let _rt = runtime.enter();
                if !state.add_found_output(out.clone()) {
                    return false;
                }
                let name = out.pull().stream_name().to_string();
                state
                    .pulls
                    .lock()
                    .expect("pulls lock")
                    .insert(name, out.pull().clone());
                let zone_name = out.name();
                if state.zones.list().iter().all(|z| z.output != out.id()) {
                    state.create_zone(&zone_name, out);
                }
                true
            });
        let name = self.name.clone();
        let port = self.slimproto_port;
        std::thread::Builder::new()
            .name("slimproto".into())
            .spawn(move || {
                if let Err(e) = pm_out_slimproto::serve(listener, web_port, stream_path, on_player) {
                    tracing::warn!("slimproto server stopped: {e}");
                }
            })?;
        if !bind.is_loopback() {
            std::thread::Builder::new()
                .name("slimproto-discovery".into())
                .spawn(move || {
                    if let Err(e) = pm_out_slimproto::discovery_responder(&name) {
                        tracing::info!("slimproto discovery responder unavailable: {e}");
                    }
                })?;
        }
        tracing::info!(%bind, port, "Slimproto server listening");
        Ok(())
    }

    /// SSDP discovery of UPnP/OpenHome renderers; each becomes an output
    /// playing through its own pull stream. Blocking; call from `spawn_blocking`.
    pub fn discover_upnp(self: &Arc<Self>, timeout: std::time::Duration) -> Vec<OutputId> {
        if !self.upnp {
            return Vec::new();
        }
        // (a description already behind an output isn't fetched again: a later pass is cheap)
        // (only one answering as itself, by its USN's UUID: another device given its address is described)
        // (one skipped answered all the same: it is seen, so it stays known)
        let known = self.upnp_known();
        let answered = std::cell::RefCell::new(Vec::new());
        let have = |loc: &str, uuid: Option<&str>| {
            let Some(uuid) = uuid else { return false };
            let hit = known.iter().find(|(udn, k)| {
                let udn = udn.trim_start_matches("uuid:");
                udn.eq_ignore_ascii_case(uuid)
                    && k.location.eq_ignore_ascii_case(loc)
                    && self.outputs.get(&OutputId::new("upnp", udn)).is_some()
            });
            if let Some((udn, k)) = hit {
                answered.borrow_mut().push((udn.clone(), k.location.clone()));
            }
            hit.is_some()
        };
        let renderers = match pm_out_upnp::discover_except(timeout, have) {
            Ok(r) => r,
            Err(e) => {
                tracing::warn!("UPnP discovery failed: {e}");
                return Vec::new();
            }
        };
        for (udn, loc) in answered.into_inner() {
            self.seen_upnp_at(&udn, &loc);
        }
        renderers
            .into_iter()
            .filter_map(|r| self.register_renderer(r))
            .collect()
    }

    /// A renderer as an output with its own pull stream and a zone; `None`
    /// when it is already registered.
    pub fn register_renderer(self: &Arc<Self>, r: pm_out_upnp::Renderer) -> Option<OutputId> {
        self.register_found(r, true)
    }

    /// [`Self::register_renderer`]. `fresh`: `r` was found where it is now (a search, a typed address),
    /// so a renderer already registered is remembered at that address; not for a remembered address
    /// described again, which may be stale while another pass found it elsewhere.
    fn register_found(self: &Arc<Self>, r: pm_out_upnp::Renderer, fresh: bool) -> Option<OutputId> {
        // Our own zones answer the same search once we offer them: one adopted would play into itself
        if self.is_own_renderer(&r) {
            tracing::debug!(renderer = %r.friendly_name, "our own renderer; no zone");
            return None;
        }
        let name = format!(
            "upnp-{}",
            r.udn
                .trim_start_matches("uuid:")
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
                .take(40)
                .collect::<String>()
        );
        let id = OutputId::new("upnp", r.udn.trim_start_matches("uuid:"));
        if self.outputs.get(&id).is_some() {
            // (it may have moved: the next start looks for it where it is now)
            if fresh {
                self.remember_upnp(&r.udn, &r.location);
            }
            return None;
        }
        if !self.room_for_found_output() {
            return None;
        }
        // What it accepts decides how the stream is offered; a renderer that takes no PCM stream
        // (some TVs play only MP3/AAC files) gets no zone, rather than one that always fails.
        let sinks = pm_out_upnp::dlna::sink_protocols(&r).unwrap_or_else(|e| {
            tracing::debug!(renderer = %r.friendly_name, "GetProtocolInfo failed, offering WAV: {e}");
            Vec::new()
        });
        let Some(kind) = pm_out_upnp::dlna::choose(&sinks) else {
            tracing::info!(renderer = %r.friendly_name, "UPnP renderer accepts no PCM stream (WAV or LPCM); no zone");
            return None;
        };
        let pull = self.found_pull(&name);
        let out = Arc::new(
            pm_out_upnp::UpnpOutput::new(r.clone(), pull.clone(), self.pull_url(&name))
                .with_stream_kind(kind.clone())
                .with_dsd(&sinks)
                .with_describe(self.describe_for_renderers()),
        );
        if !self.add_found_output(out.clone()) {
            return None;
        }
        self.keep_pull(&name, pull);
        tracing::info!(renderer = %r.friendly_name, output = %id, stream = ?kind, "UPnP renderer");
        self.renderers
            .lock()
            .expect("renderers lock")
            .insert(id.clone(), out.clone());
        if pm_out_upnp::heos::is_heos(&r) {
            self.heos
                .lock()
                .expect("heos lock")
                .insert(id.clone(), out.clone());
        }
        if pm_out_upnp::sonos::is_sonos(&r) {
            self.sonos
                .lock()
                .expect("sonos lock")
                .insert(id.clone(), out.clone());
        }
        // (a restore's remembered address never replaces one another pass has just saved for it)
        if fresh {
            self.remember_upnp(&r.udn, &r.location);
        } else {
            self.remember_upnp_unless_moved(&r.udn, &r.location);
        }
        self.create_zone(&r.friendly_name, out);
        Some(id)
    }

    /// Whether `r` is one of this node's zones offered as a renderer (`start_renderer`): its UDN is
    /// one of ours, or its description is ours (this host, our API port, a zone's path).
    pub fn is_own_renderer(&self, r: &pm_out_upnp::Renderer) -> bool {
        let udn = r.udn.trim_start_matches("uuid:");
        if let Some(own) = self.renderer.get() {
            if own
                .zones()
                .iter()
                .any(|(zone, _)| own.udn(zone).eq_ignore_ascii_case(udn))
            {
                return true;
            }
        }
        self.is_own_location(&r.location)
    }

    /// Whether `location` is one of our zones' descriptions: this host, our API port, a zone's path.
    pub fn is_own_location(&self, location: &str) -> bool {
        let Some(port) = self.renderer_port.get() else {
            return false;
        };
        let Ok(u) = url::Url::parse(location.trim()) else {
            return false;
        };
        let ours = match u.host() {
            Some(url::Host::Ipv4(ip)) => ip.is_loopback() || pm_out_upnp::local_ipv4_addrs().contains(&ip),
            Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
            Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
            None => false,
        };
        ours && u.port_or_known_default() == Some(*port) && u.path().starts_with("/upnp/zone/")
    }

    /// The renderers that had a zone: UDN → where its description was, and when it was last seen.
    pub fn upnp_known(&self) -> std::collections::BTreeMap<String, KnownRenderer> {
        let lib = self.library.lock().expect("library poisoned");
        Self::read_known(&lib)
    }

    fn read_known(lib: &Library) -> std::collections::BTreeMap<String, KnownRenderer> {
        lib.get_setting(UPNP_KNOWN_KEY)
            .ok()
            .flatten()
            .and_then(|j| serde_json::from_str(&j).ok())
            .unwrap_or_default()
    }

    /// Change the remembered renderers in one go under the library's lock (two passes at once
    /// don't lose each other's), then drop the ones not seen for 30 days and keep at most 64 (the
    /// longest unseen go first); written only when something changed. Returns what is kept.
    pub(crate) fn edit_known(
        &self,
        f: impl FnOnce(&mut std::collections::BTreeMap<String, KnownRenderer>, u64),
    ) -> std::collections::BTreeMap<String, KnownRenderer> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or_default();
        let lib = self.library.lock().expect("library poisoned");
        let mut known = Self::read_known(&lib);
        let before = known.clone();
        f(&mut known, now);
        known.retain(|_, k| now.saturating_sub(k.seen) <= 30 * 86_400);
        while known.len() > 64 {
            let oldest = known
                .iter()
                .min_by_key(|(_, k)| k.seen)
                .map(|(u, _)| u.clone())
                .expect("not empty");
            known.remove(&oldest);
        }
        if known != before {
            let _ = lib.set_setting(
                UPNP_KNOWN_KEY,
                &serde_json::to_string(&known).expect("serializes"),
            );
        }
        known
    }

    /// Remember `udn` at `location`, seen now (a day's precision: no write on every pass).
    pub(crate) fn remember_upnp(&self, udn: &str, location: &str) {
        self.edit_known(|known, now| {
            let k = known.entry(udn.to_string()).or_default();
            if k.location != location || now.saturating_sub(k.seen) > 86_400 {
                *k = KnownRenderer {
                    location: location.to_string(),
                    seen: now,
                };
            }
        });
    }

    /// `udn` answered at `location`: seen now, only if it is still remembered there (another pass
    /// may have just found it somewhere else; that address stands). A day's precision.
    fn seen_upnp_at(&self, udn: &str, location: &str) {
        self.edit_known(|known, now| {
            if let Some(k) = known.get_mut(udn) {
                if k.location == location && now.saturating_sub(k.seen) > 86_400 {
                    k.seen = now;
                }
            }
        });
    }

    /// Remember `udn` at `location` as a restore does: seen now when it is still remembered there, added
    /// when it isn't remembered at all, and left as it is when another pass has saved it elsewhere.
    pub(crate) fn remember_upnp_unless_moved(&self, udn: &str, location: &str) {
        self.edit_known(|known, now| match known.get_mut(udn) {
            None => {
                known.insert(
                    udn.to_string(),
                    KnownRenderer {
                        location: location.to_string(),
                        seen: now,
                    },
                );
            }
            Some(k) if k.location == location => {
                if now.saturating_sub(k.seen) > 86_400 {
                    k.seen = now;
                }
            }
            Some(_) => {}
        });
    }

    /// Forget `udn` only if it is still remembered at `location` (another pass may have just
    /// found it somewhere else).
    pub(crate) fn forget_upnp_at(&self, udn: &str, location: &str) {
        self.edit_known(|known, _| {
            if known.get(udn).is_some_and(|k| k.location == location) {
                known.remove(udn);
            }
        });
    }

    /// The renderers that had a zone and have none now, described at their last URL (no SSDP,
    /// 2 s each): a start whose search missed one still gives it its zone. One that doesn't answer
    /// stays known (it may be off); a URL now answering as another device forgets the old one.
    /// Off with UPnP discovery. Blocking.
    pub fn restore_known_upnp(self: &Arc<Self>) -> Vec<OutputId> {
        if !self.upnp {
            return Vec::new();
        }
        self.restore_known()
    }

    pub(crate) fn restore_known(self: &Arc<Self>) -> Vec<OutputId> {
        let mut new = Vec::new();
        // (the ones long unseen go first: dead ones don't hold every pass)
        for (udn, k) in self.edit_known(|_, _| {}) {
            if self
                .outputs
                .get(&OutputId::new("upnp", udn.trim_start_matches("uuid:")))
                .is_some()
            {
                continue;
            }
            match pm_out_upnp::describe_within(&k.location, std::time::Duration::from_secs(2)) {
                Ok(Some(r)) => {
                    // Another device at that address now: the old one is forgotten there (whether or not
                    // the device answering has its zone already)
                    if !r
                        .udn
                        .trim_start_matches("uuid:")
                        .eq_ignore_ascii_case(udn.trim_start_matches("uuid:"))
                    {
                        tracing::info!(location = %k.location, was = %udn, now = %r.udn, "a known UPnP renderer's address is another device's now");
                        self.forget_upnp_at(&udn, &k.location);
                    }
                    // (not `fresh`: registered meanwhile by another pass, it was remembered where that
                    // pass found it, and this answer from a remembered address says nothing newer)
                    new.extend(self.register_found(r, false));
                }
                Ok(None) => {}
                Err(e) => tracing::info!(location = %k.location, "known UPnP renderer not answering: {e}"),
            }
        }
        new
    }

    /// UPnP renderers get their zones without a rescan: the known ones at once (in the
    /// background, so the start doesn't wait on one that is off), then a pass `first` after the
    /// start and one every `every` (SSDP, then the known ones by URL). Only new ones are
    /// described. Off with UPnP discovery. Call from inside the runtime.
    pub fn spawn_upnp_watch(self: &Arc<Self>, first: std::time::Duration, every: std::time::Duration) {
        if !self.upnp {
            return;
        }
        self.spawn_upnp_passes(first, every);
    }

    pub(crate) fn spawn_upnp_passes(
        self: &Arc<Self>,
        first: std::time::Duration,
        every: std::time::Duration,
    ) {
        let st = self.clone();
        tokio::spawn(async move {
            let s = st.clone();
            let back = tokio::task::spawn_blocking(move || s.restore_known())
                .await
                .unwrap_or_default();
            if !back.is_empty() {
                tracing::info!(count = back.len(), "known UPnP renderers found at their address");
            }
            tokio::time::sleep(first).await;
            loop {
                let s = st.clone();
                let new = tokio::task::spawn_blocking(move || {
                    let mut new = s.discover_upnp(std::time::Duration::from_secs(3));
                    new.extend(s.restore_known());
                    new
                })
                .await
                .unwrap_or_default();
                if !new.is_empty() {
                    tracing::info!(count = new.len(), "UPnP renderers found after the start");
                }
                tokio::time::sleep(every).await;
            }
        });
    }

    /// AirPlay receivers and BluOS players switched on after the start (asleep, unplugged) get their
    /// zones without a rescan: an mDNS pass `first` after the start and one every `every`, each a
    /// short browse of the services that are on. What is new is registered as a rescan does it (saved
    /// queue restored; one already there is left as it is). Call from inside the runtime.
    pub fn spawn_mdns_watch(self: &Arc<Self>, first: std::time::Duration, every: std::time::Duration) {
        let st = Arc::downgrade(self);
        let browse: MdnsBrowse = Arc::new(move || {
            let Some(st) = st.upgrade() else {
                return (Vec::new(), Vec::new());
            };
            let on = |f: &std::sync::atomic::AtomicBool| f.load(std::sync::atomic::Ordering::Relaxed);
            let wait = std::time::Duration::from_millis(1500);
            let airplay = if on(&st.airplay) {
                pm_out_airplay::discover(wait)
            } else {
                Vec::new()
            };
            let bluos = if on(&st.bluos) {
                pm_out_bluos::discover(wait)
            } else {
                Vec::new()
            };
            (airplay, bluos)
        });
        self.spawn_mdns_passes(first, every, browse);
    }

    /// [`Self::spawn_mdns_watch`] with its browse given (tests pass what the network "answers").
    pub(crate) fn spawn_mdns_passes(
        self: &Arc<Self>,
        first: std::time::Duration,
        every: std::time::Duration,
        browse: MdnsBrowse,
    ) {
        // (the watch holds the state weakly: a node that is shut down, or a test's, isn't kept alive)
        let st = Arc::downgrade(self);
        tokio::spawn(async move {
            tokio::time::sleep(first).await;
            loop {
                let Some(s) = st.upgrade() else { return };
                let browse = browse.clone();
                let new = tokio::task::spawn_blocking(move || {
                    let (airplay, bluos) = browse();
                    let mut new = s.register_airplay(airplay);
                    new.extend(s.register_bluos(bluos));
                    new
                })
                .await
                .unwrap_or_else(|e| {
                    tracing::warn!("AirPlay/BluOS pass failed: {e}");
                    Vec::new()
                });
                if !new.is_empty() {
                    tracing::info!(count = new.len(), "AirPlay/BluOS speakers found after the start");
                }
                tokio::time::sleep(every).await;
            }
        });
    }

    /// Renderers the owner added by address (another subnet, VLAN, or a
    /// device that ignores multicast); kept in the library settings.
    pub fn upnp_addresses(&self) -> Vec<String> {
        let lib = self.library.lock().expect("library poisoned");
        lib.get_setting(UPNP_ADDRESSES_KEY)
            .ok()
            .flatten()
            .and_then(|j| serde_json::from_str(&j).ok())
            .unwrap_or_default()
    }

    fn save_upnp_addresses(&self, addrs: &[String]) {
        let lib = self.library.lock().expect("library poisoned");
        let _ = lib.set_setting(
            UPNP_ADDRESSES_KEY,
            &serde_json::to_string(addrs).expect("serializes"),
        );
    }

    /// Probe `addr` (IP, `ip:port` or description URL), register what answers,
    /// and remember the address for the next start. Blocking.
    pub fn add_upnp_address(self: &Arc<Self>, addr: &str) -> Result<Vec<pm_out_upnp::Renderer>, String> {
        let addr = addr.trim().to_string();
        if addr.is_empty() {
            return Err("address is required".into());
        }
        // (our own zone's description is refused before it is fetched)
        let own = || format!("{addr} is this node's own zone offered as a renderer");
        if self.is_own_location(&addr) {
            return Err(own());
        }
        let found = pm_out_upnp::probe_address(&addr, std::time::Duration::from_secs(2))
            .map_err(|e| e.to_string())?;
        if found.is_empty() {
            return Err(format!(
                "{addr} answered, but nothing there is a MediaRenderer with AVTransport"
            ));
        }
        if found.iter().all(|r| self.is_own_renderer(r)) {
            return Err(own());
        }
        let mut saved = self.upnp_addresses();
        if !saved.contains(&addr) {
            saved.push(addr);
            self.save_upnp_addresses(&saved);
        }
        for r in &found {
            self.register_renderer(r.clone());
        }
        Ok(found)
    }

    /// Forget a saved address (its outputs stay until restart).
    pub fn remove_upnp_address(&self, addr: &str) -> bool {
        let mut saved = self.upnp_addresses();
        let before = saved.len();
        saved.retain(|a| a != addr.trim());
        if saved.len() != before {
            self.save_upnp_addresses(&saved);
        }
        saved.len() != before
    }

    /// Re-add the saved addresses at start. Blocking.
    pub fn restore_upnp_addresses(self: &Arc<Self>) -> Vec<OutputId> {
        let mut new = Vec::new();
        for addr in self.upnp_addresses() {
            match pm_out_upnp::probe_address(&addr, std::time::Duration::from_secs(2)) {
                Ok(rs) => new.extend(rs.into_iter().filter_map(|r| self.register_renderer(r))),
                Err(e) => tracing::warn!(%addr, "saved renderer address: {e}"),
            }
        }
        new
    }

    /// Endpoints (the desktop app's player) registered by address; never discovered, since
    /// each answers only the node that holds its key.
    pub fn endpoint_addresses(&self) -> Vec<String> {
        let lib = self.library.lock().expect("library poisoned");
        lib.get_setting(ENDPOINT_ADDRESSES_KEY)
            .ok()
            .flatten()
            .and_then(|j| serde_json::from_str(&j).ok())
            .unwrap_or_default()
    }

    fn save_endpoint_addresses(&self, addrs: &[String]) {
        let lib = self.library.lock().expect("library poisoned");
        let _ = lib.set_setting(
            ENDPOINT_ADDRESSES_KEY,
            &serde_json::to_string(addrs).expect("serializes"),
        );
    }

    /// A key cell for one endpoint: when one of its outputs reports another device (a phone's
    /// USB DAC came or went), every owner's controller hears `outputs_changed`. Only for outputs
    /// the node lists already: a new one is announced once it is registered
    /// (`add_endpoint_address`), so a controller that fetches the outputs at once finds it.
    fn endpoint_cell(&self, key: pm_stream::Key) -> pm_out_net::KeyCell {
        let cell = pm_out_net::KeyCell::new(key);
        let (events, outputs) = (self.events.clone(), self.outputs.clone());
        cell.on_device_change(move |id| {
            if outputs.get(id).is_some() {
                events.send(ApiEvent::OutputsChanged { output: id.clone() });
            }
        });
        cell
    }

    /// The endpoint keys, loaded on first use; run `f` with them, saving when it says so.
    fn with_endpoint_keys<T>(
        &self,
        f: impl FnOnce(&mut HashMap<String, pm_out_net::KeyCell>) -> (T, bool),
    ) -> T {
        let path = self.data_dir().join(ENDPOINT_KEYS_FILE);
        let mut guard = self.endpoint_keys.lock().expect("endpoint keys");
        let keys = guard.get_or_insert_with(|| {
            let stored: HashMap<String, String> = std::fs::read(&path)
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
                .unwrap_or_default();
            stored
                .into_iter()
                .filter_map(|(a, k)| Some((a, self.endpoint_cell(pm_stream::Key::parse(&k).ok()?))))
                .collect()
        });
        let (out, changed) = f(keys);
        if changed {
            let stored: std::collections::BTreeMap<&str, String> = keys
                .iter()
                .map(|(a, c)| (a.as_str(), c.get().expose().to_string()))
                .collect();
            let json = serde_json::to_vec_pretty(&stored).expect("serializes");
            if let Err(e) = crate::imports::write_private(&path, &json) {
                tracing::warn!(path = %path.display(), "cannot save the endpoint keys: {e}");
            }
        }
        out
    }

    /// Connect to the endpoint at `addr` (`host:port`), give each of its outputs a zone, and
    /// remember the address and key for the next start. `key` is the one the app registers (a
    /// new one each start replaces the old, for the outputs already here too); without it the
    /// stored one is used. The outputs it already has keep their zones. Blocking.
    pub fn add_endpoint_address(
        self: &Arc<Self>,
        addr: &str,
        key: Option<&pm_stream::Key>,
    ) -> Result<Vec<pm_zones::OutputInfo>, String> {
        let addr = addr.trim().to_string();
        if addr.is_empty() {
            return Err("address is required".into());
        }
        let cell = self.with_endpoint_keys(|keys| (keys.get(&addr).cloned(), false));
        let (cell, old) = match (cell, key) {
            (Some(c), Some(k)) => {
                let old = c.get();
                c.set(k.clone());
                (c, Some(old))
            }
            (Some(c), None) => (c, None),
            (None, Some(k)) => (self.endpoint_cell(k.clone()), None),
            (None, None) => {
                return Err("no key stored for it; the app registers it again on its next start".into())
            }
        };
        let outs = match pm_out_net::NetOutput::connect(addr.as_str(), &cell) {
            Ok(o) => o,
            Err(e) => {
                // A key that does not work leaves the one that did
                if let Some(old) = old {
                    cell.set(old);
                }
                return Err(e.to_string());
            }
        };
        if key.is_some() {
            let a = addr.clone();
            self.with_endpoint_keys(move |keys| {
                keys.insert(a, cell);
                ((), true)
            });
        }
        let mut saved = self.endpoint_addresses();
        if !saved.contains(&addr) {
            saved.push(addr.clone());
            self.save_endpoint_addresses(&saved);
        }
        let mut infos = Vec::new();
        for o in outs {
            let out: Arc<dyn Output> = Arc::new(o);
            let id = out.id();
            if self.outputs.get(&id).is_none() {
                tracing::info!(endpoint = %addr, output = %id, "endpoint output");
                let name = out.name();
                self.outputs.register(out.clone());
                self.create_zone(&name, out.clone());
                // Its device (a DAC already plugged in) now that GET /v1/outputs lists it
                if out.device().is_some() {
                    self.events.send(ApiEvent::OutputsChanged { output: id.clone() });
                }
            }
            infos.push(out.info());
        }
        Ok(infos)
    }

    /// Forget a saved endpoint address and its key. Its outputs and zones go away too,
    /// so an app that moved to another address leaves nothing behind.
    pub fn remove_endpoint_address(self: &Arc<Self>, addr: &str) -> bool {
        let addr = addr.trim();
        let mut saved = self.endpoint_addresses();
        let before = saved.len();
        saved.retain(|a| a != addr);
        if saved.len() != before {
            self.save_endpoint_addresses(&saved);
        }
        let had_key = self.with_endpoint_keys(|keys| {
            let had = keys.remove(addr).is_some();
            (had, had)
        });
        let prefix = format!("net:{addr}/");
        let gone: Vec<OutputId> = self
            .outputs
            .list()
            .into_iter()
            .map(|o| o.id)
            .filter(|id| id.0.starts_with(&prefix))
            .collect();
        for id in &gone {
            for z in self.zones.list() {
                if z.output == *id {
                    self.remove_zone(&z.id);
                }
            }
            self.outputs.remove(id);
        }
        saved.len() != before || had_key || !gone.is_empty()
    }

    /// Re-add the saved endpoint addresses, with their stored keys, at start and on rescan.
    /// Blocking.
    pub fn restore_endpoint_addresses(self: &Arc<Self>) -> Vec<OutputId> {
        let mut new = Vec::new();
        for addr in self.endpoint_addresses() {
            let before: std::collections::HashSet<OutputId> =
                self.outputs.list().into_iter().map(|o| o.id).collect();
            match self.add_endpoint_address(&addr, None) {
                Ok(outs) => new.extend(outs.into_iter().map(|o| o.id).filter(|id| !before.contains(id))),
                Err(e) => tracing::info!(%addr, "saved endpoint is not reachable now: {e}"),
            }
        }
        new
    }

    /// mDNS discovery of Cast devices; each becomes an output playing
    /// through its own pull stream. Blocking; call from `spawn_blocking`.
    pub fn discover_cast(self: &Arc<Self>, timeout: std::time::Duration) -> Vec<OutputId> {
        if !self.cast {
            return Vec::new();
        }
        let mut new = Vec::new();
        for d in pm_out_cast::discover(timeout) {
            let name = format!(
                "cast-{}",
                d.id.chars()
                    .filter(|c| c.is_ascii_alphanumeric())
                    .take(32)
                    .collect::<String>()
            );
            let pull = self.found_pull(&name);
            let out = Arc::new(
                pm_out_cast::CastOutput::new(d.clone(), pull.clone(), self.pull_url(&name))
                    .with_describe(self.describe_for_renderers()),
            );
            let id = out.id();
            if self.outputs.get(&id).is_some() {
                continue;
            }
            if !self.room_for_found_output() {
                continue;
            }
            tracing::info!(device = %d.friendly_name, output = %id, "Cast device");
            if !self.add_found_output(out.clone()) {
                continue;
            }
            self.keep_pull(&name, pull);
            let zone_name = out.name();
            self.create_zone(&zone_name, out);
            new.push(id);
        }
        new
    }

    /// `[api] behind_proxy`: a reverse proxy or tunnel on this machine forwards to the node, so
    /// a request from this machine is not a local one ([`crate::peer::direct`],
    /// [`crate::peer::lan_peer`]).
    pub fn set_behind_proxy(&self, on: bool) {
        self.behind_proxy.store(on, std::sync::atomic::Ordering::Relaxed);
    }

    pub fn is_behind_proxy(&self) -> bool {
        self.behind_proxy.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub fn set_airplay(&self, on: bool) {
        self.airplay.store(on, std::sync::atomic::Ordering::Relaxed);
    }

    /// The MPD servers to offer as outputs (`[outputs] mpd`: `host`, `host:port` or
    /// `password@host:port`); entries that don't parse are logged and skipped.
    pub fn set_mpd(&self, entries: &[String]) {
        let servers = entries
            .iter()
            .filter_map(|e| {
                let s = pm_out_mpd::Server::parse(e);
                if s.is_none() {
                    tracing::warn!(
                        "[outputs] mpd: can't read one entry (host, host:port or password@host:port)"
                    );
                }
                s
            })
            .collect();
        *self.mpd.lock().expect("mpd lock") = servers;
    }

    /// The configured MPD servers that answer, as outputs with zones. Blocking.
    pub fn discover_mpd(self: &Arc<Self>) -> Vec<OutputId> {
        let servers = self.mpd.lock().expect("mpd lock").clone();
        let mut new = Vec::new();
        for server in servers {
            let name = format!(
                "mpd-{}",
                server
                    .address()
                    .chars()
                    .filter(|c| c.is_ascii_alphanumeric())
                    .take(40)
                    .collect::<String>()
            );
            let pull = self.found_pull(&name);
            let out = Arc::new(pm_out_mpd::MpdOutput::new(
                server.clone(),
                pull.clone(),
                self.pull_url(&name),
            ));
            let id = out.id();
            if self.outputs.get(&id).is_some() {
                continue;
            }
            if !self.room_for_found_output() {
                continue;
            }
            match pm_out_mpd::Client::connect(&server) {
                Ok(c) => {
                    tracing::info!(server = %server.address(), version = %c.version, output = %id, "MPD server")
                }
                Err(e) => {
                    tracing::info!(server = %server.address(), "MPD server not reachable now: {e}");
                    continue;
                }
            }
            if !self.add_found_output(out.clone()) {
                continue;
            }
            self.keep_pull(&name, pull);
            let zone_name = out.name();
            self.create_zone(&zone_name, out);
            new.push(id);
        }
        new
    }

    pub fn set_bluos(&self, on: bool) {
        self.bluos.store(on, std::sync::atomic::Ordering::Relaxed);
    }

    /// BluOS players (Bluesound, NAD) found over mDNS as outputs with zones, each playing its own
    /// pull stream. Blocking.
    pub fn discover_bluos(self: &Arc<Self>, timeout: std::time::Duration) -> Vec<OutputId> {
        if !self.bluos.load(std::sync::atomic::Ordering::Relaxed) {
            return Vec::new();
        }
        self.register_bluos(pm_out_bluos::discover(timeout))
    }

    /// BluOS players found (by the start, a rescan or the watch): each one not registered yet becomes
    /// an output with a zone (its saved queue restored); one already there is left as it is.
    pub(crate) fn register_bluos(self: &Arc<Self>, players: Vec<pm_out_bluos::Player>) -> Vec<OutputId> {
        let mut new = Vec::new();
        for p in players {
            let name = format!(
                "bluos-{}",
                p.id.chars()
                    .filter(|c| c.is_ascii_alphanumeric())
                    .take(32)
                    .collect::<String>()
            );
            let pull = self.found_pull(&name);
            let out = Arc::new(pm_out_bluos::BluosOutput::new(
                p.clone(),
                pull.clone(),
                self.pull_url(&name),
            ));
            let id = out.id();
            if self.outputs.get(&id).is_some() {
                continue;
            }
            if !self.room_for_found_output() {
                continue;
            }
            if !self.add_found_output(out.clone()) {
                continue;
            }
            self.keep_pull(&name, pull);
            tracing::info!(player = %p.name, output = %id, "BluOS player");
            self.bluos_players
                .lock()
                .expect("bluos lock")
                .insert(id.clone(), out.clone());
            let zone_name = out.name();
            self.create_zone(&zone_name, out);
            new.push(id);
        }
        new
    }

    /// AirPlay 1 receivers found over mDNS as outputs with zones; ones the node cannot play to (they
    /// require encryption) are logged and skipped. Blocking.
    pub fn discover_airplay(self: &Arc<Self>, timeout: std::time::Duration) -> Vec<OutputId> {
        if !self.airplay.load(std::sync::atomic::Ordering::Relaxed) {
            return Vec::new();
        }
        self.register_airplay(pm_out_airplay::discover(timeout))
    }

    /// AirPlay receivers found (by the start, a rescan or the watch): each one the node can play to and
    /// hasn't registered yet becomes an output with a zone (its saved queue restored).
    pub(crate) fn register_airplay(self: &Arc<Self>, devices: Vec<pm_out_airplay::Device>) -> Vec<OutputId> {
        let mut new = Vec::new();
        for d in devices {
            if let Some(why) = d.unsupported() {
                // (said once per receiver: the watch finds it again every minute)
                static SAID: Mutex<std::collections::BTreeSet<String>> =
                    Mutex::new(std::collections::BTreeSet::new());
                // (kept to MAX_FOUND_OUTPUTS: a network announcing endless receivers isn't remembered)
                let first = {
                    let mut said = SAID.lock().unwrap_or_else(|e| e.into_inner());
                    !said.contains(&d.id) && said.len() < MAX_FOUND_OUTPUTS && said.insert(d.id.clone())
                };
                if first {
                    tracing::info!(receiver = %d.name, "AirPlay receiver skipped: {why}");
                } else {
                    tracing::debug!(receiver = %d.name, "AirPlay receiver skipped: {why}");
                }
                continue;
            }
            let out = Arc::new(
                pm_out_airplay::AirPlayOutput::new(d.clone()).with_describe(self.describe_for_renderers()),
            );
            let id = out.id();
            if self.outputs.get(&id).is_some() {
                continue;
            }
            if !self.room_for_found_output() {
                continue;
            }
            tracing::info!(receiver = %d.name, output = %id, "AirPlay receiver");
            if !self.add_found_output(out.clone()) {
                continue;
            }
            let zone_name = out.name();
            self.create_zone(&zone_name, out);
            new.push(id);
        }
        new
    }

    /// Use the snapserver at `addr` (`host` or `host:port`) for Snapcast zones.
    pub fn set_snapcast(&self, addr: Option<String>) {
        *self.snapcast.lock().expect("snapcast lock") = addr;
    }

    /// Every Snapcast group as an output with a zone. Blocking.
    pub fn discover_snapcast(self: &Arc<Self>) -> Vec<OutputId> {
        let Some(addr) = self.snapcast.lock().expect("snapcast lock").clone() else {
            return Vec::new();
        };
        let groups = match pm_out_snapcast::discover(&addr) {
            Ok(g) => g,
            Err(e) => {
                tracing::warn!("Snapcast: {e}");
                return Vec::new();
            }
        };
        let mut new = Vec::new();
        for g in groups {
            let out = Arc::new(pm_out_snapcast::SnapcastOutput::new(&addr, g));
            let id = out.id();
            if self.outputs.get(&id).is_some() {
                continue;
            }
            if !self.room_for_found_output() {
                continue;
            }
            tracing::info!(group = %out.name(), output = %id, "Snapcast group");
            if !self.add_found_output(out.clone()) {
                continue;
            }
            let zone_name = out.name();
            self.create_zone(&zone_name, out);
            new.push(id);
        }
        new
    }

    /// Run discovery again: register outputs not seen before and give each
    /// a zone. Returns the ids that are new. Blocking (mDNS browse, TCP
    /// connects, SSDP); call from `spawn_blocking`.
    pub fn rescan_outputs(self: &Arc<Self>) -> Vec<OutputId> {
        let mut new = self.discover_upnp(std::time::Duration::from_secs(3));
        new.extend(self.restore_upnp_addresses());
        new.extend(self.restore_known_upnp());
        new.extend(self.restore_endpoint_addresses());
        new.extend(self.discover_cast(std::time::Duration::from_millis(1500)));
        new.extend(self.discover_snapcast());
        new.extend(self.discover_airplay(std::time::Duration::from_millis(1500)));
        new.extend(self.discover_bluos(std::time::Duration::from_millis(1500)));
        new.extend(self.discover_mpd());
        let Some(f) = self.discover.lock().expect("discover lock").clone() else {
            return new;
        };
        for out in f() {
            let id = out.id();
            if self.outputs.get(&id).is_some() {
                continue;
            }
            if !self.room_for_found_output() {
                continue;
            }
            if !self.add_found_output(out.clone()) {
                continue;
            }
            let name = out.name();
            new.push(id);
            self.create_zone(&name, out);
        }
        new
    }

    /// Pause `zone` after `seconds` (`None` cancels). Returns when the zone
    /// will pause, as unix milliseconds.
    pub fn set_sleep(self: &Arc<Self>, zone: Arc<Zone>, seconds: Option<u64>) -> Option<u64> {
        let mut timers = self.sleep.lock().expect("sleep lock");
        timers.remove(zone.id());
        let secs = seconds?;
        let ends_at_ms = unix_ms().saturating_add(secs.saturating_mul(1000));
        let state = Arc::clone(self);
        let id = zone.id().clone();
        let key = id.clone();
        let task = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(secs)).await;
            zone.pause();
            tracing::info!(zone = %zone.name(), "sleep timer: paused");
            if let Ok(mut t) = state.sleep.lock() {
                t.remove(&id);
            }
        });
        timers.insert(key, SleepTimer { ends_at_ms, task });
        Some(ends_at_ms)
    }

    /// When the zone's sleep timer fires, if one is set.
    pub fn sleep_ends_at(&self, zone: &ZoneId) -> Option<u64> {
        self.sleep
            .lock()
            .expect("sleep lock")
            .get(zone)
            .map(|t| t.ends_at_ms)
            .filter(|ms| *ms > unix_ms())
    }

    /// Claim the scan slot; false if a scan is already running.
    pub(crate) fn begin_scan(&self) -> bool {
        let mut s = self.scanning.lock().expect("scan flag poisoned");
        if *s {
            return false;
        }
        *s = true;
        true
    }

    pub(crate) fn end_scan(&self) {
        // Search's kept library answers go before the scan reads as done: one asked right after
        // it already finds the new songs
        crate::search::forget_library_answers(self);
        self.mark_suggested_backfill_dirty();
        *self.scanning.lock().expect("scan flag poisoned") = false;
        let _ = self.events.send(ApiEvent::LibraryChanged);
        crate::suggested_tags::wake(self);
    }

    /// [`Self::begin_scan`] for a request that awaits while it holds the slot: given back when the
    /// guard goes, also when the request is dropped midway (a client gone, a proxy's timeout).
    pub(crate) fn scan_slot(self: &Arc<Self>) -> Option<ScanSlot> {
        self.begin_scan().then(|| ScanSlot(self.clone()))
    }

    #[cfg(test)]
    pub(crate) fn set_test_owner(&self, key: Option<&str>) {
        *self.test_owner.lock().expect("test_owner lock") = key.map(str::to_string);
    }

    pub(crate) fn test_owner_z32(&self) -> Option<String> {
        #[cfg(test)]
        {
            self.test_owner.lock().expect("test_owner lock").clone()
        }
        #[cfg(not(test))]
        {
            None
        }
    }

    pub(crate) fn active_owner_z32(&self) -> Option<String> {
        if let Some(sync) = self.sync_handle() {
            return Some(crate::sync::raw_key(sync.z32()).to_string());
        }
        if let Some(k) = self.test_owner_z32() {
            return Some(crate::sync::raw_key(&k).to_string());
        }
        self.library
            .lock()
            .expect("library poisoned")
            .get_setting(crate::sync::OWNER_Z32_KEY)
            .ok()
            .flatten()
            .map(|k| crate::sync::raw_key(&k).to_string())
    }

    pub fn set_sync(&self, sync: Option<Arc<crate::sync::PubkySync>>) {
        let derived = sync.as_ref().map(|s| profile_url(s.z32()));
        // The same, as nodes before 2026-12-14 derived it (with the SDK's `pubky` prefix)
        let derived_before = sync.as_ref().map(|s| profile_url(&format!("pubky{}", s.z32())));
        let loads = sync.is_some();
        // Usage insights (usage.rs) end and nothing let in before changes anything: whichever
        // identity, also none, and whatever the cleanup below does. Swapped under their lock; the
        // old handle is dropped after
        let old = self.usage.revoke_all_across(|| {
            let mut current = self.sync.lock().expect("sync lock");
            // No reader or overlapping swap can observe the replacement while its
            // predecessor still passes retirement checks.
            if let Some(old) = current.as_ref() {
                old.retire();
            }
            // The owner's own public data keeps the SDK's path also where no session is passed
            // (their homeserver may sit on their own network); the previous owner's does not
            if let Some(old) = current.as_ref() {
                old.homeserver().set_owner(None);
            }
            if let Some(new) = sync.as_ref() {
                new.homeserver().set_owner(Some(new.session().public_key()));
            }
            std::mem::replace(&mut *current, sync)
        });
        crate::shared::invalidate_following_cache(self, None);
        crate::home::invalidate_all();
        crate::profiles::invalidate_cache(self);
        self.dead_hs_cache.lock().expect("dead_hs_cache").clear();
        // A pass of the old session still running writes nothing more, to the library or to its
        // homeserver, and its background loops stop (sync.rs, vault_cache.rs)
        if let Some(old) = &old {
            crate::test_hooks::pause_blocking(|| format!("sync.after_swap:{}", old.id()));
            // What the replaced session's first sync left running is the new one's to start: reset,
            // or the page shows a sync forever and storage saves wait on it (they skip while running)
            let mut a = self.sync_activity.lock().expect("sync activity");
            if a.owner == Some(old.id()) {
                a.running = false;
                a.step = None;
                a.owner = None;
                a.finished_at = Some(pm_library::db::now_unix());
            }
        }
        drop(old);
        // The owner's browser sessions belong to this identity from now on (Kimi review of #209).
        // After the swap: a session minted meanwhile was checked against the identity then. By the
        // identity loaded when the lists change, not this call's: a later swap may have finished
        // in between, and its identity's sessions stay
        if loads {
            if let Err(e) = crate::accounts::keep_current_owner_sessions(self) {
                tracing::warn!("ending another identity's browser sessions failed: {}", e.message);
            }
            if let Some(owner) = self
                .sync_handle()
                .map(|h| crate::sync::raw_key(h.z32()).to_string())
            {
                let lib = self.library.lock().expect("library poisoned");
                if let Err(e) = crate::smart::switch_active_owner_storage_lib(&lib, &owner) {
                    tracing::warn!("switching owner smart collections failed: {}", e.message);
                }
                if let Err(e) = crate::prefs::switch_active_owner_storage_lib(&lib, &owner) {
                    tracing::warn!("switching owner preferences failed: {}", e.message);
                }
                if lib
                    .get_setting(crate::sync::OWNER_Z32_KEY)
                    .ok()
                    .flatten()
                    .as_deref()
                    != Some(owner.as_str())
                {
                    let _ = lib.set_setting(crate::sync::OWNER_Z32_KEY, &owner);
                }
            }
        }
        // The owner's pubky.app profile is a public URL that reaches them,
        // which is all MusicBrainz, Wikipedia and Pinakes ask of a contact:
        // use it when nothing was set, so discovery works without any form. One derived before
        // with the `pubky` prefix becomes the plain key's.
        if let Some(url) = derived {
            let now = self.contact();
            if now.trim().is_empty() || Some(now.trim()) == derived_before.as_deref() {
                match self.set_contact(&url) {
                    Ok(()) => {
                        tracing::info!(contact = %url, "upstream contact derived from the Pubky identity")
                    }
                    Err(e) => tracing::warn!("derived contact refused: {e}"),
                }
            }
        }
    }

    /// Listeners' homeservers through something else than their grants: a test's fake.
    pub fn set_personal_homeserver(&self, h: Arc<dyn crate::personal::PersonalHomeserver>) {
        *self.personal_homeserver.lock().expect("personal lock") = Some(h);
    }

    pub(crate) fn personal_override(&self) -> Option<Arc<dyn crate::personal::PersonalHomeserver>> {
        self.personal_homeserver.lock().expect("personal lock").clone()
    }

    pub fn sync_handle(&self) -> Option<Arc<crate::sync::PubkySync>> {
        self.sync.lock().expect("sync lock").clone()
    }

    /// Tell event listeners that library-side data (tracks, playlists) changed. Search's cached
    /// library answers go too: every playlist write and import, a song's edit or undo, a song
    /// taken out or put back and an identify fix end here (a scan's end drops them itself), and an
    /// answer kept for 5 minutes would still show a playlist's old count or a song's old title.
    pub fn notify_library(&self) {
        crate::search::forget_library_answers(self);
        let _ = self.events.send(ApiEvent::LibraryChanged);
    }

    /// Where the project's apps send a sign-in back to (a static page that forwards to this node).
    pub fn return_page(&self) -> String {
        self.return_page.read().expect("return page lock").clone()
    }

    pub fn set_return_page(&self, url: &str) {
        if !url.trim().is_empty() {
            *self.return_page.write().expect("return page lock") = url.trim().to_string();
        }
    }

    /// Tell Nexus about people of this node who write something public ([`pm_pubky::NexusNotice`]),
    /// as soon as a contact is set. Only `pm-node` asks for it: a test's node never reaches a real Nexus.
    pub fn enable_nexus_notice(&self) {
        self.nexus_notice_enabled
            .store(true, std::sync::atomic::Ordering::Release);
        self.refresh_nexus_notice();
    }

    /// Give the Pubky client its notice, or the new contact's client to the one it has. Without a
    /// contact the node asks no outside service, so there is none.
    fn refresh_nexus_notice(&self) {
        let on = self
            .nexus_notice_enabled
            .load(std::sync::atomic::Ordering::Acquire);
        let Some(hs) = self.pubky_client.get().filter(|_| on) else {
            return;
        };
        if self.discovery().is_none() {
            return;
        }
        let mut cfg = self.pubky.clone();
        cfg.user_agent_contact = self.contact();
        match pm_pubky::NexusNotice::from_config(&cfg) {
            Ok(Some(new)) => match hs.nexus_notice() {
                // (the same Nexus: its address comes from the config file)
                Some(kept) => kept.take_client_of(&new),
                None => hs.set_nexus_notice(Some(new)),
            },
            Ok(None) => {}
            Err(e) => tracing::warn!("Nexus isn't told about public writes: {e}"),
        }
    }

    /// The node's Pubky client: one for its lifetime (one DHT node, one homeserver cache), shared by
    /// sign-in, session restore, sync, uploads and reads of other people's data.
    pub fn homeserver(
        &self,
    ) -> Result<pm_pubky::homeserver::NodeHomeserver, pm_pubky::homeserver::HomeserverError> {
        if let Some(h) = self.pubky_client.get() {
            return Ok(h.clone());
        }
        let h = pm_pubky::homeserver::NodeHomeserver::new(self.pubky.network)?;
        let stored = self.pubky_client.get_or_init(|| h);
        self.refresh_nexus_notice();
        Ok(stored.clone())
    }

    /// Use this client (tests on the testnet bring their own).
    pub fn set_homeserver(&self, h: pm_pubky::homeserver::NodeHomeserver) {
        let _ = self.pubky_client.set(h);
        self.refresh_nexus_notice();
    }

    /// Override the AI upstream request timeout (for integration tests).
    pub fn set_ai_timeout_for_test(&self, d: std::time::Duration) {
        *self.ai_timeout.write().expect("ai_timeout poisoned") = d;
    }

    #[cfg(test)]
    pub(crate) fn set_owner_hs(&self, io: Arc<dyn crate::sync::OwnerSyncIo>) {
        *self.owner_hs.lock().expect("owner hs lock") = Some(io);
    }

    /// The config file the node runs with, when there is one.
    pub fn config_file(&self) -> Option<PathBuf> {
        self.config_file.lock().expect("config file lock").clone()
    }

    /// Set once at start when the node runs with a bundled homeserver.
    pub fn set_bundled_homeserver(&self, ep: crate::bundled::AdminEndpoint) {
        let _ = self.bundled_homeserver.set(ep);
    }

    pub fn bundled_homeserver(&self) -> Option<&crate::bundled::AdminEndpoint> {
        self.bundled_homeserver.get()
    }

    /// Set once at start when the install shares a tunnel folder (`PM_TUNNEL_DIR`).
    pub fn set_tunnel_dir(&self, dir: PathBuf) {
        let _ = self.tunnel_dir.set(dir);
    }

    pub fn tunnel_dir(&self) -> Option<&std::path::Path> {
        self.tunnel_dir.get().map(PathBuf::as_path)
    }

    /// The Google Drive and OneDrive apps from the config (or the build's project apps).
    pub fn set_drive_apps(
        &self,
        apps: std::collections::HashMap<crate::drives::Provider, crate::drives::App>,
    ) {
        self.drives.write().expect("drives").apps = apps;
    }

    /// Set once at start with the bundled homeserver's files folder (`PM_HOMESERVER_FILES_DIR`).
    pub fn set_homeserver_files_dir(&self, dir: PathBuf) {
        let _ = self.homeserver_files_dir.set(dir);
    }

    pub fn homeserver_files_dir(&self) -> Option<&std::path::Path> {
        self.homeserver_files_dir.get().map(PathBuf::as_path)
    }

    /// The node's data folder (where the library database lives).
    pub fn data_dir(&self) -> PathBuf {
        self.db_path
            .parent()
            .map(std::path::Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."))
    }

    /// Whether `public_url` is the binary's guess (none configured), not the owner's.
    pub fn public_url_guessed(&self) -> bool {
        self.public_url_guessed.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub fn set_public_url_guessed(&self, guessed: bool) {
        self.public_url_guessed
            .store(guessed, std::sync::atomic::Ordering::Relaxed);
    }

    pub fn set_config_file(&self, path: Option<PathBuf>) {
        *self.config_file.lock().expect("config file lock") = path;
    }

    /// The API token clients must send now (`None`: the node has none).
    pub fn token(&self) -> Option<String> {
        self.token.read().expect("token lock").clone()
    }

    /// Set once at start when the node made its token itself and keeps it in `path`: then the
    /// owner may replace it (`POST /v1/node/token`).
    pub fn set_token_file(&self, path: PathBuf) {
        let _ = self.token_file.set(path);
    }

    pub fn token_file(&self) -> Option<&std::path::Path> {
        self.token_file.get().map(PathBuf::as_path)
    }

    /// A WebDAV or drive scan going, counted from before it is spawned until the guard goes (also
    /// when the scan panics).
    pub(crate) fn side_scan(self: &Arc<Self>) -> SideScan {
        self.side_scans.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        SideScan(self.clone())
    }

    /// The scan gate ([`Self::scan_gate`]), waited for.
    pub(crate) fn scan_gate(&self) -> std::sync::MutexGuard<'_, ()> {
        self.scan_gate.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// No match correction from now until the guard goes (a backup restore, a folder move): new
    /// ones are refused, and the ones going are waited out.
    pub(crate) async fn no_corrections(self: &Arc<Self>) -> NoCorrections {
        use std::sync::atomic::Ordering::SeqCst;
        self.corrections_held.fetch_add(1, SeqCst);
        let held = NoCorrections(self.clone());
        while self.correcting.load(SeqCst) > 0 {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        held
    }

    pub fn is_scanning(&self) -> bool {
        *self.scanning.lock().expect("scan flag poisoned")
    }
}

/// [`NodeState::scan_slot`]'s guard.
pub(crate) struct ScanSlot(Arc<NodeState>);

impl Drop for ScanSlot {
    fn drop(&mut self) {
        self.0.end_scan();
    }
}

/// [`NodeState::no_corrections`]'s guard.
pub(crate) struct NoCorrections(Arc<NodeState>);

impl Drop for NoCorrections {
    fn drop(&mut self) {
        self.0
            .corrections_held
            .fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

/// [`NodeState::side_scan`]'s guard.
pub(crate) struct SideScan(Arc<NodeState>);

impl Drop for SideScan {
    fn drop(&mut self) {
        self.0
            .side_scans
            .fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

const CONTACT_KEY: &str = "node.contact";

/// A shorter volume poll for tests (ms; 0 = none), set without touching the environment.
pub static VOLUME_POLL_MS_FOR_TESTS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// How often a zone reads its output's level back (`PM_VOLUME_POLL_MS`, or the tests' value).
fn volume_poll() -> std::time::Duration {
    let t = VOLUME_POLL_MS_FOR_TESTS.load(std::sync::atomic::Ordering::Relaxed);
    if t > 0 {
        return std::time::Duration::from_millis(t);
    }
    std::env::var("PM_VOLUME_POLL_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .map(std::time::Duration::from_millis)
        .unwrap_or(std::time::Duration::from_secs(10))
}

/// Where a zone's crossfade length (ms) is kept.
pub fn crossfade_key(zone: &ZoneId) -> String {
    format!("crossfade/{}", zone.0)
}

/// `scheme://host[:port]` of an http(s) URL.
fn origin_of(url: &str) -> Option<String> {
    let host = ["http://", "https://"]
        .iter()
        .find(|p| url.starts_with(*p))?
        .len();
    let end = url[host..].find(['/', '?', '#']).map_or(url.len(), |i| host + i);
    (end > host).then(|| url[..end].to_string())
}

/// The album of a node cover link, `/v1/library/albums/{id}/cover` (with or without a query).
fn cover_album_id(link: &str) -> Option<i64> {
    let rest = link.strip_prefix("/v1/library/albums/")?;
    let (id, tail) = rest.split_once('/')?;
    (tail == "cover" || tail.starts_with("cover?")).then(|| id.parse().ok())?
}

fn queue_key(id: &ZoneId) -> String {
    format!("queue.{}", id.0)
}

/// What survives a restart per zone: the items (in play order), the repeat and shuffle modes,
/// and with shuffle on the original order as indexes into the items.
#[derive(serde::Serialize, serde::Deserialize)]
struct SavedQueue {
    items: Vec<pm_zones::QueueItem>,
    repeat: pm_zones::Repeat,
    #[serde(default)]
    radio: bool,
    #[serde(default)]
    shuffle: bool,
    #[serde(default)]
    order: Vec<usize>,
}

/// Watches one zone's events for songs left early for another ([`was_skipped`]).
#[derive(Default)]
pub(crate) struct SkipWatch {
    /// The song playing, since when, and whether it played to its end.
    playing: Option<(pm_zones::QueueItem, std::time::Instant, bool)>,
}

impl SkipWatch {
    /// The URI of a song skipped, when `event` (at `now`) shows one was.
    pub(crate) fn seen(&mut self, event: &pm_zones::ZoneEvent, now: std::time::Instant) -> Option<String> {
        match event {
            pm_zones::ZoneEvent::TrackStarted { item, .. } => {
                let skipped = match self.playing.take() {
                    Some((prev, at, false))
                        if prev.id != item.id && was_skipped(prev.duration_ms, now - at) =>
                    {
                        Some(prev.uri)
                    }
                    _ => None,
                };
                self.playing = Some((item.clone(), now, false));
                skipped
            }
            pm_zones::ZoneEvent::TrackEnded { item, .. } => {
                if let Some(p) = self.playing.as_mut().filter(|p| p.0.id == item.id) {
                    p.2 = true;
                }
                None
            }
            // (a stop is not a skip)
            pm_zones::ZoneEvent::Stopped { .. } => {
                self.playing = None;
                None
            }
            _ => None,
        }
    }
}

/// Whether a song left for another after `played` of it was skipped: before half of it (or its
/// first 30 s, when its length isn't known), and not in its last 30 s.
pub(crate) fn was_skipped(duration_ms: Option<u64>, played: std::time::Duration) -> bool {
    let ms = played.as_millis() as u64;
    match duration_ms {
        Some(d) if d > 0 => ms < d / 2 && ms + 30_000 < d,
        _ => ms < 30_000,
    }
}

/// Library radio: when a zone with `radio` on runs out of queue, add tracks
/// similar to the last library track it played and keep going.
fn continue_radio(
    library: &pm_library::LibraryLock,
    zone: &Arc<Zone>,
    node: &std::sync::Weak<NodeState>,
    last_started: Option<u64>,
) {
    let state = zone.state();
    if !state.radio || state.queue.is_empty() || state.repeat != pm_zones::Repeat::Off {
        return;
    }
    let Some(last) = state.queue.last() else {
        return;
    };
    // After a TIDAL or Qobuz song: the service's radio (or more by its artist), asked off this task
    if last.uri.starts_with(crate::tidal::TRACK_URI_PREFIX)
        || last.uri.starts_with(crate::qobuz::TRACK_URI_PREFIX)
    {
        // (a last song that never started, say every pick of the last round refused by the
        // service: no new round, or a lapsed subscription would ask the service for ever)
        if last_started != Some(last.id) {
            return;
        }
        if let Some(n) = node.upgrade() {
            let queued = state.queue.iter().map(|q| q.uri.clone()).collect();
            tokio::spawn(crate::keep_playing::continue_after_service_song(
                n,
                zone.clone(),
                last.clone(),
                queued,
            ));
        }
        return;
    }
    let Some(seed_id) = last
        .uri
        .strip_prefix(crate::sources::TRACK_SCHEME)
        .and_then(|v| v.parse::<i64>().ok())
    else {
        return;
    };
    let queued: Vec<pm_model::TrackId> = state
        .queue
        .iter()
        .filter_map(|q| q.uri.strip_prefix(crate::sources::TRACK_SCHEME))
        .filter_map(|v| v.parse::<i64>().ok())
        .map(pm_model::TrackId)
        .collect();
    let (picks, reason) = {
        let lib = library.lock().expect("library poisoned");
        let Ok(Some(seed)) = lib.get_track(pm_model::TrackId(seed_id)) else {
            return;
        };
        (
            lib.similar_tracks(&seed, &queued, 10).unwrap_or_default(),
            format!("Like “{}”", seed.title),
        )
    };
    // Queued for whoever queued the song they continue from: a listener's radio is never the
    // owner's listens (listens.rs). They are library songs, so no one's sign-in plays them
    let items: Vec<pm_zones::QueueItem> = picks
        .iter()
        .filter_map(crate::sources::NodeSources::item_for)
        .map(|mut it| {
            it.by = last.by.clone();
            it.reason = Some(reason.clone());
            it
        })
        .collect();
    if items.is_empty() {
        return;
    }
    let start = state.queue.len();
    tracing::info!(zone = %zone.id(), added = items.len(), "radio: continuing with similar tracks");
    // (a full queue takes nothing more: nothing to go on with)
    if zone.enqueue(items, pm_zones::Insert::End).is_empty() {
        return;
    }
    zone.play_index(start);
}

/// A request being answered ([`NodeState::request_began`]); it is over when this is dropped.
pub(crate) struct RequestInFlight<'a>(&'a NodeState);

impl Drop for RequestInFlight<'_> {
    fn drop(&mut self) {
        self.0
            .requests_in_flight
            .send_modify(|n| *n = n.saturating_sub(1));
    }
}

/// Library tracks (`track:<id>`) go into the play history; other URIs do not.
fn record_play(library: &pm_library::LibraryLock, zone: &ZoneId, uri: &str) {
    let Some(id) = uri
        .strip_prefix(crate::sources::TRACK_SCHEME)
        .and_then(|s| s.parse::<i64>().ok())
    else {
        return;
    };
    let lib = library.lock().expect("library poisoned");
    if let Err(e) = lib.record_play(pm_model::TrackId(id), Some(zone.0.as_str())) {
        tracing::warn!(error = %e, track = id, "recording play");
    }
}

/// Record a started zone track into Pinakes wanted URIs, scoped by `who` (`""` for owner,
/// non-empty for listeners/guests) and filtered through the [`wanted_play_target`] allowlist.
pub(crate) fn on_zone_track_started(n: &NodeState, zone_id: &str, item: &pm_zones::QueueItem) {
    let who = if crate::listens::play_is_the_owners(n, zone_id, item) {
        String::new()
    } else {
        item.by.as_deref().unwrap_or("other").to_string()
    };
    if let Some(tid) = item
        .uri
        .strip_prefix(crate::sources::TRACK_SCHEME)
        .and_then(|s| s.parse::<i64>().ok())
    {
        crate::suggested_tags::mark_wanted_track_id(n, tid, &who, "play");
    } else if let Some((url, isrc_key)) = wanted_play_target(&item.uri) {
        let isrc = isrc_key.and_then(|k| {
            n.library
                .lock()
                .ok()
                .and_then(|lib| lib.get_setting(&k).ok().flatten())
        });
        let artist_refs: Vec<&str> = item
            .artist
            .as_deref()
            .into_iter()
            .map(str::trim)
            .filter(|a| !a.is_empty())
            .collect();
        crate::suggested_tags::mark_wanted_uri(n, &url, &who, "track", "play", isrc.as_deref(), &artist_refs);
    }
}

/// Map a queued streaming track URI (`tidal:track:<id>`, `qobuz:track:<id>`, …) or allowlisted
/// music URL to its Pinakes URL and optional cached `isrc.of.<service>.<id>` key.
pub(crate) fn wanted_play_target(uri: &str) -> Option<(String, Option<String>)> {
    if let Some((svc, id)) = uri
        .strip_prefix("tidal:track:")
        .map(|id| ("tidal", id))
        .or_else(|| uri.strip_prefix("qobuz:track:").map(|id| ("qobuz", id)))
        .or_else(|| uri.strip_prefix("deezer:track:").map(|id| ("deezer", id)))
        .or_else(|| uri.strip_prefix("jamendo:track:").map(|id| ("jamendo", id)))
        .or_else(|| uri.strip_prefix("spotify:track:").map(|id| ("spotify", id)))
        .filter(|(_, id)| !id.is_empty())
    {
        let raw_url = match svc {
            "tidal" => format!("https://tidal.com/track/{id}"),
            "qobuz" => format!("https://open.qobuz.com/track/{id}"),
            "deezer" => format!("https://www.deezer.com/track/{id}"),
            "jamendo" => format!("https://www.jamendo.com/track/{id}"),
            _ => format!("https://open.spotify.com/track/{id}"),
        };
        let canonical = pm_model::ids::parse_pinakes_uri(&raw_url)?;
        return Some((canonical, Some(format!("isrc.of.{svc}.{id}"))));
    }
    let canonical = pm_model::ids::parse_pinakes_uri(uri)?;
    let parsed = pm_model::MusicUri::parse(&canonical).ok()?;
    let isrc_key = match &parsed {
        pm_model::MusicUri::Service(link) if link.kind == pm_model::ServiceLinkKind::Track => link
            .id
            .as_deref()
            .map(|id| format!("isrc.of.{}.{}", link.service.label(), id)),
        _ => None,
    };
    Some((canonical, isrc_key))
}

const NODE_ID_KEY: &str = "node.id";

/// This node's id: read from the library, or made and saved on first start.
fn node_id(lib: &Library) -> String {
    if let Ok(Some(id)) = lib.get_setting(NODE_ID_KEY) {
        if !id.is_empty() {
            return id;
        }
    }
    let id = uuid::Uuid::new_v4().to_string();
    if let Err(e) = lib.set_setting(NODE_ID_KEY, &id) {
        tracing::warn!(error = %e, "saving the node id");
    }
    id
}

impl NodeState {
    /// What this node announces on the LAN (pm-discovery) when its API listens on `port`.
    pub fn announcement(&self, port: u16) -> pm_discovery::NodeAd {
        pm_discovery::NodeAd {
            id: self.node_id.clone(),
            name: self.name.clone(),
            port,
            version: self.version.clone(),
            token_required: self.token().is_some(),
        }
    }
}

const STREAM_SECRET_KEY: &str = "stream.secret";
const PINAKES_BASE_KEY: &str = "discover.pinakes_base";

fn valid_http_url(s: &str) -> bool {
    url::Url::parse(s)
        .ok()
        .is_some_and(|u| matches!(u.scheme(), "http" | "https") && u.host_str().is_some())
}

/// The secret behind the pull-stream keys: read from the library, or made and saved.
fn stream_secret(lib: &Library) -> [u8; 32] {
    if let Ok(Some(hex)) = lib.get_setting(STREAM_SECRET_KEY) {
        if let Ok(h) = blake3::Hash::from_hex(hex.trim()) {
            return *h.as_bytes();
        }
    }
    let secret: [u8; 32] = rand::random();
    if let Err(e) = lib.set_setting(STREAM_SECRET_KEY, &blake3::Hash::from_bytes(secret).to_hex()) {
        tracing::warn!(error = %e, "saving the stream secret");
    }
    secret
}

/// Whether `given` is the secret `want`, in time that does not depend on where they differ (a
/// secret is sent by whoever asks, over and over; [`crate::app_passwords::same`]). A different
/// length is no match; an empty `want` matches nothing.
pub(crate) fn same_secret(want: &str, given: &str) -> bool {
    !want.is_empty() && crate::app_passwords::same(want.as_bytes(), given.as_bytes())
}
