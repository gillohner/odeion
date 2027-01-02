//! "You" in Settings (the owner's settings-groups request): a person's own preferences. They
//! override the node's defaults ("This node") for that person, and each answer says which value
//! applies.
//!
//! - The owner's are saved on their homeserver (`/priv/pubky.music/prefs.json`), so they follow
//!   them to every node, with a copy on the node for when the homeserver can't be reached.
//! - A listener's are kept on the node for now (`me.prefs.<key>`): the node has no write session
//!   for their homeserver (ADR 0016 step 5 moves them there).
//!
//! The newer copy wins, by `updated_at`: a change made while the homeserver was unreachable is
//! kept on the node, marked as not saved there yet, and written at the next GET or PUT; a copy on
//! the homeserver that another node changed later replaces the node's. Every call to the
//! homeserver is time-limited, so Settings answers from the node's copy when it is slow.
//!
//! What is in it: the Home layout (node default: `home.layout`), the streaming quality per
//! source (node default: the source's own setting, `GET /v1/sources/<id>/quality` once it lands),
//! and appearance (where the accent colour comes from: the source or the album art).

use crate::accounts::{Caller, Role};
use crate::home::HomeLayout;
use crate::state::NodeState;
use crate::{ApiError, ApiResult};
use axum::extract::State;
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

/// The owner's copy on the node.
const OWNER_KEY: &str = "me.prefs";
/// Set while the owner's copy on the node isn't on their homeserver yet.
const OWNER_PENDING_KEY: &str = "me.prefs_pending";
/// Tracks which owner identity (`z32`) currently occupies [`OWNER_KEY`] / [`OWNER_PENDING_KEY`].
const OWNER_PREFS_OWNER_KEY: &str = "me.prefs.owner_key";
/// Where a listener's are kept: `me.prefs.<z32>`.
const LISTENER_PREFIX: &str = "me.prefs.";
/// Where the accent colour can come from.
const COLOUR_FROM: &[&str] = &["source", "art"];
/// The node's default for it.
const DEFAULT_COLOUR_FROM: &str = "source";
/// The most sources a person sets a quality for.
const MAX_QUALITY: usize = 64;
/// The longest a call to the homeserver may take before Settings answers without it.
const HOMESERVER_FOR: Duration = Duration::from_secs(3);

/// What a person keeps, as stored. Members this build doesn't know are kept on rewrite.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Prefs {
    #[serde(default = "version")]
    pub version: u32,
    /// When it was last changed (Unix milliseconds, the changing node's clock): the newer copy
    /// wins between the node and the homeserver.
    #[serde(default)]
    pub updated_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub home_layout: Option<HomeLayout>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub discover_layout: Option<HomeLayout>,
    /// Personal source order; absent retains the owner-only legacy fallback.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub play_order: Option<Vec<String>>,
    /// Source id → quality id (the ids of that source's quality choice).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub quality: BTreeMap<String, String>,
    #[serde(default)]
    pub appearance: Appearance,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for Prefs {
    fn default() -> Self {
        Self {
            version: version(),
            updated_at: 0,
            home_layout: None,
            discover_layout: None,
            play_order: None,
            quality: BTreeMap::new(),
            appearance: Appearance::default(),
            extra: Map::new(),
        }
    }
}

fn version() -> u32 {
    1
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Appearance {
    /// `source` or `art`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub colour_from: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// One value as Settings shows it: what applies, and whose it is.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Applied<T> {
    pub value: T,
    /// `yours` (set in "You") or `node default` (from "This node").
    pub applies: &'static str,
}

fn yours<T>(value: T) -> Applied<T> {
    Applied {
        value,
        applies: "yours",
    }
}

fn node_default<T>(value: T) -> Applied<T> {
    Applied {
        value,
        applies: "node default",
    }
}

/// `GET /v1/me/prefs`.
#[derive(Debug, Serialize)]
pub struct PrefsView {
    /// `homeserver` (follows the person to every node) or `node` (only on this node, or not saved
    /// on the homeserver yet).
    pub saved_on: &'static str,
    pub home_layout: Applied<HomeLayout>,
    pub discover_layout: Applied<HomeLayout>,
    pub play_order: Applied<Vec<String>>,
    /// Only the sources the person chose a quality for; the others follow the node's setting.
    pub quality: BTreeMap<String, Applied<String>>,
    pub appearance: AppearanceView,
}

#[derive(Debug, Serialize)]
pub struct AppearanceView {
    pub colour_from: Applied<String>,
}

/// `PUT /v1/me/prefs`: only the members given change; `null` drops an override (the node's
/// default applies again).
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PrefsUpdate {
    #[serde(default, deserialize_with = "some_or_null")]
    pub home_layout: Option<Option<HomeLayout>>,
    #[serde(default, deserialize_with = "some_or_null")]
    pub discover_layout: Option<Option<HomeLayout>>,
    #[serde(default, deserialize_with = "some_or_null")]
    pub play_order: Option<Option<Vec<String>>>,
    #[serde(default)]
    pub quality: Option<BTreeMap<String, Option<String>>>,
    #[serde(default)]
    pub appearance: Option<AppearanceUpdate>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AppearanceUpdate {
    #[serde(default, deserialize_with = "some_or_null")]
    pub colour_from: Option<Option<String>>,
}

/// A member that is absent stays `None`; one that is `null` becomes `Some(None)`.
fn some_or_null<'de, D, T>(d: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(d).map(Some)
}

/// Where a listener's preferences are kept.
pub(crate) fn storage_key_of(key: &str) -> String {
    format!("{LISTENER_PREFIX}{key}")
}

fn storage_key(c: &Caller) -> Result<String, ApiError> {
    match c.role {
        // An app password keeps the owner's play order (`PUT /v1/play-order`)
        Role::Owner | Role::App => Ok(OWNER_KEY.to_string()),
        Role::Listener => c
            .key
            .as_ref()
            .map(|k| format!("{LISTENER_PREFIX}{k}"))
            .ok_or_else(|| ApiError::bad_request("preferences need a person: sign in with Pubky Ring")),
        Role::Guest => Err(ApiError::new(
            axum::http::StatusCode::FORBIDDEN,
            "a party guest has no preferences",
        )),
    }
}

fn owner_prefs_key(owner: &str) -> String {
    format!("me.prefs.owner.{}", crate::sync::raw_key(owner))
}

fn owner_pending_key(owner: &str) -> String {
    format!("me.prefs_pending.owner.{}", crate::sync::raw_key(owner))
}

fn move_raw_setting(lib: &pm_library::Library, from: &str, to: &str) -> Result<(), ApiError> {
    if let Some(raw) = lib.get_setting(from)? {
        lib.set_setting(to, &raw)?;
    } else {
        lib.delete_setting(to)?;
    }
    lib.delete_setting(from)?;
    Ok(())
}

/// Partition [`OWNER_KEY`] and [`OWNER_PENDING_KEY`] per owner identity on account switches so
/// switching A -> B -> A never carries A's preferences, smart_collections cache, or pending
/// updates into B's homeserver while preserving A's state for when A returns.
pub(crate) fn switch_active_owner_storage_lib(
    lib: &pm_library::Library,
    owner: &str,
) -> Result<(), ApiError> {
    let cur = crate::sync::raw_key(owner);
    let prev = lib.get_setting(OWNER_PREFS_OWNER_KEY)?;
    if let Some(ref p) = prev {
        if crate::sync::same_key(p, cur) {
            return Ok(());
        }
        let p_norm = crate::sync::raw_key(p).to_string();
        move_raw_setting(lib, OWNER_KEY, &owner_prefs_key(&p_norm))?;
        move_raw_setting(lib, OWNER_PENDING_KEY, &owner_pending_key(&p_norm))?;
        if let Some(raw) = lib.get_setting(&owner_prefs_key(cur))? {
            lib.set_setting(OWNER_KEY, &raw)?;
            lib.delete_setting(&owner_prefs_key(cur))?;
        }
        if let Some(raw) = lib.get_setting(&owner_pending_key(cur))? {
            lib.set_setting(OWNER_PENDING_KEY, &raw)?;
            lib.delete_setting(&owner_pending_key(cur))?;
        }
    } else if let Some(prev_z32) = lib.get_setting(crate::sync::OWNER_Z32_KEY)? {
        if !crate::sync::same_key(&prev_z32, cur) {
            let p_norm = crate::sync::raw_key(&prev_z32).to_string();
            if lib.get_setting(&owner_prefs_key(&p_norm))?.is_none() {
                move_raw_setting(lib, OWNER_KEY, &owner_prefs_key(&p_norm))?;
            }
            if lib.get_setting(&owner_pending_key(&p_norm))?.is_none() {
                move_raw_setting(lib, OWNER_PENDING_KEY, &owner_pending_key(&p_norm))?;
            }
            if let Some(raw) = lib.get_setting(&owner_prefs_key(cur))? {
                lib.set_setting(OWNER_KEY, &raw)?;
                lib.delete_setting(&owner_prefs_key(cur))?;
            }
            if let Some(raw) = lib.get_setting(&owner_pending_key(cur))? {
                lib.set_setting(OWNER_PENDING_KEY, &raw)?;
                lib.delete_setting(&owner_pending_key(cur))?;
            }
        }
    }
    lib.set_setting(OWNER_PREFS_OWNER_KEY, cur)?;
    Ok(())
}

/// The person's stored preferences on the node (none yet: the defaults), failing closed if the
/// stored JSON is damaged so a write never overwrites it.
fn load_checked(s: &NodeState, c: &Caller) -> Result<Prefs, ApiError> {
    let key = storage_key(c)?;
    let active_owner = matches!(c.role, Role::Owner | Role::App)
        .then(|| s.active_owner_z32())
        .flatten();
    let lib = s.library.lock().expect("library poisoned");
    if let Some(ref owner) = active_owner {
        switch_active_owner_storage_lib(&lib, owner)?;
    }
    let Some(raw) = lib.get_setting(&key)? else {
        return Ok(Prefs::default());
    };
    serde_json::from_str(&raw).map_err(|e| {
        ApiError::new(
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            format!("cannot read saved preferences: {e}"),
        )
    })
}

/// The person's stored preferences on the node (none yet or damaged: the defaults).
pub fn load(s: &NodeState, c: &Caller) -> Prefs {
    load_checked(s, c).unwrap_or_default()
}

fn view(s: &NodeState, p: &Prefs, saved_on: &'static str) -> PrefsView {
    // Drop the library guard before read_layout takes it again below.
    let play_order = crate::play_from::global_order(&s.library.lock().expect("library poisoned"));
    let applied_layout = |own: &Option<HomeLayout>, key: &str| match own {
        Some(l) => yours(l.clone()),
        None => node_default(crate::home::read_layout(s, key)),
    };
    PrefsView {
        saved_on,
        play_order: yours(play_order),
        home_layout: applied_layout(&p.home_layout, crate::home::LAYOUT_KEY),
        discover_layout: applied_layout(&p.discover_layout, crate::home::DISCOVER_LAYOUT_KEY),
        quality: p
            .quality
            .iter()
            .map(|(k, v)| (k.clone(), yours(v.clone())))
            .collect(),
        appearance: AppearanceView {
            colour_from: match &p.appearance.colour_from {
                Some(c) => yours(c.clone()),
                None => node_default(DEFAULT_COLOUR_FROM.to_string()),
            },
        },
    }
}

fn store_local(s: &NodeState, c: &Caller, p: &Prefs) -> Result<(), ApiError> {
    let key = storage_key(c)?;
    let active_owner = matches!(c.role, Role::Owner | Role::App)
        .then(|| s.active_owner_z32())
        .flatten();
    let lib = s.library.lock().expect("library poisoned");
    if let Some(ref owner) = active_owner {
        switch_active_owner_storage_lib(&lib, owner)?;
    }
    lib.set_setting(&key, &serde_json::to_string(p).expect("prefs serialize"))?;
    Ok(())
}

#[derive(Clone)]
struct OwnerContext {
    owner: Option<String>,
    sync: Option<Arc<crate::sync::PubkySync>>,
}

impl OwnerContext {
    fn capture(s: &NodeState) -> Self {
        let lib = s.library.lock().expect("library poisoned");
        let sync = s.sync.lock().expect("sync lock").clone();
        let owner = Self::current_owner_locked(s, &lib, sync.as_ref());
        Self { owner, sync }
    }

    fn for_sync(sync: &Arc<crate::sync::PubkySync>) -> Self {
        Self {
            owner: Some(crate::sync::raw_key(sync.z32()).to_string()),
            sync: Some(sync.clone()),
        }
    }

    fn current_owner_locked(
        s: &NodeState,
        lib: &pm_library::Library,
        sync: Option<&Arc<crate::sync::PubkySync>>,
    ) -> Option<String> {
        if let Some(h) = sync {
            return Some(crate::sync::raw_key(h.z32()).to_string());
        }
        if let Some(k) = s.test_owner_z32() {
            return Some(crate::sync::raw_key(&k).to_string());
        }
        lib.get_setting(crate::sync::OWNER_Z32_KEY)
            .ok()
            .flatten()
            .map(|k| crate::sync::raw_key(&k).to_string())
    }

    fn verify_locked(&self, s: &NodeState, lib: &pm_library::Library) -> Result<(), ApiError> {
        let identity = s.sync.lock().expect("sync lock");
        match (&self.sync, identity.as_ref()) {
            (Some(orig), Some(cur)) if !orig.is_retired() && Arc::ptr_eq(orig, cur) => Ok(()),
            (None, None) if Self::current_owner_locked(s, lib, None) == self.owner => Ok(()),
            _ => Err(ApiError::new(
                axum::http::StatusCode::CONFLICT,
                "Pubky owner account changed meanwhile",
            )),
        }
    }
}

fn pending_locked(lib: &pm_library::Library) -> Result<Option<Value>, ApiError> {
    let Some(raw) = lib.get_setting(OWNER_PENDING_KEY)? else {
        return Ok(None);
    };
    let val: Value = serde_json::from_str(&raw).map_err(|e| {
        ApiError::new(
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            format!("cannot read pending preferences: {e}"),
        )
    })?;
    if !val.is_object() {
        return Err(ApiError::new(
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            "cannot read pending preferences: not an object",
        ));
    }
    Ok(Some(val))
}

fn pending_locked_for(lib: &pm_library::Library, owner: Option<&str>) -> Result<Option<Value>, ApiError> {
    if let Some(o) = owner {
        switch_active_owner_storage_lib(lib, o)?;
    }
    pending_locked(lib)
}

/// Merge `more` over `into`: objects member by member, anything else replaces (a `null` stays a
/// `null`: it means "drop the override").
fn merge(into: &mut Value, more: &Value) {
    match (into, more) {
        (Value::Object(a), Value::Object(b)) => {
            for (k, v) in b {
                match a.get_mut(k) {
                    Some(x) if x.is_object() && v.is_object() => merge(x, v),
                    _ => {
                        a.insert(k.clone(), v.clone());
                    }
                }
            }
        }
        (a, b) => *a = b.clone(),
    }
}

fn add_pending_locked(
    lib: &pm_library::Library,
    owner: Option<&str>,
    change: &Value,
) -> Result<(), ApiError> {
    let mut all = pending_locked_for(lib, owner)?.unwrap_or_else(|| Value::Object(Map::new()));
    merge(&mut all, change);
    lib.set_setting(OWNER_PENDING_KEY, &all.to_string())?;
    Ok(())
}

fn clear_pending_locked(lib: &pm_library::Library, owner: Option<&str>) {
    if let Some(o) = owner {
        if let Err(e) = switch_active_owner_storage_lib(lib, o) {
            tracing::warn!("preferences: the note of unsaved changes stays: {}", e.message);
            return;
        }
    }
    if let Err(e) = lib.delete_setting(OWNER_PENDING_KEY) {
        tracing::warn!("preferences: the note of unsaved changes stays: {e}");
    }
}

/// The owner's copy on their homeserver: `Ok(None)` when there is none, `Err` when it couldn't be
/// read in time.
async fn remote(sync: &crate::sync::PubkySync) -> Result<Option<Prefs>, String> {
    match tokio::time::timeout(HOMESERVER_FOR, sync.read_prefs()).await {
        Ok(Ok(p)) => Ok(p),
        Ok(Err(e)) => Err(e.to_string()),
        Err(_) => Err("the homeserver didn't answer in time".into()),
    }
}

/// Write the owner's copy to their homeserver; whether it got there.
async fn push(sync: &crate::sync::PubkySync, p: &Prefs) -> bool {
    match tokio::time::timeout(HOMESERVER_FOR, sync.write_prefs(p)).await {
        Ok(Ok(())) => true,
        Ok(Err(e)) => {
            tracing::warn!("preferences not saved on the homeserver yet: {e}");
            false
        }
        Err(_) => {
            tracing::warn!("preferences not saved on the homeserver yet: it didn't answer in time");
            false
        }
    }
}

/// One change of the owner's preferences at a time, so two writes can't land out of order.
pub(crate) fn owner_lock() -> &'static tokio::sync::Mutex<()> {
    static L: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    L.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// The owner's preferences, settled between the node and the homeserver for the captured owner
/// context (`bound`). Returns an error without modifying local state if the owner account changed
/// while awaiting the homeserver.
async fn settle_owner_for(
    s: &NodeState,
    c: &Caller,
    bound: &OwnerContext,
) -> Result<(Prefs, &'static str), ApiError> {
    let Some(sync) = bound.sync.as_ref() else {
        let lib = s.library.lock().expect("library poisoned");
        bound.verify_locked(s, &lib)?;
        let local = load_owner_checked_lib(&lib, bound.owner.as_deref())?;
        let _ = c;
        return Ok((local, "node"));
    };
    let owner_key = bound
        .owner
        .clone()
        .unwrap_or_else(|| crate::sync::raw_key(sync.z32()).to_string());
    let (local, unsaved) = {
        let lib = s.library.lock().expect("library poisoned");
        bound.verify_locked(s, &lib)?;
        (
            load_owner_checked_lib(&lib, Some(&owner_key))?,
            pending_locked_for(&lib, Some(&owner_key))?,
        )
    };
    let r = match remote(sync).await {
        Ok(r) => r,
        Err(e) => {
            let lib = s.library.lock().expect("library poisoned");
            bound.verify_locked(s, &lib)?;
            tracing::warn!("preferences: answering from the node's copy: {e}");
            return Ok((local, "node"));
        }
    };
    crate::test_hooks::pause(|| format!("prefs.settle_after_remote:{owner_key}")).await;
    let rv_opt = r
        .as_ref()
        .map(serde_json::to_value)
        .transpose()
        .map_err(|e| ApiError::new(axum::http::StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    enum Plan {
        Early((Prefs, &'static str)),
        Push(Prefs),
    }

    let plan = {
        let lib = s.library.lock().expect("library poisoned");
        bound.verify_locked(s, &lib)?;
        let smart_push = if let Some(ref rv) = rv_opt {
            match crate::smart::merge_owner_from_remote_prefs_for_lib(&lib, Some(&owner_key), rv) {
                Ok(push_needed) => push_needed,
                Err(e) if e.status == axum::http::StatusCode::INTERNAL_SERVER_ERROR => return Err(e),
                Err(e) => {
                    tracing::warn!(
                        "preferences: remote smart_collections unreadable; leaving untouched: {}",
                        e.message
                    );
                    return Ok((local, "node"));
                }
            }
        } else {
            crate::smart::owner_has_pending_prefs_for_lib(&lib, Some(&owner_key))?
        };
        let apply_smart = |p: &mut Prefs, base: Option<&Prefs>| -> Result<Option<()>, ApiError> {
            match crate::smart::apply_owner_smart_to_prefs_for_lib(&lib, Some(&owner_key), p, base) {
                Ok(_) => Ok(Some(())),
                Err(e) if e.status == axum::http::StatusCode::INTERNAL_SERVER_ERROR => Err(e),
                Err(e) => {
                    tracing::warn!(
                        "preferences: remote smart_collections unreadable; leaving untouched: {}",
                        e.message
                    );
                    Ok(None)
                }
            }
        };
        let theirs_newer = r
            .as_ref()
            .is_some_and(|r| r != &local && r.updated_at >= local.updated_at);
        let settled = match (r.clone(), unsaved) {
            // Changed elsewhere meanwhile, and changed here unsaved: ours on top of theirs
            (Some(r), Some(patch)) if theirs_newer => {
                let mut p = r.clone();
                let change: PrefsUpdate = serde_json::from_value(patch)
                    .map_err(|e| ApiError::bad_request(format!("unsaved preferences: {e}")))?;
                apply(&mut p, change)?;
                p.updated_at = now_ms().max(r.updated_at + 1);
                if apply_smart(&mut p, Some(&r))?.is_none() {
                    return Ok((local, "node"));
                }
                store_owner_from_sync_lib(&lib, Some(&owner_key), &p)?;
                Some(p)
            }
            // Changed elsewhere, nothing unsaved here: theirs (unless node also has pending smart changes)
            (Some(r), None) if theirs_newer && !smart_push => {
                store_owner_from_sync_lib(&lib, Some(&owner_key), &r)?;
                return Ok((r, "homeserver"));
            }
            (Some(r), None) if theirs_newer => {
                let mut p = r.clone();
                p.updated_at = now_ms().max(r.updated_at + 1);
                if apply_smart(&mut p, Some(&r))?.is_none() {
                    return Ok((local, "node"));
                }
                store_owner_from_sync_lib(&lib, Some(&owner_key), &p)?;
                Some(p)
            }
            // Ours is newer, the homeserver has none, or ours wasn't saved there
            (r, unsaved) => {
                let mut p = local.clone();
                let had_remote_smart = r
                    .as_ref()
                    .and_then(|rem| rem.extra.get("smart_collections"))
                    .is_some();
                let p_differs_remote_smart = had_remote_smart
                    && r.as_ref().and_then(|rem| rem.extra.get("smart_collections"))
                        != p.extra.get("smart_collections");
                let behind =
                    unsaved.is_some() || r.as_ref() != Some(&p) || smart_push || p_differs_remote_smart;
                if !behind
                    || (p.updated_at == 0 && unsaved.is_none() && !smart_push && !p_differs_remote_smart)
                {
                    None
                } else {
                    if apply_smart(&mut p, r.as_ref())?.is_none() {
                        return Ok((local, "node"));
                    }
                    if p.updated_at == 0 {
                        let rem_at = r.as_ref().map(|x| x.updated_at).unwrap_or(0);
                        p.updated_at = now_ms().max(rem_at + 1);
                    }
                    Some(p)
                }
            }
        };
        match settled {
            None => Plan::Early((local, "homeserver")),
            Some(mut p) => {
                if apply_smart(&mut p, r.as_ref())?.is_none() {
                    Plan::Early((local, "node"))
                } else {
                    Plan::Push(p)
                }
            }
        }
    };

    let mut settled = match plan {
        Plan::Early(res) => return Ok(res),
        Plan::Push(p) => p,
    };

    let pushed = push(sync, &settled).await;
    let lib = s.library.lock().expect("library poisoned");
    bound.verify_locked(s, &lib)?;
    if pushed {
        store_owner_from_sync_lib(&lib, Some(&owner_key), &settled)?;
        clear_pending_locked(&lib, Some(&owner_key));
        crate::smart::mark_owner_smart_synced_for_lib(&lib, Some(&owner_key), &settled)?;
        Ok((settled, "homeserver"))
    } else {
        let _ = &mut settled;
        Ok((settled, "node"))
    }
}

/// Settle owner `prefs.json` and smart collections for the captured owner session (no-op if the
/// session retired meanwhile, keeping pending changes locally if the homeserver is unreachable).
pub(crate) async fn settle_owner_if_signed_in_for(s: &NodeState, sync: &Arc<crate::sync::PubkySync>) {
    let _one = owner_lock().lock().await;
    if sync.is_retired() {
        return;
    }
    let bound = OwnerContext::for_sync(sync);
    let owner = Caller {
        role: Role::Owner,
        key: None,
    };
    let _ = settle_owner_for(s, &owner, &bound).await;
    crate::smart::retry_gone_feeds_for(s, Some(sync)).await;
}

/// Owner prefs copy from `Library` for [`crate::sync`], without a [`NodeState`].
pub(crate) fn load_owner_checked_lib(
    lib: &pm_library::Library,
    owner: Option<&str>,
) -> Result<Prefs, ApiError> {
    if let Some(o) = owner {
        switch_active_owner_storage_lib(lib, o)?;
    }
    let Some(raw) = lib.get_setting(OWNER_KEY)? else {
        return Ok(Prefs::default());
    };
    serde_json::from_str(&raw).map_err(|e| {
        ApiError::new(
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            format!("cannot read saved preferences: {e}"),
        )
    })
}

/// Record the owner's settled `prefs.json` in `Library` after [`crate::sync`] pushes smart edits.
pub(crate) fn store_owner_from_sync_lib(
    lib: &pm_library::Library,
    owner: Option<&str>,
    p: &Prefs,
) -> Result<(), ApiError> {
    if let Some(o) = owner {
        switch_active_owner_storage_lib(lib, o)?;
    }
    let raw = serde_json::to_string(p).expect("prefs serialize");
    lib.set_setting(OWNER_KEY, &raw)?;
    Ok(())
}

fn listener_pending_key(key: &str) -> String {
    format!("person.{}.prefs_pending", crate::sync::raw_key(key))
}

async fn has_listener_prefs_cap(b: &dyn crate::personal::PersonalHomeserver, key: &str) -> bool {
    b.connected(key)
        && tokio::time::timeout(HOMESERVER_FOR, b.may_prefs(key))
            .await
            .unwrap_or(true)
}

async fn save_listener_prefs(
    s: &NodeState,
    key: &str,
    prefs: &Prefs,
    pending: Option<&Value>,
    started: u64,
) -> Result<(), ApiError> {
    let roster = s.roster.lock().await;
    crate::personal::require_access(s, key, started)?;
    let lib = s.library.lock().expect("library poisoned");
    lib.set_setting(
        &storage_key_of(key),
        &serde_json::to_string(prefs).expect("prefs serialize"),
    )?;
    match pending {
        Some(v) => lib.set_setting(
            &listener_pending_key(key),
            &serde_json::to_string(v).expect("pending"),
        )?,
        None => {
            lib.delete_setting(&listener_pending_key(key))?;
        }
    }
    drop(lib);
    drop(roster);
    Ok(())
}

async fn settle_listener_prefs(
    s: &NodeState,
    c: &Caller,
    key: &str,
    patch_opt: Option<&Value>,
    started: u64,
) -> Result<(Prefs, &'static str), ApiError> {
    let raw_key = crate::sync::raw_key(key).to_string();
    crate::personal::require_access(s, &raw_key, started)?;
    let l = load_checked(s, c)?;
    let (local, mut unsaved) = {
        let lib = s.library.lock().expect("library poisoned");
        let u = lib
            .get_setting(&listener_pending_key(&raw_key))?
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
        (l, u)
    };
    if let Some(patch) = patch_opt {
        unsaved = Some(match unsaved {
            Some(mut cur) => {
                merge(&mut cur, patch);
                cur
            }
            None => patch.clone(),
        });
    }

    let b = crate::personal::backend(s);
    if !has_listener_prefs_cap(b.as_ref(), &raw_key).await || crate::personal::is_lost(s, &raw_key)? {
        if let Some(patch) = patch_opt {
            let mut p = local;
            let ch: PrefsUpdate = serde_json::from_value(patch.clone())
                .map_err(|e| ApiError::bad_request(format!("preferences: {e}")))?;
            apply(&mut p, ch)?;
            p.updated_at = now_ms().max(p.updated_at + 1);
            save_listener_prefs(s, &raw_key, &p, unsaved.as_ref(), started).await?;
            return Ok((p, "node"));
        }
        return Ok((local, "node"));
    }

    let rd = tokio::time::timeout(HOMESERVER_FOR, b.read(&raw_key, pm_pubky::homeserver::PREFS_PATH)).await;
    crate::personal::require_access(s, &raw_key, started)?;
    let remote: Option<Prefs> = match rd {
        Ok(Ok(None)) => None,
        Ok(Ok(Some(bytes))) => match serde_json::from_slice::<Prefs>(&bytes) {
            Ok(r) => Some(r),
            Err(e) => {
                tracing::warn!(person = %raw_key, "listener prefs.json unreadable; leaving untouched: {e}");
                if let Some(patch) = patch_opt {
                    let mut p = local;
                    let ch: PrefsUpdate = serde_json::from_value(patch.clone())
                        .map_err(|e| ApiError::bad_request(format!("preferences: {e}")))?;
                    apply(&mut p, ch)?;
                    p.updated_at = now_ms().max(p.updated_at + 1);
                    save_listener_prefs(s, &raw_key, &p, unsaved.as_ref(), started).await?;
                    return Ok((p, "node"));
                }
                return Ok((local, "node"));
            }
        },
        Ok(Err(crate::personal::PersonalError::Refused(m))) => {
            if let Some(patch) = patch_opt {
                let mut p = local.clone();
                let ch: PrefsUpdate = serde_json::from_value(patch.clone())
                    .map_err(|e| ApiError::bad_request(format!("preferences: {e}")))?;
                apply(&mut p, ch)?;
                p.updated_at = now_ms().max(p.updated_at + 1);
                save_listener_prefs(s, &raw_key, &p, unsaved.as_ref(), started).await?;
                crate::personal::mark_lost(s, &raw_key, &m, started).await?;
                return Ok((p, "node"));
            }
            crate::personal::mark_lost(s, &raw_key, &m, started).await?;
            return Ok((local, "node"));
        }
        _ => {
            if let Some(patch) = patch_opt {
                let mut p = local;
                let ch: PrefsUpdate = serde_json::from_value(patch.clone())
                    .map_err(|e| ApiError::bad_request(format!("preferences: {e}")))?;
                apply(&mut p, ch)?;
                p.updated_at = now_ms().max(p.updated_at + 1);
                save_listener_prefs(s, &raw_key, &p, unsaved.as_ref(), started).await?;
                return Ok((p, "node"));
            }
            return Ok((local, "node"));
        }
    };

    let theirs_newer = remote
        .as_ref()
        .is_some_and(|r| r != &local && r.updated_at >= local.updated_at);
    let to_push: Option<Prefs> = match (remote.as_ref(), unsaved.as_ref()) {
        (Some(r), Some(pending_patch)) if theirs_newer => {
            let mut p = r.clone();
            let ch: PrefsUpdate = serde_json::from_value(pending_patch.clone())
                .map_err(|e| ApiError::bad_request(format!("unsaved preferences: {e}")))?;
            apply(&mut p, ch)?;
            p.updated_at = now_ms().max(r.updated_at + 1);
            Some(p)
        }
        (Some(r), None) if theirs_newer => {
            save_listener_prefs(s, &raw_key, r, None, started).await?;
            return Ok((r.clone(), "homeserver"));
        }
        (r, _) => {
            let behind = unsaved.is_some() || r != Some(&local);
            if !behind && patch_opt.is_none() {
                None
            } else {
                let mut p = local.clone();
                if let Some(patch) = patch_opt {
                    let ch: PrefsUpdate = serde_json::from_value(patch.clone())
                        .map_err(|e| ApiError::bad_request(format!("preferences: {e}")))?;
                    apply(&mut p, ch)?;
                    p.updated_at = now_ms().max(p.updated_at + 1);
                } else if p.updated_at == 0 {
                    let rem_at = r.map(|x| x.updated_at).unwrap_or(0);
                    p.updated_at = now_ms().max(rem_at + 1);
                }
                // Preserve smart_collections managed on the homeserver by personal_smart.rs
                if let Some(smart) = r.and_then(|x| x.extra.get("smart_collections")) {
                    p.extra.insert("smart_collections".into(), smart.clone());
                }
                Some(p)
            }
        }
    };

    let Some(p) = to_push else {
        return Ok((local, "homeserver"));
    };
    save_listener_prefs(s, &raw_key, &p, unsaved.as_ref(), started).await?;
    let val = serde_json::to_value(&p)
        .map_err(|e| ApiError::new(axum::http::StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let wr = tokio::time::timeout(
        HOMESERVER_FOR,
        b.write(&raw_key, pm_pubky::homeserver::PREFS_PATH, &val),
    )
    .await;
    crate::personal::require_access(s, &raw_key, started)?;
    match wr {
        Ok(Ok(())) => {
            save_listener_prefs(s, &raw_key, &p, None, started).await?;
            Ok((p, "homeserver"))
        }
        Ok(Err(crate::personal::PersonalError::Refused(m))) => {
            crate::personal::mark_lost(s, &raw_key, &m, started).await?;
            Ok((p, "node"))
        }
        _ => Ok((p, "node")),
    }
}

/// `GET /v1/me/prefs`: the caller's preferences, each with the value that applies.
pub(crate) async fn get(
    State(s): State<Arc<NodeState>>,
    axum::Extension(c): axum::Extension<Caller>,
) -> ApiResult<PrefsView> {
    storage_key(&c)?;
    if matches!(c.role, Role::Owner | Role::App) {
        // A change is being saved: answer from the node's copy rather than wait for it
        let Ok(_one) = owner_lock().try_lock() else {
            let bound = OwnerContext::capture(&s);
            let (local, pending_none) = {
                let lib = s.library.lock().expect("library poisoned");
                bound.verify_locked(&s, &lib)?;
                (
                    load_owner_checked_lib(&lib, bound.owner.as_deref())?,
                    pending_locked_for(&lib, bound.owner.as_deref())?.is_none(),
                )
            };
            let saved_on = if bound.sync.is_some() && pending_none {
                "homeserver"
            } else {
                "node"
            };
            return Ok(Json(view(&s, &local, saved_on)));
        };
        let bound = OwnerContext::capture(&s);
        let (p, saved_on) = settle_owner_for(&s, &c, &bound).await?;
        return Ok(Json(view(&s, &p, saved_on)));
    }
    if let (Role::Listener, Some(key)) = (c.role, c.key.as_deref()) {
        let started = crate::personal::request_started(&s);
        let lock = crate::personal::person_lock(&s, key);
        let _one = lock.lock().await;
        let (p, saved_on) = settle_listener_prefs(&s, &c, key, None, started).await?;
        return Ok(Json(view(&s, &p, saved_on)));
    }
    Ok(Json(view(&s, &load_checked(&s, &c)?, "node")))
}

fn valid_id(x: &str) -> bool {
    !x.is_empty()
        && x.len() <= 32
        && x.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn apply_layout(slot: &mut Option<HomeLayout>, next: Option<Option<HomeLayout>>) -> Result<(), ApiError> {
    if let Some(l) = next {
        if let Some(l) = &l {
            crate::home::check_layout(l)?;
        }
        *slot = l;
    }
    Ok(())
}

/// Apply a change to `p` (refused as a whole when any part is invalid).
fn apply(p: &mut Prefs, u: PrefsUpdate) -> Result<(), ApiError> {
    if let Some(order) = u.play_order {
        p.play_order = order
            .as_deref()
            .map(crate::play_from::checked_order)
            .transpose()?;
    }
    apply_layout(&mut p.home_layout, u.home_layout)?;
    apply_layout(&mut p.discover_layout, u.discover_layout)?;
    if let Some(q) = u.quality {
        for (source, id) in q {
            if !valid_id(&source) {
                return Err(ApiError::bad_request(format!("{source} is not a source id")));
            }
            match id {
                Some(id) if valid_id(&id) => {
                    if !p.quality.contains_key(&source) && p.quality.len() >= MAX_QUALITY {
                        return Err(ApiError::bad_request(format!("at most {MAX_QUALITY} sources")));
                    }
                    p.quality.insert(source, id);
                }
                Some(id) => return Err(ApiError::bad_request(format!("{id} is not a quality id"))),
                None => {
                    p.quality.remove(&source);
                }
            }
        }
    }
    if let Some(a) = u.appearance {
        if let Some(c) = a.colour_from {
            if let Some(c) = &c {
                if !COLOUR_FROM.contains(&c.as_str()) {
                    return Err(ApiError::bad_request("colour_from is source or art"));
                }
            }
            p.appearance.colour_from = c;
        }
    }
    Ok(())
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// `PUT /v1/me/prefs {home_layout?, quality?: {<source>: <id> | null}, appearance?: {colour_from?}}`.
pub(crate) async fn put(
    State(s): State<Arc<NodeState>>,
    axum::Extension(c): axum::Extension<Caller>,
    Json(raw): Json<Value>,
) -> ApiResult<PrefsView> {
    storage_key(&c)?;
    let parse = |v: Value| -> Result<PrefsUpdate, ApiError> {
        serde_json::from_value(v).map_err(|e| ApiError::bad_request(format!("preferences: {e}")))
    };
    let u = parse(raw.clone())?;
    if !matches!(c.role, Role::Owner | Role::App) {
        if let (Role::Listener, Some(key)) = (c.role, c.key.as_deref()) {
            let started = crate::personal::request_started(&s);
            let lock = crate::personal::person_lock(&s, key);
            let _one = lock.lock().await;
            let (p, saved_on) = settle_listener_prefs(&s, &c, key, Some(&raw), started).await?;
            return Ok(Json(view(&s, &p, saved_on)));
        }
        let mut p = load_checked(&s, &c)?;
        apply(&mut p, u)?;
        p.updated_at = now_ms();
        store_local(&s, &c, &p)?;
        return Ok(Json(view(&s, &p, "node")));
    }
    let _one = owner_lock().lock().await;
    let bound = OwnerContext::capture(&s);
    // The change goes on top of the settled copy, so a change made on another node meanwhile isn't
    // written over; it is noted as unsaved until the homeserver has it (also before the node is
    // signed in with Pubky, so a newer copy found then doesn't replace it whole)
    let (mut p, settled_on) = settle_owner_for(&s, &c, &bound).await?;
    crate::test_hooks::pause(|| format!("prefs.put_before_store:{}", bound.owner.as_deref().unwrap_or("")))
        .await;
    apply(&mut p, u)?;
    p.updated_at = now_ms().max(p.updated_at + 1);
    {
        let lib = s.library.lock().expect("library poisoned");
        bound.verify_locked(&s, &lib)?;
        store_owner_from_sync_lib(&lib, bound.owner.as_deref(), &p)?;
        add_pending_locked(&lib, bound.owner.as_deref(), &raw)?;
    }
    let Some(ref sync) = bound.sync else {
        return Ok(Json(view(&s, &p, "node")));
    };
    let saved_on = if settled_on == "homeserver" && !sync.is_retired() && push(sync, &p).await {
        let lib = s.library.lock().expect("library poisoned");
        if bound.verify_locked(&s, &lib).is_ok() {
            clear_pending_locked(&lib, bound.owner.as_deref());
        }
        "homeserver"
    } else {
        "node"
    };
    Ok(Json(view(&s, &p, saved_on)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unsaved_changes_merge_into_one_change_and_go_on_top_of_a_newer_copy() {
        let mut all = serde_json::json!({});
        merge(&mut all, &serde_json::json!({"quality": {"tidal": "max"}}));
        merge(
            &mut all,
            &serde_json::json!({"quality": {"qobuz": "cd", "tidal": null}, "appearance": {"colour_from": "art"}}),
        );
        assert_eq!(
            all,
            serde_json::json!({"quality": {"tidal": null, "qobuz": "cd"}, "appearance": {"colour_from": "art"}})
        );
        // Another node's newer copy changed the layout; ours changed the quality: both stay
        let mut theirs = Prefs {
            home_layout: Some(HomeLayout {
                order: vec!["radio".into()],
                hidden: vec![],
            }),
            quality: [("tidal".to_string(), "high".to_string())].into(),
            ..Prefs::default()
        };
        let change: PrefsUpdate = serde_json::from_value(all).unwrap();
        apply(&mut theirs, change).unwrap();
        assert_eq!(theirs.home_layout.unwrap().order, ["radio"]);
        assert_eq!(theirs.quality.get("qobuz").map(String::as_str), Some("cd"));
        assert!(!theirs.quality.contains_key("tidal"));
        assert_eq!(theirs.appearance.colour_from.as_deref(), Some("art"));
    }

    #[test]
    fn a_full_quality_list_can_still_be_trimmed_and_changed() {
        let mut p = Prefs::default();
        assert_eq!(p.version, 1);
        for i in 0..MAX_QUALITY {
            p.quality.insert(format!("s{i}"), "max".into());
        }
        let more: PrefsUpdate =
            serde_json::from_value(serde_json::json!({"quality": {"new": "max"}})).unwrap();
        assert!(apply(&mut p.clone(), more).is_err(), "a 65th source");
        let change: PrefsUpdate =
            serde_json::from_value(serde_json::json!({"quality": {"s1": "cd", "s2": null}})).unwrap();
        apply(&mut p, change).unwrap();
        assert_eq!(p.quality["s1"], "cd");
        assert_eq!(p.quality.len(), MAX_QUALITY - 1);
        // Nothing is changed when one part is refused
        let mixed: PrefsUpdate = serde_json::from_value(
            serde_json::json!({"quality": {"s3": "cd"}, "appearance": {"colour_from": "x"}}),
        )
        .unwrap();
        let mut q = p.clone();
        assert!(apply(&mut q, mixed).is_err());
    }
}
