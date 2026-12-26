//! Collections from tags ("smart collections") in phone mode: stored in `data.json` & synced
//! to `/priv/pubky.music/prefs.json` (`smart_collections`), sharing rule types, normalization,
//! limits, and sorting rules with `pm-api` via `pm_pubky::smart_rules`.

use super::{data, err, item, qobuz, tidal, Phone};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use futures_util::StreamExt;
use pm_pubky::collections_util::checked_name;
use pm_pubky::smart_rules::{
    entry_keeps, norm_tag, norm_url, normalize_rules, reach_matches_tags, service_label, Check, RuleTarget,
    Rules,
};
use pm_pubky::SearchQuery;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

#[derive(Deserialize)]
pub(crate) struct CreateSmart {
    name: String,
    #[serde(flatten)]
    rules: Rules,
}

#[derive(Deserialize)]
pub(crate) struct UpdateSmart {
    name: Option<String>,
    #[serde(flatten)]
    rules: Rules,
}

fn smart_json(s: &data::StoredSmart) -> Value {
    let mut v = serde_json::to_value(s).unwrap_or_else(|_| json!({}));
    if let Some(obj) = v.as_object_mut() {
        obj.insert("covers".into(), json!([]));
    }
    v
}

/// `GET /v1/smart`.
pub(crate) async fn list(State(p): State<Arc<Phone>>) -> Response {
    let l = match data::load(&p) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let mut items: Vec<&data::StoredSmart> = l.smart.values().collect();
    items.sort_by(|a, b| a.name.cmp(&b.name));
    let out: Vec<Value> = items.into_iter().map(smart_json).collect();
    Json(out).into_response()
}

/// `GET /v1/smart/{id}` (rules only).
pub(crate) async fn get(State(p): State<Arc<Phone>>, Path(id): Path<String>) -> Response {
    let l = match data::load(&p) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let Some(s) = l.smart.get(&id) else {
        return err(StatusCode::NOT_FOUND, "Smart collection not found");
    };
    Json(smart_json(s)).into_response()
}

/// `POST /v1/smart`.
pub(crate) async fn create(State(p): State<Arc<Phone>>, Json(b): Json<CreateSmart>) -> Response {
    let name = match checked_name(&b.name) {
        Ok(n) => n,
        Err(e) => return err(StatusCode::BAD_REQUEST, &e),
    };
    let rules = match normalize_rules(b.rules) {
        Ok(r) => r,
        Err(e) => return err(StatusCode::BAD_REQUEST, &e),
    };
    let now = pm_pubky::ids::now_micros();
    let id = pm_pubky::ids::timestamp_id(now);
    let item = data::StoredSmart {
        id: id.clone(),
        name,
        rules,
        updated_at: now,
    };
    let is_local_only = item.rules.reach == "suggested";
    let resp = smart_json(&item);
    if let Err(e) = data::change(&p, |l| {
        l.smart_synced = true;
        l.smart.insert(id.clone(), item);
        if !is_local_only {
            data::queue_smart_op(l, id.clone(), now);
        }
    }) {
        return data::not_kept(e);
    }
    if !is_local_only {
        p.data_soon();
    }
    (StatusCode::CREATED, Json(resp)).into_response()
}

/// `PUT /v1/smart/{id}`.
pub(crate) async fn update(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
    Json(b): Json<UpdateSmart>,
) -> Response {
    let validated_name = match b.name.as_deref().map(checked_name).transpose() {
        Ok(n) => n,
        Err(e) => return err(StatusCode::BAD_REQUEST, &e),
    };
    let rules = match normalize_rules(b.rules) {
        Ok(r) => r,
        Err(e) => return err(StatusCode::BAD_REQUEST, &e),
    };
    let mut updated = None;
    let mut rejected_switch = false;
    let mut should_sync = false;
    if let Err(e) = data::change(&p, |l| {
        let Some(mut cur) = l.smart.get(&id).cloned() else {
            return;
        };
        if (cur.rules.reach == "suggested") != (rules.reach == "suggested") {
            rejected_switch = true;
            return;
        }
        l.smart_synced = true;
        let now = pm_pubky::ids::now_micros();
        if let Some(n) = validated_name {
            cur.name = n;
        }
        cur.rules = rules;
        cur.updated_at = now;
        should_sync = cur.rules.reach != "suggested";
        updated = Some(cur.clone());
        l.smart.insert(id.clone(), cur);
        if should_sync {
            data::queue_smart_op(l, id.clone(), now);
        }
    }) {
        return data::not_kept(e);
    }
    if rejected_switch {
        return err(
            StatusCode::BAD_REQUEST,
            "You can\u{2019}t switch a saved collection between Suggested and other choices; make a new collection instead.",
        );
    }
    let Some(s) = updated else {
        return err(StatusCode::NOT_FOUND, "Smart collection not found");
    };
    if should_sync {
        p.data_soon();
    }
    Json(smart_json(&s)).into_response()
}

/// `DELETE /v1/smart/{id}`.
pub(crate) async fn delete(State(p): State<Arc<Phone>>, Path(id): Path<String>) -> Response {
    let mut removed = false;
    let mut should_sync = false;
    if let Err(e) = data::change(&p, |l| {
        if let Some(old) = l.smart.remove(&id) {
            removed = true;
            l.smart_synced = true;
            should_sync = old.rules.reach != "suggested";
            if should_sync {
                let now = pm_pubky::ids::now_micros();
                l.smart_deleted.insert(id.clone(), now);
                data::queue_smart_op(l, id.clone(), now);
            }
        }
    }) {
        return data::not_kept(e);
    }
    if !removed {
        return err(StatusCode::NOT_FOUND, "Smart collection not found");
    }
    if should_sync {
        p.data_soon();
    }
    StatusCode::NO_CONTENT.into_response()
}

/// `GET /v1/smart/{id}/tracks`.
pub(crate) async fn tracks(State(p): State<Arc<Phone>>, Path(id): Path<String>) -> Response {
    let l = match data::load(&p) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let Some(s) = l.smart.get(&id).cloned() else {
        return err(StatusCode::NOT_FOUND, "Smart collection not found");
    };
    let eval = if !pm_pubky::smart_rules::is_known_reach(&s.rules.reach) {
        json!({
            "matched": 0,
            "tracks": [],
            "items": [],
            "unchecked": 0,
            "network": [],
            "network_note": "This version of Odeion can\u{2019}t fill collections with that choice yet.",
        })
    } else {
        evaluate(&p, &l, &s.rules).await
    };
    Json(json!({
        "playlist": smart_json(&s),
        "matched": eval["matched"],
        "tracks": eval["tracks"],
        "items": eval["items"],
        "unchecked": eval["unchecked"],
        "network_note": eval["network_note"],
    }))
    .into_response()
}

/// `POST /v1/smart/preview`.
pub(crate) async fn preview(State(p): State<Arc<Phone>>, Json(rules): Json<Rules>) -> Response {
    let rules = match normalize_rules(rules) {
        Ok(r) => r,
        Err(e) => return err(StatusCode::BAD_REQUEST, &e),
    };
    let l = match data::load(&p) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    Json(evaluate(&p, &l, &rules).await).into_response()
}

struct Cand {
    uri: String,
    title: Option<String>,
    artist: Option<String>,
    year: Option<i32>,
    image: Option<String>,
    duration_ms: Option<u64>,
    song: Option<super::songs::Song>,
    stream_uri: Option<String>,
    plays_from: Option<Value>,
    reason: Option<String>,
    sites: Vec<String>,
    tags: HashSet<String>,
    suggested_tags: Vec<String>,
    network_tags: HashSet<String>,
    from_network: bool,
    bookmarked: bool,
    service_lookup: Option<(&'static str, String)>,
}

impl RuleTarget for Cand {
    fn has_genres(&self) -> bool {
        false
    }
    fn has_play_stats(&self) -> bool {
        false
    }
    fn has_artists(&self) -> bool {
        self.song.is_some()
    }
    fn local_track_id(&self) -> Option<i64> {
        self.song.as_ref().map(|s| s.id)
    }
    fn genres(&self) -> &[String] {
        &[]
    }
    fn artist_names(&self) -> Vec<&str> {
        self.song
            .as_ref()
            .map(|s| s.artists.iter().map(String::as_str).collect())
            .unwrap_or_default()
    }
    fn album_artist(&self) -> Option<&str> {
        self.song.as_ref().and_then(|s| s.album_artist.as_deref())
    }
    fn artist_display(&self) -> Option<&str> {
        self.artist.as_deref()
    }
    fn year(&self) -> Option<i32> {
        self.year
    }
    fn is_bookmarked(&self) -> bool {
        self.bookmarked
    }
    fn play_count(&self) -> u64 {
        0
    }
    fn last_played_at(&self) -> Option<i64> {
        None
    }
    fn user_tags(&self) -> &HashSet<String> {
        &self.tags
    }
    fn network_tags(&self) -> &HashSet<String> {
        &self.network_tags
    }
    fn unknown_artist_is_unchecked(&self) -> bool {
        true
    }
}

async fn hydrate_cands(
    p: &Arc<Phone>,
    cands: &mut [Cand],
    reqs: Vec<(usize, String, String)>,
) -> Vec<(String, String)> {
    if reqs.is_empty() {
        return Vec::new();
    }
    let mut unfinished: BTreeMap<usize, (String, String)> = reqs
        .iter()
        .map(|(idx, svc, sid)| (*idx, (svc.clone(), sid.clone())))
        .collect();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(4);
    let mut stream = futures_util::stream::iter(reqs)
        .map(|(idx, svc, sid)| {
            let p = p.clone();
            async move { (idx, item::cached_service_track(&p, &svc, &sid).await) }
        })
        .buffer_unordered(8);
    while let Ok(Some((idx, meta))) = tokio::time::timeout_at(deadline, stream.next()).await {
        unfinished.remove(&idx);
        if let Some((title, artist, image, duration_ms)) = meta {
            let c = &mut cands[idx];
            if c.title.is_none() {
                c.title = Some(title);
            }
            if c.artist.is_none() {
                c.artist = artist;
            }
            if c.image.is_none() {
                c.image = image;
            }
            if c.duration_ms.is_none() {
                c.duration_ms = duration_ms;
            }
        }
    }
    unfinished.into_values().collect()
}

async fn evaluate(p: &Arc<Phone>, l: &data::Local, rules: &Rules) -> Value {
    if !pm_pubky::smart_rules::is_known_reach(&rules.reach) {
        return json!({
            "matched": 0,
            "tracks": [],
            "items": [],
            "unchecked": 0,
            "network": [],
            "network_note": "This version of Odeion can\u{2019}t fill collections with that choice yet.",
        });
    }
    if !rules.seeds.is_empty() {
        return json!({
            "matched": 0,
            "tracks": [],
            "items": [],
            "unchecked": 0,
            "network": [],
            "network_note": "Similar songs and people need an Odeion node.",
        });
    }
    let tidal_on = tidal::streams(p);
    let qobuz_on = qobuz::streams(p);
    let local_songs = p.songs.list();
    let by_url: HashMap<String, &super::songs::Song> = local_songs
        .iter()
        .filter_map(|s| s.canonical.as_ref().map(|u| (norm_url(u), s)))
        .collect();

    // Index user's own tags per normalized URL (preserving exact canonical URL)
    let mut user_tags: HashMap<String, (String, HashSet<String>)> = HashMap::new();
    for t in l.tags.values() {
        let ent = user_tags
            .entry(norm_url(&t.uri))
            .or_insert_with(|| (t.uri.clone(), HashSet::new()));
        ent.1.insert(norm_tag(&t.label));
    }
    let bm_urls: HashMap<String, String> = l.bookmarks.keys().map(|u| (norm_url(u), u.clone())).collect();

    let mut by_key: HashMap<String, Cand> = HashMap::new();
    let mut extra_cands: Vec<Cand> = Vec::new();

    if rules.reach == "suggested" {
        if super::suggested::enabled(l) {
            for m in super::suggested::merged_songs(p, l) {
                let (stream_uri, plays_from, reason, sites, service_lookup) = if m.song.is_some() {
                    (
                        None,
                        Some(json!({ "service": "library", "label": "This phone" })),
                        None,
                        vec!["This phone".into()],
                        None,
                    )
                } else {
                    match item::service_item_of_url(&m.primary_uri) {
                        Some((svc, "track", sid)) => {
                            let on = (svc == "tidal" && tidal_on) || (svc == "qobuz" && qobuz_on);
                            (
                                on.then(|| format!("{svc}:track:{sid}")),
                                on.then(|| json!({ "service": svc, "label": service_label(svc) })),
                                (!on).then(|| format!("Connect {} in Sources to play", service_label(svc))),
                                vec![service_label(svc)],
                                on.then_some((svc, sid)),
                            )
                        }
                        _ => (
                            None,
                            None,
                            Some("Keep it on a node or open it in a connected service to play".into()),
                            Vec::new(),
                            None,
                        ),
                    }
                };
                extra_cands.push(Cand {
                    uri: m.primary_uri,
                    title: m.song.as_ref().map(|s| s.title.clone()),
                    artist: if let Some(s) = &m.song {
                        (!s.artists.is_empty()).then(|| s.artists.join(", "))
                    } else {
                        (!m.artist_names.is_empty()).then(|| m.artist_names.join(", "))
                    },
                    year: m.song.as_ref().and_then(|s| s.year),
                    image: m.song.as_ref().and_then(|s| {
                        s.cover
                            .is_some()
                            .then(|| s.album_id().map(|a| format!("/v1/library/albums/{a}/cover")))
                            .flatten()
                    }),
                    duration_ms: m.song.as_ref().and_then(|s| s.duration_ms).filter(|&d| d > 0),
                    song: m.song,
                    stream_uri,
                    plays_from,
                    reason,
                    sites,
                    tags: m.user_tags,
                    suggested_tags: m.suggested_tags,
                    network_tags: HashSet::new(),
                    from_network: false,
                    bookmarked: m.bookmarked,
                    service_lookup,
                });
            }
        }
    } else {
        // 1. Local phone songs + own tags (`me` / `following` / `all` keep files and links apart)
        for s in &local_songs {
            let uri = s.canonical.clone().unwrap_or_else(|| format!("track:{}", s.id));
            let k = norm_url(&uri);
            let ut: HashSet<String> = user_tags.get(&k).map(|(_, set)| set.clone()).unwrap_or_default();
            let artist_refs: Vec<&str> = s.artists.iter().map(String::as_str).collect();
            by_key.entry(k.clone()).or_insert(Cand {
                uri: uri.clone(),
                title: Some(s.title.clone()),
                artist: (!s.artists.is_empty()).then(|| s.artists.join(", ")),
                year: s.year,
                image: s
                    .cover
                    .is_some()
                    .then(|| s.album_id().map(|a| format!("/v1/library/albums/{a}/cover")))
                    .flatten(),
                duration_ms: s.duration_ms.filter(|&d| d > 0),
                song: Some(s.clone()),
                stream_uri: None,
                plays_from: Some(json!({ "service": "library", "label": "This phone" })),
                reason: None,
                sites: vec!["This phone".into()],
                tags: ut,
                suggested_tags: super::suggested::tags_for_sources_excluding(
                    l,
                    &[("song", &uri)],
                    &artist_refs,
                )
                .into_iter()
                .map(|t| t.label)
                .collect(),
                network_tags: HashSet::new(),
                from_network: false,
                bookmarked: bm_urls.contains_key(&k),
                service_lookup: None,
            });
        }

        // 2. Tagged & bookmarked music URIs not on this phone (service links AND MBID/ISRC links, `c5`/`b5`)
        let non_local_uris: Vec<(String, String, HashSet<String>)> = user_tags
            .iter()
            .map(|(k, (orig, set))| (k.clone(), orig.clone(), set.clone()))
            .chain(
                bm_urls
                    .iter()
                    .filter(|(k, _)| !user_tags.contains_key(*k))
                    .map(|(k, orig)| (k.clone(), orig.clone(), HashSet::new())),
            )
            .collect();
        for (k_url, orig_uri, tags) in non_local_uris {
            if by_key.contains_key(&k_url) || pm_pubky::schemas::post_uri(&orig_uri).is_some() {
                continue;
            }
            let suggested_for_uri = || -> Vec<String> {
                let cached_artists = l
                    .suggested_cache
                    .get(&orig_uri)
                    .map(|c| c.artist_names.as_slice())
                    .unwrap_or(&[]);
                let artist_refs: Vec<&str> = cached_artists.iter().map(String::as_str).collect();
                super::suggested::tags_for_sources_excluding(l, &[("song", &orig_uri)], &artist_refs)
                    .into_iter()
                    .map(|t| t.label)
                    .collect()
            };
            if let Some((svc, kind, sid)) = item::service_item_of_url(&orig_uri) {
                if kind != "track" {
                    continue;
                }
                let on = (svc == "tidal" && tidal_on) || (svc == "qobuz" && qobuz_on);
                let suggested_tags = suggested_for_uri();
                by_key.insert(
                    k_url.clone(),
                    Cand {
                        uri: orig_uri,
                        title: None,
                        artist: None,
                        year: None,
                        image: None,
                        duration_ms: None,
                        song: None,
                        stream_uri: on.then(|| format!("{svc}:track:{sid}")),
                        plays_from: on.then(|| json!({ "service": svc, "label": service_label(svc) })),
                        reason: (!on).then(|| format!("Connect {} in Sources to play", service_label(svc))),
                        sites: vec![service_label(svc)],
                        tags,
                        suggested_tags,
                        network_tags: HashSet::new(),
                        from_network: false,
                        bookmarked: bm_urls.contains_key(&k_url),
                        service_lookup: on.then_some((svc, sid)),
                    },
                );
            } else if let Ok(mu) = pm_model::MusicUri::parse(&orig_uri) {
                if !matches!(
                    mu,
                    pm_model::MusicUri::Recording { .. } | pm_model::MusicUri::Isrc { .. }
                ) {
                    continue;
                }
                let suggested_tags = suggested_for_uri();
                by_key.insert(
                    k_url.clone(),
                    Cand {
                        uri: orig_uri,
                        title: None,
                        artist: None,
                        year: None,
                        image: None,
                        duration_ms: None,
                        song: None,
                        stream_uri: None,
                        plays_from: None,
                        reason: Some("Keep it on a node or open it in a connected service to play".into()),
                        sites: Vec::new(),
                        tags,
                        suggested_tags,
                        network_tags: HashSet::new(),
                        from_network: false,
                        bookmarked: bm_urls.contains_key(&k_url),
                        service_lookup: None,
                    },
                );
            }
        }
    }

    type PhoneNetCacheKey = (String, Vec<String>, String, String, Option<String>);
    type PhoneNetCacheEntry = (
        std::time::Instant,
        Vec<pm_pubky::pinakes::Card>,
        bool,
        Option<String>,
    );
    type PhoneNetCache = std::sync::Mutex<HashMap<PhoneNetCacheKey, PhoneNetCacheEntry>>;

    const PHONE_NET_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(300);
    const PHONE_NET_CACHE_KEEP: std::time::Duration = std::time::Duration::from_secs(24 * 3600);

    fn phone_net_cache() -> &'static PhoneNetCache {
        static C: std::sync::OnceLock<PhoneNetCache> = std::sync::OnceLock::new();
        C.get_or_init(Default::default)
    }

    // 3. Network Pinakes tags when reach != "me" and != "suggested" (`smart_network.rs` alignment, `c3`)
    let mut network_note: Option<String> = None;
    if !matches!(rules.reach.as_str(), "me" | "suggested") && !rules.tags.is_empty() {
        let viewer = match rules.reach.as_str() {
            "all" => None,
            _ => match p.pubky.clone() {
                Some(k) => Some(k.trim_start_matches("pubky").to_string()),
                None => {
                    network_note = Some(if rules.reach == "wot" {
                        "Sign in with Pubky to use tags from your network".into()
                    } else {
                        "Sign in with Pubky to use tags from people you follow".into()
                    });
                    None
                }
            },
        };
        if rules.reach == "all" || viewer.is_some() {
            if let Some(d) = data::discovery() {
                let feed_tags = pm_pubky::smart_rules::feed_tags(&rules.tags)
                    .ok()
                    .flatten()
                    .unwrap_or_default();
                if !feed_tags.is_empty() {
                    let net_limit = rules.network_limit.unwrap_or(100).clamp(1, 100);
                    let cache_key: PhoneNetCacheKey = (
                        d.pinakes().base().to_string(),
                        feed_tags.clone(),
                        rules.tags_match.clone(),
                        rules.reach.clone(),
                        viewer.clone(),
                    );
                    let cached_fresh = phone_net_cache()
                        .lock()
                        .expect("phone net cache")
                        .get(&cache_key)
                        .filter(|(at, _, _, _)| at.elapsed() < PHONE_NET_CACHE_TTL)
                        .cloned();
                    let fetched = if let Some((_, cards, has_more, empty_note)) = cached_fresh {
                        Ok((cards, has_more, empty_note))
                    } else if rules.reach == "wot"
                        && pm_pubky::pinakes::is_wot_reach_refused(d.pinakes().base())
                    {
                        Err("This Pinakes server doesn\u{2019}t support My network yet.".to_string())
                    } else {
                        let pinakes_reach = match rules.reach.as_str() {
                            "all" => None,
                            "wot" => Some("wot_2".to_string()),
                            other => Some(other.to_string()),
                        };
                        let q = SearchQuery {
                            tags: Some(feed_tags.join(",")),
                            match_: (rules.tags_match == "all").then(|| "all".into()),
                            reach: pinakes_reach,
                            viewer: viewer.clone(),
                            limit: Some(100),
                            ..Default::default()
                        };
                        match tokio::time::timeout(std::time::Duration::from_secs(4), d.pinakes().search(&q))
                            .await
                        {
                            Ok(Ok(page)) => {
                                let has_more = page.cursor.is_some() || page.reach_truncated;
                                let cards: Vec<_> = page
                                    .items
                                    .into_iter()
                                    .filter(|c| {
                                        matches!(
                                            c.type_.as_deref(),
                                            Some("MusicRecording" | "MusicComposition")
                                        )
                                    })
                                    .collect();
                                let mut cache_empty_wot = true;
                                let empty_note = if rules.reach == "wot" && cards.is_empty() && !has_more {
                                    if let Some(me) = viewer.as_deref() {
                                        match pm_pubky::discovery::empty_wot_note(
                                            d.nexus(),
                                            me,
                                            l.following.values().any(|f| f.on),
                                            std::time::Duration::from_millis(if cfg!(test) {
                                                500
                                            } else {
                                                3000
                                            }),
                                        )
                                        .await
                                        {
                                            Ok(note) => Some(note),
                                            Err(err_note) => {
                                                cache_empty_wot = false;
                                                Some(err_note)
                                            }
                                        }
                                    } else {
                                        None
                                    }
                                } else {
                                    None
                                };
                                if cache_empty_wot {
                                    let mut g = phone_net_cache().lock().expect("phone net cache");
                                    g.retain(|_, (at, _, _, _)| at.elapsed() < PHONE_NET_CACHE_KEEP);
                                    g.insert(
                                        cache_key.clone(),
                                        (
                                            std::time::Instant::now(),
                                            cards.clone(),
                                            has_more,
                                            empty_note.clone(),
                                        ),
                                    );
                                }
                                Ok((cards, has_more, empty_note))
                            }
                            Ok(Err(e))
                                if rules.reach == "wot" && pm_pubky::pinakes::wot_reach_refused(&e) =>
                            {
                                pm_pubky::pinakes::remember_wot_reach_refused(d.pinakes().base());
                                Err("This Pinakes server doesn\u{2019}t support My network yet.".to_string())
                            }
                            Ok(Err(e)) => Err(format!("Pubky did not answer: {e}")),
                            Err(_) => Err("Pubky timed out".to_string()),
                        }
                    };
                    let stale_fallback = match fetched {
                        Ok(ok) => Some(ok),
                        Err(err_msg) => {
                            let stale = phone_net_cache()
                                .lock()
                                .expect("phone net cache")
                                .get(&cache_key)
                                .cloned();
                            match stale {
                                Some((at, cards, has_more, _)) => {
                                    network_note = Some(format!(
                                        "Pubky did not answer ({err_msg}): showing what it found {} minutes ago",
                                        at.elapsed().as_secs() / 60
                                    ));
                                    Some((cards, has_more, network_note.clone()))
                                }
                                None => {
                                    network_note = Some(err_msg);
                                    None
                                }
                            }
                        }
                    };
                    if let Some((mut song_cards, has_more, empty_note)) = stale_fallback {
                        let total_songs = song_cards.len();
                        if total_songs > net_limit {
                            network_note = Some(format!(
                                "Showing the first {net_limit} network songs of {total_songs}"
                            ));
                            song_cards.truncate(net_limit);
                        } else if has_more {
                            network_note = Some(format!("Showing the first {total_songs} network songs"));
                        } else if network_note.is_none() {
                            network_note = empty_note;
                        }
                        for card in song_cards {
                            let k = norm_url(&card.uri);
                            let svc_hit = std::iter::once(card.uri.as_str())
                                .chain(card.also_on.iter().map(|a| a.uri.as_str()))
                                .find_map(|u| {
                                    let (svc, kind, sid) = item::service_item_of_url(u)?;
                                    (kind == "track"
                                        && ((svc == "tidal" && tidal_on) || (svc == "qobuz" && qobuz_on)))
                                        .then_some((svc, sid))
                                });
                            let local_s = by_url.get(&k).copied().cloned();
                            let (plays_from, stream_uri, reason) = if local_s.is_some() {
                                (
                                    Some(json!({ "service": "library", "label": "This phone" })),
                                    None,
                                    None,
                                )
                            } else if let Some((svc, ref sid)) = svc_hit {
                                (
                                    Some(json!({ "service": svc, "label": service_label(svc) })),
                                    Some(format!("{svc}:track:{sid}")),
                                    None,
                                )
                            } else {
                                (None, None, Some("Not on your connected services".into()))
                            };
                            let mut sites = Vec::new();
                            if local_s.is_some() {
                                sites.push("This phone".into());
                            }
                            if let Some((svc, _)) = &svc_hit {
                                sites.push(service_label(svc));
                            }
                            let ut = user_tags.get(&k).map(|(_, set)| set.clone()).unwrap_or_default();
                            let net_tags: HashSet<String> = if rules.tags_match == "all" {
                                rules.tags.iter().map(|t| norm_tag(t)).collect()
                            } else {
                                HashSet::new()
                            };
                            if let Some(existing) = by_key.get_mut(&k) {
                                existing.from_network = true;
                                existing.network_tags.extend(net_tags);
                                if existing.title.is_none() {
                                    existing.title = card.name.clone();
                                }
                                if existing.artist.is_none() {
                                    existing.artist = card.artist_hint();
                                }
                                if existing.image.is_none() {
                                    existing.image = card.image.filter(|i| i.starts_with("https://"));
                                }
                            } else {
                                by_key.insert(
                                    k.clone(),
                                    Cand {
                                        uri: card.uri.clone(),
                                        title: card.name.clone(),
                                        artist: card.artist_hint(),
                                        year: None,
                                        image: card.image.filter(|i| i.starts_with("https://")),
                                        duration_ms: None,
                                        song: local_s,
                                        stream_uri,
                                        plays_from,
                                        reason,
                                        sites,
                                        tags: ut,
                                        suggested_tags: Vec::new(),
                                        network_tags: net_tags,
                                        from_network: true,
                                        bookmarked: bm_urls.contains_key(&k),
                                        service_lookup: svc_hit.clone(),
                                    },
                                );
                            }
                        }
                    }
                }
            } else {
                network_note = Some("Pubky unavailable on this phone".into());
            }
        }
    }

    // 4. Filter candidates by tag/reach first; hydrate TIDAL/Qobuz metadata BEFORE rules,
    // exclusions, or sort when any of them needs title/artist/duration (`b6`, `c M7`).
    let excl_artists: HashSet<String> = rules
        .exclude
        .artists
        .iter()
        .map(|a| a.trim().to_lowercase())
        .filter(|a| !a.is_empty())
        .collect();
    let want_tags: Vec<String> = rules.tags.iter().map(|t| norm_tag(t)).collect();
    let now_unix = pm_pubky::ids::now_micros() / 1_000_000;
    let mut unchecked = 0usize;

    let mut tag_matched: Vec<Cand> = by_key
        .into_values()
        .chain(extra_cands)
        .filter(|c| {
            if rules.reach == "suggested" {
                !want_tags.is_empty()
                    && if rules.tags_match == "all" {
                        want_tags
                            .iter()
                            .all(|w| c.suggested_tags.iter().any(|s| norm_tag(s) == *w))
                    } else {
                        want_tags
                            .iter()
                            .any(|w| c.suggested_tags.iter().any(|s| norm_tag(s) == *w))
                    }
            } else {
                reach_matches_tags(rules, &want_tags, c.from_network, &c.tags, &c.network_tags)
            }
        })
        .collect();

    // Fill cached metadata synchronously for all tag-matched candidates first.
    for c in &mut tag_matched {
        if let Some((svc, sid)) = c.service_lookup.as_ref() {
            if let Some((title, artist, image, duration_ms)) = item::cached_service_track_now(svc, sid) {
                if c.title.is_none() {
                    c.title = Some(title);
                }
                if c.artist.is_none() {
                    c.artist = artist;
                }
                if c.image.is_none() {
                    c.image = image;
                }
                if c.duration_ms.is_none() {
                    c.duration_ms = duration_ms;
                }
            }
        }
    }

    let needs_artist = rules.rules.iter().any(|r| r.field == "artist") || !excl_artists.is_empty();
    let needs_title = rules.sort == "title";
    let needs_duration = rules.minutes.is_some_and(|m| m > 0);
    let mut bg_remaining: Vec<(String, String)> = Vec::new();
    let mut bg_seen: HashSet<(String, String)> = HashSet::new();
    let pre_all: Vec<(usize, String, String)> = tag_matched
        .iter()
        .enumerate()
        .filter_map(|(idx, c)| {
            ((needs_artist && c.artist.is_none())
                || (needs_title && c.title.is_none())
                || (needs_duration && c.duration_ms.is_none()))
            .then_some(c.service_lookup.as_ref())
            .flatten()
            .filter(|(svc, sid)| !item::recently_failed_service_track(svc, sid))
            .map(|(svc, sid)| (idx, (*svc).to_string(), sid.clone()))
        })
        .collect();
    if !pre_all.is_empty() {
        let (head, tail) = if pre_all.len() > 50 {
            pre_all.split_at(50)
        } else {
            (pre_all.as_slice(), &[][..])
        };
        let unfinished = hydrate_cands(p, &mut tag_matched, head.to_vec()).await;
        for (svc, sid) in unfinished
            .into_iter()
            .chain(tail.iter().map(|(_, svc, sid)| (svc.clone(), sid.clone())))
        {
            if bg_seen.insert((svc.clone(), sid.clone())) {
                bg_remaining.push((svc, sid));
            }
        }
    }

    let mut kept: Vec<Cand> = Vec::new();
    for c in tag_matched {
        match entry_keeps(rules, &excl_artists, &c, now_unix) {
            Check::Yes => kept.push(c),
            Check::Unknown => unchecked += 1,
            Check::No => {}
        }
    }

    let matched = kept.len();
    match rules.sort.as_str() {
        "most_played" | "least_recent" => kept.sort_by_key(|c| c.song.is_none()),
        "newest" => kept.sort_by_key(|c| (std::cmp::Reverse(c.year.unwrap_or(0)), c.song.is_none())),
        "title" => kept.sort_by_key(|c| {
            let empty = c.title.as_deref().map(str::trim).is_none_or(str::is_empty);
            (empty, c.title.as_deref().unwrap_or_default().to_lowercase())
        }),
        _ => {
            if kept.len() > 1 {
                let mut buf = [0u8; 8];
                for i in (1..kept.len()).rev() {
                    if getrandom::fill(&mut buf).is_ok() {
                        let j = (u64::from_le_bytes(buf) as usize) % (i + 1);
                        kept.swap(i, j);
                    }
                }
            }
        }
    }
    kept.truncate(rules.limit);
    if let Some(min) = rules.minutes.filter(|m| *m > 0) {
        let budget = u64::from(min) * 60_000;
        let mut total = 0u64;
        let mut n = 0;
        for c in &kept {
            if total >= budget {
                break;
            }
            total += c.duration_ms.unwrap_or(240_000);
            n += 1;
        }
        kept.truncate(n.max(1));
    }

    // Fill titles, artists, covers, and durations for kept TIDAL / Qobuz songs (`c1`).
    let lookups_all: Vec<(usize, String, String)> = kept
        .iter()
        .enumerate()
        .filter_map(|(idx, c)| {
            (c.title.is_none() || c.image.is_none() || c.duration_ms.is_none())
                .then_some(c.service_lookup.as_ref())
                .flatten()
                .filter(|(svc, sid)| !item::recently_failed_service_track(svc, sid))
                .map(|(svc, sid)| (idx, (*svc).to_string(), sid.clone()))
        })
        .collect();
    if !lookups_all.is_empty() {
        let (head, tail) = if lookups_all.len() > 50 {
            lookups_all.split_at(50)
        } else {
            (lookups_all.as_slice(), &[][..])
        };
        let unfinished = hydrate_cands(p, &mut kept, head.to_vec()).await;
        for (svc, sid) in unfinished
            .into_iter()
            .chain(tail.iter().map(|(_, svc, sid)| (svc.clone(), sid.clone())))
        {
            if bg_seen.insert((svc.clone(), sid.clone())) {
                bg_remaining.push((svc, sid));
            }
        }
    }
    if !bg_remaining.is_empty() {
        let p_bg = p.clone();
        tokio::spawn(async move {
            let _ = futures_util::stream::iter(bg_remaining)
                .map(|(svc, sid)| {
                    let p = p_bg.clone();
                    async move { item::cached_service_track(&p, &svc, &sid).await }
                })
                .buffer_unordered(8)
                .collect::<Vec<_>>()
                .await;
        });
    }

    let items: Vec<Value> = kept
        .iter()
        .map(|c| {
            let mut tags: Vec<&String> = c.tags.iter().collect();
            tags.sort();
            json!({
                "uri": c.uri,
                "title": c.title,
                "artist": c.artist,
                "year": c.year,
                "image": c.image,
                "duration_ms": c.duration_ms,
                "track": c.song.as_ref().map(|s| {
                    let mut v = s.track();
                    if v["duration_ms"].as_u64() == Some(0) {
                        v["duration_ms"] = Value::Null;
                    }
                    v
                }),
                "track_id": c.song.as_ref().map(|s| s.id),
                "stream_uri": c.stream_uri,
                "plays_from": c.plays_from,
                "reason": c.reason,
                "sources": [],
                "sites": c.sites,
                "tags": tags,
                "suggested": c.suggested_tags,
                "page": c.uri,
            })
        })
        .collect();
    let tracks: Vec<Value> = kept
        .iter()
        .filter_map(|c| {
            c.song.as_ref().map(|s| {
                let mut v = s.track();
                if v["duration_ms"].as_u64() == Some(0) {
                    v["duration_ms"] = Value::Null;
                }
                v
            })
        })
        .collect();

    json!({
        "matched": matched,
        "tracks": tracks,
        "items": items,
        "unchecked": unchecked,
        "network": [],
        "network_note": network_note,
    })
}

#[cfg(test)]
mod my_network_phone_tests {
    use super::super::{data, tags, Config, Phone, TidalConf};
    use super::{preview, tracks};
    use axum::{
        body::to_bytes,
        extract::{Path, Query, State},
        http::StatusCode,
        response::{IntoResponse, Response},
        routing::{get, post},
        Json, Router,
    };
    use pm_pubky::smart_rules::Rules;
    use serde_json::{json, Value};
    use std::collections::HashMap;
    use std::sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    };

    async fn read_json(resp: Response) -> (StatusCode, Value) {
        let st = resp.status();
        let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        (st, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    #[tokio::test]
    async fn phone_wot_caches_remembers_refusal_keeps_unknown_and_populates_picker_network() {
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const ANA: &str = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
        const BEN: &str = "bgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const STRANGER: &str = "agjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const SONG_URI: &str = "https://tidal.com/track/42";

        let search_hits = Arc::new(AtomicUsize::new(0));
        let refuse_wot = Arc::new(AtomicBool::new(false));
        let reach_404 = Arc::new(AtomicBool::new(false));
        let user_mode = Arc::new(Mutex::new(String::from("not_found")));
        let seen_reaches = Arc::new(Mutex::new(Vec::<Option<String>>::new()));

        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let mock = Router::new()
            .route(
                "/v1/search",
                get({
                    let search_hits = search_hits.clone();
                    let refuse_wot = refuse_wot.clone();
                    let seen_reaches = seen_reaches.clone();
                    move |Query(q): Query<HashMap<String, String>>| {
                        let search_hits = search_hits.clone();
                        let refuse_wot = refuse_wot.clone();
                        let seen_reaches = seen_reaches.clone();
                        async move {
                            search_hits.fetch_add(1, Ordering::SeqCst);
                            seen_reaches.lock().unwrap().push(q.get("reach").cloned());
                            if refuse_wot.load(Ordering::SeqCst) {
                                return (
                                    StatusCode::BAD_REQUEST,
                                    Json(json!({"error": "wot_2 is not supported"})),
                                )
                                    .into_response();
                            }
                            if q.get("tags").map(String::as_str).is_some_and(|t| t.starts_with("emptytag")) {
                                return Json(json!({"items": []})).into_response();
                            }
                            Json(json!({
                                "items": [{
                                    "id": "pw1",
                                    "uri": SONG_URI,
                                    "status": "ok",
                                    "type": "MusicRecording",
                                    "name": "Phone Network Dub",
                                    "artist": "Net"
                                }]
                            }))
                            .into_response()
                        }
                    }
                }),
            )
            .route(
                "/nexus/v0/stream/resources/by_ids",
                post(|| async {
                    Json(json!([{
                        "resource": {"id": "r1", "uri": SONG_URI},
                        "tags": [
                            {"label": "dub", "taggers": [ANA], "taggers_count": 1},
                            {"label": "idm", "taggers": [BEN], "taggers_count": 1},
                            {"label": "pop", "taggers": [STRANGER], "taggers_count": 1}
                        ]
                    }]))
                }),
            )
            .route(
                "/nexus/v0/stream/users/by_ids",
                post(|| async {
                    Json(json!([
                        {"details": {"id": ANA, "name": "Ana", "links": []}, "relationship": {"following": true, "followed_by": false}},
                        {"details": {"id": BEN, "name": "Ben", "links": []}, "relationship": {"following": false, "followed_by": false}},
                        {"details": {"id": STRANGER, "name": "Str", "links": []}, "relationship": {"following": false, "followed_by": false}}
                    ]))
                }),
            )
            .route(
                "/nexus/v1/user/{id}/reach-set",
                get({
                    let reach_404 = reach_404.clone();
                    move || {
                        let reach_404 = reach_404.clone();
                        async move {
                            if reach_404.load(Ordering::SeqCst) {
                                return (StatusCode::NOT_FOUND, "not found").into_response();
                            }
                            Json(json!({"authors": [ANA, BEN], "truncated": false})).into_response()
                        }
                    }
                }),
            )
            .route(
                "/nexus/v0/user/{id}",
                get({
                    let user_mode = user_mode.clone();
                    move || {
                        let user_mode = user_mode.clone();
                        async move {
                            let mode = user_mode.lock().unwrap().clone();
                            match mode.as_str() {
                                "error" => (
                                    StatusCode::INTERNAL_SERVER_ERROR,
                                    Json(json!({"error": "nexus down"})),
                                )
                                    .into_response(),
                                "timeout" => {
                                    tokio::time::sleep(std::time::Duration::from_millis(800)).await;
                                    Json(json!({
                                        "details": {"id": ME, "name": "Me", "links": []},
                                        "counts": {"followers": 0, "following": 2}
                                    }))
                                    .into_response()
                                }
                                "nobody" => Json(json!({
                                    "details": {"id": ME, "name": "Me", "links": []},
                                    "counts": {"followers": 0, "following": 0}
                                }))
                                .into_response(),
                                "follows" => Json(json!({
                                    "details": {"id": ME, "name": "Me", "links": []},
                                    "counts": {"followers": 0, "following": 2}
                                }))
                                .into_response(),
                                _ => (StatusCode::NOT_FOUND, Json(json!({"error": "not found"})))
                                    .into_response(),
                            }
                        }
                    }
                }),
            );
        tokio::spawn(async move { axum::serve(l, mock).await.unwrap() });

        let disc = Arc::new(pm_pubky::Discovery::new(
            pm_pubky::PinakesClient::new(&pm_pubky::PmPubkyConfig {
                pinakes_base: format!("http://127.0.0.1:{port}"),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
            pm_pubky::NexusClient::new(&pm_pubky::PmPubkyConfig {
                nexus_base: format!("http://127.0.0.1:{port}/nexus"),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
        ));

        let dir = tempfile::tempdir().unwrap();
        let p = Phone::new(Config {
            dir: dir.path().join("data"),
            cache: dir.path().join("cache"),
            version: "0".into(),
            pubky: Some(ME.into()),
            tidal: TidalConf {
                auth_base: "http://127.0.0.1:9".into(),
                login_base: "http://127.0.0.1:9".into(),
                v1_base: "http://127.0.0.1:9".into(),
                browser: None,
                device: None,
            },
        })
        .unwrap();
        let p_cloned = p.clone();
        data::TEST_DISCOVERY
            .scope(disc, async {
                let run_preview = |rules_val: Value| {
                    let p = p_cloned.clone();
                    async move {
                        let r: Rules = serde_json::from_value(rules_val).unwrap();
                        read_json(preview(State(p), Json(r)).await).await
                    }
                };

                // 1. Phone `reach=wot` queries `wot_2` and caches second preview
                let (st, p1) = run_preview(json!({"reach": "wot", "tags": ["dub"]})).await;
                assert_eq!(st, StatusCode::OK, "{p1}");
                assert_eq!(p1["matched"], 1);
                assert_eq!(search_hits.load(Ordering::SeqCst), 1);
                let (st2, p2) = run_preview(json!({"reach": "wot", "tags": ["dub"]})).await;
                assert_eq!(st2, StatusCode::OK, "{p2}");
                assert_eq!(
                    search_hits.load(Ordering::SeqCst),
                    1,
                    "repeat phone preview hits cache"
                );

                // 2. Empty `wot`: user not found, Nexus error/timeout (uncached -> immediate recovery), and follows nobody
                let (st_e, pe) = run_preview(json!({"reach": "wot", "tags": ["emptytag"]})).await;
                assert_eq!(st_e, StatusCode::OK, "{pe}");
                assert!(
                    pe["network_note"]
                        .as_str()
                        .unwrap_or("")
                        .contains("user not found"),
                    "{pe}"
                );

                *user_mode.lock().unwrap() = "error".into();
                let (st_err, pe_err) = run_preview(json!({"reach": "wot", "tags": ["emptytagerr"]})).await;
                assert_eq!(st_err, StatusCode::OK, "{pe_err}");
                assert!(
                    pe_err["network_note"]
                        .as_str()
                        .unwrap_or("")
                        .contains("Pubky did not answer"),
                    "phone Nexus error must report Pubky did not answer: {pe_err}"
                );
                *user_mode.lock().unwrap() = "nobody".into();
                let (st_nb, pe_nb) = run_preview(json!({"reach": "wot", "tags": ["emptytagerr"]})).await;
                assert_eq!(st_nb, StatusCode::OK, "{pe_nb}");
                assert!(
                    pe_nb["network_note"]
                        .as_str()
                        .unwrap_or("")
                        .contains("follows nobody"),
                    "phone immediate retry after Nexus recovery must report follows nobody: {pe_nb}"
                );

                *user_mode.lock().unwrap() = "timeout".into();
                let (st_to, pe_to) = run_preview(json!({"reach": "wot", "tags": ["emptytagto"]})).await;
                assert_eq!(st_to, StatusCode::OK, "{pe_to}");
                assert!(
                    pe_to["network_note"]
                        .as_str()
                        .unwrap_or("")
                        .contains("Pubky did not answer in time"),
                    "phone Nexus timeout must report Pubky did not answer in time: {pe_to}"
                );
                *user_mode.lock().unwrap() = "follows".into();
                let (st_fl, pe_fl) = run_preview(json!({"reach": "wot", "tags": ["emptytagto"]})).await;
                assert_eq!(st_fl, StatusCode::OK, "{pe_fl}");
                assert_eq!(
                    pe_fl["network_note"].as_str(),
                    Some("Your network has no music with these tags yet."),
                    "phone immediate retry after Nexus timeout must report empty network: {pe_fl}"
                );

                // 3. Phone picker `/v1/tags/suggestions` lists `following` then `network` (`ReachSet`), ignores out-of-reach,
                // and keeps `following` with empty `network` when `reach-set` returns 404 for an uncached viewer
                let tq: tags::TagQuery = serde_json::from_value(json!({ "uri": SONG_URI })).unwrap();
                let (sts, sug) = read_json(tags::suggestions(State(p_cloned.clone()), Query(tq)).await).await;
                assert_eq!(sts, StatusCode::OK, "{sug}");
                assert_eq!(sug["following"][0]["label"], "dub", "{sug}");
                assert_eq!(sug["network"][0]["label"], "idm", "{sug}");
                assert_eq!(sug["network"].as_array().unwrap().len(), 1, "{sug}");

                reach_404.store(true, Ordering::SeqCst);
                let dir404 = tempfile::tempdir().unwrap();
                let p_404 = Phone::new(Config {
                    dir: dir404.path().join("data"),
                    cache: dir404.path().join("cache"),
                    version: "0".into(),
                    pubky: Some(ANA.into()),
                    tidal: TidalConf {
                        auth_base: "http://127.0.0.1:9".into(),
                        login_base: "http://127.0.0.1:9".into(),
                        v1_base: "http://127.0.0.1:9".into(),
                        browser: None,
                        device: None,
                    },
                })
                .unwrap();
                let tq_404: tags::TagQuery = serde_json::from_value(json!({ "uri": SONG_URI })).unwrap();
                let (sts_404, sug_404) =
                    read_json(tags::suggestions(State(p_404), Query(tq_404)).await).await;
                assert_eq!(sts_404, StatusCode::OK, "{sug_404}");
                assert_eq!(sug_404["following"][0]["label"], "dub", "{sug_404}");
                assert!(
                    sug_404["network"].as_array().unwrap().is_empty(),
                    "404 reach-set must keep following and return empty network: {sug_404}"
                );
                reach_404.store(false, Ordering::SeqCst);

                // 4. Refused `wot_2` is remembered per Pinakes address without falling back to `everyone`
                refuse_wot.store(true, Ordering::SeqCst);
                let before = search_hits.load(Ordering::SeqCst);
                let (_, pr1) = run_preview(json!({"reach": "wot", "tags": ["techno"]})).await;
                assert!(
                    pr1["network_note"].as_str().unwrap_or("").contains("My network"),
                    "{pr1}"
                );
                assert_eq!(search_hits.load(Ordering::SeqCst), before + 1);
                let (_, pr2) = run_preview(json!({"reach": "wot", "tags": ["jungle"]})).await;
                assert!(
                    pr2["network_note"].as_str().unwrap_or("").contains("My network"),
                    "{pr2}"
                );
                assert_eq!(search_hits.load(Ordering::SeqCst), before + 1);
                assert!(
                    seen_reaches
                        .lock()
                        .unwrap()
                        .iter()
                        .all(|r| r.as_deref() == Some("wot_2")),
                    "phone must never fall back to reach=None: {:?}",
                    *seen_reaches.lock().unwrap()
                );

                // 5. Unknown reach saved in `data::Local` stays unchanged and says it can't fill it
                data::change(&p_cloned, |l| {
                    l.smart.insert(
                        "legacy-fut".into(),
                        data::StoredSmart {
                            id: "legacy-fut".into(),
                            name: "Future".into(),
                            rules: serde_json::from_value(json!({"reach": "future_reach", "tags": ["dub"]}))
                                .unwrap(),
                            updated_at: 1,
                        },
                    );
                })
                .unwrap();
                let (st_tr, tr) =
                    read_json(tracks(State(p_cloned.clone()), Path("legacy-fut".into())).await).await;
                assert_eq!(st_tr, StatusCode::OK, "{tr}");
                assert_eq!(tr["playlist"]["reach"], "future_reach");
                assert_eq!(tr["matched"], 0);
                assert!(
                    tr["network_note"]
                        .as_str()
                        .unwrap_or("")
                        .contains("can\u{2019}t fill"),
                    "{tr}"
                );
            })
            .await;
    }
}
