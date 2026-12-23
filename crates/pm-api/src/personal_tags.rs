//! A listener's own music tags on their own homeserver (`/pub/social/v1/tags/`), mirroring
//! [`crate::personal_collections`] and [`crate::personal`] so listeners can tag, rename, merge,
//! and remove their own tags without touching the owner's tags or homeserver.

use crate::accounts::PERSON_PREFIX;
use crate::personal::{
    backend, is_lost, mark_lost, needs_connect, person_lock, request_started, require_access, PersonalError,
};
use crate::state::NodeState;
use crate::tags::{make_tag, make_tag_url, normal_label};
use crate::types::*;
use crate::{ApiError, ApiResult};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_model::MusicUri;
use pm_pubky::v1;
use pubky_social_specs::traits::HasIdPath;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::Arc;
use std::time::{Duration, Instant};

const CALLS_PER_REQUEST: usize = 32;
const REQUEST_TIME: Duration = Duration::from_secs(8);

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Copy {
    #[serde(default)]
    items: Vec<PersonalTag>,
    #[serde(default)]
    pending_deletes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersonalTag {
    id: String,
    uri: String,
    label: String,
    created_at: i64,
    #[serde(default)]
    pending: bool,
}

fn copy_key(key: &str) -> String {
    format!("{PERSON_PREFIX}{}.tags", key.trim_start_matches("pubky"))
}

fn load(s: &NodeState, key: &str) -> Result<Copy, ApiError> {
    let lib = s.library.lock().expect("library poisoned");
    let Some(json) = lib.get_setting(&copy_key(key))? else {
        return Ok(Copy::default());
    };
    serde_json::from_str(&json).map_err(|e| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("cannot read saved tags: {e}"),
        )
    })
}

fn save_guarded(
    s: &NodeState,
    key: &str,
    c: &Copy,
    started: u64,
    _roster: &tokio::sync::MutexGuard<'_, ()>,
) -> Result<(), ApiError> {
    require_access(s, key, started)?;
    let lib = s.library.lock().expect("library poisoned");
    lib.set_setting(&copy_key(key), &serde_json::to_string(c).expect("tags serialize"))?;
    Ok(())
}

async fn save(s: &NodeState, key: &str, c: &Copy, started: u64) -> Result<(), ApiError> {
    let roster = s.roster.lock().await;
    save_guarded(s, key, c, started, &roster)
}

pub(crate) fn pending(s: &NodeState, key: &str) -> Result<usize, ApiError> {
    let c = load(s, key)?;
    Ok(c.items.iter().filter(|t| t.pending).count() + c.pending_deletes.len())
}

pub(crate) fn behind(s: &NodeState, key: &str) -> Result<bool, ApiError> {
    is_lost(s, key)
}

fn tag_entries(c: &Copy, filter_uri: Option<&str>) -> Vec<TagEntry> {
    c.items
        .iter()
        .filter(|t| filter_uri.is_none_or(|u| t.uri == u))
        .map(|t| TagEntry {
            uri: t.uri.clone(),
            label: t.label.clone(),
            created_at: t.created_at,
            synced: !t.pending,
            pending: false,
        })
        .collect()
}

/// Read a listener's locally mirrored tags without touching the homeserver.
pub(crate) fn cached_entries(s: &NodeState, key: &str) -> Vec<TagEntry> {
    load(s, key).map(|c| tag_entries(&c, None)).unwrap_or_default()
}

/// Pull and push a listener's tags with their homeserver (bounded per request), then return their
/// full copy and homeserver state.
async fn sync_copy(s: &NodeState, key: &str, started: u64) -> Result<(Copy, PersonalState), ApiError> {
    let b = backend(s);
    let mut c = load(s, key)?;
    let connected = b.connected(key);
    let mut lost = is_lost(s, key)?;
    let mut stale = false;

    if connected && !lost {
        let dead = Instant::now() + REQUEST_TIME;
        let mut left = CALLS_PER_REQUEST;

        // 1. Flush pending deletes
        let dels = std::mem::take(&mut c.pending_deletes);
        let mut keep_dels = Vec::new();
        for id in dels {
            if left == 0 || Instant::now() >= dead {
                keep_dels.push(id);
                stale = true;
                continue;
            }
            left -= 1;
            let path = format!("{}{}.json", v1::tags_dir(), id);
            match b.remove(key, &path).await {
                Ok(()) | Err(PersonalError::Rejected(_)) => {}
                Err(PersonalError::Refused(m)) => {
                    lost = true;
                    mark_lost(s, key, &m, started).await?;
                    keep_dels.push(id);
                }
                Err(_) => {
                    keep_dels.push(id);
                    stale = true;
                }
            }
        }
        c.pending_deletes = keep_dels;

        // 2. Flush pending writes
        for it in &mut c.items {
            if !it.pending || lost {
                continue;
            }
            if left == 0 || Instant::now() >= dead {
                stale = true;
                break;
            }
            left -= 1;
            let Ok((tag, id, path)) = v1::music_tag(&it.uri, &it.label, it.created_at) else {
                it.pending = false;
                continue;
            };
            if id != it.id {
                continue;
            }
            let val = serde_json::to_value(&tag).expect("tag serializes");
            match b.write(key, &path, &val).await {
                Ok(()) => it.pending = false,
                Err(PersonalError::Refused(m)) => {
                    lost = true;
                    mark_lost(s, key, &m, started).await?;
                }
                Err(PersonalError::Rejected(_)) => it.pending = false,
                Err(_) => {
                    stale = true;
                    break;
                }
            }
        }

        // 3. List & pull new remote tags
        if !lost && !stale && left > 0 && Instant::now() < dead {
            let expected = c.items.iter().any(|t| !t.pending);
            left -= 1;
            match b.list(key, &v1::tags_dir(), expected).await {
                Ok(paths) => {
                    let remote_ids: HashSet<String> = paths
                        .iter()
                        .filter_map(|p| v1::tag_id_of(p).map(str::to_string))
                        .collect();
                    let local_ids: HashSet<String> = c.items.iter().map(|t| t.id.clone()).collect();
                    let del_ids: HashSet<String> = c.pending_deletes.iter().cloned().collect();
                    if !(expected && paths.is_empty()) {
                        c.items.retain(|t| t.pending || remote_ids.contains(&t.id));
                    }
                    for path in paths {
                        let Some(id) = v1::tag_id_of(&path) else {
                            continue;
                        };
                        if local_ids.contains(id) || del_ids.contains(id) {
                            continue;
                        }
                        if left == 0 || Instant::now() >= dead {
                            stale = true;
                            break;
                        }
                        left -= 1;
                        match b.read(key, &path).await {
                            Ok(Some(bytes)) => {
                                if let Some((tid, t)) = v1::node_tag_from(&path, &bytes) {
                                    c.items.push(PersonalTag {
                                        id: tid,
                                        uri: t.uri,
                                        label: t.label,
                                        created_at: t.created_at,
                                        pending: false,
                                    });
                                }
                            }
                            Ok(None) => {}
                            Err(PersonalError::Refused(m)) => {
                                lost = true;
                                mark_lost(s, key, &m, started).await?;
                                break;
                            }
                            Err(_) => {
                                stale = true;
                                break;
                            }
                        }
                    }
                }
                Err(PersonalError::Refused(m)) => {
                    lost = true;
                    mark_lost(s, key, &m, started).await?;
                }
                Err(_) => stale = true,
            }
        }
        save(s, key, &c, started).await?;
    }

    let pend = c.items.iter().filter(|t| t.pending).count() + c.pending_deletes.len();
    let hs = PersonalState {
        connected,
        lost: connected && lost,
        pending: pend,
        stale,
    };
    Ok((c, hs))
}

pub(crate) async fn all_tags(s: &Arc<NodeState>, key: &str) -> Result<Vec<TagEntry>, ApiError> {
    let started = request_started(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    require_access(s, key, started)?;
    let (c, _) = sync_copy(s, key, started).await?;
    Ok(tag_entries(&c, None))
}

pub(crate) async fn list(s: &Arc<NodeState>, key: &str, filter_uri: Option<&str>) -> ApiResult<Tags> {
    let started = request_started(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    require_access(s, key, started)?;
    let (c, hs) = sync_copy(s, key, started).await?;
    Ok(Json(Tags {
        uri: filter_uri.map(str::to_string),
        tags: tag_entries(&c, filter_uri),
        needs_match: false,
        homeserver: Some(hs),
    }))
}

pub(crate) async fn put(s: &Arc<NodeState>, key: &str, url: &str, label: &str) -> Result<Response, ApiError> {
    let started = request_started(s);
    let b = backend(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    require_access(s, key, started)?;
    if !b.connected(key) {
        return Ok(needs_connect(false));
    }
    let mut c = load(s, key)?;
    if is_lost(s, key)? {
        return Ok(needs_connect(true));
    }
    let (tag, id) = make_tag_url(url, label)?;
    let path = pubky_social_specs::PubkySocialTag::create_path(&id);
    if c.items.iter().any(|t| t.id == id && !t.pending) {
        return Ok(Json(TagChanged {
            uri: tag.uri,
            label: tag.label,
            tagged: true,
        })
        .into_response());
    }
    let val = serde_json::to_value(&tag).expect("tag serializes");
    require_access(s, key, started)?;
    let pend = match b.write(key, &path, &val).await {
        Ok(()) => false,
        Err(PersonalError::NoGrant) => return Ok(needs_connect(false)),
        Err(PersonalError::Refused(m)) => {
            mark_lost(s, key, &m, started).await?;
            return Ok(needs_connect(true));
        }
        Err(PersonalError::Rejected(m)) => {
            return Err(ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, m));
        }
        Err(_) => true,
    };
    c.pending_deletes.retain(|d| d != &id);
    c.items.retain(|t| t.id != id);
    c.items.push(PersonalTag {
        id,
        uri: tag.uri.clone(),
        label: tag.label.clone(),
        created_at: tag.created_at,
        pending: pend,
    });
    save(s, key, &c, started).await?;
    Ok(Json(TagChanged {
        uri: tag.uri,
        label: tag.label,
        tagged: true,
    })
    .into_response())
}

pub(crate) async fn delete(
    s: &Arc<NodeState>,
    key: &str,
    target_uri: Option<&str>,
    label: &str,
) -> Result<Response, ApiError> {
    let label = normal_label(label)?;
    let started = request_started(s);
    let b = backend(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    require_access(s, key, started)?;
    let mut c = load(s, key)?;
    let connected = b.connected(key);
    let matches: Vec<PersonalTag> = c
        .items
        .iter()
        .filter(|t| t.label == label && target_uri.is_none_or(|u| t.uri == u))
        .cloned()
        .collect();
    if matches.is_empty() {
        return Ok(Json(TagChanged {
            uri: target_uri.unwrap_or_default().to_string(),
            label,
            tagged: false,
        })
        .into_response());
    }
    let lost = is_lost(s, key)?;
    if connected && lost {
        return Ok(needs_connect(true));
    }
    let dead = Instant::now() + REQUEST_TIME;
    let mut left = CALLS_PER_REQUEST;
    for m in &matches {
        let path = pubky_social_specs::PubkySocialTag::create_path(&m.id);
        let mut queue_del = !connected;
        if connected && !queue_del {
            if left == 0 || Instant::now() >= dead {
                queue_del = true;
            } else {
                left -= 1;
                match b.remove(key, &path).await {
                    Ok(()) | Err(PersonalError::Rejected(_)) => {}
                    Err(PersonalError::NoGrant) => return Ok(needs_connect(false)),
                    Err(PersonalError::Refused(msg)) => {
                        mark_lost(s, key, &msg, started).await?;
                        return Ok(needs_connect(true));
                    }
                    Err(_) => queue_del = true,
                }
            }
        }
        c.items.retain(|t| t.id != m.id);
        if queue_del && !c.pending_deletes.contains(&m.id) {
            c.pending_deletes.push(m.id.clone());
        }
    }
    save(s, key, &c, started).await?;
    Ok(Json(TagChanged {
        uri: target_uri.unwrap_or_default().to_string(),
        label,
        tagged: false,
    })
    .into_response())
}

pub(crate) async fn bulk(
    s: &Arc<NodeState>,
    key: &str,
    tracks: Vec<pm_model::Track>,
    label: &str,
) -> Result<Response, ApiError> {
    let label = normal_label(label)?;
    let started = request_started(s);
    let b = backend(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    require_access(s, key, started)?;
    if !b.connected(key) {
        return Ok(needs_connect(false));
    }
    let mut c = load(s, key)?;
    if is_lost(s, key)? {
        return Ok(needs_connect(true));
    }
    let mut existing: HashSet<String> = c.items.iter().map(|t| t.id.clone()).collect();
    let mut out = BulkTagged {
        label: label.clone(),
        ..Default::default()
    };
    let mut seen_uris: HashSet<String> = HashSet::new();
    let dead = Instant::now() + REQUEST_TIME;
    let mut left = CALLS_PER_REQUEST;
    let mut timed_out = false;
    for t in tracks {
        let Some(uri) = t.publishable_uri() else {
            out.skipped_no_identity += 1;
            continue;
        };
        let (tag, id) = make_tag(uri, &label)?;
        if !seen_uris.insert(tag.uri.clone()) {
            continue;
        }
        if existing.contains(&id) {
            out.already += 1;
            continue;
        }
        let path = pubky_social_specs::PubkySocialTag::create_path(&id);
        let val = serde_json::to_value(&tag).expect("tag serializes");
        let pend = if timed_out || left == 0 || Instant::now() >= dead {
            timed_out = true;
            true
        } else {
            left -= 1;
            match b.write(key, &path, &val).await {
                Ok(()) => false,
                Err(PersonalError::Refused(m)) => {
                    mark_lost(s, key, &m, started).await?;
                    return Ok(needs_connect(true));
                }
                Err(PersonalError::NoGrant) => return Ok(needs_connect(false)),
                Err(PersonalError::Rejected(_)) => continue,
                Err(_) => true,
            }
        };
        existing.insert(id.clone());
        c.pending_deletes.retain(|d| d != &id);
        c.items.push(PersonalTag {
            id,
            uri: tag.uri,
            label: tag.label,
            created_at: tag.created_at,
            pending: pend,
        });
        out.tagged += 1;
    }
    save(s, key, &c, started).await?;
    Ok(Json(out).into_response())
}

/// Rename or merge tags on a listener's homeserver: writes ALL new `to` tags to the homeserver
/// first and stops leaving the old tags untouched if any write fails.
pub(crate) async fn rename_or_merge(
    s: &Arc<NodeState>,
    key: &str,
    sources: &[String],
    to: &str,
) -> Result<Response, ApiError> {
    let to_label = normal_label(to)?;
    let from_set: HashSet<String> = sources
        .iter()
        .map(|x| x.trim().trim_start_matches('#').to_lowercase())
        .filter(|x| !x.is_empty())
        .collect();
    if from_set.is_empty() {
        return Err(ApiError::bad_request("at least one source tag is required"));
    }
    let started = request_started(s);
    let b = backend(s);
    let lock = person_lock(s, key);
    let _one = lock.lock().await;
    require_access(s, key, started)?;
    if !b.connected(key) {
        return Ok(needs_connect(false));
    }
    let mut c = load(s, key)?;
    if is_lost(s, key)? {
        return Ok(needs_connect(true));
    }
    let old_items: Vec<PersonalTag> = c
        .items
        .iter()
        .filter(|t| from_set.contains(&t.label) && t.label != to_label)
        .cloned()
        .collect();
    if old_items.is_empty() {
        return Ok(Json(TagEditReport {
            to: to_label,
            updated: 0,
            added: 0,
            removed: 0,
        })
        .into_response());
    }
    let mut need_uris: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    let mut existing_to: HashSet<String> = c
        .items
        .iter()
        .filter(|t| t.label == to_label)
        .map(|t| t.uri.clone())
        .collect();
    for t in &old_items {
        if !existing_to.contains(&t.uri) && seen.insert(t.uri.clone()) {
            need_uris.push(t.uri.clone());
        }
    }

    // 1. Write new tags to the listener's homeserver FIRST; abort without deleting old ones on any failure or budget expiry.
    let dead = Instant::now() + REQUEST_TIME;
    let mut left = CALLS_PER_REQUEST;
    let mut added = 0usize;
    for uri in &need_uris {
        if left == 0 || Instant::now() >= dead {
            save(s, key, &c, started).await?;
            return Err(ApiError::new(
                StatusCode::GATEWAY_TIMEOUT,
                "homeserver took too long while writing new tags; old tags were kept",
            ));
        }
        left -= 1;
        let valid_url = MusicUri::parse(uri)
            .map(|u| u.to_url())
            .ok()
            .or_else(|| pm_pubky::schemas::post_uri(uri))
            .ok_or_else(|| ApiError::bad_request(format!("{uri}: unsupported tag target")))?;
        let (tag, id) = make_tag_url(&valid_url, &to_label)?;
        let path = pubky_social_specs::PubkySocialTag::create_path(&id);
        let val = serde_json::to_value(&tag).expect("tag serializes");
        match b.write(key, &path, &val).await {
            Ok(()) => {
                c.pending_deletes.retain(|d| d != &id);
                c.items.retain(|t| t.id != id);
                c.items.push(PersonalTag {
                    id,
                    uri: tag.uri.clone(),
                    label: tag.label.clone(),
                    created_at: tag.created_at,
                    pending: false,
                });
                existing_to.insert(tag.uri);
                added += 1;
            }
            Err(PersonalError::NoGrant) => {
                save(s, key, &c, started).await?;
                return Ok(needs_connect(false));
            }
            Err(PersonalError::Refused(m)) => {
                save(s, key, &c, started).await?;
                mark_lost(s, key, &m, started).await?;
                return Ok(needs_connect(true));
            }
            Err(PersonalError::Rejected(m)) => {
                save(s, key, &c, started).await?;
                return Err(ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, m));
            }
            Err(PersonalError::Unreachable(m)) => {
                save(s, key, &c, started).await?;
                return Err(ApiError::new(StatusCode::BAD_GATEWAY, m));
            }
        }
    }

    // 2. Only after ALL new writes succeed, delete the old tags (queueing any beyond request budget).
    let mut removed = 0usize;
    let mut lost_msg: Option<String> = None;
    for old in &old_items {
        let path = pubky_social_specs::PubkySocialTag::create_path(&old.id);
        let mut queue_del = false;
        if lost_msg.is_some() || left == 0 || Instant::now() >= dead {
            queue_del = true;
        } else {
            left -= 1;
            match b.remove(key, &path).await {
                Ok(()) | Err(PersonalError::Rejected(_)) => {}
                Err(PersonalError::Refused(m)) => {
                    lost_msg = Some(m);
                    queue_del = true;
                }
                Err(_) => queue_del = true,
            }
        }
        c.items.retain(|t| t.id != old.id);
        if queue_del && !c.pending_deletes.contains(&old.id) {
            c.pending_deletes.push(old.id.clone());
        }
        removed += 1;
    }
    save(s, key, &c, started).await?;
    if let Some(m) = lost_msg {
        mark_lost(s, key, &m, started).await?;
    }
    Ok(Json(TagEditReport {
        to: to_label,
        updated: old_items.len(),
        added,
        removed,
    })
    .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::personal::{PersonalError, PersonalHomeserver};
    use axum::body::Body;
    use axum::http::Request;
    use http_body_util::BodyExt;
    use std::collections::BTreeMap;
    use std::sync::Mutex;
    use tower::ServiceExt;

    #[derive(Default)]
    struct MockTagHomeserver {
        files: Mutex<BTreeMap<String, Vec<u8>>>,
        fail_write_after: Mutex<Option<usize>>,
    }

    impl MockTagHomeserver {
        fn keys_under(&self, prefix: &str) -> Vec<String> {
            self.files
                .lock()
                .unwrap()
                .keys()
                .filter(|k| k.starts_with(prefix))
                .cloned()
                .collect()
        }
    }

    #[async_trait::async_trait]
    impl PersonalHomeserver for MockTagHomeserver {
        fn connected(&self, _key: &str) -> bool {
            true
        }
        async fn disconnect(&self, _key: &str) -> Result<(), String> {
            Ok(())
        }
        async fn bookmarks(
            &self,
            _key: &str,
            known: &[(String, i64)],
        ) -> Result<Vec<(String, i64)>, PersonalError> {
            Ok(known.to_vec())
        }
        async fn put_bookmark(&self, _key: &str, _uri: &str, _at: i64) -> Result<(), PersonalError> {
            Ok(())
        }
        async fn delete_bookmark(&self, _key: &str, _uri: &str) -> Result<(), PersonalError> {
            Ok(())
        }
        async fn list(&self, key: &str, dir: &str, _expected: bool) -> Result<Vec<String>, PersonalError> {
            let prefix = format!("{key}:{dir}");
            Ok(self
                .files
                .lock()
                .unwrap()
                .keys()
                .filter(|k| k.starts_with(&prefix))
                .map(|k| k[key.len() + 1..].to_string())
                .collect())
        }
        async fn read(&self, key: &str, path: &str) -> Result<Option<Vec<u8>>, PersonalError> {
            Ok(self.files.lock().unwrap().get(&format!("{key}:{path}")).cloned())
        }
        async fn write(&self, key: &str, path: &str, body: &serde_json::Value) -> Result<(), PersonalError> {
            {
                let mut left = self.fail_write_after.lock().unwrap();
                if let Some(n) = *left {
                    if n == 0 {
                        return Err(PersonalError::Unreachable("injected write failure".into()));
                    }
                    *left = Some(n - 1);
                }
            }
            self.files
                .lock()
                .unwrap()
                .insert(format!("{key}:{path}"), serde_json::to_vec(body).unwrap());
            Ok(())
        }
        async fn remove(&self, key: &str, path: &str) -> Result<(), PersonalError> {
            self.files.lock().unwrap().remove(&format!("{key}:{path}"));
            Ok(())
        }
    }

    async fn call_as(
        app: &axum::Router,
        method: &str,
        uri: &str,
        token: Option<&str>,
        body: Option<serde_json::Value>,
    ) -> (StatusCode, serde_json::Value) {
        let mut req = Request::builder().method(method).uri(uri);
        if let Some(t) = token {
            req = req.header("authorization", format!("Bearer {t}"));
        }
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
    async fn listener_tags_stay_on_own_homeserver_and_rename_writes_before_delete() {
        let dir = tempfile::tempdir().unwrap();
        let listener_key = "b".repeat(52);
        let nexus = axum::Router::new().route(
            "/nexus/v0/stream/resources/by_ids",
            axum::routing::post(|| async {
                Json(serde_json::json!([{
                    "resource": {"id": "r1", "uri": "https://musicbrainz.org/isrc/USBBB1111111"},
                    "tags": [
                        {"label": "friend-tag", "taggers": ["a".repeat(52)], "taggers_count": 1, "relationship": true},
                        {"label": "stranger-tag", "taggers": ["c".repeat(52)], "taggers_count": 1, "relationship": false}
                    ]
                }]))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, nexus).await.unwrap() });
        let pubky = pm_pubky::config::PmPubkyConfig {
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s = crate::tests::state_with(dir.path(), Some("owner-secret"), pubky).await;
        s.set_contact("test@example.org").unwrap();
        s.library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people": [
                    {"key": listener_key, "access": "music", "music_enabled": true, "added_at": 1}
                ]})
                .to_string(),
            )
            .unwrap();
        let store = Arc::new(MockTagHomeserver::default());
        s.set_personal_homeserver(store.clone());
        let l_tok = crate::accounts::mint(&s, &listener_key).unwrap();

        let (t1, t2) = {
            let lib = s.library.lock().unwrap();
            let mut tr1 = crate::tests::untagged_track(dir.path().join("1.flac"), "First", "Art");
            tr1.canonical = Some((
                pm_model::MusicUri::Isrc {
                    isrc: pm_model::Isrc::parse("USBBB1111111").unwrap(),
                },
                pm_model::Confidence::TaggedIsrc,
            ));
            tr1.genres = vec!["Ambient".into()];
            let mut tr2 = crate::tests::untagged_track(dir.path().join("2.flac"), "Second", "Art");
            tr2.canonical = Some((
                pm_model::MusicUri::Isrc {
                    isrc: pm_model::Isrc::parse("USBBB2222222").unwrap(),
                },
                pm_model::Confidence::TaggedIsrc,
            ));
            let t1 = lib.upsert_track(&tr1).unwrap().0;
            let t2 = lib.upsert_track(&tr2).unwrap().0;
            (t1, t2)
        };

        let app = crate::router(s.clone());
        // Owner puts a tag on t1: invisible to listener, and listener's tags never touch owner's DB.
        let (st, _) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some("owner-secret"),
            Some(serde_json::json!({"track_id": t1, "label": "owner-only"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);

        // Listener tags t1 and t2.
        let (st, _) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&l_tok),
            Some(serde_json::json!({"track_id": t1, "label": "late-night"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let (st, _) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&l_tok),
            Some(serde_json::json!({"track_id": t2, "label": "late-night"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let (st, _) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&l_tok),
            Some(serde_json::json!({"track_id": t2, "label": "deep"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);

        let paths = store.keys_under(&format!("{listener_key}:/pub/social/v1/tags/"));
        assert_eq!(paths.len(), 3, "wrote 3 tag objects on listener's homeserver");

        // Owner still has ONLY "owner-only".
        {
            let lib = s.library.lock().unwrap();
            let owner_tags: Vec<String> = lib
                .list_tags(None)
                .unwrap()
                .into_iter()
                .map(|r| r.label)
                .collect();
            assert_eq!(owner_tags, vec!["owner-only"]);
        }

        // Suggestions for t1 as listener: mine ("deep"), following ("friend-tag", not "stranger-tag"), genre ("ambient").
        let (st, sug) = call_as(
            &app,
            "GET",
            &format!("/v1/tags/suggestions?track_id={t1}"),
            Some(&l_tok),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{sug}");
        assert_eq!(sug["mine"][0]["label"], "deep");
        assert_eq!(sug["following"][0]["label"], "friend-tag");
        assert_eq!(sug["following"].as_array().unwrap().len(), 1);
        assert_eq!(sug["genres"][0]["label"], "ambient");

        // Rename fails on the 2nd homeserver write: MUST leave ALL old tags untouched on homeserver & node!
        *store.fail_write_after.lock().unwrap() = Some(1);
        let (st, _) = call_as(
            &app,
            "POST",
            "/v1/tags/rename",
            Some(&l_tok),
            Some(serde_json::json!({"from": "late-night", "to": "afterhours"})),
        )
        .await;
        assert_eq!(st, StatusCode::BAD_GATEWAY);
        *store.fail_write_after.lock().unwrap() = None;

        let (_, listed) = call_as(&app, "GET", "/v1/tags", Some(&l_tok), None).await;
        let old_count = listed["tags"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|t| t["label"] == "late-night")
            .count();
        assert_eq!(old_count, 2, "all old tags preserved when write failed");

        // Now let merge succeed: merges "late-night", partial "afterhours", + "deep" into "nightshift".
        let (st, rep) = call_as(
            &app,
            "POST",
            "/v1/tags/merge",
            Some(&l_tok),
            Some(serde_json::json!({"sources": ["late-night", "afterhours", "deep"], "to": "nightshift"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{rep}");
        assert_eq!(rep["to"], "nightshift");
        assert_eq!(rep["removed"], 4);

        let (_, listed) = call_as(&app, "GET", "/v1/tags", Some(&l_tok), None).await;
        let labels: Vec<&str> = listed["tags"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["label"].as_str().unwrap())
            .collect();
        assert_eq!(labels, vec!["nightshift", "nightshift"]);
        assert_eq!(
            store
                .keys_under(&format!("{listener_key}:/pub/social/v1/tags/"))
                .len(),
            2
        );

        // Label-wide delete removes both remaining tags on homeserver.
        let (st, _) = call_as(&app, "DELETE", "/v1/tags?label=nightshift", Some(&l_tok), None).await;
        assert_eq!(st, StatusCode::OK);
        assert!(store
            .keys_under(&format!("{listener_key}:/pub/social/v1/tags/"))
            .is_empty());

        // Shared lost state: mark_lost blocks tag writes (409 needs_connect), and clearing it allows sync again.
        mark_lost(&s, &listener_key, "fixture revoked", request_started(&s))
            .await
            .unwrap();
        let (st, lost_body) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&l_tok),
            Some(serde_json::json!({"track_id": t1, "label": "blocked"})),
        )
        .await;
        assert_eq!(st, StatusCode::CONFLICT, "{lost_body}");
        assert_eq!(lost_body["lost"], true);
        assert_eq!(lost_body["needs_connect"], true);

        // Simulated Ring re-approval clears lost on bookmarks copy -> unblocks tags too.
        let mut bm: serde_json::Value = serde_json::from_str(
            &s.library
                .lock()
                .unwrap()
                .get_setting(&format!("person.{listener_key}.bookmarks"))
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        bm["lost"] = serde_json::json!(false);
        s.library
            .lock()
            .unwrap()
            .set_setting(
                &format!("person.{listener_key}.bookmarks"),
                &serde_json::to_string(&bm).unwrap(),
            )
            .unwrap();
        let (st, _) = call_as(
            &app,
            "PUT",
            "/v1/tags",
            Some(&l_tok),
            Some(serde_json::json!({"track_id": t1, "label": "restored"})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let _ = call_as(&app, "DELETE", "/v1/tags?label=restored", Some(&l_tok), None).await;

        // Listener can open /v1/home/tag when clicking a tag chip.
        let (st, _) = call_as(&app, "GET", "/v1/home/tag?labels=nightshift", Some(&l_tok), None).await;
        assert_eq!(st, StatusCode::OK);

        // Party guest and app passwords are both denied tag writes.
        let guest = crate::accounts::Caller {
            role: crate::accounts::Role::Guest,
            key: None,
        };
        let app_caller = crate::accounts::Caller {
            role: crate::accounts::Role::App,
            key: None,
        };
        assert!(crate::access::decide_path(&s, &guest, &axum::http::Method::PUT, "/tags").is_some());
        assert!(crate::access::decide_path(&s, &app_caller, &axum::http::Method::PUT, "/tags").is_some());
        assert!(crate::access::decide_path(&s, &guest, &axum::http::Method::POST, "/tags/rename").is_some());
        assert!(
            crate::access::decide_path(&s, &app_caller, &axum::http::Method::POST, "/tags/merge").is_some()
        );
    }
}
