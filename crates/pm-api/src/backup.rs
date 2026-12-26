//! Backup and restore (steward next-4, item 1): one file with everything needed to rebuild the
//! node, never the audio.
//!
//! The file (`pubky-music-YYYY-MM-DD-HHMMSS.pmbackup` when downloaded, with `-<node tag>` before
//! `.pmbackup` from the schedule) is a zip:
//! - `manifest.json`: what it is, when, from which node, and counts (tracks, matches, playlists…);
//! - `library.db`: a snapshot of the library database (matches and corrections, playlists,
//!   bookmarks, tags, play history, queues, settings) with every sign-in taken out;
//! - `secrets.bin`, only when the owner chose a passphrase: the sign-ins (TIDAL, Spotify, Jamendo,
//!   ListenBrainz, your Subsonic and Jellyfin servers), the Pubky session, the remote-access key
//!   and the node's config file, encrypted with AES-256-GCM under a key derived from the
//!   passphrase with Argon2id. Without a passphrase they are left out, and the restore says
//!   which services to sign in to again.
//!
//! A restore swaps the database in while the node runs, puts the sign-ins back, reconnects Pubky,
//! and rescans: unchanged files are skipped, so every match stays. Music that now lives
//! elsewhere is pointed to its new folder with `POST /v1/library/folders/move`.
//!
//! Scheduled backups go to a folder the owner picks, keeping the last N.

use crate::state::NodeState;
use crate::{ApiError, ApiResult};
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine;
use pm_library::{BackupCounts, Library};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// What a backup file says it is.
pub const FORMAT: &str = "pubky-music-backup";
pub const VERSION: u32 = 1;

/// Settings that hold sign-ins: only ever in the encrypted part.
pub const SECRET_SETTINGS: &[(&str, &str)] = &[
    ("tidal.user", "TIDAL"),
    ("tidal.unofficial", "TIDAL full tracks"),
    ("tidal.unofficial_client", "the TIDAL device client"),
    ("youtube.api_key", "your YouTube Data API key"),
    ("acoustid.api_key", "your AcoustID key"),
    ("qobuz.unofficial", "Qobuz"),
    ("qobuz.app", "the Qobuz app"),
    ("bandcamp.identity", "your Bandcamp sign-in"),
    ("soundcloud.unofficial", "SoundCloud"),
    ("soundcloud.client", "the SoundCloud client and sign-in token"),
    ("spotify.user", "Spotify"),
    ("spotify.soloist_key", "your Spotify Soloist API key"),
    ("jamendo.user", "Jamendo"),
    ("listenbrainz.account", "ListenBrainz"),
    ("lastfm.app", "the Last.fm app"),
    (
        "apps.own",
        "your own TIDAL, Jamendo, Google Drive and OneDrive apps",
    ),
    ("lastfm.session", "Last.fm"),
    ("opensubsonic.server", "your Subsonic server"),
    ("jellyfin.server", "Jellyfin"),
    ("plex.server", "Plex"),
    ("audiobookshelf.server", "Audiobookshelf"),
    ("webdav.shares", "your WebDAV shares"),
    ("podcasts.gpodder", "your gPodder account"),
    ("drives.accounts", "your Google Drive and OneDrive sign-ins"),
    ("ai.api_key", "your AI key"),
];
/// Settings that belong to this node and are never carried over (its stream key, its id, the
/// backup schedule with its passphrase, and the hashes of its API token: the one the owner's
/// browser sessions were made under, the mark of a token an older node record held and the note
/// of sign-ins found in saved queues at a start. A short token set in the config could be guessed
/// from any of them offline).
/// The owner's browser sessions and device sign-ins (their hashes) are this node's too: a backup
/// from before Make a new token never brings back a sign-in that ended with it. The listeners'
/// tokens likewise: one that ended (their Log out, Remove) stays ended after a restore, and the
/// people list still decides who may use the ones the node has.
/// Also the files jobs this node is running or keeps for its next start (copies to the
/// homeserver, bringing files here, uploads it left half written): a restored backup never starts
/// one nobody asked for, and the node's own carry on (#237 review, M2). And the people whose
/// removal did not finish here: what it left is on this node, not in the backup.
const NODE_OWN: &[&str] = &[
    "stream.secret",
    "node.id",
    // For which identities this node took in the settings copy on the homeserver (sync.rs)
    crate::sync::COPY_TAKEN_IN,
    // Restoring an older backup must not revive a delayed pre-disconnect sender.
    "listenbrainz.send_generation",
    SCHEDULE_KEY,
    crate::accounts::OWNER_SESSIONS_TOKEN,
    crate::accounts::OWNER_SESSIONS,
    crate::accounts::DEVICE_SESSIONS,
    crate::accounts::TOKENS,
    crate::app_passwords::KEY,
    crate::access_token::PUBLISHED_TOKEN_KEY,
    crate::accounts::API_TOKEN_EXPOSED,
    crate::accounts::QUEUE_CLEANUP_PENDING,
    crate::copy_jobs::JOBS_KEY,
    crate::files::BRING_RESUME_KEY,
    crate::copy_guard::IN_FLIGHT_KEY,
    crate::people::UNFINISHED,
];
const SCHEDULE_KEY: &str = "backup.schedule";
/// The passphrase arrives in this header, never in a URL (URLs end up in logs).
pub const PASSPHRASE_HEADER: &str = "x-backup-passphrase";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Manifest {
    pub format: String,
    pub version: u32,
    pub created_at: i64,
    pub node_name: String,
    pub node_version: String,
    pub counts: BackupCounts,
    /// The library folders, as paths on the node that made it.
    pub folders: Vec<String>,
    /// How the secrets are locked; `None` when they were left out.
    pub secrets: Option<Sealed>,
    /// What was left out for lack of a passphrase (shown on restore).
    #[serde(default)]
    pub left_out: Vec<String>,
}

/// Argon2id parameters and the AES-GCM nonce for `secrets.bin`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Sealed {
    pub kdf: String,
    pub m_kib: u32,
    pub t: u32,
    pub p: u32,
    pub salt: String,
    pub nonce: String,
    pub cipher: String,
}

/// The decrypted secrets.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Secrets {
    pub settings: BTreeMap<String, String>,
    /// File name in the data folder → contents (base64).
    pub files: BTreeMap<String, String>,
    /// The node's config file, as it was.
    pub config: Option<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum BackupError {
    #[error("This is not an Odeion backup ({0})")]
    NotABackup(String),
    #[error("This backup was made by a newer version of Odeion (format {0}); update this node first")]
    TooNew(u32),
    #[error("That passphrase does not open this backup")]
    WrongPassphrase,
    #[error("This backup holds sign-ins locked with a passphrase: enter it, or restore without them")]
    NeedsPassphrase,
    #[error("library: {0}")]
    Library(#[from] pm_library::LibraryError),
    #[error("{0}")]
    Io(#[from] std::io::Error),
    #[error("zip: {0}")]
    Zip(#[from] zip::result::ZipError),
}

impl From<BackupError> for ApiError {
    fn from(e: BackupError) -> Self {
        let status = match e {
            BackupError::NotABackup(_) | BackupError::TooNew(_) => StatusCode::UNPROCESSABLE_ENTITY,
            BackupError::WrongPassphrase | BackupError::NeedsPassphrase => StatusCode::BAD_REQUEST,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        };
        ApiError::new(status, e.to_string())
    }
}

// ---- encryption ----------------------------------------------------------------------------

fn b64() -> base64::engine::GeneralPurpose {
    base64::engine::general_purpose::STANDARD
}

fn derive(passphrase: &str, salt: &[u8], m_kib: u32, t: u32, p: u32) -> [u8; 32] {
    let params = argon2::Params::new(m_kib, t, p, Some(32)).expect("valid argon2 params");
    let a = argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params);
    let mut key = [0u8; 32];
    a.hash_password_into(passphrase.as_bytes(), salt, &mut key)
        .expect("argon2 with valid params");
    key
}

pub fn seal(secrets: &Secrets, passphrase: &str) -> (Sealed, Vec<u8>) {
    use rand::RngCore;
    let mut salt = [0u8; 16];
    let mut nonce = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut salt);
    rand::thread_rng().fill_bytes(&mut nonce);
    let (m_kib, t, p) = (19 * 1024, 2, 1);
    let key = derive(passphrase, &salt, m_kib, t, p);
    let cipher = Aes256Gcm::new_from_slice(&key).expect("32-byte key");
    let plain = serde_json::to_vec(secrets).expect("secrets serialize");
    let sealed = cipher
        .encrypt(Nonce::from_slice(&nonce), plain.as_slice())
        .expect("encryption");
    (
        Sealed {
            kdf: "argon2id".into(),
            m_kib,
            t,
            p,
            salt: b64().encode(salt),
            nonce: b64().encode(nonce),
            cipher: "aes-256-gcm".into(),
        },
        sealed,
    )
}

pub fn open_sealed(s: &Sealed, data: &[u8], passphrase: &str) -> Result<Secrets, BackupError> {
    if s.kdf != "argon2id" || s.cipher != "aes-256-gcm" || s.m_kib > 1024 * 1024 || s.t > 64 || s.p > 16 {
        return Err(BackupError::NotABackup("unknown encryption".into()));
    }
    let salt = b64()
        .decode(&s.salt)
        .map_err(|_| BackupError::NotABackup("salt".into()))?;
    let nonce = b64()
        .decode(&s.nonce)
        .map_err(|_| BackupError::NotABackup("nonce".into()))?;
    if nonce.len() != 12 {
        return Err(BackupError::NotABackup("nonce".into()));
    }
    let key = derive(passphrase, &salt, s.m_kib, s.t, s.p);
    let cipher = Aes256Gcm::new_from_slice(&key).expect("32-byte key");
    let plain = cipher
        .decrypt(Nonce::from_slice(&nonce), data)
        .map_err(|_| BackupError::WrongPassphrase)?;
    serde_json::from_slice(&plain).map_err(|_| BackupError::NotABackup("secrets".into()))
}

// ---- making a backup -------------------------------------------------------------------------

fn data_dir(s: &NodeState) -> PathBuf {
    s.db_path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn session_file(s: &NodeState) -> PathBuf {
    s.session_secret_path
        .clone()
        .unwrap_or_else(|| data_dir(s).join("pubky-session.secret"))
}

/// A file in a private scratch folder of its own (0700 on Unix, made fresh: never one that was
/// there), removed with everything in it when dropped. The library copy a backup starts from
/// still holds the sign-ins in plain text until they are taken out.
struct Scratch {
    dir: PathBuf,
    file: PathBuf,
}

impl Scratch {
    fn new(name: &str) -> std::io::Result<Self> {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let prefix = format!(
            "pm-{name}-{}-{}",
            std::process::id(),
            time::OffsetDateTime::now_utc().unix_timestamp_nanos()
        );
        Self::allocate(name, &std::env::temp_dir(), &prefix, &NEXT)
    }

    fn allocate(
        name: &str,
        parent: &Path,
        prefix: &str,
        next: &std::sync::atomic::AtomicU64,
    ) -> std::io::Result<Self> {
        let mut b = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut b, 0o700);
        // Clock readings can repeat on a runner, including across concurrent restores. An
        // exclusive create still protects private data; a collision never reuses that folder.
        for _ in 0..32 {
            let serial = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let dir = parent.join(format!("{prefix}-{serial}"));
            match b.create(&dir) {
                Ok(()) => {
                    return Ok(Self {
                        file: dir.join(name),
                        dir,
                    })
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e),
            }
        }
        Err(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "could not allocate a fresh private backup folder",
        ))
    }
}

impl std::ops::Deref for Scratch {
    type Target = Path;
    fn deref(&self) -> &Path {
        &self.file
    }
}

impl AsRef<Path> for Scratch {
    fn as_ref(&self) -> &Path {
        &self.file
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Write `bytes` to a new file only its owner can read (0600 on Unix).
fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    let mut f = o.open(path)?;
    f.write_all(bytes)?;
    // On disk before it is renamed into place and older backups are pruned
    f.sync_all()
}

fn remove_db(path: &Path) {
    for ext in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{ext}", path.display()));
    }
}

/// What a backup holds: the library's counts, with the bookmarks kept on this node only (songs,
/// albums and artists without an identity live in settings, not in the bookmarks table).
fn counts_of(lib: &Library) -> Result<BackupCounts, BackupError> {
    let mut c = lib.backup_counts()?;
    c.bookmarks += crate::bookmarks::local_count(lib);
    Ok(c)
}

/// The backup file's bytes. `passphrase`: lock the sign-ins in; `None` leaves them out.
/// A listener's own copy of a sign-in (`person.<key>.<setting>` for a [`SECRET_SETTINGS`] key):
/// sealed and left out of the snapshot as the owner's are.
pub fn is_person_signin(key: &str) -> bool {
    key.strip_prefix(crate::accounts::PERSON_PREFIX)
        .and_then(|rest| rest.split_once('.'))
        .is_some_and(|(_, base)| SECRET_SETTINGS.iter().any(|(k, _)| *k == base))
}

/// Deletes every sign-in from a plain database copy: the owner's ([`SECRET_SETTINGS`]) and each
/// listener's own (`odeiond backup`, and the web backup's snapshot).
pub fn strip_signins(copy: &Library) -> Result<(), pm_library::LibraryError> {
    for (key, _) in SECRET_SETTINGS {
        copy.delete_setting(key)?;
    }
    for (key, _) in copy.settings_with_prefix(crate::accounts::PERSON_PREFIX)? {
        if is_person_signin(&key) {
            copy.delete_setting(&key)?;
        }
    }
    Ok(())
}

/// Settings that hold a way in for someone else besides what they are: unused homeserver invites
/// (the people list's invite tokens), the owner's own signup token and party codes. A plain copy
/// keeps them without it ([`scrub_plain_copy`]); a backup with a passphrase carries the whole
/// setting in its locked part and a restore puts it back.
const CARRIED: &[&str] = &[
    crate::people::SETTING,
    crate::bundled::OWNER_TOKEN,
    crate::party::PARTIES,
];

/// For a restore that replaces the database file (`odeiond restore`), into the `staged` copy
/// before it goes in: this node's own settings (`NODE_OWN`) from `here`, as the web restore
/// keeps them; and each sign-in, the people list, the signup token and parties that `staged`
/// doesn't hold (a plain copy carries none), from `here`. What `staged` holds stays, except report
/// memberships: those follow the current roster, never an older grant from the backup.
/// For a restore that replaces the database file when there is no node to keep anything from
/// (an empty data folder, or a current database that can't be read): none of a node's own
/// settings (`NODE_OWN`) goes in from the backup. A backup made before they were left out
/// still holds them, and the owner's browser sessions and device sign-ins among them would come
/// back; the node makes its own id, stream key and the rest afresh. Without a readable current
/// roster, restored music access gets fresh report memberships too.
pub fn forget_node_own(staged: &Library) -> Result<(), pm_library::LibraryError> {
    for key in NODE_OWN {
        staged.delete_setting(key)?;
    }
    crate::people::restore_report_memberships(staged, None)
}

pub fn keep_this_nodes(here: &Library, staged: &Library) -> Result<(), pm_library::LibraryError> {
    for key in NODE_OWN {
        match here.get_setting(key)? {
            Some(v) => staged.set_setting(key, &v)?,
            None => {
                staged.delete_setting(key)?;
            }
        }
    }
    // Sign-ins: the owner's and each listener's own, where the copy has none (a plain one has none)
    for (key, _) in SECRET_SETTINGS {
        if staged.get_setting(key)?.is_none() {
            if let Some(v) = here.get_setting(key)? {
                staged.set_setting(key, &v)?;
            }
        }
    }
    let listeners = here.settings_with_prefix(crate::accounts::PERSON_PREFIX)?;
    for (key, v) in listeners.into_iter().filter(|(k, _)| is_person_signin(k)) {
        if staged.get_setting(&key)?.is_none() {
            staged.set_setting(&key, &v)?;
        }
    }
    merge_carried(staged, &carried_of(here)?)?;
    crate::people::restore_report_memberships(staged, here.get_setting(crate::people::SETTING)?.as_deref())
}

/// This node's [`CARRIED`] settings as they are now: what a restore keeps where the backup brings
/// no replacement ([`merge_carried`]).
pub(crate) fn carried_of(
    lib: &Library,
) -> Result<Vec<(&'static str, Option<String>)>, pm_library::LibraryError> {
    CARRIED.iter().map(|k| Ok((*k, lib.get_setting(k)?))).collect()
}

/// After a restore that brought no sealed values for them: the signup token and parties stay as
/// they were here where the restored library has none, and so does the people list; where it has
/// one (a plain copy keeps invites without their links), each invite gets back the link it has
/// here, matched by id. Nothing of `here` is added that the restored library doesn't name.
pub(crate) fn merge_carried(
    into: &Library,
    here: &[(&'static str, Option<String>)],
) -> Result<(), pm_library::LibraryError> {
    for (key, value) in here {
        let Some(value) = value else { continue };
        let Some(restored) = into.get_setting(key)? else {
            into.set_setting(key, value)?;
            continue;
        };
        if *key != crate::people::SETTING {
            continue;
        }
        if let Some(merged) = invite_links_back(&restored, value) {
            into.set_setting(key, &merged)?;
        }
    }
    Ok(())
}

/// `restored`'s people list with each invite that has no link given the one `here`'s invite of the
/// same id has; `None` when nothing changes or either list can't be read.
fn invite_links_back(restored: &str, here: &str) -> Option<String> {
    let mut r: serde_json::Value = serde_json::from_str(restored).ok()?;
    let h: serde_json::Value = serde_json::from_str(here).ok()?;
    let links: std::collections::HashMap<&str, &serde_json::Value> = h
        .get("invites")?
        .as_array()?
        .iter()
        .filter_map(|i| Some((i.get("id")?.as_str()?, i.get("token").filter(|t| t.is_string())?)))
        .collect();
    let mut changed = false;
    for inv in r.get_mut("invites")?.as_array_mut()? {
        let Some(obj) = inv.as_object_mut() else { continue };
        if obj.get("token").is_some_and(|t| !t.is_null()) {
            continue;
        }
        let Some(link) = obj
            .get("id")
            .and_then(|i| i.as_str())
            .and_then(|id| links.get(id))
        else {
            continue;
        };
        obj.insert("token".into(), (*link).clone());
        changed = true;
    }
    changed.then(|| r.to_string())
}

/// Makes a plain copy of the database safe to keep anywhere: no sign-in (the owner's or a
/// listener's), nothing that belongs to this node only (`NODE_OWN`: its stream key, the backup
/// schedule's passphrase, the owner sessions' hash…), nothing of the vault cache, no signup token,
/// no invite's token and no party (codes are ways in; parties end within hours anyway). Invites
/// stay, without their link: it is made again. `odeiond backup` and the web backup's snapshot.
pub fn scrub_plain_copy(copy: &Library) -> Result<(), pm_library::LibraryError> {
    strip_signins(copy)?;
    for key in NODE_OWN {
        copy.delete_setting(key)?;
    }
    for (key, _) in copy.settings_with_prefix("vault.")? {
        copy.delete_setting(&key)?;
    }
    copy.delete_setting(crate::bundled::OWNER_TOKEN)?;
    copy.delete_setting(crate::party::PARTIES)?;
    if let Some(j) = copy.get_setting(crate::people::SETTING)? {
        // Invites without their tokens; a list in any other shape is not kept at all, rather than
        // a token by accident
        let scrubbed = serde_json::from_str::<serde_json::Value>(&j)
            .ok()
            .and_then(|mut v| {
                match v.get_mut("invites") {
                    None => {}
                    Some(serde_json::Value::Array(invites)) => {
                        for i in invites.iter_mut() {
                            i.as_object_mut()?.remove("token");
                        }
                    }
                    Some(_) => return None,
                }
                v.is_object().then_some(v)
            });
        match scrubbed {
            Some(v) => copy.set_setting(crate::people::SETTING, &v.to_string())?,
            None => {
                copy.delete_setting(crate::people::SETTING)?;
            }
        }
    }
    Ok(())
}

fn person_signins(lib: &Library) -> Result<Vec<(String, String)>, BackupError> {
    Ok(lib
        .settings_with_prefix(crate::accounts::PERSON_PREFIX)?
        .into_iter()
        .filter(|(k, _)| is_person_signin(k))
        .collect())
}

pub fn make(s: &NodeState, passphrase: Option<&str>) -> Result<(Vec<u8>, Manifest), BackupError> {
    let snap = Scratch::new("backup.db")?;
    let (counts, folders, mut secrets) = {
        let lib = s.library.lock().expect("library poisoned");
        lib.backup_to(&snap)?;
        let mut secrets = Secrets::default();
        for (key, _) in SECRET_SETTINGS {
            if let Some(v) = lib.get_setting(key)? {
                secrets.settings.insert((*key).to_string(), v);
            }
        }
        for (key, v) in person_signins(&lib)? {
            secrets.settings.insert(key, v);
        }
        for key in CARRIED {
            if let Some(v) = lib.get_setting(key)? {
                secrets.settings.insert((*key).to_string(), v);
            }
        }
        let folders = lib
            .list_folders()?
            .into_iter()
            .map(|(p, _)| p.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        (counts_of(&lib)?, folders, secrets)
    };
    // The snapshot without sign-ins and without what belongs to this node only
    let db = (|| -> Result<Vec<u8>, BackupError> {
        {
            let copy = Library::open(&snap)?;
            // The vault cache's state belongs to this machine too (its records name its vault
            // key, and sign-ins moved aside after "Sign out everywhere" are still tokens)
            scrub_plain_copy(&copy)?;
            copy.vacuum_into_place()?;
        }
        Ok(std::fs::read(&snap)?)
    })();
    remove_db(&snap);
    let db = db?;

    let session = session_file(s);
    if let Ok(v) = std::fs::read(&session) {
        secrets
            .files
            .insert("pubky-session.secret".into(), b64().encode(v));
    }
    if let Ok(v) = std::fs::read(data_dir(s).join("remote.key")) {
        secrets.files.insert("remote.key".into(), b64().encode(v));
    }
    // The API token the node made for itself (no `[api] token`), which controllers keep
    if let Ok(v) = std::fs::read(data_dir(s).join("api-token")) {
        secrets.files.insert("api-token".into(), b64().encode(v));
    }
    if let Some(cfg) = s.config_file() {
        secrets.config = std::fs::read_to_string(cfg).ok();
    }

    let mut left_out = Vec::new();
    let sealed = match passphrase.filter(|p| !p.is_empty()) {
        Some(p) => Some(seal(&secrets, p)),
        None => {
            for (key, name) in SECRET_SETTINGS {
                if secrets.settings.contains_key(*key) {
                    left_out.push(format!("the {name} sign-in"));
                }
            }
            if secrets.settings.keys().any(|k| is_person_signin(k)) {
                left_out.push("the listeners' own sign-ins".into());
            }
            if secrets.files.contains_key("pubky-session.secret") {
                left_out.push("the Pubky sign-in".into());
            }
            if secrets.files.contains_key("remote.key") {
                left_out.push("the remote-access address".into());
            }
            if secrets.files.contains_key("api-token") {
                left_out.push("the node's API token".into());
            }
            if secrets.config.is_some() {
                left_out.push("the node's config file".into());
            }
            if CARRIED.iter().any(|k| secrets.settings.contains_key(*k)) {
                left_out.push("invite links, the homeserver's signup token and parties".into());
            }
            None
        }
    };
    let manifest = Manifest {
        format: FORMAT.into(),
        version: VERSION,
        created_at: time::OffsetDateTime::now_utc().unix_timestamp(),
        node_name: s.name.clone(),
        node_version: s.version.clone(),
        counts,
        folders,
        secrets: sealed.as_ref().map(|(m, _)| m.clone()),
        left_out,
    };

    let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let deflate =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let stored = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    zip.start_file("manifest.json", deflate)?;
    zip.write_all(&serde_json::to_vec_pretty(&manifest).expect("manifest serializes"))?;
    zip.start_file("library.db", deflate)?;
    zip.write_all(&db)?;
    if let Some((_, data)) = &sealed {
        zip.start_file("secrets.bin", stored)?;
        zip.write_all(data)?;
    }
    let bytes = zip.finish()?.into_inner();
    Ok((bytes, manifest))
}

/// A backup's parts.
pub struct Parsed {
    pub manifest: Manifest,
    pub database: Vec<u8>,
    pub secrets: Option<Vec<u8>>,
}

/// The most a backup's parts may unpack to, each and all together, and against their packed
/// size. The upload's own cap is on its packed size: a few MiB of deflated zeros would otherwise
/// unpack into gigabytes in memory.
struct Caps {
    manifest: u64,
    secrets: u64,
    library: u64,
    total: u64,
    /// A part unpacks to at most this many times its packed size, or [`Caps::floor`]
    /// (a library database deflates a few times; zeros a thousand times)
    ratio: u64,
    floor: u64,
}

const MANIFEST_MAX: u64 = 1 << 20;

const CAPS: Caps = Caps {
    manifest: MANIFEST_MAX,
    secrets: 64 << 20,
    // As big as the biggest upload (4 GiB): a backup that came in stored still fits
    library: 4 << 30,
    total: (4 << 30) + (64 << 20) + MANIFEST_MAX,
    ratio: 100,
    floor: 64 << 20,
};

pub fn parse(bytes: &[u8]) -> Result<Parsed, BackupError> {
    parse_within(bytes, &CAPS)
}

fn parse_within(bytes: &[u8], caps: &Caps) -> Result<Parsed, BackupError> {
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes))
        .map_err(|_| BackupError::NotABackup("not a zip file".into()))?;
    let mut left = caps.total;
    let mut read = |name: &str| -> Result<Option<Vec<u8>>, BackupError> {
        let cap = match name {
            "manifest.json" => caps.manifest,
            "secrets.bin" => caps.secrets,
            _ => caps.library,
        }
        .min(left);
        match zip.by_name(name) {
            Ok(f) => {
                // The packed size is the zip's own claim: never more than what was uploaded
                let packed = f.compressed_size().min(bytes.len() as u64);
                let cap = cap.min(packed.saturating_mul(caps.ratio).max(caps.floor));
                // Read one byte past the cap: more than that is refused, never held
                let mut v = Vec::new();
                f.take(cap.saturating_add(1)).read_to_end(&mut v)?;
                if v.len() as u64 > cap {
                    return Err(BackupError::NotABackup(format!("{name} is too big")));
                }
                left -= v.len() as u64;
                Ok(Some(v))
            }
            Err(zip::result::ZipError::FileNotFound) => Ok(None),
            Err(e) => Err(e.into()),
        }
    };
    let manifest: Manifest = serde_json::from_slice(
        &read("manifest.json")?.ok_or_else(|| BackupError::NotABackup("no manifest".into()))?,
    )
    .map_err(|_| BackupError::NotABackup("unreadable manifest".into()))?;
    if manifest.format != FORMAT {
        return Err(BackupError::NotABackup(manifest.format));
    }
    if manifest.version > VERSION {
        return Err(BackupError::TooNew(manifest.version));
    }
    let database = read("library.db")?.ok_or_else(|| BackupError::NotABackup("no library".into()))?;
    let secrets = read("secrets.bin")?;
    Ok(Parsed {
        manifest,
        database,
        secrets,
    })
}

// ---- restoring -------------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RestoreReport {
    pub from_node: String,
    pub made_at: i64,
    /// What the backup said it held, and what this node holds now.
    pub expected: BackupCounts,
    pub restored: BackupCounts,
    /// Sign-ins put back (service names).
    pub signed_in: Vec<String>,
    /// Sign-ins that were not in the file (made without a passphrase, or skipped).
    pub sign_in_again: Vec<String>,
    /// Library folders that do not exist on this node: point them to where the music is now.
    pub missing_folders: Vec<String>,
    pub rescan_started: bool,
    pub notes: Vec<String>,
}

/// Restore `bytes` into the running node. `passphrase` opens the sign-ins; with `skip_secrets`
/// a passphrase-locked backup is restored without them.
pub async fn restore(
    s: &Arc<NodeState>,
    bytes: Vec<u8>,
    passphrase: Option<String>,
    skip_secrets: bool,
) -> Result<RestoreReport, ApiError> {
    let parsed = parse(&bytes)?;
    let m = &parsed.manifest;
    let secrets = match (
        &m.secrets,
        &parsed.secrets,
        passphrase.as_deref().filter(|p| !p.is_empty()),
    ) {
        (Some(sealed), Some(data), Some(p)) => {
            let (sealed, data, p) = (sealed.clone(), data.clone(), p.to_string());
            Some(
                tokio::task::spawn_blocking(move || open_sealed(&sealed, &data, &p))
                    .await
                    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??,
            )
        }
        (Some(_), _, None) if !skip_secrets => return Err(BackupError::NeedsPassphrase.into()),
        _ => None,
    };
    let Some(slot) = s.scan_slot() else {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "a scan is running; restore when it is done",
        ));
    };
    // No match correction meanwhile (it would write a file, then a library being replaced)
    let held = s.no_corrections().await;
    let result = restore_locked(s, &parsed, secrets).await;
    drop(held);
    drop(slot);
    // The sign-in stores may have been replaced: read again
    crate::accounts::sign_ins_changed();
    let mut report = result?;
    // A copy made by an older version may hold sign-ins in its saved queues' links: cleaned as
    // at a start, and what they were ends
    match crate::accounts::clean_saved_queues(s) {
        Ok(c) if c.items > 0 => tracing::warn!(
            items = c.items,
            api_token = c.api_token_found,
            "saved queue links in the restored copy carried a sign-in: removed"
        ),
        Ok(_) => {}
        Err(e) => tracing::warn!("checking the restored queues failed: {}", e.message),
    }
    // Covers first (the extracted ones were not carried over), then a rescan that skips every
    // unchanged file and so keeps the matches.
    let present: Vec<PathBuf> = s.all_folders().into_iter().filter(|p| p.is_dir()).collect();
    let state = s.clone();
    tokio::task::spawn_blocking(move || {
        if let Ok(lib) = Library::open(&state.db_path) {
            let n = pm_library::Scanner::new(&lib)
                .with_art_dir(&state.art_dir)
                .fill_missing_art()
                .unwrap_or(0);
            tracing::info!(covers = n, "covers read again after a restore");
        }
    })
    .await
    .ok();
    report.rescan_started = !present.is_empty() && matches!(s.start_scan(present), Ok(true));
    s.notify_library();
    Ok(report)
}

/// A fault a test injects between the merge into the staged copy and the swap (a marker file
/// in the node's data folder, so it touches that node only): the live library must come through
/// unchanged.
/// Only in this crate's own tests (cargo feature `test-hooks`): a release build has no fault point.
#[cfg(feature = "test-hooks")]
pub const FAIL_BEFORE_SWAP_MARKER: &str = ".fail-restore-before-swap";

#[cfg(feature = "test-hooks")]
fn fail_before_swap_for_tests(s: &NodeState) -> Result<(), BackupError> {
    if s.data_dir().join(FAIL_BEFORE_SWAP_MARKER).is_file() {
        return Err(BackupError::NotABackup("test fault before the swap".into()));
    }
    Ok(())
}

#[cfg(not(feature = "test-hooks"))]
#[inline(always)]
fn fail_before_swap_for_tests(_: &NodeState) -> Result<(), BackupError> {
    Ok(())
}

async fn restore_locked(
    s: &Arc<NodeState>,
    parsed: &Parsed,
    secrets: Option<Secrets>,
) -> Result<RestoreReport, ApiError> {
    let m = &parsed.manifest;
    let staged = Scratch::new("restore.db").map_err(|e| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("cannot stage the restore: {e}"),
        )
    })?;
    std::fs::write(&staged, &parsed.database)
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    // Open (and migrate) the copy first: a broken file never replaces a working library
    let checked = Library::open(&staged).and_then(|l| {
        l.vacuum_into_place()?;
        Ok(())
    });
    if let Err(e) = checked {
        remove_db(&staged);
        return Err(BackupError::NotABackup(format!("the library in it does not open: {e}")).into());
    }
    let mut report = RestoreReport {
        from_node: m.node_name.clone(),
        made_at: m.created_at,
        expected: m.counts.clone(),
        ..Default::default()
    };
    // The people list is replaced and merged below: no roster change runs meanwhile
    // (`people::update`), so none is lost or made to an older copy
    let roster = crate::people::roster_for_restore(s).await;
    crate::people::restored_access(s);
    // Everything the restored library is to hold is put together in the staged copy first: this
    // node's own settings, the sign-ins (the sealed part's, else the ones made here), listeners'
    // own, the carried keys. The live library is replaced in one step at the very end, so an
    // error anywhere before it leaves the library exactly as it was (never a mixed one)
    let done = (|| -> Result<(), BackupError> {
        let lib = s.library.lock().expect("library poisoned");
        let copy = Library::open(&staged)?;
        for k in NODE_OWN {
            match lib.get_setting(k)? {
                Some(v) => copy.set_setting(k, &v)?,
                None => {
                    copy.delete_setting(k)?;
                }
            }
        }
        for (key, name) in SECRET_SETTINGS {
            match secrets.as_ref().and_then(|x| x.settings.get(*key)) {
                Some(v) => {
                    copy.set_setting(key, v)?;
                    report.signed_in.push((*name).to_string());
                }
                None => {
                    // A sign-in made on this node before the restore stays
                    if let Some(v) = lib.get_setting(key)? {
                        copy.set_setting(key, &v)?;
                    }
                }
            }
        }
        // Listeners' own, each as the owner's: from the sealed backup, else the one made here
        // before the restore (a listener signed in only here keeps it)
        for (k, v) in person_signins(&lib)? {
            copy.set_setting(&k, &v)?;
        }
        for (k, v) in secrets
            .iter()
            .flat_map(|x| x.settings.iter())
            .filter(|(k, _)| is_person_signin(k))
        {
            copy.set_setting(k, v)?;
        }
        // Invites with their links, the signup token and parties: from the locked part, else as
        // they were here (a plain backup restored on this node keeps the links it handed out)
        let carried_here = carried_of(&lib)?;
        let mut kept = Vec::new();
        for (key, now) in &carried_here {
            match secrets.as_ref().and_then(|x| x.settings.get(*key)) {
                Some(v) => copy.set_setting(key, v)?,
                None => kept.push((*key, now.clone())),
            }
        }
        merge_carried(&copy, &kept)?;
        // Report memberships follow the current roster, never an older grant from the backup:
        // reconciled in the copy, before it replaces the live library. The roster lock keeps
        // `here` current throughout; no inbox connection or report text enters this backup path.
        let here = carried_here
            .iter()
            .find(|(key, _)| *key == crate::people::SETTING)
            .and_then(|(_, value)| value.as_deref());
        crate::people::restore_report_memberships(&copy, here)?;
        copy.drop_missing_art()?;
        report.restored = counts_of(&copy)?;
        report.missing_folders = copy
            .list_folders()?
            .into_iter()
            .filter(|(p, _)| !p.is_dir())
            .map(|(p, _)| p.to_string_lossy().into_owned())
            .collect();
        drop(copy);
        fail_before_swap_for_tests(s)?;
        // The library as it is stays beside it until the next restore, under the name the
        // stopped-node restore uses: a restore of the wrong file can be undone (the library; the
        // sign-in files a sealed backup puts back are not kept). Without that copy the library
        // is not replaced, and the copy takes the older one's place only once the swap is done
        let before = s.db_path.with_extension("db.bak");
        let next = s.db_path.with_extension("db.bak.next");
        lib.keep_copy(&next).map_err(|e| {
            let busy = matches!(&e, pm_library::LibraryError::Io { source, .. }
                if source.kind() == std::io::ErrorKind::AlreadyExists);
            BackupError::Io(std::io::Error::other(if busy {
                "another copy of the library is being made, so the library was not replaced: try again in a few minutes".to_string()
            } else {
                format!(
                    "no copy of the library as it is could be kept ({e}), so the library was not replaced: free some space, or restore with the node stopped (odeiond restore)"
                )
            }))
        })?;
        // The one step that changes the live library (SQLite's backup API: all or nothing)
        if let Err(e) = lib.restore_from(&staged) {
            let _ = std::fs::remove_file(&next);
            return Err(e.into());
        }
        match std::fs::rename(&next, &before) {
            Ok(()) => {
                pm_library::db::sync_folder_of(&before);
                report.notes.push(format!(
                    "The library from before this restore is kept as {} until the next restore.",
                    before.display()
                ))
            }
            Err(e) => report.notes.push(format!(
                "The library from before this restore is kept as {} ({e} as {}).",
                next.display(),
                before.display()
            )),
        }
        Ok(())
    })();
    drop(roster);
    // The people list is the restored library's now (who may use a sign-in can have changed):
    // usage insights let in before end, and nothing let in before changes anything (usage.rs).
    // Their file is not in the backup and stays as it is (choices included)
    s.usage.revoke_all();
    remove_db(&staged);
    done?;
    s.reload_sources_off();
    if secrets.is_none() {
        report.sign_in_again = m
            .left_out
            .iter()
            .filter(|w| w.contains("sign-in"))
            .cloned()
            .collect();
        if m.secrets.is_some() {
            report
                .notes
                .push("Restored without the sign-ins locked in this backup.".into());
        }
    }
    let dir = data_dir(s);
    if let Some(sec) = &secrets {
        for (name, value) in &sec.files {
            // The owner replaced the token after this backup: the old one stays dead
            if name == "api-token" && crate::access_token::replaced_after(&dir, m.created_at) {
                report.notes.push(
                    "The node's API token was replaced after this backup was made, so the node keeps its current one.".into(),
                );
                continue;
            }
            let Ok(bytes) = b64().decode(value) else {
                continue;
            };
            let path = match name.as_str() {
                "pubky-session.secret" => session_file(s),
                "remote.key" => dir.join("remote.key"),
                "api-token" => dir.join("api-token"),
                _ => continue,
            };
            let written = crate::imports::write_private(&path, &bytes).is_ok();
            if written && name == "remote.key" {
                report
                    .notes
                    .push("Remote access keeps its old address after the node restarts.".into());
            }
            if written && name == "api-token" {
                report.notes.push(
                    "The node's own API token comes back after the node restarts (unless its config sets one).".into(),
                );
            }
        }
        if let Some(cfg) = &sec.config {
            let path = dir
                .canonicalize()
                .unwrap_or(dir.clone())
                .join("node.restored.toml");
            if crate::imports::write_private(&path, cfg.as_bytes()).is_ok() {
                report.notes.push(format!(
                    "The old node's config file is in {}: the node uses its service keys where its own config leaves them empty, from the next start.",
                    path.display()
                ));
            }
        }
        // Pubky: reconnect with the restored session
        if let Some(secret) = sec
            .files
            .get("pubky-session.secret")
            .and_then(|v| b64().decode(v).ok())
            .and_then(|v| String::from_utf8(v).ok())
        {
            match crate::sync::PubkySync::connect_with(
                s.homeserver()
                    .map_err(|e| ApiError::new(StatusCode::BAD_GATEWAY, e.to_string()))?,
                &secret,
            )
            .await
            {
                Ok(sync) => {
                    let sync = Arc::new(sync);
                    report
                        .signed_in
                        .push(format!("Pubky ({})", short_key(sync.z32())));
                    s.set_sync(Some(sync.clone()));
                    let st = s.clone();
                    tokio::spawn(async move {
                        if let Ok(r) = sync.sync(&st.library).await {
                            // (playlists pulled from the homeserver: search's kept library answers
                            // and the open pages are out of date, as after the other syncs)
                            if r.pulled > 0 {
                                st.notify_library();
                            }
                            sync.carry_on(&st, &r);
                        }
                    });
                }
                Err(e) => report.notes.push(format!(
                    "The Pubky sign-in could not be restored ({e}): sign in again."
                )),
            }
        }
    }
    // The contact for Discover, from the restored settings
    let contact = s
        .library
        .lock()
        .expect("library poisoned")
        .get_setting("node.contact")
        .ok()
        .flatten();
    if let Some(c) = contact.filter(|c| !c.trim().is_empty()) {
        let _ = s.set_contact(&c);
    }
    Ok(report)
}

/// A Pubky key as people read it: no `pubky` prefix, shortened in the middle.
pub fn short_key(k: &str) -> String {
    let k = k.trim_start_matches("pubky");
    if k.chars().count() > 20 {
        let head: String = k.chars().take(6).collect();
        let tail: String = k
            .chars()
            .rev()
            .take(10)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        format!("{head}…{tail}")
    } else {
        k.to_string()
    }
}

// ---- schedule --------------------------------------------------------------------------------

/// Where and how often scheduled backups go. The passphrase is kept on this node only (never
/// in a backup); without one, scheduled backups leave the sign-ins out.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Schedule {
    /// A folder on the node; empty = off.
    #[serde(default)]
    pub folder: String,
    #[serde(default = "default_every")]
    pub every_hours: u32,
    #[serde(default = "default_keep")]
    pub keep: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub passphrase: Option<String>,
    #[serde(default)]
    pub last_at: Option<i64>,
    #[serde(default)]
    pub last_file: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
}

fn default_every() -> u32 {
    24
}
fn default_keep() -> u32 {
    7
}

/// What the page shows: the schedule without its passphrase.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScheduleView {
    pub folder: String,
    pub every_hours: u32,
    pub keep: u32,
    pub with_signins: bool,
    pub last_at: Option<i64>,
    pub last_file: Option<String>,
    pub last_error: Option<String>,
    /// Backups now in the folder, newest first.
    pub files: Vec<String>,
}

fn load_schedule(s: &NodeState) -> Schedule {
    load_schedule_in(&s.library.lock().expect("library poisoned"))
}

fn load_schedule_in(lib: &Library) -> Schedule {
    lib.get_setting(SCHEDULE_KEY)
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_str(&v).ok())
        .unwrap_or(Schedule {
            every_hours: default_every(),
            keep: default_keep(),
            ..Default::default()
        })
}

fn save_schedule_in(lib: &Library, sch: &Schedule) -> Result<(), ApiError> {
    lib.set_setting(
        SCHEDULE_KEY,
        &serde_json::to_string(sch).expect("schedule serializes"),
    )?;
    Ok(())
}

/// What a run leaves in the schedule: when it ran and how it went, set on the schedule as it is
/// now (read and written under one lock), never the folder, passphrase or interval the run
/// started with, which the owner may have changed meanwhile.
fn note_run(s: &NodeState, made: &Result<String, String>) {
    let lib = s.library.lock().expect("library poisoned");
    let mut sch = load_schedule_in(&lib);
    sch.last_at = Some(time::OffsetDateTime::now_utc().unix_timestamp());
    match made {
        Ok(name) => {
            sch.last_file = Some(name.clone());
            sch.last_error = None;
        }
        Err(e) => sch.last_error = Some(e.clone()),
    }
    let _ = save_schedule_in(&lib, &sch);
}

/// Said when a scheduled backup is asked for while one is being written.
pub const RUN_BUSY: &str = "a scheduled backup is being written; wait for it";

/// A test holds a run here (a marker file in the node's data folder), between writing the file
/// and noting the run, so a schedule change meanwhile can be checked.
pub const HOLD_RUN_MARKER: &str = ".hold-scheduled-backup";

const FILE_PREFIX: &str = "pubky-music-";
const FILE_EXT: &str = ".pmbackup";

/// Backup files in `folder` (scheduled ones of any node, and downloads saved there), newest first.
pub fn backups_in(folder: &Path) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(folder)
        .map(|rd| {
            rd.flatten()
                .filter_map(|e| e.file_name().into_string().ok())
                .filter(|n| n.starts_with(FILE_PREFIX) && n.ends_with(FILE_EXT))
                .collect()
        })
        .unwrap_or_default();
    v.sort();
    v.reverse();
    v
}

/// The part of a scheduled backup's name that says which node wrote it: the first 8 characters
/// of its id (hex digits and dashes only).
pub fn node_tag(node_id: &str) -> String {
    node_id
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .take(8)
        .collect::<String>()
        .to_ascii_lowercase()
}

/// Whether `name` is a scheduled backup of the node tagged `tag`:
/// `pubky-music-YYYY-MM-DD-HHMMSS-<tag>.pmbackup`, exactly.
fn scheduled_by(name: &str, tag: &str) -> bool {
    let Some(rest) = name
        .strip_prefix(FILE_PREFIX)
        .and_then(|r| r.strip_suffix(FILE_EXT))
        .and_then(|r| r.strip_suffix(tag))
        .and_then(|r| r.strip_suffix('-'))
    else {
        return false;
    };
    let b = rest.as_bytes();
    !tag.is_empty()
        && b.len() == 17
        && b.iter().enumerate().all(|(i, c)| match i {
            4 | 7 | 10 => *c == b'-',
            _ => c.is_ascii_digit(),
        })
}

/// Keep the newest `keep` scheduled backups of the node tagged `tag` in `folder`, and always
/// `just_made` (a clock set back gives it an older name); returns the names removed. Another
/// node's scheduled backups in the same folder, files downloaded from Settings and saved there,
/// and anything else are never removed.
pub fn prune(folder: &Path, keep: usize, tag: &str, just_made: &str) -> Vec<String> {
    let mut removed = Vec::new();
    let own = backups_in(folder)
        .into_iter()
        .filter(|n| scheduled_by(n, tag) && n != just_made);
    for name in own.skip(keep.max(1) - 1) {
        if std::fs::remove_file(folder.join(&name)).is_ok() {
            removed.push(name);
        }
    }
    removed
}

/// A backup file's name: `pubky-music-YYYY-MM-DD-HHMMSS-<tag>.pmbackup` for a scheduled one,
/// without `-<tag>` for a download (`tag` empty).
fn file_name(now: time::OffsetDateTime, tag: &str) -> String {
    let tag = if tag.is_empty() {
        String::new()
    } else {
        format!("-{tag}")
    };
    format!(
        "{FILE_PREFIX}{:04}-{:02}-{:02}-{:02}{:02}{:02}{tag}{FILE_EXT}",
        now.year(),
        now.month() as u8,
        now.day(),
        now.hour(),
        now.minute(),
        now.second()
    )
}

/// Whether the file at `path` holds exactly `bytes`, read back in pieces (the backup is not
/// held twice). The write's errors themselves come from the sync before the rename; this catches
/// a file that ended up shorter or other than what was written (often served from a cache, so it
/// is no proof that a share kept it).
fn reads_back(path: &Path, bytes: &[u8]) -> bool {
    use std::io::Read;
    let Ok(mut f) = std::fs::File::open(path) else {
        return false;
    };
    let mut buf = vec![0u8; 1 << 20];
    let mut at = 0;
    loop {
        match f.read(&mut buf) {
            Ok(0) => return at == bytes.len(),
            Ok(n) => {
                if bytes.get(at..at + n) != Some(&buf[..n]) {
                    return false;
                }
                at += n;
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(_) => return false,
        }
    }
}

/// Write one scheduled backup now (and prune). One at a time: a second run asked for while
/// one is being written is refused ([`RUN_BUSY`]), not started alongside.
pub async fn run_scheduled(s: &Arc<NodeState>) -> Result<String, String> {
    let Ok(one) = s.backup_run.clone().try_lock_owned() else {
        return Err(RUN_BUSY.into());
    };
    // The run is a task of its own holding the lock to its end: a caller that goes away (the
    // page closed, the request dropped) doesn't end the lock while the backup is still being
    // written, and the run's result is still noted
    let s = s.clone();
    tokio::spawn(async move {
        let _one = one;
        run_held(&s).await
    })
    .await
    .map_err(|e| e.to_string())?
}

async fn run_held(s: &Arc<NodeState>) -> Result<String, String> {
    let sch = load_schedule(s);
    if sch.folder.trim().is_empty() {
        return Err("no backup folder set".into());
    }
    let folder = PathBuf::from(sch.folder.trim());
    let st = s.clone();
    let pass = sch.passphrase.clone();
    let made = tokio::task::spawn_blocking({
        let folder = folder.clone();
        move || -> Result<String, String> {
            std::fs::create_dir_all(&folder).map_err(|e| format!("{}: {e}", folder.display()))?;
            let (bytes, _) = make(&st, pass.as_deref()).map_err(|e| e.to_string())?;
            let name = file_name(time::OffsetDateTime::now_utc(), &node_tag(&st.node_id));
            // A name of this run's own: another process writing to the same folder (a second
            // node, a manual run during the timer's) never shares its half-written file
            let tmp = folder.join(format!(".{name}.{}.part", std::process::id()));
            let _ = std::fs::remove_file(&tmp);
            // A part file a failed write leaves is removed (each run's has another name, so a
            // share that keeps failing would fill with them)
            let failed = |e: std::io::Error| {
                let _ = std::fs::remove_file(&tmp);
                format!("{}: {e}", tmp.display())
            };
            write_private(&tmp, &bytes).map_err(failed)?;
            let placed = folder.join(&name);
            std::fs::rename(&tmp, &placed).map_err(failed)?;
            // Older backups are pruned only after this one reads back: one that does not goes,
            // and they stay
            if !reads_back(&placed, &bytes) {
                let _ = std::fs::remove_file(&placed);
                return Err(format!(
                    "{} did not read back as written; the older backups were kept",
                    placed.display()
                ));
            }
            Ok(name)
        }
    })
    .await
    .map_err(|e| e.to_string())
    .and_then(|r| r);
    if s.data_dir().join(HOLD_RUN_MARKER).is_file() {
        tokio::time::sleep(std::time::Duration::from_millis(700)).await;
    }
    match &made {
        Ok(name) => {
            let removed = prune(&folder, sch.keep as usize, &node_tag(&s.node_id), name);
            tracing::info!(file = %name, removed = removed.len(), "scheduled backup written");
        }
        Err(e) => tracing::warn!("scheduled backup failed: {e}"),
    }
    note_run(s, &made);
    made
}

/// Check every few minutes whether a scheduled backup is due.
pub fn start_schedule(s: &Arc<NodeState>) {
    let s = s.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(300)).await;
            let sch = load_schedule(&s);
            if sch.folder.trim().is_empty() {
                continue;
            }
            let now = time::OffsetDateTime::now_utc().unix_timestamp();
            let due = sch
                .last_at
                .is_none_or(|t| now - t >= i64::from(sch.every_hours.max(1)) * 3600);
            if due {
                let _ = run_scheduled(&s).await;
            }
        }
    });
}

// ---- HTTP ------------------------------------------------------------------------------------

fn passphrase_of(h: &HeaderMap) -> Option<String> {
    h.get(PASSPHRASE_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
        .filter(|p| !p.is_empty())
}

fn download(bytes: Vec<u8>) -> Response {
    // A download is nobody's scheduled backup: no node's tag, never pruned
    let name = file_name(time::OffsetDateTime::now_utc(), "");
    (
        [
            (header::CONTENT_TYPE, "application/zip".to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{name}\""),
            ),
        ],
        bytes,
    )
        .into_response()
}

/// `GET /v1/backup`: a backup without the sign-ins (a plain link).
pub(crate) async fn get_backup(State(s): State<Arc<NodeState>>) -> Result<Response, ApiError> {
    let (bytes, _) = tokio::task::spawn_blocking(move || make(&s, None))
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;
    Ok(download(bytes))
}

/// `POST /v1/backup` with the passphrase in `x-backup-passphrase`: the sign-ins locked in.
pub(crate) async fn post_backup(
    State(s): State<Arc<NodeState>>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let pass = passphrase_of(&headers);
    let (bytes, _) = tokio::task::spawn_blocking(move || make(&s, pass.as_deref()))
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;
    Ok(download(bytes))
}

#[derive(Debug, Deserialize)]
pub struct RestoreQuery {
    #[serde(default)]
    pub skip_secrets: bool,
    /// Only read the file and say what is in it.
    #[serde(default)]
    pub check: bool,
}

/// What a backup holds, before restoring it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupInfo {
    pub from_node: String,
    pub made_at: i64,
    pub counts: BackupCounts,
    pub locked_signins: bool,
    pub left_out: Vec<String>,
    pub folders: Vec<String>,
}

/// `POST /v1/restore?check=&skip_secrets=` with the file as the body.
pub(crate) async fn post_restore(
    State(s): State<Arc<NodeState>>,
    axum::extract::Query(q): axum::extract::Query<RestoreQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ApiError> {
    if q.check {
        let p = parse(&body)?;
        return Ok(Json(BackupInfo {
            from_node: p.manifest.node_name,
            made_at: p.manifest.created_at,
            counts: p.manifest.counts,
            locked_signins: p.manifest.secrets.is_some(),
            left_out: p.manifest.left_out,
            folders: p.manifest.folders,
        })
        .into_response());
    }
    let report = restore(&s, body.to_vec(), passphrase_of(&headers), q.skip_secrets).await?;
    Ok(Json(report).into_response())
}

/// `GET /v1/backup/schedule`.
pub(crate) async fn get_schedule(State(s): State<Arc<NodeState>>) -> ApiResult<ScheduleView> {
    let sch = load_schedule(&s);
    let files = if sch.folder.is_empty() {
        Vec::new()
    } else {
        backups_in(Path::new(&sch.folder))
    };
    Ok(Json(ScheduleView {
        folder: sch.folder,
        every_hours: sch.every_hours,
        keep: sch.keep,
        with_signins: sch.passphrase.is_some(),
        last_at: sch.last_at,
        last_file: sch.last_file,
        last_error: sch.last_error,
        files,
    }))
}

#[derive(Debug, Deserialize)]
pub struct ScheduleUpdate {
    pub folder: String,
    pub every_hours: Option<u32>,
    pub keep: Option<u32>,
    /// `Some("")` forgets the passphrase; absent keeps it.
    pub passphrase: Option<String>,
}

/// `PUT /v1/backup/schedule {folder, every_hours?, keep?, passphrase?}`; an empty folder turns it off.
pub(crate) async fn put_schedule(
    State(s): State<Arc<NodeState>>,
    Json(u): Json<ScheduleUpdate>,
) -> ApiResult<ScheduleView> {
    let folder = u.folder.trim().to_string();
    if !folder.is_empty() {
        let p = Path::new(&folder);
        if !p.is_absolute() {
            return Err(ApiError::bad_request(
                "the backup folder must be a full path on the node",
            ));
        }
        std::fs::create_dir_all(p).map_err(|e| ApiError::bad_request(format!("{folder}: {e}")))?;
    }
    // Read, changed and written under one guard: a run noting its result meanwhile
    // (`note_run`) is never written over with the copy read before it
    {
        let lib = s.library.lock().expect("library poisoned");
        let mut sch = load_schedule_in(&lib);
        sch.folder = folder;
        sch.every_hours = u.every_hours.unwrap_or(sch.every_hours).clamp(1, 24 * 30);
        sch.keep = u.keep.unwrap_or(sch.keep).clamp(1, 365);
        match u.passphrase {
            Some(p) if p.is_empty() => sch.passphrase = None,
            Some(p) => sch.passphrase = Some(p),
            None => {}
        }
        save_schedule_in(&lib, &sch)?;
    }
    get_schedule(State(s)).await
}

/// `POST /v1/backup/schedule/run`: one scheduled backup now.
pub(crate) async fn run_schedule(State(s): State<Arc<NodeState>>) -> ApiResult<ScheduleView> {
    run_scheduled(&s).await.map_err(|e| {
        if e == RUN_BUSY {
            ApiError::new(StatusCode::CONFLICT, e)
        } else {
            ApiError::bad_request(e)
        }
    })?;
    get_schedule(State(s)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn zip_of(members: &[(&str, &[u8])]) -> Vec<u8> {
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let deflate =
            zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        for (name, data) in members {
            zip.start_file(*name, deflate).unwrap();
            zip.write_all(data).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    fn manifest_json() -> Vec<u8> {
        serde_json::to_vec(&Manifest {
            format: FORMAT.into(),
            version: VERSION,
            created_at: 0,
            node_name: "n".into(),
            node_version: "0".into(),
            counts: BackupCounts::default(),
            folders: vec![],
            secrets: None,
            left_out: vec![],
        })
        .unwrap()
    }

    /// A restore reads a backup's parts only up to what they may unpack to: a small upload
    /// (deflated zeros) must not unpack into gigabytes in memory.
    #[test]
    fn a_backup_unpacks_only_up_to_its_caps() {
        // A manifest padded past its cap: a few KiB deflated
        let mut big = manifest_json();
        big.extend(std::iter::repeat_n(b' ', 2 << 20));
        let bytes = zip_of(&[("manifest.json", &big), ("library.db", b"db")]);
        assert!(bytes.len() < 64 * 1024);
        let e = parse(&bytes).err().expect("refused");
        assert!(e.to_string().contains("too big"), "{e}");

        let ok = zip_of(&[("manifest.json", &manifest_json()), ("library.db", &[0u8; 5000])]);
        assert_eq!(parse(&ok).unwrap().database.len(), 5000);
        let caps = |member: u64, total: u64| Caps {
            manifest: MANIFEST_MAX,
            secrets: member,
            library: member,
            total,
            ratio: CAPS.ratio,
            floor: CAPS.floor,
        };
        assert!(parse_within(&ok, &caps(5000, 1 << 20)).is_ok());
        let e = parse_within(&ok, &caps(4999, 1 << 20))
            .err()
            .expect("over the member cap");
        assert!(e.to_string().contains("too big"), "{e}");
        let two = zip_of(&[
            ("manifest.json", &manifest_json()),
            ("library.db", &[0u8; 5000]),
            ("secrets.bin", &[0u8; 5000]),
        ]);
        let total = manifest_json().len() as u64 + 5000 + 5000;
        assert!(parse_within(&two, &caps(5000, total)).is_ok());
        let e = parse_within(&two, &caps(5000, total - 1))
            .err()
            .expect("over the total cap");
        assert!(e.to_string().contains("too big"), "{e}");
        // Against the packed size: 5000 zeros pack to a few bytes; varied bytes don't
        let packed = Caps {
            floor: 0,
            ..caps(1 << 20, 1 << 20)
        };
        let e = parse_within(&ok, &packed).err().expect("zeros unpack too far");
        assert!(e.to_string().contains("too big"), "{e}");
        let varied: Vec<u8> = (0..5000u32)
            .map(|i| (i.wrapping_mul(2_654_435_761) >> 13) as u8)
            .collect();
        let fine = zip_of(&[("manifest.json", &manifest_json()), ("library.db", &varied)]);
        assert!(parse_within(&fine, &packed).is_ok());
    }

    #[test]
    fn scratch_collisions_preserve_existing_folders_and_repeated_clock_allocations() {
        let root = tempfile::tempdir().unwrap();
        let occupied = root.path().join("same-clock-0");
        std::fs::create_dir(&occupied).unwrap();
        std::fs::write(occupied.join("keep"), b"existing").unwrap();
        let next = std::sync::atomic::AtomicU64::new(0);
        let first = Scratch::allocate("restore.db", root.path(), "same-clock", &next).unwrap();
        let second = Scratch::allocate("restore.db", root.path(), "same-clock", &next).unwrap();
        assert_ne!(first.dir, second.dir);
        assert_ne!(first.dir, occupied);
        assert_eq!(std::fs::read(occupied.join("keep")).unwrap(), b"existing");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&first.dir).unwrap().permissions().mode() & 0o777,
                0o700
            );
        }
        // Fail closed after bounded collisions; no occupied directory is adopted or removed.
        for i in 0..32 {
            std::fs::create_dir(root.path().join(format!("full-{i}"))).unwrap();
        }
        let next = std::sync::atomic::AtomicU64::new(0);
        assert_eq!(
            Scratch::allocate("restore.db", root.path(), "full", &next)
                .err()
                .unwrap()
                .kind(),
            std::io::ErrorKind::AlreadyExists
        );
        assert!(root.path().join("full-31").is_dir());
    }

    /// The library copy a backup starts from (sign-ins still in it) lives in a fresh folder only
    /// its owner can open, gone with everything in it afterwards (security review 2026-10-30, #2).
    #[cfg(unix)]
    #[test]
    fn the_working_copy_is_private_and_removed() {
        use std::os::unix::fs::PermissionsExt;
        let sc = Scratch::new("backup.db").unwrap();
        std::fs::write(&sc, b"secret").unwrap();
        let dir = sc.parent().unwrap().to_path_buf();
        assert_eq!(
            std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
        drop(sc);
        assert!(!dir.exists());
        let f = tempfile::tempdir().unwrap();
        let p = f.path().join("b.pmbackup");
        write_private(&p, b"x").unwrap();
        assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        assert!(write_private(&p, b"y").is_err(), "never over an existing file");
    }

    #[test]
    fn secrets_seal_and_open_only_with_the_passphrase() {
        let mut sec = Secrets::default();
        sec.settings
            .insert("tidal.user".into(), "{\"token\":\"t\"}".into());
        sec.config = Some("[tidal]\nclient_secret = \"x\"\n".into());
        let (sealed, data) = seal(&sec, "correct horse");
        assert_eq!(open_sealed(&sealed, &data, "correct horse").unwrap(), sec);
        assert!(matches!(
            open_sealed(&sealed, &data, "wrong"),
            Err(BackupError::WrongPassphrase)
        ));
        assert!(!String::from_utf8_lossy(&data).contains("client_secret"));
    }

    /// Prune keeps this node's newest scheduled backups and never touches another node's in the
    /// same folder, a download saved there (no node in its name) or anything else.
    #[test]
    fn old_backups_are_pruned_to_the_newest_n() {
        let dir = tempfile::tempdir().unwrap();
        let tag = node_tag("3F2504E0-4F89-11D3-9A0C-0305E82C3301");
        assert_eq!(tag, "3f2504e0");
        let write = |name: String| std::fs::write(dir.path().join(name), b"x").unwrap();
        for d in 1..=5 {
            write(format!("pubky-music-2026-10-0{d}-120000-{tag}.pmbackup"));
            // Another node's, and downloads from Settings (older ones too)
            write(format!("pubky-music-2026-10-0{d}-130000-aaaa1111.pmbackup"));
            write(format!("pubky-music-2026-09-0{d}-120000.pmbackup"));
        }
        write(format!("pubky-music-2026-08-01-120000-{tag}-copy.pmbackup"));
        // A node without a tag never had scheduled files of its own: this one is nobody's
        write("pubky-music-2026-07-01-120000-.pmbackup".to_string());
        std::fs::write(dir.path().join("notes.txt"), b"keep me").unwrap();
        let newest = format!("pubky-music-2026-10-05-120000-{tag}.pmbackup");
        let removed = prune(dir.path(), 3, &tag, &newest);
        assert_eq!(
            removed,
            vec![
                format!("pubky-music-2026-10-02-120000-{tag}.pmbackup"),
                format!("pubky-music-2026-10-01-120000-{tag}.pmbackup"),
            ]
        );
        let left = backups_in(dir.path());
        assert_eq!(left.len(), 3 + 5 + 5 + 1 + 1, "{left:?}");
        assert!(left.contains(&format!("pubky-music-2026-10-03-120000-{tag}.pmbackup")));
        assert!(dir.path().join("notes.txt").exists());
        // No tag: nothing is this node's
        assert!(prune(dir.path(), 1, "", "").is_empty());
        // The file just made stays whatever its name says (a clock set back): keep 1 leaves it
        let behind = format!("pubky-music-2026-01-01-120000-{tag}.pmbackup");
        write(behind.clone());
        assert_eq!(prune(dir.path(), 1, &tag, &behind).len(), 3);
        assert_eq!(
            backups_in(dir.path())
                .iter()
                .filter(|n| scheduled_by(n, &tag))
                .collect::<Vec<_>>(),
            vec![&behind]
        );
        assert!(scheduled_by(
            &file_name(time::OffsetDateTime::now_utc(), &tag),
            &tag
        ));
        // A download's name has no tag and is nobody's scheduled backup
        let download = file_name(time::OffsetDateTime::now_utc(), "");
        assert!(!download.ends_with("-.pmbackup"), "{download}");
        assert!(!scheduled_by(&download, &tag));
    }

    /// `reads_back` tells a file that holds what was written from a shorter, longer or other one.
    #[test]
    fn reads_back_tells_a_file_other_than_what_was_written() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("b.pmbackup");
        let big: Vec<u8> = (0..(3 << 20) + 7).map(|i| (i % 251) as u8).collect();
        std::fs::write(&path, &big).unwrap();
        assert!(reads_back(&path, &big));
        assert!(!reads_back(&path, &big[..big.len() - 1]));
        let mut more = big.clone();
        more.push(1);
        assert!(!reads_back(&path, &more));
        let mut other = big.clone();
        other[(2 << 20) + 3] ^= 1;
        assert!(!reads_back(&path, &other));
        assert!(!reads_back(&dir.path().join("none"), b""));
    }

    /// `odeiond restore` of a plain copy on the same node: listeners' own sign-ins stay, and each
    /// invite in the copy gets back its link by id; an invite only here isn't added.
    #[test]
    fn a_plain_copy_restored_here_keeps_listeners_and_invite_links() {
        let here = Library::open_in_memory().unwrap();
        let v = |n: &str| ["fixture", "value", n].join("-");
        let listener = format!("{}somekey.lastfm.session", crate::accounts::PERSON_PREFIX);
        here.set_setting(&listener, &v("listener")).unwrap();
        here.set_setting("tidal.user", &v("owner")).unwrap();
        here.set_setting(
            crate::people::SETTING,
            &serde_json::json!({"people": [], "invites": [
                {"id": "i1", "access": "music", "token": v("link1"), "created_at": 1},
                {"id": "i2", "access": "music", "token": v("link2"), "created_at": 1}
            ]})
            .to_string(),
        )
        .unwrap();
        here.set_setting(crate::bundled::OWNER_TOKEN, &v("signup"))
            .unwrap();
        // The copy: made from an earlier state (only i1), scrubbed
        let staged = Library::open_in_memory().unwrap();
        staged
            .set_setting(
                crate::people::SETTING,
                &serde_json::json!({"people": [], "invites": [{"id": "i1", "access": "music", "created_at": 1}]})
                    .to_string(),
            )
            .unwrap();
        keep_this_nodes(&here, &staged).unwrap();
        assert_eq!(staged.get_setting(&listener).unwrap(), Some(v("listener")));
        assert_eq!(staged.get_setting("tidal.user").unwrap(), Some(v("owner")));
        assert_eq!(
            staged.get_setting(crate::bundled::OWNER_TOKEN).unwrap(),
            Some(v("signup"))
        );
        let people: serde_json::Value =
            serde_json::from_str(&staged.get_setting(crate::people::SETTING).unwrap().unwrap()).unwrap();
        let invites = people["invites"].as_array().unwrap();
        assert_eq!(invites.len(), 1, "only the copy's invites: {people}");
        assert_eq!(invites[0]["token"], v("link1"));
        // What the copy has stays: a sign-in in it isn't replaced
        let staged2 = Library::open_in_memory().unwrap();
        staged2.set_setting(&listener, "from-the-copy").unwrap();
        keep_this_nodes(&here, &staged2).unwrap();
        assert_eq!(
            staged2.get_setting(&listener).unwrap().as_deref(),
            Some("from-the-copy")
        );
    }
}
