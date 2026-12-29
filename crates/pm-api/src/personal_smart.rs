//! A listener's own smart collections stored in `/priv/pubky.music/prefs.json`
//! (`smart_collections`), sharing [`pm_pubky::smart_prefs`] with Phone Mode and the owner.
//!
//! Kept locally per listener at `person.<z32>.smart` (removed automatically when the person is
//! forgotten in People). Listeners never publish `MusicFeed` posts to the owner's homeserver, and
//! `reach: "suggested"` collections remain strictly local to this copy.

use crate::accounts::PERSON_PREFIX;
use crate::personal::{
    backend, is_lost, mark_lost, needs_connect, person_lock, request_started, require_access, PersonalError,
    PersonalHomeserver,
};
use crate::smart::{check, SaveSmart, SmartPlaylist};
use crate::state::NodeState;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_pubky::homeserver::PREFS_PATH;
use pm_pubky::smart_prefs::{
    deleted_at_of, merge_smart_map, next_timestamp, prepare_prefs_for_smart_write, SmartStoreMut,
    SmartWriteScope, StoredSmart,
};
use pm_pubky::smart_rules::{norm_url, normalize_rules};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::Duration;

const REQUEST_TIME: Duration = Duration::from_secs(8);

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
struct Copy {
    #[serde(default)]
    items: BTreeMap<String, StoredSmart>,
    #[serde(default)]
    deleted: BTreeMap<String, i64>,
    #[serde(default)]
    extra: BTreeMap<String, Value>,
    #[serde(default)]
    pending: BTreeSet<String>,
    #[serde(default)]
    needs_full: bool,
    #[serde(default)]
    unread: bool,
}

fn copy_key(key: &str) -> String {
    format!("{PERSON_PREFIX}{}.smart", key.trim_start_matches("pubky"))
}

fn load(s: &NodeState, key: &str) -> Result<Copy, ApiError> {
    let lib = s.library.lock().expect("library poisoned");
    let Some(raw) = lib.get_setting(&copy_key(key))? else {
        return Ok(Copy::default());
    };
    serde_json::from_str(&raw).map_err(|e| {
        crate::ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("cannot read saved smart collections: {e}"),
        )
    })
}

fn save(s: &NodeState, key: &str, c: &Copy, started: u64) -> Result<(), crate::ApiError> {
    require_access(s, key, started)?;
    let raw = serde_json::to_string(c).expect("smart collections serialize");
    let lib = s.library.lock().expect("library poisoned");
    let sk = copy_key(key);
    if lib.get_setting(&sk)?.as_deref() == Some(raw.as_str()) {
        return Ok(());
    }
    lib.set_setting(&sk, &raw)?;
    Ok(())
}

use crate::ApiError;

pub(crate) fn pending(s: &NodeState, key: &str) -> Result<usize, ApiError> {
    let c = load(s, key)?;
    Ok(if c.needs_full && c.pending.is_empty() {
        1
    } else {
        c.pending.len()
    })
}

pub(crate) fn behind(s: &NodeState, key: &str) -> Result<bool, ApiError> {
    Ok(load(s, key)?.unread)
}

fn to_smart_playlist(s: &StoredSmart) -> SmartPlaylist {
    SmartPlaylist {
        id: s.id.clone(),
        name: s.name.clone(),
        rules: s.rules.clone(),
        feed: None,
    }
}

fn sorted_items(c: &Copy) -> Vec<SmartPlaylist> {
    let mut out: Vec<SmartPlaylist> = c.items.values().map(to_smart_playlist).collect();
    out.sort_by_key(|a| a.name.to_lowercase());
    out
}

async fn has_prefs_cap(b: &dyn PersonalHomeserver, key: &str) -> bool {
    b.connected(key)
        && tokio::time::timeout(REQUEST_TIME, b.may_prefs(key))
            .await
            .unwrap_or(true)
}

fn has_remote_entries(c: &Copy) -> bool {
    c.items.values().any(|it| it.rules.reach != "suggested") || !c.deleted.is_empty() || !c.extra.is_empty()
}

struct SyncState {
    lost: bool,
}

async fn sync_prefs(
    s: &NodeState,
    key: &str,
    started: u64,
    b: &dyn PersonalHomeserver,
    c: &mut Copy,
) -> Result<SyncState, ApiError> {
    require_access(s, key, started)?;
    let read_res = tokio::time::timeout(REQUEST_TIME, b.read(key, PREFS_PATH)).await;
    require_access(s, key, started)?;

    let remote_val: Option<Value> = match read_res {
        Ok(Ok(None)) => {
            if c.unread {
                c.unread = false;
            }
            if has_remote_entries(c) && c.pending.is_empty() && !c.needs_full {
                c.needs_full = true;
            }
            save(s, key, c, started)?;
            None
        }
        Ok(Ok(Some(bytes))) => {
            let Ok(val) = serde_json::from_slice::<Value>(&bytes) else {
                tracing::warn!(person = %key, "listener prefs.json is unreadable JSON; leaving it untouched");
                c.unread = true;
                save(s, key, c, started)?;
                return Ok(SyncState { lost: false });
            };
            if !val.is_object() {
                tracing::warn!(person = %key, "listener prefs.json is not a JSON object; leaving it untouched");
                c.unread = true;
                save(s, key, c, started)?;
                return Ok(SyncState { lost: false });
            }
            let before = c.clone();
            let to_queue = match merge_smart_map(
                SmartStoreMut {
                    items: &mut c.items,
                    deleted: &mut c.deleted,
                    extra: &mut c.extra,
                },
                &val,
            ) {
                Ok(q) => q,
                Err(e) => {
                    tracing::warn!(person = %key, error = %e, "listener prefs.json smart_collections unreadable; leaving it untouched");
                    c.unread = true;
                    save(s, key, c, started)?;
                    return Ok(SyncState { lost: false });
                }
            };
            for (qid, _) in &to_queue {
                c.pending.insert(qid.clone());
            }
            c.unread = false;
            if *c != before {
                save(s, key, c, started)?;
            }
            Some(val)
        }
        Ok(Err(PersonalError::Refused(m))) => {
            mark_lost(s, key, &m, started).await?;
            return Ok(SyncState { lost: true });
        }
        Ok(Err(PersonalError::Rejected(m))) => {
            tracing::warn!(person = %key, error = %m, "reading listener prefs.json rejected");
            c.unread = true;
            save(s, key, c, started)?;
            return Ok(SyncState { lost: false });
        }
        Ok(Err(PersonalError::NoGrant | PersonalError::Unreachable(_))) | Err(_) => {
            c.unread = true;
            save(s, key, c, started)?;
            return Ok(SyncState { lost: false });
        }
    };

    if c.pending.is_empty() && !c.needs_full {
        return Ok(SyncState { lost: false });
    }
    if remote_val.is_none() && !has_remote_entries(c) {
        c.pending.clear();
        c.needs_full = false;
        save(s, key, c, started)?;
        return Ok(SyncState { lost: false });
    }

    let mut next_prefs = remote_val.unwrap_or_else(|| json!({ "version": 1 }));
    let ids: Vec<String> = c.pending.iter().cloned().collect();
    let scope = if c.needs_full || ids.is_empty() {
        SmartWriteScope::All
    } else {
        SmartWriteScope::Ids(&ids)
    };
    let now_ms = (pm_pubky::ids::now_micros() / 1000) as u64;
    if let Err(e) =
        prepare_prefs_for_smart_write(&c.items, &c.deleted, &c.extra, &mut next_prefs, scope, now_ms)
    {
        tracing::warn!(person = %key, error = %e, "cannot prepare listener prefs.json without overwriting unreadable data");
        c.unread = true;
        save(s, key, c, started)?;
        return Ok(SyncState { lost: false });
    }

    let write_res = tokio::time::timeout(REQUEST_TIME, b.write(key, PREFS_PATH, &next_prefs)).await;
    require_access(s, key, started)?;
    match write_res {
        Ok(Ok(())) => {
            let remaining = merge_smart_map(
                SmartStoreMut {
                    items: &mut c.items,
                    deleted: &mut c.deleted,
                    extra: &mut c.extra,
                },
                &next_prefs,
            )
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
            c.pending = remaining.into_iter().map(|(id, _)| id).collect();
            c.needs_full = false;
            c.unread = false;
            save(s, key, c, started)?;
        }
        Ok(Err(PersonalError::Refused(m))) => {
            mark_lost(s, key, &m, started).await?;
            return Ok(SyncState { lost: true });
        }
        Ok(Err(PersonalError::Rejected(_) | PersonalError::NoGrant | PersonalError::Unreachable(_)))
        | Err(_) => {
            c.unread = true;
            save(s, key, c, started)?;
        }
    }

    Ok(SyncState { lost: false })
}

async fn ensure_connected(
    s: &NodeState,
    key: &str,
    started: u64,
    b: &dyn PersonalHomeserver,
) -> Result<Option<Response>, ApiError> {
    require_access(s, key, started)?;
    if !has_prefs_cap(b, key).await {
        return Ok(Some(needs_connect(false)));
    }
    if is_lost(s, key)? {
        return Ok(Some(needs_connect(true)));
    }
    Ok(None)
}

/// `GET /v1/smart` for a listener: answers from local cache when disconnected or missing
/// `PREFS_CAPABILITY` without popping Ring unexpectedly; second value marks an existing grant that
/// lacks `prefs.json` capability so the page can offer to connect smart collections.
pub(crate) async fn list(s: &Arc<NodeState>, key: &str) -> Result<(Vec<SmartPlaylist>, bool), ApiError> {
    let started = request_started(s);
    let b = backend(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    require_access(s, key, started)?;
    let mut c = load(s, key)?;
    let connected = b.connected(key);
    let may_prefs = has_prefs_cap(b.as_ref(), key).await;
    let lost = is_lost(s, key)?;
    if connected && may_prefs && !lost {
        let st = sync_prefs(s, key, started, b.as_ref(), &mut c).await?;
        let needs_hint = st.lost;
        return Ok((sorted_items(&c), needs_hint));
    }
    Ok((sorted_items(&c), connected && (!may_prefs || lost)))
}

/// `GET /v1/smart/{id}` for a listener: asks Ring (`409 needs_connect`) when no grant or missing
/// `PREFS_CAPABILITY`.
pub(crate) async fn get(s: &Arc<NodeState>, key: &str, id: &str) -> Result<Response, ApiError> {
    let sp = match load_for_eval(s, key, id).await? {
        Ok(sp) => sp,
        Err(resp) => return Ok(resp),
    };
    Ok(Json(sp).into_response())
}

/// Load a listener's smart collection for `/tracks` or `/play` (asks Ring on missing capability).
pub(crate) async fn load_for_eval(
    s: &Arc<NodeState>,
    key: &str,
    id: &str,
) -> Result<Result<SmartPlaylist, Response>, ApiError> {
    let started = request_started(s);
    let b = backend(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    if let Some(resp) = ensure_connected(s, key, started, b.as_ref()).await? {
        return Ok(Err(resp));
    }
    let mut c = load(s, key)?;
    let st = sync_prefs(s, key, started, b.as_ref(), &mut c).await?;
    if st.lost {
        return Ok(Err(needs_connect(true)));
    }
    let sp = c
        .items
        .get(id)
        .map(to_smart_playlist)
        .ok_or_else(|| ApiError::not_found("no such smart playlist"))?;
    Ok(Ok(sp))
}

/// Load a listener's smart collection for `/suggestions` / `/suggestions/dismiss`.
pub(crate) async fn load_for_suggestions(
    s: &Arc<NodeState>,
    key: &str,
    id: &str,
) -> Result<SmartPlaylist, ApiError> {
    let started = request_started(s);
    let b = backend(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    require_access(s, key, started)?;
    let mut c = load(s, key)?;
    if has_prefs_cap(b.as_ref(), key).await && !is_lost(s, key)? {
        let _ = sync_prefs(s, key, started, b.as_ref(), &mut c).await?;
    }
    c.items
        .get(id)
        .map(to_smart_playlist)
        .ok_or_else(|| ApiError::not_found("no such smart playlist"))
}

pub(crate) async fn create(s: &Arc<NodeState>, key: &str, b_save: SaveSmart) -> Result<Response, ApiError> {
    check(&b_save.rules)?;
    let name: String = b_save.name.trim().chars().take(100).collect();
    if name.is_empty() {
        return Err(ApiError::bad_request("Give it a name"));
    }
    let started = request_started(s);
    let b = backend(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    if let Some(resp) = ensure_connected(s, key, started, b.as_ref()).await? {
        return Ok(resp);
    }
    let mut c = load(s, key)?;
    let id = crate::tidal::random_urlsafe(9);
    let at = next_timestamp(0);
    let item = StoredSmart {
        id: id.clone(),
        name,
        rules: b_save.rules,
        updated_at: at,
    };
    let synced_kind = item.rules.reach != "suggested";
    c.items.insert(id.clone(), item.clone());
    if synced_kind {
        c.deleted.remove(&id);
        c.pending.insert(id.clone());
    }
    save(s, key, &c, started)?;
    if synced_kind {
        let st = sync_prefs(s, key, started, b.as_ref(), &mut c).await?;
        if st.lost {
            return Ok(needs_connect(true));
        }
    }
    let out = c
        .items
        .get(&id)
        .map(to_smart_playlist)
        .unwrap_or_else(|| to_smart_playlist(&item));
    Ok(Json(out).into_response())
}

pub(crate) async fn update(
    s: &Arc<NodeState>,
    key: &str,
    id: &str,
    b_save: SaveSmart,
) -> Result<Response, ApiError> {
    check(&b_save.rules)?;
    let name: String = b_save.name.trim().chars().take(100).collect();
    if name.is_empty() {
        return Err(ApiError::bad_request("Give it a name"));
    }
    let started = request_started(s);
    let b = backend(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    if let Some(resp) = ensure_connected(s, key, started, b.as_ref()).await? {
        return Ok(resp);
    }
    let mut c = load(s, key)?;
    let st = sync_prefs(s, key, started, b.as_ref(), &mut c).await?;
    if st.lost {
        return Ok(needs_connect(true));
    }
    let prev = c
        .items
        .get(id)
        .cloned()
        .ok_or_else(|| ApiError::not_found("no such smart playlist"))?;
    let extra_del = c.extra.get(id).and_then(deleted_at_of).unwrap_or(0);
    let prev_del = c.deleted.get(id).copied().unwrap_or(0);
    let new_at = next_timestamp(prev.updated_at.max(extra_del).max(prev_del));
    let item = StoredSmart {
        id: id.to_string(),
        name,
        rules: b_save.rules,
        updated_at: new_at,
    };
    let prev_suggested = prev.rules.reach == "suggested";
    let now_suggested = item.rules.reach == "suggested";
    c.items.insert(id.to_string(), item.clone());
    let mut needs_push = false;
    if now_suggested {
        if !prev_suggested {
            c.deleted.insert(id.to_string(), new_at);
            c.pending.insert(id.to_string());
            needs_push = true;
        }
    } else {
        c.deleted.remove(id);
        c.pending.insert(id.to_string());
        needs_push = true;
    }
    save(s, key, &c, started)?;
    if needs_push {
        let st = sync_prefs(s, key, started, b.as_ref(), &mut c).await?;
        if st.lost {
            return Ok(needs_connect(true));
        }
    }
    let out = c
        .items
        .get(id)
        .map(to_smart_playlist)
        .unwrap_or_else(|| to_smart_playlist(&item));
    Ok(Json(out).into_response())
}

pub(crate) async fn delete(s: &Arc<NodeState>, key: &str, id: &str) -> Result<Response, ApiError> {
    let started = request_started(s);
    let b = backend(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    if let Some(resp) = ensure_connected(s, key, started, b.as_ref()).await? {
        return Ok(resp);
    }
    let mut c = load(s, key)?;
    let st = sync_prefs(s, key, started, b.as_ref(), &mut c).await?;
    if st.lost {
        return Ok(needs_connect(true));
    }
    let prev = c
        .items
        .remove(id)
        .ok_or_else(|| ApiError::not_found("no such smart playlist"))?;
    let mut needs_push = false;
    if prev.rules.reach != "suggested" {
        let del_at = next_timestamp(prev.updated_at);
        c.deleted.insert(id.to_string(), del_at);
        c.pending.insert(id.to_string());
        needs_push = true;
    }
    save(s, key, &c, started)?;
    if needs_push {
        let st = sync_prefs(s, key, started, b.as_ref(), &mut c).await?;
        if st.lost {
            return Ok(needs_connect(true));
        }
    }
    Ok(Json(json!({ "deleted": id })).into_response())
}

pub(crate) async fn pin(
    s: &Arc<NodeState>,
    key: &str,
    id: &str,
    uri_raw: &str,
) -> Result<Response, ApiError> {
    let uri = uri_raw.trim();
    if uri.is_empty() {
        return Err(ApiError::bad_request("uri is required"));
    }
    let started = request_started(s);
    let b = backend(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    if let Some(resp) = ensure_connected(s, key, started, b.as_ref()).await? {
        return Ok(resp);
    }
    let mut c = load(s, key)?;
    let st = sync_prefs(s, key, started, b.as_ref(), &mut c).await?;
    if st.lost {
        return Ok(needs_connect(true));
    }
    let mut item = c
        .items
        .get(id)
        .cloned()
        .ok_or_else(|| ApiError::not_found("no such smart playlist"))?;
    let pk = norm_url(uri);
    if !item.rules.pinned.iter().any(|u| norm_url(u) == pk) {
        item.rules.pinned.push(uri.to_string());
    }
    item.rules = normalize_rules(item.rules).map_err(ApiError::bad_request)?;
    item.updated_at = next_timestamp(item.updated_at);
    let synced_kind = item.rules.reach != "suggested";
    c.items.insert(id.to_string(), item.clone());
    if synced_kind {
        c.pending.insert(id.to_string());
    }
    save(s, key, &c, started)?;
    if synced_kind {
        let st = sync_prefs(s, key, started, b.as_ref(), &mut c).await?;
        if st.lost {
            return Ok(needs_connect(true));
        }
    }
    let out = c
        .items
        .get(id)
        .map(to_smart_playlist)
        .unwrap_or_else(|| to_smart_playlist(&item));
    Ok(Json(out).into_response())
}
