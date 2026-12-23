//! Collections from tags ("smart collections") in phone mode: stored in `data.json` & synced
//! to `/priv/pubky.music/prefs.json` (`smart_collections`), sharing rule types, normalization,
//! limits, and sorting rules with `pm-api` via `pm_pubky::smart_rules`.

use super::{data, err, item, qobuz, tidal, Phone};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_pubky::collections_util::checked_name;
use pm_pubky::discovery::MUSIC_TAG;
use pm_pubky::smart_rules::{norm_tag, norm_url, normalize_rules, num_val, service_label, text_val, Rules};
use pm_pubky::SearchQuery;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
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
    let resp = smart_json(&item);
    if let Err(e) = data::change(&p, |l| {
        l.smart.insert(id.clone(), item);
        l.smart_rev = l.smart_rev.wrapping_add(1);
        if !l.pending.iter().any(|op| matches!(op, data::Pending::Smart)) {
            l.pending.push(data::Pending::Smart);
        }
    }) {
        return data::not_kept(e);
    }
    p.data_soon();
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
    if let Err(e) = data::change(&p, |l| {
        let Some(cur) = l.smart.get_mut(&id) else {
            return;
        };
        if let Some(n) = validated_name {
            cur.name = n;
        }
        cur.rules = rules;
        cur.updated_at = pm_pubky::ids::now_micros();
        updated = Some(cur.clone());
        l.smart_rev = l.smart_rev.wrapping_add(1);
        if !l.pending.iter().any(|op| matches!(op, data::Pending::Smart)) {
            l.pending.push(data::Pending::Smart);
        }
    }) {
        return data::not_kept(e);
    }
    let Some(s) = updated else {
        return err(StatusCode::NOT_FOUND, "Smart collection not found");
    };
    p.data_soon();
    Json(smart_json(&s)).into_response()
}

/// `DELETE /v1/smart/{id}`.
pub(crate) async fn delete(State(p): State<Arc<Phone>>, Path(id): Path<String>) -> Response {
    let mut removed = false;
    if let Err(e) = data::change(&p, |l| {
        if l.smart.remove(&id).is_some() {
            removed = true;
            l.smart_rev = l.smart_rev.wrapping_add(1);
            if !l.pending.iter().any(|op| matches!(op, data::Pending::Smart)) {
                l.pending.push(data::Pending::Smart);
            }
        }
    }) {
        return data::not_kept(e);
    }
    if !removed {
        return err(StatusCode::NOT_FOUND, "Smart collection not found");
    }
    p.data_soon();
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

async fn evaluate(p: &Phone, l: &data::Local, rules: &Rules) -> Value {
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
        ent.1.insert(t.label.clone());
    }
    let bm_urls: HashSet<String> = l.bookmarks.keys().map(|u| norm_url(u)).collect();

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
        sites: Vec<String>,
        tags: Vec<String>,
        bookmarked: bool,
    }

    let mut by_key: HashMap<String, Cand> = HashMap::new();

    // 1. Local phone songs + own tags
    for s in &local_songs {
        let uri = s.canonical.clone().unwrap_or_else(|| format!("track:{}", s.id));
        let k = norm_url(&uri);
        let ut: Vec<String> = user_tags
            .get(&k)
            .map(|(_, set)| set.iter().cloned().collect())
            .unwrap_or_default();
        by_key.entry(k.clone()).or_insert(Cand {
            uri,
            title: Some(s.title.clone()),
            artist: (!s.artists.is_empty()).then(|| s.artists.join(", ")),
            year: s.year,
            image: None,
            duration_ms: s.duration_ms,
            song: Some(s.clone()),
            stream_uri: None,
            plays_from: Some(json!({ "service": "library", "label": "This phone" })),
            sites: vec!["This phone".into()],
            tags: ut,
            bookmarked: bm_urls.contains(&k),
        });
    }

    for (k_url, (orig_uri, tags)) in &user_tags {
        if !by_key.contains_key(k_url) {
            if let Some((svc, "track", sid)) = item::service_item_of_url(orig_uri) {
                let on = (svc == "tidal" && tidal_on) || (svc == "qobuz" && qobuz_on);
                by_key.entry(k_url.clone()).or_insert(Cand {
                    uri: orig_uri.clone(),
                    title: None,
                    artist: None,
                    year: None,
                    image: None,
                    duration_ms: None,
                    song: None,
                    stream_uri: on.then(|| format!("{svc}:track:{sid}")),
                    plays_from: on.then(|| json!({ "service": svc, "label": service_label(svc) })),
                    sites: vec![service_label(svc)],
                    tags: tags.iter().cloned().collect(),
                    bookmarked: bm_urls.contains(k_url),
                });
            }
        }
    }

    // 2. Network Pinakes tags when reach != "me"
    let mut network_note: Option<String> = None;
    if rules.reach != "me" && !rules.tags.is_empty() {
        if let Some(d) = data::discovery() {
            let mut tags = vec![MUSIC_TAG.to_string()];
            tags.extend(rules.tags.iter().cloned());
            let q = SearchQuery {
                type_: Some("MusicRecording".into()),
                tags: Some(tags.join(",")),
                reach: Some(rules.reach.clone()),
                viewer: p.pubky.clone(),
                limit: Some(rules.network_limit.unwrap_or(30).clamp(1, 100)),
                ..Default::default()
            };
            match tokio::time::timeout(std::time::Duration::from_secs(4), d.pinakes().search(&q)).await {
                Ok(Ok(page)) => {
                    for card in page.items.into_iter().filter(|c| c.is_ok()) {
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
                        let (plays_from, stream_uri) = if local_s.is_some() {
                            (Some(json!({ "service": "library", "label": "This phone" })), None)
                        } else if let Some((svc, ref sid)) = svc_hit {
                            (
                                Some(json!({ "service": svc, "label": service_label(svc) })),
                                Some(format!("{svc}:track:{sid}")),
                            )
                        } else {
                            (None, None)
                        };
                        let mut sites = Vec::new();
                        if local_s.is_some() {
                            sites.push("This phone".into());
                        }
                        if let Some((svc, _)) = svc_hit {
                            sites.push(service_label(svc));
                        }
                        let mut all_tags = rules.tags.clone();
                        if let Some((_, ut)) = user_tags.get(&k) {
                            for t in ut {
                                if !all_tags.contains(t) {
                                    all_tags.push(t.clone());
                                }
                            }
                        }
                        by_key.entry(k.clone()).or_insert(Cand {
                            uri: card.uri.clone(),
                            title: card.name.clone(),
                            artist: card.artist_hint(),
                            year: None,
                            image: card.image.filter(|i| i.starts_with("https://")),
                            duration_ms: None,
                            song: local_s,
                            stream_uri,
                            plays_from,
                            sites,
                            tags: all_tags,
                            bookmarked: bm_urls.contains(&k),
                        });
                    }
                }
                Ok(Err(e)) => network_note = Some(format!("Pubky did not answer: {e}")),
                Err(_) => network_note = Some("Pubky timed out".into()),
            }
        } else {
            network_note = Some("Pubky unavailable on this phone".into());
        }
    }

    // 3. Filter candidates by shared tag/rule/exclude logic
    let ex_artists: Vec<String> = rules
        .exclude
        .artists
        .iter()
        .map(|a| a.trim().to_lowercase())
        .filter(|a| !a.is_empty())
        .collect();
    let ex_tracks: HashSet<i64> = rules.exclude.tracks.iter().copied().collect();
    let want_tags: Vec<String> = rules.tags.iter().map(|t| norm_tag(t)).collect();
    let all_mode = rules.matches != "any";
    let mut unchecked = 0usize;

    let mut kept: Vec<Cand> = Vec::new();
    for c in by_key.into_values() {
        if let Some(s) = &c.song {
            if ex_tracks.contains(&s.id) {
                continue;
            }
        }
        if let Some(ar) = &c.artist {
            let low = ar.to_lowercase();
            if ex_artists.iter().any(|ex| low.contains(ex)) {
                continue;
            }
        }
        if !want_tags.is_empty() && rules.reach == "me" {
            let matched = if rules.tags_match == "all" {
                want_tags.iter().all(|w| c.tags.contains(w))
            } else {
                want_tags.iter().any(|w| c.tags.contains(w))
            };
            if !matched {
                continue;
            }
        }
        let mut rule_ok = rules.rules.is_empty() || all_mode;
        let mut skip_unknown = false;
        for rule in &rules.rules {
            let res = match rule.field.as_str() {
                "artist" => {
                    let want = text_val(&rule.value);
                    c.artist
                        .as_ref()
                        .map(|a| !want.is_empty() && a.to_lowercase().contains(&want))
                }
                "year" => c.year.map(|y| {
                    let y = i64::from(y);
                    let lo = num_val(&rule.value);
                    let hi = rule.to.as_ref().and_then(num_val);
                    lo.is_none_or(|v| y >= v) && hi.is_none_or(|v| y <= v)
                }),
                "bookmark" | "favourite" => {
                    let want = rule.value.as_bool().unwrap_or(true);
                    Some(c.bookmarked == want)
                }
                "tag" => {
                    let want = norm_tag(rule.value.as_str().unwrap_or_default());
                    Some(!want.is_empty() && c.tags.contains(&want))
                }
                _ => None,
            };
            match res {
                None => {
                    skip_unknown = true;
                }
                Some(b) => {
                    if all_mode && !b {
                        rule_ok = false;
                        break;
                    }
                    if !all_mode && b {
                        rule_ok = true;
                    }
                }
            }
        }
        if skip_unknown && !rule_ok {
            unchecked += 1;
            continue;
        }
        if rule_ok {
            kept.push(c);
        }
    }

    let matched = kept.len();
    match rules.sort.as_str() {
        "title" => kept.sort_by(|a, b| a.title.cmp(&b.title)),
        "newest" => kept.sort_by(|a, b| b.year.cmp(&a.year).then_with(|| a.title.cmp(&b.title))),
        _ => {}
    }
    kept.truncate(rules.limit);

    let items: Vec<Value> = kept
        .iter()
        .map(|c| {
            json!({
                "uri": c.uri,
                "title": c.title,
                "artist": c.artist,
                "year": c.year,
                "image": c.image,
                "duration_ms": c.duration_ms,
                "track": c.song.as_ref().map(|s| s.track()),
                "track_id": c.song.as_ref().map(|s| s.id),
                "stream_uri": c.stream_uri,
                "plays_from": c.plays_from,
                "sources": [],
                "sites": c.sites,
                "tags": c.tags,
                "page": c.uri,
            })
        })
        .collect();
    let tracks: Vec<Value> = kept
        .iter()
        .filter_map(|c| c.song.as_ref().map(|s| s.track()))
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
