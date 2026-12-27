//! AI assistant endpoints in phone mode (`/v1/ai/*`).
//!
//! Configuration and API keys stay strictly on this phone inside [`super::store::FileStore`]
//! (`sign-ins.json`, mode 0600), never synced to the Pubky homeserver or vault.

use super::{data, err, item, qobuz, songs, tidal, Phone};
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_pubky::ai::{
    append_dismiss_key, apply_not_this_filter, apply_settings_update, build_http_client,
    build_non_ai_library_review, filter_ai_review_dismissed, library_review_offer_from_counts,
    normalize_reach, parse_synthetic_track_uri, resolve_test_target, run_ask_loop,
    run_library_review_ask_loop, run_tag_proposals_loop, test_connection, AiConfig, AiSecret,
    AiSettingsUpdate, AiSettingsView, AiStatusView, AiTestRequest, AiTestResponse, AskCandidate,
    AskLibrarySummary, AskRequest, AskSearchQuery, CandidateTag, LibraryReviewResponse, ReviewSourceTrack,
    TagBatchApplyRequest, TagBatchUndoRequest, TagProposalHttpRequest, TagTargetItem, TagVocabCounts,
    UriTagsMap, AI_API_KEY_SECRET, AI_CONFIG_KEY, AI_DISCLOSURE, AI_MAX_TAG_ITEMS, AI_TEST_TIMEOUT,
};
use pm_sources::SessionStore;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::watch;

fn load_config(p: &Phone) -> AiConfig {
    SessionStore::get(p.store.as_ref(), AI_CONFIG_KEY)
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn load_secret(p: &Phone) -> Option<AiSecret> {
    SessionStore::get(p.store.as_ref(), AI_API_KEY_SECRET).and_then(|s| serde_json::from_str(&s).ok())
}

fn save_settings(p: &Phone, cfg: &AiConfig, secret: Option<&AiSecret>) -> Result<(), String> {
    let cfg_json = serde_json::to_string(cfg).expect("AiConfig serializes");
    p.store
        .put(AI_CONFIG_KEY, Some(&cfg_json))
        .map_err(|e| format!("Could not save AI settings: {e}"))?;
    let sec_json = secret.map(|s| serde_json::to_string(s).expect("AiSecret serializes"));
    p.store
        .put(AI_API_KEY_SECRET, sec_json.as_deref())
        .map_err(|e| format!("Could not save AI key: {e}"))?;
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

struct InFlightGuard {
    phone: Arc<Phone>,
    req_id: u64,
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        let mut g = self.phone.ai_inflight.lock().unwrap_or_else(|e| e.into_inner());
        if g.as_ref().is_some_and(|(id, _)| *id == self.req_id) {
            *g = None;
        }
    }
}

/// `GET /v1/ai/settings`
pub(crate) async fn get_settings(State(p): State<Arc<Phone>>) -> Response {
    let cfg = load_config(&p);
    let sec = load_secret(&p);
    let has_key = sec
        .as_ref()
        .is_some_and(|k| !k.key.is_empty() && k.bound_url == cfg.base_url);
    Json(AiSettingsView::from_parts(&cfg, has_key)).into_response()
}

/// `PUT /v1/ai/settings`
pub(crate) async fn put_settings(State(p): State<Arc<Phone>>, Json(upd): Json<AiSettingsUpdate>) -> Response {
    let cur_cfg = load_config(&p);
    let cur_sec = load_secret(&p);
    let (next_cfg, next_sec) = match apply_settings_update(&cur_cfg, cur_sec.as_ref(), upd) {
        Ok(v) => v,
        Err(msg) => return err(StatusCode::BAD_REQUEST, &msg),
    };
    if let Err(msg) = save_settings(&p, &next_cfg, next_sec.as_ref()) {
        return err(StatusCode::INTERNAL_SERVER_ERROR, &msg);
    }
    let has_key = next_sec.is_some();
    Json(AiSettingsView::from_parts(&next_cfg, has_key)).into_response()
}

/// `POST /v1/ai/test`
pub(crate) async fn test_settings(State(p): State<Arc<Phone>>, Json(req): Json<AiTestRequest>) -> Response {
    let saved_cfg = load_config(&p);
    let saved_sec = load_secret(&p);
    let timeout = *p.ai_timeout.read().unwrap_or_else(|e| e.into_inner());
    let (provider, base_url, model, secret) = match resolve_test_target(&saved_cfg, saved_sec.as_ref(), &req)
    {
        Ok(v) => v,
        Err(msg) => return err(StatusCode::BAD_REQUEST, &msg),
    };
    let http = build_http_client(timeout.min(AI_TEST_TIMEOUT));
    let res: AiTestResponse = test_connection(&http, provider, &base_url, &model, secret.as_ref()).await;
    Json(res).into_response()
}

/// `GET /v1/ai/status`
pub(crate) async fn status(State(p): State<Arc<Phone>>) -> Response {
    let running = p.ai_inflight.lock().unwrap_or_else(|e| e.into_inner()).is_some();
    let cfg = load_config(&p);
    let sec = load_secret(&p);
    let configured = is_configured(&cfg, sec.as_ref());
    Json(AiStatusView {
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
    })
    .into_response()
}

/// `POST /v1/ai/stop`
pub(crate) async fn stop(State(p): State<Arc<Phone>>) -> Response {
    let stopped = {
        let g = p.ai_inflight.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, tx)) = g.as_ref() {
            let _ = tx.send(true);
            true
        } else {
            false
        }
    };
    Json(serde_json::json!({ "stopped": stopped })).into_response()
}

fn phone_tags_with_counts(p: &Phone) -> (UriTagsMap, TagVocabCounts) {
    let mut uri_tags: HashMap<String, Vec<CandidateTag>> = HashMap::new();
    let mut counts: HashMap<String, usize> = HashMap::new();
    if let Ok(local) = data::load(p) {
        for (_, t) in local.tags {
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
    let mut top: Vec<(String, usize)> = counts.into_iter().collect();
    top.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    (uri_tags, top)
}

fn phone_tags_map(p: &Phone) -> (HashMap<String, Vec<CandidateTag>>, Vec<String>) {
    let (uri_tags, top) = phone_tags_with_counts(p);
    let top_labels = top.into_iter().take(12).map(|(l, _)| l).collect();
    (uri_tags, top_labels)
}

fn song_to_candidate(
    s: &songs::Song,
    uri_tags: &HashMap<String, Vec<CandidateTag>>,
    extra_tags: Vec<CandidateTag>,
) -> AskCandidate {
    let uri = s.canonical.clone().unwrap_or_else(|| format!("track:{}", s.id));
    let mut tags = uri_tags
        .get(&uri.to_ascii_lowercase())
        .cloned()
        .unwrap_or_default();
    for et in extra_tags {
        if !tags.iter().any(|x| x.label.eq_ignore_ascii_case(&et.label)) {
            tags.push(et);
        }
    }
    AskCandidate {
        id: String::new(),
        uri,
        track_id: Some(s.id),
        title: s.title.clone(),
        artist: s.artists.join(", "),
        album: s.album.clone(),
        year: s.year,
        duration_ms: s.duration_ms.filter(|&d| d > 0),
        image: s
            .cover
            .is_some()
            .then(|| s.album_id().map(|a| format!("/v1/library/albums/{a}/cover")))
            .flatten(),
        stream_uri: None,
        service: "library".into(),
        in_library: true,
        tags,
        radio_source: None,
    }
}

async fn execute_searches(
    p: &Arc<Phone>,
    default_reach: &str,
    queries: Vec<AskSearchQuery>,
) -> Vec<AskCandidate> {
    let mut out: Vec<AskCandidate> = Vec::new();
    let mut seen_ids: HashSet<i64> = HashSet::new();
    let mut seen_uris: HashSet<String> = HashSet::new();
    let (uri_tags, _) = phone_tags_map(p);
    let local_songs = p.songs.list();
    let by_canonical: HashMap<String, &songs::Song> = local_songs
        .iter()
        .filter_map(|s| s.canonical.as_ref().map(|u| (u.to_ascii_lowercase(), s)))
        .collect();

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

        // 1) Local phone songs
        if want_all || src == "library" || src == "tags" {
            let terms: Vec<String> = q
                .query
                .split_whitespace()
                .map(|w| w.trim_start_matches('#').to_ascii_lowercase())
                .filter(|w| !w.is_empty())
                .collect();
            let mut wanted_tags: Vec<String> = q.tags.clone();
            for w in &terms {
                if let Ok(lbl) = pm_pubky::tags_util::normal_label(w) {
                    if !wanted_tags.contains(&lbl) {
                        wanted_tags.push(lbl);
                    }
                }
            }
            for s in &local_songs {
                let hay = format!(
                    "{} {} {}",
                    s.title,
                    s.artists.join(" "),
                    s.album.as_deref().unwrap_or("")
                )
                .to_ascii_lowercase();
                let uri_key = s
                    .canonical
                    .as_deref()
                    .map(|u| u.to_ascii_lowercase())
                    .unwrap_or_else(|| format!("track:{}", s.id));
                let song_tags = uri_tags.get(&uri_key);
                let text_match = !terms.is_empty() && terms.iter().any(|t| hay.contains(t));
                let tag_match = !wanted_tags.is_empty()
                    && song_tags.is_some_and(|ts| ts.iter().any(|ct| wanted_tags.contains(&ct.label)));
                if (text_match || tag_match) && seen_ids.insert(s.id) {
                    let c = song_to_candidate(s, &uri_tags, Vec::new());
                    seen_uris.insert(c.uri.to_ascii_lowercase());
                    out.push(c);
                }
            }
        }

        // 2) Pinakes / Pubky tags in chosen reach
        let tidal_on = tidal::streams(p);
        let qobuz_on = qobuz::streams(p);
        if (want_all || src == "tags" || src == "pinakes") && reach != "me" {
            if let Some(d) = data::discovery() {
                let viewer = p
                    .pubky
                    .as_deref()
                    .map(|k| k.trim_start_matches("pubky").to_string());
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
                            viewer: viewer.clone(),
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
                        d.nexus().resources_by_uris(&card_uris, viewer.as_deref()),
                    )
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .unwrap_or_default();

                    let all_taggers: Vec<String> = views
                        .iter()
                        .flat_map(|v| v.tags.iter().flat_map(|t| t.taggers.iter().cloned()))
                        .collect();
                    let in_reach = match (reach.as_str(), viewer.as_deref()) {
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
                            pm_pubky::discovery::resolve_tagger_names(
                                d.nexus(),
                                &reach_keys,
                                viewer.as_deref(),
                            ),
                        )
                        .await
                        .unwrap_or_default()
                    };
                    let view_map: HashMap<&str, &pm_pubky::nexus::ResourceView> =
                        views.iter().map(|v| (v.resource.uri.as_str(), v)).collect();

                    for card in track_cards {
                        let local = by_canonical.get(&card.uri.to_ascii_lowercase()).copied();
                        let svc_match = std::iter::once(card.uri.as_str())
                            .chain(card.also_on.iter().map(|a| a.uri.as_str()))
                            .find_map(|u| {
                                item::service_item_of_url(u).filter(|(s, k, _)| {
                                    *k == "track"
                                        && ((*s == "tidal" && tidal_on) || (*s == "qobuz" && qobuz_on))
                                })
                            });
                        if local.is_none() && svc_match.is_none() {
                            continue;
                        }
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
                        if let Some(ls) = local {
                            if seen_ids.insert(ls.id) {
                                let c = song_to_candidate(ls, &uri_tags, tags);
                                seen_uris.insert(c.uri.to_ascii_lowercase());
                                out.push(c);
                            }
                        } else if let Some((svc, _, sid)) = svc_match {
                            let stream_uri = format!("{svc}:track:{sid}");
                            if seen_uris.insert(card.uri.to_ascii_lowercase()) {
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
                                    service: svc.to_string(),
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

        // 3) Connected TIDAL and Qobuz
        if !q.query.trim().is_empty() && (want_all || src == "tidal" || src == "qobuz") {
            if (want_all || src == "tidal") && tidal_on {
                if let Ok(sess) = tidal::session(p).await {
                    if let Ok(Ok(hits)) = tokio::time::timeout(
                        Duration::from_secs(4),
                        pm_sources::tidal::catalog::search(&p.http, &p.tidal.v1_base, &sess, &q.query, 10),
                    )
                    .await
                    {
                        push_source_hits("tidal", hits, &uri_tags, &mut seen_uris, &mut out);
                    }
                }
            }
            if (want_all || src == "qobuz") && qobuz_on {
                if let Ok((app, sess)) = qobuz::ready(p) {
                    if let Ok(Ok(hits)) = tokio::time::timeout(
                        Duration::from_secs(4),
                        pm_sources::qobuz::search(&p.http, &app, &sess.token, &q.query, 10),
                    )
                    .await
                    {
                        push_source_hits("qobuz", hits, &uri_tags, &mut seen_uris, &mut out);
                    }
                }
            }
        }
    }

    out
}

fn push_source_hits(
    service: &str,
    hits: Vec<pm_sources::types::SourceHit>,
    uri_tags: &HashMap<String, Vec<CandidateTag>>,
    seen_uris: &mut HashSet<String>,
    out: &mut Vec<AskCandidate>,
) {
    for h in hits {
        if h.kind != "track" {
            continue;
        }
        let Some(stream_uri) = h.uri.filter(|u| !u.is_empty()) else {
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
            service: service.to_string(),
            in_library: false,
            tags,
            radio_source: None,
        });
    }
}

/// `POST /v1/ai/ask`
pub(crate) async fn ask(State(p): State<Arc<Phone>>, Json(req): Json<AskRequest>) -> Response {
    let cfg = load_config(&p);
    let sec = load_secret(&p);
    if !cfg.enabled || !is_configured(&cfg, sec.as_ref()) {
        return err(
            StatusCode::PRECONDITION_FAILED,
            "AI assistant is not set up on this phone.",
        );
    }
    let timeout = *p.ai_timeout.read().unwrap_or_else(|e| e.into_inner());
    let (stop_tx, mut stop_rx) = watch::channel(false);
    let req_id = p.ai_req_seq.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    {
        let mut g = p.ai_inflight.lock().unwrap_or_else(|e| e.into_inner());
        if g.is_some() {
            return err(
                StatusCode::CONFLICT,
                "An AI request is already running. Stop it or wait for it to finish.",
            );
        }
        *g = Some((req_id, stop_tx));
    }
    let _guard = InFlightGuard {
        phone: p.clone(),
        req_id,
    };

    let reach = normalize_reach(req.reach.as_deref());
    let (_, top_tags) = phone_tags_map(&p);
    let mut services = Vec::new();
    if tidal::streams(&p) {
        services.push("tidal".to_string());
    }
    if qobuz::streams(&p) {
        services.push("qobuz".to_string());
    }
    let summary = AskLibrarySummary {
        library_tracks: p.songs.list().len() as u64,
        services,
        pubky_on: data::discovery().is_some() && p.pubky.is_some(),
        reach: reach.clone(),
        top_tags,
        top_genres: Vec::new(),
    };

    let http = build_http_client(timeout);
    let p_clone = p.clone();
    let reach_clone = reach.clone();
    match run_ask_loop(
        &http,
        &cfg,
        sec.as_ref(),
        &summary,
        &req,
        &mut stop_rx,
        move |queries| {
            let p = p_clone.clone();
            let reach = reach_clone.clone();
            async move { execute_searches(&p, &reach, queries).await }
        },
    )
    .await
    {
        Ok(res) => Json(res).into_response(),
        Err(msg) => {
            let st = if msg == "Stopped." {
                StatusCode::REQUEST_TIMEOUT
            } else if msg.contains("took too long") {
                StatusCode::GATEWAY_TIMEOUT
            } else {
                StatusCode::BAD_GATEWAY
            };
            err(st, &msg)
        }
    }
}

/// `POST /v1/ai/tag-proposals`.
pub(crate) async fn tag_proposals(
    State(p): State<Arc<Phone>>,
    Json(req): Json<TagProposalHttpRequest>,
) -> Response {
    if req.items.is_empty() {
        return err(StatusCode::BAD_REQUEST, "Choose at least one song to tag.");
    }
    let cfg = load_config(&p);
    let sec = load_secret(&p);
    if !cfg.enabled || !is_configured(&cfg, sec.as_ref()) {
        return err(
            StatusCode::PRECONDITION_FAILED,
            "AI assistant is not set up on this phone.",
        );
    }

    let (stop_tx, mut stop_rx) = watch::channel(false);
    let req_id = p.ai_req_seq.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    {
        let mut g = p.ai_inflight.lock().unwrap_or_else(|e| e.into_inner());
        if g.is_some() {
            return err(
                StatusCode::CONFLICT,
                "An AI request is already running. Stop it or wait for it to finish.",
            );
        }
        *g = Some((req_id, stop_tx));
    }
    let _guard = InFlightGuard {
        phone: p.clone(),
        req_id,
    };

    let (uri_tags, user_vocab) = phone_tags_with_counts(&p);
    let local_opt = data::load(&p).ok();
    let mut targets: Vec<TagTargetItem> = Vec::new();
    let mut seen_urls: HashSet<String> = HashSet::new();

    for it in req.items.iter().take(AI_MAX_TAG_ITEMS) {
        let (norm_uri, norm_tid) = parse_synthetic_track_uri(it.uri.as_deref(), it.track_id);
        let Ok(url) = data::item_url(&p, norm_uri.as_deref(), norm_tid) else {
            continue;
        };
        if !seen_urls.insert(url.to_ascii_lowercase()) {
            continue;
        }
        let song = norm_tid.and_then(|id| p.songs.get(id));
        let title = song
            .as_ref()
            .map(|s| s.title.clone())
            .or_else(|| it.title.clone())
            .unwrap_or_default();
        let artist = song
            .as_ref()
            .map(|s| s.artists.join(", "))
            .filter(|a| !a.is_empty())
            .or_else(|| it.artist.clone())
            .unwrap_or_default();
        let album = song
            .as_ref()
            .and_then(|s| s.album.clone())
            .or_else(|| it.album.clone());
        let year = song.as_ref().and_then(|s| s.year).or(it.year);

        let existing_tags: Vec<String> = uri_tags
            .get(&url.to_ascii_lowercase())
            .map(|v| v.iter().map(|c| c.label.clone()).collect())
            .unwrap_or_default();

        let catalogue_tags = local_opt
            .as_ref()
            .map(|local| {
                let artist_refs: Vec<&str> = if artist.is_empty() {
                    Vec::new()
                } else {
                    vec![artist.as_str()]
                };
                super::suggested::tags_for_sources_excluding(local, &[("song", &url)], &artist_refs)
                    .into_iter()
                    .map(|sg| CandidateTag {
                        label: sg.label,
                        who: vec!["catalogue".into()],
                    })
                    .collect()
            })
            .unwrap_or_default();

        targets.push(TagTargetItem {
            uri: Some(url),
            track_id: norm_tid,
            title,
            artist,
            album,
            year,
            existing_tags,
            catalogue_tags,
        });
    }

    if targets.is_empty() {
        return err(
            StatusCode::UNPROCESSABLE_ENTITY,
            "None of these songs has a MusicBrainz ID, ISRC, or service link to tag on this phone.",
        );
    }

    let target = pm_pubky::ai::ChatTarget {
        provider: cfg.provider,
        base_url: &cfg.base_url,
        model: &cfg.model,
        secret: sec.as_ref(),
    };
    let timeout = *p.ai_timeout.read().unwrap_or_else(|e| e.into_inner());
    let http = build_http_client(timeout);

    match run_tag_proposals_loop(
        &http,
        target,
        targets,
        &user_vocab,
        req.scope.as_deref(),
        Some(&mut stop_rx),
    )
    .await
    {
        Ok(res) => Json(res).into_response(),
        Err(msg) => {
            let st = if msg == "Stopped." {
                StatusCode::REQUEST_TIMEOUT
            } else if msg.contains("took too long") {
                StatusCode::GATEWAY_TIMEOUT
            } else {
                StatusCode::BAD_GATEWAY
            };
            err(st, &msg)
        }
    }
}

/// `POST /v1/ai/tags/apply`.
pub(crate) async fn tags_apply(
    State(p): State<Arc<Phone>>,
    Json(req): Json<TagBatchApplyRequest>,
) -> Response {
    super::tags::batch_apply(&p, &req.pairs).await
}

/// `POST /v1/ai/tags/undo`.
pub(crate) async fn tags_undo(State(p): State<Arc<Phone>>, Json(req): Json<TagBatchUndoRequest>) -> Response {
    super::tags::batch_undo(&p, &req.pairs).await
}

fn collect_phone_review(
    p: &Phone,
) -> (
    LibraryReviewResponse,
    Vec<ReviewSourceTrack>,
    Vec<TagTargetItem>,
    TagVocabCounts,
) {
    let (uri_tags, user_vocab) = phone_tags_with_counts(p);
    let local_opt = data::load(p).ok();
    let dismissed_at = local_opt.as_ref().and_then(|l| l.ai_review_dismissed_tracks);

    let mut services = Vec::new();
    if tidal::streams(p) {
        services.push("tidal".into());
    }
    if qobuz::streams(p) {
        services.push("qobuz".into());
    }

    let songs = p.songs.list();
    let mut albums = HashSet::new();
    let mut artists = HashSet::new();
    let mut source_tracks = Vec::with_capacity(songs.len());
    for s in songs {
        if let Some(ref al) = s.album {
            albums.insert(al.to_ascii_lowercase());
        }
        for ar in &s.artists {
            artists.insert(ar.to_ascii_lowercase());
        }
        let existing_tags: Vec<String> = s
            .canonical
            .as_ref()
            .and_then(|u| uri_tags.get(&u.to_ascii_lowercase()))
            .map(|v| v.iter().map(|c| c.label.clone()).collect())
            .unwrap_or_default();
        let catalogue_tags = match (local_opt.as_ref(), s.canonical.as_deref()) {
            (Some(local), Some(u)) => {
                let arefs: Vec<&str> = s.artists.iter().map(String::as_str).collect();
                super::suggested::tags_for_sources_excluding(local, &[("song", u)], &arefs)
                    .into_iter()
                    .map(|sg| CandidateTag {
                        label: sg.label,
                        who: vec!["catalogue".into()],
                    })
                    .collect()
            }
            _ => Vec::new(),
        };
        source_tracks.push(ReviewSourceTrack {
            uri: s.canonical.clone(),
            track_id: Some(s.id),
            title: s.title.clone(),
            artist: s.artists.join(", "),
            album_id: None,
            album: s.album.clone(),
            album_artist: s.album_artist.clone(),
            disc_no: s.disc_no,
            track_no: s.track_no,
            year: s.year,
            genres: Vec::new(),
            existing_tags,
            catalogue_tags,
        });
    }

    let (mut review, samples) = build_non_ai_library_review(
        &source_tracks,
        &user_vocab,
        albums.len(),
        artists.len(),
        services,
        dismissed_at,
    );
    let not_this_items = local_opt
        .as_ref()
        .map(|l| l.ai_review_not_this.clone())
        .unwrap_or_default();
    apply_not_this_filter(&mut review, &not_this_items);
    (review, source_tracks, samples, user_vocab)
}

#[derive(serde::Deserialize)]
pub(crate) struct PhoneReviewNotThisReq {
    key: String,
}

/// `POST /v1/ai/library-review/not-this`.
pub(crate) async fn library_review_not_this(
    State(p): State<Arc<Phone>>,
    Json(req): Json<PhoneReviewNotThisReq>,
) -> Response {
    let mut stored_key = String::new();
    let mut bad_msg: Option<String> = None;
    let mut count = 0usize;
    if let Err(e) = data::change(&p, |l| {
        match append_dismiss_key(&mut l.ai_review_not_this, &req.key) {
            Ok(k) => {
                stored_key = k;
                count = l.ai_review_not_this.len();
            }
            Err(m) => bad_msg = Some(m),
        }
    }) {
        return data::not_kept(e);
    }
    if let Some(m) = bad_msg {
        return err(StatusCode::BAD_REQUEST, &m);
    }
    Json(serde_json::json!({
        "ok": true,
        "key": stored_key,
        "count": count,
    }))
    .into_response()
}

#[derive(serde::Deserialize, Default)]
pub(crate) struct PhoneReviewQuery {
    #[serde(default)]
    offer: Option<String>,
}

/// `GET /v1/ai/library-review`.
pub(crate) async fn library_review(
    State(p): State<Arc<Phone>>,
    Query(query): Query<PhoneReviewQuery>,
) -> Response {
    if query
        .offer
        .as_deref()
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
    {
        let songs = p.songs.list();
        let mut albums = HashSet::new();
        let mut artists = HashSet::new();
        for s in &songs {
            if let Some(ref al) = s.album {
                albums.insert(al.to_ascii_lowercase());
            }
            for ar in &s.artists {
                artists.insert(ar.to_ascii_lowercase());
            }
        }
        let dismissed_at = data::load(&p).ok().and_then(|l| l.ai_review_dismissed_tracks);
        return Json(library_review_offer_from_counts(
            songs.len(),
            albums.len(),
            artists.len(),
            dismissed_at,
        ))
        .into_response();
    }
    let (review, _, _, _) = collect_phone_review(&p);
    Json(review).into_response()
}

/// `POST /v1/ai/library-review/dismiss`.
pub(crate) async fn library_review_dismiss(State(p): State<Arc<Phone>>) -> Response {
    let count = p.songs.list().len();
    if let Err(e) = data::change(&p, |l| {
        l.ai_review_dismissed_tracks = Some(count);
    }) {
        return data::not_kept(e);
    }
    Json(serde_json::json!({
        "dismissed": true,
        "tracks_at_dismissal": count,
    }))
    .into_response()
}

/// `POST /v1/ai/library-review/ask`.
pub(crate) async fn library_review_ask(State(p): State<Arc<Phone>>) -> Response {
    let cfg = load_config(&p);
    let sec = load_secret(&p);
    if !cfg.enabled || !is_configured(&cfg, sec.as_ref()) {
        return err(
            StatusCode::PRECONDITION_FAILED,
            "AI assistant is not set up on this phone.",
        );
    }

    let timeout = *p.ai_timeout.read().unwrap_or_else(|e| e.into_inner());
    let (stop_tx, mut stop_rx) = watch::channel(false);
    let req_id = p.ai_req_seq.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    {
        let mut g = p.ai_inflight.lock().unwrap_or_else(|e| e.into_inner());
        if g.is_some() {
            return err(
                StatusCode::CONFLICT,
                "An AI request is already running. Stop it or wait for it to finish.",
            );
        }
        *g = Some((req_id, stop_tx));
    }
    let _guard = InFlightGuard {
        phone: p.clone(),
        req_id,
    };

    let (review, source_tracks, samples, user_vocab) = collect_phone_review(&p);
    let target = pm_pubky::ai::ChatTarget {
        provider: cfg.provider,
        base_url: &cfg.base_url,
        model: &cfg.model,
        secret: sec.as_ref(),
    };
    let http = build_http_client(timeout);
    let p_clone = p.clone();

    match run_library_review_ask_loop(
        &http,
        target,
        &review,
        &source_tracks,
        &samples,
        &user_vocab,
        false,
        Some(&mut stop_rx),
        move |queries| {
            let p = p_clone.clone();
            async move { execute_searches(&p, "all", queries).await }
        },
    )
    .await
    {
        Ok(mut res) => {
            filter_ai_review_dismissed(&mut res, &review.dismissed_items);
            Json(res).into_response()
        }
        Err(msg) => {
            let st = if msg == "Stopped." {
                StatusCode::REQUEST_TIMEOUT
            } else if msg.contains("took too long") {
                StatusCode::GATEWAY_TIMEOUT
            } else {
                StatusCode::BAD_GATEWAY
            };
            err(st, &msg)
        }
    }
}
