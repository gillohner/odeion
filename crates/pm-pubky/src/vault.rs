//! The node's side of the sources vault (`crates/pm-appdata/VAULT.md`): its own client key,
//! and reading and writing sign-ins on the person's homeserver through their session.
//!
//! Everything is encrypted here before it leaves the node ([`pm_appdata::vault::seal`]);
//! the homeserver only ever sees envelopes. Which clients a blob is wrapped to is the caller's
//! choice: the trusted entries of the device list.
//!
//! Every blob this node writes is signed by its signing key (VAULT.md v2), which its index entry
//! proves with a second custom proof. A signed blob is read only when its writer is a trusted
//! entry today; an unsigned one (from before v2) only while this node has seen no signed copy
//! of that service. The node keeps the highest epoch and revision it has seen per blob, and the
//! highest sign-out-everywhere marker, in a local file ([`Vault::keep_marks`]): an older copy the
//! homeserver serves is refused as stale.

use crate::homeserver::{is_not_found, HomeserverError};
use pm_appdata::vault::{
    self as spec, ClientEntry, ClientKey, ClientProofData, ClientSecret, DataKey, Envelope, Index, Proof,
    Revoked, SignIn, SignKey, SignerProofData, SigningKey, VaultError,
};
use pubky::PubkySession;
use std::path::Path;
use std::time::Duration;

/// What can go wrong reading or writing the vault.
#[derive(Debug, thiserror::Error)]
pub enum VaultStoreError {
    #[error(transparent)]
    Homeserver(#[from] HomeserverError),
    #[error(transparent)]
    Vault(#[from] VaultError),
    #[error("{0} is not a service id")]
    BadService(String),
    #[error("the sign-in for {0} was made on a device this node can't read for; sign out of it there, or delete it, first")]
    NotOurs(String),
    #[error("this node was signed out of your streaming sign-ins on another device; to add it back, approve it again in Pubky Ring and give it a new vault key")]
    Revoked,
    #[error("this sign-in can't prove itself to other devices; sign the node in again with Pubky Ring")]
    NoGrant,
    #[error("another device is changing {0}; try again in a moment")]
    Busy(String),
    /// Another sign-in replaced the session this pass ran under: it ended before writing more.
    #[error("another sign-in replaced this session")]
    Replaced,
    #[error("the service refused the refresh: {0}")]
    Refresh(String),
    #[error("this node's Pubky sign-in doesn't include your streaming sign-ins yet; sign it in again with Pubky Ring")]
    NeedsVaultGrant,
    #[error("the node's local vault state: {0}")]
    Local(#[from] std::io::Error),
    /// The blob carries a signature, but not one of a device trusted today (an entry that
    /// verifies, with its signer proof, and isn't signed out).
    #[error("the sign-in for {0} wasn't written by one of your devices")]
    NotADevice(String),
    /// The homeserver served a copy older than one this node has seen, or an unsigned copy
    /// where a signed one was seen (VAULT.md: a stale copy is read again, never taken).
    #[error("the vault's copy of the {service} sign-in is stale: {why}")]
    Stale { service: String, why: &'static str },
    /// The homeserver didn't finish in time (what was being done, and how long it had).
    #[error("{0}: the homeserver didn't answer in time")]
    TimedOut(String),
    /// The service refreshed the tokens but they couldn't be written to the vault. `sign_in`
    /// holds them: after a rotation they are the only ones that still work, so the caller uses
    /// them and writes them again later.
    #[error("the new {service} tokens couldn't be saved to the vault yet: {reason}")]
    Unsaved {
        service: String,
        sign_in: Box<SignIn>,
        reason: String,
    },
}

impl VaultStoreError {
    /// The homeserver's HTTP status, where the error is one.
    fn http_status(&self) -> Option<reqwest::StatusCode> {
        match self {
            Self::Homeserver(HomeserverError::Pubky(e)) => status(e),
            _ => None,
        }
    }

    /// Worth trying again shortly: the homeserver or the network, not the data.
    fn transient(&self) -> bool {
        matches!(self, Self::Busy(_) | Self::Homeserver(_))
    }
}

impl From<pubky::Error> for VaultStoreError {
    fn from(e: pubky::Error) -> Self {
        Self::Homeserver(HomeserverError::Pubky(e))
    }
}

type Result<T> = std::result::Result<T, VaultStoreError>;

/// The node's X25519 vault key, from `path` (32 raw bytes, mode 0600), made on first use.
/// The secret is never logged; the file is the only copy.
pub fn load_or_create_client_secret(path: &Path) -> std::io::Result<ClientSecret> {
    let read = |path: &Path| -> std::io::Result<ClientSecret> {
        let b = std::fs::read(path)?;
        let b: [u8; 32] = b.try_into().map_err(|_| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("{} is not a vault key (32 bytes)", path.display()),
            )
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(path)?.permissions().mode() & 0o777;
            if mode & 0o077 != 0 {
                std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
            }
        }
        Ok(ClientSecret::from_bytes(b))
    };
    if path.exists() {
        return read(path);
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let secret = ClientSecret::generate();
    // Written whole to a file of its own, then linked into place, so another process never
    // reads a half-written key
    let tmp = tmp_beside(path);
    write_private(&tmp, &secret.to_bytes())?;
    let linked = std::fs::hard_link(&tmp, path);
    let _ = std::fs::remove_file(&tmp);
    match linked {
        Ok(()) => Ok(secret),
        // Another process made it first: use theirs
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => read(path),
        // No hard links here (vfat, exFAT): create it in place, and let a process that loses
        // the race wait for the winner's whole key
        Err(_) => create_in_place(path, &secret, read),
    }
}

fn create_in_place(
    path: &Path,
    secret: &ClientSecret,
    read: impl Fn(&Path) -> std::io::Result<ClientSecret>,
) -> std::io::Result<ClientSecret> {
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    match o.open(path) {
        Ok(mut f) => {
            use std::io::Write;
            f.write_all(&secret.to_bytes())?;
            f.sync_all()?;
            Ok(ClientSecret::from_bytes(secret.to_bytes()))
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            for _ in 0..40 {
                if std::fs::metadata(path).is_ok_and(|m| m.len() == 32) {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
            read(path)
        }
        Err(e) => Err(e),
    }
}

/// A file name next to `path` that no other writer, in this process or another, uses.
fn tmp_beside(path: &Path) -> std::path::PathBuf {
    static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".tmp.{}.{n}", std::process::id()));
    path.with_file_name(name)
}

/// Write `bytes` to `path` (mode 0600 on unix), replacing what is there, and sync it.
fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    let mut f = o.open(path)?;
    use std::io::Write;
    f.write_all(bytes)?;
    f.sync_all()
}

/// The most sign-outs a node keeps apart from the ones of devices it saw listed (its own, and those
/// of devices it never saw; see [`LocalRevoked`]).
const MAX_LOCAL_REVOKED: usize = 4096;

/// The most devices a node remembers as seen in the device list. Past it the node refuses a list
/// that lists one more, rather than forget it.
const MAX_LOCAL_DEVICES: usize = 4096;

/// The most keys of one grant a node remembers as devices. A grant is the owner's, signed in Pubky
/// Ring, but its holder can list any number of keys under it; a device has one or two (a restored
/// node makes a new key under its grant).
const MAX_KEYS_PER_GRANT: usize = 4;

/// A node's own record of signed-out clients (`<data>/vault/revoked.json`).
#[derive(Debug, Default, serde::Serialize, serde::Deserialize)]
struct LocalRevoked {
    /// Sign-outs this node made: never dropped.
    #[serde(default)]
    made: Vec<Revoked>,
    /// Sign-outs it saw in device lists that sign out a device in [`LocalRevoked::devices`] (not
    /// signed out yet by a record held), and sign-outs it kept before it remembered devices. Never
    /// dropped and not bounded by a count: each one signs out a remembered device's key or grant,
    /// so there are at most twice as many as devices.
    #[serde(default)]
    seen: Vec<Revoked>,
    /// Sign-outs it saw of devices it never saw listed (it was added later, or was away), up to
    /// [`MAX_LOCAL_REVOKED`]: kept while there is room, so made-up ones fill only this.
    #[serde(default)]
    unlisted: Vec<Revoked>,
    /// The devices it saw in the device list with a proof that verified and a grant no record held
    /// signs out, up to [`MAX_KEYS_PER_GRANT`] keys per grant and [`MAX_LOCAL_DEVICES`] in all:
    /// their sign-out is kept even when it is read after they left the list.
    #[serde(default)]
    devices: Vec<Seen>,
}

/// A device seen in the device list with a proof that verified: its key and its grant id.
#[derive(Debug, Clone, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
pub struct Seen {
    /// Its key.
    pub client_key: ClientKey,
    /// Its grant id (`jti`), from its proof.
    pub grant_id: String,
}

impl LocalRevoked {
    fn all(&self) -> impl Iterator<Item = &Revoked> {
        self.made.iter().chain(&self.seen).chain(&self.unlisted)
    }
}

/// One read-modify-write of the file at a time in this process.
fn revoked_file_lock() -> std::sync::MutexGuard<'static, ()> {
    static L: std::sync::Mutex<()> = std::sync::Mutex::new(());
    L.lock().unwrap_or_else(|p| p.into_inner())
}

fn read_local_revoked(path: &Path) -> std::io::Result<LocalRevoked> {
    match std::fs::read(path) {
        Ok(b) => {
            let bad = |e: serde_json::Error| {
                std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    format!("{}: {e}", path.display()),
                )
            };
            // The first form of the file: a plain list of seen records
            if b.trim_ascii_start().starts_with(b"[") {
                return Ok(LocalRevoked {
                    made: Vec::new(),
                    seen: serde_json::from_slice(&b).map_err(bad)?,
                    ..LocalRevoked::default()
                });
            }
            serde_json::from_slice(&b).map_err(bad)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(LocalRevoked::default()),
        Err(e) => Err(e),
    }
}

/// Remember the devices of `listed` (the listed entries whose proof verified, with their grant
/// ids) and the records of `revoked` in the file at `path`; returns every record the file holds.
///
/// - A listed device is remembered unless a record held signs out its grant, up to
///   `MAX_KEYS_PER_GRANT` keys per grant (keys past that are left out, without an error).
/// - A record that signs out the key or the grant of a remembered device, where no record held
///   does yet, is always kept: never dropped, and no bound can leave it out.
/// - A record that names no remembered device (a device this node never saw, or a made-up one) is
///   kept while there is room for those (`MAX_LOCAL_REVOKED`); the list as served is followed either way.
/// - Records naming this client (`me`, `my_grant`) aren't kept: a list that signs this node out
///   is followed while it says so, never remembered. Nor are records that add nothing.
///
/// A device that should be remembered but no longer fits (`MAX_LOCAL_DEVICES`) is an error, on
/// every read that lists it: the list isn't trusted then, rather than trusting a device whose
/// sign-out could be missed.
pub fn remember_revoked(
    path: &Path,
    revoked: &[Revoked],
    listed: &[Seen],
    me: &ClientKey,
    my_grant: Option<&str>,
) -> std::io::Result<Vec<Revoked>> {
    use std::collections::{HashMap, HashSet};
    let _l = revoked_file_lock();
    let mut local = read_local_revoked(path)?;
    let mut changed = false;
    let mut full = false;
    // What the records held sign out
    let mut keys_out: HashSet<ClientKey> = local.all().filter_map(|x| x.client_key).collect();
    let mut grants_out: HashSet<String> = local.all().filter_map(|x| x.grant_id.clone()).collect();
    // The listed devices, first: a record in this same list that signs one out is then kept
    let mut known: HashSet<Seen> = local.devices.iter().cloned().collect();
    let mut per_grant: HashMap<String, usize> = HashMap::new();
    for d in &local.devices {
        *per_grant.entry(d.grant_id.clone()).or_default() += 1;
    }
    for d in listed {
        if d.client_key == *me || known.contains(d) || grants_out.contains(&d.grant_id) {
            continue;
        }
        let n = per_grant.entry(d.grant_id.clone()).or_default();
        if *n >= MAX_KEYS_PER_GRANT {
            continue;
        }
        if local.devices.len() >= MAX_LOCAL_DEVICES {
            full = true;
            break;
        }
        *n += 1;
        known.insert(d.clone());
        local.devices.push(d.clone());
        changed = true;
    }
    let mut by_key: HashMap<ClientKey, Vec<String>> = HashMap::new();
    let mut grants: HashSet<String> = HashSet::new();
    for d in &local.devices {
        by_key.entry(d.client_key).or_default().push(d.grant_id.clone());
        grants.insert(d.grant_id.clone());
    }
    for r in revoked {
        if !r.is_well_formed() || r.names(me, my_grant) {
            continue;
        }
        let key_new = r.client_key.is_some_and(|k| !keys_out.contains(&k));
        let grant_new = r.grant_id.as_deref().is_some_and(|g| !grants_out.contains(g));
        // It signs out the key of a remembered device whose grant isn't out yet, or the grant of
        // one: kept for good
        let of_a_device = (key_new
            && r.client_key
                .and_then(|k| by_key.get(&k))
                .is_some_and(|gs| gs.iter().any(|g| !grants_out.contains(g))))
            || (grant_new && r.grant_id.as_deref().is_some_and(|g| grants.contains(g)));
        if of_a_device {
            local.seen.push(r.clone());
        } else if (key_new || grant_new) && local.unlisted.len() < MAX_LOCAL_REVOKED {
            local.unlisted.push(r.clone());
        } else {
            continue;
        }
        keys_out.extend(r.client_key);
        grants_out.extend(r.grant_id.clone());
        changed = true;
    }
    if changed {
        write_local_revoked(path, &local)?;
    }
    if full {
        return Err(std::io::Error::other(
            "it remembers as many devices as it can, so the device list isn't trusted until that is looked into",
        ));
    }
    Ok(local.all().cloned().collect())
}

/// Record a sign-out this node made, for good. An error means it wasn't recorded.
pub fn remember_made(path: &Path, r: &Revoked) -> std::io::Result<()> {
    let _l = revoked_file_lock();
    let mut local = read_local_revoked(path)?;
    if local.made.iter().any(|x| x.same_client(r)) {
        return Ok(());
    }
    if local.made.len() >= MAX_LOCAL_REVOKED {
        return Err(std::io::Error::other("too many sign-outs recorded on this node"));
    }
    local.made.push(r.clone());
    write_local_revoked(path, &local)
}

/// Replace the node's file of signed-out clients (written whole, then renamed into place).
fn write_local_revoked(path: &Path, list: &LocalRevoked) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let body = serde_json::to_vec_pretty(list).map_err(std::io::Error::other)?;
    let tmp = tmp_beside(path);
    write_private(&tmp, &body)?;
    std::fs::rename(&tmp, path)
}

/// `index.json` as bytes within [`spec::MAX_INDEX_BYTES`]: when too large, signed-out records
/// that name no listed entry go first (they change nobody's trust).
/// What this node remembers of the vault, so a homeserver that serves an older copy can't take it
/// back (VAULT.md v2): the highest epoch and revision seen per blob, which blobs it has seen a
/// signed copy of, and the highest sign-out-everywhere marker.
#[derive(Debug, Default, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
struct Marks {
    /// Per service: `[epoch, revision]` of the newest signed blob seen.
    #[serde(default)]
    blobs: std::collections::BTreeMap<String, (u64, u64)>,
    /// The services a signed blob was seen for: an unsigned one is never taken for those again.
    #[serde(default)]
    signed_seen: std::collections::BTreeSet<String>,
    /// Per service: the hash of the newest envelope this node read and verified (its writer was
    /// a trusted device then). Signing a device out rotates past it only a blob of its that was
    /// verified while it was listed and is unchanged since.
    #[serde(default)]
    verified: std::collections::BTreeMap<String, String>,
    /// The client keys (hex) seen in the device list with a signer proof that verified: an entry
    /// of theirs without its proof later is still a client that signs, not one from before v2
    /// (anyone who can write the list can drop a proof; only its owner can put one back).
    #[serde(default)]
    signing_seen: std::collections::BTreeSet<String>,
    /// The highest `signed_out_everywhere_at` seen in the device list.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    signed_out_everywhere_at: Option<u64>,
    /// New wipe observations are bound to the vault owner, even when a machine changes users.
    #[serde(default)]
    wipes_by_owner: std::collections::BTreeMap<String, u64>,
    /// Per vault owner: the blob marks (`blobs`, `signed_seen`, `verified`), so a copy of another
    /// identity signed in on this node is judged by what was seen of that identity's vault, not
    /// another's. The unscoped fields above are a node's marks from before: the first owner
    /// that notes a copy takes them as its own (they were that node's one identity's).
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    owners: std::collections::BTreeMap<String, OwnerMarks>,
}

/// One owner's blob marks ([`Marks::owners`]).
#[derive(Debug, Default, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
struct OwnerMarks {
    #[serde(default)]
    blobs: std::collections::BTreeMap<String, (u64, u64)>,
    #[serde(default)]
    signed_seen: std::collections::BTreeSet<String>,
    #[serde(default)]
    verified: std::collections::BTreeMap<String, String>,
}

impl Marks {
    /// `owner`'s blob marks: its own, else the unscoped ones no owner has taken yet.
    fn of(&self, owner: &str) -> OwnerMarks {
        self.owners.get(owner).cloned().unwrap_or_else(|| OwnerMarks {
            blobs: self.blobs.clone(),
            signed_seen: self.signed_seen.clone(),
            verified: self.verified.clone(),
        })
    }

    /// Unscoped marks from before go to `owner` when no owner has any yet ([`Vault::keep_marks`]).
    fn adopt_legacy(&mut self, owner: &str) {
        let legacy = !self.blobs.is_empty() || !self.signed_seen.is_empty() || !self.verified.is_empty();
        if legacy && self.owners.is_empty() {
            self.of_mut(owner);
        }
    }

    /// `owner`'s blob marks to change; the unscoped ones, when still there, go to it.
    fn of_mut(&mut self, owner: &str) -> &mut OwnerMarks {
        if !self.owners.contains_key(owner) {
            let taken = OwnerMarks {
                blobs: std::mem::take(&mut self.blobs),
                signed_seen: std::mem::take(&mut self.signed_seen),
                verified: std::mem::take(&mut self.verified),
            };
            self.owners.insert(owner.to_string(), taken);
        }
        self.owners.get_mut(owner).expect("inserted above")
    }
}

/// The hash of an envelope as this node read it (its serialised form), for the marks.
fn envelope_hash(env: &Envelope) -> String {
    blake3::hash(&serde_json::to_vec(env).unwrap_or_default())
        .to_hex()
        .to_string()
}

/// Why a copy is refused as stale when it is older than the newest this node has seen.
const OLDER_THAN_SEEN: &str = "it is older than one this node has seen";

fn marks_file_lock() -> std::sync::MutexGuard<'static, ()> {
    static L: std::sync::Mutex<()> = std::sync::Mutex::new(());
    L.lock().unwrap_or_else(|e| e.into_inner())
}

/// [`Vault::check_blob`] against one owner's marks.
fn check_blob_in(m: &OwnerMarks, service: &str, epoch: u64, revision: u64, signed: bool) -> Result<()> {
    if !signed && m.signed_seen.contains(service) {
        return Err(VaultStoreError::Stale {
            service: service.to_string(),
            why: "it isn't signed, and a signed copy was seen before",
        });
    }
    if m.blobs.get(service).is_some_and(|seen| (epoch, revision) < *seen) {
        return Err(VaultStoreError::Stale {
            service: service.to_string(),
            why: OLDER_THAN_SEEN,
        });
    }
    Ok(())
}

fn read_marks(path: &Path) -> std::io::Result<Marks> {
    match std::fs::read(path) {
        Ok(b) => {
            serde_json::from_slice(&b).map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Marks::default()),
        Err(e) => Err(e),
    }
}

/// Move a damaged `marks.json` aside (`marks.json.damaged-<unix s>`) so a node rotating its
/// vault key can start reading the vault again without losing evidence or clearing a healthy
/// record. Returns `Ok(None)` when the file is missing or valid JSON.
pub fn reset_damaged_marks(path: &Path) -> std::io::Result<Option<std::path::PathBuf>> {
    let _g = marks_file_lock();
    match read_marks(path) {
        Ok(_) => Ok(None),
        Err(e) if e.kind() == std::io::ErrorKind::InvalidData => {
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("marks.json");
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default();
            let mut aside = path.with_file_name(format!("{name}.damaged-{}", now.as_secs()));
            if aside.exists() {
                aside =
                    path.with_file_name(format!("{name}.damaged-{}-{}", now.as_secs(), now.subsec_nanos()));
            }
            std::fs::rename(path, &aside)?;
            Ok(Some(aside))
        }
        Err(e) => Err(e),
    }
}

fn write_marks(path: &Path, m: &Marks) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = tmp_beside(path);
    write_private(&tmp, &serde_json::to_vec(m).expect("marks serialise"))?;
    std::fs::rename(&tmp, path)?;
    #[cfg(unix)]
    if let Some(dir) = path.parent() {
        std::fs::File::open(dir)?.sync_all()?;
    }
    Ok(())
}

/// Change the marks at `path` with `f`, under the file lock; written only when they changed.
fn update_marks<T>(path: &Path, f: impl FnOnce(&mut Marks) -> T) -> std::io::Result<T> {
    let _g = marks_file_lock();
    let mut m = read_marks(path)?;
    let before = m.clone();
    let out = f(&mut m);
    if m != before {
        write_marks(path, &m)?;
    }
    Ok(out)
}

fn index_body(ix: &mut Index) -> Result<Vec<u8>> {
    let enc =
        |ix: &Index| serde_json::to_vec(ix).map_err(|_| VaultStoreError::from(VaultError::Format("index")));
    let mut body = enc(ix)?;
    if body.len() <= spec::MAX_INDEX_BYTES {
        return Ok(body);
    }
    let named: Vec<(ClientKey, Option<String>)> = ix
        .clients
        .iter()
        .map(|e| {
            (
                e.client_key,
                pubky::GrantClaims::decode(&e.proof.grant)
                    .ok()
                    .map(|c| c.jti.to_string()),
            )
        })
        .collect();
    ix.revoked
        .retain(|r| r.is_well_formed() && named.iter().any(|(k, g)| r.names(k, g.as_deref())));
    body = enc(ix)?;
    if body.len() > spec::MAX_INDEX_BYTES {
        return Err(VaultError::TooLarge.into());
    }
    Ok(body)
}

/// A blob opened by this node.
#[derive(Debug)]
pub struct Opened {
    /// The sign-in.
    pub sign_in: SignIn,
    /// The envelope's epoch.
    pub epoch: u64,
    /// Who it is wrapped to now.
    pub recipients: Vec<ClientKey>,
    /// The trusted device that signed it; `None` for a blob from before v2 (read only while
    /// this node has seen no signed copy of the service).
    pub signed_by: Option<ClientKey>,
    /// The hash of the envelope as read ([`Vault::reset_mark`] after a take by hand).
    pub envelope_hash: String,
    data_key: DataKey,
}

/// The vault of the session's owner, as this node (holding `secret`) sees it.
pub struct Vault<'a> {
    session: &'a PubkySession,
    owner: String,
    secret: &'a ClientSecret,
    /// Coordinate refreshes with the lease file even where locks work (tests of the fallback).
    lease_only: bool,
    /// The device kind this client signs into its proof (`node`, `desktop`, …).
    device: Option<&'static str>,
    /// This client's own record of signed-out clients (VAULT.md, "Revocation is remembered").
    revocations: Option<&'a Path>,
    /// This client's record of the newest copies it has seen ([`Marks`]).
    marks: Option<&'a Path>,
    still: Option<&'a (dyn Fn() -> bool + Sync)>,
}

impl<'a> Vault<'a> {
    pub fn new(session: &'a PubkySession, secret: &'a ClientSecret) -> Self {
        Self {
            session,
            owner: session.public_key().z32(),
            secret,
            lease_only: false,
            device: None,
            revocations: None,
            marks: None,
            still: None,
        }
    }

    /// Borrow this vault for an identity-owned operation. Compound helpers check again
    /// immediately before each mutation; lock/lease release and rollback remain unconditional.
    pub fn guarded<'b>(&'b self, still: &'b (dyn Fn() -> bool + Sync)) -> Vault<'b> {
        Vault {
            session: self.session,
            owner: self.owner.clone(),
            secret: self.secret,
            lease_only: self.lease_only,
            device: self.device,
            revocations: self.revocations,
            marks: self.marks,
            still: Some(still),
        }
    }

    fn current(&self) -> Result<()> {
        if self.still.is_some_and(|still| !still()) {
            Err(VaultStoreError::Replaced)
        } else {
            Ok(())
        }
    }

    /// Remember, in the file at `path`, the newest copy of each blob this node has seen and the
    /// highest sign-out-everywhere marker: a copy the homeserver serves that is older than that
    /// is refused as stale ([`VaultStoreError::Stale`]). Every real client sets this.
    ///
    /// A node's marks from before they were kept per owner go to this vault's owner here, the
    /// first time a vault is opened with them: that is the identity signed in when the node was
    /// updated, whose marks they were (not whichever identity happens to write one first).
    pub fn keep_marks(mut self, path: &'a Path) -> Self {
        if let Err(e) = update_marks(path, |m| m.adopt_legacy(&self.owner)) {
            tracing::warn!("vault: local mark record could not be read: {e}");
        }
        self.marks = Some(path);
        self
    }

    /// This node's signing key (derived from its vault key: nothing else to keep).
    pub fn signing_key(&self) -> SigningKey {
        SigningKey::derive(self.secret)
    }

    /// Whether this node has seen a signed copy of `service`: an unsigned one is then never
    /// taken for it again.
    pub fn seen_signed(&self, service: &str) -> Result<bool> {
        match self.marks {
            Some(p) => Ok(read_marks(p)?.of(&self.owner).signed_seen.contains(service)),
            None => Ok(false),
        }
    }

    /// A signed copy of `service` at `epoch`/`revision` was read or written: the newest seen.
    /// `verified`: the envelope read, whose writer was a trusted device at the time.
    fn note_blob(&self, service: &str, epoch: u64, revision: u64, verified: Option<&Envelope>) -> Result<()> {
        if let Some(p) = self.marks {
            update_marks(p, |m| {
                let m = m.of_mut(&self.owner);
                let e = m.blobs.entry(service.to_string()).or_insert((0, 0));
                if (epoch, revision) > *e {
                    *e = (epoch, revision);
                }
                m.signed_seen.insert(service.to_string());
                if let Some(env) = verified {
                    m.verified.insert(service.to_string(), envelope_hash(env));
                }
            })?;
        }
        Ok(())
    }

    /// The hash of the newest envelope of `service` this node read and verified, if any.
    fn verified_hash(&self, service: &str) -> Result<Option<String>> {
        match self.marks {
            Some(p) => Ok(read_marks(p)?.of(&self.owner).verified.get(service).cloned()),
            None => Ok(None),
        }
    }

    /// Note which of `trusted` sign (their proof verified now); the keys ever seen signing,
    /// these included.
    fn note_signing(&self, trusted: &[TrustedClient]) -> Result<std::collections::BTreeSet<String>> {
        let now: Vec<String> = trusted
            .iter()
            .filter(|t| t.sign_key.is_some())
            .map(|t| t.client_key.to_hex())
            .collect();
        match self.marks {
            Some(p) => update_marks(p, |m| {
                m.signing_seen.extend(now);
                m.signing_seen.clone()
            })
            .map_err(Into::into),
            None => Ok(now.into_iter().collect()),
        }
    }

    /// The newest copy of `service` seen (`[epoch, revision]`), if any.
    fn mark_of(&self, service: &str) -> Result<Option<(u64, u64)>> {
        match self.marks {
            Some(p) => Ok(read_marks(p)?.of(&self.owner).blobs.get(service).copied()),
            None => Ok(None),
        }
    }

    /// The person took the vault's copy by hand ([`Vault::read_past_mark`]) and it went through:
    /// that copy is the newest seen from now on, whatever was seen before.
    pub fn reset_mark(&self, service: &str, epoch: u64, revision: u64, envelope_hash: &str) -> Result<()> {
        if let Some(p) = self.marks {
            update_marks(p, |m| {
                let m = m.of_mut(&self.owner);
                m.blobs.insert(service.to_string(), (epoch, revision));
                m.signed_seen.insert(service.to_string());
                m.verified.insert(service.to_string(), envelope_hash.to_string());
            })?;
        }
        Ok(())
    }

    /// Refuse a copy older than the newest seen, or an unsigned one where a signed one was seen.
    fn check_blob(&self, service: &str, epoch: u64, revision: u64, signed: bool) -> Result<()> {
        match self.marks {
            Some(p) => check_blob_in(&read_marks(p)?.of(&self.owner), service, epoch, revision, signed),
            None => Ok(()),
        }
    }

    /// When the person last signed out everywhere: the device list's marker, or the higher one
    /// this node remembers (a list the homeserver serves from before a sign-out everywhere
    /// doesn't undo it). A marker later than now (beyond [`MARKER_SKEW`]) is no sign-out that
    /// happened: it is neither used nor remembered. The blobs' newest copies stay remembered
    /// across a new marker (a copy from before it, put back, is still older).
    pub fn marker(&self, ix: &Index) -> Result<Option<u64>> {
        let latest = now().saturating_add(MARKER_SKEW);
        let possible = |t: Option<u64>| t.filter(|t| *t <= latest);
        let served = possible(Self::signed_out_everywhere_at(ix));
        let Some(p) = self.marks else {
            return Ok(served);
        };
        update_marks(p, |m| {
            // Keep the legacy unscoped floor for existing installations; never add a new
            // owner's observation to it. New clears cannot sign another owner out locally.
            let kept = possible(m.wipes_by_owner.get(&self.owner).copied())
                .max(possible(m.signed_out_everywhere_at));
            m.signed_out_everywhere_at = possible(m.signed_out_everywhere_at);
            if let Some(at) = kept.max(served) {
                m.wipes_by_owner.insert(self.owner.clone(), at);
            } else {
                m.wipes_by_owner.remove(&self.owner);
            }
            kept.max(served)
        })
        .map_err(Into::into)
    }

    /// The sign-out everywhere this node remembers for this owner (as [`Vault::marker`] keeps it),
    /// without reading the device list.
    pub fn remembered_marker(&self) -> Result<Option<u64>> {
        let Some(p) = self.marks else {
            return Ok(None);
        };
        let m = read_marks(p)?;
        Ok(m.wipes_by_owner
            .get(&self.owner)
            .copied()
            .max(m.signed_out_everywhere_at))
    }

    /// Remember every signed-out client in the file at `path`, and keep trusting none of them
    /// even when a later `index.json` no longer lists them. Every real client sets this: the
    /// device list is writable by the clients it lists, the signed-out ones too.
    pub fn remember_revocations(mut self, path: &'a Path) -> Self {
        self.revocations = Some(path);
        self
    }

    /// This client's grant id, when its session is a grant.
    async fn my_grant(&self) -> Option<String> {
        match self.session.as_grant() {
            Some(g) => Some(g.grant_id().await.to_string()),
            None => None,
        }
    }

    /// Record the records of `revoked` that sign out a device seen in the list (`listed`: the
    /// listed entries whose proof verified, or one seen before) in this client's own list (not
    /// those naming this client), and return every record that list holds ([`remember_revoked`]).
    pub async fn remember(&self, revoked: &[Revoked], listed: &[Seen]) -> Result<Vec<Revoked>> {
        let Some(path) = self.revocations else {
            return Ok(Vec::new());
        };
        let me = self.client_key();
        let mine = self.my_grant().await;
        Ok(remember_revoked(path, revoked, listed, &me, mine.as_deref())?)
    }

    /// Record a sign-out this client made, for good (nothing to do without a local record).
    pub fn remember_made(&self, r: &Revoked) -> Result<()> {
        match self.revocations {
            Some(path) => Ok(remember_made(path, r)?),
            None => Ok(()),
        }
    }

    /// Coordinate refreshes with the lease file only, as on a homeserver without locks (tests).
    pub fn lease_only(mut self) -> Self {
        self.lease_only = true;
        self
    }

    /// The kind of device this client is, signed into its proof: `node`, `desktop`, `android`,
    /// `ios`, `browser`.
    pub fn device(mut self, kind: &'static str) -> Self {
        self.device = Some(kind);
        self
    }

    /// The owner's z32 key (bound into every envelope).
    pub fn owner(&self) -> &str {
        &self.owner
    }

    /// This node's X25519 public key.
    pub fn client_key(&self) -> ClientKey {
        self.secret.public()
    }

    /// A vault file's bytes, `None` when there is none; refused unread past `max` bytes.
    pub(crate) async fn read_bytes(&self, path: &str, max: usize) -> Result<Option<Vec<u8>>> {
        let mut resp = match self.session.storage().get(path).await {
            Ok(r) => r,
            Err(e) if is_not_found(&e) => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        if resp.content_length().is_some_and(|n| n as usize > max) {
            return Err(VaultError::TooLarge.into());
        }
        let mut out = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| HomeserverError::Transport(e.to_string()))?
        {
            if out.len() + chunk.len() > max {
                return Err(VaultError::TooLarge.into());
            }
            out.extend_from_slice(&chunk);
        }
        Ok(Some(out))
    }

    /// A vault file read and parsed, `None` when there is none; see [`read_whole`].
    async fn read_parsed<T>(
        &self,
        path: &str,
        max: usize,
        parse: fn(&[u8]) -> std::result::Result<T, VaultError>,
    ) -> Result<Option<T>> {
        read_whole(|| self.read_bytes(path, max), parse).await
    }

    fn blob_path(service: &str) -> Result<String> {
        spec::blob_path(service).ok_or_else(|| VaultStoreError::BadService(service.to_string()))
    }

    /// The envelope of a service's sign-in, as stored.
    pub async fn envelope(&self, service: &str) -> Result<Option<Envelope>> {
        let path = Self::blob_path(service)?;
        self.read_parsed(&path, spec::MAX_BLOB_BYTES, Envelope::parse)
            .await
    }

    /// A service's sign-in, decrypted; `None` when there is none.
    /// [`VaultError::NotARecipient`] when this node isn't (yet) one of its clients.
    /// [`VaultStoreError::NotADevice`] when it carries a signature that isn't a trusted device's,
    /// or none while every trusted device signs (no client from before v2 is left to write it),
    /// [`VaultStoreError::Stale`] when it is older than a copy this node has seen.
    pub async fn read(&self, service: &str) -> Result<Option<Opened>> {
        let Some(env) = self.envelope(service).await? else {
            return Ok(None);
        };
        self.open_env(service, &env).await.map(Some)
    }

    /// [`Vault::read`] for the person taking the vault's copy by hand: a copy older than the
    /// newest this node has seen is opened all the same, for this read only. Nothing is noted:
    /// the node's record changes only once the take has gone through ([`Vault::reset_mark`]), so
    /// a take refused or failed, or a crash on the way, leaves the older copy refused as before.
    pub async fn read_past_mark(&self, service: &str) -> Result<Option<Opened>> {
        let Some(env) = self.envelope(service).await? else {
            return Ok(None);
        };
        self.open_env_with(service, &env, true).await.map(Some)
    }

    /// [`Vault::read`] of an envelope already fetched: a caller that goes on to write `env` again
    /// checks the very bytes it writes, never a second copy the homeserver served.
    async fn open_env(&self, service: &str, env: &Envelope) -> Result<Opened> {
        self.open_env_with(service, env, false).await
    }

    /// `past_mark`: a copy older than the newest seen is opened too, and nothing is noted.
    async fn open_env_with(&self, service: &str, env: &Envelope, past_mark: bool) -> Result<Opened> {
        let path = Self::blob_path(service)?;
        let (data_key, sign_in) = spec::open_sign_in(&self.owner, &path, env, self.secret)?;
        let signed_by = match &env.writer {
            Some(w) => {
                let ix = self.index().await?;
                let trusted = self.trusted(&ix);
                // The note is for later reads; a record that can't be written doesn't stop this one
                if let Err(e) = self.note_signing(&trusted) {
                    tracing::warn!(service, "vault: the signing devices weren't noted: {e}");
                }
                let signed = trusted
                    .iter()
                    .find(|t| t.client_key == w.client_key)
                    .and_then(|t| t.sign_key.as_ref())
                    .is_some_and(|k| spec::writer_signed(&self.owner, &path, env, k));
                if !signed {
                    return Err(VaultStoreError::NotADevice(service.to_string()));
                }
                Some(w.client_key)
            }
            None => None,
        };
        match self.check_blob(service, env.epoch, sign_in.revision, signed_by.is_some()) {
            // Older than the newest seen: let through for a take by hand only
            Err(VaultStoreError::Stale { why, .. }) if past_mark && why == OLDER_THAN_SEEN => {}
            other => other?,
        }
        if signed_by.is_none() {
            // Unsigned is the migration window only: while some trusted device signs nothing.
            // One this node has seen sign counts as signing when its proof is missing now
            let ix = self.index().await?;
            let trusted = self.trusted(&ix);
            // Without the record, only the devices signing right now count
            let seen = self.note_signing(&trusted).unwrap_or_else(|e| {
                tracing::warn!(service, "vault: the signing devices weren't noted: {e}");
                trusted
                    .iter()
                    .filter(|t| t.sign_key.is_some())
                    .map(|t| t.client_key.to_hex())
                    .collect()
            });
            if !trusted.is_empty()
                && trusted
                    .iter()
                    .all(|t| t.sign_key.is_some() || seen.contains(&t.client_key.to_hex()))
            {
                return Err(VaultStoreError::NotADevice(service.to_string()));
            }
        }
        if signed_by.is_some() && !past_mark {
            self.note_blob(service, env.epoch, sign_in.revision, Some(env))?;
        }
        Ok(Opened {
            sign_in,
            epoch: env.epoch,
            recipients: env.recipients.iter().map(|r| r.client_key).collect(),
            signed_by,
            envelope_hash: envelope_hash(env),
            data_key,
        })
    }

    /// Write a service's sign-in, wrapped to this node and to `others`. Returns its revision.
    ///
    /// - A new sign-in starts with a new data key, at an epoch above the newest copy seen and no
    ///   lower than the current Unix time.
    /// - Rewriting one this node can open keeps its data key and epoch while nobody is dropped.
    ///   When a current recipient is missing from the new set, the key rotates (epoch + 1), so a
    ///   dropped client can't read what is written from now on.
    /// - One this node can't open is not overwritten ([`VaultStoreError::NotOurs`]): that would
    ///   lose a sign-in made elsewhere.
    pub async fn write(&self, service: &str, sign_in: &SignIn, others: &[ClientKey]) -> Result<u64> {
        let path = Self::blob_path(service)?;
        let held = self.lock(&path).await?;
        let r = self
            .write_held(&held, service, &path, sign_in, others, false)
            .await;
        self.unlock(held).await;
        r
    }

    /// [`Vault::write`] under a lock already held on `path`. With `must_exist`, a sign-in that
    /// is gone (removed meanwhile) isn't made again.
    async fn write_held(
        &self,
        held: &Locked,
        service: &str,
        path: &str,
        sign_in: &SignIn,
        others: &[ClientKey],
        must_exist: bool,
    ) -> Result<u64> {
        let me = self.client_key();
        let mut recipients = vec![me];
        // Read under the blob's lock: a device signed out meanwhile is in the index already, so
        // it is dropped here (and the key rotates past it) whatever list the caller had. A list
        // that can't be read doesn't stop the write: this node's own record still applies
        let mut out: Vec<ClientKey> = self
            .remember(&[], &[])
            .await?
            .iter()
            .filter_map(|r| r.client_key)
            .collect();
        match self.index().await {
            Ok(ix) => out.extend(revoked_keys(&ix)),
            Err(e) => tracing::warn!(
                service,
                "vault: the device list can't be read, writing by this node's record: {e}"
            ),
        }
        for k in others {
            if !recipients.contains(k) && !out.contains(k) {
                recipients.push(*k);
            }
        }
        // A blob nobody trusted signed (a device signed out since, a writer that isn't a
        // device of the person's), or one older than a copy this node has seen (put back after
        // a newer one), is written over, past it: a new key, the next epoch, and a revision
        // above its own, so what it holds is never taken and never comes back as newer
        let mut past_untrusted: Option<(u64, u64)> = None;
        let existing = match self.read(service).await {
            Ok(o) => o,
            Err(VaultStoreError::Vault(VaultError::NotARecipient)) => {
                return Err(VaultStoreError::NotOurs(service.to_string()))
            }
            Err(VaultStoreError::NotADevice(_) | VaultStoreError::Stale { .. }) => {
                let env = self.envelope(service).await?;
                past_untrusted = Some(env.as_ref().map_or((0, 0), |env| {
                    let revision = spec::open_sign_in(&self.owner, path, env, self.secret)
                        .map_or(0, |(_, s)| s.revision);
                    (env.epoch, revision)
                }));
                None
            }
            Err(e) => return Err(e),
        };
        if must_exist && existing.is_none() && past_untrusted.is_none() {
            return Err(VaultError::Format("the sign-in was removed meanwhile").into());
        }
        // A blob written where there is none, or past one nobody trusted wrote, starts above the
        // newest copy this node has seen (kept when a blob is gone, so an older one put back
        // stays older) and at the current time at least (above what another node saw and this
        // one missed)
        let floor = {
            let (e, r) = self.mark_of(service)?.unwrap_or((0, 0));
            (e.saturating_add(1).max(now()), r.saturating_add(1))
        };
        // Never past the last epoch or revision (a copy put there by a stranger, or a write over
        // one): refused, not wrapped around to 0, which every reader would take as older
        let next = |n: u64| {
            n.checked_add(1).ok_or_else(|| {
                VaultStoreError::from(VaultError::Format(
                    "the vault's copy is at the last epoch or revision",
                ))
            })
        };
        let (data_key, epoch, revision) = match (&existing, past_untrusted) {
            (None, Some((epoch, revision))) => (
                DataKey::generate(),
                next(epoch)?.max(floor.0),
                next(revision)?.max(floor.1),
            ),
            (None, None) => (DataKey::generate(), floor.0, floor.1),
            (Some(o), _) => {
                let dropped = o.recipients.iter().any(|k| !recipients.contains(k));
                let revision = next(o.sign_in.revision)?;
                if dropped {
                    (DataKey::generate(), next(o.epoch)?, revision)
                } else {
                    (o.data_key.clone(), o.epoch, revision)
                }
            }
        };
        let mut s = sign_in.clone();
        s.service = service.to_string();
        s.revision = revision;
        if s.created_by.is_none() {
            s.created_by = Some(existing.as_ref().and_then(|o| o.sign_in.created_by).unwrap_or(me));
        }
        let plain =
            zeroize::Zeroizing::new(serde_json::to_vec(&s).map_err(|_| VaultError::Format("sign-in"))?);
        let mut env = spec::seal(&self.owner, path, epoch, &data_key, &plain, &recipients)?;
        spec::sign_envelope(&self.owner, path, &mut env, me, &self.signing_key())?;
        let body = serde_json::to_vec(&env).map_err(|_| VaultError::Format("envelope"))?;
        self.put_locked(held, path, body).await?;
        // The node's own copy is the newest verified one: a device's older envelope replayed
        // over it is never taken for the one verified before (`rotate_past`)
        self.note_blob(service, epoch, revision, Some(&env))?;
        Ok(revision)
    }

    /// Sign a blob from before v2 as this node, under its lock, when it still holds what `ok`
    /// accepts (the caller's own copy: the node vouches only for what it holds itself). The
    /// content is written again (revision + 1), signed. Returns whether it was.
    pub async fn resign_if(&self, service: &str, ok: &(dyn Fn(&SignIn) -> bool + Sync)) -> Result<bool> {
        let path = Self::blob_path(service)?;
        let held = self.lock(&path).await?;
        let r = async {
            let Some(env) = self.envelope(service).await? else {
                return Ok(false);
            };
            if env.writer.is_some() {
                return Ok(false);
            }
            let (_, sign_in) = spec::open_sign_in(&self.owner, &path, &env, self.secret)?;
            if !ok(&sign_in) {
                return Ok(false);
            }
            let me = self.client_key();
            let others: Vec<ClientKey> = env
                .recipients
                .iter()
                .map(|r| r.client_key)
                .filter(|k| *k != me)
                .collect();
            self.write_held(&held, service, &path, &sign_in, &others, true)
                .await?;
            Ok::<bool, VaultStoreError>(true)
        }
        .await;
        self.unlock(held).await;
        r
    }

    /// Remove a service's sign-in from the vault (nothing to do when there is none).
    pub async fn delete(&self, service: &str) -> Result<()> {
        let path = Self::blob_path(service)?;
        match self.session.storage().delete(path.as_str()).await {
            Ok(_) => Ok(()),
            Err(e) if is_not_found(&e) => Ok(()),
            Err(e) => Err(e.into()),
        }
    }

    /// The services with a sign-in in the vault.
    pub async fn services(&self) -> Result<Vec<String>> {
        let storage = self.session.storage();
        let mut out = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let mut b = storage
                .list(spec::VAULT_DIR)?
                .limit(crate::homeserver::LIST_LIMIT)
                .shallow(true);
            if let Some(c) = &cursor {
                b = b.cursor(c);
            }
            let page = match b.send().await {
                Ok(p) => p,
                Err(e) if is_not_found(&e) => break,
                Err(e) => return Err(e.into()),
            };
            let n = page.len();
            cursor = page.last().map(|e| e.to_pubky_url());
            for e in page {
                let path = e.path.to_string();
                let name = path.rsplit('/').next().unwrap_or_default();
                if let Some(service) = name.strip_suffix(".json") {
                    if spec::is_service_id(service) {
                        out.push(service.to_string());
                    }
                }
            }
            if n < crate::homeserver::LIST_LIMIT as usize {
                break;
            }
        }
        out.sort();
        out.dedup();
        Ok(out)
    }
}

/// The keys the device list says were signed out: listed in `revoked` by key, or entries whose
/// grant id is there.
fn revoked_keys(ix: &Index) -> Vec<ClientKey> {
    let mut out: Vec<ClientKey> = ix.revoked.iter().filter_map(|r| r.client_key).collect();
    for e in &ix.clients {
        let jti = pubky::GrantClaims::decode(&e.proof.grant)
            .ok()
            .map(|c| c.jti.to_string());
        if ix.is_revoked(&e.client_key, jti.as_deref()) && !out.contains(&e.client_key) {
            out.push(e.client_key);
        }
    }
    out
}

/// How long a write lock is asked for (the homeserver caps it at 60 s).
const LOCK_FOR: Duration = Duration::from_secs(spec::LOCK_SECONDS);
/// Tries at a locked path before giving up (with a growing pause, about 2 s in all).
const LOCK_TRIES: u32 = 8;
/// `last_used_at` is written at most this often.
const TOUCH_EVERY_SECONDS: u64 = 24 * 3600;

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

fn status(e: &pubky::Error) -> Option<reqwest::StatusCode> {
    match e {
        pubky::Error::Request(pubky::errors::RequestError::Server { status, .. }) => Some(*status),
        _ => None,
    }
}

/// A write lock on one vault file, or none where the homeserver has no locks (405).
pub(crate) struct Locked {
    lock: Option<pubky::StorageLock>,
}

/// A trusted device-list entry: verified proof, owner's grant, not signed out.
#[derive(Debug, Clone)]
pub struct TrustedClient {
    pub client_key: ClientKey,
    pub name: String,
    pub last_used_at: u64,
    /// The grant's id (`jti`), what "Sign out this device" records.
    pub grant_id: String,
    /// The key its blobs are signed with, when its signer proof verifies (a v2 client).
    pub sign_key: Option<SignKey>,
}

struct Checked {
    problem: Option<String>,
    grant_id: Option<String>,
    device: Option<String>,
    grant_expires_at: Option<u64>,
    /// Its signing key, when its signer proof verifies (under the same grant rules).
    sign_key: Option<SignKey>,
}

/// An entry of the device list, as Settings shows it.
#[derive(Debug, Clone, serde::Serialize)]
pub struct Device {
    pub client_key: String,
    /// The signed name (a trusted entry's name equals the one in its proof).
    pub name: String,
    /// The signed device kind: `node`, `desktop`, `android`, `ios`, `browser`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
    /// When its Ring grant expires (Unix seconds): past it, the device needs approving again.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grant_expires_at: Option<u64>,
    pub authorised_at: u64,
    pub last_used_at: u64,
    /// Its proof checks out (and it isn't signed out).
    pub trusted: bool,
    /// Why not, when it isn't.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
    /// This node.
    pub this_node: bool,
    /// It signs what it writes (its signer proof verifies); a device from before v2 doesn't,
    /// and what it writes is taken only while no signed copy was seen.
    pub signs: bool,
}

impl Vault<'_> {
    /// Take the write lock on `path`: waits a little at a locked path, then [`VaultStoreError::Busy`].
    /// A homeserver without locks answers 405: then `Locked` holds none and writes go unlocked.
    pub(crate) async fn lock(&self, path: &str) -> Result<Locked> {
        let storage = self.session.storage();
        for attempt in 1..=LOCK_TRIES {
            self.current()?;
            match storage.lock(path, LOCK_FOR).await {
                Ok(l) => return Ok(Locked { lock: Some(l) }),
                Err(e) if status(&e) == Some(reqwest::StatusCode::METHOD_NOT_ALLOWED) => {
                    return Ok(Locked { lock: None })
                }
                Err(e) if status(&e) == Some(reqwest::StatusCode::LOCKED) => {
                    tokio::time::sleep(Duration::from_millis(50 * u64::from(attempt))).await;
                }
                Err(e) => return Err(e.into()),
            }
        }
        Err(VaultStoreError::Busy(path.to_string()))
    }

    /// Write under a lock taken with [`Vault::lock`].
    pub(crate) async fn put_locked(&self, held: &Locked, path: &str, body: Vec<u8>) -> Result<()> {
        self.current()?;
        let storage = self.session.storage();
        match &held.lock {
            Some(l) => storage.put_locked(l, body).await?,
            None => storage.put(path, body).await?,
        };
        Ok(())
    }

    /// Release a lock (an expired one is fine: it lapses by itself).
    pub(crate) async fn unlock(&self, held: Locked) {
        if let Some(l) = held.lock {
            let _ = self.session.storage().unlock(&l).await;
        }
    }

    /// The device list (an empty one when there is none yet), with the signed-out clients this
    /// node remembers that name a listed entry added to `revoked`, so writing it back puts a
    /// dropped record back.
    pub async fn index(&self) -> Result<Index> {
        let mut ix = self
            .read_parsed(spec::INDEX_PATH, spec::MAX_INDEX_BYTES, Index::parse)
            .await?
            .unwrap_or_default();
        // The listed devices whose proof verifies (signed out or not): a record that signs one of
        // them out is remembered, and so is the device, for a sign-out that comes after it left
        let listed: Vec<Seen> = ix
            .clients
            .iter()
            .filter_map(|e| {
                self.proven(e).map(|grant_id| Seen {
                    client_key: e.client_key,
                    grant_id,
                })
            })
            .collect();
        let local = self.remember(&ix.revoked, &listed).await?;
        // Only the remembered records that name a listed entry change anyone's trust, so only
        // those go back into the list (and it stays small)
        let named: Vec<(ClientKey, Option<String>)> = ix
            .clients
            .iter()
            .map(|e| {
                (
                    e.client_key,
                    pubky::GrantClaims::decode(&e.proof.grant)
                        .ok()
                        .map(|c| c.jti.to_string()),
                )
            })
            .collect();
        let back: Vec<&Revoked> = local
            .iter()
            .filter(|r| named.iter().any(|(k, g)| r.names(k, g.as_deref())))
            .collect();
        ix.add_revoked(back);
        Ok(ix)
    }

    /// An entry's grant id when its proof verifies as one of the owner's vault clients, whether
    /// or not it was signed out.
    fn proven(&self, e: &ClientEntry) -> Option<String> {
        let creds = pubky::custom_pop::CustomPop {
            grant: e.proof.grant.clone(),
            pop: e.proof.pop.clone(),
        };
        let v = pubky::custom_pop::verify_custom_grant_pop(
            &creds,
            pubky::custom_pop::DEFAULT_CUSTOM_POP_CLOCK_SKEW,
        )
        .ok()?;
        let caps: Vec<String> = v.grant_claims().caps.iter().map(|c| c.to_string()).collect();
        spec::client_entry_problem(e, &self.owner, &v.identity().z32(), &caps, v.data())
            .is_none()
            .then(|| v.grant_claims().jti.to_string())
    }

    /// Why an entry isn't trusted (`None` = trusted), with its grant id when the proof verified.
    fn check(&self, ix: &Index, e: &ClientEntry) -> (Option<String>, Option<String>) {
        let c = self.checked(ix, e);
        (c.problem, c.grant_id)
    }

    /// An entry's proof checked: why it isn't trusted (`None` = trusted), its grant id, its signed
    /// device kind, and when its grant expires (readable even when it has).
    fn checked(&self, ix: &Index, e: &ClientEntry) -> Checked {
        let grant_expires_at = pubky::GrantClaims::decode(&e.proof.grant).ok().map(|c| c.exp);
        let creds = pubky::custom_pop::CustomPop {
            grant: e.proof.grant.clone(),
            pop: e.proof.pop.clone(),
        };
        let v = match pubky::custom_pop::verify_custom_grant_pop(
            &creds,
            pubky::custom_pop::DEFAULT_CUSTOM_POP_CLOCK_SKEW,
        ) {
            Ok(v) => v,
            Err(err) => {
                return Checked {
                    problem: Some(err.to_string()),
                    grant_id: None,
                    device: None,
                    grant_expires_at,
                    sign_key: None,
                }
            }
        };
        let caps: Vec<String> = v.grant_claims().caps.iter().map(|c| c.to_string()).collect();
        let jti = v.grant_claims().jti.to_string();
        let device = v
            .data()
            .get("device")
            .and_then(serde_json::Value::as_str)
            .map(str::to_string);
        let problem = spec::client_entry_problem(e, &self.owner, &v.identity().z32(), &caps, v.data())
            .map(str::to_string)
            .or_else(|| {
                ix.is_revoked(&e.client_key, Some(&jti))
                    .then(|| "signed out".to_string())
            });
        // The signer proof: the same grant rules, and its data names this entry's key
        let sign_key = e.signer.as_ref().and_then(|p| {
            let creds = pubky::custom_pop::CustomPop {
                grant: p.grant.clone(),
                pop: p.pop.clone(),
            };
            let v = pubky::custom_pop::verify_custom_grant_pop(
                &creds,
                pubky::custom_pop::DEFAULT_CUSTOM_POP_CLOCK_SKEW,
            )
            .ok()?;
            let caps: Vec<String> = v.grant_claims().caps.iter().map(|c| c.to_string()).collect();
            spec::signer_of_entry(e, &self.owner, &v.identity().z32(), &caps, v.data()).ok()
        });
        Checked {
            problem,
            grant_id: Some(jti),
            device,
            grant_expires_at,
            sign_key,
        }
    }

    /// The device list's entries that may open the vault: their proofs verify with the pubky SDK,
    /// the grant is the owner's and names the vault itself, and they weren't signed out.
    pub fn trusted(&self, ix: &Index) -> Vec<TrustedClient> {
        ix.clients
            .iter()
            .filter_map(|e| {
                let c = self.checked(ix, e);
                match (c.problem, c.grant_id) {
                    (None, Some(jti)) => Some(TrustedClient {
                        client_key: e.client_key,
                        name: e.name.clone(),
                        last_used_at: e.last_used_at,
                        grant_id: jti,
                        sign_key: c.sign_key,
                    }),
                    _ => None,
                }
            })
            .collect()
    }

    /// The device list for Settings: every entry, trusted or not, and why not.
    pub async fn devices(&self) -> Result<Vec<Device>> {
        let ix = self.index().await?;
        let me = self.client_key();
        Ok(ix
            .clients
            .iter()
            .map(|e| {
                let c = self.checked(&ix, e);
                let problem = c.problem;
                let signs = c.sign_key.is_some();
                Device {
                    client_key: e.client_key.to_hex(),
                    name: e.name.clone(),
                    device: c.device,
                    grant_expires_at: c.grant_expires_at,
                    authorised_at: e.authorised_at,
                    last_used_at: e.last_used_at,
                    trusted: problem.is_none(),
                    problem,
                    this_node: e.client_key == me,
                    signs,
                }
            })
            .collect())
    }

    /// Put this node in the device list as `name`, with a fresh proof of its key (made with the
    /// session's grant: Ring's approval binds it to the person). Refused when it was signed out.
    pub async fn register(&self, name: &str) -> Result<()> {
        let grant = self.session.as_grant().ok_or(VaultStoreError::NoGrant)?;
        // Other devices trust only a grant that names the vault itself
        let caps = crate::homeserver::session_capabilities(self.session);
        if !caps.iter().any(|c| spec::covers_vault(c)) {
            return Err(VaultStoreError::NeedsVaultGrant);
        }
        let me = self.client_key();
        let mut proof_data = ClientProofData::new(me, name);
        if let Some(kind) = self.device {
            proof_data = proof_data.device(kind);
        }
        let data = serde_json::to_value(proof_data).map_err(|_| VaultError::Format("proof data"))?;
        let pop = grant
            .create_custom_pop(data)
            .await
            .map_err(|_| VaultStoreError::NoGrant)?;
        // The signer proof: this node's signing key, bound to its client key by the same grant
        let signer_data = serde_json::to_value(SignerProofData::new(me, self.signing_key().public()))
            .map_err(|_| VaultError::Format("signer proof data"))?;
        let signer_pop = grant
            .create_custom_pop(signer_data)
            .await
            .map_err(|_| VaultStoreError::NoGrant)?;
        // Other devices check the caps in the grant, so check those too
        let grant_caps = pubky::GrantClaims::decode(&pop.grant)
            .map(|c| c.caps.iter().map(|c| c.to_string()).collect::<Vec<_>>())
            .unwrap_or_default();
        if !grant_caps.iter().any(|c| spec::covers_vault(c)) {
            return Err(VaultStoreError::NeedsVaultGrant);
        }
        let held = self.lock(spec::INDEX_PATH).await?;
        let r = async {
            let mut ix = self.index().await?;
            let entry_jti = pubky::GrantClaims::decode(&pop.grant)
                .ok()
                .map(|c| c.jti.to_string());
            if ix.is_revoked(&me, entry_jti.as_deref()) {
                return Err(VaultStoreError::Revoked);
            }
            let t = now();
            let proof = Proof {
                grant: pop.grant.clone(),
                pop: pop.pop.clone(),
            };
            let signer = Some(Proof {
                grant: signer_pop.grant.clone(),
                pop: signer_pop.pop.clone(),
            });
            match ix.clients.iter_mut().find(|e| e.client_key == me) {
                Some(e) => {
                    e.name = name.to_string();
                    e.last_used_at = t;
                    e.proof = proof;
                    e.signer = signer;
                }
                None => {
                    if ix.clients.len() >= spec::MAX_CLIENTS {
                        // Make room by dropping entries nobody trusts (junk, expired, signed out)
                        let keep: Vec<bool> = ix
                            .clients
                            .iter()
                            .map(|e| self.check(&ix, e).0.is_none())
                            .collect();
                        let mut k = keep.into_iter();
                        ix.clients.retain(|_| k.next().unwrap_or(true));
                    }
                    if ix.clients.len() >= spec::MAX_CLIENTS {
                        return Err(VaultError::TooLarge.into());
                    }
                    ix.clients.push(ClientEntry {
                        client_key: me,
                        name: name.to_string(),
                        authorised_at: t,
                        last_used_at: t,
                        proof,
                        signer,
                        extra: Default::default(),
                    })
                }
            }
            let body = index_body(&mut ix)?;
            self.put_locked(&held, spec::INDEX_PATH, body).await
        }
        .await;
        self.unlock(held).await;
        r
    }

    /// Register when this node isn't listed (or its proof no longer verifies), or once a day to
    /// keep `last_used_at` current.
    pub async fn touch(&self, name: &str) -> Result<()> {
        let ix = self.index().await?;
        let me = self.client_key();
        let fresh = ix.clients.iter().find(|e| e.client_key == me).is_some_and(|e| {
            let c = self.checked(&ix, e);
            now().saturating_sub(e.last_used_at) < TOUCH_EVERY_SECONDS
                && c.problem.is_none()
                && c.sign_key.is_some()
        });
        if fresh {
            return Ok(());
        }
        self.register(name).await
    }

    /// Write a sign-in for every trusted device (and this node).
    ///
    /// Who is trusted is read under the blob's lock: a device signed out meanwhile is in the
    /// index before its sign-out takes any blob lock, so it is never wrapped to again.
    pub async fn write_shared(&self, service: &str, sign_in: &SignIn) -> Result<u64> {
        self.write_shared_if(service, sign_in, None, &|_| true)
            .await?
            .ok_or_else(|| VaultError::Format("not written").into())
    }

    /// [`Vault::write_shared`] only while `ok` accepts what is there (`None`: nothing), and,
    /// with `marker`, while the device list's `signed_out_everywhere_at` is still that one, both
    /// checked under the lock: a decision made from an earlier read isn't written over a change
    /// made meanwhile, or into a vault the person has just signed out of. `None` when it wasn't
    /// written.
    pub async fn write_shared_if(
        &self,
        service: &str,
        sign_in: &SignIn,
        marker: Option<Option<u64>>,
        ok: &(dyn Fn(Option<&SignIn>) -> bool + Sync),
    ) -> Result<Option<u64>> {
        let path = Self::blob_path(service)?;
        let held = self.lock(&path).await?;
        // Where locks are refused, the lease keeps the check and the write together against a
        // client refreshing now
        let leased = held.lock.is_none();
        if leased && !self.take_lease(service).await? {
            return Err(VaultStoreError::Busy(path));
        }
        let r = async {
            let current = match self.read(service).await {
                Ok(o) => o,
                Err(VaultStoreError::Vault(VaultError::NotARecipient)) => {
                    return Err(VaultStoreError::NotOurs(service.to_string()))
                }
                // Nobody the person trusts signed it, or it is older than a copy this node has
                // seen: the caller's own copy goes over it
                Err(VaultStoreError::NotADevice(_) | VaultStoreError::Stale { .. }) => None,
                Err(e) => return Err(e),
            };
            // A sign-out everywhere marks the list before it takes any blob's lock, so for a
            // blob that exists the list read under this lock shows it
            let ix = self.index().await?;
            let now_marker = self.marker(&ix)?;
            if marker.is_some_and(|m| now_marker != m) {
                return Ok(None);
            }
            if !ok(current.as_ref().map(|o| &o.sign_in)) {
                return Ok(None);
            }
            let others: Vec<ClientKey> = self.trusted(&ix).into_iter().map(|t| t.client_key).collect();
            let revision = self
                .write_held(&held, service, &path, sign_in, &others, false)
                .await?;
            // A blob that didn't exist before can be missed by a sign-out everywhere listing the
            // folder meanwhile: read the mark once more, still holding the lock, and take the new
            // blob back if it moved. Either the listing saw the blob, or the mark came first.
            if let (Some(m), None) = (marker, &current) {
                // Read once more on a failure before taking the blob back (a hiccup would
                // otherwise cost every other node a round of moving it aside and back)
                let mut now = self.index().await;
                if now.is_err() {
                    now = self.index().await;
                }
                let now = now.and_then(|ix| self.marker(&ix));
                if now.as_ref().map_or(true, |at| *at != m) {
                    let storage = self.session.storage();
                    let mut gone = false;
                    for _ in 0..2 {
                        let r = match &held.lock {
                            Some(l) => storage.delete_locked(l).await.map(|_| ()),
                            None => storage.delete(path.as_str()).await.map(|_| ()),
                        };
                        match r {
                            Ok(()) => gone = true,
                            Err(e) if is_not_found(&e) => gone = true,
                            Err(e) => tracing::warn!(service, "vault: taking back a sign-in written as the person signed out everywhere: {e}"),
                        }
                        if gone {
                            break;
                        }
                    }
                    if !gone {
                        // Said loudly: the sign-in is in the vault after a sign-out everywhere
                        return Err(VaultError::Format(
                            "a sign-in written as the person signed out everywhere couldn't be taken back",
                        )
                        .into());
                    }
                    return Ok(None);
                }
            }
            Ok(Some(revision))
        }
        .await;
        if leased {
            self.drop_lease(service).await;
        }
        self.unlock(held).await;
        r
    }

    /// Give every trusted device that has no key yet the blobs this node can open (a new device:
    /// same data key, same epoch). Returns how many blobs changed.
    pub async fn share_with_trusted(&self) -> Result<usize> {
        let ix = self.index().await?;
        let trusted: Vec<ClientKey> = self.trusted(&ix).into_iter().map(|t| t.client_key).collect();
        let mut changed = 0;
        for service in self.services().await? {
            match self.share_one(&service, &trusted).await {
                Ok(true) => changed += 1,
                Ok(false) => {}
                // One blob that can't be shared now doesn't stop the others; the next touch
                // tries it again
                Err(VaultStoreError::Replaced) => return Err(VaultStoreError::Replaced),
                Err(e) => tracing::warn!(service = %service, "vault: not shared with new devices yet: {e}"),
            }
        }
        Ok(changed)
    }

    /// Wrap one blob to the trusted devices that have no key in it. `hint` is the trusted list
    /// read before any lock, only to skip blobs with nothing to do; who gets a key is decided
    /// from the index read again under the blob's lock.
    async fn share_one(&self, service: &str, hint: &[ClientKey]) -> Result<bool> {
        let path = Self::blob_path(service)?;
        let Some(env) = self.envelope(service).await? else {
            return Ok(false);
        };
        let me = self.client_key();
        if !env.has_recipient(&me) || hint.iter().all(|k| env.has_recipient(k)) {
            return Ok(false);
        }
        let held = self.lock(&path).await?;
        let r = async {
            let ix = self.index().await?;
            let trusted: Vec<ClientKey> = self.trusted(&ix).into_iter().map(|t| t.client_key).collect();
            let Some(mut env) = self.envelope(service).await? else {
                return Ok(false);
            };
            if !env.has_recipient(&me) {
                return Ok(false);
            }
            // A blob the node can't vouch for (unsigned, nobody trusted signed it, or it is
            // stale) is not written again under this node's signature. Checked on this very
            // envelope, the one written below: a homeserver that answered a second read with
            // another copy would otherwise get this node's signature on the first
            if !matches!(self.open_env(service, &env).await, Ok(o) if o.signed_by.is_some()) {
                return Ok(false);
            }
            let mut added = false;
            for k in &trusted {
                if !env.has_recipient(k) {
                    spec::add_recipient(&self.owner, &path, &mut env, self.secret, k)?;
                    added = true;
                }
            }
            if added {
                // Rewritten by this node: signed by it (a device added keeps the epoch and the
                // content, so the revision stays)
                spec::sign_envelope(&self.owner, &path, &mut env, me, &self.signing_key())?;
                let body = serde_json::to_vec(&env).map_err(|_| VaultError::Format("envelope"))?;
                self.put_locked(&held, &path, body).await?;
            }
            Ok::<bool, VaultStoreError>(added)
        }
        .await;
        self.unlock(held).await;
        r
    }
}

/// How long a lease writer waits before reading its lease back (VAULT.md: 2 s).
const LEASE_SETTLE: Duration = Duration::from_secs(2);
/// How often a held lock is renewed while the service refreshes (a third of its life).
const RENEW_EVERY: Duration = Duration::from_secs(spec::LOCK_SECONDS / 3);
/// How long a client waits for another one's refresh before giving up.
const WAIT_FOR_OTHERS: Duration = Duration::from_secs(spec::LOCK_SECONDS + 5);
/// The longest a service is given to answer a refresh; then the lock is let go, and what it
/// answers later is lost: a caller's own request to the service must end well before.
pub const CALL_FOR: Duration = Duration::from_secs(2 * spec::LOCK_SECONDS);
/// The device list's member saying when the person last signed out everywhere (Unix seconds).
pub const SIGNED_OUT_EVERYWHERE: &str = "signed_out_everywhere_at";
/// How far ahead of this node's clock a sign-out everywhere may be dated (another device's clock
/// running ahead); anything later is ignored.
pub const MARKER_SKEW: u64 = 10 * 60;

/// The longest the service-side part of a sign-out may hold a sign-in.
const BEFORE_FOR: Duration = Duration::from_secs(20);
/// The longest one renewal of the lock or the lease may take.
const RENEW_FOR: Duration = Duration::from_secs(5);
/// Tries at writing refreshed tokens before handing them back unsaved.
const SAVE_TRIES: u32 = 6;
/// The longest one homeserver step of a refresh outside the service call may take (a read, the
/// lock, the lease, giving them back): the homeserver client has no time limit of its own, and a
/// caller that holds a lock of its own across the refresh mustn't be held by a dead connection.
const STEP_FOR: Duration = crate::homeserver::OBJECT_TIMEOUT;

/// How old the lock (or the lease) may be when the service is called: from then on it is renewed
/// every [`RENEW_EVERY`], so it never lapses while the service answers. Older (a slow step under
/// it), it is renewed once first; if that doesn't hold, the refresh ends as
/// [`VaultStoreError::Busy`] (another client may have it by then).
const CALL_BEFORE: Duration = Duration::from_secs(spec::LOCK_SECONDS / 3);

/// `step` within [`STEP_FOR`]; past it the refresh ends as [`VaultStoreError::Busy`] (a lock or a
/// lease taken meanwhile lapses by itself). Only for the steps before the service is called: once
/// it has answered, its tokens are written or handed back, never dropped.
async fn step<T>(path: &str, f: impl std::future::Future<Output = Result<T>>) -> Result<T> {
    tokio::time::timeout(STEP_FOR, f)
        .await
        .unwrap_or_else(|_| Err(VaultStoreError::Busy(path.to_string())))
}

/// How often a vault file is read before a body that isn't whole is the answer.
const READ_TRIES: u32 = 3;
/// The pause after the first such read; twice that after the second.
const READ_AGAIN: Duration = Duration::from_millis(100);

/// A vault file's body from `read`, parsed. One that doesn't parse is read again, [`READ_TRIES`]
/// times in all: a homeserver that keeps its files on a disk (v0.16 to v0.18) takes a file's length
/// before it opens the file, so a longer copy written in between arrives cut to the old length, as
/// a complete answer. The next read gets the new copy. A body that stays unreadable is the error it
/// was, never "no file". A read that fails is not tried again here: that error already tells the
/// caller to wait, and one from a later cut body wouldn't.
async fn read_whole<T, F, Fut>(
    read: F,
    parse: fn(&[u8]) -> std::result::Result<T, VaultError>,
) -> Result<Option<T>>
where
    F: Fn() -> Fut,
    Fut: std::future::Future<Output = Result<Option<Vec<u8>>>>,
{
    let mut tries = 1;
    loop {
        let Some(body) = read().await? else {
            return Ok(None);
        };
        match parse(&body) {
            Err(VaultError::Format(_)) if tries < READ_TRIES => {
                tokio::time::sleep(READ_AGAIN * tries).await;
                tries += 1;
            }
            parsed => return Ok(Some(parsed?)),
        }
    }
}

/// What [`Vault::refresh`] did.
#[derive(Debug)]
pub enum Refreshed {
    /// The tokens didn't need refreshing.
    Current(SignIn),
    /// Another client had refreshed them meanwhile: read under the lock, used as they are.
    ByAnother(SignIn),
    /// This client refreshed them and wrote them back.
    ByUs(SignIn),
}

impl Refreshed {
    pub fn sign_in(&self) -> &SignIn {
        match self {
            Self::Current(s) | Self::ByAnother(s) | Self::ByUs(s) => s,
        }
    }
}

/// How refreshed tokens were saved.
enum Saved {
    /// Written, as returned.
    Ours(SignIn),
    /// Another client's fresh copy was there: used instead.
    Theirs(SignIn),
}

/// The copy [`Vault::refresh`] writes when another client wrote the sign-in meanwhile without new
/// tokens (`theirs`: a new device, a sign-out rotation, a setting), from `cur` (the copy refreshed)
/// and `fresh` (the refresh's result): `theirs`, with the new tokens, their expiry, scopes and
/// account, and every other member the refresh changed as it made it. So what a refresher
/// derives from the tokens (a node's `node` member, whose `std` hashes them, with the session in
/// it) follows them, never keeping the old tokens' value beside the new ones (the copy would stop
/// counting as that client's, and its refreshed tokens be lost to it). A member only `theirs`
/// changed stays theirs; one both changed is the refresh's (its tokens are the live ones).
pub fn merge_refreshed(cur: &SignIn, theirs: &SignIn, fresh: &SignIn) -> SignIn {
    let mut s = theirs.clone();
    s.tokens = fresh.tokens.clone();
    s.expires_at = fresh.expires_at;
    s.scopes = fresh.scopes.clone();
    s.last_refresh = fresh.last_refresh;
    let keys: std::collections::BTreeSet<&String> = cur.extra.keys().chain(fresh.extra.keys()).collect();
    let mut made_members = false;
    for k in keys {
        if cur.extra.get(k) == fresh.extra.get(k) {
            continue;
        }
        made_members = true;
        match fresh.extra.get(k) {
            Some(v) => s.extra.insert(k.clone(), v.clone()),
            None => s.extra.remove(k),
        };
    }
    // The account as the refresh has it when it made members of its own (they may hash it), or
    // gives one
    if made_members || fresh.user.is_some() || fresh.user != cur.user {
        s.user = fresh.user.clone();
    }
    s
}

/// The service refused the refresh (`String`: its words, never a token).
#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct RefreshFailed(pub String);

impl Vault<'_> {
    /// Refresh a service's tokens without racing the person's other clients (VAULT.md, "Refreshing
    /// a token"). `refresh` gets the sign-in just read under the lock and returns it with new
    /// tokens and `expires_at`; it's called only when the tokens are due (or `force`, after the
    /// service refused them) and nobody refreshed them meanwhile. It never sees a token that wasn't
    /// read under the lock (or the lease).
    ///
    /// Once the service has answered, its new tokens are written back, retried if the write
    /// fails, or returned in [`VaultStoreError::Unsaved`]: they may be the only ones that still
    /// work. Dropping this future after the service answered loses them, so callers let it run.
    ///
    /// Every homeserver step has a time limit: one before the service call that doesn't answer in
    /// time ends the refresh as [`VaultStoreError::Busy`] (nothing was renewed; a lock taken
    /// meanwhile lapses by itself), and giving the lock back is tried within one too.
    pub async fn refresh<F, Fut>(&self, service: &str, force: bool, refresh: F) -> Result<Refreshed>
    where
        F: FnOnce(SignIn) -> Fut,
        Fut: std::future::Future<Output = std::result::Result<SignIn, RefreshFailed>>,
    {
        let path = Self::blob_path(service)?;
        let Some(first) = step(&path, self.read(service)).await? else {
            return Err(VaultError::Format("no sign-in to refresh").into());
        };
        if !force && !first.sign_in.needs_refresh(now()) {
            return Ok(Refreshed::Current(first.sign_in));
        }
        let seen = first.sign_in.revision;
        // Somebody else's fresh copy, read without the lock: good enough to use.
        let by_another = |o: &Opened| o.sign_in.revision > seen && !o.sign_in.needs_refresh(now());
        let deadline = tokio::time::Instant::now() + WAIT_FOR_OTHERS;
        let (held, since) = loop {
            // When the lock or the lease was asked for: its life is counted from no later
            let since = tokio::time::Instant::now();
            let held = if self.lease_only {
                Locked { lock: None }
            } else {
                match tokio::time::timeout(STEP_FOR, self.lock(&path)).await {
                    // The homeserver didn't answer: given up (a lock it took lapses by itself)
                    Err(_) => return Err(VaultStoreError::Busy(path.clone())),
                    Ok(Ok(h)) => h,
                    Ok(Err(VaultStoreError::Busy(_))) if tokio::time::Instant::now() < deadline => {
                        // Another client is refreshing: read again shortly
                        tokio::time::sleep(Duration::from_millis(1000 + jitter_ms(1000))).await;
                        if let Some(o) = step(&path, self.read(service)).await? {
                            if by_another(&o) {
                                return Ok(Refreshed::ByAnother(o.sign_in));
                            }
                        }
                        continue;
                    }
                    Ok(Err(e)) => return Err(e),
                }
            };
            if held.lock.is_some() {
                break (held, since);
            }
            // No lock (405, or lease-only): the lease file
            let since = tokio::time::Instant::now();
            match step(&path, self.take_lease(service)).await? {
                true => break (held, since),
                false if tokio::time::Instant::now() < deadline => {
                    tokio::time::sleep(Duration::from_millis(1000 + jitter_ms(1000))).await;
                    if let Some(o) = step(&path, self.read(service)).await? {
                        if by_another(&o) {
                            return Ok(Refreshed::ByAnother(o.sign_in));
                        }
                    }
                }
                false => return Err(VaultStoreError::Busy(path.clone())),
            }
        };
        self.refresh_held(held, since, service, &path, seen, refresh)
            .await
    }

    /// `since`: when the lock (or lease) `held` was asked for.
    async fn refresh_held<F, Fut>(
        &self,
        mut held: Locked,
        since: tokio::time::Instant,
        service: &str,
        path: &str,
        seen: u64,
        refresh: F,
    ) -> Result<Refreshed>
    where
        F: FnOnce(SignIn) -> Fut,
        Fut: std::future::Future<Output = std::result::Result<SignIn, RefreshFailed>>,
    {
        let leased = held.lock.is_none();
        // Best effort, within a limit: what isn't given back lapses by itself
        let release = |held: Locked| async move {
            let given_back = async {
                if leased {
                    self.drop_lease(service).await;
                } else {
                    self.unlock(held).await;
                }
            };
            if tokio::time::timeout(STEP_FOR, given_back).await.is_err() {
                tracing::warn!(
                    service,
                    "vault: the lock wasn't given back in time; it lapses by itself"
                );
            }
        };
        // Read again under the lock: another client may have refreshed meanwhile
        let cur = match step(path, self.read(service)).await {
            Ok(Some(o)) => o,
            Ok(None) => {
                release(held).await;
                return Err(VaultError::Format("the sign-in was removed meanwhile").into());
            }
            Err(e) => {
                release(held).await;
                return Err(e);
            }
        };
        // Even when the service refused our copy (force), a newer one another client wrote is the
        // one to try first
        if cur.sign_in.revision > seen && !cur.sign_in.needs_refresh(now()) {
            release(held).await;
            return Ok(Refreshed::ByAnother(cur.sign_in));
        }
        // Too little of the lock's life left to call the service under it (a slow homeserver):
        // renewed first, or nothing was renewed and another try starts afresh
        if since.elapsed() > CALL_BEFORE {
            let renewed = tokio::time::timeout(RENEW_FOR, self.renewed_now(&mut held, service))
                .await
                .unwrap_or(false);
            if !renewed {
                release(held).await;
                return Err(VaultStoreError::Busy(path.to_string()));
            }
        }
        // The service call, with the lock (or the lease) renewed while it runs, and a limit
        let call = tokio::time::timeout(CALL_FOR, refresh(cur.sign_in.clone()));
        tokio::pin!(call);
        let mut renew = tokio::time::interval(RENEW_EVERY);
        renew.tick().await;
        let outcome = loop {
            tokio::select! {
                out = &mut call => break out,
                // Time-limited: the homeserver client has no timeouts of its own, and the
                // service's answer waits while this runs
                _ = renew.tick() => {
                    if tokio::time::timeout(RENEW_FOR, self.renew(&mut held, service)).await.is_err() {
                        tracing::warn!(service, "vault: renewing took too long; it is tried again in 10 s");
                    }
                }
            }
        };
        let mut fresh = match outcome {
            Ok(Ok(s)) => s,
            Ok(Err(e)) => {
                release(held).await;
                return Err(VaultStoreError::Refresh(e.0));
            }
            Err(_) => {
                release(held).await;
                return Err(VaultStoreError::Refresh(format!(
                    "the service didn't answer in {} s",
                    CALL_FOR.as_secs()
                )));
            }
        };
        fresh.last_refresh = Some(spec::LastRefresh {
            client: self.client_key(),
            at: now(),
        });
        fresh.service = service.to_string();
        // From here `fresh` may hold the only refresh token that still works: it is written, or
        // handed back
        let saved = self.save_refreshed(&mut held, service, path, &cur, &fresh).await;
        release(held).await;
        match saved {
            Ok(Saved::Ours(s)) => Ok(Refreshed::ByUs(s)),
            Ok(Saved::Theirs(s)) => Ok(Refreshed::ByAnother(s)),
            // Removed meanwhile (signed out everywhere), or rotated without this node (it was
            // signed out): not ours to keep
            Err(e @ (VaultStoreError::NotOurs(_) | VaultStoreError::Vault(VaultError::NotARecipient)))
            | Err(e @ VaultStoreError::Vault(VaultError::Format("the sign-in was removed meanwhile"))) => {
                // The service has used up the old refresh token, so the devices that still hold
                // this sign-in may need to sign in again
                tracing::warn!(
                    service,
                    "vault: refreshed tokens dropped, the sign-in changed hands meanwhile: {e}"
                );
                Err(e)
            }
            Err(e) => Err(VaultStoreError::Unsaved {
                service: service.to_string(),
                sign_in: Box::new(fresh),
                reason: e.to_string(),
            }),
        }
    }

    /// Write tokens the service just gave, trying again while the homeserver fails (and taking
    /// the lock again when it lapsed: ours are the live tokens, so waiting is worth it).
    async fn save_refreshed(
        &self,
        held: &mut Locked,
        service: &str,
        path: &str,
        cur: &Opened,
        fresh: &SignIn,
    ) -> Result<Saved> {
        let deadline = tokio::time::Instant::now() + WAIT_FOR_OTHERS;
        let mut attempt = 0;
        loop {
            attempt += 1;
            // Each try is held to what is left of the deadline: a write stalled on a dead
            // connection mustn't keep the tokens from being handed back
            let left = deadline
                .saturating_duration_since(tokio::time::Instant::now())
                .max(Duration::from_secs(1));
            let e = match tokio::time::timeout(left, self.save_once(held, service, path, cur, fresh)).await {
                Ok(Ok(s)) => return Ok(s),
                Ok(Err(e)) => e,
                Err(_) => VaultStoreError::Busy(path.to_string()),
            };
            if !e.transient() || attempt >= SAVE_TRIES || tokio::time::Instant::now() >= deadline {
                return Err(e);
            }
            tracing::warn!(
                service,
                attempt,
                "vault: the refreshed sign-in isn't saved yet: {e}"
            );
            let lapsed = matches!(
                e.http_status(),
                // The homeserver answers 412 to a write under a lock it no longer has
                Some(reqwest::StatusCode::PRECONDITION_FAILED)
            );
            if lapsed && held.lock.is_some() {
                let old = std::mem::replace(held, Locked { lock: None });
                // Within the deadline too: a stalled homeserver hands the tokens back unsaved
                let _ = tokio::time::timeout(STEP_FOR, self.unlock(old)).await;
                *held = loop {
                    let left = deadline
                        .saturating_duration_since(tokio::time::Instant::now())
                        .max(Duration::from_secs(1));
                    match tokio::time::timeout(left, self.lock(path)).await {
                        Ok(Ok(h)) => break h,
                        Ok(Err(VaultStoreError::Busy(_))) if tokio::time::Instant::now() < deadline => {
                            continue
                        }
                        Ok(Err(e)) => return Err(e),
                        Err(_) => return Err(VaultStoreError::Busy(path.to_string())),
                    }
                };
            } else {
                tokio::time::sleep(Duration::from_millis(250 * u64::from(attempt))).await;
            }
        }
    }

    /// One try at writing refreshed tokens. The blob is read again first:
    /// - another client's fresh copy (newer, other tokens, not due) stands, and ours are dropped;
    /// - a copy written meanwhile without new tokens (a new device, a sign-out rotation, a
    ///   setting) is kept, with our tokens in it and wrapped to its recipients.
    async fn save_once(
        &self,
        held: &Locked,
        service: &str,
        path: &str,
        cur: &Opened,
        fresh: &SignIn,
    ) -> Result<Saved> {
        let Some(now_o) = self.read(service).await? else {
            return Err(VaultError::Format("the sign-in was removed meanwhile").into());
        };
        let theirs = &now_o.sign_in;
        if theirs.revision > cur.sign_in.revision
            && theirs.tokens != cur.sign_in.tokens
            && !theirs.needs_refresh(now())
        {
            return Ok(Saved::Theirs(now_o.sign_in));
        }
        let mut s = if theirs.revision == cur.sign_in.revision {
            fresh.clone()
        } else {
            merge_refreshed(&cur.sign_in, theirs, fresh)
        };
        let me = self.client_key();
        let others: Vec<ClientKey> = now_o.recipients.iter().copied().filter(|k| *k != me).collect();
        s.revision = self.write_held(held, service, path, &s, &others, true).await?;
        Ok(Saved::Ours(s))
    }

    /// Renew what keeps other clients out while the service answers: the lock, or our lease.
    async fn renew(&self, held: &mut Locked, service: &str) {
        match held.lock.as_mut() {
            Some(l) => {
                if let Err(e) = self.session.storage().refresh_lock(l, LOCK_FOR).await {
                    // It still has up to 20 s; the write takes it again if it lapsed
                    tracing::warn!(service, "vault: the lock wasn't renewed: {e}");
                }
            }
            None => {
                if let Err(e) = self.renew_lease(service).await {
                    tracing::warn!(service, "vault: the lease wasn't renewed: {e}");
                }
            }
        }
    }

    /// Take the refresh lease (VAULT.md): `false` while another client's lease is live or ours
    /// didn't stick.
    async fn take_lease(&self, service: &str) -> Result<bool> {
        let path =
            spec::lease_path(service).ok_or_else(|| VaultStoreError::BadService(service.to_string()))?;
        let me = self.client_key();
        let read = || async {
            Ok::<Option<spec::Lease>, VaultStoreError>(
                self.read_bytes(&path, 1024)
                    .await?
                    .and_then(|b| serde_json::from_slice::<spec::Lease>(&b).ok()),
            )
        };
        if let Some(l) = read().await? {
            if l.client != me && l.until > now() {
                return Ok(false);
            }
        }
        let lease = spec::Lease {
            client: me,
            until: now() + spec::LOCK_SECONDS,
        };
        let body = serde_json::to_vec(&lease).map_err(|_| VaultError::Format("lease"))?;
        self.current()?;
        self.session.storage().put(path.as_str(), body).await?;
        tokio::time::sleep(LEASE_SETTLE).await;
        Ok(read().await?.is_some_and(|l| l.client == me))
    }

    /// Push our lease's `until` on while the service answers (only while it is still ours).
    /// `Ok(false)`: it isn't ours (any more), nothing written.
    async fn renew_lease(&self, service: &str) -> Result<bool> {
        let path =
            spec::lease_path(service).ok_or_else(|| VaultStoreError::BadService(service.to_string()))?;
        let me = self.client_key();
        let ours = self
            .read_bytes(&path, 1024)
            .await?
            .and_then(|b| serde_json::from_slice::<spec::Lease>(&b).ok())
            .is_some_and(|l| l.client == me);
        if !ours {
            return Ok(false);
        }
        let lease = spec::Lease {
            client: me,
            until: now() + spec::LOCK_SECONDS,
        };
        let body = serde_json::to_vec(&lease).map_err(|_| VaultError::Format("lease"))?;
        self.current()?;
        self.session.storage().put(path.as_str(), body).await?;
        Ok(true)
    }

    /// Renew the lock (or our lease) now: whether it held. A lapsed lock or a lease another
    /// client took is not.
    async fn renewed_now(&self, held: &mut Locked, service: &str) -> bool {
        match held.lock.as_mut() {
            Some(l) => self.session.storage().refresh_lock(l, LOCK_FOR).await.is_ok(),
            None => self.renew_lease(service).await.unwrap_or(false),
        }
    }

    /// Give the lease back: only ours, and only while it is live. Once it has run out another
    /// client may be taking it, and deleting could remove theirs.
    async fn drop_lease(&self, service: &str) {
        let Some(path) = spec::lease_path(service) else {
            return;
        };
        if let Ok(Some(b)) = self.read_bytes(&path, 1024).await {
            if serde_json::from_slice::<spec::Lease>(&b)
                .is_ok_and(|l| l.client == self.client_key() && l.until > now() + 1)
            {
                let _ = self.session.storage().delete(path.as_str()).await;
            }
        }
    }
}

/// What signing a device out did to one sign-in.
enum Rotation {
    Gone,
    NeverHad,
    NotReadableHere,
    Rotated,
}

/// What "Sign out this device" did.
#[derive(Debug, Default, serde::Serialize)]
pub struct SignOutReport {
    /// Sign-ins rotated past the device (new data key, epoch + 1).
    pub rotated: Vec<String>,
    /// Sign-ins this node can't read, so another device must rotate them.
    pub not_readable_here: Vec<String>,
    /// Sign-ins that couldn't be rotated now (busy, unreadable): signing out again retries them,
    /// and the next write of each leaves the device out anyway.
    pub failed: Vec<NotDone>,
}

/// A sign-in a sign-out couldn't handle now, and why.
#[derive(Debug, Clone, serde::Serialize)]
pub struct NotDone {
    pub service: String,
    pub why: String,
}

/// What "Sign out everywhere" did.
#[derive(Debug, Default, serde::Serialize)]
pub struct EverywhereReport {
    /// Sign-ins deleted.
    pub removed: Vec<String>,
    /// Sign-ins still there (busy: another device was refreshing them): sign out again.
    pub left: Vec<NotDone>,
}

impl Vault<'_> {
    /// Sign a device out (VAULT.md, "Revocation"): it moves to `revoked` (by key and grant id),
    /// this node remembers that for good, and every sign-in this node can read gets a new data key
    /// wrapped only to the remaining trusted devices. One sign-in that can't be rotated now
    /// doesn't stop the others ([`SignOutReport::failed`]). `after` runs per rotated sign-in (the
    /// service-side part: a forced refresh, a token revocation, where the service allows it).
    ///
    /// The device's Pubky session isn't revoked here (that needs Ring): until it is, the device
    /// can still write vault files, but no client that remembers the sign-out gives it a key.
    /// This node can't sign itself out, by key or through its own grant.
    pub async fn sign_out_device<F, Fut>(&self, device: &ClientKey, after: F) -> Result<SignOutReport>
    where
        F: Fn(String, SignIn) -> Fut,
        Fut: std::future::Future<Output = ()>,
    {
        if *device == self.client_key() {
            return Err(VaultError::Format("this node can't sign itself out of the vault").into());
        }
        let my_grant = match self.session.as_grant() {
            Some(g) => Some(g.grant_id().await.to_string()),
            None => None,
        };
        // The key the device signs with, from its entry while it is still listed: what it wrote
        // while trusted is rotated past it below
        let its_key = {
            let ix = self.index().await?;
            ix.clients
                .iter()
                .find(|e| e.client_key == *device)
                .and_then(|e| self.checked(&ix, e).sign_key)
        };
        // 1. The device list: out of `clients`, into `revoked`
        let held = self.lock(spec::INDEX_PATH).await?;
        let r = async {
            let mut ix = self.index().await?;
            let jti = ix
                .clients
                .iter()
                .find(|e| e.client_key == *device)
                .and_then(|e| {
                    pubky::GrantClaims::decode(&e.proof.grant)
                        .ok()
                        .map(|c| c.jti.to_string())
                })
                // An old key of this node under the same grant (a restored node made a new
                // key): sign out the key only, or the node would sign itself out
                .filter(|j| my_grant.as_deref() != Some(j.as_str()));
            ix.clients.retain(|e| e.client_key != *device);
            // The grant too, unless another listed key holds it (two keys of one device: signing
            // out the old one keeps the other); the last key on a grant takes the grant with it
            let shared = |j: &str| {
                ix.clients
                    .iter()
                    .any(|e| pubky::GrantClaims::decode(&e.proof.grant).is_ok_and(|c| c.jti.to_string() == j))
            };
            let jti = jti.filter(|j| !shared(j));
            let rec = spec::Revoked {
                client_key: Some(*device),
                grant_id: jti,
                at: now(),
            };
            // Remembered here first, for good: the list itself can be written back without it
            self.remember_made(&rec)?;
            ix.add_revoked([&rec]);
            let body = index_body(&mut ix)?;
            self.put_locked(&held, spec::INDEX_PATH, body).await?;
            Ok::<Index, VaultStoreError>(ix)
        }
        .await;
        self.unlock(held).await;
        let ix = r?;
        // 2. Every sign-in: rotate past it, each on its own
        let trusted: Vec<ClientKey> = self.trusted(&ix).into_iter().map(|t| t.client_key).collect();
        let mut report = SignOutReport::default();
        for service in self.services().await? {
            match self.rotate_past(&service, device, its_key, &trusted).await {
                Ok(Rotation::Rotated) => {
                    if let Some(o) = self.read(&service).await.ok().flatten() {
                        after(service.clone(), o.sign_in).await;
                    }
                    report.rotated.push(service);
                }
                Ok(Rotation::NotReadableHere) => report.not_readable_here.push(service),
                Ok(Rotation::Gone | Rotation::NeverHad) => {}
                Err(e) => report.failed.push(NotDone {
                    service,
                    why: e.to_string(),
                }),
            }
        }
        Ok(report)
    }

    /// Rotate one sign-in past a signed-out device, under its lock.
    /// `its_key`: the signing key the device's entry proved, read before the entry left the list.
    async fn rotate_past(
        &self,
        service: &str,
        device: &ClientKey,
        its_key: Option<SignKey>,
        trusted: &[ClientKey],
    ) -> Result<Rotation> {
        let path = Self::blob_path(service)?;
        let held = self.lock(&path).await?;
        let r = async {
            let Some(env) = self.envelope(service).await? else {
                return Ok(Rotation::Gone);
            };
            if !env.has_recipient(device) {
                return Ok(Rotation::NeverHad);
            }
            let Ok((_, sign_in)) = spec::open_sign_in(&self.owner, &path, &env, self.secret) else {
                return Ok(Rotation::NotReadableHere);
            };
            // What the device being signed out wrote while it was trusted is rotated past it
            // like any other blob: only a blob this node read and verified while the device was
            // listed, unchanged since (the hash kept in the marks). Its signature alone says who
            // wrote it, not when: its session can still write after its entry left the list, and
            // what it writes then is not taken. A blob signed by nobody the person trusts, one
            // this node never verified, or one older than a copy seen (put back) is not written
            // again from its content: the node's own copy goes over it at its next sync
            match self.open_env(service, &env).await {
                Ok(_) => {}
                Err(VaultStoreError::NotADevice(_)) => {
                    let by_device = env.writer.as_ref().is_some_and(|w| w.client_key == *device)
                        && its_key.is_some_and(|k| spec::writer_signed(&self.owner, &path, &env, &k));
                    let verified = self
                        .verified_hash(service)?
                        .is_some_and(|h| h == envelope_hash(&env));
                    if !by_device || !verified {
                        return Ok(Rotation::NotReadableHere);
                    }
                    // Verified once, but older than a copy seen since (replayed over the node's
                    // own write): never written again from its content either
                    match self.check_blob(service, env.epoch, sign_in.revision, true) {
                        Ok(()) => {}
                        Err(VaultStoreError::Stale { .. }) => return Ok(Rotation::NotReadableHere),
                        Err(e) => return Err(e),
                    }
                }
                Err(VaultStoreError::Stale { .. }) => return Ok(Rotation::NotReadableHere),
                Err(e) => return Err(e),
            }
            let others: Vec<ClientKey> = trusted
                .iter()
                .copied()
                .filter(|k| k != device && *k != self.client_key())
                .collect();
            self.write_held(&held, service, &path, &sign_in, &others, true)
                .await?;
            Ok::<Rotation, VaultStoreError>(Rotation::Rotated)
        }
        .await;
        self.unlock(held).await;
        r
    }

    /// "Sign out everywhere": delete every sign-in (and its lease), each under its lock; the
    /// device list stays, so the devices can take new sign-ins. `before` runs per sign-in this node
    /// can read, before it goes (the service-side revocation). A sign-in another device is
    /// refreshing right now is left and reported.
    pub async fn sign_out_everywhere<F, Fut>(&self, before: F) -> Result<EverywhereReport>
    where
        F: Fn(String, SignIn) -> Fut,
        Fut: std::future::Future<Output = ()>,
    {
        // Said in the device list first, so a node whose own copy was never in the vault (a
        // conflict) knows the person signed out everywhere, not of one sign-in
        self.mark_signed_out_everywhere().await?;
        let mut report = EverywhereReport::default();
        for service in self.services().await? {
            match self.delete_one(&service, &before, &|_| true).await {
                Ok(_) => report.removed.push(service),
                Err(e) => report.left.push(NotDone {
                    service,
                    why: e.to_string(),
                }),
            }
        }
        Ok(report)
    }

    /// Remove one sign-in from the vault, under its lock (signed out of that service on this
    /// device, for every device). Nothing to do when it isn't there.
    pub async fn remove(&self, service: &str) -> Result<()> {
        self.delete_one(service, &|_: String, _: SignIn| async {}, &|_| true)
            .await
            .map(|_| ())
    }

    /// [`Vault::remove`] only while `ok` accepts what is there, checked under the lock. Returns
    /// whether it was removed.
    pub async fn remove_if(
        &self,
        service: &str,
        ok: &(dyn Fn(Option<&SignIn>) -> bool + Sync),
    ) -> Result<bool> {
        self.delete_one(service, &|_: String, _: SignIn| async {}, ok)
            .await
    }

    /// When the person last signed out everywhere, as the device list says (Unix seconds).
    pub fn signed_out_everywhere_at(ix: &Index) -> Option<u64> {
        ix.extra
            .get(SIGNED_OUT_EVERYWHERE)
            .and_then(serde_json::Value::as_u64)
    }

    /// Note in the device list that the person signed out everywhere now.
    async fn mark_signed_out_everywhere(&self) -> Result<()> {
        let held = self.lock(spec::INDEX_PATH).await?;
        let r = async {
            let mut ix = self.index().await?;
            ix.extra
                .insert(SIGNED_OUT_EVERYWHERE.into(), serde_json::json!(now()));
            let body = index_body(&mut ix)?;
            // Persist the exact proposed marker before the remote write. A refused local
            // write leaves the API's pending intent intact and cannot accept a remote wipe;
            // cancellation or a lost remote response cannot lose the accepted marker. A
            // remote failure conservatively retains this explicit local sign-out intent.
            self.marker(&ix)?;
            self.put_locked(&held, spec::INDEX_PATH, body).await
        }
        .await;
        self.unlock(held).await;
        r
    }

    /// Delete one sign-in under its lock (or the lease), when `ok` accepts what is there then.
    /// Returns whether it was deleted.
    async fn delete_one<F, Fut>(
        &self,
        service: &str,
        before: &F,
        ok: &(dyn Fn(Option<&SignIn>) -> bool + Sync),
    ) -> Result<bool>
    where
        F: Fn(String, SignIn) -> Fut,
        Fut: std::future::Future<Output = ()>,
    {
        let path = Self::blob_path(service)?;
        let held = self.lock(&path).await?;
        // Where locks are refused, the lease: a client refreshing now keeps it, and the sign-in
        // is left for the next try
        let leased = held.lock.is_none();
        if leased && !self.take_lease(service).await? {
            return Err(VaultStoreError::Busy(path));
        }
        let current = self.read(service).await.ok().flatten();
        if !ok(current.as_ref().map(|o| &o.sign_in)) {
            if leased {
                self.drop_lease(service).await;
            } else {
                self.unlock(held).await;
            }
            return Ok(false);
        }
        // `before` runs while the sign-in is held, so it must not write the vault itself
        if let Some(o) = current {
            if tokio::time::timeout(BEFORE_FOR, before(service.to_string(), o.sign_in))
                .await
                .is_err()
            {
                tracing::warn!(service, "vault: the service-side sign-out took too long");
            }
        }
        let storage = self.session.storage();
        let r = async {
            self.current()?;
            let r = match &held.lock {
                Some(l) => storage.delete_locked(l).await.map(|_| ()),
                None => storage.delete(path.as_str()).await.map(|_| ()),
            };
            match r {
                Ok(()) => Ok(()),
                Err(e) if is_not_found(&e) => Ok(()),
                Err(e) => Err(VaultStoreError::from(e)),
            }
        }
        .await;
        // Cancellation must still release resources owned by this operation.
        self.unlock(held).await;
        if leased {
            self.drop_lease(service).await;
        }
        r?;
        // Gone, its mark kept: a sign-in made anew starts above it
        Ok(true)
    }
}

/// 0..max milliseconds, so clients that collide don't collide again (not secret: the clock's
/// nanoseconds are enough).
fn jitter_ms(max: u64) -> u64 {
    let n = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| u64::from(d.subsec_nanos()));
    n % max.max(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A sign-in's file as it is stored, sealed to one device.
    fn stored() -> Vec<u8> {
        let to = [ClientSecret::generate().public()];
        let env = spec::seal("owner", "path", 7, &DataKey::generate(), b"{}", &to).unwrap();
        serde_json::to_vec(&env).unwrap()
    }

    /// Reads `answers` one after the other, as [`Vault::envelope`] does: the result, and how many
    /// were asked for.
    async fn read_of(answers: Vec<Result<Option<Vec<u8>>>>) -> (Result<Option<Envelope>>, usize) {
        let left = std::cell::RefCell::new(answers.into_iter());
        let asked = std::cell::Cell::new(0);
        let read = || {
            asked.set(asked.get() + 1);
            std::future::ready(left.borrow_mut().next().expect("one read too many"))
        };
        let r = read_whole(read, Envelope::parse).await;
        (r, asked.get())
    }

    fn broke_off() -> VaultStoreError {
        HomeserverError::Transport("end of file before message length reached".into()).into()
    }

    /// A copy written while it was being read arrives cut to the length of the one before: the next
    /// read gets it whole.
    #[tokio::test(start_paused = true)]
    async fn a_file_that_arrives_cut_is_read_again() {
        let whole = stored();
        let cut = whole[..whole.len() - 40].to_vec();
        for first in [cut, Vec::new()] {
            let (r, asked) = read_of(vec![Ok(Some(first)), Ok(Some(whole.clone()))]).await;
            assert_eq!(r.unwrap().expect("a file").epoch, 7);
            assert_eq!(asked, 2);
        }
    }

    /// A file that stays cut is an error, never "no sign-in", after a few reads; an answer that is
    /// whole (none, another version) and a read that fails are taken at once.
    #[tokio::test(start_paused = true)]
    async fn a_file_that_stays_cut_is_an_error() {
        let whole = stored();
        let cut = || Ok(Some(whole[..whole.len() - 40].to_vec()));
        let (r, asked) = read_of(vec![cut(), cut(), cut()]).await;
        assert!(
            matches!(r, Err(VaultStoreError::Vault(VaultError::Format("envelope")))),
            "{r:?}"
        );
        assert_eq!(asked, READ_TRIES as usize);

        let (r, asked) = read_of(vec![Ok(None)]).await;
        assert!(r.unwrap().is_none());
        assert_eq!(asked, 1);
        let mut other: serde_json::Value = serde_json::from_slice(&whole).unwrap();
        other["version"] = 99.into();
        let (r, asked) = read_of(vec![Ok(Some(serde_json::to_vec(&other).unwrap()))]).await;
        assert!(
            matches!(r, Err(VaultStoreError::Vault(VaultError::UnsupportedVersion(99)))),
            "{r:?}"
        );
        assert_eq!(asked, 1);
        // Phone mode waits after a failed read, and renews by itself after an unreadable one: a cut
        // body before it or after it never hides the failure
        for (answers, reads) in [(vec![Err(broke_off())], 1), (vec![cut(), Err(broke_off())], 2)] {
            let (r, asked) = read_of(answers).await;
            assert!(
                matches!(r, Err(VaultStoreError::Homeserver(HomeserverError::Transport(_)))),
                "{r:?}"
            );
            assert_eq!(asked, reads);
        }
    }

    /// A refreshed sign-in written over a copy another client rewrote meanwhile without new tokens:
    /// what the refresh made from the tokens (the `node` member, as a node and the phone write it)
    /// goes with them; what only the other client changed stays.
    #[test]
    fn a_refresh_written_over_a_rewritten_copy_keeps_what_it_made_with_its_tokens() {
        let sign_in = |v: serde_json::Value| serde_json::from_value::<SignIn>(v).unwrap();
        let cur = sign_in(serde_json::json!({
            "service": "tidal-full", "revision": 4,
            "tokens": {"access_token": "a0", "refresh_token": "r0"}, "expires_at": 100,
            "node": {"settings": {"s": "r0"}, "std": "hash of r0"},
            "label": "Me", "theirs": "x",
        }));
        // A new device's re-wrap and a setting: a new revision, the same tokens
        let mut theirs = cur.clone();
        theirs.revision = 5;
        theirs.label = Some("Me, renamed".into());
        theirs.extra.insert("theirs".into(), serde_json::json!("y"));
        theirs.extra.insert("added".into(), serde_json::json!(1));
        let mut fresh = cur.clone();
        fresh.tokens =
            serde_json::from_value(serde_json::json!({"access_token": "a1", "refresh_token": "r1"})).unwrap();
        fresh.expires_at = Some(200);
        fresh.extra.insert(
            "node".into(),
            serde_json::json!({"settings": {"s": "r1"}, "std": "hash of r1"}),
        );
        let s = merge_refreshed(&cur, &theirs, &fresh);
        assert_eq!(s.tokens, fresh.tokens);
        assert_eq!(s.expires_at, Some(200));
        assert_eq!(
            s.extra["node"], fresh.extra["node"],
            "the node member follows the new tokens"
        );
        assert_eq!(s.label.as_deref(), Some("Me, renamed"));
        assert_eq!(s.extra["theirs"], "y");
        assert_eq!(s.extra["added"], 1);
        assert_eq!(s.revision, 5);
        // The account follows a refresh that made members of its own, also when it has none and
        // another client put one in meanwhile (else the node member's hash wouldn't match)
        let mut with_user = theirs.clone();
        with_user.user = Some(pm_appdata::vault::ServiceUser {
            id: "u".into(),
            name: None,
            country: None,
            extra: Default::default(),
        });
        assert_eq!(merge_refreshed(&cur, &with_user, &fresh).user, None);
        // A member the refresh dropped goes
        let mut dropped = fresh.clone();
        dropped.extra.remove("node");
        assert!(!merge_refreshed(&cur, &theirs, &dropped)
            .extra
            .contains_key("node"));
    }

    #[test]
    fn the_client_key_is_the_noise_static_key_pubky_noise_derives() {
        for _ in 0..32 {
            let s = ClientSecret::generate();
            assert_eq!(s.public().0, pubky_noise::derive_static_public_key(&s.to_bytes()));
        }
    }

    #[cfg(unix)]
    #[test]
    fn two_processes_making_the_key_at_once_get_the_same_key() {
        let dir = std::env::temp_dir().join(format!("pm-vault-race-{}", rand_suffix()));
        let path = dir.join("vault").join("client.key");
        let keys: Vec<[u8; 32]> = std::thread::scope(|s| {
            let hs: Vec<_> = (0..8)
                .map(|_| s.spawn(|| load_or_create_client_secret(&path).unwrap().public().0))
                .collect();
            hs.into_iter().map(|h| h.join().unwrap()).collect()
        });
        assert!(keys.windows(2).all(|w| w[0] == w[1]));
        // Nothing left behind but the key
        let left: Vec<_> = std::fs::read_dir(path.parent().unwrap()).unwrap().collect();
        assert_eq!(left.len(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn signed_out_clients_are_remembered_even_when_the_list_drops_them() {
        use pm_appdata::vault::{ClientKey, Revoked};
        let dir = std::env::temp_dir().join(format!("pm-vault-revoked-{}", rand_suffix()));
        let path = dir.join("vault-revoked.json");
        let me = ClientKey([9; 32]);
        let r = |n: u8, g: &str| Revoked {
            client_key: Some(ClientKey([n; 32])),
            grant_id: Some(g.into()),
            at: 1,
        };
        let dev = |n: u8, g: &str| Seen {
            client_key: ClientKey([n; 32]),
            grant_id: g.into(),
        };
        let listed = [dev(1, "d"), dev(2, "e"), dev(4, "ours"), dev(9, "mine")];
        let remember = |list: &[Revoked]| remember_revoked(&path, list, &listed, &me, Some("mine")).unwrap();
        // Nothing yet
        assert!(remember(&[]).is_empty());
        // The list signs out D: remembered
        assert_eq!(remember(&[r(1, "d")]), [r(1, "d")]);
        // A later list without D (D rewrote it) still gives D back, and adds E
        assert_eq!(remember(&[r(2, "e")]), [r(1, "d"), r(2, "e")]);
        assert_eq!(remember(&[]).len(), 2);
        // The file is private
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        // Records naming nobody, or with a grant id that isn't one, are ignored; so are records
        // about this node (followed while the list says so, never remembered)
        let junk = [
            Revoked {
                client_key: None,
                grant_id: None,
                at: 1,
            },
            Revoked {
                client_key: None,
                grant_id: Some("x".repeat(200_000)),
                at: 1,
            },
            Revoked {
                client_key: None,
                grant_id: Some("not a grant id!".into()),
                at: 1,
            },
            Revoked {
                client_key: Some(me),
                grant_id: None,
                at: 1,
            },
            Revoked {
                client_key: None,
                grant_id: Some("mine".into()),
                at: 1,
            },
        ];
        assert_eq!(remember(&junk).len(), 2);
        // A sign-out this node makes is recorded, and kept, apart from those it saw
        remember_made(&path, &r(4, "ours")).unwrap();
        let all = remember(&[]);
        assert_eq!(all, [r(4, "ours"), r(1, "d"), r(2, "e")]);
        // The first form of the file (a plain list) still reads
        std::fs::write(&path, serde_json::to_vec(&[r(1, "d")]).unwrap()).unwrap();
        assert_eq!(remember(&[]), [r(1, "d")]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn test_key(i: usize, fill: u8) -> pm_appdata::vault::ClientKey {
        let mut k = [fill; 32];
        k[..8].copy_from_slice(&(i as u64).to_le_bytes());
        pm_appdata::vault::ClientKey(k)
    }

    /// Sign-outs that name no device seen in the list fill only their own bounded part of the
    /// record: a sign-out of a device seen listed is still kept after any number of them, and
    /// stays when the list drops it.
    #[test]
    fn a_sign_out_of_a_listed_device_is_kept_after_any_number_naming_none() {
        use pm_appdata::vault::{ClientKey, Revoked};
        let dir = std::env::temp_dir().join(format!("pm-vault-flood-{}", rand_suffix()));
        let path = dir.join("vault-revoked.json");
        let me = ClientKey([9; 32]);
        let phone = Seen {
            client_key: ClientKey([1; 32]),
            grant_id: "phone".into(),
        };
        // More records than are kept of devices never seen (keys and grant ids of no device),
        // while the phone is listed
        let flood: Vec<Revoked> = (0..MAX_LOCAL_REVOKED + 10)
            .map(|i| Revoked {
                client_key: Some(test_key(i, 7)),
                grant_id: Some(format!("g{i}")),
                at: 1,
            })
            .collect();
        let listed = [phone.clone()];
        let got = remember_revoked(&path, &flood, &listed, &me, Some("mine")).unwrap();
        assert_eq!(got.len(), MAX_LOCAL_REVOKED);
        let held = read_local_revoked(&path).unwrap();
        assert!(held.seen.is_empty());
        assert_eq!(held.unlisted.len(), MAX_LOCAL_REVOKED);
        assert_eq!(held.devices, std::slice::from_ref(&phone));
        // The phone is signed out: the list drops its entry and has its record, after the others
        let out = Revoked {
            client_key: Some(phone.client_key),
            grant_id: Some(phone.grant_id.clone()),
            at: 2,
        };
        let mut list = flood.clone();
        list.push(out.clone());
        remember_revoked(&path, &list, &[], &me, Some("mine")).unwrap();
        assert_eq!(
            read_local_revoked(&path).unwrap().seen,
            std::slice::from_ref(&out)
        );
        // The phone writes the list back with its entry and without its record: still signed out
        let got = remember_revoked(&path, &flood, &listed, &me, Some("mine")).unwrap();
        let mut ix = Index::default();
        ix.add_revoked(&got);
        assert!(ix.is_revoked(&phone.client_key, Some(&phone.grant_id)));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// One grant can carry any number of keys: at most a few are remembered as devices, so the
    /// sign-outs kept for good stay bounded. Keys under a grant signed out already add nothing.
    #[test]
    fn keys_listed_under_one_grant_are_remembered_up_to_a_bound() {
        use pm_appdata::vault::{ClientKey, Revoked};
        let dir = std::env::temp_dir().join(format!("pm-vault-grant-{}", rand_suffix()));
        let path = dir.join("vault-revoked.json");
        let me = ClientKey([9; 32]);
        let under = |g: &str, n: usize| -> Vec<Seen> {
            (0..n)
                .map(|i| Seen {
                    client_key: test_key(i, g.as_bytes()[0]),
                    grant_id: g.into(),
                })
                .collect()
        };
        let key_only = |ds: &[Seen]| -> Vec<Revoked> {
            ds.iter()
                .map(|d| Revoked {
                    client_key: Some(d.client_key),
                    grant_id: None,
                    at: 1,
                })
                .collect()
        };
        // 50 keys under the tablet's grant, and a key-only sign-out of each
        let tablet = under("tablet", 50);
        remember_revoked(&path, &key_only(&tablet), &tablet, &me, None).unwrap();
        let held = read_local_revoked(&path).unwrap();
        assert_eq!(held.devices, &tablet[..MAX_KEYS_PER_GRANT]);
        assert_eq!(held.seen, key_only(&tablet[..MAX_KEYS_PER_GRANT]));
        assert_eq!(held.unlisted.len(), 50 - MAX_KEYS_PER_GRANT);
        // The grant signed out: more keys under it are neither devices nor records for good
        let gone = Revoked {
            client_key: None,
            grant_id: Some("tablet".into()),
            at: 2,
        };
        remember_revoked(&path, &[gone], &[], &me, None).unwrap();
        let more = under("tablet", 80);
        remember_revoked(&path, &key_only(&more[50..]), &more[50..], &me, None).unwrap();
        let held = read_local_revoked(&path).unwrap();
        assert_eq!(held.devices.len(), MAX_KEYS_PER_GRANT);
        assert_eq!(held.seen.len(), MAX_KEYS_PER_GRANT + 1);
        // A grant signed out before any of its keys was listed: its keys aren't devices either
        let watch = Revoked {
            client_key: None,
            grant_id: Some("watch".into()),
            at: 3,
        };
        remember_revoked(&path, &[watch], &[], &me, None).unwrap();
        let watch_keys = under("watch", 3);
        remember_revoked(&path, &key_only(&watch_keys), &watch_keys, &me, None).unwrap();
        let held = read_local_revoked(&path).unwrap();
        assert_eq!(held.devices.len(), MAX_KEYS_PER_GRANT);
        assert_eq!(held.seen.len(), MAX_KEYS_PER_GRANT + 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A node that never saw a device listed (added after it was signed out, or away meanwhile)
    /// still keeps its sign-out while there is room for those.
    #[test]
    fn a_sign_out_of_a_device_never_seen_is_kept_while_there_is_room() {
        use pm_appdata::vault::{ClientKey, Revoked};
        let dir = std::env::temp_dir().join(format!("pm-vault-unseen-{}", rand_suffix()));
        let path = dir.join("vault-revoked.json");
        let me = ClientKey([9; 32]);
        let old = Revoked {
            client_key: Some(ClientKey([3; 32])),
            grant_id: Some("old-phone".into()),
            at: 1,
        };
        assert_eq!(
            remember_revoked(&path, std::slice::from_ref(&old), &[], &me, None).unwrap(),
            std::slice::from_ref(&old)
        );
        // The list drops it later: kept
        assert_eq!(
            remember_revoked(&path, &[], &[], &me, None).unwrap(),
            std::slice::from_ref(&old)
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A device that should be remembered but doesn't fit refuses the list (an error, shown as a
    /// vault problem), on every read that lists it; sign-outs of remembered devices are kept
    /// however many there are.
    #[test]
    fn a_full_record_refuses_a_list_with_one_more_device() {
        use pm_appdata::vault::{ClientKey, Revoked};
        let dir = std::env::temp_dir().join(format!("pm-vault-full-{}", rand_suffix()));
        let path = dir.join("vault-revoked.json");
        let me = ClientKey([9; 32]);
        let dev = |i: usize| Seen {
            client_key: test_key(i, 5),
            grant_id: format!("g{i}"),
        };
        let out = |d: &Seen| Revoked {
            client_key: Some(d.client_key),
            grant_id: Some(d.grant_id.clone()),
            at: 1,
        };
        let listed: Vec<Seen> = (0..MAX_LOCAL_DEVICES + 1).map(dev).collect();
        let e = remember_revoked(&path, &[], &listed, &me, None).unwrap_err();
        assert!(e.to_string().contains("isn't trusted"), "{e}");
        assert_eq!(
            read_local_revoked(&path).unwrap().devices.len(),
            MAX_LOCAL_DEVICES
        );
        // Every read that lists the one more device refuses the list, its sign-out in it or not
        let last = &listed[MAX_LOCAL_DEVICES..];
        assert!(remember_revoked(&path, &[], last, &me, None).is_err());
        assert!(remember_revoked(&path, &[out(&last[0])], last, &me, None).is_err());
        // A sign-out of every remembered device is kept
        let all: Vec<Revoked> = listed[..MAX_LOCAL_DEVICES].iter().map(out).collect();
        remember_revoked(&path, &all, &[], &me, None).unwrap();
        let held = read_local_revoked(&path).unwrap();
        assert_eq!(held.seen, all);
        // A list without the one more device reads
        assert!(remember_revoked(&path, &[], &listed[..10], &me, None).is_ok());
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Blob marks are an owner's own: another identity signed in on the same node isn't refused
    /// as stale by the first one's newer revisions or signed copies. A node's marks from before
    /// go to the identity that opens its vault first (the one signed in when the node was
    /// updated), not to one that writes a mark first, and never to a later identity.
    #[test]
    fn blob_marks_are_bound_to_their_owner() {
        let dir = std::env::temp_dir().join(format!("pm-vault-owner-marks-{}", rand_suffix()));
        let path = dir.join("marks.json");
        // A node's marks from before: A's (its one identity)
        update_marks(&path, |m| {
            m.blobs.insert("tidal".into(), (1, 9));
            m.signed_seen.insert("tidal".into());
        })
        .unwrap();
        // A's vault opens (`keep_marks`): they are A's now, before any read or write
        update_marks(&path, |m| m.adopt_legacy("a")).unwrap();
        let m = read_marks(&path).unwrap();
        assert!(
            m.blobs.is_empty() && m.signed_seen.is_empty(),
            "moved to a: {m:?}"
        );
        // B opens later: nothing of A's moves, and B starts with nothing
        update_marks(&path, |m| m.adopt_legacy("b")).unwrap();
        let m = read_marks(&path).unwrap();
        let check =
            |owner: &str, rev: u64, signed: bool| check_blob_in(&m.of(owner), "tidal", 1, rev, signed);
        assert!(check("a", 5, true).is_err(), "older than A has seen");
        assert!(
            check("a", 11, false).is_err(),
            "unsigned where A saw a signed one"
        );
        assert!(check("a", 10, true).is_ok());
        assert!(check("b", 5, true).is_ok(), "B's own copy, lower than A's");
        assert!(check("b", 1, false).is_ok(), "B has seen no signed copy");
        // B's mark is B's own
        update_marks(&path, |m| {
            m.of_mut("b").blobs.insert("tidal".into(), (1, 2));
        })
        .unwrap();
        let m = read_marks(&path).unwrap();
        assert_eq!(m.of("a").blobs["tidal"], (1, 9));
        assert_eq!(m.of("b").blobs["tidal"], (1, 2));
        assert!(check_blob_in(&m.of("b"), "tidal", 1, 1, true).is_err());
        assert_eq!(
            m.of("c"),
            OwnerMarks::default(),
            "a third owner starts with nothing"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_newest_copies_seen_are_remembered() {
        let dir = std::env::temp_dir().join(format!("pm-vault-marks-{}", rand_suffix()));
        let path = dir.join("marks.json");
        // Nothing yet
        assert_eq!(read_marks(&path).unwrap(), Marks::default());
        // A signed copy seen: its epoch and revision, and the service as seen signed; only a
        // newer one moves the mark
        let note = |e: u64, r: u64| {
            update_marks(&path, |m| {
                let x = m.blobs.entry("tidal".into()).or_insert((0, 0));
                if (e, r) > *x {
                    *x = (e, r);
                }
                m.signed_seen.insert("tidal".into());
            })
            .unwrap()
        };
        note(1, 3);
        note(1, 2);
        let m = read_marks(&path).unwrap();
        assert_eq!(m.blobs["tidal"], (1, 3));
        assert!(m.signed_seen.contains("tidal"));
        note(2, 1);
        assert_eq!(read_marks(&path).unwrap().blobs["tidal"], (2, 1));
        // Forgotten for one service: the note that a signed copy was seen stays
        update_marks(&path, |m| {
            m.blobs.remove("tidal");
        })
        .unwrap();
        let m = read_marks(&path).unwrap();
        assert!(m.blobs.is_empty() && m.signed_seen.contains("tidal"));
        // The file is private
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        // Damaged JSON fails closed without touching the file; only an explicit recovery reset
        // after rotating the device key moves it aside. Healthy files are left untouched.
        assert_eq!(reset_damaged_marks(&path).unwrap(), None);
        let healthy = std::fs::read(&path).unwrap();
        std::fs::write(&path, b"{not json").unwrap();
        let err = read_marks(&path).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
        let err = update_marks(&path, |_| unreachable!("must not mutate damaged marks")).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
        assert_eq!(std::fs::read(&path).unwrap(), b"{not json");
        let aside = reset_damaged_marks(&path)
            .unwrap()
            .expect("damaged file moved aside");
        assert!(aside
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("marks.json.damaged-"));
        assert_eq!(std::fs::read(&aside).unwrap(), b"{not json");
        assert!(!path.exists());
        assert_eq!(read_marks(&path).unwrap(), Marks::default());
        assert_eq!(reset_damaged_marks(&path).unwrap(), None);
        std::fs::write(&path, &healthy).unwrap();
        assert_eq!(reset_damaged_marks(&path).unwrap(), None);
        assert_eq!(std::fs::read(&path).unwrap(), healthy);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_device_list_written_back_stays_within_its_limit() {
        use pm_appdata::vault::{ClientKey, Revoked};
        // Junk records that name no listed entry: dropped to make it fit
        let revoked = (0..20_000u32)
            .map(|i| Revoked {
                client_key: Some(ClientKey([(i % 250) as u8; 32])),
                grant_id: Some(format!("g{i}")),
                at: 1,
            })
            .collect();
        let mut ix = Index {
            revoked,
            ..Index::default()
        };
        assert!(serde_json::to_vec(&ix).unwrap().len() > spec::MAX_INDEX_BYTES);
        let body = index_body(&mut ix).unwrap();
        assert!(body.len() <= spec::MAX_INDEX_BYTES);
        assert!(ix.revoked.is_empty());
        // A small list is written as it is
        ix.revoked.push(Revoked {
            client_key: Some(ClientKey([1; 32])),
            grant_id: None,
            at: 1,
        });
        index_body(&mut ix).unwrap();
        assert_eq!(ix.revoked.len(), 1);
    }

    fn rand_suffix() -> String {
        ClientSecret::generate().public().to_hex()[..12].to_string()
    }

    #[cfg(unix)]
    #[test]
    fn the_client_key_file() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("vault").join("client.key");
        let a = load_or_create_client_secret(&p).unwrap();
        assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        // The same key on every start
        assert_eq!(load_or_create_client_secret(&p).unwrap().public(), a.public());
        // A file someone opened up is closed again
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(load_or_create_client_secret(&p).unwrap().public(), a.public());
        assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        // Something else in its place is refused, not replaced
        std::fs::write(&p, b"not a key").unwrap();
        assert!(load_or_create_client_secret(&p).is_err());
        assert_eq!(std::fs::read(&p).unwrap(), b"not a key");
    }
}
