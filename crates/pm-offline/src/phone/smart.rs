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
    let mut should_sync = false;
    if let Err(e) = data::change(&p, |l| {
        let Some(mut cur) = l.smart.get(&id).cloned() else {
            return;
        };
        l.smart_synced = true;
        let now = pm_pubky::ids::now_micros();
        let was_synced = cur.rules.reach != "suggested";
        let now_synced = rules.reach != "suggested";
        if let Some(n) = validated_name {
            cur.name = n;
        }
        cur.rules = rules;
        cur.updated_at = now;
        let was_tombstoned = l.smart_deleted.contains_key(&id)
            || l.smart_extra.get(&id).and_then(|v| v.get("deleted_at")).is_some();
        should_sync = was_synced || now_synced;
        if now_synced && was_tombstoned {
            // Reusing an id whose tombstone is already recorded in `prefs.json` / `smart_deleted`
            // would cause the next sync to delete it again; promote to a fresh id and keep the
            // tombstone on the old id.
            l.smart.remove(&id);
            let mut ts = now;
            let new_id = loop {
                let cand = pm_pubky::ids::timestamp_id(ts);
                if cand != id
                    && !l.smart.contains_key(&cand)
                    && !l.smart_deleted.contains_key(&cand)
                    && !l.smart_extra.contains_key(&cand)
                {
                    break cand;
                }
                ts = ts.saturating_add(1);
            };
            cur.id = new_id.clone();
            cur.updated_at = ts;
            updated = Some(cur.clone());
            l.smart.insert(new_id.clone(), cur);
            data::queue_smart_op(l, new_id, ts);
        } else {
            updated = Some(cur.clone());
            l.smart.insert(id.clone(), cur);
            if now_synced {
                data::queue_smart_op(l, id.clone(), now);
            } else if was_synced {
                l.smart_deleted.insert(id.clone(), now);
                data::queue_smart_op(l, id.clone(), now);
            }
        }
    }) {
        return data::not_kept(e);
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
    let eval = evaluate(&p, &l, &s.rules).await;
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
    let mut seen_key_to_cand: HashMap<String, String> = HashMap::new();

    // 1. Local phone songs + own tags
    for s in &local_songs {
        let uri = s.canonical.clone().unwrap_or_else(|| format!("track:{}", s.id));
        let k = norm_url(&uri);
        let ut: HashSet<String> = user_tags.get(&k).map(|(_, set)| set.clone()).unwrap_or_default();
        let artist_refs: Vec<&str> = s.artists.iter().map(String::as_str).collect();
        let skeys = super::suggested::song_keys(l, &uri);
        for sk in &skeys {
            seen_key_to_cand.entry(sk.clone()).or_insert_with(|| k.clone());
        }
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
            suggested_tags: super::suggested::tags_for_sources_excluding(l, &[("song", &uri)], &artist_refs)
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
        if pm_pubky::schemas::post_uri(&orig_uri).is_some() {
            continue;
        }
        let skeys = super::suggested::song_keys(l, &orig_uri);
        if let Some(existing_k) = by_key
            .contains_key(&k_url)
            .then_some(k_url.clone())
            .or_else(|| skeys.iter().find_map(|sk| seen_key_to_cand.get(sk).cloned()))
        {
            if let Some(cand) = by_key.get_mut(&existing_k) {
                cand.tags.extend(tags);
                cand.bookmarked |= bm_urls.contains_key(&k_url);
            }
            for sk in skeys {
                seen_key_to_cand.entry(sk).or_insert_with(|| existing_k.clone());
            }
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
            for sk in skeys {
                seen_key_to_cand.entry(sk).or_insert_with(|| k_url.clone());
            }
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
            for sk in skeys {
                seen_key_to_cand.entry(sk).or_insert_with(|| k_url.clone());
            }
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

    // 1b. Suggested-tagged track URIs in suggested_cache (wanted/opened/bookmarked service tracks),
    // deduplicated by URI, MBID, and ISRC via `song_keys` and filtered against stored artist names.
    if rules.reach == "suggested" && super::suggested::enabled(l) {
        let mut cache_entries: Vec<(&String, &super::data::StoredSuggested)> = l
            .suggested_cache
            .iter()
            .filter(|(_, row)| row.status == "ok" && row.kind == "track")
            .collect();
        cache_entries.sort_by(|a, b| a.0.cmp(b.0));

        for (uri, row) in cache_entries {
            let k_url = norm_url(uri);
            let skeys = super::suggested::song_keys(l, uri);
            if by_key.contains_key(&k_url) || skeys.iter().any(|sk| seen_key_to_cand.contains_key(sk)) {
                continue;
            }
            let artist_refs: Vec<&str> = row.artist_names.iter().map(String::as_str).collect();
            let stags: Vec<String> =
                super::suggested::tags_for_sources_excluding(l, &[("song", uri)], &artist_refs)
                    .into_iter()
                    .map(|t| t.label)
                    .collect();
            if stags.is_empty() {
                continue;
            }
            for sk in skeys {
                seen_key_to_cand.entry(sk).or_insert_with(|| k_url.clone());
            }
            let (stream_uri, plays_from, reason, sites, service_lookup) = match item::service_item_of_url(uri)
            {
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
            };
            by_key.insert(
                k_url.clone(),
                Cand {
                    uri: uri.clone(),
                    title: None,
                    artist: (!row.artist_names.is_empty()).then(|| row.artist_names.join(", ")),
                    year: None,
                    image: None,
                    duration_ms: None,
                    song: None,
                    stream_uri,
                    plays_from,
                    reason,
                    sites,
                    tags: HashSet::new(),
                    suggested_tags: stags,
                    network_tags: HashSet::new(),
                    from_network: false,
                    bookmarked: bm_urls.contains_key(&k_url),
                    service_lookup,
                },
            );
        }
    }

    // 3. Network Pinakes tags when reach != "me" and != "suggested" (`smart_network.rs` alignment, `c3`)
    let mut network_note: Option<String> = None;
    if !matches!(rules.reach.as_str(), "me" | "suggested") && !rules.tags.is_empty() {
        let viewer = match rules.reach.as_str() {
            "all" => None,
            _ => match p.pubky.clone() {
                Some(k) => Some(k),
                None => {
                    network_note = Some("Sign in with Pubky to use tags from people you follow".into());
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
                    let q = SearchQuery {
                        tags: Some(feed_tags.join(",")),
                        match_: (rules.tags_match == "all").then(|| "all".into()),
                        reach: (rules.reach != "all").then(|| rules.reach.clone()),
                        viewer,
                        limit: Some(100),
                        ..Default::default()
                    };
                    match tokio::time::timeout(std::time::Duration::from_secs(4), d.pinakes().search(&q))
                        .await
                    {
                        Ok(Ok(page)) => {
                            let has_more = page.cursor.is_some() || page.reach_truncated;
                            let mut song_cards: Vec<_> = page
                                .items
                                .into_iter()
                                .filter(|c| {
                                    matches!(c.type_.as_deref(), Some("MusicRecording" | "MusicComposition"))
                                })
                                .collect();
                            let total_songs = song_cards.len();
                            if total_songs > net_limit {
                                network_note = Some(format!(
                                    "Showing the first {net_limit} network songs of {total_songs}"
                                ));
                                song_cards.truncate(net_limit);
                            } else if has_more {
                                network_note = Some(format!("Showing the first {total_songs} network songs"));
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
                        Ok(Err(e)) => network_note = Some(format!("Pubky did not answer: {e}")),
                        Err(_) => network_note = Some("Pubky timed out".into()),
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
