//! Sync the local music data with the user's homeserver (ADR 0014).
//!
//! Push: every row the library marks unsynced is written as its v1 object
//! (`/{root}/social/v1/posts/`, `/{root}/music/v1/posts/`, `/priv/social/v1/bookmarks/`), an edit
//! as a new version; tombstones delete every copy and are purged. Collections and reviews keep
//! a private draft: every version is written under `/priv/`, and a public one is also published
//! (the same version copied under `/pub/`, pubky-social-specs `plan_publish`); making it private
//! removes the public copies. A listen lives under one root, the one the history setting picked:
//! a move writes it under the other root (its edit id above every version in either root) and
//! deletes the old copy. Pull: v1 objects under either root that the node does not have, or has
//! older, are imported, so a fresh node recovers its collections, reviews and listen history. The
//! first sync on a node also reads the old `/priv/pubky.app/` folders and moves what only they hold
//! to v1, without deleting them.

use crate::playlists::{now_micros, store};
use crate::types::SyncReport;
use pm_library::posts::PostStamp;
use pm_library::Library;
use pm_pubky::homeserver::{HomeserverError, ListBounds, NodeHomeserver};
use pm_pubky::schemas::post::{TYPE_ACTIVITY, TYPE_PLAYLIST, TYPE_REVIEW};
use pm_pubky::{v1, Bookmark, MusicContent, MusicPost, Network, Visibility};
use pubky::PubkySession;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

#[derive(Debug, thiserror::Error)]
pub enum SyncError {
    #[error(transparent)]
    Homeserver(#[from] HomeserverError),
    #[error("library: {0}")]
    Library(#[from] pm_library::LibraryError),
    #[error("storing pulled post: {0}")]
    Store(String),
    /// Another sign-in replaced this session while it was syncing: the pass ended before it
    /// wrote anything more of the old identity's.
    #[error("another sign-in replaced this session")]
    Replaced,
    /// The settings copy on the homeserver was left as it is (it could not be read before this
    /// node took it in, or a newer version wrote it): nothing was written.
    #[error("{0}")]
    HeldBack(String),
}

impl SyncError {
    /// The homeserver refused a write because the person's storage is full (507).
    pub fn is_full(&self) -> bool {
        matches!(self, SyncError::Homeserver(e) if pm_pubky::homeserver::is_full(e))
    }
}

pub struct PubkySync {
    homeserver: NodeHomeserver,
    session: PubkySession,
    z32: String,
    /// Set when the homeserver refused a path for lack of access.
    refused: std::sync::atomic::AtomicBool,
    /// One pass at a time (a manual sync and the background carry-on never overlap).
    pass: Arc<tokio::sync::Mutex<()>>,
    /// This handle among all the node's sessions (its first sync's activity names it).
    id: u64,
    /// Set when another sign-in replaced this session ([`crate::state::NodeState::set_sync`]):
    /// a pass still running writes nothing more, to the library or the homeserver.
    retired: std::sync::atomic::AtomicBool,
}

/// At most this many writes and deletes per sync pass: a big change (thousands of bookmarks from
/// an import) goes out in bounded batches with a pause between them, and every object is marked
/// synced as it lands, so a sync cut short carries on where it stopped.
pub const WRITES_PER_PASS: usize = 200;
/// At most this many v1 posts are read per sync pass (a listen history from another node can be
/// thousands); the rest come with the next passes.
pub const READS_PER_PASS: usize = 500;
/// The pause between two passes of a big sync.
pub const PASS_PAUSE: std::time::Duration = std::time::Duration::from_secs(2);

/// After a sign-in: publish the node record, restore the settings and run the first sync in the
/// background, with progress in [`crate::state::NodeState::sync_activity`] and the durations in
/// the log.
pub fn first_sync_in_background(s: &Arc<crate::state::NodeState>, sync: Arc<PubkySync>) {
    let s = s.clone();
    tokio::spawn(async move {
        let started = std::time::Instant::now();
        // Under the activity's lock: a session another sign-in replaced (retired before its
        // activity is reset, `NodeState::set_sync`) never writes the new one's activity
        let step = |s: &crate::state::NodeState, words: &str| {
            let mut a = s.sync_activity.lock().expect("sync activity");
            if sync.is_retired() {
                return;
            }
            a.owner = Some(sync.id());
            a.running = true;
            a.step = Some(words.to_string());
            if a.started_at.is_none() || a.finished_at.is_some() {
                a.started_at = Some(pm_library::db::now_unix());
                a.finished_at = None;
                a.error = None;
            }
        };
        step(&s, "Telling your other devices where this node is");
        match sync.publish_node_for(&s).await {
            Ok(()) => {}
            Err(SyncError::Replaced) => return,
            Err(e) => tracing::warn!("publishing the node record failed: {e}"),
        }
        step(&s, "Bringing your settings back");
        match sync.restore_settings(&s, true).await {
            Ok(Some(r)) => tracing::info!(?r, "settings restored from the homeserver"),
            Ok(None) => {}
            Err(SyncError::Replaced) => return,
            Err(e) => tracing::warn!("settings restore failed: {e}"),
        }
        if sync.is_retired() {
            return;
        }
        // The sign-ins in the person's vault, then every 15 minutes (vault_cache)
        crate::vault_cache::start(&s, sync.clone());
        step(&s, "Syncing your playlists, bookmarks and tags");
        let result = sync.sync(&s.library).await;
        let ms = started.elapsed().as_millis() as u64;
        // Replaced: the new sign-in's first sync is the one the page follows, and it may be
        // running right now; nothing of its activity is touched
        {
            let mut a = s.sync_activity.lock().expect("sync activity");
            // Replaced (whatever the pass returned): the new sign-in owns the activity now
            if sync.is_retired() {
                tracing::info!(ms, "first sync ended: another sign-in replaced this one");
                return;
            }
            a.running = false;
            a.step = None;
            a.finished_at = Some(pm_library::db::now_unix());
            a.ms = Some(ms);
            match &result {
                Ok(r) => {
                    a.last = Some(r.clone());
                    a.error = None;
                }
                Err(e) => a.error = Some(e.to_string()),
            }
        }
        match result {
            Ok(r) => {
                tracing::info!(
                    ms,
                    pushed = r.pushed,
                    pulled = r.pulled,
                    pending = r.pending,
                    "pubky sign-in: first sync done"
                );
                sync.carry_on(&s, &r);
            }
            Err(e) => tracing::warn!(ms, "first sync failed: {e}"),
        }
        let _ = sync.backup_settings(&s).await;
        crate::smart::retry_gone_feeds(&s).await;
        s.notify_library();
    });
}

/// Set once the node has moved its tags out of the old `pubky.app/tags/` folder.
const TAGS_MOVED: &str = "pubky.tags_moved";
/// Set once the node has queued its public collections to be written again with microsecond
/// times (pubky-music-specs, 2026-10-26).
const TIMES_IN_MICROS: &str = "pubky.times_in_micros";
/// Set once the node has moved its tags out of `/pub/pubky.music/tags/` to social v1 tags.
const TAGS_ON_V1: &str = "pubky.tags_social_v1";
/// Ids of the person's social v1 tags that are not on music or posts (other apps' tags): listed,
/// never downloaded again.
pub(crate) const TAGS_NOT_MUSIC: &str = "pubky.tags_not_music";
/// Tags on public post URIs not currently known as collections: JSON map `tag_id -> post_uri`.
const TAGS_SKIPPED_POSTS: &str = "pubky.tags_skipped_posts";
/// Last signed-in owner key (bare z32), used to identify own collection post URIs even while signed out.
pub(crate) const OWNER_Z32_KEY: &str = "pubky.owner_z32";
/// One-time migration: drop legacy id-only `TAGS_NOT_MUSIC` so skipped collection post tags carry
/// their target post URI in `TAGS_SKIPPED_POSTS`.
const TAGS_SKIPPED_MIGRATED: &str = "pubky.tags_skipped_v2";

/// What the owner reads when the session cannot reach every folder the node uses.
pub const RESIGN_NOTICE: &str = "This node needs your approval for new folders on your homeserver. Log out and log in again with Pubky Ring to give it.";

/// The bundled homeserver's key for the node record, from its admin API's `/info`; while that
/// doesn't answer, the key the record had (phones pick their default from it).
fn bundled_key(info: Result<serde_json::Value, crate::ApiError>, had: Option<String>) -> Option<String> {
    match info {
        Ok(v) => crate::bundled::status_from_info(&v).public_key,
        Err(e) => {
            tracing::warn!(
                "the bundled homeserver's key is not known now, the node record keeps the one it had: {}",
                e.message
            );
            had
        }
    }
}

/// The record that tells the owner's devices where this node is (ADR 0008): name, addresses and
/// version. Never a credential.
pub fn node_record(
    name: &str,
    api_url: &str,
    version: &str,
    iroh: Option<&str>,
    bundled_homeserver: Option<&str>,
) -> pm_pubky::homeserver::NodeRecord {
    pm_pubky::homeserver::NodeRecord {
        name: name.to_string(),
        api_url: api_url.to_string(),
        token: String::new(),
        version: version.to_string(),
        updated_at: now_micros(),
        iroh: iroh.unwrap_or("").to_string(),
        bundled_homeserver: bundled_homeserver.map(str::to_string),
    }
}

fn next_sync_id() -> u64 {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

impl PubkySync {
    /// Restore a session from an exported secret and prepare to sync.
    pub async fn connect(network: Network, secret: &str) -> Result<Self, HomeserverError> {
        let sync = Self::connect_with(NodeHomeserver::new(network)?, secret).await?;
        // Its own client (the CLI): the signed-in person is its owner
        sync.homeserver.set_owner(Some(sync.session.public_key()));
        Ok(sync)
    }

    /// The same with the node's shared client ([`crate::state::NodeState::homeserver`]).
    pub async fn connect_with(homeserver: NodeHomeserver, secret: &str) -> Result<Self, HomeserverError> {
        let session = homeserver.restore_session(secret.trim()).await?;
        let z32 = session.public_key().z32();
        Ok(Self {
            homeserver,
            session,
            z32,
            refused: Default::default(),
            pass: Default::default(),
            retired: Default::default(),
            id: next_sync_id(),
        })
    }

    /// Wrap an existing session (tests, or a sign-in flow handled elsewhere).
    pub fn from_session(homeserver: NodeHomeserver, session: PubkySession) -> Self {
        let z32 = session.public_key().z32();
        Self {
            homeserver,
            session,
            z32,
            refused: Default::default(),
            pass: Default::default(),
            retired: Default::default(),
            id: next_sync_id(),
        }
    }

    /// This handle among the node's sessions.
    pub fn id(&self) -> u64 {
        self.id
    }

    /// Another sign-in replaced this session: whatever pass is running ends before its next
    /// write, and the background loops stop.
    pub fn retire(&self) {
        self.retired.store(true, std::sync::atomic::Ordering::SeqCst);
    }

    pub fn is_retired(&self) -> bool {
        self.retired.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Checked before every write of a pass: [`SyncError::Replaced`] once retired.
    fn current(&self) -> Result<(), SyncError> {
        if self.is_retired() {
            return Err(SyncError::Replaced);
        }
        Ok(())
    }

    /// The library for a write by this pass, once this session is still the node's.
    fn lib<'a>(
        &self,
        library: &'a Arc<pm_library::LibraryLock>,
    ) -> Result<std::sync::MutexGuard<'a, Library>, SyncError> {
        // The lock first, then the check: a replacement made while this waited for the lock is
        // seen here, not only one made before it
        let lib = library.lock().expect("library poisoned");
        self.current()?;
        Ok(lib)
    }

    /// The folders the node asks for at sign-in that this session was not granted.
    pub fn missing_capabilities(&self) -> Vec<String> {
        pm_pubky::homeserver::missing_capabilities(
            &pm_pubky::homeserver::session_capabilities(&self.session),
            pm_pubky::homeserver::LOGIN_CAPABILITIES,
        )
    }

    /// The session must be approved again: it lacks folders, or the homeserver refused one.
    pub fn needs_resign(&self) -> bool {
        self.refused.load(std::sync::atomic::Ordering::Relaxed) || !self.missing_capabilities().is_empty()
    }

    /// Remember a refusal (an access 403 from the homeserver).
    pub fn note_refusal(&self) {
        self.refused.store(true, std::sync::atomic::Ordering::Relaxed);
    }

    pub fn session(&self) -> &PubkySession {
        &self.session
    }

    pub fn homeserver(&self) -> &NodeHomeserver {
        &self.homeserver
    }

    /// Tell the user's other devices where this node is (ADR 0008), starting remote access first
    /// when it is configured, so the record carries the node's iroh key (ADR 0013). The record holds
    /// no credential. One an older version wrote with the node's API token in it is replaced, and
    /// that token is then replaced too (`crate::access_token::retire_published`).
    pub async fn publish_node_for(&self, s: &crate::state::NodeState) -> Result<(), SyncError> {
        // One at a time: the record's old token is noted, the record rewritten and the token
        // retired as one step, so two publishes never replace the token twice
        static ONE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _one = ONE.lock().await;
        let iroh = s.ensure_remote().await;
        // Read first: the old record is overwritten only once what it held is noted
        let old = self.homeserver.read_node_record(&self.session).await?;
        if let Some(old) = &old {
            if !old.token.is_empty() {
                self.current()?;
                crate::access_token::note_published(s, &old.token)?;
            }
        }
        // The homeserver installed with the node, when it runs one (its key, from its admin API;
        // the record's until then when that doesn't answer now)
        let bundled = match s.bundled_homeserver() {
            Some(_) => bundled_key(
                crate::bundled::admin(s, reqwest::Method::GET, "/info", None).await,
                old.and_then(|o| o.bundled_homeserver),
            ),
            None => None,
        };
        self.current()?;
        self.publish_node(
            &s.name,
            &s.public_url,
            &s.version,
            iroh.as_deref(),
            bundled.as_deref(),
        )
        .await?;
        // Also after a failure or a restart since the note was made
        crate::access_token::retire_published(s).await;
        Ok(())
    }

    /// Tell the user's other devices where this node is (ADR 0008): its name, addresses and
    /// version, never a token.
    pub async fn publish_node(
        &self,
        name: &str,
        api_url: &str,
        version: &str,
        iroh: Option<&str>,
        bundled_homeserver: Option<&str>,
    ) -> Result<(), SyncError> {
        let record = node_record(name, api_url, version, iroh, bundled_homeserver);
        Ok(self
            .homeserver
            .publish_node_record(&self.session, &record)
            .await?)
    }

    /// One authenticated, bounded storage read for health checks (no inventory or stats).
    pub async fn probe_private_storage(&self) -> Result<(), SyncError> {
        Ok(self.homeserver.probe_private_storage(&self.session).await?)
    }

    pub async fn list_private_files(&self) -> Result<Vec<pm_pubky::homeserver::RemoteFile>, SyncError> {
        Ok(self.homeserver.list_private_files(&self.session).await?)
    }

    /// The same, no faster than `bytes_per_sec`.
    pub async fn upload_private_paced(
        &self,
        path: &str,
        bytes: Vec<u8>,
        bytes_per_sec: Option<u64>,
    ) -> Result<(), SyncError> {
        Ok(self
            .homeserver
            .upload_private_paced(&self.session, path, bytes, bytes_per_sec)
            .await?)
    }

    pub async fn upload_private(&self, path: &str, bytes: Vec<u8>) -> Result<(), SyncError> {
        Ok(self.homeserver.upload_private(&self.session, path, bytes).await?)
    }

    pub async fn download_private(&self, path: &str) -> Result<Vec<u8>, SyncError> {
        Ok(self.homeserver.download_private(&self.session, path).await?)
    }

    pub async fn download_private_to(
        &self,
        path: &str,
        dest: &std::path::Path,
        bytes_per_sec: Option<u64>,
        progress: impl FnMut(u64) -> bool,
    ) -> Result<u64, SyncError> {
        Ok(self
            .homeserver
            .download_private_to(&self.session, path, dest, bytes_per_sec, progress)
            .await?)
    }

    pub async fn stat_private(&self, path: &str) -> Result<Option<Option<u64>>, SyncError> {
        Ok(self.homeserver.stat_private(&self.session, path).await?)
    }

    pub async fn delete_private(&self, path: &str) -> Result<(), SyncError> {
        Ok(self.homeserver.delete_private(&self.session, path).await?)
    }

    /// The signed-in user's raw z32 key (52 characters, no `pubky` prefix: the form Odeion shows
    /// and writes; keys noted before 2026-12-14 may carry the prefix: compare with `same_key`).
    pub fn z32(&self) -> &str {
        &self.z32
    }

    /// One sync. A session the homeserver refuses (an old approval) ends with the plain
    /// [`RESIGN_NOTICE`] in the report and [`Self::needs_resign`] set, never a raw 403; the
    /// unsynced objects stay queued.
    pub async fn sync(&self, library: &Arc<pm_library::LibraryLock>) -> Result<SyncReport, SyncError> {
        let _one_at_a_time = self.pass.lock().await;
        {
            let lib = self.lib(library)?;
            crate::tags::before_sync(&lib);
        }
        let done = self.sync_once(library).await;
        // Another sign-in replaced this session meanwhile: that is the pass's answer, whatever its
        // last step said. This person is no longer the node's owner then, so a read of their own
        // public folders can fail for that alone (`NodeHomeserver::set_owner`).
        if self.is_retired() {
            crate::home::invalidate_owner_sections(&self.z32, &["following", "similar-people", "yours"]);
            return Err(SyncError::Replaced);
        }
        match done {
            Ok(mut report) => {
                if report.pulled > 0 || report.pushed > 0 || report.deleted > 0 {
                    crate::home::invalidate_owner_sections(
                        &self.z32,
                        &["following", "similar-people", "yours", "tag"],
                    );
                }
                if report
                    .errors
                    .iter()
                    .any(|e| e == RESIGN_NOTICE || is_forbidden(e))
                {
                    self.note_refusal();
                    report.errors.retain(|e| e != RESIGN_NOTICE && !is_forbidden(e));
                    report.errors.insert(0, RESIGN_NOTICE.to_string());
                }
                Ok(report)
            }
            Err(e) if is_forbidden(&e.to_string()) => {
                crate::home::invalidate_owner_sections(&self.z32, &["following", "similar-people", "yours"]);
                tracing::warn!("sync refused by the homeserver: {e}");
                self.note_refusal();
                Ok(SyncReport {
                    errors: vec![RESIGN_NOTICE.to_string()],
                    ..Default::default()
                })
            }
            Err(e) => {
                crate::home::invalidate_owner_sections(&self.z32, &["following", "similar-people", "yours"]);
                Err(e)
            }
        }
    }

    /// Carry on with what a sync left pending, a pass at a time with [`PASS_PAUSE`] between,
    /// until nothing is left, a pass makes no progress, or another session replaced this one.
    pub fn carry_on(self: &Arc<Self>, s: &Arc<crate::state::NodeState>, report: &SyncReport) {
        if report.pending == 0 {
            return;
        }
        tracing::info!(pending = report.pending, "syncing the rest in batches");
        let (me, s) = (self.clone(), s.clone());
        let mut left = report.pending;
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(PASS_PAUSE).await;
                if me.is_retired() {
                    break;
                }
                match me.sync(&s.library).await {
                    Ok(r) => {
                        if r.pulled > 0 || r.pushed > 0 || r.deleted > 0 {
                            s.notify_library();
                        }
                        if r.pending == 0 || r.pending >= left {
                            tracing::info!(pending = r.pending, "batched sync done");
                            break;
                        }
                        left = r.pending;
                    }
                    Err(SyncError::Replaced) => break,
                    Err(e) => {
                        tracing::warn!("batched sync stopped: {e}");
                        break;
                    }
                }
            }
        });
    }

    async fn sync_once(&self, library: &Arc<pm_library::LibraryLock>) -> Result<SyncReport, SyncError> {
        let mut report = SyncReport::default();
        let owner_z32 = raw_key(&self.z32);
        let migrated = {
            let lib = self.lib(library)?;
            if lib.get_setting(OWNER_Z32_KEY)?.as_deref() != Some(owner_z32) {
                lib.set_setting(OWNER_Z32_KEY, owner_z32)?;
            }
            lib.get_setting(V1_MIGRATED)?.is_some_and(|v| !v.is_empty())
        };

        // Tags: social v1 tags in /pub/social/v1/tags/ (ADR 0014; Nexus indexes a tag on an
        // external URL there as a resource tag), pushed and pulled the same way. Once per node
        // each older folder is moved there first: /pub/pubky.app/tags/ (read in full, it holds
        // other apps' tags too, so a sync that did it every time would cost hundreds of
        // requests), then /pub/pubky.music/tags/ (2026-10-21 to 2026-10-26).
        let mut moved_out = [false, false];
        for (k, (key, dir)) in [
            (TAGS_MOVED, pm_pubky::schemas::LEGACY_TAG_DIR),
            (TAGS_ON_V1, pm_pubky::schemas::TAG_DIR),
        ]
        .into_iter()
        .enumerate()
        {
            moved_out[k] = self.lib(library)?.get_setting(key)?.is_some();
            if moved_out[k] {
                continue;
            }
            self.current()?;
            match self
                .homeserver
                .move_tags_to_v1(&self.session, dir, &|| !self.is_retired())
                .await
            {
                Ok((moved, kept)) => {
                    if moved > 0 {
                        tracing::info!(moved, kept, from = dir, "tags moved to /pub/social/v1/tags/");
                        report.pushed += moved;
                    }
                    self.lib(library)?.set_setting(key, &now_micros().to_string())?;
                    moved_out[k] = true;
                }
                Err(e) => report.errors.push(tag_write_hint(format!(
                    "moving tags from {dir} to /pub/social/v1/tags/: {e}"
                ))),
            }
        }

        let io = SyncIo(self);
        sync_once_steps(
            &io,
            library,
            migrated,
            moved_out,
            &mut report,
            || self.pull_legacy(library),
            |known| async move {
                self.homeserver
                    .read_v1_bookmarks_except(&self.session, &known)
                    .await
            },
            || self.cleared_elsewhere(),
            || crate::test_hooks::pause(|| format!("sync.after_reads:{}", self.z32)),
        )
        .await?;
        self.sync_smart_prefs(library, &mut report).await?;
        Ok(report)
    }

    async fn sync_smart_prefs(
        &self,
        library: &Arc<pm_library::LibraryLock>,
        report: &mut SyncReport,
    ) -> Result<(), SyncError> {
        let _one = crate::prefs::owner_lock().lock().await;
        self.current()?;
        let owner = raw_key(&self.z32).to_string();
        let has_local = {
            let lib = self.lib(library)?;
            crate::smart::reconcile_adopted_smart_for_locked(&lib, Some(&owner))
                .map_err(|e| SyncError::Store(e.message))?;
            crate::prefs::switch_active_owner_storage_lib(&lib, &owner)
                .map_err(|e| SyncError::Store(e.message))?;
            crate::smart::owner_has_synced_data_for_lib(&lib, Some(&owner))
                .map_err(|e| SyncError::Store(e.message))?
        };
        let remote = match self.read_prefs().await {
            Ok(r) => r,
            Err(e) => {
                report.errors.push(e.to_string());
                return Ok(());
            }
        };
        self.current()?;
        if remote.is_none() && !has_local {
            return Ok(());
        }
        let rv_opt = remote
            .as_ref()
            .map(serde_json::to_value)
            .transpose()
            .map_err(|e| SyncError::Store(e.to_string()))?;
        let should_push = {
            let lib = self.lib(library)?;
            if let Some(ref rv) = rv_opt {
                match crate::smart::merge_owner_from_remote_prefs_for_lib(&lib, Some(&owner), rv) {
                    Ok(v) => v,
                    Err(e) if e.status == axum::http::StatusCode::INTERNAL_SERVER_ERROR => {
                        return Err(SyncError::Store(e.message));
                    }
                    Err(e) => {
                        report.errors.push(e.message);
                        return Ok(());
                    }
                }
            } else {
                crate::smart::owner_has_pending_prefs_for_lib(&lib, Some(&owner))
                    .map_err(|e| SyncError::Store(e.message))?
            }
        };
        if !should_push {
            return Ok(());
        }
        self.current()?;
        let out = {
            let lib = self.lib(library)?;
            let mut base = match remote.clone() {
                Some(r) => r,
                None => crate::prefs::load_owner_checked_lib(&lib, Some(&owner))
                    .map_err(|e| SyncError::Store(e.message))?,
            };
            let changed = match crate::smart::apply_owner_smart_to_prefs_for_lib(
                &lib,
                Some(&owner),
                &mut base,
                remote.as_ref(),
            ) {
                Ok(v) => v,
                Err(e) if e.status == axum::http::StatusCode::INTERNAL_SERVER_ERROR => {
                    return Err(SyncError::Store(e.message));
                }
                Err(e) => {
                    report.errors.push(e.message);
                    return Ok(());
                }
            };
            if changed || base.updated_at == 0 {
                let rem_at = remote.as_ref().map_or(0, |r| r.updated_at);
                let now_ms = (now_micros() / 1000) as u64;
                base.updated_at = base.updated_at.max(rem_at + 1).max(now_ms);
            }
            base
        };
        match self.write_prefs(&out).await {
            Ok(()) => {
                self.current()?;
                let lib = self.lib(library)?;
                crate::smart::mark_owner_smart_synced_for_lib(&lib, Some(&owner), &out)
                    .map_err(|e| SyncError::Store(e.message))?;
                let cur_local = crate::prefs::load_owner_checked_lib(&lib, Some(&owner))
                    .map_err(|e| SyncError::Store(e.message))?;
                let has_unsaved = lib
                    .get_setting("me.prefs_pending")?
                    .is_some_and(|v| !v.is_empty());
                if !has_unsaved && out.updated_at >= cur_local.updated_at {
                    crate::prefs::store_owner_from_sync_lib(&lib, Some(&owner), &out)
                        .map_err(|e| SyncError::Store(e.message))?;
                }
            }
            Err(e) => {
                report.errors.push(e.to_string());
            }
        }
        Ok(())
    }

    /// The old folders (`/priv/pubky.app/posts/`, `/priv/pubky.app/bookmarks/`), read until the
    /// migration has run on this node.
    async fn pull_legacy(&self, library: &Arc<pm_library::LibraryLock>) -> Result<usize, SyncError> {
        let mut pulled = 0;
        let remote_favs = self
            .homeserver
            .read_legacy_bookmarks(&self.z32, Visibility::Private, Some(&self.session))
            .await?;
        let remote = self
            .homeserver
            .read_music_posts(
                &self.z32,
                Visibility::Private,
                Some(&self.session),
                ListBounds::OWNER,
            )
            .await?;
        let lib = self.lib(library)?;
        for (_, f) in remote_favs {
            let url = f.uri.to_url();
            if lib.bookmark_by_uri(&url)?.is_none() {
                lib.add_bookmark(&f.id, &url, f.created_at)?;
                lib.mark_bookmark_synced(&f.id, now_micros())?;
                pulled += 1;
            }
        }
        for (path, post) in remote {
            let id = path.rsplit('/').next().unwrap_or("").to_string();
            if !matches!(post.content.type_name(), t if t == TYPE_PLAYLIST || t == TYPE_REVIEW) {
                continue;
            }
            let remote_updated = match &post.content {
                MusicContent::Playlist(p) => p.updated_at,
                other => other.created_micros(),
            };
            // (the same rule as for the new folders: nothing that waits to be pushed, a tombstone
            // too, is replaced)
            if pull_takes(remote_updated, lib.music_post_stamp(&id)?) {
                store(&lib, &post, &id, Visibility::Private).map_err(|e| SyncError::Store(e.message))?;
                lib.mark_music_post_synced(&id, now_micros())?;
                pulled += 1;
            }
        }
        Ok(pulled)
    }

    /// Write an object for this pass, never once another sign-in replaced this session.
    async fn write_object<T: serde::Serialize + Sync + ?Sized>(
        &self,
        path: &str,
        value: &T,
    ) -> Result<(), HomeserverError> {
        if self.is_retired() {
            return Err(HomeserverError::Transport(pm_pubky::homeserver::REPLACED.into()));
        }
        self.homeserver.write_object(&self.session, path, value).await
    }

    /// Delete, counting "already gone" as done.
    async fn delete_quietly(&self, path: &str) -> Result<(), HomeserverError> {
        // Never once another sign-in replaced this session (the pass ends at its next check)
        if self.is_retired() {
            return Err(HomeserverError::Transport(pm_pubky::homeserver::REPLACED.into()));
        }
        match self.homeserver.delete(&self.session, path).await {
            Err(HomeserverError::Pubky(e)) if e.to_string().contains("404") => Ok(()),
            other => other,
        }
    }
}

/// Set once this node has moved its music data to v1 (ADR 0014); until then every sync reads
/// the old folders first and queues what v1 lacks.
const V1_MIGRATED: &str = "pubky.v1_migrated";

/// This pass has written all it may.
fn spent(report: &SyncReport) -> bool {
    report.pushed + report.deleted >= WRITES_PER_PASS
}

/// The 52-character key, also out of the `pubky<z32>` form (accepted on input, and kept in
/// settings by nodes before 2026-12-14), as Nexus and Pinakes name people.
pub(crate) fn raw_key(z32: &str) -> &str {
    z32.strip_prefix("pubky").filter(|k| k.len() == 52).unwrap_or(z32)
}

/// Whether two keys name the same person, either written with or without the `pubky` prefix
/// (an account noted in a setting before 2026-12-14 has it).
pub(crate) fn same_key(a: &str, b: &str) -> bool {
    raw_key(a.trim()) == raw_key(b.trim())
}

fn is_pub(root: v1::Root) -> bool {
    root == v1::Root::Pub
}

#[async_trait::async_trait]
pub(crate) trait OwnerSyncIo: Send + Sync {
    fn z32(&self) -> &str;
    fn owner_z32(&self) -> &str {
        raw_key(self.z32())
    }
    fn owner_id(&self) -> Result<v1::PubkyId, SyncError> {
        v1::PubkyId::try_from(self.owner_z32()).map_err(|e| SyncError::Store(format!("signed-in key: {e}")))
    }
    fn check_current(&self) -> Result<(), SyncError>;
    async fn list_dir(
        &self,
        visibility: Visibility,
        dir: &str,
    ) -> Result<(Vec<String>, bool), HomeserverError>;
    async fn list_tree(
        &self,
        visibility: Visibility,
        dir: &str,
    ) -> Result<(Vec<String>, bool), HomeserverError>;
    async fn get_bytes(&self, visibility: Visibility, path: &str) -> Result<Vec<u8>, HomeserverError>;
    async fn write_json(&self, path: &str, value: &serde_json::Value) -> Result<(), HomeserverError>;
    async fn delete_quietly(&self, path: &str) -> Result<(), HomeserverError>;

    async fn list_dir_one(
        &self,
        visibility: Visibility,
        dir: &str,
    ) -> Result<(Vec<String>, bool), HomeserverError> {
        self.list_dir(visibility, dir).await
    }

    async fn has_public_post(&self, post_id: &str) -> pm_pubky::homeserver::PublicPostState {
        pm_pubky::homeserver::has_public_post_with(post_id, |dir| async move {
            let (entries, complete) = self.list_dir_one(Visibility::Public, &dir).await?;
            Ok(pm_pubky::homeserver::Listing { entries, complete })
        })
        .await
    }

    async fn v1_heads_with_deleted(
        &self,
        root: v1::Root,
        ns: &'static str,
    ) -> Result<(BTreeMap<String, v1::Head>, HashSet<String>, bool), HomeserverError> {
        let vis = if root == v1::Root::Pub {
            Visibility::Public
        } else {
            Visibility::Private
        };
        pm_pubky::homeserver::v1_heads_and_deleted_with(root, ns, |dir| async move {
            let (entries, complete) = self.list_tree(vis, &dir).await?;
            Ok(pm_pubky::homeserver::Listing { entries, complete })
        })
        .await
    }

    async fn read_music_tags_in_known(
        &self,
        known: &HashSet<String>,
        app_dir: bool,
        legacy_dir: bool,
        known_posts: &HashSet<String>,
    ) -> Result<pm_pubky::homeserver::RemoteTags, HomeserverError> {
        pm_pubky::homeserver::read_music_tags_in_known_with(
            known,
            app_dir,
            legacy_dir,
            known_posts,
            |dir| async move {
                let (entries, complete) = self.list_dir(Visibility::Public, &dir).await?;
                Ok(pm_pubky::homeserver::Listing { entries, complete })
            },
            |path| async move {
                self.check_current()
                    .map_err(|_| HomeserverError::Transport(pm_pubky::homeserver::REPLACED.into()))?;
                self.get_bytes(Visibility::Public, &path).await
            },
        )
        .await
    }
}

struct SyncIo<'a>(&'a PubkySync);

struct OwnedSyncIo(Arc<PubkySync>);

#[async_trait::async_trait]
impl OwnerSyncIo for SyncIo<'_> {
    fn z32(&self) -> &str {
        &self.0.z32
    }
    fn check_current(&self) -> Result<(), SyncError> {
        self.0.current()
    }
    async fn list_dir(
        &self,
        visibility: Visibility,
        dir: &str,
    ) -> Result<(Vec<String>, bool), HomeserverError> {
        self.0.check_listing(visibility, dir, true).await
    }
    async fn list_dir_one(
        &self,
        visibility: Visibility,
        dir: &str,
    ) -> Result<(Vec<String>, bool), HomeserverError> {
        let sess = (visibility == Visibility::Private).then_some(&self.0.session);
        let bounds = ListBounds {
            max_entries: 1,
            max_pages: 1,
            whole: false,
            deadline: std::time::Duration::from_secs(6),
            ..ListBounds::OWNER
        };
        let l = self
            .0
            .homeserver
            .list_entries(&self.0.z32, dir, visibility, sess, bounds)
            .await?;
        Ok((l.entries, l.complete))
    }
    async fn list_tree(
        &self,
        visibility: Visibility,
        dir: &str,
    ) -> Result<(Vec<String>, bool), HomeserverError> {
        self.0.check_listing(visibility, dir, false).await
    }
    async fn get_bytes(&self, visibility: Visibility, path: &str) -> Result<Vec<u8>, HomeserverError> {
        let sess = (visibility == Visibility::Private).then_some(&self.0.session);
        self.0
            .homeserver
            .get_bytes(&self.0.z32, path, visibility, sess)
            .await
    }
    async fn write_json(&self, path: &str, value: &serde_json::Value) -> Result<(), HomeserverError> {
        self.0.write_object(path, value).await
    }
    async fn delete_quietly(&self, path: &str) -> Result<(), HomeserverError> {
        self.0.delete_quietly(path).await
    }
}

#[async_trait::async_trait]
impl OwnerSyncIo for OwnedSyncIo {
    fn z32(&self) -> &str {
        &self.0.z32
    }
    fn check_current(&self) -> Result<(), SyncError> {
        self.0.current()
    }
    async fn list_dir(
        &self,
        visibility: Visibility,
        dir: &str,
    ) -> Result<(Vec<String>, bool), HomeserverError> {
        SyncIo(&self.0).list_dir(visibility, dir).await
    }
    async fn list_dir_one(
        &self,
        visibility: Visibility,
        dir: &str,
    ) -> Result<(Vec<String>, bool), HomeserverError> {
        SyncIo(&self.0).list_dir_one(visibility, dir).await
    }
    async fn list_tree(
        &self,
        visibility: Visibility,
        dir: &str,
    ) -> Result<(Vec<String>, bool), HomeserverError> {
        SyncIo(&self.0).list_tree(visibility, dir).await
    }
    async fn get_bytes(&self, visibility: Visibility, path: &str) -> Result<Vec<u8>, HomeserverError> {
        SyncIo(&self.0).get_bytes(visibility, path).await
    }
    async fn write_json(&self, path: &str, value: &serde_json::Value) -> Result<(), HomeserverError> {
        SyncIo(&self.0).write_json(path, value).await
    }
    async fn delete_quietly(&self, path: &str) -> Result<(), HomeserverError> {
        SyncIo(&self.0).delete_quietly(path).await
    }
}

impl PubkySync {
    async fn check_listing(
        &self,
        visibility: Visibility,
        dir: &str,
        shallow: bool,
    ) -> Result<(Vec<String>, bool), HomeserverError> {
        let sess = (visibility == Visibility::Private).then_some(&self.session);
        let l = if shallow {
            self.homeserver
                .list_entries(&self.z32, dir, visibility, sess, ListBounds::OWNER)
                .await?
        } else {
            self.homeserver
                .list_tree(&self.z32, dir, visibility, sess, ListBounds::OWNER)
                .await?
        };
        Ok((l.entries, l.complete))
    }
}

pub(crate) fn owner_io(s: &crate::state::NodeState) -> Option<Arc<dyn OwnerSyncIo>> {
    #[cfg(test)]
    if let Some(mock) = s.owner_hs.lock().expect("owner hs lock").clone() {
        return Some(mock);
    }
    s.sync_handle()
        .map(|h| Arc::new(OwnedSyncIo(h)) as Arc<dyn OwnerSyncIo>)
}

fn checked_lib<'a>(
    io: &dyn OwnerSyncIo,
    library: &'a pm_library::LibraryLock,
) -> Result<std::sync::MutexGuard<'a, pm_library::Library>, SyncError> {
    let lib = library.lock().expect("library poisoned");
    io.check_current()?;
    Ok(lib)
}

async fn io_leave_other_root(
    io: &dyn OwnerSyncIo,
    root: v1::Root,
    ns: &'static str,
    id: &str,
    heads: &mut Heads,
) -> Result<(), String> {
    let other = if root == v1::Root::Pub {
        v1::Root::Priv
    } else {
        v1::Root::Pub
    };
    for path in heads.take_in(other, ns, id) {
        io.delete_quietly(&path)
            .await
            .map_err(|e| format!("delete {path}: {e}"))?;
    }
    Ok(())
}

async fn io_publish_or_unpublish(
    io: &dyn OwnerSyncIo,
    post: &v1::V1Post,
    public: bool,
    id: &str,
    private_path: &str,
    owner: &v1::PubkyId,
    heads: &mut Heads,
) -> Result<(), String> {
    let ns = post.namespace();
    let v1::V1Post::Social(social) = post else {
        return Ok(());
    };
    if !public {
        for path in heads.take_in(v1::Root::Pub, ns, id) {
            io.delete_quietly(&path)
                .await
                .map_err(|e| format!("unpublish {path}: {e}"))?;
        }
        return Ok(());
    }
    let Some((_, edit_id)) = v1::parse_version(private_path) else {
        return Err(format!("{id}: not a version path: {private_path}"));
    };
    let (dest, body) =
        v1::publish_plan(social, id, &edit_id, owner).map_err(|e| format!("publish {id}: {e}"))?;
    let val = serde_json::to_value(&body).map_err(|e| format!("encode {dest}: {e}"))?;
    io.write_json(&dest, &val)
        .await
        .map_err(|e| format!("write {dest}: {e}"))?;
    heads.record(v1::Root::Pub, ns, id, &dest);
    Ok(())
}

/// Push a single playlist (draft + public copy if public) immediately on Share so `PUT /v1/tags`
/// sees `has_public_post == Yes` without waiting for a background sync cycle. Returns whether it
/// succeeded cleanly (leaving the row synced).
pub(crate) async fn push_single_playlist(
    io: &dyn OwnerSyncIo,
    library: &Arc<pm_library::LibraryLock>,
    id: &str,
) -> bool {
    let Ok(owner) = io.owner_id() else {
        return false;
    };
    let row = match checked_lib(io, library) {
        Ok(lib) => match lib.get_music_post(id) {
            Ok(Some(r)) if !r.deleted => r,
            _ => return false,
        },
        Err(_) => return false,
    };
    let mut heads = Heads::default();
    for root in [v1::Root::Priv, v1::Root::Pub] {
        let vis = if root == v1::Root::Pub {
            Visibility::Public
        } else {
            Visibility::Private
        };
        let dir = format!("{}{id}/", v1::posts_dir(root, v1::SOCIAL_NAMESPACE));
        let Ok((entries, true)) = io.list_dir(vis, &dir).await else {
            return false;
        };
        if root == v1::Root::Priv {
            heads.deleted.extend(v1::deleted_marks(entries.iter().cloned()));
        }
        heads
            .posts
            .insert((is_pub(root), v1::SOCIAL_NAMESPACE), v1::heads(entries));
    }
    if heads.is_deleted(id) {
        if let Ok(lib) = checked_lib(io, library) {
            if row.visibility == "public" {
                let _ = crate::playlists::add_closed_deleted(&lib, Some(io.owner_z32()), id);
            }
            let now = now_micros();
            let _ = lib.delete_music_post(id, now);
            let _ = lib.mark_music_post_synced(id, now);
            let _ = crate::playlists::set_local_ids(&lib, id, &[]);
            let _ = crate::playlists::set_base_id(&lib, id, None);
            let _ = crate::playlists::set_share_pending(&lib, Some(io.owner_z32()), id, false);
        }
        return false;
    }
    let mut rep = SyncReport::default();
    let _ = push_one_post(io, library, &row, &owner, &mut heads, &mut rep).await;
    rep.errors.is_empty() && rep.pushed > 0
}

struct OwnerDeleteIo<'a> {
    io: &'a dyn OwnerSyncIo,
    pub_failed: bool,
}

impl pm_pubky::collections_util::CollectionDeleteIo for OwnerDeleteIo<'_> {
    type Error = HomeserverError;

    fn delete_path(&mut self, path: String) -> futures_util::future::BoxFuture<'_, Result<(), Self::Error>> {
        Box::pin(async move {
            let res = self.io.delete_quietly(&path).await;
            if res.is_err() && path.starts_with("/pub/") {
                self.pub_failed = true;
            }
            res
        })
    }

    fn write_mark(
        &mut self,
        path: String,
        body: serde_json::Value,
    ) -> futures_util::future::BoxFuture<'_, Result<(), Self::Error>> {
        Box::pin(async move { self.io.write_json(&path, &body).await })
    }

    fn is_full(&self, err: &Self::Error) -> bool {
        pm_pubky::homeserver::is_full(err)
    }
}

/// Delete public (and optionally private) versions of `id` on the homeserver, then ask
/// `has_public_post(&id)` right before removing remote/local tags for `id`.
pub(crate) async fn unpublish_and_clean_post(
    io: &dyn OwnerSyncIo,
    library: &Arc<pm_library::LibraryLock>,
    id: &str,
    also_private: bool,
) {
    let owner_z32 = io.owner_z32();
    let mut pub_delete_failed = false;
    let mut delete_failed = false;
    let pub_dir = format!("{}{id}/", v1::posts_dir(v1::Root::Pub, v1::SOCIAL_NAMESPACE));
    let mut pub_paths = match io.list_dir(Visibility::Public, &pub_dir).await {
        Ok((entries, true)) => entries,
        Ok((_, false)) | Err(_) => {
            pub_delete_failed = true;
            delete_failed = true;
            Vec::new()
        }
    };
    if also_private {
        if !pub_delete_failed {
            pub_paths.push(MusicPost::path(id, Visibility::Public));
        }
        let priv_dir = format!("{}{id}/", v1::posts_dir(v1::Root::Priv, v1::SOCIAL_NAMESPACE));
        if let Ok((mut priv_paths, true)) = io.list_dir(Visibility::Private, &priv_dir).await {
            if !pub_delete_failed {
                priv_paths.push(MusicPost::path(id, Visibility::Private));
                let mut del_io = OwnerDeleteIo {
                    io,
                    pub_failed: false,
                };
                if pm_pubky::collections_util::delete_collection(&mut del_io, id, pub_paths, priv_paths)
                    .await
                    .is_err()
                {
                    delete_failed = true;
                    if del_io.pub_failed
                        || io.has_public_post(id).await != pm_pubky::homeserver::PublicPostState::No
                    {
                        pub_delete_failed = true;
                    }
                }
            } else {
                delete_failed = true;
            }
        } else {
            for p in pub_paths {
                if io.delete_quietly(&p).await.is_err() {
                    pub_delete_failed = true;
                }
            }
            delete_failed = true;
        }
    } else {
        for p in pub_paths {
            if io.delete_quietly(&p).await.is_err() {
                pub_delete_failed = true;
                delete_failed = true;
            }
        }
    }
    if let Ok(lib) = checked_lib(io, library) {
        let next = if pub_delete_failed {
            crate::playlists::is_unpublish_pending(&lib, id)
        } else {
            false
        };
        let _ = crate::playlists::set_unpublish_pending(&lib, Some(owner_z32), id, next);
    }
    if !also_private && !delete_failed {
        let _ = push_single_playlist(io, library, id).await;
    }
    if delete_failed {
        return;
    }
    let mut rep = SyncReport::default();
    let _ = pull_and_clean_tags(io, library, false, false, false, Some(id), &mut rep).await;
}

async fn owner_lock_and_io(
    s: &crate::state::NodeState,
) -> Option<(tokio::sync::OwnedMutexGuard<()>, Arc<dyn OwnerSyncIo>)> {
    #[cfg(test)]
    {
        let mock = s.owner_hs.lock().expect("owner hs lock").clone();
        if let Some(mock) = mock {
            let pass = s.owner_hs_pass.clone().lock_owned().await;
            return Some((pass, mock));
        }
    }
    let h = s.sync_handle()?;
    let pass = h.pass.clone().lock_owned().await;
    if h.is_retired() {
        return None;
    }
    Some((pass, Arc::new(OwnedSyncIo(h))))
}

/// Spawn the homeserver press step for `id` (Share, Make private, or Delete) and wait at most
/// `wait` for completion without cancelling the task if `wait` elapses (`s M3`, `FIX-r4` 1, 3).
pub(crate) async fn sync_playlist_press(
    s: Arc<crate::state::NodeState>,
    id: String,
    wait: std::time::Duration,
) {
    let rx = spawn_playlist_hs_task(s, id);
    let _ = tokio::time::timeout(wait, rx).await;
}

/// Fire-and-forget version for Subsonic (`deletePlaylist` / `public=false`).
pub(crate) fn sync_playlist_press_bg(s: Arc<crate::state::NodeState>, id: String) {
    drop(spawn_playlist_hs_task(s, id));
}

fn mark_old_public_collections_once(lib: &pm_library::Library) -> Result<(), SyncError> {
    if lib.get_setting(TIMES_IN_MICROS)?.is_none() {
        for row in lib.list_music_posts(Some(TYPE_PLAYLIST))? {
            if row.visibility == "public" && row.synced_at.is_some() {
                lib.mark_music_post_unsynced(&row.id)?;
            }
        }
        lib.set_setting(TIMES_IN_MICROS, &now_micros().to_string())?;
    }
    Ok(())
}

fn spawn_playlist_hs_task(s: Arc<crate::state::NodeState>, id: String) -> tokio::sync::oneshot::Receiver<()> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        if let Some((_pass, io)) = owner_lock_and_io(&s).await {
            if let Ok(lib) = checked_lib(io.as_ref(), &s.library) {
                let _ = mark_old_public_collections_once(&lib);
            }
            let state = match checked_lib(io.as_ref(), &s.library) {
                Ok(lib) => match lib.get_music_post(&id) {
                    Ok(Some(row)) if !row.deleted => Some(row.visibility),
                    Ok(_) => None,
                    Err(_) => {
                        let _ = tx.send(());
                        return;
                    }
                },
                Err(_) => {
                    let _ = tx.send(());
                    return;
                }
            };
            match state.as_deref() {
                Some("public") => {
                    if let Ok(lib) = checked_lib(io.as_ref(), &s.library) {
                        let _ =
                            crate::playlists::set_unpublish_pending(&lib, Some(io.owner_z32()), &id, false);
                    }
                    let _ = push_single_playlist(io.as_ref(), &s.library, &id).await;
                }
                Some(_) => {
                    unpublish_and_clean_post(io.as_ref(), &s.library, &id, false).await;
                }
                None => {
                    unpublish_and_clean_post(io.as_ref(), &s.library, &id, true).await;
                }
            }
            s.notify_library();
        }
        let _ = tx.send(());
    });
    rx
}

type DeferredOwnTags = (Vec<(pm_library::TagRow, String)>, Vec<pm_library::TagRow>);

async fn push_ordinary_tags(
    io: &dyn OwnerSyncIo,
    library: &pm_library::LibraryLock,
    report: &mut SyncReport,
) -> Result<DeferredOwnTags, SyncError> {
    let owner_z32 = io.owner_z32();
    let pending = checked_lib(io, library)?.unsynced_tags()?;
    let total = pending.len();
    let mut not_written: HashSet<String> = HashSet::new();
    let mut deferred_own_tags: Vec<(pm_library::TagRow, String)> = Vec::new();
    let mut deferred_own_deletes: Vec<pm_library::TagRow> = Vec::new();
    for (done, row) in pending.into_iter().enumerate() {
        if spent(report) {
            report.pending += total - done;
            break;
        }
        io.check_current()?;
        if !row.deleted {
            if let Some(post_id) = crate::playlists::own_post_id(&row.uri, owner_z32) {
                not_written.insert(row.uri.clone());
                deferred_own_tags.push((row, post_id));
                continue;
            }
        }
        if row.deleted && not_written.contains(&row.uri) {
            if crate::playlists::own_post_id(&row.uri, owner_z32).is_some() {
                deferred_own_deletes.push(row);
            }
            continue;
        }
        if row.deleted {
            for old in [
                format!("{}{}", pm_pubky::schemas::LEGACY_TAG_DIR, row.id),
                pm_pubky::schemas::app_tag_path(&row.id),
            ] {
                io.check_current()?;
                let _ = io.delete_quietly(&old).await;
            }
            io.check_current()?;
            let path = format!("{}{}.json", v1::tags_dir(), row.id);
            match io.delete_quietly(&path).await {
                Ok(()) => report.deleted += 1,
                Err(e) => {
                    report.errors.push(format!("delete {path}: {e}"));
                    continue;
                }
            }
        } else {
            let (tag, id, path) = match v1::music_tag(&row.uri, &row.label, row.created_at) {
                Ok(t) => t,
                Err(e) => {
                    report
                        .errors
                        .push(format!("tag {} on {}: {e}", row.label, row.uri));
                    not_written.insert(row.uri.clone());
                    continue;
                }
            };
            if id != row.id {
                report.errors.push(format!(
                    "tag {} on {}: id {} is not {id}",
                    row.label, row.uri, row.id
                ));
                not_written.insert(row.uri.clone());
                continue;
            }
            let val = serde_json::to_value(&tag).map_err(|e| SyncError::Store(e.to_string()))?;
            if let Err(e) = io.write_json(&path, &val).await {
                report.errors.push(tag_write_hint(format!("write {path}: {e}")));
                not_written.insert(row.uri.clone());
                continue;
            }
            report.pushed += 1;
        }
        checked_lib(io, library)?.mark_tag_pushed(&row.id, row.deleted, now_micros())?;
    }
    Ok((deferred_own_tags, deferred_own_deletes))
}

#[allow(clippy::too_many_arguments)]
async fn sync_once_steps<FP, FutP, FB, FutB, FC, FutC, FT, FutT>(
    io: &dyn OwnerSyncIo,
    library: &Arc<pm_library::LibraryLock>,
    migrated: bool,
    moved_out: [bool; 2],
    report: &mut SyncReport,
    pull_legacy_fn: FP,
    read_bookmarks_fn: FB,
    cleared_fn: FC,
    pause_fn: FT,
) -> Result<(), SyncError>
where
    FP: FnOnce() -> FutP,
    FutP: std::future::Future<Output = Result<usize, SyncError>>,
    FB: FnOnce(std::collections::HashMap<String, (String, i64)>) -> FutB,
    FutB: std::future::Future<Output = Result<Vec<(String, String, i64)>, HomeserverError>>,
    FC: FnOnce() -> FutC,
    FutC: std::future::Future<Output = Option<i64>>,
    FT: FnOnce() -> FutT,
    FutT: std::future::Future<Output = ()>,
{
    // Push ordinary tags before reading legacy folders or v1 bookmarks so a 403/error there
    // never stops ordinary tags from going out (`s L2`), and reuse the pushed batch inside
    // `sync_posts_and_tags_with` so one pass pushes ordinary tags once.
    let pre_pushed = push_ordinary_tags(io, library, report).await?;

    // Before the move to v1 (ADR 0014): what only the old folders have comes in first, so a
    // fresh node recovers everything. If legacy read fails here, abort the pass instead of
    // pushing local collections over newer remote edits in legacy folders (`s M4`).
    if !migrated {
        report.pulled += pull_legacy_fn().await?;
    }

    // Bookmarks the node has are listed, not downloaded again
    let known_favs: std::collections::HashMap<String, (String, i64)> = checked_lib(io, library)?
        .list_bookmarks()?
        .into_iter()
        .filter_map(|f| {
            let path = v1::bookmark_path(&f.uri).ok()?;
            Some((path.rsplit('/').next()?.to_string(), (f.uri, f.created_at)))
        })
        .collect();
    let remote_favs = match read_bookmarks_fn(known_favs).await {
        Ok(favs) => Some(favs),
        Err(e) if is_forbidden(&e.to_string()) => return Err(e.into()),
        Err(e) => {
            io.check_current()?;
            report.errors.push(format!("reading bookmarks: {e}"));
            None
        }
    };
    let cleared_elsewhere = cleared_fn().await;
    pause_fn().await;

    sync_posts_and_tags_with(
        io,
        library,
        migrated,
        !moved_out[1],
        !moved_out[0],
        cleared_elsewhere,
        remote_favs.as_deref(),
        Some(pre_pushed),
        report,
    )
    .await
}

/// One coordinated pass over tags, v1 heads, post pushes, bookmark pushes, post pulls, deferred
/// own-collection tags, and closed-collection tag cleanup.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn sync_posts_and_tags(
    io: &dyn OwnerSyncIo,
    library: &Arc<pm_library::LibraryLock>,
    migrated: bool,
    app_dir: bool,
    legacy_dir: bool,
    cleared_elsewhere: Option<i64>,
    remote_favs: Option<&[(String, String, i64)]>,
    report: &mut SyncReport,
) -> Result<(), SyncError> {
    sync_posts_and_tags_with(
        io,
        library,
        migrated,
        app_dir,
        legacy_dir,
        cleared_elsewhere,
        remote_favs,
        None,
        report,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn sync_posts_and_tags_with(
    io: &dyn OwnerSyncIo,
    library: &Arc<pm_library::LibraryLock>,
    migrated: bool,
    app_dir: bool,
    legacy_dir: bool,
    cleared_elsewhere: Option<i64>,
    remote_favs: Option<&[(String, String, i64)]>,
    pre_pushed: Option<DeferredOwnTags>,
    report: &mut SyncReport,
) -> Result<(), SyncError> {
    let owner = io.owner_id()?;

    let (deferred_own_tags, deferred_own_deletes) = match pre_pushed {
        Some(pushed) => pushed,
        None => push_ordinary_tags(io, library, report).await?,
    };

    let mut heads = Heads::default();
    for root in [v1::Root::Priv, v1::Root::Pub] {
        for ns in [v1::SOCIAL_NAMESPACE, pubky_music_specs::MUSIC_NAMESPACE] {
            let (found, deleted, complete) = io.v1_heads_with_deleted(root, ns).await?;
            if !complete {
                return Err(HomeserverError::Cut {
                    dir: v1::posts_dir(root, ns),
                }
                .into());
            }
            heads.posts.insert((is_pub(root), ns), found);
            heads.deleted.extend(deleted);
        }
    }

    if !migrated {
        let lib = checked_lib(io, library)?;
        let mut queued = 0;
        for row in lib.list_music_posts(None)? {
            if !heads.has(&row.id) && !heads.is_deleted(&row.id) {
                lib.mark_music_post_unsynced(&row.id)?;
                queued += 1;
            }
        }
        if let Some(favs) = remote_favs {
            let on_v1: HashSet<String> = favs.iter().map(|(_, u, _)| u.clone()).collect();
            for f in lib.list_bookmarks()? {
                if !on_v1.contains(&f.uri) {
                    lib.mark_bookmark_unsynced(&f.id)?;
                    queued += 1;
                }
            }
        }
        if queued > 0 {
            tracing::info!(queued, "moving music data to social/v1 and music/v1");
        }
    }

    {
        let lib = checked_lib(io, library)?;
        mark_old_public_collections_once(&lib)?;
        for row in lib.list_music_posts(Some(pm_pubky::schemas::post::TYPE_PLAYLIST))? {
            if heads.is_deleted(&row.id) {
                if row.visibility == "public" {
                    let _ = crate::playlists::add_closed_deleted(&lib, Some(io.owner_z32()), &row.id);
                }
                let now = now_micros();
                lib.delete_music_post(&row.id, now)?;
                lib.mark_music_post_synced(&row.id, now)?;
                let _ = crate::playlists::set_local_ids(&lib, &row.id, &[]);
                let _ = crate::playlists::set_base_id(&lib, &row.id, None);
                let _ = crate::playlists::set_share_pending(&lib, Some(io.owner_z32()), &row.id, false);
            } else if !row.deleted && row.synced_at.is_some() && !heads.has(&row.id) {
                lib.mark_music_post_unsynced(&row.id)?;
                let _ = crate::playlists::set_base_id(&lib, &row.id, None);
            } else if !row.deleted
                && row.synced_at.is_some_and(|sa| row.updated_at <= sa)
                && crate::playlists::base_id(&lib, &row.id).is_none()
            {
                if let Some(rh) = heads
                    .posts
                    .get(&(false, v1::SOCIAL_NAMESPACE))
                    .and_then(|m| m.get(&row.id))
                {
                    if rh.edited_micros() <= row.synced_at.unwrap() {
                        let _ = crate::playlists::set_base_id(&lib, &row.id, Some(&rh.edit_id));
                    }
                }
            }
        }
    }
    for id in heads.deleted.iter().cloned().collect::<Vec<_>>() {
        for path in heads.take_all(&id) {
            let _ = io.delete_quietly(&path).await;
        }
    }

    let post_errs_before = report.errors.len();
    push_posts(io, library, &owner, &mut heads, report).await?;
    let removed_favs = push_bookmarks(io, library, report).await?;
    let pull_collections_ok = pull_v1(io, library, &heads, cleared_elsewhere, report).await?;
    let collections_complete = pull_collections_ok && report.errors.len() == post_errs_before;

    {
        let lib = checked_lib(io, library)?;
        if let Some(favs) = remote_favs {
            for (_, url, created_at) in favs {
                if removed_favs.contains(url) || lib.bookmark_by_uri(url)?.is_some() {
                    continue;
                }
                let id = Bookmark::id_of(url);
                lib.add_bookmark(&id, url, *created_at)?;
                lib.mark_bookmark_synced(&id, now_micros())?;
                report.pulled += 1;
            }
        }
        if !migrated && report.errors.is_empty() && report.pending == 0 {
            lib.set_setting(V1_MIGRATED, &now_micros().to_string())?;
            tracing::info!("music data is on social/v1 and music/v1");
        }
    }

    finish_deferred_own_tags(io, library, deferred_own_tags, deferred_own_deletes, report).await?;
    pull_and_clean_tags(
        io,
        library,
        collections_complete,
        app_dir,
        legacy_dir,
        None,
        report,
    )
    .await?;
    Ok(())
}

async fn push_one_post(
    io: &dyn OwnerSyncIo,
    library: &pm_library::LibraryLock,
    row: &pm_library::posts::MusicPostRow,
    owner: &v1::PubkyId,
    heads: &mut Heads,
    report: &mut SyncReport,
) -> Result<bool, SyncError> {
    let public = row.visibility == "public";
    let mut effective_public = public;
    let mut merged_content: Option<MusicContent> = None;
    let orig_stamp = (row.updated_at, row.synced_at, row.deleted);
    let moves = row.kind == TYPE_ACTIVITY;
    let root = if moves && public {
        v1::Root::Pub
    } else {
        v1::Root::Priv
    };
    let mut mark_row = row.clone();
    if row.deleted {
        if row.kind == pm_pubky::schemas::post::TYPE_PLAYLIST {
            let mut pub_paths = heads.take_in(v1::Root::Pub, v1::SOCIAL_NAMESPACE, &row.id);
            pub_paths.push(MusicPost::path(&row.id, Visibility::Public));
            let mut priv_paths = heads.take_in(v1::Root::Priv, v1::SOCIAL_NAMESPACE, &row.id);
            priv_paths.push(MusicPost::path(&row.id, Visibility::Private));
            pub_paths.extend(heads.take_in(v1::Root::Pub, pubky_music_specs::MUSIC_NAMESPACE, &row.id));
            priv_paths.extend(heads.take_in(v1::Root::Priv, pubky_music_specs::MUSIC_NAMESPACE, &row.id));
            let mut del_io = OwnerDeleteIo {
                io,
                pub_failed: false,
            };
            if let Err(e) =
                pm_pubky::collections_util::delete_collection(&mut del_io, &row.id, pub_paths, priv_paths)
                    .await
            {
                report.errors.push(format!("delete {}: {e}", row.id));
                return Ok(false);
            }
            heads.deleted.insert(row.id.clone());
            report.deleted += 1;
        } else {
            let mut paths = vec![
                MusicPost::path(&row.id, Visibility::Public),
                MusicPost::path(&row.id, Visibility::Private),
            ];
            paths.extend(heads.take_all(&row.id));
            let mut failed = false;
            for path in &paths {
                if let Err(e) = io.delete_quietly(path).await {
                    report.errors.push(format!("delete {path}: {e}"));
                    failed = true;
                }
            }
            if failed {
                return Ok(false);
            }
            report.deleted += 1;
        }
    } else {
        if row.kind == pm_pubky::schemas::post::TYPE_PLAYLIST && heads.is_deleted(&row.id) {
            let lib = checked_lib(io, library)?;
            if public {
                let _ = crate::playlists::add_closed_deleted(&lib, Some(io.owner_z32()), &row.id);
            }
            let now = now_micros();
            lib.delete_music_post(&row.id, now)?;
            lib.mark_music_post_synced(&row.id, now)?;
            let _ = crate::playlists::set_local_ids(&lib, &row.id, &[]);
            let _ = crate::playlists::set_base_id(&lib, &row.id, None);
            let _ = crate::playlists::set_share_pending(&lib, Some(io.owner_z32()), &row.id, false);
            return Ok(false);
        }
        let mut content = match serde_json::from_str::<pubky_app_specs::PubkyAppPost>(&row.json)
            .map_err(|e| e.to_string())
            .and_then(|p| MusicPost::from_post(p, Some(&row.id)).map_err(|e| e.to_string()))
        {
            Ok(Some(post)) => post.content,
            Ok(None) => return Ok(false),
            Err(e) => {
                report.errors.push(format!("{}: stored json: {e}", row.id));
                return Ok(false);
            }
        };
        if let MusicContent::Playlist(local_pl) = &content {
            let (local_base, share_pending, unpublish_pending) = {
                let lib = checked_lib(io, library)?;
                (
                    crate::playlists::base_id(&lib, &row.id),
                    crate::playlists::is_share_pending(&lib, &row.id),
                    crate::playlists::is_unpublish_pending(&lib, &row.id),
                )
            };
            if !public && unpublish_pending {
                for path in heads.take_in(v1::Root::Pub, v1::SOCIAL_NAMESPACE, &row.id) {
                    if let Err(e) = io.delete_quietly(&path).await {
                        let msg = format!("unpublish {path}: {e}");
                        let stop = is_forbidden(&msg);
                        report.errors.push(namespace_hint(msg));
                        return Ok(stop);
                    }
                }
                let lib = checked_lib(io, library)?;
                if lib.music_post_stamp(&row.id)? == Some(orig_stamp) {
                    let _ =
                        crate::playlists::set_unpublish_pending(&lib, Some(io.owner_z32()), &row.id, false);
                }
            }
            let priv_head = heads
                .posts
                .get(&(false, v1::SOCIAL_NAMESPACE))
                .and_then(|m| m.get(&row.id))
                .cloned();
            if let (Some(rh), Some(base_eid)) = (priv_head.as_ref(), local_base.as_deref()) {
                if rh.edit_id != base_eid {
                    let bytes = match io.get_bytes(Visibility::Private, &rh.path).await {
                        Ok(b) => b,
                        Err(e) => {
                            report.errors.push(format!("{}: read {}: {e}", row.id, rh.path));
                            return Ok(false);
                        }
                    };
                    let Some(rem_pl) = v1::read_own_playlist(&bytes, &row.id, &rh.edit_id) else {
                        report
                            .errors
                            .push(format!("{}: remote playlist unreadable", row.id));
                        return Ok(false);
                    };
                    let base = if let Some(base_path) = rh
                        .versions
                        .iter()
                        .find(|p| v1::parse_version(p).is_some_and(|(_, eid)| eid == base_eid))
                    {
                        match io.get_bytes(Visibility::Private, base_path).await {
                            Ok(b) => match v1::read_own_playlist(&b, &row.id, base_eid) {
                                Some(pl) => Some(pl),
                                None => {
                                    report
                                        .errors
                                        .push(format!("{}: base playlist unreadable", row.id));
                                    return Ok(false);
                                }
                            },
                            Err(e) if e.is_not_found() => None,
                            Err(e) => {
                                report
                                    .errors
                                    .push(format!("{}: read base {base_path}: {e}", row.id));
                                return Ok(false);
                            }
                        }
                    } else {
                        None
                    };
                    if checked_lib(io, library)?.music_post_stamp(&row.id)? != Some(orig_stamp) {
                        return Ok(false);
                    }
                    let merged =
                        pm_pubky::collections_util::merge_playlists(base.as_ref(), local_pl, &rem_pl);
                    let pub_head = heads
                        .posts
                        .get(&(true, v1::SOCIAL_NAMESPACE))
                        .and_then(|m| m.get(&row.id));
                    effective_public = if unpublish_pending {
                        false
                    } else if public && share_pending {
                        true
                    } else if public {
                        pub_head.is_some()
                    } else {
                        pub_head.is_some_and(|ph| ph.edit_id == rh.edit_id)
                    };
                    content = MusicContent::Playlist(merged);
                    merged_content = Some(content.clone());
                }
            }
        }
        match v1::to_v1(&content) {
            Ok(post) => {
                let ns = post.namespace();
                let head = if moves {
                    heads.newest_edit_id(ns, &row.id)
                } else {
                    heads.edit_id(root, ns, &row.id)
                };
                let path = match post.version_path(&row.id, head.as_deref(), root, owner) {
                    Ok(p) => p,
                    Err(e) => {
                        report.errors.push(format!("{}: {e}", row.id));
                        return Ok(false);
                    }
                };
                if let Err(e) = io.write_json(&path, &post.to_json()).await {
                    let msg = format!("write {path}: {e}");
                    let stop = is_forbidden(&msg);
                    report.errors.push(namespace_hint(msg));
                    return Ok(stop);
                }
                for stale in heads.take_other(root, ns, &row.id) {
                    let _ = io.delete_quietly(&stale).await;
                }
                heads.record(root, ns, &row.id, &path);
                let written_edit_id = v1::parse_version(&path).map(|(_, eid)| eid);
                if matches!(content, MusicContent::Playlist(_)) {
                    let lib = checked_lib(io, library)?;
                    if let Some(mc) = merged_content.take() {
                        if lib.music_post_stamp(&row.id)? == Some(orig_stamp) {
                            let vis = if effective_public {
                                Visibility::Public
                            } else {
                                Visibility::Private
                            };
                            crate::playlists::store(&lib, &MusicPost::new(mc), &row.id, vis)
                                .map_err(|e| SyncError::Store(e.message))?;
                            if let Some(eid) = written_edit_id.as_deref() {
                                let _ = crate::playlists::set_base_id(&lib, &row.id, Some(eid));
                            }
                            if effective_public && !public {
                                let _ = crate::playlists::clear_closed_deleted_id(
                                    &lib,
                                    Some(io.owner_z32()),
                                    &row.id,
                                );
                            }
                            if public && !effective_public {
                                let _ =
                                    crate::playlists::add_closed_deleted(&lib, Some(io.owner_z32()), &row.id);
                            }
                            if let Some(stored) = lib.get_music_post(&row.id)? {
                                mark_row = stored;
                            }
                        }
                    } else if let Some(eid) = written_edit_id.as_deref() {
                        let _ = crate::playlists::set_base_id(&lib, &row.id, Some(eid));
                    }
                }
                let done = if moves {
                    io_leave_other_root(io, root, ns, &row.id, heads).await
                } else {
                    io_publish_or_unpublish(io, &post, effective_public, &row.id, &path, owner, heads).await
                };
                if let Err(e) = done {
                    let stop = is_forbidden(&e);
                    report.errors.push(namespace_hint(e));
                    return Ok(stop);
                }
                if !moves && effective_public && matches!(content, MusicContent::Playlist(_)) {
                    let lib = checked_lib(io, library)?;
                    let _ = crate::playlists::set_share_pending(&lib, Some(io.owner_z32()), &row.id, false);
                }
            }
            Err(e) => {
                report.errors.push(format!("{}: {e}", row.id));
                return Ok(false);
            }
        }
        report.pushed += 1;
    }
    let lib = checked_lib(io, library)?;
    let marked = lib.mark_music_post_synced_if_unchanged(&mark_row, now_micros())?;
    if marked {
        if row.deleted && row.kind == pm_pubky::schemas::post::TYPE_PLAYLIST {
            let _ = crate::playlists::set_base_id(&lib, &row.id, None);
            let _ = crate::playlists::set_local_ids(&lib, &row.id, &[]);
        }
        let _ = crate::playlists::set_share_pending(&lib, Some(io.owner_z32()), &row.id, false);
        let _ = crate::playlists::set_unpublish_pending(&lib, Some(io.owner_z32()), &row.id, false);
    }
    Ok(false)
}

async fn push_posts(
    io: &dyn OwnerSyncIo,
    library: &pm_library::LibraryLock,
    owner: &v1::PubkyId,
    heads: &mut Heads,
    report: &mut SyncReport,
) -> Result<(), SyncError> {
    let pending = checked_lib(io, library)?.unsynced_music_posts()?;
    let total = pending.len();
    for (done, row) in pending.into_iter().enumerate() {
        if spent(report) {
            report.pending += total - done;
            break;
        }
        io.check_current()?;
        if push_one_post(io, library, &row, owner, heads, report).await? {
            break;
        }
    }
    Ok(())
}

async fn push_bookmarks(
    io: &dyn OwnerSyncIo,
    library: &pm_library::LibraryLock,
    report: &mut SyncReport,
) -> Result<HashSet<String>, SyncError> {
    let mut removed = HashSet::new();
    let pending = checked_lib(io, library)?.unsynced_bookmarks()?;
    let total = pending.len();
    for (done, row) in pending.into_iter().enumerate() {
        if spent(report) {
            report.pending += total - done;
            break;
        }
        io.check_current()?;
        let Ok(uri) = pm_pubky::schemas::item_uri(&row.uri) else {
            report
                .errors
                .push(format!("{}: not a music URL or a public post", row.uri));
            continue;
        };
        if row.deleted {
            let legacy = Bookmark::path(&row.id, Visibility::Private);
            let mut failed = false;
            let mut paths = vec![legacy];
            match v1::bookmark_path(&uri) {
                Ok(p) => paths.push(p),
                Err(e) => report.errors.push(format!("{}: {e}", row.uri)),
            }
            for path in &paths {
                if let Err(e) = io.delete_quietly(path).await {
                    report.errors.push(format!("delete {path}: {e}"));
                    failed = true;
                }
            }
            if failed {
                continue;
            }
            removed.insert(row.uri.clone());
            report.deleted += 1;
        } else {
            let (bookmark, path) = match v1::bookmark_of(&uri, row.created_at) {
                Ok(b) => b,
                Err(e) => {
                    report.errors.push(format!("{}: {e}", row.uri));
                    continue;
                }
            };
            let val = serde_json::to_value(&bookmark).map_err(|e| SyncError::Store(e.to_string()))?;
            if let Err(e) = io.write_json(&path, &val).await {
                let msg = format!("write {path}: {e}");
                let stop = is_forbidden(&msg);
                report.errors.push(namespace_hint(msg));
                if stop {
                    break;
                }
                continue;
            }
            report.pushed += 1;
        }
        checked_lib(io, library)?.mark_bookmark_pushed(&row, now_micros())?;
    }
    Ok(removed)
}

async fn pull_v1(
    io: &dyn OwnerSyncIo,
    library: &pm_library::LibraryLock,
    heads: &Heads,
    cleared_elsewhere: Option<i64>,
    report: &mut SyncReport,
) -> Result<bool, SyncError> {
    let mut social_complete = true;
    let owner_z32 = io.owner_z32();
    if let Some(theirs) = cleared_elsewhere {
        let lib = checked_lib(io, library)?;
        match crate::listens::adopt_cleared(&lib, theirs) {
            Ok(n) if n > 0 => {
                tracing::info!(listens = n, "history deleted on another node: removed here too");
                report.pending += n;
            }
            Ok(_) => {}
            Err(e) => report
                .errors
                .push(format!("history deleted elsewhere: {}", e.message)),
        }
    }
    let cleared_before = {
        let lib = checked_lib(io, library)?;
        crate::listens::cleared_before(&lib)
    };
    let mut reads = 0;
    for ns in [v1::SOCIAL_NAMESPACE, pubky_music_specs::MUSIC_NAMESPACE] {
        let mut found = heads.newest_in(ns);
        if ns == v1::SOCIAL_NAMESPACE {
            found.retain(|id, _| heads.has_in(v1::Root::Priv, ns, id) && !heads.is_deleted(id));
        }
        let wanted: Vec<(String, v1::Head, bool, Option<PostStamp>)> = {
            let lib = checked_lib(io, library)?;
            let mut w = Vec::new();
            for (id, (head, public)) in found {
                let mine = lib.music_post_stamp(&id)?;
                if pull_takes(head.edited_micros(), mine) {
                    w.push((id, head, public, mine));
                }
            }
            w
        };
        let room = READS_PER_PASS.saturating_sub(reads);
        if wanted.len() > room {
            report.pending += wanted.len() - room;
            if ns == v1::SOCIAL_NAMESPACE {
                social_complete = false;
            }
        }
        let wanted: Vec<_> = wanted.into_iter().take(room).collect();
        reads += wanted.len();
        use futures_util::StreamExt;
        let fetched: Vec<Fetched> = futures_util::stream::iter(wanted)
            .map(|(id, head, public, mine)| async move {
                let vis = if public {
                    Visibility::Public
                } else {
                    Visibility::Private
                };
                let r = io.get_bytes(vis, &head.path).await;
                (id, head, public, mine, r)
            })
            .buffered(pm_pubky::homeserver::FETCH_AT_ONCE)
            .collect()
            .await;
        for (id, head, public, mine, bytes) in fetched {
            io.check_current()?;
            let bytes = match bytes {
                Ok(b) => b,
                Err(e) => {
                    report.errors.push(format!("read {}: {e}", head.path));
                    if ns == v1::SOCIAL_NAMESPACE {
                        social_complete = false;
                    }
                    continue;
                }
            };
            let content = if ns == v1::SOCIAL_NAMESPACE {
                serde_json::from_slice::<pubky_social_specs::PubkySocialPost>(&bytes)
                    .ok()
                    .and_then(|p| v1::from_social(&p, &id, &head.edit_id))
            } else {
                serde_json::from_slice::<pubky_music_specs::MusicPost>(&bytes)
                    .ok()
                    .and_then(|p| v1::from_music(&p, &id))
            };
            let Some(content) = content else {
                if ns == v1::SOCIAL_NAMESPACE {
                    social_complete = false;
                }
                continue;
            };
            if matches!(content, MusicContent::Activity(_))
                && cleared_before.is_some_and(|t| head.edited_micros() <= t)
            {
                for path in heads.versions_of(&id) {
                    if let Err(e) = io.delete_quietly(&path).await {
                        report.errors.push(format!("delete {path}: {e}"));
                    }
                }
                continue;
            }
            let post = MusicPost::new(content);
            if let Err(e) = post.validate(Some(&id)) {
                tracing::warn!(path = %head.path, error = %e, "skipping a v1 post the node cannot hold");
                if ns == v1::SOCIAL_NAMESPACE {
                    social_complete = false;
                }
                continue;
            }
            let visibility = if public {
                Visibility::Public
            } else {
                Visibility::Private
            };
            let lib = checked_lib(io, library)?;
            if lib.music_post_stamp(&id)? != mine {
                continue;
            }
            store(&lib, &post, &id, visibility).map_err(|e| SyncError::Store(e.message))?;
            lib.mark_music_post_synced(&id, now_micros())?;
            if matches!(post.content, MusicContent::Playlist(_)) {
                let _ = crate::playlists::set_base_id(&lib, &id, Some(&head.edit_id));
                let _ = crate::playlists::set_share_pending(&lib, Some(owner_z32), &id, false);
                if visibility == Visibility::Public {
                    let _ = crate::playlists::clear_closed_deleted_id(&lib, Some(owner_z32), &id);
                    let _ = crate::playlists::set_unpublish_pending(&lib, Some(owner_z32), &id, false);
                }
            }
            report.pulled += 1;
        }
    }
    Ok(social_complete)
}

async fn finish_deferred_own_tags(
    io: &dyn OwnerSyncIo,
    library: &pm_library::LibraryLock,
    deferred_own_tags: Vec<(pm_library::TagRow, String)>,
    mut deferred_own_deletes: Vec<pm_library::TagRow>,
    report: &mut SyncReport,
) -> Result<(), SyncError> {
    let mut own_tag_failed: HashSet<String> = HashSet::new();
    for (row, post_id) in deferred_own_tags {
        if spent(report) {
            report.pending += 1;
            own_tag_failed.insert(row.uri);
            continue;
        }
        io.check_current()?;
        match io.has_public_post(&post_id).await {
            pm_pubky::homeserver::PublicPostState::Yes => {
                let (tag, id, path) = match v1::music_tag(&row.uri, &row.label, row.created_at) {
                    Ok(t) => t,
                    Err(e) => {
                        report
                            .errors
                            .push(format!("tag {} on {}: {e}", row.label, row.uri));
                        own_tag_failed.insert(row.uri);
                        continue;
                    }
                };
                if id != row.id {
                    report.errors.push(format!(
                        "tag {} on {}: id {} is not {id}",
                        row.label, row.uri, row.id
                    ));
                    own_tag_failed.insert(row.uri);
                    continue;
                }
                let val = serde_json::to_value(&tag).map_err(|e| SyncError::Store(e.to_string()))?;
                if let Err(e) = io.write_json(&path, &val).await {
                    report.errors.push(tag_write_hint(format!("write {path}: {e}")));
                    own_tag_failed.insert(row.uri);
                    continue;
                }
                report.pushed += 1;
                checked_lib(io, library)?.mark_tag_pushed(&row.id, false, now_micros())?;
            }
            pm_pubky::homeserver::PublicPostState::No => {
                let (local_pub, is_known_col) = {
                    let lib = checked_lib(io, library)?;
                    let post = lib.get_music_post(&post_id)?;
                    let known = post.as_ref().is_some_and(|p| p.kind == TYPE_PLAYLIST)
                        || crate::bookmarks::known_collections(&lib).contains(&row.uri);
                    let pub_here = post.is_some_and(|p| !p.deleted && p.visibility == "public");
                    (pub_here, known)
                };
                if local_pub {
                    // Collection is public here while its public copy hasn't landed yet: keep waiting.
                    own_tag_failed.insert(row.uri);
                    report.pending += 1;
                } else {
                    // Collection is private/deleted here (or note not held public): drop waiting tag
                    // and its paired delete (keep existing tag if bookmarked note).
                    own_tag_failed.insert(row.uri.clone());
                    let lib = checked_lib(io, library)?;
                    let _ = lib.remove_tag(&row.uri, &row.label);
                    let _ = lib.mark_tag_pushed(&row.id, true, now_micros());
                    let now = now_micros();
                    deferred_own_deletes.retain(|del| {
                        if del.uri == row.uri {
                            if !is_known_col {
                                let _ = lib.add_tag(&del.id, &del.uri, &del.label, del.created_at);
                                let _ = lib.mark_tag_synced(&del.id, now);
                            } else {
                                let _ = lib.mark_tag_pushed(&del.id, true, now);
                            }
                            false
                        } else {
                            true
                        }
                    });
                }
            }
            pm_pubky::homeserver::PublicPostState::Unknown => {
                own_tag_failed.insert(row.uri);
                report.pending += 1;
            }
        }
    }
    for row in deferred_own_deletes {
        if spent(report) || own_tag_failed.contains(&row.uri) {
            report.pending += 1;
            continue;
        }
        io.check_current()?;
        let path = format!("{}{}.json", v1::tags_dir(), row.id);
        match io.delete_quietly(&path).await {
            Ok(()) => {
                report.deleted += 1;
                checked_lib(io, library)?.mark_tag_pushed(&row.id, true, now_micros())?;
            }
            Err(e) => report.errors.push(format!("delete {path}: {e}")),
        }
    }
    Ok(())
}

#[derive(Clone)]
struct ClosedTagCandidate {
    path: String,
    row_id: Option<String>,
    label: Option<String>,
}

const CLOSED_CLEAN_RETRY_KEY: &str = "pubky.closed_clean_retry";

fn load_closed_clean_retry(lib: &pm_library::Library) -> HashSet<String> {
    lib.get_setting(CLOSED_CLEAN_RETRY_KEY)
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_closed_clean_retry(lib: &pm_library::Library, set: &HashSet<String>) -> Result<(), SyncError> {
    if set.is_empty() {
        let _ = lib.delete_setting(CLOSED_CLEAN_RETRY_KEY);
    } else {
        let mut sorted: Vec<&String> = set.iter().collect();
        sorted.sort();
        lib.set_setting(
            CLOSED_CLEAN_RETRY_KEY,
            &serde_json::to_string(&sorted).expect("closed_clean_retry serialize"),
        )?;
    }
    Ok(())
}

/// Unfinished closed-collection tag clean-ups for the active owner (Unknown homeserver state,
/// failed tag delete, or failed tags listing while closed collections exist; never `Yes`).
pub(crate) fn unfinished_closed_count(s: &crate::state::NodeState, lib: &pm_library::Library) -> usize {
    let Some(owner) = crate::playlists::owner_z32(s, lib) else {
        return 0;
    };
    load_closed_clean_retry(lib)
        .into_iter()
        .filter(|u| crate::playlists::own_post_id(u, &owner).is_some())
        .count()
}

async fn pull_and_clean_tags(
    io: &dyn OwnerSyncIo,
    library: &pm_library::LibraryLock,
    collections_complete: bool,
    app_dir: bool,
    legacy_dir: bool,
    only_post_id: Option<&str>,
    report: &mut SyncReport,
) -> Result<(), SyncError> {
    let owner_z32 = io.owner_z32();
    let (
        closed_uris,
        closed_deleted_uris,
        known_posts,
        mut not_music,
        mut skipped_posts,
        local_closed_rows,
        known,
        needs_recheck,
    ) = {
        let lib = checked_lib(io, library)?;
        let needs_recheck = lib.get_setting(TAGS_SKIPPED_MIGRATED)?.is_none();
        let not_music: HashSet<String> = if needs_recheck {
            HashSet::new()
        } else {
            lib.get_setting(TAGS_NOT_MUSIC)?
                .and_then(|v| serde_json::from_str(&v).ok())
                .unwrap_or_default()
        };
        let mut skipped_posts: HashMap<String, String> = if needs_recheck {
            HashMap::new()
        } else {
            lib.get_setting(TAGS_SKIPPED_POSTS)?
                .and_then(|v| serde_json::from_str(&v).ok())
                .unwrap_or_default()
        };
        let closed_deleted_uris =
            crate::playlists::closed_deleted_for(&lib, owner_z32).map_err(|e| SyncError::Store(e.message))?;
        let mut closed_uris = closed_deleted_uris.clone();
        let mut known_posts: HashSet<String> = HashSet::new();
        for p in lib.list_music_posts(Some(TYPE_PLAYLIST))? {
            let uri = crate::playlists::closed_post_uri(owner_z32, &p.id);
            if p.deleted || p.visibility != "public" {
                closed_uris.insert(uri);
            } else {
                known_posts.insert(uri);
            }
        }
        let mut active_bookmarks = HashSet::new();
        for b in lib.list_bookmarks()? {
            if !b.deleted {
                if let Some(u) = pm_pubky::schemas::post_uri(&b.uri) {
                    active_bookmarks.insert(u);
                }
            }
        }
        let _ = crate::bookmarks::mark_known_collections(&lib, &[], Some(&active_bookmarks));
        for u in crate::bookmarks::known_collections(&lib) {
            if active_bookmarks.contains(&u) {
                known_posts.insert(u);
            }
        }
        if let Some(target_id) = only_post_id {
            let target_uri = crate::playlists::closed_post_uri(owner_z32, target_id);
            closed_uris.retain(|u| u == &target_uri);
        }

        // Only collect local rows/tombstones whose post is private/deleted here; NEVER delete them
        // until `has_public_post` returns `No` right before cleanup (Rules 1 & 2).
        struct LocalClosedRow {
            canon: String,
            pid: String,
            candidate: ClosedTagCandidate,
        }
        let mut local_closed_rows: Vec<LocalClosedRow> = Vec::new();
        for row in lib.list_tags(None)? {
            if let Some(pid) = crate::playlists::own_post_id(&row.uri, owner_z32) {
                let canon = crate::playlists::closed_post_uri(owner_z32, &pid);
                if closed_uris.contains(&canon) {
                    local_closed_rows.push(LocalClosedRow {
                        canon,
                        pid,
                        candidate: ClosedTagCandidate {
                            path: format!("{}{}.json", v1::tags_dir(), row.id),
                            row_id: Some(row.id),
                            label: Some(row.label),
                        },
                    });
                }
            }
        }
        for row in lib.unsynced_tags()? {
            if row.deleted {
                if let Some(pid) = crate::playlists::own_post_id(&row.uri, owner_z32) {
                    let canon = crate::playlists::closed_post_uri(owner_z32, &pid);
                    let path = format!("{}{}.json", v1::tags_dir(), row.id);
                    if closed_uris.contains(&canon)
                        && !local_closed_rows.iter().any(|r| r.candidate.path == path)
                    {
                        local_closed_rows.push(LocalClosedRow {
                            canon,
                            pid,
                            candidate: ClosedTagCandidate {
                                path,
                                row_id: Some(row.id),
                                label: None,
                            },
                        });
                    }
                }
            }
        }
        // Re-read skipped tags whose target became a known collection; keep skipped tags on
        // closed addresses until remote deletion succeeds or we see No.
        skipped_posts.retain(|_, post_uri| !known_posts.contains(post_uri));
        let mut known = lib.tag_ids()?;
        known.extend(not_music.iter().cloned());
        known.extend(skipped_posts.keys().cloned());
        (
            closed_uris,
            closed_deleted_uris,
            known_posts,
            not_music,
            skipped_posts,
            local_closed_rows,
            known,
            needs_recheck,
        )
    };

    match io
        .read_music_tags_in_known(&known, app_dir, legacy_dir, &known_posts)
        .await
    {
        Ok(remote) => {
            let mut candidates_by_post: BTreeMap<(String, String), Vec<ClosedTagCandidate>> = BTreeMap::new();
            for row in local_closed_rows {
                candidates_by_post
                    .entry((row.canon, row.pid))
                    .or_default()
                    .push(row.candidate);
            }
            for (sid, post_uri) in &skipped_posts {
                if let Some(pid) = crate::playlists::own_post_id(post_uri, owner_z32) {
                    let canon = crate::playlists::closed_post_uri(owner_z32, &pid);
                    if closed_uris.contains(&canon) {
                        let path = format!("{}{sid}.json", v1::tags_dir());
                        let list = candidates_by_post.entry((canon, pid)).or_default();
                        if !list.iter().any(|c| c.path == path) {
                            list.push(ClosedTagCandidate {
                                path,
                                row_id: Some(sid.clone()),
                                label: None,
                            });
                        }
                    }
                }
            }
            {
                let lib = checked_lib(io, library)?;
                if only_post_id.is_none() {
                    not_music.retain(|id| remote.v1_listed_ids.contains(id));
                    skipped_posts.retain(|id, _| remote.v1_listed_ids.contains(id));
                }
                for t in remote.tags {
                    if let Some(pid) = crate::playlists::own_post_id(&t.uri, owner_z32) {
                        let canon = crate::playlists::closed_post_uri(owner_z32, &pid);
                        if closed_uris.contains(&canon) {
                            let list = candidates_by_post.entry((canon, pid)).or_default();
                            if !list.iter().any(|c| c.path == t.path) {
                                list.push(ClosedTagCandidate {
                                    path: t.path,
                                    row_id: Some(t.id),
                                    label: Some(t.label),
                                });
                            }
                            continue;
                        }
                    }
                    if only_post_id.is_none() && lib.tag_by_id(&t.id)?.is_none() {
                        lib.add_tag(&t.id, &t.uri, &t.label, t.created_at)?;
                        lib.mark_tag_synced(&t.id, now_micros())?;
                        report.pulled += 1;
                    }
                }
                for (sid, post_uri) in remote.skipped_posts {
                    if let Some(pid) = crate::playlists::own_post_id(&post_uri, owner_z32) {
                        let canon = crate::playlists::closed_post_uri(owner_z32, &pid);
                        if closed_uris.contains(&canon) {
                            let path = format!("{}{sid}.json", v1::tags_dir());
                            let list = candidates_by_post.entry((canon, pid)).or_default();
                            if !list.iter().any(|c| c.path == path) {
                                list.push(ClosedTagCandidate {
                                    path,
                                    row_id: Some(sid),
                                    label: None,
                                });
                            }
                            continue;
                        }
                    }
                    if only_post_id.is_none() {
                        skipped_posts.insert(sid, post_uri);
                    }
                }
                if only_post_id.is_none() {
                    not_music.extend(remote.not_music);
                    let mut nm: Vec<String> = not_music.into_iter().collect();
                    nm.sort();
                    nm.dedup();
                    if nm.is_empty() {
                        let _ = lib.delete_setting(TAGS_NOT_MUSIC);
                    } else {
                        lib.set_setting(
                            TAGS_NOT_MUSIC,
                            &serde_json::to_string(&nm).expect("ids serialize"),
                        )?;
                    }
                    if skipped_posts.is_empty() {
                        let _ = lib.delete_setting(TAGS_SKIPPED_POSTS);
                    } else {
                        lib.set_setting(
                            TAGS_SKIPPED_POSTS,
                            &serde_json::to_string(&skipped_posts).expect("skipped serialize"),
                        )?;
                    }
                    if needs_recheck && !remote.incomplete {
                        let _ = lib.delete_setting("pubky.tags_collection_rechecked");
                        lib.set_setting(TAGS_SKIPPED_MIGRATED, &now_micros().to_string())?;
                    }
                }
            }
            let read_had_error = remote.incomplete || remote.first_error.is_some();
            if let Some(err) = remote.first_error {
                report.errors.push(format!("reading tags: {err}"));
            }

            let mut kept_or_failed_uris: HashSet<String> = HashSet::new();
            let mut retry_failed_uris: HashSet<String> = HashSet::new();
            let mut checked_public_yes: HashSet<String> = HashSet::new();
            for ((canon, pid), items) in candidates_by_post {
                io.check_current()?;
                match io.has_public_post(&pid).await {
                    pm_pubky::homeserver::PublicPostState::Yes => {
                        // Still public right now: keep tags intact and do NOT count as pending work.
                        kept_or_failed_uris.insert(canon.clone());
                        checked_public_yes.insert(canon);
                        continue;
                    }
                    pm_pubky::homeserver::PublicPostState::Unknown => {
                        kept_or_failed_uris.insert(canon.clone());
                        retry_failed_uris.insert(canon);
                        continue;
                    }
                    pm_pubky::homeserver::PublicPostState::No => {}
                }
                let mut post_delete_failed = false;
                for cand in items {
                    io.check_current()?;
                    match io.delete_quietly(&cand.path).await {
                        Ok(()) => {
                            report.deleted += 1;
                            let lib = checked_lib(io, library)?;
                            if let Some(label) = &cand.label {
                                for form in [
                                    canon.clone(),
                                    format!(
                                        "pubky://{}/pub/music/v1/posts/{pid}",
                                        crate::sync::raw_key(owner_z32)
                                    ),
                                    format!(
                                        "pubky://{}/pub/pubky.app/posts/{pid}",
                                        crate::sync::raw_key(owner_z32)
                                    ),
                                ] {
                                    let _ = lib.remove_tag(&form, label);
                                }
                            }
                            if let Some(id) = &cand.row_id {
                                let _ = lib.mark_tag_pushed(id, true, now_micros());
                                if skipped_posts.remove(id).is_some() {
                                    if skipped_posts.is_empty() {
                                        let _ = lib.delete_setting(TAGS_SKIPPED_POSTS);
                                    } else {
                                        let _ = lib.set_setting(
                                            TAGS_SKIPPED_POSTS,
                                            &serde_json::to_string(&skipped_posts)
                                                .expect("skipped serialize"),
                                        );
                                    }
                                }
                            }
                        }
                        Err(e) => {
                            post_delete_failed = true;
                            kept_or_failed_uris.insert(canon.clone());
                            retry_failed_uris.insert(canon.clone());
                            report.errors.push(format!("delete {}: {e}", cand.path));
                        }
                    }
                }
                let _ = post_delete_failed;
            }

            {
                let lib = checked_lib(io, library)?;
                let mut retry = load_closed_clean_retry(&lib);
                let orig_retry = retry.clone();
                if let Some(target_id) = only_post_id {
                    let target_canon = crate::playlists::closed_post_uri(owner_z32, target_id);
                    if checked_public_yes.contains(&target_canon)
                        || (!read_had_error && !retry_failed_uris.contains(&target_canon))
                    {
                        retry.remove(&target_canon);
                    } else if retry_failed_uris.contains(&target_canon)
                        || (read_had_error
                            && closed_deleted_uris.contains(&target_canon)
                            && !checked_public_yes.contains(&target_canon))
                    {
                        retry.insert(target_canon);
                    }
                } else {
                    for u in &checked_public_yes {
                        retry.remove(u);
                    }
                    if read_had_error {
                        for u in &closed_deleted_uris {
                            if !checked_public_yes.contains(u) {
                                retry.insert(u.clone());
                            }
                        }
                    } else {
                        for u in &closed_uris {
                            if !retry_failed_uris.contains(u) {
                                retry.remove(u);
                            }
                        }
                    }
                    retry.extend(retry_failed_uris.iter().cloned());
                    // Prune URIs for this owner that are no longer closed.
                    retry.retain(|u| {
                        crate::playlists::own_post_id(u, owner_z32).is_none()
                            || closed_uris.contains(u)
                            || retry_failed_uris.contains(u)
                    });
                }
                if retry != orig_retry {
                    save_closed_clean_retry(&lib, &retry)?;
                }
                if only_post_id.is_none() {
                    let owner_retry = retry
                        .iter()
                        .filter(|u| crate::playlists::own_post_id(u, owner_z32).is_some())
                        .count();
                    report.pending += owner_retry;
                }
            }

            if !remote.incomplete && !closed_deleted_uris.is_empty() {
                let can_retire_all = collections_complete || only_post_id.is_some();
                if can_retire_all {
                    let lib = checked_lib(io, library)?;
                    let still_local = lib.list_tags(None)?;
                    let mut retire = HashSet::new();
                    for uri in closed_deleted_uris {
                        if let Some(target_id) = only_post_id {
                            if crate::playlists::own_post_id(&uri, owner_z32).as_deref() != Some(target_id) {
                                continue;
                            }
                        }
                        if kept_or_failed_uris.contains(&uri) {
                            continue;
                        }
                        let Some(cid) = crate::playlists::own_post_id(&uri, owner_z32) else {
                            continue;
                        };
                        let any_local = still_local.iter().any(|r| {
                            crate::playlists::own_post_id(&r.uri, owner_z32).as_deref() == Some(cid.as_str())
                        });
                        let any_skipped = skipped_posts.values().any(|u| {
                            crate::playlists::own_post_id(u, owner_z32).as_deref() == Some(cid.as_str())
                        });
                        if !any_local && !any_skipped {
                            retire.insert(uri);
                        }
                    }
                    if !retire.is_empty() {
                        let _ = crate::playlists::retire_closed_deleted_uris(&lib, owner_z32, &retire);
                    }
                }
            }
        }
        Err(e) => {
            report.errors.push(format!("reading tags: {e}"));
            let lib = checked_lib(io, library)?;
            let mut retry = load_closed_clean_retry(&lib);
            let orig_retry = retry.clone();
            if let Some(target_id) = only_post_id {
                let target_canon = crate::playlists::closed_post_uri(owner_z32, target_id);
                if closed_deleted_uris.contains(&target_canon) {
                    retry.insert(target_canon);
                }
            } else {
                retry.extend(closed_deleted_uris.iter().cloned());
            }
            if retry != orig_retry {
                save_closed_clean_retry(&lib, &retry)?;
            }
            if only_post_id.is_none() {
                let owner_retry = retry
                    .iter()
                    .filter(|u| crate::playlists::own_post_id(u, owner_z32).is_some())
                    .count();
                report.pending += owner_retry;
            }
        }
    }
    Ok(())
}

/// One post the pull fetched: its id, head, whether it is public, the node's row as it was when
/// the post was chosen ([`pull_takes`]), and its bytes.
type Fetched = (
    String,
    v1::Head,
    bool,
    Option<PostStamp>,
    Result<Vec<u8>, HomeserverError>,
);

/// Whether a pull takes the homeserver's version of a post, written at `remote_edited`, over the
/// node's row `mine` (none: the node does not have the post). A row that waits to be pushed (an
/// edit, a move to the other folder, a delete: `unsynced_music_posts` lists it) is never
/// replaced: every pass pushes before it pulls, so the node's change goes out over whatever the
/// homeserver has, and until the push has reached it the pull must not take it back. The row's
/// own time does not say enough for that: a review's and a listen's stay what they were when
/// the review was written and the song was played. A row that was pushed or pulled gives way
/// to a version written after that.
fn pull_takes(remote_edited: i64, mine: Option<PostStamp>) -> bool {
    match mine {
        None => true,
        Some((updated_at, synced_at, deleted)) => {
            let waits = deleted || synced_at.is_none_or(|at| updated_at > at);
            !waits && remote_edited > updated_at.max(synced_at.unwrap_or(0))
        }
    }
}

/// The newest version of every v1 post, per root (public or not) and namespace, plus
/// private deletion mark IDs (`/priv/social/v1/posts/{id}/deleted.json`).
#[derive(Default)]
struct Heads {
    posts: BTreeMap<(bool, &'static str), BTreeMap<String, v1::Head>>,
    deleted: HashSet<String>,
}

impl Heads {
    fn has(&self, id: &str) -> bool {
        self.posts.values().any(|m| m.contains_key(id))
    }

    fn is_deleted(&self, id: &str) -> bool {
        self.deleted.contains(id)
    }

    fn edit_id(&self, root: v1::Root, ns: &'static str, id: &str) -> Option<String> {
        self.posts
            .get(&(is_pub(root), ns))?
            .get(id)
            .map(|h| h.edit_id.clone())
    }

    /// Whether `id` has a version in `root` and `ns`.
    fn has_in(&self, root: v1::Root, ns: &'static str, id: &str) -> bool {
        self.posts
            .get(&(is_pub(root), ns))
            .is_some_and(|m| m.contains_key(id))
    }

    /// The newest edit id of `id` in `ns` under either root.
    fn newest_edit_id(&self, ns: &'static str, id: &str) -> Option<String> {
        [true, false]
            .into_iter()
            .filter_map(|public| self.posts.get(&(public, ns))?.get(id))
            .map(|h| h.edit_id.clone())
            .max()
    }

    /// The newest version of every post in `ns` across both roots, and whether it is public
    /// (at an equal edit id the public copy wins: it was a published draft).
    fn newest_in(&self, ns: &'static str) -> BTreeMap<String, (v1::Head, bool)> {
        let mut out: BTreeMap<String, (v1::Head, bool)> = BTreeMap::new();
        for public in [false, true] {
            for (id, h) in self.posts.get(&(public, ns)).into_iter().flatten() {
                let newer = out
                    .get(id)
                    .is_none_or(|(cur, _)| h.edit_id.as_bytes() >= cur.edit_id.as_bytes());
                if newer {
                    out.insert(id.clone(), (h.clone(), public));
                }
            }
        }
        out
    }

    /// Every version of `id` in every root and namespace, left in the listing.
    fn versions_of(&self, id: &str) -> Vec<String> {
        self.posts
            .values()
            .filter_map(|m| m.get(id))
            .flat_map(|h| h.versions.iter().cloned())
            .collect()
    }

    /// Every version of `id` everywhere, removed from the listing: oldest first, public first.
    fn take_all(&mut self, id: &str) -> Vec<String> {
        let mut out = Vec::new();
        for public in [true, false] {
            for ((p, _), m) in self.posts.iter_mut() {
                if *p == public {
                    if let Some(h) = m.remove(id) {
                        out.extend(h.versions);
                    }
                }
            }
        }
        out
    }

    /// The versions of `id` in `root` and `ns`, removed from the listing.
    fn take_in(&mut self, root: v1::Root, ns: &'static str, id: &str) -> Vec<String> {
        self.posts
            .get_mut(&(is_pub(root), ns))
            .and_then(|m| m.remove(id))
            .map(|h| h.versions)
            .unwrap_or_default()
    }

    /// The versions of `id` in the other namespaces of `root`, removed from the listing.
    fn take_other(&mut self, root: v1::Root, ns: &'static str, id: &str) -> Vec<String> {
        let mut out = Vec::new();
        for ((p, n), m) in self.posts.iter_mut() {
            if *p == is_pub(root) && *n != ns {
                if let Some(h) = m.remove(id) {
                    out.extend(h.versions);
                }
            }
        }
        out
    }

    fn record(&mut self, root: v1::Root, ns: &'static str, id: &str, path: &str) {
        let Some((_, edit_id)) = v1::parse_version(path) else {
            return;
        };
        let head = self
            .posts
            .entry((is_pub(root), ns))
            .or_default()
            .entry(id.to_string())
            .or_insert_with(|| v1::Head {
                edit_id: String::new(),
                path: String::new(),
                versions: Vec::new(),
            });
        head.edit_id = edit_id;
        head.path = path.to_string();
        head.versions.push(path.to_string());
    }
}

/// Whether a homeserver error is an access refusal (an old approval).
pub(crate) fn is_refusal(msg: &str) -> bool {
    is_forbidden(msg)
}

fn is_forbidden(msg: &str) -> bool {
    pm_pubky::homeserver::is_capability_error(msg) || msg.to_lowercase().contains("capabilit")
}

/// A session approved before the node used its current folders: the plain notice, never the
/// homeserver's raw 403.
fn namespace_hint(msg: String) -> String {
    if is_forbidden(&msg) {
        tracing::warn!("homeserver refused a path: {msg}");
        RESIGN_NOTICE.to_string()
    } else {
        msg
    }
}

impl std::fmt::Debug for PubkySync {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PubkySync").field("z32", &self.z32).finish()
    }
}

/// Settings keys that belong to the owner, not to a machine: the listen history setting,
/// renderers added by hand, the Subsonic jukebox zone, DSP per output, library and Home choices,
/// smart playlists. Caches (`tidal.collection`, `tidal.version.*`, `artist.info.*`, `mb.rg.*`,
/// `pinakes.version.*`) are not backed up. Neither is any sign-in ([`is_credential`]):
/// `settings.json` is plain JSON in the private folder, which the homeserver's operator can read.
/// Sign-ins travel in the encrypted backup file (`backup.rs`) or the sources vault.
const BACKED_UP_SETTING_PREFIXES: [&str; 10] = [
    // The listen history setting, and when the history was deleted (listens.rs)
    "listens.",
    "tidal.playback_limit",
    "outputs.upnp_addresses",
    "outputs.endpoint_addresses",
    "subsonic.jukebox_zone",
    "dsp/",
    "library.",
    "home.layout",
    "discover.layout",
    "smart.",
];

/// Settings that are never in the settings copy whatever their prefix: the sign-ins the
/// encrypted backup seals ([`crate::backup::SECRET_SETTINGS`]), the node's own secrets, the
/// listeners' and the homeserver's tokens, and any key named like a session or credential
/// (`*.user`, `*session*`, `*token*`, `*secret*`, `*password*`, `*passphrase*`, `*api_key*`,
/// `*credential*`).
pub(crate) fn is_credential(key: &str) -> bool {
    const OTHERS: [&str; 4] = [
        "stream.secret",
        "accounts.tokens",
        "homeserver.owner_signup_token",
        "backup.schedule",
    ];
    let k = key.to_ascii_lowercase();
    crate::backup::SECRET_SETTINGS
        .iter()
        .map(|(name, _)| *name)
        .chain(OTHERS)
        .any(|name| k == name || k.starts_with(&format!("{name}.")) || k.starts_with(&format!("{name}/")))
        || k.ends_with(".user")
        || [
            "session",
            "token",
            "secret",
            "password",
            "passphrase",
            "api_key",
            "credential",
        ]
        .iter()
        .any(|w| k.contains(w))
}

/// Whether a setting goes into `/priv/pubky.music/settings.json`.
pub(crate) fn is_backed_up(key: &str) -> bool {
    BACKED_UP_SETTING_PREFIXES.iter().any(|p| key.starts_with(p)) && !is_credential(key)
}

/// Smart collections with `reach == "suggested"` stay local to the node/phone (`F`) and are
/// never backed up or restored through `settings.json`.
/// `SmartPlaylist` flattens `Rules` so `reach` lives at the top level (`{"reach":"suggested"}`),
/// while nested `{"rules":{"reach":"suggested"}}` is also matched defensively.
fn is_local_only_smart_setting(key: &str, val: &str) -> bool {
    key.starts_with(crate::smart::KEY_PREFIX)
        && serde_json::from_str::<serde_json::Value>(val)
            .ok()
            .and_then(|v| {
                v.get("reach")
                    .or_else(|| v.get("rules")?.get("reach"))?
                    .as_str()
                    .map(str::to_string)
            })
            .is_some_and(|r| r == "suggested")
}

/// The settings the copy holds, as they are on this node now.
pub(crate) fn backed_up_settings(lib: &Library) -> std::collections::BTreeMap<String, String> {
    let mut settings = std::collections::BTreeMap::new();
    for prefix in BACKED_UP_SETTING_PREFIXES {
        if let Ok(rows) = lib.settings_with_prefix(prefix) {
            settings.extend(
                rows.into_iter()
                    .filter(|(k, v)| is_backed_up(k) && !is_local_only_smart_setting(k, v)),
            );
        }
    }
    settings
}

/// The format of `/priv/pubky.music/settings.json` this version writes ([`SettingsBackup::version`]).
const SETTINGS_FORMAT: u32 = 1;

/// What `/priv/pubky.music/settings.json` holds.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, Default)]
pub struct SettingsBackup {
    pub version: u32,
    pub saved_at: i64,
    pub node: String,
    #[serde(default)]
    pub contact: String,
    #[serde(default)]
    pub folders: Vec<String>,
    #[serde(default)]
    pub settings: std::collections::BTreeMap<String, String>,
}

impl PubkySync {
    /// The person's own preferences on their homeserver (`prefs.json`), when there are any.
    pub async fn read_prefs(&self) -> Result<Option<crate::prefs::Prefs>, SyncError> {
        let Some(v) = self
            .homeserver
            .read_prefs(&self.session)
            .await
            .map_err(|e| SyncError::Store(e.to_string()))?
        else {
            return Ok(None);
        };
        // A copy this build can't read (a newer build's) is an error, not "none": nothing writes
        // over it
        serde_json::from_value(v)
            .map(Some)
            .map_err(|e| SyncError::Store(format!("prefs.json: {e}")))
    }

    /// Save the person's own preferences on their homeserver.
    pub async fn write_prefs(&self, p: &crate::prefs::Prefs) -> Result<(), SyncError> {
        let v = serde_json::to_value(p).map_err(|e| SyncError::Store(e.to_string()))?;
        self.homeserver
            .write_prefs(&self.session, &v)
            .await
            .map_err(SyncError::from)
    }

    /// Snapshot the owner's settings into the private folder (after every
    /// sync and every change the API makes). Errors are logged and returned: the background
    /// callers go on, `POST /v1/node/settings/backup` answers them.
    ///
    /// The copy is replaced whole, so a node takes in what an existing copy holds first, once per
    /// identity ([`COPY_TAKEN_IN`]): a fresh node all of it, as the restore at sign-in does
    /// ([`PubkySync::restore_settings`]), another node the settings it does not have. Until then
    /// a copy that could not be read is not replaced; one that does not parse is (nothing can
    /// restore from it).
    pub async fn backup_settings(&self, s: &Arc<crate::state::NodeState>) -> Result<(), SyncError> {
        // One read: a history delete another node made since this one last synced is adopted
        // first, so this copy doesn't write over it
        let read = self.homeserver.read_node_settings(&self.session).await;
        // Tests stop here (the read done, nothing adopted) to replace the session meanwhile
        crate::test_hooks::pause(|| format!("sync.backup_after_read:{}", self.z32)).await;
        let taken_in = copy_taken_in(&*self.lib(&s.library)?, self.z32());
        let copy = match read {
            // A newer version's copy (its format is past this one's): left to the node that wrote
            // it, as prefs.json is (`read_prefs`)
            Ok(Some(v))
                if v.get("version")
                    .and_then(|n| n.as_u64())
                    .is_some_and(|n| n > u64::from(SETTINGS_FORMAT)) =>
            {
                let e = "the settings copy on the homeserver is a newer version's: left as it is";
                tracing::warn!("{e}");
                return Err(SyncError::HeldBack(e.into()));
            }
            Ok(Some(v)) => match serde_json::from_value::<SettingsBackup>(v) {
                Ok(copy) => Some(copy),
                Err(e) => {
                    tracing::warn!("the settings copy on the homeserver does not parse ({e}): replaced");
                    None
                }
            },
            Ok(None) => None,
            // Too large to be one a node wrote: nothing can restore from it either
            Err(HomeserverError::TooLarge { max }) => {
                tracing::warn!("the settings copy on the homeserver is over {max} bytes: replaced");
                None
            }
            Err(e) if !taken_in => {
                let e =
                    format!("the settings copy on the homeserver could not be read ({e}): not replaced yet");
                tracing::warn!("{e}");
                return Err(SyncError::HeldBack(e));
            }
            Err(_) => None,
        };
        if !taken_in {
            if let Some(copy) = &copy {
                // A fresh node: the whole copy, folders and contact too, as at sign-in
                match self.take_in_copy(s, copy, true) {
                    Ok(Some(r)) => {
                        tracing::info!(?r, "settings restored from the homeserver before backing them up")
                    }
                    Ok(None) => {}
                    Err(SyncError::Replaced) => return Err(SyncError::Replaced),
                    // Not noted as taken in (below): the next backup tries again, and this one
                    // does not write over what could not be taken in
                    Err(e) => {
                        let e = format!("settings restore before the backup failed ({e}): not replaced yet");
                        tracing::warn!("{e}");
                        return Err(SyncError::HeldBack(e));
                    }
                }
                // A node with folders of its own but no contact chosen (none, or the one derived
                // at sign-in) takes the copy's too: the backup would write over it otherwise
                if contact_unset(s) && !copy.contact.trim().is_empty() {
                    if let Err(e) = s.set_contact_if(&copy.contact, &|| !self.is_retired()) {
                        tracing::warn!("the settings copy's contact: {e}");
                    }
                }
            }
        }
        // That read was the old identity's when another sign-in replaced this one meanwhile:
        // its history delete is not this node's to adopt (nor to write into the new identity's
        // copy)
        let backup = {
            let lib = self.lib(&s.library)?;
            if let Some(theirs) = copy
                .as_ref()
                .and_then(|c| c.settings.get(crate::listens::CLEARED))
                .and_then(|v| v.parse().ok())
            {
                if let Err(e) = crate::listens::adopt_cleared(&lib, theirs) {
                    tracing::warn!(error = %e.message, "history deleted on another node");
                }
            }
            // Read again under this lock: a backup that ran meanwhile may have taken the copy in,
            // and what was deleted since must not come back from it
            let taken_in = taken_in || copy_taken_in(&lib, self.z32());
            if !taken_in {
                // The settings it does not have (a fresh node got the whole copy just above; any
                // other keeps its own folders and contact)
                if let Some(copy) = &copy {
                    let owner = raw_key(&self.z32);
                    let _ = crate::smart::switch_active_owner_storage_lib(&lib, owner);
                    let n = take_in_settings(&lib, &copy.settings);
                    let _ = crate::smart::reconcile_adopted_smart_for_locked(&lib, Some(owner));
                    if n > 0 {
                        tracing::info!(settings = n, from = %copy.node, "settings taken in from the copy on the homeserver before replacing it");
                    }
                }
                if let Err(e) = note_copy_taken_in(&lib, self.z32()) {
                    tracing::warn!("settings copy: {e}");
                    return Err(e.into());
                }
            }
            // The whole file is replaced, so a copy an older node wrote with sign-ins in it
            // loses them on the next sync
            let settings = backed_up_settings(&lib);
            SettingsBackup {
                version: SETTINGS_FORMAT,
                saved_at: pm_library::db::now_unix(),
                node: s.name.clone(),
                contact: s.contact(),
                folders: lib
                    .list_folders()
                    .unwrap_or_default()
                    .into_iter()
                    .map(|(p, _)| p.to_string_lossy().into_owned())
                    .collect(),
                settings,
            }
        };
        let v = serde_json::to_value(&backup).expect("serializes");
        if self.is_retired() {
            return Err(SyncError::Replaced);
        }
        self.homeserver
            .write_node_settings(&self.session, &v)
            .await
            .map_err(|e| {
                tracing::warn!("settings backup failed: {e}");
                SyncError::from(e)
            })
    }

    /// When the history was deleted, as the settings copy on the homeserver says (another node
    /// may have done it). `None` when there is no copy, it can't be read, or no delete.
    async fn cleared_elsewhere(&self) -> Option<i64> {
        let v = self.homeserver.read_node_settings(&self.session).await.ok()??;
        let backup: SettingsBackup = serde_json::from_value(v).ok()?;
        backup.settings.get(crate::listens::CLEARED)?.parse().ok()
    }

    /// Bring the owner's settings onto this node from the private folder.
    /// `only_if_fresh`: skip when the node already has folders or a contact
    /// (a running node keeps what it has). Returns what was applied.
    pub async fn restore_settings(
        &self,
        s: &Arc<crate::state::NodeState>,
        only_if_fresh: bool,
    ) -> Result<Option<SettingsRestored>, SyncError> {
        let Some(v) = self.homeserver.read_node_settings(&self.session).await? else {
            return Ok(None);
        };
        let backup: SettingsBackup =
            serde_json::from_value(v).map_err(|e| SyncError::Store(format!("settings backup: {e}")))?;
        self.take_in_copy(s, &backup, only_if_fresh)
    }

    /// [`PubkySync::restore_settings`] once the copy is read.
    fn take_in_copy(
        &self,
        s: &Arc<crate::state::NodeState>,
        backup: &SettingsBackup,
        only_if_fresh: bool,
    ) -> Result<Option<SettingsRestored>, SyncError> {
        let (fresh, taken_in) = {
            let lib = self.lib(&s.library)?;
            (
                lib.list_folders().map(|f| f.is_empty()).unwrap_or(true) && contact_unset(s),
                copy_taken_in(&lib, self.z32()),
            )
        };
        // Once taken in, a node without folders is not fresh again at every start or sign-in:
        // folders and a contact removed since would come back
        if only_if_fresh && (!fresh || taken_in) {
            return Ok(None);
        }
        let mut out = SettingsRestored {
            from_node: backup.node.clone(),
            saved_at: backup.saved_at,
            ..Default::default()
        };
        // Nothing of the old identity's lands once another sign-in replaced this one
        self.current()?;
        if contact_unset(s)
            && !backup.contact.trim().is_empty()
            && s.set_contact_if(&backup.contact, &|| !self.is_retired()).is_ok()
        {
            out.contact = true;
        }
        let mut new_folders = Vec::new();
        {
            let lib = self.lib(&s.library)?;
            let have: std::collections::HashSet<String> = lib
                .list_folders()
                .unwrap_or_default()
                .into_iter()
                .map(|(p, _)| p.to_string_lossy().into_owned())
                .collect();
            for f in &backup.folders {
                let p = std::path::PathBuf::from(f);
                if have.contains(f) {
                    continue;
                }
                if p.is_dir() {
                    if lib.add_folder(&p).is_ok() {
                        new_folders.push(p);
                    }
                } else {
                    out.folders_missing.push(f.clone());
                }
            }
            let owner = raw_key(&self.z32);
            let _ = crate::smart::switch_active_owner_storage_lib(&lib, owner);
            out.settings = take_in_settings(&lib, &backup.settings);
            let _ = crate::smart::reconcile_adopted_smart_for_locked(&lib, Some(owner));
            // This node has what the copy holds: its backups may replace it from now on
            if let Err(e) = note_copy_taken_in(&lib, self.z32()) {
                tracing::warn!("settings copy: {e}");
            }
        }
        for p in &new_folders {
            s.watch_more(p);
        }
        if !new_folders.is_empty() {
            out.folders = new_folders
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect();
            let _ = s.start_scan(new_folders);
        }
        Ok(Some(out))
    }
}

/// The identities (z32) whose settings copy on the homeserver this node has taken in, a JSON
/// list: one is added by a settings restore or by the first backup that took in the copy's
/// settings, so the backups after it may replace the copy. Every identity stays in it, so
/// signing in as A, then B, then A again does not take A's older copy in a second time (what was
/// removed since would come back). One of the node's own settings in a backup file
/// ([`crate::backup`]): a restore keeps the node's value, so the restored settings replace the
/// copy of an identity they were taken in for (a restore is meant to bring them back), and a
/// node whose identity the restore changed takes the new identity's copy in first.
pub const COPY_TAKEN_IN: &str = "pubky.settings_copy_taken_in";

/// Whether the node's contact is one the owner did not choose: none, or the one `set_sync`
/// derives from the identity when none was set (any identity's: one signed in before this one
/// left its own). It neither makes a node less fresh nor keeps a settings copy's contact out.
fn contact_unset(s: &crate::state::NodeState) -> bool {
    let c = s.contact();
    c.trim().is_empty() || c.trim().starts_with(&crate::state::profile_url(""))
}

/// The most identities [`COPY_TAKEN_IN`] keeps (the oldest goes first).
const COPY_TAKEN_IN_MAX: usize = 64;

/// The identities in [`COPY_TAKEN_IN`]; a plain z32 there (its first form) is a list of one.
fn copies_taken_in(lib: &Library) -> Vec<String> {
    let Some(v) = lib.get_setting(COPY_TAKEN_IN).ok().flatten() else {
        return Vec::new();
    };
    match serde_json::from_str::<Vec<String>>(&v) {
        Ok(list) => list,
        Err(_) if !v.trim().is_empty() && !v.trim_start().starts_with('[') => vec![v.trim().to_string()],
        Err(_) => Vec::new(),
    }
}

/// Whether this node has taken in `z32`'s settings copy ([`COPY_TAKEN_IN`]).
fn copy_taken_in(lib: &Library, z32: &str) -> bool {
    copies_taken_in(lib).iter().any(|z| same_key(z, z32))
}

/// Add `z32` to [`COPY_TAKEN_IN`] (callers hold the library lock, so two do not race).
fn note_copy_taken_in(lib: &Library, z32: &str) -> pm_library::Result<()> {
    let mut list = copies_taken_in(lib);
    if list.iter().any(|z| same_key(z, z32)) {
        return Ok(());
    }
    list.push(z32.to_string());
    let over = list.len().saturating_sub(COPY_TAKEN_IN_MAX);
    list.drain(..over);
    lib.set_setting(
        COPY_TAKEN_IN,
        &serde_json::to_string(&list).expect("a list of strings serializes"),
    )
}

/// The settings of a copy this node does not have (missing or empty here), of those it backs
/// up now (a sign-in an older node put in the copy stays out); a history delete counts when it
/// is later than this node's. Returns how many changed.
fn take_in_settings(lib: &Library, settings: &std::collections::BTreeMap<String, String>) -> u32 {
    let mut n = 0;
    for (k, val) in settings
        .iter()
        .filter(|(k, v)| is_backed_up(k) && !is_local_only_smart_setting(k, v))
    {
        // A history delete: the later one counts, and the listens here written before it go, as
        // on the node that deleted them
        if k == crate::listens::CLEARED {
            let before = crate::listens::cleared_before(lib);
            if let Ok(theirs) = val.parse() {
                if let Err(e) = crate::listens::adopt_cleared(lib, theirs) {
                    tracing::warn!(error = %e.message, "history deleted on another node");
                }
            }
            if crate::listens::cleared_before(lib) != before {
                n += 1;
            }
            continue;
        }
        let keep = lib
            .get_setting(k)
            .ok()
            .flatten()
            .is_some_and(|cur| !cur.is_empty());
        if !keep && lib.set_setting(k, val).is_ok() {
            n += 1;
        }
    }
    n
}

/// Report of a settings restore.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, Default)]
pub struct SettingsRestored {
    pub from_node: String,
    pub saved_at: i64,
    pub contact: bool,
    pub folders: Vec<String>,
    pub folders_missing: Vec<String>,
    pub settings: u32,
}

/// A session approved before the node used the social folders cannot write
/// `/pub/social/v1/`: say what to do about it.
fn tag_write_hint(msg: String) -> String {
    if msg.contains("403")
        || msg.to_lowercase().contains("forbidden")
        || msg.to_lowercase().contains("capabilit")
    {
        format!("{msg} (sign the node in with Pubky Ring again: tags now go to /pub/social/v1/tags/, which this session may not write)")
    } else {
        msg
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// No setting that can hold a token, a password or a session is ever copied to
    /// `/priv/pubky.music/settings.json` (plain JSON the homeserver operator can read).
    #[test]
    fn no_backed_up_setting_can_hold_a_sign_in() {
        for (key, _) in crate::backup::SECRET_SETTINGS {
            assert!(!is_backed_up(key), "{key} holds a sign-in");
            assert!(!is_backed_up(&format!("{key}.extra")), "{key}.extra");
        }
        for key in [
            "tidal.user",
            "spotify.user",
            "lastfm.session",
            "accounts.tokens",
            "stream.secret",
            "homeserver.owner_signup_token",
            "backup.schedule",
            // Named like a credential under a backed-up prefix
            "library.webdav_password",
            "library.session",
            "smart.api_key",
            "dsp/token",
            "outputs.upnp_addresses.user",
        ] {
            assert!(is_credential(key), "{key}");
            assert!(!is_backed_up(key), "{key}");
        }
        for key in [
            "tidal.playback_limit",
            "outputs.upnp_addresses",
            "subsonic.jukebox_zone",
            "dsp/upnp-kitchen",
            "library.write_ids",
            "home.layout",
            "smart.0035WKVKQDHSM",
        ] {
            assert!(is_backed_up(key), "{key} is the owner's setting");
        }
        assert!(!is_backed_up("tidal.collection"), "a cache");
    }

    #[test]
    fn the_settings_copy_leaves_sign_ins_out() {
        let lib = Library::open_in_memory().unwrap();
        // Fake values, put together at run time so secret scanners don't read the test as a leak
        let (access, refresh, pass) = (
            ["eyJ", "fake", "access"].join("."),
            ["fake", "refresh"].join("-"),
            ["fake", "pass"].join("-"),
        );
        let session = format!(
            "{{\"{}\":\"{access}\",\"{}\":\"{refresh}\",\"user_id\":5}}",
            ["access", "token"].join("_"),
            ["refresh", "token"].join("_")
        );
        for (k, v) in [
            ("tidal.user", session.as_str()),
            ("spotify.user", session.as_str()),
            ("tidal.playback_limit", "5"),
            ("library.write_ids", "true"),
            ("library.webdav_password", pass.as_str()),
            ("smart.0035WKVKQDHSM", "{}"),
        ] {
            lib.set_setting(k, v).unwrap();
        }
        let copy = backed_up_settings(&lib);
        assert_eq!(
            copy.keys().map(String::as_str).collect::<Vec<_>>(),
            ["library.write_ids", "smart.0035WKVKQDHSM", "tidal.playback_limit"]
        );
        let json = serde_json::to_string(&copy).unwrap();
        for secret in [refresh.as_str(), access.as_str(), pass.as_str()] {
            assert!(!json.contains(secret), "{json}");
        }
    }

    /// The node record says where the node is and never holds a credential: what the
    /// homeserver stores has no token, even when the record value carries one (ADR 0008).
    #[test]
    fn the_record_keeps_its_bundled_key_while_the_homeserver_doesnt_answer() {
        let key = "8pinxxgqs41n4aididenw5apqp1urfmzdztr8jt4abrkdn435ewo";
        let answered = serde_json::json!({ "public_key": "anotherkey" });
        assert_eq!(
            bundled_key(Ok(answered), Some(key.into())).as_deref(),
            Some("anotherkey"),
            "what the homeserver says now"
        );
        let down = crate::ApiError::new(
            axum::http::StatusCode::BAD_GATEWAY,
            "the bundled homeserver isn't answering",
        );
        assert_eq!(bundled_key(Err(down), Some(key.into())).as_deref(), Some(key));
        let down = crate::ApiError::new(axum::http::StatusCode::BAD_GATEWAY, "down");
        assert_eq!(bundled_key(Err(down), None), None);
    }

    #[test]
    fn the_node_record_holds_no_credential() {
        let r = node_record(
            "Living room",
            "http://192.168.1.10:7788",
            "0.3.0",
            Some("abc"),
            None,
        );
        let json = serde_json::to_string(&r).unwrap();
        assert!(!json.contains("token"), "{json}");
        assert!(
            !json.contains("bundled_homeserver"),
            "only with a homeserver of its own: {json}"
        );
        let with = node_record(
            "n",
            "u",
            "0",
            None,
            Some("8pinxxgqs41n4aididenw5apqp1urfmzdztr8jt4abrkdn435ewo"),
        );
        assert!(serde_json::to_string(&with)
            .unwrap()
            .contains("\"bundled_homeserver\":\"8pinx"));
        let fake = ["node", "api", "credential"].join("-");
        let mut old = r.clone();
        old.token = fake.clone();
        let json = serde_json::to_string(&old).unwrap();
        assert!(
            !json.contains(&fake),
            "a token never reaches the homeserver: {json}"
        );
        assert!(json.contains("192.168.1.10") && json.contains("Living room") && json.contains("abc"));
        // A record an older version wrote is still read, so the node can replace its token
        let written =
            serde_json::json!({"name": "n", "api_url": "u", "token": fake, "version": "0", "updated_at": 1});
        let read: pm_pubky::homeserver::NodeRecord = serde_json::from_value(written).unwrap();
        assert_eq!(read.token, fake);
    }

    /// Taking in a settings copy fills in only what the node does not have, of what it backs
    /// up, and never a sign-in an older node put in the copy.
    #[test]
    fn a_settings_copy_is_taken_in_without_replacing_what_the_node_has() {
        let lib = Library::open_in_memory().unwrap();
        lib.set_setting("home.layout", "mine").unwrap();
        lib.set_setting("smart.empty", "").unwrap();
        let copy: std::collections::BTreeMap<String, String> = [
            ("home.layout", "theirs"),
            ("smart.0035WKVKQDHSM", "{}"),
            ("smart.empty", "{\"name\":\"x\"}"),
            ("tidal.user", "a sign-in"),
            ("smart.session", "a sign-in under a prefix the copy carries"),
            ("not.backed.up", "x"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        assert_eq!(take_in_settings(&lib, &copy), 2);
        let get = |k: &str| lib.get_setting(k).unwrap();
        assert_eq!(get("home.layout").as_deref(), Some("mine"));
        assert_eq!(get("smart.0035WKVKQDHSM").as_deref(), Some("{}"));
        assert_eq!(get("smart.empty").as_deref(), Some("{\"name\":\"x\"}"));
        assert_eq!(get("tidal.user"), None);
        assert_eq!(get("smart.session"), None);
        assert_eq!(get("not.backed.up"), None);
        // Again: nothing left to take in
        assert_eq!(take_in_settings(&lib, &copy), 0);
    }

    /// What the pull takes from the homeserver: a post the node has not, and a version newer
    /// than the node's row; never the copy of a post that was edited or deleted here since.
    #[test]
    fn a_pull_does_not_take_what_is_older_than_the_nodes_row() {
        assert!(pull_takes(10, None));
        // (the row's time, its last push or pull, tombstone)
        assert!(
            pull_takes(40, Some((10, Some(30), false))),
            "written elsewhere since"
        );
        assert!(
            !pull_takes(30, Some((10, Some(30), false))),
            "the version this node pushed"
        );
        // Waiting to be pushed: never replaced, whatever the times say. An edited review or a
        // listen moved to the other folder keeps its old time (20), a collection has its edit's
        assert!(!pull_takes(90, Some((20, None, false))));
        assert!(!pull_takes(90, Some((40, Some(30), false))));
        // Deleted here and not pushed yet: the homeserver's copy does not bring it back
        assert!(!pull_takes(30, Some((50, Some(30), true))));
        assert!(!pull_takes(90, Some((50, None, true))));
    }

    /// Every identity whose settings copy was taken in stays noted (A, then B, then A again is
    /// not fresh for A), a plain z32 (the setting's first form) reads as one, and the list keeps
    /// at most its limit, the oldest going first.
    #[test]
    fn the_copies_taken_in_are_kept_per_identity() {
        let lib = Library::open_in_memory().unwrap();
        assert!(!copy_taken_in(&lib, "a"));
        note_copy_taken_in(&lib, "a").unwrap();
        note_copy_taken_in(&lib, "b").unwrap();
        note_copy_taken_in(&lib, "a").unwrap();
        assert!(copy_taken_in(&lib, "a") && copy_taken_in(&lib, "b"));
        assert_eq!(copies_taken_in(&lib), ["a", "b"]);
        lib.set_setting(COPY_TAKEN_IN, "plainz32").unwrap();
        assert!(copy_taken_in(&lib, "plainz32"));
        note_copy_taken_in(&lib, "b").unwrap();
        assert_eq!(copies_taken_in(&lib), ["plainz32", "b"]);
        for i in 0..COPY_TAKEN_IN_MAX {
            note_copy_taken_in(&lib, &format!("z{i}")).unwrap();
        }
        let list = copies_taken_in(&lib);
        assert_eq!(list.len(), COPY_TAKEN_IN_MAX);
        assert!(!copy_taken_in(&lib, "plainz32") && !copy_taken_in(&lib, "b"));
        let newest = format!("z{}", COPY_TAKEN_IN_MAX - 1);
        assert_eq!(list.last(), Some(&newest));
    }

    /// Keys are shown and written as the plain 52 characters since 2026-12-14; an account noted
    /// before with the SDK's `pubky<z32>` form is still the same account (a copy taken in is not
    /// taken in again, a copy job or upload of theirs is not "another account's").
    #[test]
    fn a_key_noted_with_the_old_prefix_is_the_same_account() {
        const K: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let old = format!("pubky{K}");
        assert!(same_key(K, &old) && same_key(&old, K) && same_key(K, K));
        assert!(!same_key(
            K,
            "8pinxxgqs41n4aididenw5apqp1urfmzdztr8jt4abrkdn435ewo"
        ));
        // Only a whole key loses the prefix: a short value that starts with it stays itself
        assert!(!same_key("pubkyabc", "abc"));
        let lib = Library::open_in_memory().unwrap();
        lib.set_setting(COPY_TAKEN_IN, &serde_json::to_string(&[&old]).unwrap())
            .unwrap();
        assert!(copy_taken_in(&lib, K), "taken in before, under the old form");
        note_copy_taken_in(&lib, K).unwrap();
        assert_eq!(copies_taken_in(&lib), vec![old], "noted once");
    }

    #[tokio::test]
    async fn collection_tags_follow_one_rule_for_hold_cleanup_skip_and_notes() {
        const ME: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        const BOB: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";

        let lib = Library::open_in_memory().unwrap();
        let lock = Arc::new(pm_library::LibraryLock::new(lib));
        let io = FakeOwnerHs::new(ME);

        // 1. Failing post write keeps own-collection tag held back without writing tag file (B4/B3b).
        let col1_id = pm_pubky::ids::timestamp_id(1_700_000_000_000_000);
        let col1_uri = format!("pubky://{ME}/pub/social/v1/posts/{col1_id}");
        {
            let l = lock.lock().unwrap();
            let post = MusicPost::new(MusicContent::Playlist(pm_pubky::schemas::Playlist::new(
                "Col 1",
                None,
                None,
                vec![],
            )));
            l.upsert_music_post(&pm_library::posts::MusicPostRow {
                id: col1_id.clone(),
                kind: TYPE_PLAYLIST.into(),
                visibility: "public".into(),
                json: serde_json::to_string(&post.post).unwrap(),
                created_at: 1,
                updated_at: 1,
                synced_at: Some(1),
                deleted: false,
            })
            .unwrap();
            let (tag, tid) = crate::tags::make_tag_url(&col1_uri, "dub").unwrap();
            l.add_tag(&tid, &tag.uri, &tag.label, tag.created_at).unwrap();
        }
        let mut rep = SyncReport::default();
        let pending = lock.lock().unwrap().unsynced_tags().unwrap();
        let def: Vec<_> = pending
            .into_iter()
            .filter_map(|r| crate::playlists::own_post_id(&r.uri, ME).map(|pid| (r, pid)))
            .collect();
        super::finish_deferred_own_tags(&io, &lock, def, Vec::new(), &mut rep)
            .await
            .unwrap();
        assert_eq!(rep.pending, 1);
        assert!(
            io.pub_files.lock().unwrap().is_empty(),
            "no tag file written while post failed"
        );

        // 2. Rename on an own bookmarked note keeps old tag if held new tag is dropped, across Sync 1 AND Sync 2 (Rule 5 / B3b).
        let note_id = pm_pubky::ids::timestamp_id(1_700_000_001_000_000);
        let note_uri = format!("pubky://{ME}/pub/social/v1/posts/{note_id}");
        let (old_tag, old_tid) = crate::tags::make_tag_url(&note_uri, "oldnote").unwrap();
        let old_path = format!("{}{old_tid}.json", v1::tags_dir());
        io.write_pub(&old_path, &serde_json::to_vec(&old_tag).unwrap());
        let (new_tag, new_tid) = crate::tags::make_tag_url(&note_uri, "newnote").unwrap();
        {
            let l = lock.lock().unwrap();
            l.add_tag(&old_tid, &note_uri, "oldnote", 1).unwrap();
            l.mark_tag_synced(&old_tid, 1).unwrap();
            l.remove_tag(&note_uri, "oldnote").unwrap();
            l.add_tag(&new_tid, &note_uri, &new_tag.label, new_tag.created_at)
                .unwrap();
        }
        let note_old_row = lock
            .lock()
            .unwrap()
            .unsynced_tags()
            .unwrap()
            .into_iter()
            .find(|r| r.id == old_tid)
            .expect("tombstoned oldnote");
        let note_new_row = lock
            .lock()
            .unwrap()
            .unsynced_tags()
            .unwrap()
            .into_iter()
            .find(|r| r.id == new_tid)
            .expect("pending newnote");
        let mut rep2 = SyncReport::default();
        super::finish_deferred_own_tags(
            &io,
            &lock,
            vec![(note_new_row, note_id.clone())],
            vec![note_old_row],
            &mut rep2,
        )
        .await
        .unwrap();
        assert!(
            io.pub_files.lock().unwrap().contains_key(&old_path),
            "old tag on bookmarked note must stay on Sync 1"
        );
        // Simulate Sync 2: no unsynced deletes remain on oldnote!
        let remaining_unsynced = lock.lock().unwrap().unsynced_tags().unwrap();
        assert!(
            !remaining_unsynced.iter().any(|r| r.id == old_tid),
            "oldnote must be restored to synced so Sync 2 does not delete it: {remaining_unsynced:?}"
        );
        assert!(
            lock.lock()
                .unwrap()
                .tag_by_id(&old_tid)
                .unwrap()
                .is_some_and(|r| !r.deleted),
            "oldnote remains live locally"
        );

        // 3. Cross-device tag + Delete with initial 500 -> stays on closed_deleted, then next clean run deletes it (Rule 3 / B1).
        let (rem_tag, rem_tid) = crate::tags::make_tag_url(&col1_uri, "remote").unwrap();
        let rem_path = format!("{}{rem_tid}.json", v1::tags_dir());
        io.write_pub(&rem_path, &serde_json::to_vec(&rem_tag).unwrap());
        {
            let l = lock.lock().unwrap();
            crate::playlists::add_closed_deleted(&l, Some(ME), &col1_id).unwrap();
            l.delete_music_post(&col1_id, 10).unwrap();
        }
        *io.fail_list_sub.lock().unwrap() = Some(v1::tags_dir());
        let mut rep3 = SyncReport::default();
        super::pull_and_clean_tags(&io, &lock, true, false, false, None, &mut rep3)
            .await
            .unwrap();
        assert!(crate::playlists::closed_deleted(&lock.lock().unwrap()).contains(&col1_uri));
        assert!(io.pub_files.lock().unwrap().contains_key(&rem_path));

        *io.fail_list_sub.lock().unwrap() = None;
        let mut rep4 = SyncReport::default();
        super::pull_and_clean_tags(&io, &lock, true, false, false, None, &mut rep4)
            .await
            .unwrap();
        assert!(
            !io.pub_files.lock().unwrap().contains_key(&rem_path),
            "closed tag deleted once homeserver recovers"
        );
        assert!(
            !crate::playlists::closed_deleted(&lock.lock().unwrap()).contains(&col1_uri),
            "closed_deleted retires after clean read"
        );

        // 4. Followed collection arriving via bookmark sync brings its skipped tag in (Rule 2 / B5).
        let bob_col = pm_pubky::ids::timestamp_id(1_700_000_002_000_000);
        let bob_uri = format!("pubky://{BOB}/pub/social/v1/posts/{bob_col}");
        let (bob_tag, bob_tid) = crate::tags::make_tag_url(&bob_uri, "dubplate").unwrap();
        let bob_path = format!("{}{bob_tid}.json", v1::tags_dir());
        io.write_pub(&bob_path, &serde_json::to_vec(&bob_tag).unwrap());
        let mut rep5 = SyncReport::default();
        super::pull_and_clean_tags(&io, &lock, true, false, false, None, &mut rep5)
            .await
            .unwrap();
        assert!(
            lock.lock().unwrap().tag_by_id(&bob_tid).unwrap().is_none(),
            "unread bookmark skipped with address"
        );

        // Confirming bob_uri as a bookmarked collection imports its previously skipped tag.
        {
            let l = lock.lock().unwrap();
            l.add_bookmark(&Bookmark::id_of(&bob_uri), &bob_uri, 10).unwrap();
            crate::bookmarks::mark_known_collections(&l, std::slice::from_ref(&bob_uri), None).unwrap();
        }
        let mut rep6 = SyncReport::default();
        super::pull_and_clean_tags(&io, &lock, true, false, false, None, &mut rep6)
            .await
            .unwrap();
        assert!(
            lock.lock().unwrap().tag_by_id(&bob_tid).unwrap().is_some(),
            "skipped tag imported once bookmark confirmed"
        );
    }

    #[tokio::test]
    async fn owner_collection_tag_sync_rules_all_cases() {
        const ALICE: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        const BOB: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";

        let lib = Library::open_in_memory().unwrap();
        let lock = Arc::new(pm_library::LibraryLock::new(lib));
        let owner_id = v1::PubkyId::try_from(ALICE).unwrap();

        let mk_playlist_post = |name: &str, ts: i64| -> (String, MusicPost, serde_json::Value) {
            let mut pl = pm_pubky::schemas::Playlist::new(name, None, None, vec![]);
            pl.created_at = ts;
            pl.updated_at = ts;
            let id = pm_pubky::ids::timestamp_id(ts);
            let mp = MusicPost::new(MusicContent::Playlist(pl));
            let v1p = v1::to_v1(&mp.content).unwrap();
            (id, mp, v1p.to_json())
        };

        // Case 1 (a, b, c): Collection public on another device (with local private copy) + own tag there
        // 1a: remote collection read fails -> write priv version too so pull_v1 actually calls get_bytes and fails
        let io = FakeOwnerHs::new(ALICE);
        let (id_1a, mp_1a, json_1a) = mk_playlist_post("Case 1a", 1_792_540_001_000_000);
        let uri_1a = format!("pubky://{ALICE}/pub/social/v1/posts/{id_1a}");
        let v1_1a_path = v1::to_v1(&mp_1a.content)
            .unwrap()
            .version_path(&id_1a, None, v1::Root::Pub, &owner_id)
            .unwrap();
        let priv_1a_path = v1::to_v1(&mp_1a.content)
            .unwrap()
            .version_path(&id_1a, None, v1::Root::Priv, &owner_id)
            .unwrap();
        io.write_pub(&v1_1a_path, &serde_json::to_vec(&json_1a).unwrap());
        io.write_priv(&priv_1a_path, &serde_json::to_vec(&json_1a).unwrap());
        let (tag_1a, tid_1a) = crate::tags::make_tag_url(&uri_1a, "otherdev").unwrap();
        let tag_1a_path = format!("{}{tid_1a}.json", v1::tags_dir());
        io.write_pub(&tag_1a_path, &serde_json::to_vec(&tag_1a).unwrap());
        {
            let l = lock.lock().unwrap();
            l.upsert_music_post(&pm_library::posts::MusicPostRow {
                id: id_1a.clone(),
                kind: TYPE_PLAYLIST.into(),
                visibility: "private".into(),
                json: serde_json::to_string(&mp_1a.post).unwrap(),
                created_at: 1,
                updated_at: 1,
                synced_at: Some(1),
                deleted: false,
            })
            .unwrap();
            l.add_tag(&tid_1a, &uri_1a, "otherdev", 1).unwrap();
            l.mark_tag_synced(&tid_1a, 1).unwrap();
        }
        *io.fail_get_sub.lock().unwrap() = Some(id_1a.clone());
        let mut rep = SyncReport::default();
        super::sync_posts_and_tags(&io, &lock, true, false, false, None, None, &mut rep)
            .await
            .unwrap();
        assert_eq!(
            io.get_fail_hits.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "1a: pull_v1 attempted get_bytes"
        );
        assert!(
            io.pub_files.lock().unwrap().contains_key(&tag_1a_path),
            "1a: failed get keeps remote tag"
        );

        // 1b: remote collection has unreadable version JSON (newest edit on both roots) -> read attempted & remote tag stays
        *io.fail_get_sub.lock().unwrap() = None;
        io.write_pub(&v1_1a_path, b"{not valid json");
        io.write_priv(&priv_1a_path, b"{not valid json");
        let mut rep_1b = SyncReport::default();
        super::sync_posts_and_tags(&io, &lock, true, false, false, None, None, &mut rep_1b)
            .await
            .unwrap();
        assert!(
            io.pub_files.lock().unwrap().contains_key(&tag_1a_path),
            "1b: corrupt version keeps tag"
        );

        // 1c: mid-run publish while locally closed -> has_public_post sees Yes right before deleting and preserves tag!
        io.pub_files.lock().unwrap().clear();
        io.priv_files.lock().unwrap().clear();
        io.write_pub(&tag_1a_path, &serde_json::to_vec(&tag_1a).unwrap());
        {
            let l = lock.lock().unwrap();
            crate::playlists::add_closed_deleted(&l, Some(ALICE), &id_1a).unwrap();
        }
        let pub_path_c = v1_1a_path.clone();
        let pub_bytes_c = serde_json::to_vec(&json_1a).unwrap();
        *io.on_list.lock().unwrap() = Some(Box::new(move |dir, hs| {
            if dir.starts_with(&v1::tags_dir()) {
                hs.write_pub(&pub_path_c, &pub_bytes_c);
            }
        }));
        let mut rep_1c = SyncReport::default();
        super::sync_posts_and_tags(&io, &lock, true, false, false, None, None, &mut rep_1c)
            .await
            .unwrap();
        *io.on_list.lock().unwrap() = None;
        assert!(
            io.pub_files.lock().unwrap().contains_key(&tag_1a_path),
            "1c: mid-run publish seen by has_public_post preserves tag"
        );

        // Case 2: Failing post write holds tag back, next run succeeds and writes post + tag
        let (id_2, mp_2, _) = mk_playlist_post("Fail Write", 1_792_540_002_000_000);
        let uri_2 = format!("pubky://{ALICE}/pub/social/v1/posts/{id_2}");
        {
            let l = lock.lock().unwrap();
            l.upsert_music_post(&pm_library::posts::MusicPostRow {
                id: id_2.clone(),
                kind: TYPE_PLAYLIST.into(),
                visibility: "public".into(),
                json: serde_json::to_string(&mp_2.post).unwrap(),
                created_at: 1,
                updated_at: 2,
                synced_at: None,
                deleted: false,
            })
            .unwrap();
            let (t2, tid2) = crate::tags::make_tag_url(&uri_2, "holdtag").unwrap();
            l.add_tag(&tid2, &t2.uri, &t2.label, t2.created_at).unwrap();
        }
        *io.fail_write_sub.lock().unwrap() = Some("/posts/".into());
        let mut rep_2a = SyncReport::default();
        super::sync_posts_and_tags(&io, &lock, true, false, false, None, None, &mut rep_2a)
            .await
            .unwrap();
        assert!(rep_2a.pending >= 1);
        assert!(
            !io.pub_files
                .lock()
                .unwrap()
                .keys()
                .any(|k| k.contains(&crate::tags::make_tag_url(&uri_2, "holdtag").unwrap().1)),
            "Case 2: no tag file written while post write failed"
        );
        *io.fail_write_sub.lock().unwrap() = None;
        let mut rep_2b = SyncReport::default();
        super::sync_posts_and_tags(&io, &lock, true, false, false, None, None, &mut rep_2b)
            .await
            .unwrap();
        let pub_keys: Vec<String> = io.pub_files.lock().unwrap().keys().cloned().collect();
        let priv_keys: Vec<String> = io.priv_files.lock().unwrap().keys().cloned().collect();
        let up_posts = lock.lock().unwrap().unsynced_music_posts().unwrap();
        let up_tags = lock.lock().unwrap().unsynced_tags().unwrap();
        let hold_tid = crate::tags::make_tag_url(&uri_2, "holdtag").unwrap().1;
        assert!(
            pub_keys.iter().any(|k| k.contains(&id_2))
                && pub_keys.iter().any(|k| k.contains(&hold_tid)),
            "Case 2: next run writes both post and held tag: rep_2a={rep_2a:?} rep_2b={rep_2b:?} pub={pub_keys:?} priv={priv_keys:?} unsynced_posts={up_posts:?} unsynced_tags={up_tags:?}",
        );

        // Case 4: Made private on another device (newer edit) -> private post pulled, own tag cleaned remotely & locally
        io.pub_files.lock().unwrap().retain(|k, _| !k.contains(&id_2));
        let newer_head = pm_pubky::ids::timestamp_id(now_micros() + 1_000_000);
        let priv_path_2 = v1::to_v1(&mp_2.content)
            .unwrap()
            .version_path(&id_2, Some(&newer_head), v1::Root::Priv, &owner_id)
            .unwrap();
        io.write_priv(
            &priv_path_2,
            &serde_json::to_vec(&mk_playlist_post("Fail Write", 1_792_540_002_000_000).2).unwrap(),
        );
        let tid_2 = crate::tags::make_tag_url(&uri_2, "holdtag").unwrap().1;
        let mut rep_4 = SyncReport::default();
        super::sync_posts_and_tags(&io, &lock, true, false, false, None, None, &mut rep_4)
            .await
            .unwrap();
        assert_eq!(
            lock.lock()
                .unwrap()
                .get_music_post(&id_2)
                .unwrap()
                .unwrap()
                .visibility,
            "private"
        );
        assert!(
            !io.pub_files.lock().unwrap().keys().any(|k| k.contains(&tid_2)),
            "Case 4: remote private removes own tag off homeserver"
        );
        assert!(lock.lock().unwrap().tag_by_id(&tid_2).unwrap().is_none());

        // Case 5 & Case 8 (partial tag read + 500 on delete):
        // Case 5: closed_deleted with 500 on delete stays until next clean pass
        let id_5 = pm_pubky::ids::timestamp_id(1_792_540_005_000_000);
        let uri_5 = format!("pubky://{ALICE}/pub/social/v1/posts/{id_5}");
        let (t5, tid5) = crate::tags::make_tag_url(&uri_5, "closed5").unwrap();
        let path_5 = format!("{}{tid5}.json", v1::tags_dir());
        io.write_pub(&path_5, &serde_json::to_vec(&t5).unwrap());
        {
            let l = lock.lock().unwrap();
            crate::playlists::add_closed_deleted(&l, Some(ALICE), &id_5).unwrap();
        }
        *io.fail_delete_sub.lock().unwrap() = Some(tid5.clone());
        let mut rep_5a = SyncReport::default();
        super::sync_posts_and_tags(&io, &lock, true, false, false, None, None, &mut rep_5a)
            .await
            .unwrap();
        assert!(crate::playlists::closed_deleted_for(&lock.lock().unwrap(), ALICE)
            .unwrap()
            .contains(&uri_5));
        assert!(io.pub_files.lock().unwrap().contains_key(&path_5));
        *io.fail_delete_sub.lock().unwrap() = None;

        // 500 on listing `/pub/social/v1/posts/{id_5}/` -> has_public_post == Unknown -> keeps tag & closed_deleted
        *io.fail_list_sub.lock().unwrap() = Some(id_5.clone());
        let mut rep_5_post_list = SyncReport::default();
        super::sync_posts_and_tags(&io, &lock, true, false, false, None, None, &mut rep_5_post_list)
            .await
            .unwrap();
        assert!(crate::playlists::closed_deleted_for(&lock.lock().unwrap(), ALICE)
            .unwrap()
            .contains(&uri_5));
        assert!(io.pub_files.lock().unwrap().contains_key(&path_5));
        *io.fail_list_sub.lock().unwrap() = None;

        // Case 8 (s L2): partial tag failure (bad_tid 500) pulls healthy tag AND does NOT retire closed_deleted until clean!
        let (t_ok, tid_ok) = crate::tags::make_tag_url("https://tidal.com/track/88", "healthy").unwrap();
        io.write_pub(
            &format!("{}{tid_ok}.json", v1::tags_dir()),
            &serde_json::to_vec(&t_ok).unwrap(),
        );
        let bad_tid = pm_pubky::ids::timestamp_id(1_792_540_008_000_000);
        io.write_pub(&format!("{}{bad_tid}.json", v1::tags_dir()), b"{}");
        *io.fail_get_sub.lock().unwrap() = Some(bad_tid.clone());
        let mut rep_8 = SyncReport::default();
        super::sync_posts_and_tags(&io, &lock, true, false, false, None, None, &mut rep_8)
            .await
            .unwrap();
        assert!(
            lock.lock().unwrap().tag_by_id(&tid_ok).unwrap().is_some(),
            "s L2: healthy tag pulled despite one 500"
        );
        assert!(
            crate::playlists::closed_deleted_for(&lock.lock().unwrap(), ALICE)
                .unwrap()
                .contains(&uri_5),
            "incomplete tag pass must not retire closed_deleted"
        );
        *io.fail_get_sub.lock().unwrap() = None;
        let mut rep_5b = SyncReport::default();
        super::sync_posts_and_tags(&io, &lock, true, false, false, None, None, &mut rep_5b)
            .await
            .unwrap();
        assert!(!io.pub_files.lock().unwrap().contains_key(&path_5));
        assert!(
            !crate::playlists::closed_deleted_for(&lock.lock().unwrap(), ALICE)
                .unwrap()
                .contains(&uri_5)
        );

        // Case 6: Collection deleted here (closed_deleted), brought back public on another device -> restored & tag kept!
        let (id_6, mp_6, json_6) = mk_playlist_post("Resurrected Mix", 1_792_540_006_000_000);
        let uri_6 = format!("pubky://{ALICE}/pub/social/v1/posts/{id_6}");
        let v1_6 = v1::to_v1(&mp_6.content).unwrap();
        let priv_path_6 = v1_6.version_path(&id_6, None, v1::Root::Priv, &owner_id).unwrap();
        let pub_path_6 = v1_6.version_path(&id_6, None, v1::Root::Pub, &owner_id).unwrap();
        io.write_priv(&priv_path_6, &serde_json::to_vec(&json_6).unwrap());
        io.write_pub(&pub_path_6, &serde_json::to_vec(&json_6).unwrap());
        let (t6, tid6) = crate::tags::make_tag_url(&uri_6, "backagain").unwrap();
        let t6_path = format!("{}{tid6}.json", v1::tags_dir());
        io.write_pub(&t6_path, &serde_json::to_vec(&t6).unwrap());
        {
            let l = lock.lock().unwrap();
            crate::playlists::add_closed_deleted(&l, Some(ALICE), &id_6).unwrap();
        }
        let mut rep_6 = SyncReport::default();
        super::sync_posts_and_tags(&io, &lock, true, false, false, None, None, &mut rep_6)
            .await
            .unwrap();
        assert!(
            !crate::playlists::closed_deleted_for(&lock.lock().unwrap(), ALICE)
                .unwrap()
                .contains(&uri_6)
        );
        assert_eq!(
            lock.lock()
                .unwrap()
                .get_music_post(&id_6)
                .unwrap()
                .unwrap()
                .visibility,
            "public"
        );
        assert!(
            io.pub_files.lock().unwrap().contains_key(&t6_path),
            "Case 6: brought-back collection keeps tag"
        );

        // Case 9: Person A unfinished cleanup stays scoped to A across Person B sign-in/out, and completes when A returns!
        let io_a = FakeOwnerHs::new(ALICE);
        let id_9 = pm_pubky::ids::timestamp_id(1_792_540_009_000_000);
        let uri_9 = format!("pubky://{ALICE}/pub/social/v1/posts/{id_9}");
        let (t9, tid9) = crate::tags::make_tag_url(&uri_9, "alice9").unwrap();
        let t9_path = format!("{}{tid9}.json", v1::tags_dir());
        io_a.write_pub(&t9_path, &serde_json::to_vec(&t9).unwrap());
        {
            let l = lock.lock().unwrap();
            crate::playlists::add_closed_deleted(&l, Some(ALICE), &id_9).unwrap();
        }
        // Switch to Bob & sync cleanly
        let io_b = FakeOwnerHs::new(BOB);
        let mut rep_b = SyncReport::default();
        super::sync_posts_and_tags(&io_b, &lock, true, false, false, None, None, &mut rep_b)
            .await
            .unwrap();
        assert!(
            crate::playlists::closed_deleted(&lock.lock().unwrap()).contains(&uri_9),
            "Case 9: Person B sync must NOT discard Person A's closed_deleted"
        );
        // Switch back to Alice -> cleanup runs & completes!
        // An extra non-tag/stranger file on shared homeserver stays untouched
        let extra_pub = "/pub/social/v1/posts/not-a-playlist.json";
        io_a.write_pub(extra_pub, br#"{"keep":true}"#);
        let mut rep_a = SyncReport::default();
        super::sync_posts_and_tags(&io_a, &lock, true, false, false, None, None, &mut rep_a)
            .await
            .unwrap();
        assert!(!io_a.pub_files.lock().unwrap().contains_key(&t9_path));
        assert!(io_a.pub_files.lock().unwrap().contains_key(extra_pub));
        assert!(
            !crate::playlists::closed_deleted_for(&lock.lock().unwrap(), ALICE)
                .unwrap()
                .contains(&uri_9)
        );
    }

    async fn call_app(
        app: &axum::Router,
        method: &str,
        uri: &str,
        body: Option<serde_json::Value>,
    ) -> (axum::http::StatusCode, serde_json::Value) {
        use axum::body::Body;
        use http_body_util::BodyExt;
        use tower::ServiceExt;
        let mut req = axum::http::Request::builder().method(method).uri(uri);
        let body = match body {
            Some(v) => {
                req = req.header("content-type", "application/json");
                Body::from(v.to_string())
            }
            None => Body::empty(),
        };
        let resp = app.clone().oneshot(req.body(body).unwrap()).await.unwrap();
        let st = resp.status();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let v = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
        (st, v)
    }

    #[tokio::test]
    async fn single_playlist_press_aborts_on_incomplete_listing_and_completes_after_lock() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let key = "zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o";
        let hs = Arc::new(FakeOwnerHs::new(key));
        s.set_owner_hs(hs.clone());
        s.library
            .lock()
            .unwrap()
            .set_setting(super::OWNER_Z32_KEY, key)
            .unwrap();

        let (st, created) = {
            let app = crate::router(s.clone());
            call_app(
                &app,
                "POST",
                "/v1/playlists",
                Some(serde_json::json!({"name": "Press Test"})),
            )
            .await
        };
        assert_eq!(st, axum::http::StatusCode::OK);
        let id = created["summary"]["id"].as_str().unwrap().to_string();

        // Failing private listing on Share -> writes nothing & stays unsynced (s M4, t 5)
        *hs.incomplete_list_sub.lock().unwrap() = Some(format!("/priv/social/v1/posts/{id}/"));
        let app = crate::router(s.clone());
        let (st, _) = call_app(
            &app,
            "PUT",
            &format!("/v1/playlists/{id}/visibility"),
            Some(serde_json::json!({"public": true})),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        assert!(
            hs.pub_files.lock().unwrap().keys().all(|k| !k.contains(&id)),
            "incomplete priv listing aborts Share push cleanly"
        );
        assert_eq!(crate::storage::pending(&s), 1);

        // Recover listing -> next sync pushes right version cleanly
        *hs.incomplete_list_sub.lock().unwrap() = None;
        let mut rep = SyncReport::default();
        super::sync_posts_and_tags(hs.as_ref(), &s.library, true, false, false, None, None, &mut rep)
            .await
            .unwrap();
        assert!(hs.pub_files.lock().unwrap().keys().any(|k| k.contains(&id)));

        // Owner pass lock held during Make private: route answers within 5s timeout, task finishes once lock released (`t 2`)
        let pass_guard = s.owner_hs_pass.lock().await;
        let started = std::time::Instant::now();
        let (st, priv_res) = tokio::time::timeout(
            std::time::Duration::from_secs(7),
            call_app(
                &app,
                "PUT",
                &format!("/v1/playlists/{id}/visibility"),
                Some(serde_json::json!({"public": false})),
            ),
        )
        .await
        .expect("route must answer without hanging past 5s");
        assert_eq!(st, axum::http::StatusCode::OK);
        assert!(started.elapsed() >= std::time::Duration::from_secs(4));
        assert!(priv_res["summary"]["visibility"] == "private");
        drop(pass_guard);

        for _ in 0..40 {
            if hs.pub_files.lock().unwrap().keys().all(|k| !k.contains(&id)) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert!(
            hs.pub_files.lock().unwrap().keys().all(|k| !k.contains(&id)),
            "spawned press task cleans public post once pass lock releases"
        );
    }

    #[tokio::test]
    async fn r5_t2_pure_private_stays_off_closed_clean_retry() {
        const ALICE: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let hs = Arc::new(FakeOwnerHs::new(ALICE));
        s.set_owner_hs(hs.clone());
        s.library
            .lock()
            .unwrap()
            .set_setting(super::OWNER_Z32_KEY, ALICE)
            .unwrap();
        {
            let l = s.library.lock().unwrap();
            let pure_id = pm_pubky::ids::timestamp_id(1_792_560_001_000_000);
            let mut pl = pm_pubky::schemas::Playlist::new("Pure Private", None, None, vec![]);
            pl.created_at = 1_792_560_001_000_000;
            pl.updated_at = 1_792_560_001_000_000;
            let mp = MusicPost::new(MusicContent::Playlist(pl));
            l.upsert_music_post(&pm_library::posts::MusicPostRow {
                id: pure_id,
                kind: TYPE_PLAYLIST.into(),
                visibility: "private".into(),
                json: serde_json::to_string(&mp.post).unwrap(),
                created_at: 100,
                updated_at: 100,
                synced_at: Some(100),
                deleted: false,
            })
            .unwrap();
        }
        *hs.fail_list_sub.lock().unwrap() = Some(v1::tags_dir().to_string());
        let mut rep_pure = SyncReport::default();
        super::pull_and_clean_tags(hs.as_ref(), &s.library, true, false, false, None, &mut rep_pure)
            .await
            .unwrap();
        assert!(
            super::load_closed_clean_retry(&s.library.lock().unwrap()).is_empty(),
            "Test 2: pure private collection stays off closed_clean_retry on read error"
        );
        assert_eq!(crate::storage::pending(&s), 0);
    }

    #[tokio::test]
    async fn r5_t1_tag_error_keeps_closed_clean_retry() {
        const ALICE: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let hs = Arc::new(FakeOwnerHs::new(ALICE));
        s.set_owner_hs(hs.clone());
        s.library
            .lock()
            .unwrap()
            .set_setting(super::OWNER_Z32_KEY, ALICE)
            .unwrap();

        let id_1 = pm_pubky::ids::timestamp_id(1_792_560_002_000_000);
        let uri_1 = crate::playlists::closed_post_uri(ALICE, &id_1);
        let (t1, tid1) = crate::tags::make_tag_url(&uri_1, "oldtag").unwrap();
        let t1_path = format!("{}{tid1}.json", v1::tags_dir());
        hs.write_pub(&t1_path, &serde_json::to_vec(&t1).unwrap());
        let bad_tid = pm_pubky::ids::timestamp_id(1_792_560_003_000_000);
        hs.write_pub(&format!("{}{bad_tid}.json", v1::tags_dir()), b"{}");
        {
            let l = s.library.lock().unwrap();
            crate::playlists::add_closed_deleted(&l, Some(ALICE), &id_1).unwrap();
            let mut set = HashSet::new();
            set.insert(uri_1.clone());
            super::save_closed_clean_retry(&l, &set).unwrap();
        }
        *hs.fail_get_sub.lock().unwrap() = Some(bad_tid);
        let mut rep_1 = SyncReport::default();
        super::pull_and_clean_tags(hs.as_ref(), &s.library, true, false, false, None, &mut rep_1)
            .await
            .unwrap();
        assert!(!hs.pub_files.lock().unwrap().contains_key(&t1_path));
        assert!(
            super::load_closed_clean_retry(&s.library.lock().unwrap()).contains(&uri_1),
            "Test 1: error reading another tag file must keep closed_clean_retry"
        );
    }

    #[tokio::test]
    async fn r5_t3_single_press_keeps_other_retry() {
        const ALICE: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let hs = Arc::new(FakeOwnerHs::new(ALICE));
        s.set_owner_hs(hs.clone());
        s.library
            .lock()
            .unwrap()
            .set_setting(super::OWNER_Z32_KEY, ALICE)
            .unwrap();
        let id_1 = pm_pubky::ids::timestamp_id(1_792_560_002_000_000);
        let uri_1 = crate::playlists::closed_post_uri(ALICE, &id_1);
        let id_b = pm_pubky::ids::timestamp_id(1_792_560_004_000_000);
        let uri_b = crate::playlists::closed_post_uri(ALICE, &id_b);
        {
            let l = s.library.lock().unwrap();
            crate::playlists::add_closed_deleted(&l, Some(ALICE), &id_1).unwrap();
            crate::playlists::add_closed_deleted(&l, Some(ALICE), &id_b).unwrap();
            let mut set = HashSet::new();
            set.insert(uri_1.clone());
            set.insert(uri_b.clone());
            super::save_closed_clean_retry(&l, &set).unwrap();
        }
        let mut rep_single = SyncReport::default();
        super::pull_and_clean_tags(
            hs.as_ref(),
            &s.library,
            true,
            false,
            false,
            Some(&id_1),
            &mut rep_single,
        )
        .await
        .unwrap();
        let after_single = super::load_closed_clean_retry(&s.library.lock().unwrap());
        assert!(!after_single.contains(&uri_1), "Test 3: pressed id_1 cleared");
        assert!(after_single.contains(&uri_b), "Test 3: unpressed id_b preserved");
    }

    #[tokio::test]
    async fn r5_t4_too_large_tag_skipped_without_error() {
        const ALICE: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let hs = Arc::new(FakeOwnerHs::new(ALICE));
        s.set_owner_hs(hs.clone());
        s.library
            .lock()
            .unwrap()
            .set_setting(super::OWNER_Z32_KEY, ALICE)
            .unwrap();
        let big_tid = pm_pubky::ids::timestamp_id(1_792_560_005_000_000);
        hs.write_pub(&format!("{}{big_tid}.json", v1::tags_dir()), b"{}");
        *hs.too_large_sub.lock().unwrap() = Some(big_tid);
        hs.get_fail_hits.store(0, std::sync::atomic::Ordering::SeqCst);
        let mut rep_big1 = SyncReport::default();
        super::pull_and_clean_tags(hs.as_ref(), &s.library, true, false, false, None, &mut rep_big1)
            .await
            .unwrap();
        assert!(
            rep_big1.errors.is_empty(),
            "Test 4: TooLarge is not a sync error: {:?}",
            rep_big1.errors
        );
        assert_eq!(hs.get_fail_hits.load(std::sync::atomic::Ordering::SeqCst), 1);
        let mut rep_big2 = SyncReport::default();
        super::pull_and_clean_tags(hs.as_ref(), &s.library, true, false, false, None, &mut rep_big2)
            .await
            .unwrap();
        assert_eq!(
            hs.get_fail_hits.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "Test 4: second pass skips >1 MiB tag file without re-reading"
        );
    }

    #[tokio::test]
    async fn r5_t6_make_private_sets_public_kept_immediately() {
        const ALICE: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let hs = Arc::new(FakeOwnerHs::new(ALICE));
        s.set_owner_hs(hs.clone());
        s.library
            .lock()
            .unwrap()
            .set_setting(super::OWNER_Z32_KEY, ALICE)
            .unwrap();
        let app = crate::router(s.clone());
        let (st, created) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({"name": "R5 Make Priv", "public": true})),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let cid = created["summary"]["id"].as_str().unwrap().to_string();

        let pass_guard = s.owner_hs_pass.lock().await;
        let (st, priv_res) = tokio::time::timeout(
            std::time::Duration::from_secs(7),
            call_app(
                &app,
                "PUT",
                &format!("/v1/playlists/{cid}/visibility"),
                Some(serde_json::json!({"public": false})),
            ),
        )
        .await
        .unwrap();
        assert_eq!(st, axum::http::StatusCode::OK);
        assert_eq!(
            priv_res["summary"]["public_kept"],
            serde_json::json!(true),
            "Test 6: Make private missing 5s window sets public_kept: true immediately"
        );
        drop(pass_guard);
        for _ in 0..40 {
            if !crate::playlists::is_unpublish_pending(&s.library.lock().unwrap(), &cid) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        let (st, after_get) = call_app(&app, "GET", &format!("/v1/playlists/{cid}"), None).await;
        assert_eq!(st, axum::http::StatusCode::OK);
        assert!(
            !after_get["summary"]["public_kept"].as_bool().unwrap_or(false),
            "after public copy deleted, public_kept is false/omitted: {after_get}"
        );
    }

    #[tokio::test]
    async fn r5_t7_tagging_local_public_unpushed_returns_specific_409() {
        const ALICE: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let hs = Arc::new(FakeOwnerHs::new(ALICE));
        s.set_owner_hs(hs.clone());
        s.library
            .lock()
            .unwrap()
            .set_setting(super::OWNER_Z32_KEY, ALICE)
            .unwrap();
        let app = crate::router(s.clone());
        let (st, created) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({"name": "R5 Put 409", "public": false})),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let cid = created["summary"]["id"].as_str().unwrap().to_string();
        let curi = crate::playlists::closed_post_uri(ALICE, &cid);

        {
            let l = s.library.lock().unwrap();
            let mut row = l.get_music_post(&cid).unwrap().unwrap();
            row.visibility = "public".into();
            row.synced_at = None;
            l.upsert_music_post(&row).unwrap();
        }
        let (st, err_unpushed) = call_app(
            &app,
            "PUT",
            "/v1/tags",
            Some(serde_json::json!({"uri": curi, "label": "rock"})),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::CONFLICT);
        assert!(
            err_unpushed["error"]
                .as_str()
                .unwrap()
                .contains("public copy isn’t on your homeserver yet"),
            "Test 7: distinct 409 for locally public collection: {err_unpushed}"
        );
    }

    #[tokio::test]
    async fn r5_t9_owner_tags_mark_stays_matching_delete_counts() {
        const ALICE: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        const BOB: &str = "zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        s.library
            .lock()
            .unwrap()
            .set_setting(super::OWNER_Z32_KEY, ALICE)
            .unwrap();
        let app = crate::router(s.clone());
        let (st, created) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({"name": "R5 Stays", "public": true})),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let cid = created["summary"]["id"].as_str().unwrap().to_string();
        let curi = crate::playlists::closed_post_uri(ALICE, &cid);

        {
            let ext_post = format!(
                "pubky://{BOB}/pub/social/v1/posts/{}",
                pm_pubky::ids::timestamp_id(1_792_560_009_000_000)
            );
            let track_uri = "https://musicbrainz.org/recording/11111111-1111-1111-1111-111111111111";
            let l = s.library.lock().unwrap();
            let (t_col, id_col) = crate::tags::make_tag_url(&curi, "synth").unwrap();
            let (t_trk, id_trk) = crate::tags::make_tag_url(track_uri, "synth").unwrap();
            let (t_ext, id_ext) = crate::tags::make_tag_url(&ext_post, "synth").unwrap();
            l.add_tag(&id_col, &t_col.uri, &t_col.label, t_col.created_at)
                .unwrap();
            l.add_tag(&id_trk, &t_trk.uri, &t_trk.label, t_trk.created_at)
                .unwrap();
            l.add_tag(&id_ext, &t_ext.uri, &t_ext.label, t_ext.created_at)
                .unwrap();
        }
        let (st, list_res) = call_app(&app, "GET", "/v1/tags", None).await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let synth_rows: Vec<_> = list_res["tags"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|t| t["label"] == "synth")
            .collect();
        let stays_n = synth_rows.iter().filter(|t| t["stays"] == true).count();
        let removable_n = synth_rows.len() - stays_n;
        assert_eq!(
            (stays_n, removable_n),
            (1, 2),
            "Test 9: stays splits 1 kept vs 2 removable: {synth_rows:?}"
        );
        let (st, del_res) = call_app(&app, "DELETE", "/v1/tags?label=synth", None).await;
        assert_eq!(st, axum::http::StatusCode::OK);
        assert_eq!(del_res["removed"], serde_json::json!(removable_n));
        assert_eq!(del_res["kept"], serde_json::json!(stays_n));
    }

    #[tokio::test]
    async fn r5_t10_sync_once_aborts_on_legacy_error_after_ordinary_tags() {
        const ALICE: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let hs = Arc::new(FakeOwnerHs::new(ALICE));
        s.set_owner_hs(hs.clone());
        s.library
            .lock()
            .unwrap()
            .set_setting(super::OWNER_Z32_KEY, ALICE)
            .unwrap();
        let app = crate::router(s.clone());
        let (st, created) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({"name": "R5 Legacy Guard", "public": true})),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let cid = created["summary"]["id"].as_str().unwrap().to_string();
        {
            let l = s.library.lock().unwrap();
            let (t_ord, id_ord) = crate::tags::make_tag_url(
                "https://musicbrainz.org/recording/22222222-2222-2222-2222-222222222222",
                "ambient",
            )
            .unwrap();
            l.add_tag(&id_ord, &t_ord.uri, &t_ord.label, t_ord.created_at)
                .unwrap();
        }
        let mut rep_once = SyncReport::default();
        let err = super::sync_once_steps(
            hs.as_ref(),
            &s.library,
            false,
            [true, true],
            &mut rep_once,
            || async { Err::<usize, _>(SyncError::Store("legacy read failed".into())) },
            |_| async { panic!("bookmarks must not run after pull_legacy failure") },
            || async { None },
            || async {},
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("legacy read failed"));
        assert!(
            hs.pub_files
                .lock()
                .unwrap()
                .keys()
                .any(|k| k.starts_with("/pub/social/v1/tags/")),
            "Test 10a: ordinary tags pushed BEFORE pull_legacy failed"
        );
        assert!(
            !hs.pub_files.lock().unwrap().keys().any(|k| k.contains(&cid)),
            "Test 10b: local collection NOT pushed when !migrated pull_legacy fails"
        );
    }

    #[tokio::test]
    async fn owner_cut_listing_of_an_empty_public_folder_keeps_the_tag() {
        const ALICE: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let owner = v1::PubkyId::try_from(ALICE).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("lib.sqlite");
        let lock = Arc::new(pm_library::LibraryLock::new(
            pm_library::Library::open(&db).unwrap(),
        ));
        let io = FakeOwnerHs::new(ALICE);

        let id = pm_pubky::ids::timestamp_id(1_792_560_100_000_000);
        let uri = format!("pubky://{ALICE}/pub/social/v1/posts/{id}");
        let mut pl = pm_pubky::schemas::Playlist::new("Cut Empty", None, None, vec![]);
        pl.created_at = 1;
        pl.updated_at = 1;
        let mp = pm_pubky::schemas::MusicPost::new(pm_pubky::schemas::MusicContent::Playlist(pl));
        let v1p = v1::to_v1(&mp.content).unwrap();
        let priv_path = v1p.version_path(&id, None, v1::Root::Priv, &owner).unwrap();
        io.write_priv(&priv_path, &serde_json::to_vec(&v1p.to_json()).unwrap());

        // Public folder has ZERO files (empty!), AND its listing is cut (`complete = false`).
        let (tag, tid) = crate::tags::make_tag_url(&uri, "cutempty").unwrap();
        let tag_path = format!("{}{tid}.json", v1::tags_dir());
        io.write_pub(&tag_path, &serde_json::to_vec(&tag).unwrap());
        {
            let l = lock.lock().unwrap();
            l.upsert_music_post(&pm_library::posts::MusicPostRow {
                id: id.clone(),
                kind: TYPE_PLAYLIST.into(),
                visibility: "private".into(),
                json: serde_json::to_string(&mp.post).unwrap(),
                created_at: 1,
                updated_at: 1,
                synced_at: Some(1),
                deleted: false,
            })
            .unwrap();
            l.add_tag(&tid, &uri, "cutempty", 1).unwrap();
            l.mark_tag_synced(&tid, 1).unwrap();
        }
        *io.incomplete_list_sub.lock().unwrap() = Some(id.clone());
        let mut rep = SyncReport::default();
        super::sync_posts_and_tags(&io, &lock, true, false, false, None, None, &mut rep)
            .await
            .unwrap();
        *io.incomplete_list_sub.lock().unwrap() = None;
        assert!(
            io.pub_files.lock().unwrap().contains_key(&tag_path),
            "cut listing on empty public folder must keep remote tag"
        );
        assert!(
            lock.lock()
                .unwrap()
                .list_tags(None)
                .unwrap()
                .iter()
                .any(|t| t.id == tid && t.uri == uri && !t.deleted),
            "cut listing on empty public folder must keep local tag"
        );
    }

    #[tokio::test]
    async fn delete_of_a_never_shared_collection_says_nothing_about_a_public_copy() {
        use axum::body::Body;
        use axum::http::Request;
        use tower::ServiceExt;

        const ALICE: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let hs = Arc::new(FakeOwnerHs::new(ALICE));
        *hs.fail_delete_sub.lock().unwrap() = Some("/posts/".into());
        s.set_owner_hs(hs.clone());
        s.library
            .lock()
            .unwrap()
            .set_setting(super::OWNER_Z32_KEY, ALICE)
            .unwrap();
        let app = crate::router(s.clone());

        let (st1, c_priv) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({"name": "Never Shared", "public": false})),
        )
        .await;
        assert_eq!(st1, axum::http::StatusCode::OK);
        let id_priv = c_priv["summary"]["id"].as_str().unwrap().to_string();

        let resp_priv = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri(format!("/v1/playlists/{id_priv}"))
                    .header("authorization", "Bearer owner-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp_priv.status(), axum::http::StatusCode::NO_CONTENT);
        assert!(
            resp_priv.headers().get("x-public-kept").is_none(),
            "never-shared collection delete must NOT emit x-public-kept on 500 homeserver"
        );

        let (st2, c_pub) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({"name": "Was Shared", "public": true})),
        )
        .await;
        assert_eq!(st2, axum::http::StatusCode::OK);
        let id_pub = c_pub["summary"]["id"].as_str().unwrap().to_string();

        let resp_pub = app
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri(format!("/v1/playlists/{id_pub}"))
                    .header("authorization", "Bearer owner-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp_pub.status(), axum::http::StatusCode::NO_CONTENT);
        assert_eq!(
            resp_pub
                .headers()
                .get("x-public-kept")
                .and_then(|v| v.to_str().ok()),
            Some("1"),
            "shared collection delete MUST emit x-public-kept when homeserver delete fails"
        );
    }

    #[tokio::test]
    async fn a_pass_counts_waiting_and_failed_tags_once() {
        const ALICE: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("lib.sqlite");
        let lock = Arc::new(pm_library::LibraryLock::new(
            pm_library::Library::open(&db).unwrap(),
        ));
        let hs = FakeOwnerHs::new(ALICE);
        lock.lock()
            .unwrap()
            .set_setting(super::OWNER_Z32_KEY, ALICE)
            .unwrap();

        let mut fail_id = String::new();
        {
            let l = lock.lock().unwrap();
            for i in 0..251usize {
                let uri = format!("https://musicbrainz.org/recording/{i:08x}-1111-1111-1111-111111111111");
                let (tag, id) = crate::tags::make_tag_url(&uri, "waitingtag").unwrap();
                if i == 0 {
                    fail_id = id.clone();
                }
                l.add_tag(&id, &tag.uri, &tag.label, 1_792_560_200_000_000 + i as i64)
                    .unwrap();
            }
        }
        *hs.fail_write_sub.lock().unwrap() = Some(fail_id.clone());

        let mut rep = SyncReport::default();
        super::sync_once_steps(
            &hs,
            &lock,
            true,
            [true, true],
            &mut rep,
            || async { Ok(0) },
            |_| async { Ok(Vec::new()) },
            || async { None },
            || async {},
        )
        .await
        .unwrap();

        assert_eq!(rep.pushed, 200, "200 pushed up to WRITES_PER_PASS");
        assert_eq!(
            rep.pending, 50,
            "250 good + 1 failing -> 200 pushed, 50 remaining pending"
        );
        assert_eq!(rep.errors.len(), 1, "failing tag counted once: {:?}", rep.errors);
        assert_eq!(
            hs.fail_write_hits.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "failing tag tried only once per pass"
        );
    }

    #[tokio::test]
    async fn the_first_press_queues_old_public_collections_once() {
        const ALICE: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let hs = Arc::new(FakeOwnerHs::new(ALICE));
        s.set_owner_hs(hs.clone());
        s.library
            .lock()
            .unwrap()
            .set_setting(super::OWNER_Z32_KEY, ALICE)
            .unwrap();
        let app = crate::router(s.clone());

        let create_col = |name: &str, public: bool| {
            let app = app.clone();
            let name = name.to_string();
            async move {
                let (st, res) = call_app(
                    &app,
                    "POST",
                    "/v1/playlists",
                    Some(serde_json::json!({"name": name, "public": public})),
                )
                .await;
                assert_eq!(st, axum::http::StatusCode::OK);
                res["summary"]["id"].as_str().unwrap().to_string()
            }
        };

        let c1 = create_col("Old One", false).await;
        let c2 = create_col("Old Two", false).await;
        for cid in [&c1, &c2] {
            let (st, _) = call_app(
                &app,
                "PUT",
                &format!("/v1/playlists/{cid}/visibility"),
                Some(serde_json::json!({"public": true})),
            )
            .await;
            assert_eq!(st, axum::http::StatusCode::OK);
        }
        let c3 = create_col("Press Three", false).await;

        s.library
            .lock()
            .unwrap()
            .delete_setting(super::TIMES_IN_MICROS)
            .unwrap();

        let pub_versions = |id: &str| {
            hs.pub_files
                .lock()
                .unwrap()
                .keys()
                .filter(|k| k.contains(id))
                .count()
        };
        assert_eq!(
            (pub_versions(&c1), pub_versions(&c2), pub_versions(&c3)),
            (1, 1, 0)
        );

        // Share press on c3 writes c3 once, sets TIMES_IN_MICROS, and marks c1 + c2 for the next pass.
        let (st, _) = call_app(
            &app,
            "PUT",
            &format!("/v1/playlists/{c3}/visibility"),
            Some(serde_json::json!({"public": true})),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        assert_eq!(
            (pub_versions(&c1), pub_versions(&c2), pub_versions(&c3)),
            (1, 1, 1)
        );
        assert!(s
            .library
            .lock()
            .unwrap()
            .get_setting(super::TIMES_IN_MICROS)
            .unwrap()
            .is_some());

        // Next full sync writes the two old ones once and NOT the third again!
        let mut rep1 = SyncReport::default();
        super::sync_once_steps(
            hs.as_ref(),
            &s.library,
            false,
            [false, false],
            &mut rep1,
            || async { Ok(0) },
            |_| async { Ok(Vec::new()) },
            || async { None },
            || async {},
        )
        .await
        .unwrap();
        assert_eq!(
            rep1.pushed, 2,
            "only the two old public collections written: {rep1:?}"
        );
        assert_eq!(
            (pub_versions(&c1), pub_versions(&c2), pub_versions(&c3)),
            (2, 2, 1),
            "c3 must not be written twice"
        );

        // Pass after that writes nothing.
        let mut rep2 = SyncReport::default();
        super::sync_once_steps(
            hs.as_ref(),
            &s.library,
            false,
            [false, false],
            &mut rep2,
            || async { Ok(0) },
            |_| async { Ok(Vec::new()) },
            || async { None },
            || async {},
        )
        .await
        .unwrap();
        assert_eq!(rep2.pushed, 0, "second full pass writes nothing: {rep2:?}");
        assert_eq!(
            (pub_versions(&c1), pub_versions(&c2), pub_versions(&c3)),
            (2, 2, 1)
        );
    }

    fn seed_synced_collection(lib: &Library, name: &str, ts: i64, visibility: &str) -> String {
        let id = pm_pubky::ids::timestamp_id(ts);
        let mut pl = pm_pubky::schemas::Playlist::new(name, None, None, vec![]);
        pl.created_at = ts;
        pl.updated_at = ts;
        let mp = MusicPost::new(MusicContent::Playlist(pl));
        lib.upsert_music_post(&pm_library::posts::MusicPostRow {
            id: id.clone(),
            kind: TYPE_PLAYLIST.into(),
            visibility: visibility.into(),
            json: serde_json::to_string(&mp.post).unwrap(),
            created_at: 100,
            updated_at: 100,
            synced_at: Some(100),
            deleted: false,
        })
        .unwrap();
        id
    }

    #[tokio::test]
    async fn an_empty_homeserver_never_deletes_a_nodes_collections() {
        const ME: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let lib = Library::open_in_memory().unwrap();
        let lock = Arc::new(pm_library::LibraryLock::new(lib));
        let (id1, id2, id3) = {
            let l = lock.lock().unwrap();
            l.set_setting(super::V1_MIGRATED, "100").unwrap();
            l.set_setting(super::TIMES_IN_MICROS, "100").unwrap();
            (
                seed_synced_collection(&l, "Keep One", 1_792_545_001_000_000, "private"),
                seed_synced_collection(&l, "Keep Two", 1_792_545_002_000_000, "private"),
                seed_synced_collection(&l, "Keep Public", 1_792_545_003_000_000, "public"),
            )
        };
        let io = FakeOwnerHs::new(ME);
        let mut rep = SyncReport::default();
        super::sync_posts_and_tags(&io, &lock, true, false, false, None, None, &mut rep)
            .await
            .unwrap();
        {
            let l = lock.lock().unwrap();
            for id in [&id1, &id2, &id3] {
                assert!(l.get_music_post(id).unwrap().is_some(), "kept {id}");
            }
        }
        let priv_files = io.priv_files.lock().unwrap();
        let pub_files = io.pub_files.lock().unwrap();
        assert!(priv_files.keys().any(|k| k.contains(&id1)));
        assert!(priv_files.keys().any(|k| k.contains(&id2)));
        assert!(priv_files.keys().any(|k| k.contains(&id3)));
        assert!(pub_files.keys().any(|k| k.contains(&id3)));
    }

    #[tokio::test]
    async fn one_new_collection_after_a_reset_does_not_delete_the_others() {
        const ME: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let lib = Library::open_in_memory().unwrap();
        let lock = Arc::new(pm_library::LibraryLock::new(lib));
        let (id1, id2) = {
            let l = lock.lock().unwrap();
            l.set_setting(super::V1_MIGRATED, "100").unwrap();
            l.set_setting(super::TIMES_IN_MICROS, "100").unwrap();
            (
                seed_synced_collection(&l, "First Kept", 1_792_545_011_000_000, "private"),
                seed_synced_collection(&l, "Second Kept", 1_792_545_012_000_000, "public"),
            )
        };
        let io = FakeOwnerHs::new(ME);
        // One brand new collection exists on the reset homeserver (no deletion marks).
        let new_ts = 1_792_545_020_000_000i64;
        let new_id = pm_pubky::ids::timestamp_id(new_ts);
        let mut new_pl = pm_pubky::schemas::Playlist::new("Fresh On HS", None, None, vec![]);
        new_pl.created_at = new_ts;
        new_pl.updated_at = new_ts;
        let new_v1 = v1::to_v1(&MusicContent::Playlist(new_pl)).unwrap();
        io.write_priv(
            &format!("/priv/social/v1/posts/{new_id}/{new_id}.json"),
            &serde_json::to_vec(&new_v1.to_json()).unwrap(),
        );
        let mut rep = SyncReport::default();
        super::sync_posts_and_tags(&io, &lock, true, false, false, None, None, &mut rep)
            .await
            .unwrap();
        {
            let l = lock.lock().unwrap();
            assert!(l.get_music_post(&id1).unwrap().is_some(), "id1 kept");
            assert!(l.get_music_post(&id2).unwrap().is_some(), "id2 kept");
            assert!(l.get_music_post(&new_id).unwrap().is_some(), "new_id pulled");
        }
        assert!(io.priv_files.lock().unwrap().keys().any(|k| k.contains(&id1)));
        assert!(io.pub_files.lock().unwrap().keys().any(|k| k.contains(&id2)));
    }

    #[tokio::test]
    async fn a_collection_with_a_deletion_mark_is_removed_and_never_uploaded_again() {
        const ME: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let lib = Library::open_in_memory().unwrap();
        let lock = Arc::new(pm_library::LibraryLock::new(lib));
        let id = {
            let l = lock.lock().unwrap();
            l.set_setting(super::V1_MIGRATED, "100").unwrap();
            l.set_setting(super::TIMES_IN_MICROS, "100").unwrap();
            let id = seed_synced_collection(&l, "Deleted Elsewhere", 1_792_545_030_000_000, "public");
            // Even with an offline edit (`updated_at > synced_at`), the deletion mark wins.
            let row = l.get_music_post(&id).unwrap().unwrap();
            let post: pubky_app_specs::PubkyAppPost = serde_json::from_str(&row.json).unwrap();
            let MusicContent::Playlist(mut pl) =
                MusicPost::from_post(post, Some(&id)).unwrap().unwrap().content
            else {
                panic!("expected playlist");
            };
            pl.name = "Offline Edit".into();
            pl.updated_at = 200;
            let mp = MusicPost::new(MusicContent::Playlist(pl));
            l.upsert_music_post(&pm_library::posts::MusicPostRow {
                id: id.clone(),
                kind: TYPE_PLAYLIST.into(),
                visibility: "public".into(),
                json: serde_json::to_string(&mp.post).unwrap(),
                created_at: 100,
                updated_at: 200,
                synced_at: Some(100),
                deleted: false,
            })
            .unwrap();
            id
        };
        let io = FakeOwnerHs::new(ME);
        // Deletion mark + a stray version an older node wrote beside the mark.
        let stray_ts = 1_792_545_035_000_000i64;
        let stray_edit = pm_pubky::ids::timestamp_id(stray_ts);
        let mut stray_pl = pm_pubky::schemas::Playlist::new("Older Node Stray", None, None, vec![]);
        stray_pl.created_at = 1_792_545_030_000_000;
        stray_pl.updated_at = stray_ts;
        let stray_v1 = v1::to_v1(&MusicContent::Playlist(stray_pl)).unwrap();
        let stray_priv = format!("/priv/social/v1/posts/{id}/{stray_edit}.json");
        let stray_pub = format!("/pub/social/v1/posts/{id}/{stray_edit}.json");
        io.write_priv(&stray_priv, &serde_json::to_vec(&stray_v1.to_json()).unwrap());
        io.write_pub(&stray_pub, &serde_json::to_vec(&stray_v1.to_json()).unwrap());
        io.write_priv(
            &v1::deleted_mark_path(&id),
            &serde_json::to_vec(&serde_json::json!({ "deleted_at": 150 })).unwrap(),
        );
        let mut rep = SyncReport::default();
        super::sync_posts_and_tags(&io, &lock, true, false, false, None, None, &mut rep)
            .await
            .unwrap();
        assert!(
            lock.lock().unwrap().get_music_post(&id).unwrap().is_none(),
            "collection with deletion mark must be removed locally"
        );
        let priv_files = io.priv_files.lock().unwrap();
        let pub_files = io.pub_files.lock().unwrap();
        assert!(
            !priv_files.contains_key(&stray_priv),
            "stray private version cleaned"
        );
        assert!(
            !pub_files.contains_key(&stray_pub),
            "stray public version cleaned"
        );
        assert!(
            priv_files.contains_key(&v1::deleted_mark_path(&id)),
            "deletion mark stays"
        );
    }

    async fn sync_pass(io: &FakeOwnerHs, s: &crate::state::NodeState) -> SyncReport {
        let mut rep = SyncReport::default();
        super::sync_posts_and_tags(io, &s.library, true, false, false, None, None, &mut rep)
            .await
            .unwrap();
        rep
    }

    async fn read_latest_priv_playlist(io: &FakeOwnerHs, id: &str) -> pm_pubky::schemas::Playlist {
        let priv_newest = io
            .priv_files
            .lock()
            .unwrap()
            .iter()
            .filter(|(k, _)| {
                k.starts_with(&format!("/priv/social/v1/posts/{id}/")) && !k.ends_with("/deleted.json")
            })
            .max_by(|(a, _), (b, _)| a.cmp(b))
            .map(|(k, v)| (k.clone(), v.clone()))
            .unwrap();
        let (_, edit_id) = v1::parse_version(&priv_newest.0).unwrap();
        v1::read_own_playlist(&priv_newest.1, id, &edit_id).unwrap()
    }

    fn write_remote_playlist_version(
        io: &FakeOwnerHs,
        owner_z32: &str,
        id: &str,
        prev_edit_id: &str,
        pl: &pm_pubky::schemas::Playlist,
        public: bool,
    ) -> String {
        let owner = v1::PubkyId::try_from(owner_z32).unwrap();
        let post = v1::to_v1(&MusicContent::Playlist(pl.clone())).unwrap();
        let priv_path = post
            .version_path(id, Some(prev_edit_id), v1::Root::Priv, &owner)
            .unwrap();
        let (_, edit_id) = v1::parse_version(&priv_path).unwrap();
        io.write_priv(&priv_path, &serde_json::to_vec(&post.to_json()).unwrap());
        if public {
            let v1::V1Post::Social(sp) = &post else {
                unreachable!();
            };
            let (pub_path, pub_body) = v1::publish_plan(sp, id, &edit_id, &owner).unwrap();
            io.write_pub(&pub_path, &serde_json::to_vec(&pub_body).unwrap());
        }
        edit_id
    }

    #[tokio::test]
    async fn a_waiting_edit_on_the_node_keeps_a_song_the_phone_added() {
        const ME: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let io = Arc::new(FakeOwnerHs::new(ME));
        s.set_owner_hs(io.clone());
        {
            let l = s.library.lock().unwrap();
            l.set_setting(super::OWNER_Z32_KEY, ME).unwrap();
            l.set_setting(super::TIMES_IN_MICROS, "1").unwrap();
        }
        let song_a = "https://tidal.com/track/1001";
        let song_b = "https://tidal.com/track/1002";
        let app = crate::router(s.clone());
        let (st, created) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({ "name": "Shared Mix", "uris": [song_a], "public": true })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let id = created["summary"]["id"].as_str().unwrap().to_string();
        let rep = sync_pass(&io, &s).await;
        assert!(rep.errors.is_empty(), "{:?}", rep.errors);

        let e1 = crate::playlists::base_id(&s.library.lock().unwrap(), &id).unwrap();
        let mut pl_phone = read_latest_priv_playlist(&io, &id).await;
        pl_phone.items.push(pm_pubky::schemas::PlaylistItem::new(
            &pm_model::MusicUri::parse(song_b).unwrap(),
        ));
        pl_phone.updated_at = pm_pubky::ids::now_micros();
        write_remote_playlist_version(&io, ME, &id, &e1, &pl_phone, true);

        let (st, _) = call_app(
            &app,
            "PUT",
            &format!("/v1/playlists/{id}"),
            Some(serde_json::json!({ "name": "Node Renamed Mix" })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);

        let rep = sync_pass(&io, &s).await;
        assert!(rep.errors.is_empty(), "{:?}", rep.errors);

        let (st, got) = call_app(&app, "GET", &format!("/v1/playlists/{id}"), None).await;
        assert_eq!(st, axum::http::StatusCode::OK);
        assert_eq!(got["summary"]["name"], "Node Renamed Mix");
        let uris: Vec<&str> = got["playlist"]["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["uri"].as_str().unwrap())
            .collect();
        assert!(uris.contains(&song_a), "song A kept: {uris:?}");
        assert!(uris.contains(&song_b), "phone's song B kept: {uris:?}");
        let remote_pl = read_latest_priv_playlist(&io, &id).await;
        assert_eq!(remote_pl.name, "Node Renamed Mix");
        assert!(remote_pl.items.iter().any(|i| i.uri == song_b));
    }

    #[tokio::test]
    async fn a_waiting_edit_on_the_node_does_not_publish_what_the_phone_made_private() {
        const ME: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let io = Arc::new(FakeOwnerHs::new(ME));
        s.set_owner_hs(io.clone());
        {
            let l = s.library.lock().unwrap();
            l.set_setting(super::OWNER_Z32_KEY, ME).unwrap();
            l.set_setting(super::TIMES_IN_MICROS, "1").unwrap();
        }
        let song_a = "https://tidal.com/track/2001";
        let app = crate::router(s.clone());
        let (st, created) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({ "name": "Now Private", "uris": [song_a], "public": true })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let id = created["summary"]["id"].as_str().unwrap().to_string();
        assert!(sync_pass(&io, &s).await.errors.is_empty());

        // Phone makes it private: writes newer priv version and removes /pub/.
        let e1 = crate::playlists::base_id(&s.library.lock().unwrap(), &id).unwrap();
        let mut pl_phone = read_latest_priv_playlist(&io, &id).await;
        pl_phone.updated_at = pm_pubky::ids::now_micros();
        write_remote_playlist_version(&io, ME, &id, &e1, &pl_phone, false);
        io.pub_files
            .lock()
            .unwrap()
            .retain(|k, _| !k.starts_with(&format!("/pub/social/v1/posts/{id}/")));

        // Waiting edit on the node while still locally public.
        let (st, _) = call_app(
            &app,
            "PUT",
            &format!("/v1/playlists/{id}"),
            Some(serde_json::json!({ "name": "Offline Node Name" })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);

        assert!(sync_pass(&io, &s).await.errors.is_empty());
        assert!(
            io.pub_files
                .lock()
                .unwrap()
                .keys()
                .all(|k| !k.starts_with(&format!("/pub/social/v1/posts/{id}/"))),
            "waiting node edit must not re-publish what phone made private"
        );
        let (st, got) = call_app(&app, "GET", &format!("/v1/playlists/{id}"), None).await;
        assert_eq!(st, axum::http::StatusCode::OK);
        assert_eq!(got["summary"]["visibility"], "private");

        // Explicit Share pressed on the node DOES publish.
        let (st, shared) = call_app(
            &app,
            "PUT",
            &format!("/v1/playlists/{id}/visibility"),
            Some(serde_json::json!({ "public": true })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        assert_eq!(shared["summary"]["visibility"], "public");
        assert!(
            io.pub_files
                .lock()
                .unwrap()
                .keys()
                .any(|k| k.starts_with(&format!("/pub/social/v1/posts/{id}/"))),
            "explicit Share pressed on node must publish"
        );
    }

    #[tokio::test]
    async fn one_node_without_a_phone_makes_no_extra_request() {
        const ME: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let io = Arc::new(FakeOwnerHs::new(ME));
        s.set_owner_hs(io.clone());
        {
            let l = s.library.lock().unwrap();
            l.set_setting(super::OWNER_Z32_KEY, ME).unwrap();
            l.set_setting(super::TIMES_IN_MICROS, "1").unwrap();
        }
        let song_a = "https://tidal.com/track/3001";
        let app = crate::router(s.clone());
        let (st, created) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({ "name": "Solo Node", "uris": [song_a], "public": true })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let id = created["summary"]["id"].as_str().unwrap().to_string();
        assert!(sync_pass(&io, &s).await.errors.is_empty());

        let (st, _) = call_app(
            &app,
            "PUT",
            &format!("/v1/playlists/{id}"),
            Some(serde_json::json!({ "name": "Solo Node Edit" })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);

        io.get_hits.store(0, std::sync::atomic::Ordering::SeqCst);
        io.get_paths.lock().unwrap().clear();
        let rep = sync_pass(&io, &s).await;
        assert!(rep.errors.is_empty(), "{:?}", rep.errors);
        assert_eq!(
            io.get_hits.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "one node with no newer phone version must make 0 extra GET requests: {:?}",
            io.get_paths.lock().unwrap()
        );
    }

    #[tokio::test]
    async fn deleting_a_collection_on_the_node_leaves_the_mark() {
        const ME: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let io = Arc::new(FakeOwnerHs::new(ME));
        s.set_owner_hs(io.clone());
        {
            let l = s.library.lock().unwrap();
            l.set_setting(super::OWNER_Z32_KEY, ME).unwrap();
            l.set_setting(super::TIMES_IN_MICROS, "1").unwrap();
        }
        let song_a = "https://tidal.com/track/4001";
        let app = crate::router(s.clone());
        let (st, created) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({ "name": "Node Deleted", "uris": [song_a], "public": true })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let id = created["summary"]["id"].as_str().unwrap().to_string();
        assert!(sync_pass(&io, &s).await.errors.is_empty());

        let (st, _) = call_app(&app, "DELETE", &format!("/v1/playlists/{id}"), None).await;
        assert_eq!(st, axum::http::StatusCode::NO_CONTENT);
        assert!(
            io.priv_files
                .lock()
                .unwrap()
                .contains_key(&v1::deleted_mark_path(&id)),
            "deleting on node must leave deleted.json mark"
        );
        assert!(
            io.pub_files
                .lock()
                .unwrap()
                .keys()
                .all(|k| !k.starts_with(&format!("/pub/social/v1/posts/{id}/"))),
            "public files removed on delete"
        );
        assert!(
            crate::playlists::base_id(&s.library.lock().unwrap(), &id).is_none(),
            "base setting removed with the collection"
        );
    }

    #[tokio::test]
    async fn a_song_removed_on_the_node_stays_removed() {
        const ME: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let io = Arc::new(FakeOwnerHs::new(ME));
        s.set_owner_hs(io.clone());
        {
            let l = s.library.lock().unwrap();
            l.set_setting(super::OWNER_Z32_KEY, ME).unwrap();
            l.set_setting(super::TIMES_IN_MICROS, "1").unwrap();
        }
        let s1 = "https://tidal.com/track/5001";
        let s2 = "https://tidal.com/track/5002";
        let s3 = "https://tidal.com/track/5003";
        let app = crate::router(s.clone());

        // 1. Removed; 2. Replaced by another version; 3. One of two copies; 4. Pin set back to Auto.
        let (st, created) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({
                "name": "Edits Stay",
                "uris": [s1, s2, s1],
                "sources": [
                    { "service": "tidal", "uri": "https://tidal.com/track/5001" },
                    null,
                    null
                ],
                "public": true
            })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let id = created["summary"]["id"].as_str().unwrap().to_string();
        assert!(sync_pass(&io, &s).await.errors.is_empty());

        // Remove s2 (index 1)
        let (st, _) = call_app(&app, "DELETE", &format!("/v1/playlists/{id}/items/1"), None).await;
        assert_eq!(st, axum::http::StatusCode::OK);
        assert!(sync_pass(&io, &s).await.errors.is_empty());
        let (_, got) = call_app(&app, "GET", &format!("/v1/playlists/{id}"), None).await;
        let uris: Vec<&str> = got["playlist"]["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["uri"].as_str().unwrap())
            .collect();
        assert_eq!(uris, vec![s1, s1], "removed song must stay removed");

        // Remove one of two copies (index 1)
        let (st, _) = call_app(&app, "DELETE", &format!("/v1/playlists/{id}/items/1"), None).await;
        assert_eq!(st, axum::http::StatusCode::OK);
        assert!(sync_pass(&io, &s).await.errors.is_empty());
        let (_, got) = call_app(&app, "GET", &format!("/v1/playlists/{id}"), None).await;
        let uris: Vec<&str> = got["playlist"]["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["uri"].as_str().unwrap())
            .collect();
        assert_eq!(uris, vec![s1], "removed duplicate copy must stay removed");

        // Set pin back to Auto
        let (st, _) = call_app(
            &app,
            "PUT",
            &format!("/v1/playlists/{id}/items/0/source"),
            Some(serde_json::json!({ "service": "auto" })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        assert!(sync_pass(&io, &s).await.errors.is_empty());
        let (_, got) = call_app(&app, "GET", &format!("/v1/playlists/{id}"), None).await;
        assert!(
            got["playlist"]["items"][0]["source"].is_null(),
            "pin set back to Auto must stay cleared: {}",
            got["playlist"]["items"][0]
        );

        // Replaced by another version via PUT /v1/playlists/{id}
        let (st, _) = call_app(
            &app,
            "PUT",
            &format!("/v1/playlists/{id}"),
            Some(serde_json::json!({ "uris": [s3] })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        assert!(sync_pass(&io, &s).await.errors.is_empty());
        let (_, got) = call_app(&app, "GET", &format!("/v1/playlists/{id}"), None).await;
        let uris: Vec<&str> = got["playlist"]["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["uri"].as_str().unwrap())
            .collect();
        assert_eq!(uris, vec![s3], "replaced song must not return");

        // 5. Removed from a private collection, then shared: not in the public copy.
        let (st, priv_col) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({ "name": "Priv Then Share", "uris": [s1, s2], "public": false })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let pid = priv_col["summary"]["id"].as_str().unwrap().to_string();
        assert!(sync_pass(&io, &s).await.errors.is_empty());

        let (st, _) = call_app(&app, "DELETE", &format!("/v1/playlists/{pid}/items/1"), None).await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let (st, _) = call_app(
            &app,
            "PUT",
            &format!("/v1/playlists/{pid}/visibility"),
            Some(serde_json::json!({ "public": true })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let pub_bytes = io
            .pub_files
            .lock()
            .unwrap()
            .iter()
            .find(|(k, _)| k.starts_with(&format!("/pub/social/v1/posts/{pid}/")))
            .map(|(_, v)| v.clone())
            .expect("public copy published");
        let pub_post: pubky_social_specs::PubkySocialPost = serde_json::from_slice(&pub_bytes).unwrap();
        assert!(
            !pub_post.content.contains(s2) && pub_post.content.contains(s1),
            "removed song must not be in public copy: {}",
            pub_post.content
        );
    }

    #[tokio::test]
    async fn a_share_that_did_not_get_through_goes_out_with_the_next_pass() {
        const ME: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let io = Arc::new(FakeOwnerHs::new(ME));
        s.set_owner_hs(io.clone());
        {
            let l = s.library.lock().unwrap();
            l.set_setting(super::OWNER_Z32_KEY, ME).unwrap();
            l.set_setting(super::TIMES_IN_MICROS, "1").unwrap();
        }
        let app = crate::router(s.clone());
        let song = "https://tidal.com/track/6001";

        // 1. Homeserver away on Share.
        let (st, c1) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({ "name": "Away Share", "uris": [song] })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let id1 = c1["summary"]["id"].as_str().unwrap().to_string();
        assert!(sync_pass(&io, &s).await.errors.is_empty());

        *io.fail_list_sub.lock().unwrap() = Some(format!("/{id1}/"));
        let (st, _) = call_app(
            &app,
            "PUT",
            &format!("/v1/playlists/{id1}/visibility"),
            Some(serde_json::json!({ "public": true })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        *io.fail_list_sub.lock().unwrap() = None;
        assert!(sync_pass(&io, &s).await.errors.is_empty());
        assert!(
            io.pub_files
                .lock()
                .unwrap()
                .keys()
                .any(|k| k.starts_with(&format!("/pub/social/v1/posts/{id1}/"))),
            "Share pressed while homeserver was away goes out on next pass"
        );
        assert!(
            !crate::playlists::is_share_pending(&s.library.lock().unwrap(), &id1),
            "share_pending cleared after part 1"
        );

        // 2. Private written and public refused with 507 (also when remote writes a newer private version before retry).
        let (st, c2) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({ "name": "Pub507 Share", "uris": [song] })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let id2 = c2["summary"]["id"].as_str().unwrap().to_string();
        assert!(sync_pass(&io, &s).await.errors.is_empty());

        *io.fail_write_507_sub.lock().unwrap() = Some(format!("/pub/social/v1/posts/{id2}/"));
        let (st, _) = call_app(
            &app,
            "PUT",
            &format!("/v1/playlists/{id2}/visibility"),
            Some(serde_json::json!({ "public": true })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        assert!(
            io.pub_files
                .lock()
                .unwrap()
                .keys()
                .all(|k| !k.starts_with(&format!("/pub/social/v1/posts/{id2}/"))),
            "public refused with 507"
        );
        // Phone edits the private draft while public Share is still pending.
        let e2_base = crate::playlists::base_id(&s.library.lock().unwrap(), &id2).unwrap();
        let mut pl2_phone = read_latest_priv_playlist(&io, &id2).await;
        pl2_phone.name = "Phone Edited While Share Pending".into();
        pl2_phone.updated_at = pm_pubky::ids::now_micros();
        write_remote_playlist_version(&io, ME, &id2, &e2_base, &pl2_phone, false);

        *io.fail_write_507_sub.lock().unwrap() = None;
        let rep = sync_pass(&io, &s).await;
        assert!(rep.errors.is_empty(), "{:?}", rep.errors);
        assert!(
            io.pub_files
                .lock()
                .unwrap()
                .keys()
                .any(|k| k.starts_with(&format!("/pub/social/v1/posts/{id2}/"))),
            "failed public write goes out on next pass"
        );
        assert!(
            !crate::playlists::is_share_pending(&s.library.lock().unwrap(), &id2),
            "share_pending cleared after part 2"
        );

        // 3. Created as public while homeserver refuses /pub/ with 507.
        let (st, c3) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({ "name": "Created Public", "uris": [song], "public": true })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let id3 = c3["summary"]["id"].as_str().unwrap().to_string();
        *io.fail_write_507_sub.lock().unwrap() = Some(format!("/pub/social/v1/posts/{id3}/"));
        let rep = sync_pass(&io, &s).await;
        assert!(!rep.errors.is_empty());
        assert!(io
            .pub_files
            .lock()
            .unwrap()
            .keys()
            .all(|k| !k.starts_with(&format!("/pub/social/v1/posts/{id3}/"))));
        *io.fail_write_507_sub.lock().unwrap() = None;
        let rep = sync_pass(&io, &s).await;
        assert!(rep.errors.is_empty(), "{:?}", rep.errors);
        assert!(
            io.pub_files
                .lock()
                .unwrap()
                .keys()
                .any(|k| k.starts_with(&format!("/pub/social/v1/posts/{id3}/"))),
            "created-as-public collection goes public on next pass"
        );
        assert!(
            !crate::playlists::is_share_pending(&s.library.lock().unwrap(), &id3),
            "share_pending cleared after part 3"
        );
    }

    #[tokio::test]
    async fn make_private_after_a_failed_share_stays_private() {
        const ME: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let io = Arc::new(FakeOwnerHs::new(ME));
        s.set_owner_hs(io.clone());
        {
            let l = s.library.lock().unwrap();
            l.set_setting(super::OWNER_Z32_KEY, ME).unwrap();
            l.set_setting(super::TIMES_IN_MICROS, "1").unwrap();
        }
        let app = crate::router(s.clone());
        let (st, created) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({ "name": "Cancel Share", "uris": ["https://tidal.com/track/6002"] })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let id = created["summary"]["id"].as_str().unwrap().to_string();
        assert!(sync_pass(&io, &s).await.errors.is_empty());

        *io.fail_write_507_sub.lock().unwrap() = Some(format!("/pub/social/v1/posts/{id}/"));
        let (st, _) = call_app(
            &app,
            "PUT",
            &format!("/v1/playlists/{id}/visibility"),
            Some(serde_json::json!({ "public": true })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        *io.fail_write_507_sub.lock().unwrap() = None;

        let (st, priv_res) = call_app(
            &app,
            "PUT",
            &format!("/v1/playlists/{id}/visibility"),
            Some(serde_json::json!({ "public": false })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        assert_eq!(priv_res["summary"]["visibility"], "private");
        assert!(
            !crate::playlists::is_share_pending(&s.library.lock().unwrap(), &id),
            "share_pending cleared on Make private"
        );

        assert!(sync_pass(&io, &s).await.errors.is_empty());
        let (st, got) = call_app(&app, "GET", &format!("/v1/playlists/{id}"), None).await;
        assert_eq!(st, axum::http::StatusCode::OK);
        assert_eq!(got["summary"]["visibility"], "private");
        assert!(
            io.pub_files
                .lock()
                .unwrap()
                .keys()
                .all(|k| !k.starts_with(&format!("/pub/social/v1/posts/{id}/"))),
            "Make private after failed Share must stay private"
        );
    }

    #[tokio::test]
    async fn an_edit_during_the_public_write_stays_waiting() {
        const ME: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let io = Arc::new(FakeOwnerHs::new(ME));
        s.set_owner_hs(io.clone());
        {
            let l = s.library.lock().unwrap();
            l.set_setting(super::OWNER_Z32_KEY, ME).unwrap();
            l.set_setting(super::TIMES_IN_MICROS, "1").unwrap();
        }
        let s1 = "https://tidal.com/track/7001";
        let s2 = "https://tidal.com/track/7002";
        let s3 = "https://tidal.com/track/7003";
        let app = crate::router(s.clone());
        let (st, created) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({ "name": "Race", "uris": [s1], "public": true })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let id = created["summary"]["id"].as_str().unwrap().to_string();
        assert!(sync_pass(&io, &s).await.errors.is_empty());

        // Another device writes s2.
        let e1 = crate::playlists::base_id(&s.library.lock().unwrap(), &id).unwrap();
        let mut pl_phone = read_latest_priv_playlist(&io, &id).await;
        pl_phone.items.push(pm_pubky::schemas::PlaylistItem::new(
            &pm_model::MusicUri::parse(s2).unwrap(),
        ));
        pl_phone.updated_at = pm_pubky::ids::now_micros();
        write_remote_playlist_version(&io, ME, &id, &e1, &pl_phone, true);

        // Node renames via HTTP, then starts sync; hold the public write.
        let (st, _) = call_app(
            &app,
            "PUT",
            &format!("/v1/playlists/{id}"),
            Some(serde_json::json!({ "name": "Renamed Before Hold" })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);

        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        *io.hold_write.lock().unwrap() = Some((
            format!("/pub/social/v1/posts/{id}/"),
            entered.clone(),
            release.clone(),
        ));
        let task = tokio::spawn({
            let io = io.clone();
            let s = s.clone();
            async move { sync_pass(&io, &s).await }
        });
        tokio::time::timeout(std::time::Duration::from_secs(20), entered.notified())
            .await
            .expect("public write entered");

        // Concurrent edit while public write is in flight.
        let (st, _) = call_app(
            &app,
            "POST",
            &format!("/v1/playlists/{id}/items"),
            Some(serde_json::json!({ "uris": [s3] })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        release.notify_one();
        let rep = task.await.unwrap();
        assert!(rep.errors.is_empty(), "{:?}", rep.errors);

        let (_, during) = call_app(&app, "GET", &format!("/v1/playlists/{id}"), None).await;
        assert_eq!(
            during["summary"]["synced"], false,
            "edit during public write must stay waiting"
        );

        assert!(sync_pass(&io, &s).await.errors.is_empty());
        let (_, final_got) = call_app(&app, "GET", &format!("/v1/playlists/{id}"), None).await;
        assert_eq!(final_got["summary"]["synced"], true);
        let pub_bytes = io
            .pub_files
            .lock()
            .unwrap()
            .iter()
            .filter(|(k, _)| k.starts_with(&format!("/pub/social/v1/posts/{id}/")))
            .max_by(|(a, _), (b, _)| a.cmp(b))
            .map(|(_, v)| v.clone())
            .unwrap();
        let pub_post: pubky_social_specs::PubkySocialPost = serde_json::from_slice(&pub_bytes).unwrap();
        assert!(pub_post.content.contains(s2) && pub_post.content.contains(s3));
    }

    #[tokio::test]
    async fn a_base_that_cannot_be_read_writes_nothing() {
        const ME: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let io = Arc::new(FakeOwnerHs::new(ME));
        s.set_owner_hs(io.clone());
        {
            let l = s.library.lock().unwrap();
            l.set_setting(super::OWNER_Z32_KEY, ME).unwrap();
            l.set_setting(super::TIMES_IN_MICROS, "1").unwrap();
        }
        let s1 = "https://tidal.com/track/8001";
        let s2 = "https://tidal.com/track/8002";
        let app = crate::router(s.clone());
        let (st, created) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({ "name": "Base Err", "uris": [s1, s2], "public": true })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let id = created["summary"]["id"].as_str().unwrap().to_string();
        assert!(sync_pass(&io, &s).await.errors.is_empty());

        let e1 = crate::playlists::base_id(&s.library.lock().unwrap(), &id).unwrap();
        let mut pl_phone = read_latest_priv_playlist(&io, &id).await;
        pl_phone.name = "Phone Name".into();
        pl_phone.updated_at = pm_pubky::ids::now_micros();
        let e2 = write_remote_playlist_version(&io, ME, &id, &e1, &pl_phone, true);

        // Remove s2 on the node, while base e1 fails to read.
        let (st, _) = call_app(&app, "DELETE", &format!("/v1/playlists/{id}/items/1"), None).await;
        assert_eq!(st, axum::http::StatusCode::OK);
        *io.fail_get_sub.lock().unwrap() = Some(format!("{e1}.json"));
        let before_priv_keys: Vec<String> = io.priv_files.lock().unwrap().keys().cloned().collect();

        let rep = sync_pass(&io, &s).await;
        assert!(!rep.errors.is_empty(), "unreadable base must report error");
        let after_priv_keys: Vec<String> = io.priv_files.lock().unwrap().keys().cloned().collect();
        assert_eq!(
            before_priv_keys, after_priv_keys,
            "unreadable base must write nothing"
        );

        // Recover base: merge runs cleanly and s2 stays removed!
        *io.fail_get_sub.lock().unwrap() = None;
        let rep = sync_pass(&io, &s).await;
        assert!(rep.errors.is_empty(), "{:?}", rep.errors);
        let remote = read_latest_priv_playlist(&io, &id).await;
        assert_ne!(
            e2,
            crate::playlists::base_id(&s.library.lock().unwrap(), &id).unwrap()
        );
        assert_eq!(remote.items.len(), 1);
        assert_eq!(remote.items[0].uri, s1);
    }

    #[tokio::test]
    async fn the_first_pass_after_the_update_writes_as_before() {
        const ME: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let io = Arc::new(FakeOwnerHs::new(ME));
        s.set_owner_hs(io.clone());
        {
            let l = s.library.lock().unwrap();
            l.set_setting(super::OWNER_Z32_KEY, ME).unwrap();
            l.set_setting(super::TIMES_IN_MICROS, "1").unwrap();
        }
        let song_a = "https://tidal.com/track/9001";
        let song_b = "https://tidal.com/track/9002";
        let app = crate::router(s.clone());
        let (st, c_sync) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({ "name": "Legacy Synced", "uris": [song_a], "public": true })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let id_sync = c_sync["summary"]["id"].as_str().unwrap().to_string();

        let (st, c_wait) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({ "name": "Legacy Waiting", "uris": [song_a], "public": true })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let id_wait = c_wait["summary"]["id"].as_str().unwrap().to_string();

        assert!(sync_pass(&io, &s).await.errors.is_empty());

        // Edit id_wait locally, then simulate released node upgrade (no playlist.base.* settings yet).
        let (st, _) = call_app(
            &app,
            "POST",
            &format!("/v1/playlists/{id_wait}/items"),
            Some(serde_json::json!({ "uris": [song_b] })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        {
            let l = s.library.lock().unwrap();
            crate::playlists::set_base_id(&l, &id_sync, None).unwrap();
            crate::playlists::set_base_id(&l, &id_wait, None).unwrap();
        }

        io.get_hits.store(0, std::sync::atomic::Ordering::SeqCst);
        io.get_paths.lock().unwrap().clear();
        let rep = sync_pass(&io, &s).await;
        assert!(rep.errors.is_empty(), "{:?}", rep.errors);
        assert_eq!(
            io.get_hits.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "first pass after update writes waiting edit without a read: {:?}",
            io.get_paths.lock().unwrap()
        );
        {
            let l = s.library.lock().unwrap();
            assert!(
                crate::playlists::base_id(&l, &id_sync).is_some(),
                "synced legacy collection gets its base without a request"
            );
            assert!(
                crate::playlists::base_id(&l, &id_wait).is_some(),
                "pushed legacy waiting edit gets its base"
            );
        }
    }

    #[tokio::test]
    async fn a_share_on_the_phone_survives_an_edit_on_the_node() {
        const ME: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let io = Arc::new(FakeOwnerHs::new(ME));
        s.set_owner_hs(io.clone());
        {
            let l = s.library.lock().unwrap();
            l.set_setting(super::OWNER_Z32_KEY, ME).unwrap();
            l.set_setting(super::TIMES_IN_MICROS, "1").unwrap();
        }
        let s1 = "https://tidal.com/track/9101";
        let s2 = "https://tidal.com/track/9102";
        let s3 = "https://tidal.com/track/9103";
        let app = crate::router(s.clone());
        let (st, created) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({ "name": "Phone Share", "uris": [s1], "public": false })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let id = created["summary"]["id"].as_str().unwrap().to_string();
        assert!(sync_pass(&io, &s).await.errors.is_empty());

        // Phone writes a newer private version AND a public copy with the same edit id, plus a tag on it.
        let e1 = crate::playlists::base_id(&s.library.lock().unwrap(), &id).unwrap();
        let mut pl_phone = read_latest_priv_playlist(&io, &id).await;
        pl_phone.items.push(pm_pubky::schemas::PlaylistItem::new(
            &pm_model::MusicUri::parse(s2).unwrap(),
        ));
        pl_phone.updated_at = pm_pubky::ids::now_micros();
        let e2 = write_remote_playlist_version(&io, ME, &id, &e1, &pl_phone, true);
        let col_uri = format!("pubky://{ME}/pub/social/v1/posts/{id}");
        let (tag_obj, _, tag_path) = v1::music_tag(&col_uri, "dub", pm_pubky::ids::now_micros()).unwrap();
        io.write_pub(&tag_path, &serde_json::to_vec(&tag_obj).unwrap());

        // Node adds a song through the HTTP route, then runs a sync pass.
        let (st, _) = call_app(
            &app,
            "POST",
            &format!("/v1/playlists/{id}/items"),
            Some(serde_json::json!({ "uris": [s3] })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);

        let rep = sync_pass(&io, &s).await;
        assert!(rep.errors.is_empty(), "{:?}", rep.errors);

        let (st, got) = call_app(&app, "GET", &format!("/v1/playlists/{id}"), None).await;
        assert_eq!(st, axum::http::StatusCode::OK);
        assert_eq!(got["summary"]["visibility"], "public");
        let pub_bytes = io
            .pub_files
            .lock()
            .unwrap()
            .iter()
            .filter(|(k, _)| k.starts_with(&format!("/pub/social/v1/posts/{id}/")))
            .max_by(|(a, _), (b, _)| a.cmp(b))
            .map(|(_, v)| v.clone())
            .expect("public copy present");
        let pub_post: pubky_social_specs::PubkySocialPost = serde_json::from_slice(&pub_bytes).unwrap();
        assert!(
            pub_post.content.contains(s2) && pub_post.content.contains(s3),
            "public copy holds both changes: {}",
            pub_post.content
        );
        assert!(
            io.pub_files.lock().unwrap().contains_key(&tag_path),
            "tag of the person on the collection stays on homeserver"
        );
        let (_, tag_res) = call_app(&app, "GET", &format!("/v1/tags?uri={col_uri}"), None).await;
        assert!(
            tag_res["tags"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["label"] == "dub"),
            "tag arrives on node: {tag_res}"
        );

        // Part 2: Make private pressed on the node while homeserver is away wins over that Share.
        let mut pl_phone2 = read_latest_priv_playlist(&io, &id).await;
        pl_phone2.updated_at = pm_pubky::ids::now_micros();
        let _e3 = write_remote_playlist_version(&io, ME, &id, &e2, &pl_phone2, true);
        *io.fail_list_sub.lock().unwrap() = Some(format!("/{id}/"));
        let (st, _) = call_app(
            &app,
            "PUT",
            &format!("/v1/playlists/{id}/visibility"),
            Some(serde_json::json!({ "public": false })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        *io.fail_list_sub.lock().unwrap() = None;

        let rep2 = sync_pass(&io, &s).await;
        assert!(rep2.errors.is_empty(), "{:?}", rep2.errors);
        let (_, got2) = call_app(&app, "GET", &format!("/v1/playlists/{id}"), None).await;
        assert_eq!(got2["summary"]["visibility"], "private");
        assert!(
            io.pub_files
                .lock()
                .unwrap()
                .keys()
                .all(|k| !k.starts_with(&format!("/pub/social/v1/posts/{id}/"))),
            "Make private while homeserver was away wins over phone Share"
        );
    }

    #[tokio::test]
    async fn a_delete_while_the_homeserver_is_away_goes_out_with_the_next_pass() {
        const ME: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let io = Arc::new(FakeOwnerHs::new(ME));
        s.set_owner_hs(io.clone());
        {
            let l = s.library.lock().unwrap();
            l.set_setting(super::OWNER_Z32_KEY, ME).unwrap();
            l.set_setting(super::TIMES_IN_MICROS, "1").unwrap();
        }
        let app = crate::router(s.clone());
        let (st, created) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({ "name": "Away Del", "uris": ["https://tidal.com/track/9201"], "public": true })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let id = created["summary"]["id"].as_str().unwrap().to_string();
        assert!(sync_pass(&io, &s).await.errors.is_empty());

        *io.fail_list_sub.lock().unwrap() = Some(format!("/{id}/"));
        let (st, _) = call_app(&app, "DELETE", &format!("/v1/playlists/{id}"), None).await;
        assert_eq!(st, axum::http::StatusCode::NO_CONTENT);
        assert!(
            io.pub_files
                .lock()
                .unwrap()
                .keys()
                .any(|k| k.starts_with(&format!("/pub/social/v1/posts/{id}/"))),
            "public copy still up while homeserver was away"
        );
        *io.fail_list_sub.lock().unwrap() = None;

        let rep = sync_pass(&io, &s).await;
        assert!(rep.errors.is_empty(), "{:?}", rep.errors);
        assert!(
            io.priv_files
                .lock()
                .unwrap()
                .contains_key(&v1::deleted_mark_path(&id)),
            "mark written on next pass"
        );
        assert!(
            io.pub_files
                .lock()
                .unwrap()
                .keys()
                .all(|k| !k.starts_with(&format!("/pub/social/v1/posts/{id}/"))),
            "/pub is empty after next pass"
        );
    }

    #[tokio::test]
    async fn a_newer_version_that_cannot_be_read_writes_nothing() {
        const ME: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let io = Arc::new(FakeOwnerHs::new(ME));
        s.set_owner_hs(io.clone());
        {
            let l = s.library.lock().unwrap();
            l.set_setting(super::OWNER_Z32_KEY, ME).unwrap();
            l.set_setting(super::TIMES_IN_MICROS, "1").unwrap();
        }
        let s1 = "https://tidal.com/track/9301";
        let s2 = "https://tidal.com/track/9302";
        let s3 = "https://tidal.com/track/9303";
        let app = crate::router(s.clone());
        let (st, c_bad) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({ "name": "Bad H", "uris": [s1], "public": true })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let id_bad = c_bad["summary"]["id"].as_str().unwrap().to_string();

        let (st, c_good) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({ "name": "Good Col", "uris": [s1], "public": true })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let id_good = c_good["summary"]["id"].as_str().unwrap().to_string();
        assert!(sync_pass(&io, &s).await.errors.is_empty());

        let e1_bad = crate::playlists::base_id(&s.library.lock().unwrap(), &id_bad).unwrap();
        let mut pl_phone = read_latest_priv_playlist(&io, &id_bad).await;
        pl_phone.items.push(pm_pubky::schemas::PlaylistItem::new(
            &pm_model::MusicUri::parse(s2).unwrap(),
        ));
        pl_phone.updated_at = pm_pubky::ids::now_micros();
        let e2_bad = write_remote_playlist_version(&io, ME, &id_bad, &e1_bad, &pl_phone, true);

        // Node edits both collections via HTTP routes.
        call_app(
            &app,
            "POST",
            &format!("/v1/playlists/{id_bad}/items"),
            Some(serde_json::json!({ "uris": [s3] })),
        )
        .await;
        call_app(
            &app,
            "POST",
            &format!("/v1/playlists/{id_good}/items"),
            Some(serde_json::json!({ "uris": [s2] })),
        )
        .await;

        // 1. Read error on newer remote version H: writes nothing for id_bad, id_good still goes out.
        *io.fail_get_sub.lock().unwrap() = Some(format!("{e2_bad}.json"));
        let bad_priv_before: Vec<String> = io
            .priv_files
            .lock()
            .unwrap()
            .keys()
            .filter(|k| k.contains(&id_bad))
            .cloned()
            .collect();
        let bad_pub_before: Vec<String> = io
            .pub_files
            .lock()
            .unwrap()
            .keys()
            .filter(|k| k.contains(&id_bad))
            .cloned()
            .collect();
        let rep1 = sync_pass(&io, &s).await;
        assert!(!rep1.errors.is_empty(), "read error on H reported");
        let bad_priv_after: Vec<String> = io
            .priv_files
            .lock()
            .unwrap()
            .keys()
            .filter(|k| k.contains(&id_bad))
            .cloned()
            .collect();
        let bad_pub_after: Vec<String> = io
            .pub_files
            .lock()
            .unwrap()
            .keys()
            .filter(|k| k.contains(&id_bad))
            .cloned()
            .collect();
        assert_eq!(bad_priv_before, bad_priv_after);
        assert_eq!(bad_pub_before, bad_pub_after);
        let (_, good_got) = call_app(&app, "GET", &format!("/v1/playlists/{id_good}"), None).await;
        assert_eq!(good_got["summary"]["synced"], true, "other collection goes out");

        // 2. Unknown format in newer remote version H: writes nothing for id_bad, id_good still goes out.
        *io.fail_get_sub.lock().unwrap() = None;
        let bad_path = io
            .priv_files
            .lock()
            .unwrap()
            .keys()
            .find(|k| k.contains(&e2_bad))
            .cloned()
            .unwrap();
        io.write_priv(
            &bad_path,
            &serde_json::to_vec(&serde_json::json!({ "kind": "future_post", "version": 99 })).unwrap(),
        );
        call_app(
            &app,
            "POST",
            &format!("/v1/playlists/{id_good}/items"),
            Some(serde_json::json!({ "uris": [s3] })),
        )
        .await;
        let rep2 = sync_pass(&io, &s).await;
        assert!(!rep2.errors.is_empty(), "unknown format on H reported");
        let bad_priv_after2: Vec<String> = io
            .priv_files
            .lock()
            .unwrap()
            .keys()
            .filter(|k| k.contains(&id_bad))
            .cloned()
            .collect();
        let bad_pub_after2: Vec<String> = io
            .pub_files
            .lock()
            .unwrap()
            .keys()
            .filter(|k| k.contains(&id_bad))
            .cloned()
            .collect();
        assert_eq!(bad_priv_before, bad_priv_after2);
        assert_eq!(bad_pub_before, bad_pub_after2);
        let (_, good_got2) = call_app(&app, "GET", &format!("/v1/playlists/{id_good}"), None).await;
        assert_eq!(
            good_got2["summary"]["synced"], true,
            "other collection still goes out"
        );
    }

    #[tokio::test]
    async fn a_share_that_went_through_is_not_pressed_again() {
        const ME: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let io = Arc::new(FakeOwnerHs::new(ME));
        s.set_owner_hs(io.clone());
        {
            let l = s.library.lock().unwrap();
            l.set_setting(super::OWNER_Z32_KEY, ME).unwrap();
            l.set_setting(super::TIMES_IN_MICROS, "1").unwrap();
        }
        let s1 = "https://tidal.com/track/9401";
        let s2 = "https://tidal.com/track/9402";
        let app = crate::router(s.clone());
        let (st, created) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({ "name": "Share Race", "uris": [s1], "public": false })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let id = created["summary"]["id"].as_str().unwrap().to_string();
        assert!(sync_pass(&io, &s).await.errors.is_empty());

        // Hold public write during Share so an edit falls into the public write.
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        *io.hold_write.lock().unwrap() = Some((
            format!("/pub/social/v1/posts/{id}/"),
            entered.clone(),
            release.clone(),
        ));
        let share_task = tokio::spawn({
            let app = app.clone();
            let id = id.clone();
            async move {
                call_app(
                    &app,
                    "PUT",
                    &format!("/v1/playlists/{id}/visibility"),
                    Some(serde_json::json!({ "public": true })),
                )
                .await
            }
        });
        tokio::time::timeout(std::time::Duration::from_secs(20), entered.notified())
            .await
            .expect("public write entered");

        let (st_add, _) = call_app(
            &app,
            "POST",
            &format!("/v1/playlists/{id}/items"),
            Some(serde_json::json!({ "uris": [s2] })),
        )
        .await;
        assert_eq!(st_add, axum::http::StatusCode::OK);
        release.notify_one();
        let (st_sh, _) = share_task.await.unwrap();
        assert_eq!(st_sh, axum::http::StatusCode::OK);

        assert!(
            !crate::playlists::is_share_pending(&s.library.lock().unwrap(), &id),
            "share_pending must be cleared as soon as public write succeeded"
        );

        // Phone makes it private: newer priv version, /pub removed.
        let base_eid = crate::playlists::base_id(&s.library.lock().unwrap(), &id).unwrap();
        let mut pl_phone = read_latest_priv_playlist(&io, &id).await;
        pl_phone.updated_at = pm_pubky::ids::now_micros();
        write_remote_playlist_version(&io, ME, &id, &base_eid, &pl_phone, false);
        io.pub_files
            .lock()
            .unwrap()
            .retain(|k, _| !k.starts_with(&format!("/pub/social/v1/posts/{id}/")));

        let rep = sync_pass(&io, &s).await;
        assert!(rep.errors.is_empty(), "{:?}", rep.errors);
        assert!(
            io.pub_files
                .lock()
                .unwrap()
                .keys()
                .all(|k| !k.starts_with(&format!("/pub/social/v1/posts/{id}/"))),
            "next pass must publish nothing after phone made it private"
        );
        let (_, got) = call_app(&app, "GET", &format!("/v1/playlists/{id}"), None).await;
        assert_eq!(got["summary"]["visibility"], "private");
    }

    #[tokio::test]
    async fn make_private_goes_out_beside_a_version_the_node_cannot_read() {
        const ME: &str = "o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo";
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let io = Arc::new(FakeOwnerHs::new(ME));
        s.set_owner_hs(io.clone());
        {
            let l = s.library.lock().unwrap();
            l.set_setting(super::OWNER_Z32_KEY, ME).unwrap();
            l.set_setting(super::TIMES_IN_MICROS, "1").unwrap();
        }
        let s1 = "https://tidal.com/track/9501";
        let app = crate::router(s.clone());
        let (st, created) = call_app(
            &app,
            "POST",
            "/v1/playlists",
            Some(serde_json::json!({ "name": "Make Priv Unreadable", "uris": [s1], "public": true })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        let id = created["summary"]["id"].as_str().unwrap().to_string();
        assert!(sync_pass(&io, &s).await.errors.is_empty());

        let e1 = crate::playlists::base_id(&s.library.lock().unwrap(), &id).unwrap();
        let mut pl_phone = read_latest_priv_playlist(&io, &id).await;
        pl_phone.updated_at = pm_pubky::ids::now_micros();
        let e2 = write_remote_playlist_version(&io, ME, &id, &e1, &pl_phone, false);

        *io.fail_list_sub.lock().unwrap() = Some(format!("/{id}/"));
        let (st, _) = call_app(
            &app,
            "PUT",
            &format!("/v1/playlists/{id}/visibility"),
            Some(serde_json::json!({ "public": false })),
        )
        .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        *io.fail_list_sub.lock().unwrap() = None;

        *io.fail_get_sub.lock().unwrap() = Some(format!("{e2}.json"));
        let rep = sync_pass(&io, &s).await;
        assert!(!rep.errors.is_empty(), "unreadable H reported");
        assert!(
            io.pub_files
                .lock()
                .unwrap()
                .keys()
                .all(|k| !k.starts_with(&format!("/pub/social/v1/posts/{id}/"))),
            "public copy deleted before reading unreadable H"
        );
        let (_, got) = call_app(&app, "GET", &format!("/v1/playlists/{id}"), None).await;
        assert_eq!(got["summary"]["visibility"], "private");
        assert!(
            !got["summary"]["public_kept"].as_bool().unwrap_or(false),
            "public_kept cleared once /pub is removed: {got}"
        );
    }
}

#[cfg(test)]
pub(crate) use fake_hs::FakeOwnerHs;

#[cfg(test)]
mod fake_hs {
    use super::*;
    use std::collections::{BTreeMap, HashSet};
    use std::sync::Mutex;

    pub(crate) struct FakeOwnerHs {
        pub(crate) z32: String,
        pub(crate) pub_files: Mutex<BTreeMap<String, Vec<u8>>>,
        pub(crate) priv_files: Mutex<BTreeMap<String, Vec<u8>>>,
        pub(crate) fail_list_sub: Mutex<Option<String>>,
        pub(crate) incomplete_list_sub: Mutex<Option<String>>,
        pub(crate) fail_get_sub: Mutex<Option<String>>,
        pub(crate) too_large_sub: Mutex<Option<String>>,
        pub(crate) get_fail_hits: std::sync::atomic::AtomicUsize,
        pub(crate) get_hits: std::sync::atomic::AtomicUsize,
        pub(crate) get_paths: Mutex<Vec<String>>,
        pub(crate) fail_write_sub: Mutex<Option<String>>,
        pub(crate) fail_write_507_sub: Mutex<Option<String>>,
        pub(crate) fail_write_hits: std::sync::atomic::AtomicUsize,
        pub(crate) fail_delete_sub: Mutex<Option<String>>,
        pub(crate) fail_write_count: Mutex<Option<usize>>,
        #[allow(clippy::type_complexity)]
        pub(crate) hold_write: Mutex<Option<(String, Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>>,
        #[allow(clippy::type_complexity)]
        pub(crate) on_list: Mutex<Option<Box<dyn FnMut(&str, &FakeOwnerHs) + Send>>>,
    }

    impl FakeOwnerHs {
        pub(crate) fn new(z32: &str) -> Self {
            Self {
                z32: z32.to_string(),
                pub_files: Default::default(),
                priv_files: Default::default(),
                fail_list_sub: Default::default(),
                incomplete_list_sub: Default::default(),
                fail_get_sub: Default::default(),
                too_large_sub: Default::default(),
                get_fail_hits: Default::default(),
                get_hits: Default::default(),
                get_paths: Default::default(),
                fail_write_sub: Default::default(),
                fail_write_507_sub: Default::default(),
                fail_write_hits: Default::default(),
                fail_delete_sub: Default::default(),
                fail_write_count: Default::default(),
                hold_write: Default::default(),
                on_list: Default::default(),
            }
        }

        pub(crate) fn write_pub(&self, path: &str, bytes: &[u8]) {
            self.pub_files
                .lock()
                .unwrap()
                .insert(path.to_string(), bytes.to_vec());
        }

        pub(crate) fn write_priv(&self, path: &str, bytes: &[u8]) {
            self.priv_files
                .lock()
                .unwrap()
                .insert(path.to_string(), bytes.to_vec());
        }

        fn map_for(&self, vis: Visibility) -> &Mutex<BTreeMap<String, Vec<u8>>> {
            if vis == Visibility::Public {
                &self.pub_files
            } else {
                &self.priv_files
            }
        }
    }

    #[async_trait::async_trait]
    impl super::OwnerSyncIo for FakeOwnerHs {
        fn z32(&self) -> &str {
            &self.z32
        }
        fn check_current(&self) -> Result<(), SyncError> {
            Ok(())
        }
        async fn list_dir(
            &self,
            visibility: Visibility,
            dir: &str,
        ) -> Result<(Vec<String>, bool), HomeserverError> {
            if let Some(ref mut hook) = *self.on_list.lock().unwrap() {
                hook(dir, self);
            }
            if self
                .fail_list_sub
                .lock()
                .unwrap()
                .as_deref()
                .is_some_and(|s| dir.contains(s))
            {
                return Err(HomeserverError::Transport("500 list_dir".into()));
            }
            let norm = if dir.ends_with('/') {
                dir.to_string()
            } else {
                format!("{dir}/")
            };
            let map = self.map_for(visibility).lock().unwrap();
            let mut entries = HashSet::new();
            for path in map.keys() {
                let Some(rest) = path.strip_prefix(&norm) else {
                    continue;
                };
                if let Some((seg, _)) = rest.split_once('/') {
                    entries.insert(format!("{norm}{seg}/"));
                } else {
                    entries.insert(path.clone());
                }
            }
            let mut v: Vec<_> = entries.into_iter().collect();
            v.sort();
            let complete = !self
                .incomplete_list_sub
                .lock()
                .unwrap()
                .as_deref()
                .is_some_and(|s| {
                    dir.contains(s)
                        || (visibility == Visibility::Private
                            && dir.starts_with("/priv/")
                            && format!("/priv{dir}").contains(s))
                });
            Ok((v, complete))
        }
        async fn list_tree(
            &self,
            visibility: Visibility,
            dir: &str,
        ) -> Result<(Vec<String>, bool), HomeserverError> {
            if let Some(ref mut hook) = *self.on_list.lock().unwrap() {
                hook(dir, self);
            }
            if self
                .fail_list_sub
                .lock()
                .unwrap()
                .as_deref()
                .is_some_and(|s| dir.contains(s))
            {
                return Err(HomeserverError::Transport("500 list_tree".into()));
            }
            let map = self.map_for(visibility).lock().unwrap();
            let v: Vec<_> = map.keys().filter(|k| k.starts_with(dir)).cloned().collect();
            let complete = !self
                .incomplete_list_sub
                .lock()
                .unwrap()
                .as_deref()
                .is_some_and(|s| dir.contains(s));
            Ok((v, complete))
        }
        async fn get_bytes(&self, visibility: Visibility, path: &str) -> Result<Vec<u8>, HomeserverError> {
            self.get_hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.get_paths.lock().unwrap().push(path.to_string());
            if self
                .too_large_sub
                .lock()
                .unwrap()
                .as_deref()
                .is_some_and(|s| path.contains(s))
            {
                self.get_fail_hits
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                return Err(HomeserverError::TooLarge {
                    max: pm_pubky::homeserver::OBJECT_MAX,
                });
            }
            if self
                .fail_get_sub
                .lock()
                .unwrap()
                .as_deref()
                .is_some_and(|s| path.contains(s))
            {
                self.get_fail_hits
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                return Err(HomeserverError::Transport("500 get_bytes".into()));
            }
            self.map_for(visibility)
                .lock()
                .unwrap()
                .get(path)
                .cloned()
                .ok_or_else(|| {
                    HomeserverError::Pubky(pubky::Error::Request(pubky::errors::RequestError::Server {
                        status: reqwest::StatusCode::NOT_FOUND,
                        message: "not found".into(),
                    }))
                })
        }
        async fn write_json(&self, path: &str, value: &serde_json::Value) -> Result<(), HomeserverError> {
            let hold = {
                let mut g = self.hold_write.lock().unwrap();
                if g.as_ref().is_some_and(|(sub, _, _)| path.contains(sub)) {
                    g.take()
                } else {
                    None
                }
            };
            if let Some((_, entered, release)) = hold {
                entered.notify_one();
                let _ = tokio::time::timeout(std::time::Duration::from_secs(20), release.notified()).await;
            }
            if self
                .fail_write_507_sub
                .lock()
                .unwrap()
                .as_deref()
                .is_some_and(|s| path.contains(s))
            {
                self.fail_write_hits
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                return Err(HomeserverError::Pubky(pubky::Error::Request(
                    pubky::errors::RequestError::Server {
                        status: reqwest::StatusCode::INSUFFICIENT_STORAGE,
                        message: "507 full".into(),
                    },
                )));
            }
            if self
                .fail_write_sub
                .lock()
                .unwrap()
                .as_deref()
                .is_some_and(|s| path.contains(s))
            {
                self.fail_write_hits
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                return Err(HomeserverError::Transport("500 write_json".into()));
            }
            let mut rem = self.fail_write_count.lock().unwrap();
            if let Some(n) = rem.as_mut() {
                if *n == 0 {
                    return Err(HomeserverError::Transport("500 write quota".into()));
                }
                *n -= 1;
            }
            let vis = if path.starts_with("/priv/") {
                Visibility::Private
            } else {
                Visibility::Public
            };
            self.map_for(vis)
                .lock()
                .unwrap()
                .insert(path.to_string(), serde_json::to_vec(value).unwrap());
            Ok(())
        }
        async fn delete_quietly(&self, path: &str) -> Result<(), HomeserverError> {
            if self
                .fail_delete_sub
                .lock()
                .unwrap()
                .as_deref()
                .is_some_and(|s| path.contains(s))
            {
                return Err(HomeserverError::Transport("500 delete".into()));
            }
            self.pub_files.lock().unwrap().remove(path);
            self.priv_files.lock().unwrap().remove(path);
            Ok(())
        }
    }
}
