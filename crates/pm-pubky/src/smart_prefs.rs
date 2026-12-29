//! Shared `prefs.json` (`smart_collections`) storage and merge logic used by Phone Mode
//! (`pm-offline`) and the node (`pm-api`).
//!
//! Layout inside `/priv/pubky.music/prefs.json`:
//! - Top-level `"smart_collections"` object keyed by smart-collection id.
//! - Live entries deserialize as [`StoredSmart`] (with `updated_at` in Unix microseconds).
//! - Deleted entries are `{ "deleted_at": <micros> }`. A tombstone beats any copy that does not
//!   strictly post-date it (`deleted_at >= updated_at`), and stays in `prefs.json` while any copy
//!   could still exist on another device.
//! - Unknown entries from newer clients stay byte-for-byte in `extra`.
//! - Collections with `reach == "suggested"` stay strictly local to the device that created them
//!   and are never synced through `prefs.json`.

use crate::ids::now_micros;
use crate::smart_rules::Rules;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

/// One smart collection as stored inside `/priv/pubky.music/prefs.json` (`smart_collections.<id>`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StoredSmart {
    pub id: String,
    pub name: String,
    #[serde(flatten)]
    pub rules: Rules,
    #[serde(default)]
    pub updated_at: i64,
}

/// Owned local state for replicated smart collections.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
pub struct SmartState {
    #[serde(default)]
    pub items: BTreeMap<String, StoredSmart>,
    #[serde(default)]
    pub deleted: BTreeMap<String, i64>,
    #[serde(default)]
    pub extra: BTreeMap<String, Value>,
}

impl SmartState {
    /// Mutable view compatible with [`merge_smart_map`].
    pub fn as_mut(&mut self) -> SmartStoreMut<'_> {
        SmartStoreMut {
            items: &mut self.items,
            deleted: &mut self.deleted,
            extra: &mut self.extra,
        }
    }
}

/// Mutable view over a store's replicated smart collections, pending tombstones, and preserved
/// remote entries (tombstones and unrecognized future objects).
pub struct SmartStoreMut<'a> {
    pub items: &'a mut BTreeMap<String, StoredSmart>,
    pub deleted: &'a mut BTreeMap<String, i64>,
    pub extra: &'a mut BTreeMap<String, Value>,
}

/// Which local smart-collection ids should be applied onto remote `prefs["smart_collections"]`.
#[derive(Debug, Clone, Copy)]
pub enum SmartWriteScope<'a> {
    /// Apply only the listed pending collection/tombstone ids (plus preserved tombstones).
    Ids(&'a [String]),
    /// Apply every non-suggested item, every local tombstone, and preserved tombstones.
    All,
}

/// Next monotonic microsecond timestamp strictly greater than `prev`.
pub fn next_timestamp(prev: i64) -> i64 {
    now_micros().max(prev.saturating_add(1))
}

/// Tombstone timestamp stored for `id` in `extra` (if `extra[id]` is `{ "deleted_at": <i64> }`).
pub fn deleted_at_of(val: &Value) -> Option<i64> {
    val.get("deleted_at").and_then(Value::as_i64)
}

fn canonical_value(v: &Value) -> Value {
    match v {
        Value::Array(arr) => Value::Array(arr.iter().map(canonical_value).collect()),
        Value::Object(map) => {
            let sorted: BTreeMap<&String, Value> =
                map.iter().map(|(k, val)| (k, canonical_value(val))).collect();
            Value::Object(sorted.into_iter().map(|(k, val)| (k.clone(), val)).collect())
        }
        other => other.clone(),
    }
}

/// Deterministic order-independent tie-breaker when two differing live entries share `updated_at`.
fn smart_tie_key(s: &StoredSmart) -> String {
    serde_json::to_value(s)
        .map(|v| canonical_value(&v).to_string())
        .unwrap_or_default()
}

fn validate_prefs_smart_object(prefs: &Value) -> Result<Option<&Map<String, Value>>, String> {
    if !prefs.is_object() {
        return Err("prefs.json is not a JSON object".into());
    }
    match prefs.get("smart_collections") {
        None => Ok(None),
        Some(Value::Object(obj)) => Ok(Some(obj)),
        Some(_) => Err("prefs.json smart_collections is not a JSON object".into()),
    }
}

/// Merge remote `prefs["smart_collections"]` with local `items`, `deleted`, and `extra`.
///
/// Returns `(id, timestamp)` pairs that should be queued or written to `prefs.json` because our
/// local entry or local tombstone is newer than (or missing from) `prefs["smart_collections"]`.
/// Fails without modifying `local` if `prefs` or `prefs["smart_collections"]` is not a JSON
/// object.
pub fn merge_smart_map(local: SmartStoreMut<'_>, prefs: &Value) -> Result<Vec<(String, i64)>, String> {
    let empty = Map::new();
    let remote_obj = validate_prefs_smart_object(prefs)?.unwrap_or(&empty);
    Ok(merge_smart_object(local, remote_obj))
}

/// Merge a remote `smart_collections` map object with `local`.
pub fn merge_smart_object(local: SmartStoreMut<'_>, remote_obj: &Map<String, Value>) -> Vec<(String, i64)> {
    let mut next_smart: BTreeMap<String, StoredSmart> = BTreeMap::new();
    let mut next_extra: BTreeMap<String, Value> = BTreeMap::new();
    let mut deleted_remote: BTreeMap<String, i64> = BTreeMap::new();
    let mut rem_live_at: BTreeMap<String, i64> = BTreeMap::new();
    let mut to_queue: Vec<(String, i64)> = Vec::new();
    let mut push_queue = |id: &str, ts: i64| {
        if !to_queue.iter().any(|(qid, _)| qid == id) {
            to_queue.push((id.to_string(), ts));
        }
    };

    for (id, val) in remote_obj {
        if let Some(rem_del) = deleted_at_of(val) {
            let pend_del = local.deleted.get(id).copied();
            let ret_del = local.extra.get(id).and_then(|v| deleted_at_of(v).map(|t| (t, v)));
            let local_del = pend_del.into_iter().chain(ret_del.map(|(t, _)| t)).max();
            if let Some(loc) = local.items.get(id) {
                if loc.rules.reach != "suggested"
                    && loc.updated_at > rem_del
                    && !local_del.is_some_and(|d| d >= loc.updated_at)
                {
                    // A local edit or re-share strictly post-dates the remote tombstone.
                    next_smart.insert(id.clone(), loc.clone());
                    push_queue(id, loc.updated_at);
                    continue;
                }
            }
            // A tombstone with a deletion time beats any copy that does not post-date it
            // (`deleted_at >= updated_at`), and stays byte for byte in `extra`.
            deleted_remote.insert(id.clone(), rem_del);
            if local_del.is_some_and(|ld| ld > rem_del) {
                if let Some((et, ev)) = ret_del.filter(|(et, _)| pend_del.is_none_or(|pd| *et >= pd)) {
                    next_extra.insert(id.clone(), ev.clone());
                    push_queue(id, et);
                }
            } else {
                next_extra.insert(id.clone(), val.clone());
            }
            continue;
        }
        match serde_json::from_value::<StoredSmart>(val.clone()) {
            Ok(rem) => {
                if rem.rules.reach != "suggested" {
                    rem_live_at.insert(id.clone(), rem.updated_at);
                }
                if rem.rules.reach == "suggested"
                    || local
                        .items
                        .get(id)
                        .is_some_and(|loc| loc.rules.reach == "suggested")
                {
                    continue;
                }
                let pend_del = local.deleted.get(id).copied();
                let ret_del = local.extra.get(id).and_then(|v| deleted_at_of(v).map(|t| (t, v)));
                let eff_del = pend_del.into_iter().chain(ret_del.map(|(t, _)| t)).max();
                if let Some(del_at) = eff_del {
                    let local_reshared = local
                        .items
                        .get(id)
                        .is_some_and(|loc| loc.rules.reach != "suggested" && loc.updated_at > del_at);
                    if local_reshared {
                        // A local edit or re-share strictly post-dates our tombstone, so let the
                        // live comparison below decide between `loc` and `rem`.
                        local.deleted.remove(id);
                    } else if del_at >= rem.updated_at {
                        if pend_del != Some(del_at) {
                            if let Some((_, ev)) = ret_del {
                                next_extra.insert(id.clone(), ev.clone());
                            }
                        }
                        push_queue(id, del_at);
                        continue;
                    } else {
                        local.deleted.remove(id);
                    }
                }
                if let Some(loc) = local.items.get(id) {
                    if rem.updated_at > loc.updated_at {
                        next_smart.insert(id.clone(), rem);
                    } else if loc.updated_at > rem.updated_at {
                        push_queue(id, loc.updated_at);
                        next_smart.insert(id.clone(), loc.clone());
                    } else if rem == *loc {
                        next_smart.insert(id.clone(), loc.clone());
                    } else if smart_tie_key(&rem) >= smart_tie_key(loc) {
                        next_smart.insert(id.clone(), rem);
                    } else {
                        push_queue(id, loc.updated_at);
                        next_smart.insert(id.clone(), loc.clone());
                    }
                } else {
                    next_smart.insert(id.clone(), rem);
                }
            }
            Err(_) => {
                next_extra.insert(id.clone(), val.clone());
            }
        }
    }

    for (id, loc) in local.items.iter() {
        if loc.rules.reach == "suggested" {
            // Suggested collections stay local to this device and are never queued to prefs.json.
            next_smart.insert(id.clone(), loc.clone());
            continue;
        }
        if next_smart.contains_key(id) || next_extra.contains_key(id) || deleted_remote.contains_key(id) {
            continue;
        }
        // Missing remotely: ours stays and is queued again.
        next_smart.insert(id.clone(), loc.clone());
        push_queue(id, loc.updated_at);
    }

    // Preserve retained tombstones from `extra` when a stale remote snapshot omitted them or held
    // an older tombstone/live copy, and queue them so they are rewritten to prefs.json.
    for (id, val) in local.extra.iter() {
        let Some(extra_del) = deleted_at_of(val) else {
            continue;
        };
        if next_smart
            .get(id)
            .is_some_and(|loc| loc.rules.reach != "suggested" && loc.updated_at > extra_del)
        {
            continue;
        }
        if rem_live_at.get(id).is_some_and(|&ra| ra > extra_del) {
            continue;
        }
        if deleted_remote.get(id).is_some_and(|&rd| rd >= extra_del) {
            continue;
        }
        if local.deleted.get(id).is_some_and(|&pd| pd > extra_del) {
            continue;
        }
        next_extra.insert(id.clone(), val.clone());
        push_queue(id, extra_del);
    }

    // Retire local pending deletions once remote holds a tombstone >= our local deletion.
    local
        .deleted
        .retain(|id, del_at| deleted_remote.get(id).is_none_or(|rem_del| *del_at > *rem_del));
    for (id, &del_at) in local.deleted.iter() {
        push_queue(id, del_at);
    }

    *local.items = next_smart;
    *local.extra = next_extra;
    to_queue
}

/// Apply local smart-collection updates, pending deletions, and known tombstones onto a remote
/// `smart_collections` object, returning `true` if `obj` changed.
pub fn apply_smart_to_object(
    items: &BTreeMap<String, StoredSmart>,
    deleted: &BTreeMap<String, i64>,
    extra: &BTreeMap<String, Value>,
    obj: &mut Map<String, Value>,
    scope: SmartWriteScope<'_>,
) -> bool {
    let before = obj.clone();
    let owned_all: Vec<String>;
    let keys: &[String] = match scope {
        SmartWriteScope::Ids(ids) => ids,
        SmartWriteScope::All => {
            owned_all = items
                .iter()
                .filter(|(_, sm)| sm.rules.reach != "suggested")
                .map(|(id, _)| id.clone())
                .chain(deleted.keys().cloned())
                .collect();
            &owned_all
        }
    };

    for id in keys {
        apply_one_id(id, items, deleted, obj);
    }

    // Tombstones kept in `extra` must survive even if another rewrite dropped them, beating any
    // copy that does not strictly post-date `deleted_at`.
    for (id, val) in extra {
        if let Some(extra_del) = deleted_at_of(val) {
            if items
                .get(id)
                .is_some_and(|sm| sm.rules.reach != "suggested" && sm.updated_at > extra_del)
            {
                continue;
            }
            if deleted.get(id).is_some_and(|&del_at| del_at > extra_del) {
                continue;
            }
            let rem_del = obj.get(id).and_then(deleted_at_of);
            let rem_at = rem_del
                .or_else(|| {
                    obj.get(id)
                        .and_then(|v| v.get("updated_at"))
                        .and_then(Value::as_i64)
                })
                .unwrap_or(0);
            let beat_remote = match rem_del {
                Some(rd) => extra_del > rd,
                None => !obj.contains_key(id) || extra_del >= rem_at,
            };
            if beat_remote {
                obj.insert(id.clone(), val.clone());
            }
        } else if matches!(scope, SmartWriteScope::All) && !obj.contains_key(id) {
            // Preserve unknown future entries when rewriting a full snapshot from local state.
            obj.insert(id.clone(), val.clone());
        }
    }

    *obj != before
}

fn apply_one_id(
    id: &str,
    items: &BTreeMap<String, StoredSmart>,
    deleted: &BTreeMap<String, i64>,
    obj: &mut Map<String, Value>,
) {
    let rem_del = obj.get(id).and_then(deleted_at_of);
    let rem_at = rem_del
        .or_else(|| {
            obj.get(id)
                .and_then(|v| v.get("updated_at"))
                .and_then(Value::as_i64)
        })
        .unwrap_or(0);
    if let Some(sm) = items.get(id).filter(|sm| sm.rules.reach != "suggested") {
        let should_write = match rem_del {
            Some(d) => sm.updated_at > d,
            None => match obj.get(id) {
                None => true,
                Some(_) if sm.updated_at > rem_at => true,
                Some(raw) if sm.updated_at == rem_at => serde_json::from_value::<StoredSmart>(raw.clone())
                    .ok()
                    .is_some_and(|rem| rem != *sm && smart_tie_key(sm) > smart_tie_key(&rem)),
                Some(_) => false,
            },
        };
        if should_write {
            if let Ok(v) = serde_json::to_value(sm) {
                obj.insert(id.to_string(), v);
            }
        }
    } else if let Some(&del_at) = deleted.get(id) {
        let should_write = match rem_del {
            Some(rd) => del_at > rd,
            None => !obj.contains_key(id) || del_at >= rem_at,
        };
        if should_write {
            obj.insert(id.to_string(), json!({ "deleted_at": del_at }));
        }
    }
}

/// Update `prefs["smart_collections"]` and bump `prefs["updated_at"]`, preserving every other
/// field on `prefs`. Returns `(updated_at_ms, changed)` where `changed` indicates either the map
/// changed or `smart_collections` was added. Returns `Err` without mutating `prefs` when `prefs`
/// or `prefs["smart_collections"]` is present and not a JSON object.
pub fn prepare_prefs_for_smart_write(
    items: &BTreeMap<String, StoredSmart>,
    deleted: &BTreeMap<String, i64>,
    extra: &BTreeMap<String, Value>,
    prefs: &mut Value,
    scope: SmartWriteScope<'_>,
    now_ms: u64,
) -> Result<(u64, bool), String> {
    let existing = validate_prefs_smart_object(prefs)?;
    let had_obj = existing.is_some();
    let mut obj = existing.cloned().unwrap_or_default();
    let changed = apply_smart_to_object(items, deleted, extra, &mut obj, scope) || !had_obj;
    let at = (prefs["updated_at"].as_u64().unwrap_or(0) + 1).max(now_ms);
    prefs["smart_collections"] = Value::Object(obj);
    prefs["updated_at"] = json!(at);
    Ok((at, changed))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn smart(id: &str, name: &str, reach: &str, updated_at: i64) -> StoredSmart {
        let rules: Rules = serde_json::from_value(json!({
            "reach": reach,
            "tags": ["dub"],
        }))
        .unwrap();
        StoredSmart {
            id: id.into(),
            name: name.into(),
            rules,
            updated_at,
        }
    }

    #[test]
    fn merge_keeps_newest_per_collection_and_queues_missing_or_newer_local() {
        let mut st = SmartState::default();
        st.items.insert("a".into(), smart("a", "Local Newer", "all", 200));
        st.items.insert("b".into(), smart("b", "Local Older", "all", 100));
        st.items.insert("c".into(), smart("c", "Only Local", "all", 300));
        st.items
            .insert("sug".into(), smart("sug", "Suggested", "suggested", 400));

        let prefs = json!({
            "version": 1,
            "smart_collections": {
                "a": smart("a", "Remote Older", "all", 150),
                "b": smart("b", "Remote Newer", "all", 250),
                "d": smart("d", "Only Remote", "me", 180),
                "future": { "future": true, "v": 2 }
            }
        });

        let queued = merge_smart_map(st.as_mut(), &prefs).unwrap();
        assert_eq!(st.items["a"].name, "Local Newer");
        assert_eq!(st.items["b"].name, "Remote Newer");
        assert_eq!(st.items["c"].name, "Only Local");
        assert_eq!(st.items["d"].name, "Only Remote");
        assert_eq!(st.items["sug"].rules.reach, "suggested");
        assert_eq!(st.extra["future"]["v"], 2);
        assert_eq!(
            queued.into_iter().collect::<BTreeMap<_, _>>(),
            BTreeMap::from([("a".into(), 200), ("c".into(), 300)])
        );
    }

    #[test]
    fn tombstones_beat_equal_or_older_and_yield_to_post_dating_edits() {
        let mut st = SmartState::default();
        st.items.insert("t1".into(), smart("t1", "Stale", "all", 100));
        st.items.insert("t2".into(), smart("t2", "SameTime", "all", 200));
        st.items
            .insert("t3".into(), smart("t3", "ResharedLater", "all", 350));
        st.deleted.insert("d_local".into(), 500);

        let prefs = json!({
            "smart_collections": {
                "t1": { "deleted_at": 150 },
                "t2": { "deleted_at": 200 },
                "t3": { "deleted_at": 300 },
                "d_local": smart("d_local", "OlderRemote", "all", 400),
            }
        });

        let queued = merge_smart_map(st.as_mut(), &prefs).unwrap();
        assert!(!st.items.contains_key("t1"), "deleted_at > updated_at wins");
        assert!(
            !st.items.contains_key("t2"),
            "deleted_at == updated_at beats copy"
        );
        assert_eq!(st.items["t3"].name, "ResharedLater");
        assert!(!st.items.contains_key("d_local"));
        assert_eq!(st.extra["t1"]["deleted_at"], 150);
        assert_eq!(st.extra["t2"]["deleted_at"], 200);
        assert!(!st.extra.contains_key("t3"));
        assert_eq!(
            queued.into_iter().collect::<BTreeMap<_, _>>(),
            BTreeMap::from([("t3".into(), 350), ("d_local".into(), 500)])
        );
    }

    #[test]
    fn prepare_write_preserves_other_prefs_fields_and_tombstones_across_rewrites() {
        let mut st = SmartState::default();
        st.items.insert("s1".into(), smart("s1", "One", "all", 500));
        st.items
            .insert("sug".into(), smart("sug", "LocalOnly", "suggested", 600));
        st.deleted.insert("s2".into(), 700);
        st.extra.insert("old_gone".into(), json!({ "deleted_at": 400 }));
        st.extra.insert("fut".into(), json!({ "future": 1 }));

        // Even when remote `smart_collections` was dropped/incomplete, `All` preserves tombstones
        // and unknown entries alongside live items without dropping unrelated prefs fields.
        let mut prefs = json!({
            "version": 1,
            "updated_at": 1000,
            "home_layout": { "order": ["recent"], "hidden": [] }
        });
        let (at, changed) = prepare_prefs_for_smart_write(
            &st.items,
            &st.deleted,
            &st.extra,
            &mut prefs,
            SmartWriteScope::All,
            900,
        )
        .unwrap();
        assert!(changed);
        assert_eq!(at, 1001);
        assert_eq!(prefs["home_layout"]["order"][0], "recent");
        let sc = prefs["smart_collections"].as_object().unwrap();
        assert_eq!(sc["s1"]["name"], "One");
        assert!(!sc.contains_key("sug"));
        assert_eq!(sc["s2"]["deleted_at"], 700);
        assert_eq!(sc["old_gone"]["deleted_at"], 400);
        assert_eq!(sc["fut"]["future"], 1);
    }

    #[test]
    fn suggested_local_keeps_remote_tombstone_and_supersedes_when_reshared() {
        let mut st = SmartState::default();
        st.items
            .insert("x".into(), smart("x", "LocalSug", "suggested", 200));
        let prefs = json!({
            "smart_collections": {
                "x": { "deleted_at": 200 }
            }
        });
        let queued = merge_smart_map(st.as_mut(), &prefs).unwrap();
        assert!(queued.is_empty());
        assert_eq!(st.items["x"].rules.reach, "suggested");
        assert_eq!(st.extra["x"]["deleted_at"], 200);

        // User switches back to "all" with a post-dating timestamp: overwrites tombstone.
        let new_at = next_timestamp(200);
        assert!(new_at > 200);
        st.items.get_mut("x").unwrap().rules.reach = "all".into();
        st.items.get_mut("x").unwrap().updated_at = new_at;
        let mut prefs_out = prefs.clone();
        prepare_prefs_for_smart_write(
            &st.items,
            &st.deleted,
            &st.extra,
            &mut prefs_out,
            SmartWriteScope::Ids(&["x".into()]),
            1,
        )
        .unwrap();
        assert!(prefs_out["smart_collections"]["x"].get("deleted_at").is_none());
        assert_eq!(prefs_out["smart_collections"]["x"]["reach"], "all");
    }

    #[test]
    fn apply_keeps_equal_timestamp_remote_entry_verbatim() {
        let raw_remote = json!({
            "id": "p1",
            "name": "Phone Dub",
            "reach": "me",
            "tags": ["dub"],
            "match": "any",
            "updated_at": 4_000_000
        });
        let mut st = SmartState::default();
        let mut prefs = json!({
            "version": 1,
            "updated_at": 5_000,
            "smart_collections": { "p1": raw_remote.clone() }
        });
        let queued = merge_smart_map(st.as_mut(), &prefs).unwrap();
        assert!(queued.is_empty());

        let (_, changed) = prepare_prefs_for_smart_write(
            &st.items,
            &st.deleted,
            &st.extra,
            &mut prefs,
            SmartWriteScope::All,
            6_000,
        )
        .unwrap();
        assert!(!changed);
        assert_eq!(prefs["smart_collections"]["p1"], raw_remote);
    }

    #[test]
    fn merge_to_write_to_merge_keeps_retired_tombstone_against_stale_live_and_omitted_prefs() {
        let mut st = SmartState::default();
        st.items.insert("x".into(), smart("x", "Gone Soon", "all", 100));
        st.items.insert("y".into(), smart("y", "Keep", "all", 100));
        st.deleted.insert("x".into(), 500);
        st.items.remove("x");

        let mut prefs = json!({
            "version": 1,
            "updated_at": 1000,
            "smart_collections": {
                "x": smart("x", "Gone Soon", "all", 100),
                "y": smart("y", "Keep", "all", 100)
            }
        });

        let to_q = merge_smart_map(st.as_mut(), &prefs).unwrap();
        assert_eq!(to_q, vec![("x".into(), 500)]);
        assert!(!st.items.contains_key("x"));
        prepare_prefs_for_smart_write(
            &st.items,
            &st.deleted,
            &st.extra,
            &mut prefs,
            SmartWriteScope::Ids(&["x".into()]),
            1100,
        )
        .unwrap();
        // Sync finishes: retires `st.deleted["x"]` into `st.extra["x"]`.
        let after_sync = merge_smart_map(st.as_mut(), &prefs).unwrap();
        assert!(after_sync.is_empty());
        assert!(st.deleted.is_empty());
        assert_eq!(st.extra["x"]["deleted_at"], 500);

        // Case A: another device writes a stale snapshot restoring live `x` (updated_at 200 < 500).
        let stale_live = json!({
            "version": 1,
            "updated_at": 1200,
            "smart_collections": {
                "x": smart("x", "Resurrected", "all", 200),
                "y": smart("y", "Keep", "all", 100)
            }
        });
        let q_live = merge_smart_map(st.as_mut(), &stale_live).unwrap();
        assert!(
            !st.items.contains_key("x"),
            "retired tombstone must beat stale live entry"
        );
        assert_eq!(st.extra.get("x").and_then(deleted_at_of), Some(500));
        assert_eq!(q_live, vec![("x".into(), 500)]);

        // Case B: a restored prefs.json omits `x` entirely.
        let stale_omitted = json!({
            "version": 1,
            "updated_at": 1300,
            "smart_collections": {
                "y": smart("y", "Keep", "all", 100)
            }
        });
        let q_omit = merge_smart_map(st.as_mut(), &stale_omitted).unwrap();
        assert_eq!(
            st.extra.get("x").and_then(deleted_at_of),
            Some(500),
            "retired tombstone must survive omitted remote entry"
        );
        assert_eq!(q_omit, vec![("x".into(), 500)]);
    }

    #[test]
    fn merge_write_merge_keeps_local_reshare_over_retained_tombstone_and_stale_remote() {
        // Retained deletion mark at 500, local re-share at 600, stale remote live copy at 200.
        let mut st = SmartState::default();
        st.extra.insert("x".into(), json!({ "deleted_at": 500 }));
        st.items.insert("x".into(), smart("x", "Reshared", "me", 600));

        let mut stale_prefs = json!({
            "version": 1,
            "updated_at": 1000,
            "smart_collections": {
                "x": smart("x", "Stale Old", "all", 200)
            }
        });

        let to_q = merge_smart_map(st.as_mut(), &stale_prefs).unwrap();
        assert_eq!(
            st.items.get("x").map(|it| (it.name.as_str(), it.updated_at)),
            Some(("Reshared", 600)),
            "local re-share post-dating retained tombstone must survive stale remote live entry"
        );
        assert!(
            !st.extra.contains_key("x"),
            "superseded tombstone must be cleared from extra: {:?}",
            st.extra
        );
        assert_eq!(to_q, vec![("x".into(), 600)]);

        let (_, changed) = prepare_prefs_for_smart_write(
            &st.items,
            &st.deleted,
            &st.extra,
            &mut stale_prefs,
            SmartWriteScope::Ids(&["x".into()]),
            1100,
        )
        .unwrap();
        assert!(changed);
        assert_eq!(stale_prefs["smart_collections"]["x"]["name"], "Reshared");
        assert_eq!(stale_prefs["smart_collections"]["x"]["updated_at"], 600);
        assert!(stale_prefs["smart_collections"]["x"].get("deleted_at").is_none());

        let post_write_q = merge_smart_map(st.as_mut(), &stale_prefs).unwrap();
        assert!(post_write_q.is_empty(), "{post_write_q:?}");
        assert_eq!(st.items.get("x").map(|it| it.updated_at), Some(600));
        assert!(!st.extra.contains_key("x"));

        // Also ensure a remote entry strictly newer than local re-share (700 > 600 > 500) still wins.
        let newer_remote = json!({
            "version": 1,
            "updated_at": 1200,
            "smart_collections": {
                "x": smart("x", "Newer Remote", "all", 700)
            }
        });
        st.extra.insert("x".into(), json!({ "deleted_at": 500 }));
        let q_newer = merge_smart_map(st.as_mut(), &newer_remote).unwrap();
        assert!(q_newer.is_empty(), "{q_newer:?}");
        assert_eq!(st.items.get("x").map(|it| it.name.as_str()), Some("Newer Remote"));
        assert!(!st.extra.contains_key("x"));
    }

    #[test]
    fn differing_equal_timestamp_entries_converge_deterministically() {
        let a_item = smart("z", "Alpha", "all", 500);
        let b_item = smart("z", "Beta", "all", 500);

        let mut dev_a = SmartState::default();
        dev_a.items.insert("z".into(), a_item.clone());
        let mut dev_b = SmartState::default();
        dev_b.items.insert("z".into(), b_item.clone());

        let mut prefs_from_b = json!({
            "version": 1,
            "updated_at": 1000,
            "smart_collections": { "z": b_item.clone() }
        });
        let q_a = merge_smart_map(dev_a.as_mut(), &prefs_from_b).unwrap();
        if !q_a.is_empty() {
            prepare_prefs_for_smart_write(
                &dev_a.items,
                &dev_a.deleted,
                &dev_a.extra,
                &mut prefs_from_b,
                SmartWriteScope::All,
                1100,
            )
            .unwrap();
        }

        let mut prefs_from_a = json!({
            "version": 1,
            "updated_at": 1000,
            "smart_collections": { "z": a_item }
        });
        let q_b = merge_smart_map(dev_b.as_mut(), &prefs_from_a).unwrap();
        if !q_b.is_empty() {
            prepare_prefs_for_smart_write(
                &dev_b.items,
                &dev_b.deleted,
                &dev_b.extra,
                &mut prefs_from_a,
                SmartWriteScope::All,
                1100,
            )
            .unwrap();
        }

        // Now both merge the resulting prefs and must agree on the exact same collection.
        let _ = merge_smart_map(dev_a.as_mut(), &prefs_from_b).unwrap();
        let _ = merge_smart_map(dev_b.as_mut(), &prefs_from_a).unwrap();
        let _ = merge_smart_map(dev_a.as_mut(), &prefs_from_a).unwrap();
        let _ = merge_smart_map(dev_b.as_mut(), &prefs_from_b).unwrap();
        assert_eq!(
            dev_a.items["z"], dev_b.items["z"],
            "equal-timestamp differing entries must converge on both devices"
        );
        assert_eq!(
            prefs_from_a["smart_collections"]["z"], prefs_from_b["smart_collections"]["z"],
            "written prefs.json must converge to the same winner"
        );
    }

    #[test]
    fn non_object_prefs_or_smart_collections_are_rejected_without_overwriting() {
        let mut st = SmartState::default();
        st.items.insert("s1".into(), smart("s1", "Mine", "me", 100));

        for mut bad in [
            json!([]),
            json!("future"),
            json!({ "version": 2, "smart_collections": [] }),
            json!({ "version": 2, "smart_collections": "v2" }),
            json!({ "version": 2, "smart_collections": null }),
        ] {
            let orig = bad.clone();
            assert!(merge_smart_map(st.as_mut(), &bad).is_err(), "{orig}");
            assert!(
                prepare_prefs_for_smart_write(
                    &st.items,
                    &st.deleted,
                    &st.extra,
                    &mut bad,
                    SmartWriteScope::All,
                    200
                )
                .is_err(),
                "{orig}"
            );
            assert_eq!(bad, orig, "must not mutate bad prefs: {orig}");
        }
        assert_eq!(st.items["s1"].name, "Mine");
    }
}
