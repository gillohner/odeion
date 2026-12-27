//! AI assistant endpoints on the Odeion node (`/v1/ai/*`).
//!
//! - Settings (`GET/PUT /v1/ai/settings`, `POST /v1/ai/test`) are owner-only (`Capability::Settings`).
//!   The API key is kept in [`crate::backup::SECRET_SETTINGS`] (`ai.api_key`), bound to its exact
//!   address, never returned to the page, never logged, and never put in plain backups or URLs.
//! - Status, Ask and Stop (`GET /v1/ai/status`, `POST /v1/ai/ask`, `POST /v1/ai/stop`) are
//!   available to the owner and listeners (`Capability::Own`), with one running request per person,
//!   immediate cancellation on Stop, and read-only searches scoped to the caller.

use crate::accounts::{Caller, Role, Who, ASKING};
use crate::state::NodeState;
use crate::{ApiError, ApiResult};
use axum::extract::State;
use axum::http::StatusCode;
use axum::{Extension, Json};
use pm_library::Library;
use pm_model::{MusicUri, Track};
use pm_pubky::ai::{
    apply_settings_update, build_http_client, normalize_reach, resolve_test_target, run_ask_loop,
    test_connection, AiConfig, AiSecret, AiSettingsUpdate, AiSettingsView, AiStatusView, AiTestRequest,
    AiTestResponse, AskCandidate, AskLibrarySummary, AskRequest, AskResponse, AskSearchQuery, CandidateTag,
    AI_API_KEY_SECRET, AI_CONFIG_KEY, AI_DISCLOSURE,
};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::watch;

fn load_config(lib: &Library) -> AiConfig {
    lib.get_setting(AI_CONFIG_KEY)
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn load_secret(lib: &Library) -> Option<AiSecret> {
    lib.get_setting(AI_API_KEY_SECRET)
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str(&s).ok())
}

fn save_settings(lib: &Library, cfg: &AiConfig, secret: Option<&AiSecret>) -> Result<(), ApiError> {
    lib.set_setting(
        AI_CONFIG_KEY,
        &serde_json::to_string(cfg).expect("AiConfig serializes"),
    )?;
    match secret {
        Some(sec) => lib.set_setting(
            AI_API_KEY_SECRET,
            &serde_json::to_string(sec).expect("AiSecret serializes"),
        )?,
        None => {
            lib.delete_setting(AI_API_KEY_SECRET)?;
        }
    }
    Ok(())
}

fn is_configured(cfg: &AiConfig, secret: Option<&AiSecret>) -> bool {
    if cfg.base_url.trim().is_empty() || cfg.model.trim().is_empty() {
        return false;
    }
    if cfg.provider.requires_key() {
        secret.is_some_and(|s| !s.key.is_empty() && s.bound_url == cfg.base_url)
    } else {
        true
    }
}

fn caller_slot(caller: &Caller) -> String {
    match caller.role {
        Role::Listener => format!("listener:{}", caller.key.as_deref().unwrap_or("")),
        _ => "owner".to_string(),
    }
}

struct InFlightGuard {
    state: Arc<NodeState>,
    slot: String,
    req_id: u64,
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        let mut map = self.state.ai_inflight.lock().expect("ai_inflight poisoned");
        if map.get(&self.slot).is_some_and(|(id, _)| *id == self.req_id) {
            map.remove(&self.slot);
        }
    }
}

/// `GET /v1/ai/settings` (owner only).
pub(crate) async fn get_settings(State(s): State<Arc<NodeState>>) -> ApiResult<AiSettingsView> {
    let lib = s.library.lock().expect("library poisoned");
    let cfg = load_config(&lib);
    let sec = load_secret(&lib);
    let has_key = sec
        .as_ref()
        .is_some_and(|k| !k.key.is_empty() && k.bound_url == cfg.base_url);
    Ok(Json(AiSettingsView::from_parts(&cfg, has_key)))
}

/// `PUT /v1/ai/settings` (owner only).
pub(crate) async fn put_settings(
    State(s): State<Arc<NodeState>>,
    Json(upd): Json<AiSettingsUpdate>,
) -> ApiResult<AiSettingsView> {
    let (next_cfg, next_sec) = {
        let lib = s.library.lock().expect("library poisoned");
        let cur_cfg = load_config(&lib);
        let cur_sec = load_secret(&lib);
        let (cfg, sec) =
            apply_settings_update(&cur_cfg, cur_sec.as_ref(), upd).map_err(ApiError::bad_request)?;
        save_settings(&lib, &cfg, sec.as_ref())?;
        (cfg, sec)
    };
    let has_key = next_sec.is_some();
    Ok(Json(AiSettingsView::from_parts(&next_cfg, has_key)))
}

/// `POST /v1/ai/test` (owner only).
pub(crate) async fn test_settings(
    State(s): State<Arc<NodeState>>,
    Json(req): Json<AiTestRequest>,
) -> ApiResult<AiTestResponse> {
    let (saved_cfg, saved_sec, timeout) = {
        let lib = s.library.lock().expect("library poisoned");
        let timeout = *s.ai_timeout.read().expect("ai_timeout poisoned");
        (load_config(&lib), load_secret(&lib), timeout)
    };
    let (provider, base_url, model, secret) =
        resolve_test_target(&saved_cfg, saved_sec.as_ref(), &req).map_err(ApiError::bad_request)?;
    let http = build_http_client(timeout.min(pm_pubky::ai::AI_TEST_TIMEOUT));
    let res = test_connection(&http, provider, &base_url, &model, secret.as_ref()).await;
    Ok(Json(res))
}

/// `GET /v1/ai/status` (owner + listeners).
pub(crate) async fn status(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
) -> ApiResult<AiStatusView> {
    let slot = caller_slot(&caller);
    let running = s
        .ai_inflight
        .lock()
        .expect("ai_inflight poisoned")
        .contains_key(&slot);
    let (cfg, sec) = {
        let lib = s.library.lock().expect("library poisoned");
        (load_config(&lib), load_secret(&lib))
    };
    let configured = is_configured(&cfg, sec.as_ref());
    Ok(Json(AiStatusView {
        available: true,
        enabled: cfg.enabled,
        configured,
        provider: if cfg.enabled && configured {
            Some(cfg.provider)
        } else {
            None
        },
        model: if cfg.enabled && configured {
            cfg.model
        } else {
            String::new()
        },
        running,
        disclosure: AI_DISCLOSURE,
    }))
}

/// `POST /v1/ai/stop` (owner + listeners): cancels this caller's running AI request.
pub(crate) async fn stop(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
) -> ApiResult<serde_json::Value> {
    let slot = caller_slot(&caller);
    let stopped = {
        let map = s.ai_inflight.lock().expect("ai_inflight poisoned");
        if let Some((_, tx)) = map.get(&slot) {
            let _ = tx.send(true);
            true
        } else {
            false
        }
    };
    Ok(Json(serde_json::json!({ "stopped": stopped })))
}

fn caller_tags_map(s: &NodeState, caller: &Caller) -> (HashMap<String, Vec<CandidateTag>>, Vec<String>) {
    let mut uri_tags: HashMap<String, Vec<CandidateTag>> = HashMap::new();
    let mut counts: HashMap<String, usize> = HashMap::new();

    if caller.role == Role::Listener {
        if let Some(key) = caller.key.as_deref() {
            if let Ok((entries, _)) = crate::personal_tags::cached_state(s, key) {
                for t in entries {
                    *counts.entry(t.label.clone()).or_default() += 1;
                    uri_tags
                        .entry(t.uri.to_ascii_lowercase())
                        .or_default()
                        .push(CandidateTag {
                            label: t.label,
                            who: vec!["you".into()],
                        });
                }
            }
        }
    } else {
        let rows = {
            let lib = s.library.lock().expect("library poisoned");
            lib.list_tags(None).unwrap_or_default()
        };
        for r in rows {
            *counts.entry(r.label.clone()).or_default() += 1;
            uri_tags
                .entry(r.uri.to_ascii_lowercase())
                .or_default()
                .push(CandidateTag {
                    label: r.label,
                    who: vec!["you".into()],
                });
        }
    }

    let mut top: Vec<(String, usize)> = counts.into_iter().collect();
    top.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let top_labels = top.into_iter().take(12).map(|(l, _)| l).collect();
    (uri_tags, top_labels)
}

fn track_to_candidate(
    t: &Track,
    uri_tags: &HashMap<String, Vec<CandidateTag>>,
    extra_tags: Vec<CandidateTag>,
) -> Option<AskCandidate> {
    let tid = t.id?.0;
    let uri = t
        .publishable_uri()
        .map(|u| u.to_url())
        .unwrap_or_else(|| format!("track:{tid}"));
    let mut tags = uri_tags
        .get(&uri.to_ascii_lowercase())
        .cloned()
        .unwrap_or_default();
    for et in extra_tags {
        if !tags.iter().any(|x| x.label.eq_ignore_ascii_case(&et.label)) {
            tags.push(et);
        }
    }
    let artist = t
        .artists
        .iter()
        .map(|a| a.name.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    Some(AskCandidate {
        id: String::new(),
        uri,
        track_id: Some(tid),
        title: t.title.clone(),
        artist,
        album: t.album.as_ref().map(|a| a.title.clone()),
        year: t.album.as_ref().and_then(|a| a.year),
        duration_ms: t.duration_ms,
        image: t
            .album
            .as_ref()
            .and_then(|a| a.id)
            .map(|id| format!("/v1/library/albums/{id}/cover")),
        stream_uri: None,
        service: "library".into(),
        in_library: true,
        tags,
        radio_source: None,
    })
}

async fn execute_searches(
    s: &Arc<NodeState>,
    caller: &Caller,
    who: &Who,
    viewer: Option<&str>,
    default_reach: &str,
    queries: Vec<AskSearchQuery>,
) -> Vec<AskCandidate> {
    let mut out: Vec<AskCandidate> = Vec::new();
    let mut seen_track_ids: HashSet<i64> = HashSet::new();
    let mut seen_uris: HashSet<String> = HashSet::new();

    let (uri_tags, _) = caller_tags_map(s, caller);

    for q in queries {
        if out.len() >= 120 {
            break;
        }
        let src = q.source.trim().to_ascii_lowercase();
        let want_all = src.is_empty() || src == "all";
        let reach = normalize_reach(if q.reach.is_empty() {
            Some(default_reach)
        } else {
            Some(&q.reach)
        });

        // 1) Local library (FTS + matching user tags + matching genres)
        if want_all || src == "library" || src == "tags" {
            let lib = s.library.lock().expect("library poisoned");
            let mut matched_tracks: Vec<(Track, Vec<CandidateTag>)> = Vec::new();

            if !q.query.trim().is_empty() {
                if let Ok(ts) = lib.search_tracks(&q.query, 20) {
                    for t in ts {
                        matched_tracks.push((t, Vec::new()));
                    }
                }
                // Match library genres only for exact/whole-word query terms (>= 3 chars), capped at 3 genres
                let q_low = q.query.trim().to_ascii_lowercase();
                let q_words: HashSet<&str> = q_low
                    .split(|c: char| !c.is_alphanumeric())
                    .filter(|w| w.len() >= 3)
                    .collect();
                if q_low.len() >= 3 {
                    if let Ok(genres) = lib.list_genres() {
                        let mut genre_hits = 0usize;
                        for g in genres {
                            let g_low = g.name.trim().to_ascii_lowercase();
                            if g_low.len() < 3 {
                                continue;
                            }
                            if g_low == q_low || q_words.contains(g_low.as_str()) {
                                if let Ok(ts) = lib.genre_tracks(g.id, 15) {
                                    for t in ts {
                                        matched_tracks.push((t, Vec::new()));
                                    }
                                }
                                genre_hits += 1;
                                if genre_hits >= 3 {
                                    break;
                                }
                            }
                        }
                    }
                }
            }

            // Also match user's own tags
            let mut wanted_tags: Vec<String> = q.tags.clone();
            for w in q.query.split_whitespace() {
                if let Some(raw) = w.strip_prefix('#').or_else(|| w.strip_prefix("tag:")) {
                    if let Ok(lbl) = pm_pubky::tags_util::normal_label(raw) {
                        if !wanted_tags.contains(&lbl) {
                            wanted_tags.push(lbl);
                        }
                    }
                } else if q.tags.is_empty() && w.len() >= 2 {
                    if let Ok(lbl) = pm_pubky::tags_util::normal_label(w) {
                        if !wanted_tags.contains(&lbl) {
                            wanted_tags.push(lbl);
                        }
                    }
                }
            }

            for lbl in &wanted_tags {
                for (uri, tlist) in &uri_tags {
                    if tlist.iter().any(|ct| ct.label == *lbl) {
                        if let Ok(mu) = MusicUri::parse(uri) {
                            if let Ok(ts) = lib.tracks_by_canonical(&mu) {
                                for t in ts {
                                    matched_tracks.push((
                                        t,
                                        vec![CandidateTag {
                                            label: lbl.clone(),
                                            who: vec!["you".into()],
                                        }],
                                    ));
                                }
                            }
                        }
                    }
                }
            }

            for (t, extra) in matched_tracks {
                let Some(tid) = t.id.map(|id| id.0) else {
                    continue;
                };
                if seen_track_ids.insert(tid) {
                    if let Some(c) = track_to_candidate(&t, &uri_tags, extra) {
                        seen_uris.insert(c.uri.to_ascii_lowercase());
                        out.push(c);
                    }
                }
            }
        }

        // 2) Pubky / Pinakes tags in chosen reach (verified playable + verified taggers in reach!)
        if (want_all || src == "tags" || src == "pinakes") && reach != "me" {
            if let Some(d) = s.discovery() {
                let pinakes_reach = match reach.as_str() {
                    "following" => Some("following".to_string()),
                    "friends" => Some("friends".to_string()),
                    "wot" => Some("wot_2".to_string()),
                    _ => None,
                };
                let mut cards: Vec<pm_pubky::pinakes::Card> = Vec::new();
                if !q.tags.is_empty() {
                    for lbl in q.tags.iter().take(2) {
                        let sq = pm_pubky::pinakes::SearchQuery {
                            tags: Some(lbl.clone()),
                            reach: pinakes_reach.clone(),
                            viewer: viewer.map(String::from),
                            limit: Some(12),
                            ..Default::default()
                        };
                        if let Ok(Ok(page)) =
                            tokio::time::timeout(Duration::from_secs(3), d.pinakes().search(&sq)).await
                        {
                            cards.extend(page.items);
                        }
                    }
                } else if !q.query.trim().is_empty() {
                    let sq = pm_pubky::pinakes::SearchQuery {
                        q: Some(q.query.clone()),
                        type_: Some("MusicRecording".into()),
                        limit: Some(12),
                        ..Default::default()
                    };
                    if let Ok(Ok(page)) =
                        tokio::time::timeout(Duration::from_secs(3), d.pinakes().search(&sq)).await
                    {
                        cards.extend(page.items);
                    }
                }

                let track_cards: Vec<pm_pubky::pinakes::Card> = cards
                    .into_iter()
                    .filter(|c| matches!(c.type_.as_deref(), Some("MusicRecording" | "MusicComposition")))
                    .take(20)
                    .collect();

                if !track_cards.is_empty() {
                    let card_uris: Vec<String> = track_cards.iter().map(|c| c.uri.clone()).collect();
                    let views = tokio::time::timeout(
                        Duration::from_secs(3),
                        d.nexus().resources_by_uris(&card_uris, viewer),
                    )
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .unwrap_or_default();

                    let all_taggers: Vec<String> = views
                        .iter()
                        .flat_map(|v| v.tags.iter().flat_map(|t| t.taggers.iter().cloned()))
                        .collect();
                    let in_reach = match (reach.as_str(), viewer) {
                        ("all", _) => all_taggers.iter().cloned().collect::<HashSet<String>>(),
                        (r, Some(vw)) => tokio::time::timeout(
                            Duration::from_secs(3),
                            pm_pubky::discovery::in_reach_authors(d.nexus(), &all_taggers, r, Some(vw)),
                        )
                        .await
                        .ok()
                        .flatten()
                        .unwrap_or_default(),
                        _ => HashSet::new(),
                    };
                    let reach_keys: Vec<String> =
                        all_taggers.into_iter().filter(|k| in_reach.contains(k)).collect();
                    let names = if reach_keys.is_empty() {
                        HashMap::new()
                    } else {
                        tokio::time::timeout(
                            Duration::from_secs(3),
                            pm_pubky::discovery::resolve_tagger_names(d.nexus(), &reach_keys, viewer),
                        )
                        .await
                        .unwrap_or_default()
                    };
                    let view_map: HashMap<&str, &pm_pubky::nexus::ResourceView> =
                        views.iter().map(|v| (v.resource.uri.as_str(), v)).collect();

                    let (acc, order) = ASKING
                        .scope(who.clone(), async {
                            let acc = crate::discover::service_access(s);
                            let lib = s.library.lock().expect("library poisoned");
                            let order = crate::play_from::global_order(&lib);
                            (acc, order)
                        })
                        .await;
                    let lib = s.library.lock().expect("library poisoned");
                    for card in track_cards {
                        let lib_track = MusicUri::parse(&card.uri)
                            .ok()
                            .and_then(|mu| lib.tracks_by_canonical(&mu).ok())
                            .and_then(|ts| ts.into_iter().next());
                        let di = crate::types::DiscoverItem {
                            uri: card.uri.clone(),
                            title: card.name.clone(),
                            artist: card.artist_hint(),
                            image: card.image.clone(),
                            in_library: lib_track.clone(),
                            kind: "track".into(),
                            site: card.site.clone(),
                            playable: crate::discover::playable_uri(&card.uri),
                            also_on: crate::discover::also_on_rows(&card.also_on),
                            page: Some(card.uri.clone()),
                            ..Default::default()
                        };
                        let pi = pm_pubky::PlaylistItem {
                            uri: card.uri.clone(),
                            added_at: 0,
                            source: None,
                        };
                        let res =
                            crate::play_from::resolve_item(&acc, &order, 0, &pi, lib_track.clone(), &di);
                        let Some(pf) = res.view.plays_from else {
                            continue;
                        };
                        let mut tags: Vec<CandidateTag> = Vec::new();
                        if let Some(rv) = view_map.get(card.uri.as_str()) {
                            for t in &rv.tags {
                                let who_names: Vec<String> = t
                                    .taggers
                                    .iter()
                                    .filter(|k| in_reach.contains(*k))
                                    .take(2)
                                    .map(|k| {
                                        names
                                            .get(k)
                                            .cloned()
                                            .unwrap_or_else(|| k.chars().take(8).collect())
                                    })
                                    .collect();
                                if !who_names.is_empty() {
                                    tags.push(CandidateTag {
                                        label: t.label.clone(),
                                        who: who_names,
                                    });
                                }
                            }
                        }
                        if tags.is_empty() {
                            if let Some(own) = uri_tags.get(&card.uri.to_ascii_lowercase()) {
                                tags.extend(own.clone());
                            }
                        }
                        if let Some(lt) = lib_track {
                            if let Some(tid) = lt.id.map(|id| id.0) {
                                if seen_track_ids.insert(tid) {
                                    if let Some(c) = track_to_candidate(&lt, &uri_tags, tags) {
                                        seen_uris.insert(c.uri.to_ascii_lowercase());
                                        out.push(c);
                                    }
                                }
                            }
                        } else if let Some(stream_uri) =
                            res.queue.map(|q| q.uri).filter(|u| !u.starts_with("spotify:"))
                        {
                            let uri_key = card.uri.to_ascii_lowercase();
                            if seen_uris.insert(uri_key) {
                                let artist = card.artist_hint().unwrap_or_default();
                                out.push(AskCandidate {
                                    id: String::new(),
                                    uri: card.uri,
                                    track_id: None,
                                    title: card.name.unwrap_or_else(|| "Untitled".into()),
                                    artist,
                                    album: None,
                                    year: None,
                                    duration_ms: None,
                                    image: card.image,
                                    stream_uri: Some(stream_uri),
                                    service: pf.service,
                                    in_library: false,
                                    tags,
                                    radio_source: None,
                                });
                            }
                        }
                    }
                }
            }
        }

        // 3) Connected playable streaming services (caller-scoped via ASKING)
        if !q.query.trim().is_empty()
            && (want_all || matches!(src.as_str(), "tidal" | "qobuz" | "audius" | "jamendo" | "archive"))
        {
            let svcs: Vec<Box<dyn crate::streaming::StreamingService>> = ASKING
                .scope(who.clone(), async {
                    crate::streaming::services()
                        .into_iter()
                        .filter(|svc| {
                            s.source_enabled(svc.id())
                                && svc.unified(s)
                                && svc.features().contains(&"play")
                                && (want_all || svc.id() == src)
                        })
                        .collect()
                })
                .await;

            for svc in svcs {
                let res = ASKING
                    .scope(who.clone(), async {
                        tokio::time::timeout(Duration::from_secs(4), svc.search(s, &q.query, 10)).await
                    })
                    .await;
                let Ok(Ok(hits)) = res else {
                    continue;
                };
                for h in hits {
                    if h.kind != "track" {
                        continue;
                    }
                    if let Some(tid) = h.library_track_id {
                        if seen_track_ids.insert(tid) {
                            let lib = s.library.lock().expect("library poisoned");
                            if let Ok(Some(t)) = lib.get_track(pm_model::TrackId(tid)) {
                                if let Some(c) = track_to_candidate(&t, &uri_tags, Vec::new()) {
                                    seen_uris.insert(c.uri.to_ascii_lowercase());
                                    out.push(c);
                                }
                            }
                        }
                        continue;
                    }
                    let Some(stream_uri) = h.uri.filter(|u| !u.is_empty() && !u.starts_with("spotify:"))
                    else {
                        continue;
                    };
                    let uri = if !h.url.is_empty() {
                        h.url
                    } else {
                        stream_uri.clone()
                    };
                    if !seen_uris.insert(uri.to_ascii_lowercase()) {
                        continue;
                    }
                    let tags = uri_tags
                        .get(&uri.to_ascii_lowercase())
                        .cloned()
                        .unwrap_or_default();
                    out.push(AskCandidate {
                        id: String::new(),
                        uri,
                        track_id: None,
                        title: h.title,
                        artist: h.creator.unwrap_or_default(),
                        album: None,
                        year: h.year,
                        duration_ms: h.duration_ms,
                        image: h.image,
                        stream_uri: Some(stream_uri),
                        service: svc.id().to_string(),
                        in_library: false,
                        tags,
                        radio_source: None,
                    });
                }
            }
        }
    }

    out
}

/// `POST /v1/ai/ask` (owner + listeners).
pub(crate) async fn ask(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
    Json(req): Json<AskRequest>,
) -> ApiResult<AskResponse> {
    let slot = caller_slot(&caller);
    let (cfg, sec, timeout) = {
        let lib = s.library.lock().expect("library poisoned");
        let timeout = *s.ai_timeout.read().expect("ai_timeout poisoned");
        (load_config(&lib), load_secret(&lib), timeout)
    };
    if !cfg.enabled || !is_configured(&cfg, sec.as_ref()) {
        return Err(ApiError::new(
            StatusCode::PRECONDITION_FAILED,
            "AI assistant is not set up on this node.",
        ));
    }

    let (stop_tx, mut stop_rx) = watch::channel(false);
    let req_id = s.ai_req_seq.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    {
        let mut map = s.ai_inflight.lock().expect("ai_inflight poisoned");
        if map.contains_key(&slot) {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "An AI request is already running. Stop it or wait for it to finish.",
            ));
        }
        map.insert(slot.clone(), (req_id, stop_tx));
    }
    let _guard = InFlightGuard {
        state: s.clone(),
        slot,
        req_id,
    };

    let who = Who::of(&caller);
    let reach = normalize_reach(req.reach.as_deref());
    let viewer = match caller.role {
        Role::Listener => caller
            .key
            .as_deref()
            .map(|k| k.trim_start_matches("pubky").to_string()),
        _ => {
            #[allow(unused_mut)]
            let mut owner_viewer = s
                .sync_handle()
                .map(|h| h.z32().trim_start_matches("pubky").to_string())
                .or_else(|| {
                    s.library
                        .lock()
                        .ok()
                        .and_then(|l| l.get_setting(crate::sync::OWNER_Z32_KEY).ok().flatten())
                        .map(|k| k.trim_start_matches("pubky").to_string())
                });
            #[cfg(test)]
            {
                owner_viewer = owner_viewer.or_else(|| {
                    s.test_owner_z32()
                        .map(|k| k.trim_start_matches("pubky").to_string())
                });
            }
            owner_viewer
        }
    };

    let summary = ASKING
        .scope(who.clone(), async {
            let (_, top_tags) = caller_tags_map(&s, &caller);
            let (library_tracks, top_genres) = {
                let lib = s.library.lock().expect("library poisoned");
                let stats = lib.stats().unwrap_or_default();
                let top_genres = lib
                    .list_genres()
                    .unwrap_or_default()
                    .into_iter()
                    .take(10)
                    .map(|g| g.name)
                    .collect();
                (stats.tracks, top_genres)
            };
            let services = crate::streaming::services()
                .iter()
                .filter(|svc| {
                    s.source_enabled(svc.id()) && svc.unified(&s) && svc.features().contains(&"play")
                })
                .map(|svc| svc.id().to_string())
                .collect();
            AskLibrarySummary {
                library_tracks,
                services,
                pubky_on: s.discovery().is_some(),
                reach: reach.clone(),
                top_tags,
                top_genres,
            }
        })
        .await;

    let http = build_http_client(timeout);
    let s_clone = s.clone();
    let caller_clone = caller.clone();
    let who_clone = who.clone();
    let viewer_clone = viewer.clone();
    let reach_clone = reach.clone();

    let res = run_ask_loop(
        &http,
        &cfg,
        sec.as_ref(),
        &summary,
        &req,
        &mut stop_rx,
        move |queries| {
            let s = s_clone.clone();
            let caller = caller_clone.clone();
            let who = who_clone.clone();
            let viewer = viewer_clone.clone();
            let reach = reach_clone.clone();
            async move { execute_searches(&s, &caller, &who, viewer.as_deref(), &reach, queries).await }
        },
    )
    .await
    .map_err(|msg| {
        if msg == "Stopped." {
            ApiError::new(StatusCode::REQUEST_TIMEOUT, msg)
        } else if msg.contains("took too long") {
            ApiError::new(StatusCode::GATEWAY_TIMEOUT, msg)
        } else {
            let safe_msg = if caller.role == Role::Listener {
                msg.split_once(": ")
                    .map(|(head, _)| format!("{head}."))
                    .unwrap_or(msg)
            } else {
                msg
            };
            ApiError::new(StatusCode::BAD_GATEWAY, safe_msg)
        }
    })?;

    Ok(Json(res))
}
