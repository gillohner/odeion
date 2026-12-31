//! Internet radio (`radio`) and podcasts (`podcasts`) in phone mode:
//! - Delegates directory/SomaFM/Radio Paradise and RSS/iTunes/Pinakes work to `pm_sources::{radio, podcasts}`.
//! - Stores saved stations, podcast subscriptions, and episode resume positions per person in `Phone::store`.
//! - Refuses all network calls when the corresponding source is switched off.

use super::{err, source_err, Phone};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_sources::podcasts::{
    episode_view, feed_from_show_id, find_episode, newest_episodes, now_unix, show_id, summary, Episodes,
    Feed, FeedView, Progress, Subscription, Subscriptions,
};
use pm_sources::radio::{Facet, Facets, RadioSearch, Station, Stations};
use pm_sources::{SessionStore, SourceError};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;

const STATIONS_KEY: &str = "radio.stations";
const FEEDS_KEY: &str = pm_sources::podcasts::FEEDS_SETTING;
const PROGRESS_KEY: &str = pm_sources::podcasts::PROGRESS_SETTING;

pub(crate) fn radio_source_row(p: &Phone) -> Value {
    let enabled = p.source_enabled(pm_sources::radio::SOURCE_ID);
    json!({
        "id": pm_sources::radio::SOURCE_ID,
        "name": "Internet radio",
        "description": "Tens of thousands of stations from radio-browser.info, SomaFM, and Radio Paradise in lossless FLAC; no account",
        "status": "ready",
        "enabled": enabled,
        "features": ["search", "play"],
        "downloadable": false,
        "healthy": enabled,
    })
}

pub(crate) fn podcasts_source_row(p: &Phone) -> Value {
    let enabled = p.source_enabled(pm_sources::podcasts::SOURCE_ID);
    let n = feeds(p).len();
    json!({
        "id": pm_sources::podcasts::SOURCE_ID,
        "name": "Podcasts",
        "description": if n == 0 {
            "Any podcast with an RSS feed: search, subscribe, resume where you left off; download episodes offline; no account".to_string()
        } else {
            format!(
                "{n} subscription{}; any podcast with an RSS feed, no account",
                if n == 1 { "" } else { "s" }
            )
        },
        "status": "ready",
        "enabled": enabled,
        "features": ["search", "play", "downloads"],
        "downloadable": true,
        "healthy": enabled,
    })
}

fn load_json<T: serde::de::DeserializeOwned + Default>(p: &Phone, key: &str) -> T {
    SessionStore::get(p.store.as_ref(), key)
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn store_json<T: serde::Serialize>(p: &Phone, key: &str, v: &T) -> Result<(), SourceError> {
    let json_val = serde_json::to_string(v)
        .map_err(|e| SourceError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    p.store
        .put(key, Some(&json_val))
        .map_err(|e| SourceError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}

pub(crate) fn saved_stations(p: &Phone) -> Vec<Station> {
    load_json(p, STATIONS_KEY)
}

pub(crate) fn feeds(p: &Phone) -> Vec<Feed> {
    load_json(p, FEEDS_KEY)
}

pub(crate) fn progress_map(p: &Phone) -> HashMap<String, Progress> {
    load_json(p, PROGRESS_KEY)
}

/// Resolve a subscribed or token-encoded podcast episode id to its audio URL.
pub(crate) fn resolve_episode_url(p: &Phone, id: &str) -> Result<String, SourceError> {
    if id.starts_with("u-") {
        return pm_sources::podcasts::parse_stream_token(id);
    }
    find_episode(&feeds(p), id)
        .map(|(_, e)| e.url)
        .ok_or_else(|| SourceError::not_found(format!("no podcast episode {id}")))
}

/// Track queue URI for a podcast episode (uses stable episode id when subscribed, else URL token).
pub(crate) fn episode_track_uri(feeds_list: &[Feed], ep_id: &str, url: &str) -> String {
    if find_episode(feeds_list, ep_id).is_some() {
        pm_sources::podcasts::ep_track_uri(ep_id)
    } else {
        pm_sources::podcasts::url_track_uri(url)
    }
}

// ---- Radio HTTP routes ----

pub(crate) async fn radio_search(State(p): State<Arc<Phone>>, Query(q): Query<RadioSearch>) -> Response {
    if let Err(e) = p.ensure_source_on(pm_sources::radio::SOURCE_ID) {
        return source_err(e);
    }
    let dir_base = p.radio_dir_base.read().unwrap().clone();
    match pm_sources::radio::search_directory(
        &p.http,
        &dir_base,
        q.q.as_deref(),
        q.tag.as_deref(),
        q.country.as_deref(),
        q.limit.unwrap_or(30),
    )
    .await
    {
        Ok(stations) => Json(Stations { stations }).into_response(),
        Err(e) => source_err(e),
    }
}

pub(crate) async fn radio_curated(State(p): State<Arc<Phone>>) -> Response {
    if let Err(e) = p.ensure_source_on(pm_sources::radio::SOURCE_ID) {
        return source_err(e);
    }
    let somafm_url = p.somafm_url.read().unwrap().clone();
    let stations = pm_sources::radio::curated(&p.http, &somafm_url).await;
    Json(Stations { stations }).into_response()
}

#[derive(Debug, Deserialize, Default)]
pub(crate) struct FacetQuery {
    #[serde(default)]
    limit: Option<u32>,
}

async fn radio_facets(p: &Phone, kind: &str, limit: u32) -> Response {
    if let Err(e) = p.ensure_source_on(pm_sources::radio::SOURCE_ID) {
        return source_err(e);
    }
    let dir_base = p.radio_dir_base.read().unwrap().clone();
    match pm_sources::radio::facets(&p.http, &dir_base, kind, limit).await {
        Ok(items) => {
            let _: &[Facet] = &items;
            Json(Facets { items }).into_response()
        }
        Err(e) => source_err(e),
    }
}

pub(crate) async fn radio_countries(State(p): State<Arc<Phone>>, Query(q): Query<FacetQuery>) -> Response {
    radio_facets(&p, "countries", q.limit.unwrap_or(250).clamp(1, 300)).await
}

pub(crate) async fn radio_tags(State(p): State<Arc<Phone>>, Query(q): Query<FacetQuery>) -> Response {
    radio_facets(&p, "tags", q.limit.unwrap_or(100).clamp(1, 500)).await
}

pub(crate) async fn radio_saved(State(p): State<Arc<Phone>>) -> Response {
    if let Err(e) = p.ensure_source_on(pm_sources::radio::SOURCE_ID) {
        return source_err(e);
    }
    Json(Stations {
        stations: saved_stations(&p),
    })
    .into_response()
}

pub(crate) async fn radio_save(State(p): State<Arc<Phone>>, Json(st): Json<Station>) -> Response {
    if let Err(e) = p.ensure_source_on(pm_sources::radio::SOURCE_ID) {
        return source_err(e);
    }
    if st.name.trim().is_empty() || !(st.url.starts_with("http://") || st.url.starts_with("https://")) {
        return err(
            StatusCode::BAD_REQUEST,
            "a station needs a name and an http(s) url",
        );
    }
    let st = st.with_id();
    let res = {
        let _g = p.podcasts_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut stations = saved_stations(&p);
        stations.retain(|x| x.id != st.id && x.url != st.url);
        stations.insert(0, st);
        store_json(&p, STATIONS_KEY, &stations).map(|()| stations)
    };
    match res {
        Ok(stations) => Json(Stations { stations }).into_response(),
        Err(e) => source_err(e),
    }
}

pub(crate) async fn radio_remove(State(p): State<Arc<Phone>>, Path(id): Path<String>) -> Response {
    if let Err(e) = p.ensure_source_on(pm_sources::radio::SOURCE_ID) {
        return source_err(e);
    }
    let res = {
        let _g = p.podcasts_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut stations = saved_stations(&p);
        let before = stations.len();
        stations.retain(|x| x.id != id);
        if stations.len() == before {
            Err(SourceError::not_found(format!("station {id}")))
        } else {
            store_json(&p, STATIONS_KEY, &stations).map(|()| stations)
        }
    };
    match res {
        Ok(stations) => Json(Stations { stations }).into_response(),
        Err(e) => source_err(e),
    }
}

// ---- Podcasts HTTP routes ----

#[derive(Debug, Deserialize, Default)]
pub(crate) struct PodcastSearchQuery {
    #[serde(default)]
    q: String,
    #[serde(default)]
    limit: Option<u32>,
}

pub(crate) async fn podcasts_search(
    State(p): State<Arc<Phone>>,
    Query(q): Query<PodcastSearchQuery>,
) -> Response {
    if let Err(e) = p.ensure_source_on(pm_sources::podcasts::SOURCE_ID) {
        return source_err(e);
    }
    let term = q.q.trim();
    if term.is_empty() {
        return err(StatusCode::BAD_REQUEST, "q is required");
    }
    let (_, pinakes_base) = p.pinakes_snapshot();
    let itunes_base = p.itunes_base.read().unwrap().clone();
    let subscribed: Vec<String> = feeds(&p).into_iter().map(|f| f.url).collect();
    match pm_sources::podcasts::search_shows(
        &p.http,
        &pinakes_base,
        &itunes_base,
        term,
        q.limit.unwrap_or(20).clamp(1, 50),
        &subscribed,
    )
    .await
    {
        Ok(shows) => Json(json!({ "shows": shows })).into_response(),
        Err(e) => source_err(e),
    }
}

pub(crate) async fn podcasts_subscriptions(State(p): State<Arc<Phone>>) -> Response {
    if let Err(e) = p.ensure_source_on(pm_sources::podcasts::SOURCE_ID) {
        return source_err(e);
    }
    let prog = progress_map(&p);
    let subscriptions: Vec<Subscription> = feeds(&p).iter().map(|f| summary(f, &prog)).collect();
    Json(Subscriptions { subscriptions }).into_response()
}

#[derive(Debug, Deserialize)]
pub(crate) struct SubscribeBody {
    feed: String,
}

pub(crate) async fn podcasts_subscribe(
    State(p): State<Arc<Phone>>,
    Json(b): Json<SubscribeBody>,
) -> Response {
    if let Err(e) = p.ensure_source_on(pm_sources::podcasts::SOURCE_ID) {
        return source_err(e);
    }
    let url = feed_from_show_id(&b.feed).unwrap_or_else(|| b.feed.trim().to_string());
    if let Err(e) = pm_sources::guarded::parse_public_http_url(&url, &p.test_origins) {
        return source_err(e);
    }
    let f = match pm_sources::podcasts::fetch_feed(&p.guarded_http, &url).await {
        Ok(f) => f,
        Err(e) => return source_err(e),
    };
    let sub = {
        let _g = p.podcasts_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut all = feeds(&p);
        all.retain(|x| x.id != f.id);
        all.insert(0, f.clone());
        if let Err(e) = store_json(&p, FEEDS_KEY, &all) {
            return source_err(e);
        }
        summary(&f, &progress_map(&p))
    };
    super::home::clear_cache_for(&p);
    Json(sub).into_response()
}

pub(crate) async fn podcasts_unsubscribe(State(p): State<Arc<Phone>>, Path(id): Path<String>) -> Response {
    if let Err(e) = p.ensure_source_on(pm_sources::podcasts::SOURCE_ID) {
        return source_err(e);
    }
    let res = {
        let _g = p.podcasts_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut all = feeds(&p);
        let before = all.len();
        all.retain(|f| f.id != id);
        if all.len() == before {
            Err(SourceError::not_found(format!("no subscription {id}")))
        } else {
            store_json(&p, FEEDS_KEY, &all).map(|()| all)
        }
    };
    match res {
        Ok(all) => {
            super::home::clear_cache_for(&p);
            let prog = progress_map(&p);
            Json(Subscriptions {
                subscriptions: all.iter().map(|f| summary(f, &prog)).collect(),
            })
            .into_response()
        }
        Err(e) => source_err(e),
    }
}

pub(crate) async fn podcasts_subscription(State(p): State<Arc<Phone>>, Path(id): Path<String>) -> Response {
    if let Err(e) = p.ensure_source_on(pm_sources::podcasts::SOURCE_ID) {
        return source_err(e);
    }
    let Some(f) = feeds(&p).into_iter().find(|f| f.id == id) else {
        return err(StatusCode::NOT_FOUND, &format!("no subscription {id}"));
    };
    let prog = progress_map(&p);
    Json(FeedView {
        subscription: summary(&f, &prog),
        description: f.description.clone(),
        link: f.link.clone(),
        items: f.episodes.iter().map(|e| episode_view(&f, e, &prog)).collect(),
    })
    .into_response()
}

#[derive(Debug, Deserialize, Default)]
pub(crate) struct NewQuery {
    #[serde(default)]
    limit: Option<u32>,
}

pub(crate) async fn podcasts_newest(State(p): State<Arc<Phone>>, Query(q): Query<NewQuery>) -> Response {
    if let Err(e) = p.ensure_source_on(pm_sources::podcasts::SOURCE_ID) {
        return source_err(e);
    }
    let prog = progress_map(&p);
    let episodes = newest_episodes(&feeds(&p), &prog, q.limit.unwrap_or(20).clamp(1, 100) as usize);
    Json(Episodes { episodes }).into_response()
}

pub(crate) async fn refresh_all(p: &Phone) -> Result<Vec<Feed>, SourceError> {
    let current = feeds(p);
    let mut fresh = Vec::with_capacity(current.len());
    for f in &current {
        if pm_sources::guarded::parse_public_http_url(&f.url, &p.test_origins).is_err() {
            fresh.push(f.clone());
            continue;
        }
        match pm_sources::podcasts::fetch_feed(&p.guarded_http, &f.url).await {
            Ok(n) => fresh.push(n),
            Err(e) => {
                tracing::info!(feed = %f.url, "phone podcast refresh failed: {}", e.message);
                fresh.push(f.clone());
            }
        }
    }
    let _g = p.podcasts_lock.lock().unwrap_or_else(|e| e.into_inner());
    let now_list = feeds(p);
    fresh.retain(|f| now_list.iter().any(|n| n.id == f.id));
    for f in now_list {
        if !fresh.iter().any(|x| x.id == f.id) {
            fresh.push(f);
        }
    }
    store_json(p, FEEDS_KEY, &fresh)?;
    super::home::clear_cache_for(p);
    Ok(fresh)
}

pub(crate) async fn podcasts_refresh(State(p): State<Arc<Phone>>) -> Response {
    if let Err(e) = p.ensure_source_on(pm_sources::podcasts::SOURCE_ID) {
        return source_err(e);
    }
    match refresh_all(&p).await {
        Ok(all) => {
            let prog = progress_map(&p);
            Json(Subscriptions {
                subscriptions: all.iter().map(|f| summary(f, &prog)).collect(),
            })
            .into_response()
        }
        Err(e) => source_err(e),
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct SetProgressBody {
    #[serde(default)]
    position_ms: Option<u64>,
    #[serde(default)]
    played: Option<bool>,
}

pub(crate) async fn podcasts_set_progress(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
    Json(b): Json<SetProgressBody>,
) -> Response {
    if let Err(e) = p.ensure_source_on(pm_sources::podcasts::SOURCE_ID) {
        return source_err(e);
    }
    let feed_list = feeds(&p);
    let Some((_, ep)) = find_episode(&feed_list, &id) else {
        return err(StatusCode::NOT_FOUND, &format!("no episode {id}"));
    };
    let out = {
        let _g = p.podcasts_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut prog = progress_map(&p);
        let entry: &mut Progress = prog.entry(id).or_default();
        if let Some(ms) = b.position_ms {
            entry.position_ms = ms;
            if b.played.is_none() {
                if let Some(dur) = ep.duration_ms.filter(|&d| d > 0) {
                    if ms.saturating_mul(100) >= dur.saturating_mul(95) {
                        entry.played = true;
                    }
                }
            }
        }
        if let Some(played) = b.played {
            entry.played = played;
            if !played && b.position_ms.is_none() {
                entry.position_ms = 0;
            }
        }
        entry.updated = now_unix();
        let copy = *entry;
        if let Err(e) = store_json(&p, PROGRESS_KEY, &prog) {
            return source_err(e);
        }
        copy
    };
    super::home::clear_cache_for(&p);
    Json(out).into_response()
}

pub(crate) fn resolved_show_id_for_url(p: &Phone, url: &str) -> Option<String> {
    if let Some(f) = feeds(p)
        .into_iter()
        .find(|f| f.url == url || f.link.as_deref() == Some(url))
    {
        return Some(show_id(&f.url));
    }
    None
}
