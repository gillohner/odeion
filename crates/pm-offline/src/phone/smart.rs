//! Collections from tags ("smart collections") in phone mode: stored in `data.json` & synced
//! to `/priv/pubky.music/prefs.json` (`smart_collections`), sharing rule types, normalization,
//! limits, and sorting rules with `pm-api` via `pm_pubky::smart_rules`.

use super::song_ids::{norm_uri, songs_by_canonical_url, unique_song_by_url};
use super::{data, err, item, qobuz, tidal, ActiveSources, Phone};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use futures_util::StreamExt;
use pm_pubky::collections_util::checked_name;
use pm_pubky::smart_rules::{
    entry_keeps, format_group_reason, norm_tag, normalize_rules, reach_matches_tags, Check, RuleTarget,
    Rules, GROUP_TRACK_CAP,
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

#[derive(Deserialize)]
pub(crate) struct PinSong {
    pub(crate) uri: String,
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

/// `POST /v1/smart/{id}/pin { uri }`: pin one song into a smart collection locally.
pub(crate) async fn pin(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
    Json(b): Json<PinSong>,
) -> Response {
    let uri = b.uri.trim();
    if uri.is_empty() {
        return err(StatusCode::BAD_REQUEST, "uri is required");
    }
    let key = norm_uri(uri);
    let mut updated = None;
    let mut bad_rules = None;
    let mut should_sync = false;
    if let Err(e) = data::change(&p, |l| {
        let Some(mut cur) = l.smart.get(&id).cloned() else {
            return;
        };
        let mut changed = false;
        if !cur.rules.pinned.iter().any(|u| norm_uri(u) == key) {
            cur.rules.pinned.push(uri.to_string());
            changed = true;
        }
        match normalize_rules(cur.rules) {
            Ok(nr) => cur.rules = nr,
            Err(msg) => {
                bad_rules = Some(msg);
                return;
            }
        }
        if changed {
            let now = pm_pubky::smart_prefs::next_timestamp(cur.updated_at);
            cur.updated_at = now;
            should_sync = cur.rules.reach != "suggested";
            if should_sync {
                l.smart_synced = true;
                data::queue_smart_op(l, id.clone(), now);
            }
        }
        updated = Some(cur.clone());
        l.smart.insert(id.clone(), cur);
    }) {
        return data::not_kept(e);
    }
    if let Some(msg) = bad_rules {
        return err(StatusCode::BAD_REQUEST, &msg);
    }
    let Some(s) = updated else {
        return err(StatusCode::NOT_FOUND, "Smart collection not found");
    };
    if should_sync {
        p.data_soon();
    }
    Json(smart_json(&s)).into_response()
}

pub(crate) async fn evaluate_for_suggestions(p: &Arc<Phone>, l: &data::Local, rules: &Rules) -> Value {
    evaluate(p, l, rules).await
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
            "identity_pending": false,
            "network": [],
            "network_note": "This version of Odeion can\u{2019}t fill collections with that choice yet.",
        })
    } else {
        evaluate(&p, &l, &s.rules).await
    };
    let mut body = json!({
        "playlist": smart_json(&s),
        "matched": eval["matched"],
        "tracks": eval["tracks"],
        "items": eval["items"],
        "unchecked": eval["unchecked"],
        "network_note": eval["network_note"],
    });
    if eval["identity_pending"].as_bool() == Some(true) {
        body["identity_pending"] = json!(true);
    }
    Json(body).into_response()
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

#[derive(Default)]
struct Cand {
    uri: String,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    album_id: Option<String>,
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
    why: Option<String>,
    direct_tag_match: bool,
    tagged_by: Vec<pm_pubky::discovery::Tagger>,
    service_lookup: Option<(&'static str, String)>,
    entry_uris: Vec<String>,
    sources: Vec<pm_model::SourceMeta>,
    recording: Option<String>,
    block_lib_join: bool,
}

fn local_library_source_meta(s: &super::songs::Song) -> pm_model::SourceMeta {
    let album_id = s.album_id().map(|a| format!("lib-{a}"));
    pm_model::SourceMeta {
        service: "library".into(),
        name: "This phone".into(),
        url: s.canonical.clone(),
        label: "This phone".into(),
        mode: "full".into(),
        available: true,
        stream_uri: Some(format!("track:{}", s.id)),
        track_id: Some(s.id),
        title: Some(s.title.clone()),
        artist: (!s.artists.is_empty()).then(|| s.artists.join(", ")),
        album: s.album.clone(),
        album_id,
        image: s
            .cover
            .is_some()
            .then(|| s.album_id().map(|a| format!("/v1/library/albums/{a}/cover")))
            .flatten(),
        duration_ms: s.duration_ms.filter(|&d| d > 0),
        year: s.year,
    }
}

#[allow(clippy::too_many_arguments)]
fn cand_source_meta_for_url(
    p: &Phone,
    uri: &str,
    title: Option<&str>,
    artist: Option<&str>,
    album: Option<&str>,
    album_id: Option<&str>,
    image: Option<&str>,
    duration_ms: Option<u64>,
    active: ActiveSources,
) -> Option<pm_model::SourceMeta> {
    let (svc, kind, sid) = item::service_item_of_url(uri)?;
    if kind != "track" {
        return None;
    }
    let on = active.has(svc);
    let cached_now = item::cached_service_track_now_for(p, svc, &sid);
    let cached_disk = p.isrc_cache.entry(uri);
    let cached_name = p.names.get(&super::describe::cache_key(uri));
    let non_empty = |s: Option<String>| s.filter(|v| !v.trim().is_empty());
    let svc_label = item::label(svc).to_string();
    let label = if on {
        svc_label.clone()
    } else {
        format!("{svc_label} · not connected")
    };
    Some(pm_model::SourceMeta {
        service: svc.into(),
        name: svc_label,
        url: Some(uri.to_string()),
        label,
        mode: if on { "full" } else { "none" }.into(),
        available: on,
        stream_uri: on.then(|| item::playable_uri(svc, "track", &sid)).flatten(),
        track_id: None,
        title: non_empty(cached_now.as_ref().map(|m| m.title.clone()))
            .or_else(|| non_empty(cached_disk.as_ref().and_then(|c| c.meta.title.clone())))
            .or_else(|| non_empty(cached_name.as_ref().map(|c| c.title.clone())))
            .or_else(|| title.map(str::to_string)),
        artist: non_empty(cached_now.as_ref().and_then(|m| m.artist.clone()))
            .or_else(|| non_empty(cached_disk.as_ref().and_then(|c| c.meta.artist.clone())))
            .or_else(|| non_empty(cached_name.as_ref().and_then(|c| c.artist.clone())))
            .or_else(|| artist.map(str::to_string)),
        album: non_empty(cached_now.as_ref().and_then(|m| m.album.clone()))
            .or_else(|| non_empty(cached_disk.as_ref().and_then(|c| c.meta.album.clone())))
            .or_else(|| non_empty(cached_name.as_ref().and_then(|c| c.album.clone())))
            .or_else(|| album.map(str::to_string)),
        album_id: non_empty(cached_now.as_ref().and_then(|m| m.album_id.clone()))
            .or_else(|| non_empty(cached_disk.as_ref().and_then(|c| c.meta.album_id.clone())))
            .or_else(|| non_empty(cached_name.as_ref().and_then(|c| c.album_id.clone())))
            .or_else(|| album_id.map(str::to_string)),
        image: non_empty(cached_now.as_ref().and_then(|m| m.image.clone()))
            .or_else(|| non_empty(cached_disk.as_ref().and_then(|c| c.meta.image.clone())))
            .or_else(|| non_empty(cached_name.as_ref().and_then(|c| c.image.clone())))
            .or_else(|| image.map(str::to_string)),
        duration_ms: cached_now
            .as_ref()
            .and_then(|m| m.duration_ms)
            .filter(|&d| d > 0)
            .or_else(|| {
                cached_disk
                    .as_ref()
                    .and_then(|c| c.meta.duration_ms)
                    .filter(|&d| d > 0)
            })
            .or_else(|| {
                cached_name
                    .as_ref()
                    .and_then(|c| c.duration_ms)
                    .filter(|&d| d > 0)
            })
            .or(duration_ms),
        year: None,
    })
}

fn local_song_cand(
    s: &super::songs::Song,
    uri: String,
    recording: Option<String>,
    entry_uris: Vec<String>,
) -> Cand {
    let lib_sm = local_library_source_meta(s);
    Cand {
        uri,
        title: Some(s.title.clone()),
        artist: (!s.artists.is_empty()).then(|| s.artists.join(", ")),
        album: s.album.clone(),
        album_id: lib_sm.album_id.clone(),
        year: s.year,
        image: lib_sm.image.clone(),
        duration_ms: s.duration_ms.filter(|&d| d > 0),
        song: Some(s.clone()),
        stream_uri: lib_sm.stream_uri.clone(),
        plays_from: Some(json!({ "service": "library", "label": "This phone" })),
        reason: None,
        sites: vec!["This phone".into()],
        sources: vec![lib_sm],
        recording,
        entry_uris,
        ..Default::default()
    }
}

fn push_card_sources(
    p: &Phone,
    snap: super::song_ids::LocalSnapshot<'_>,
    card: &pm_pubky::pinakes::Card,
    keys: &pm_pubky::song_identity::SongKeys,
    compat_also_on: &[&str],
    active: ActiveSources,
    out: &mut Vec<pm_model::SourceMeta>,
) {
    let title = card.name.as_deref();
    let artist = card.artist_hint();
    let album = card.album.as_deref();
    let img_opt = card.image.as_deref().filter(|i| i.starts_with("https://"));
    let dur = pm_pubky::song_identity::card_duration_ms(card);
    for u in std::iter::once(card.uri.as_str()).chain(compat_also_on.iter().copied()) {
        let is_card_u = norm_uri(u) == norm_uri(&card.uri);
        if is_card_u && !super::song_ids::uri_compatible_with_recording(p, snap, u, keys.recording.as_deref())
        {
            continue;
        }
        if let Some(sm) = cand_source_meta_for_url(
            p,
            u,
            is_card_u.then_some(title).flatten(),
            is_card_u.then_some(artist.as_deref()).flatten(),
            is_card_u.then_some(album).flatten(),
            None,
            is_card_u.then_some(img_opt).flatten(),
            is_card_u.then_some(dur).flatten(),
            active,
        ) {
            push_cand_source(out, sm);
        }
    }
}

use super::song_ids::merge_source_meta as push_cand_source;

fn play_order_rank(order: &[String], svc: &str) -> usize {
    if svc == "library" {
        0
    } else {
        order.iter().position(|o| o == svc).map_or(usize::MAX, |i| i + 1)
    }
}

/// Picks the highest-ranked active playable track URL according to `order`.
fn best_ordered_track<'a>(
    urls: impl IntoIterator<Item = &'a str>,
    order: &[String],
    active: ActiveSources,
) -> Option<(&'static str, String, String)> {
    let mut tracks: Vec<(&'static str, String, String)> = urls
        .into_iter()
        .filter_map(|u| {
            let (svc, kind, sid) = item::service_item_of_url(u)?;
            (kind == "track" && active.has(svc))
                .then(|| item::playable_uri(svc, "track", &sid).map(|su| (svc, sid, su)))
                .flatten()
        })
        .collect();
    tracks.sort_by_key(|(svc, _, _)| play_order_rank(order, svc));
    tracks.into_iter().next()
}

fn merge_cand_into(existing: &mut Cand, mut cand: Cand, is_album_group: bool, order: &[String]) {
    if existing.song.is_none() && cand.song.is_some() {
        existing.song = cand.song.take();
    }
    let cand_outranks_lookup = existing.song.is_none()
        && match (existing.service_lookup.as_ref(), cand.service_lookup.as_ref()) {
            (None, Some(_)) => true,
            (Some((esvc, _)), Some((csvc, _))) => play_order_rank(order, csvc) < play_order_rank(order, esvc),
            _ => false,
        };
    if cand_outranks_lookup {
        existing.service_lookup = cand.service_lookup.take();
        if cand.stream_uri.is_some() {
            existing.stream_uri = cand.stream_uri.take();
            existing.plays_from = cand.plays_from.take();
            existing.reason = cand.reason.take();
        }
        if cand.title.is_some() {
            existing.title = cand.title.take();
        }
        if cand.artist.is_some() {
            existing.artist = cand.artist.take();
        }
        if cand.album.is_some() {
            existing.album = cand.album.take();
        }
        if cand.album_id.is_some() {
            existing.album_id = cand.album_id.take();
        }
        if cand.image.is_some() {
            existing.image = cand.image.take();
        }
        if cand.duration_ms.is_some() {
            existing.duration_ms = cand.duration_ms;
        }
    }
    if existing.title.is_none() {
        existing.title = cand.title.take();
    }
    if existing.artist.is_none() {
        existing.artist = cand.artist.take();
    }
    if existing.album.is_none() {
        existing.album = cand.album.take();
    }
    if existing.album_id.is_none() {
        existing.album_id = cand.album_id.take();
    }
    if existing.year.is_none() {
        existing.year = cand.year;
    }
    if existing.image.is_none() {
        existing.image = cand.image.take();
    }
    if existing.duration_ms.is_none() {
        existing.duration_ms = cand.duration_ms;
    }
    if existing.plays_from.is_none() {
        existing.plays_from = cand.plays_from.take();
    }
    if existing.stream_uri.is_none() {
        existing.stream_uri = cand.stream_uri.take();
    }
    if existing.service_lookup.is_none() {
        existing.service_lookup = cand.service_lookup.take();
    }
    if existing.reason.is_none() {
        existing.reason = cand.reason.take();
    }
    for s in cand.sites {
        if !existing.sites.contains(&s) {
            existing.sites.push(s);
        }
    }
    for u in cand.entry_uris {
        if !u.is_empty() && !existing.entry_uris.contains(&u) {
            existing.entry_uris.push(u);
        }
    }
    for sm in cand.sources {
        push_cand_source(&mut existing.sources, sm);
    }
    if existing.recording.is_none() {
        existing.recording = cand.recording.take();
    }
    existing.tags.extend(cand.tags);
    existing.network_tags.extend(cand.network_tags);
    for st in cand.suggested_tags {
        if !existing.suggested_tags.contains(&st) {
            existing.suggested_tags.push(st);
        }
    }
    existing.bookmarked |= cand.bookmarked;
    existing.from_network |= cand.from_network;
    if !existing.direct_tag_match && cand.direct_tag_match {
        existing.direct_tag_match = true;
        existing.tagged_by = cand.tagged_by;
        existing.why = None;
    } else if !existing.direct_tag_match {
        for tb in cand.tagged_by {
            if !existing.tagged_by.iter().any(|x| x.key == tb.key) {
                existing.tagged_by.push(tb);
            }
        }
        if existing.why.is_none() || is_album_group {
            existing.why = cand.why.take();
        }
    }
}

struct PhonePool<'a> {
    p: &'a Phone,
    l: &'a data::Local,
    order: &'a [String],
    slots: Vec<Option<Cand>>,
    keys: HashMap<String, Vec<usize>>,
}

impl<'a> PhonePool<'a> {
    fn new(p: &'a Phone, l: &'a data::Local, order: &'a [String]) -> Self {
        Self {
            p,
            l,
            order,
            slots: Vec::new(),
            keys: HashMap::new(),
        }
    }

    fn contains_song_id(&self, tid: i64) -> bool {
        self.slots
            .iter()
            .flatten()
            .any(|c| c.song.as_ref().is_some_and(|s| s.id == tid))
    }

    fn contains_url(&self, raw: &str) -> bool {
        let want = norm_uri(raw);
        self.slots
            .iter()
            .flatten()
            .any(|c| norm_uri(&c.uri) == want || c.entry_uris.iter().any(|u| norm_uri(u) == want))
    }

    fn insert(&mut self, mut cand: Cand, keys: pm_pubky::song_identity::SongKeys, is_album_group: bool) {
        if !cand.uri.is_empty() && !cand.entry_uris.contains(&cand.uri) {
            cand.entry_uris.push(cand.uri.clone());
        }
        if cand.recording.is_none() {
            cand.recording = keys.recording.clone();
        }
        let share_case_url = |a: &Cand, b: &Cand| {
            std::iter::once(a.uri.as_str())
                .chain(a.entry_uris.iter().map(String::as_str))
                .any(|au| {
                    let anu = norm_uri(au);
                    std::iter::once(b.uri.as_str())
                        .chain(b.entry_uris.iter().map(String::as_str))
                        .any(|bu| norm_uri(bu) == anu)
                })
        };
        let key_strs = keys.to_strings();
        let mut hits: Vec<usize> = Vec::new();
        for k in &key_strs {
            if let Some(idxs) = self.keys.get(k) {
                for &i in idxs {
                    if let Some(cur) = self.slots[i].as_ref() {
                        if cand.song.is_none() && cand.block_lib_join && cur.song.is_some() {
                            continue;
                        }
                        let case_ok =
                            (!k.starts_with("url:") && !k.starts_with("svc:")) || share_case_url(cur, &cand);
                        if !hits.contains(&i)
                            && case_ok
                            && super::song_ids::keys_can_join(
                                self.p,
                                super::song_ids::LocalSnapshot::Ready(self.l),
                                cur.recording.as_deref(),
                                &cur.entry_uris,
                                cand.recording.as_deref(),
                                &cand.entry_uris,
                                k,
                            )
                        {
                            hits.push(i);
                        }
                    }
                }
            }
        }

        if let Some(incoming_id) = cand.song.as_ref().map(|s| s.id) {
            if let Some(&same) = hits.iter().find(|&&i| {
                self.slots[i]
                    .as_ref()
                    .and_then(|c| c.song.as_ref())
                    .is_some_and(|s| s.id == incoming_id)
            }) {
                merge_cand_into(
                    self.slots[same].as_mut().expect("slot"),
                    cand,
                    is_album_group,
                    self.order,
                );
                for k in key_strs {
                    let v = self.keys.entry(k).or_default();
                    if !v.contains(&same) {
                        v.push(same);
                    }
                }
                return;
            }
            for &h in &hits {
                if self.slots[h].as_ref().is_some_and(|c| c.song.is_none()) {
                    if let Some(ann) = self.slots[h].take() {
                        merge_cand_into(&mut cand, ann, is_album_group, self.order);
                    }
                }
            }
            let idx = self.slots.len();
            self.slots.push(Some(cand));
            for k in key_strs {
                let v = self.keys.entry(k).or_default();
                if !v.contains(&idx) {
                    v.push(idx);
                }
            }
            return;
        }

        let mut lib_hits = Vec::new();
        let mut nl_hits = Vec::new();
        for &h in &hits {
            if self.slots[h].as_ref().is_some_and(|c| c.song.is_some()) {
                lib_hits.push(h);
            } else if self.slots[h].is_some() {
                nl_hits.push(h);
            }
        }
        if !lib_hits.is_empty() {
            for &lh in &lib_hits {
                let clone_cand = Cand {
                    uri: cand.uri.clone(),
                    title: cand.title.clone(),
                    artist: cand.artist.clone(),
                    album: cand.album.clone(),
                    album_id: cand.album_id.clone(),
                    year: cand.year,
                    image: cand.image.clone(),
                    duration_ms: cand.duration_ms,
                    song: None,
                    stream_uri: cand.stream_uri.clone(),
                    plays_from: cand.plays_from.clone(),
                    reason: cand.reason.clone(),
                    sites: cand.sites.clone(),
                    tags: cand.tags.clone(),
                    suggested_tags: cand.suggested_tags.clone(),
                    network_tags: cand.network_tags.clone(),
                    from_network: cand.from_network,
                    bookmarked: cand.bookmarked,
                    why: cand.why.clone(),
                    direct_tag_match: cand.direct_tag_match,
                    tagged_by: cand.tagged_by.clone(),
                    service_lookup: cand.service_lookup.clone(),
                    entry_uris: cand.entry_uris.clone(),
                    sources: cand.sources.clone(),
                    recording: cand.recording.clone(),
                    block_lib_join: false,
                };
                merge_cand_into(
                    self.slots[lh].as_mut().expect("lib slot"),
                    clone_cand,
                    is_album_group,
                    self.order,
                );
                for k in &key_strs {
                    let v = self.keys.entry(k.clone()).or_default();
                    if !v.contains(&lh) {
                        v.push(lh);
                    }
                }
            }
            return;
        }

        if let Some(&first_nl) = nl_hits.first() {
            merge_cand_into(
                self.slots[first_nl].as_mut().expect("nl slot"),
                cand,
                is_album_group,
                self.order,
            );
            for &dup in &nl_hits[1..] {
                if let Some(cur) = self.slots[dup].as_ref() {
                    let first = self.slots[first_nl].as_ref().expect("nl");
                    if !super::song_ids::keys_can_join(
                        self.p,
                        super::song_ids::LocalSnapshot::Ready(self.l),
                        first.recording.as_deref(),
                        &first.entry_uris,
                        cur.recording.as_deref(),
                        &cur.entry_uris,
                        "",
                    ) {
                        continue;
                    }
                }
                if let Some(dep) = self.slots[dup].take() {
                    merge_cand_into(
                        self.slots[first_nl].as_mut().expect("nl"),
                        dep,
                        is_album_group,
                        self.order,
                    );
                    for idxs in self.keys.values_mut() {
                        for id in idxs.iter_mut() {
                            if *id == dup {
                                *id = first_nl;
                            }
                        }
                        idxs.sort_unstable();
                        idxs.dedup();
                    }
                }
            }
            for k in key_strs {
                let v = self.keys.entry(k).or_default();
                if !v.contains(&first_nl) {
                    v.push(first_nl);
                }
            }
        } else {
            let idx = self.slots.len();
            self.slots.push(Some(cand));
            for k in key_strs {
                let v = self.keys.entry(k).or_default();
                if !v.contains(&idx) {
                    v.push(idx);
                }
            }
        }
    }

    fn finish(self) -> Vec<Cand> {
        self.slots.into_iter().flatten().collect()
    }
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

fn apply_hydrated_service_meta(c: &mut Cand, svc: &str, m: &item::SvcTrackMeta) {
    let non_empty = |s: &Option<String>| s.as_deref().filter(|v| !v.trim().is_empty()).map(str::to_string);
    let replace_for_win = c.song.is_none() && c.service_lookup.as_ref().is_some_and(|(s, _)| *s == svc);
    if !m.title.trim().is_empty()
        && (replace_for_win || c.title.as_deref().is_none_or(|v| v.trim().is_empty()))
    {
        c.title = Some(m.title.clone());
    }
    if let Some(a) = non_empty(&m.artist) {
        if replace_for_win || c.artist.as_deref().is_none_or(|v| v.trim().is_empty()) {
            c.artist = Some(a);
        }
    }
    if let Some(al) = non_empty(&m.album) {
        if replace_for_win || c.album.as_deref().is_none_or(|v| v.trim().is_empty()) {
            c.album = Some(al);
        }
    }
    if let Some(aid) = non_empty(&m.album_id) {
        if replace_for_win || c.album_id.as_deref().is_none_or(|v| v.trim().is_empty()) {
            c.album_id = Some(aid);
        }
    }
    if let Some(img) = non_empty(&m.image) {
        if replace_for_win || c.image.as_deref().is_none_or(|v| v.trim().is_empty()) {
            c.image = Some(img);
        }
    }
    if let Some(d) = m.duration_ms.filter(|&d| d > 0) {
        if replace_for_win || c.duration_ms.is_none_or(|v| v == 0) {
            c.duration_ms = Some(d);
        }
    }
    for sm in &mut c.sources {
        if sm.service == svc {
            if !m.title.trim().is_empty() && sm.title.is_none() {
                sm.title = Some(m.title.clone());
            }
            if sm.artist.is_none() {
                sm.artist = non_empty(&m.artist);
            }
            if sm.album.is_none() {
                sm.album = non_empty(&m.album);
            }
            if sm.album_id.is_none() {
                sm.album_id = non_empty(&m.album_id);
            }
            if sm.image.is_none() {
                sm.image = non_empty(&m.image);
            }
            if sm.duration_ms.is_none() {
                sm.duration_ms = m.duration_ms.filter(|&d| d > 0);
            }
        }
    }
}

fn cand_needs_service_lookup(
    p: &Phone,
    c: &Cand,
    check_title: bool,
    check_artist: bool,
    check_image: bool,
    check_duration: bool,
) -> Option<(String, String)> {
    let (svc, sid) = c.service_lookup.as_ref()?;
    if item::recently_failed_service_track(svc, sid)
        || item::cached_service_track_now_for(p, svc, sid).is_some()
    {
        return None;
    }
    let win_sm = c
        .song
        .is_none()
        .then(|| c.sources.iter().find(|s| s.service == *svc))
        .flatten();
    let need_field = |c_missing: bool, sm_missing: bool| c_missing || win_sm.is_some_and(|_| sm_missing);
    let need = (check_title && need_field(c.title.is_none(), win_sm.is_some_and(|s| s.title.is_none())))
        || (check_artist && need_field(c.artist.is_none(), win_sm.is_some_and(|s| s.artist.is_none())))
        || (check_image && need_field(c.image.is_none(), win_sm.is_some_and(|s| s.image.is_none())))
        || (check_duration
            && need_field(
                c.duration_ms.is_none(),
                win_sm.is_some_and(|s| s.duration_ms.is_none()),
            ));
    need.then(|| ((*svc).to_string(), sid.clone()))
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
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(350);
    let mut stream = futures_util::stream::iter(reqs)
        .map(|(idx, svc, sid)| {
            let p = p.clone();
            async move {
                let res = item::cached_service_track(&p, &svc, &sid).await;
                (idx, svc, res)
            }
        })
        .buffer_unordered(8);
    while let Ok(Some((idx, svc, meta))) = tokio::time::timeout_at(deadline, stream.next()).await {
        unfinished.remove(&idx);
        if let Some(m) = meta {
            apply_hydrated_service_meta(&mut cands[idx], &svc, &m);
        }
    }
    unfinished.into_values().collect()
}

async fn resolve_phone_group_taggers(
    nexus: &pm_pubky::nexus::NexusClient,
    cards: &[pm_pubky::pinakes::Card],
    labels: &[String],
    reach: &str,
    viewer: Option<&str>,
) -> HashMap<String, Vec<pm_pubky::discovery::Tagger>> {
    use pm_pubky::discovery::{in_reach_authors, resolve_tagger_names, Tagger};
    let uris: Vec<String> = cards.iter().take(30).map(|c| c.uri.clone()).collect();
    if uris.is_empty() || labels.is_empty() {
        return HashMap::new();
    }
    let views: Vec<Option<pm_pubky::nexus::ResourceView>> = match tokio::time::timeout(
        std::time::Duration::from_secs(3),
        nexus.resources_by_uris(&uris, viewer),
    )
    .await
    {
        Ok(Ok(vs)) => {
            let by_u: HashMap<String, pm_pubky::nexus::ResourceView> =
                vs.into_iter().map(|v| (norm_uri(&v.resource.uri), v)).collect();
            uris.iter().map(|u| by_u.get(&norm_uri(u)).cloned()).collect()
        }
        _ => {
            let fallback_deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
            tokio::time::timeout_at(
                fallback_deadline,
                futures_util::stream::iter(uris.iter().cloned().map(|u| async move {
                    tokio::time::timeout_at(fallback_deadline, nexus.resource_by_uri(&u))
                        .await
                        .ok()
                        .and_then(Result::ok)
                }))
                .buffered(8)
                .collect::<Vec<_>>(),
            )
            .await
            .unwrap_or_else(|_| vec![None; uris.len()])
        }
    };

    type AuthorLabels = (String, Vec<String>);
    let mut per_uri: Vec<(String, Vec<AuthorLabels>)> = Vec::new();
    let mut all_people: Vec<String> = Vec::new();
    for (u, view) in uris.into_iter().zip(views) {
        let mut by: Vec<AuthorLabels> = Vec::new();
        if let Some(v) = view {
            for label in labels {
                if let Some(t) = v.tags.iter().find(|t| &t.label == label) {
                    for who in &t.taggers {
                        all_people.push(who.clone());
                        match by.iter_mut().find(|(k, _)| k == who) {
                            Some((_, ls)) => ls.push(label.clone()),
                            None => by.push((who.clone(), vec![label.clone()])),
                        }
                    }
                }
            }
        }
        per_uri.push((norm_uri(&u), by));
    }

    let in_reach = in_reach_authors(nexus, &all_people, reach, viewer).await;
    let mut need_names: Vec<String> = Vec::new();
    let mut map: HashMap<String, Vec<Tagger>> = HashMap::new();
    for (u, mut by) in per_uri {
        if let Some(keep) = &in_reach {
            by.retain(|(k, _)| keep.contains(k));
        }
        let taggers: Vec<Tagger> = by
            .into_iter()
            .take(5)
            .map(|(key, labels)| {
                need_names.push(key.clone());
                Tagger {
                    key,
                    name: None,
                    labels,
                }
            })
            .collect();
        map.insert(u, taggers);
    }
    if !need_names.is_empty() {
        let names = resolve_tagger_names(nexus, &need_names, viewer).await;
        for list in map.values_mut() {
            for t in list {
                t.name = names.get(&t.key).cloned();
            }
        }
    }
    map
}

#[derive(Clone)]
struct PhoneGroupTrack {
    uri: String,
    stream_uri: String,
    title: String,
    artist: Option<String>,
    year: Option<i32>,
    image: Option<String>,
    duration_ms: Option<u64>,
    site: String,
    svc: &'static str,
    sid: String,
}

type PhoneGroupCacheKey = (String, String, String, String);
type PhoneGroupCacheMap = HashMap<PhoneGroupCacheKey, (std::time::Instant, Option<Vec<PhoneGroupTrack>>)>;

fn phone_group_cache() -> &'static std::sync::Mutex<PhoneGroupCacheMap> {
    static C: std::sync::OnceLock<std::sync::Mutex<PhoneGroupCacheMap>> = std::sync::OnceLock::new();
    C.get_or_init(Default::default)
}

#[cfg(test)]
pub(crate) fn clear_phone_group_cache() {
    phone_group_cache().lock().expect("phone group cache").clear();
}

fn phone_group_lock(svc: &str) -> &'static tokio::sync::Mutex<()> {
    static TIDAL: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    static QOBUZ: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    if svc == "tidal" {
        TIDAL.get_or_init(|| tokio::sync::Mutex::new(()))
    } else {
        QOBUZ.get_or_init(|| tokio::sync::Mutex::new(()))
    }
}

async fn cached_phone_group_tracks(
    p: &Arc<Phone>,
    svc: &'static str,
    kind: &str,
    sid: &str,
    deadline: tokio::time::Instant,
) -> Option<Vec<PhoneGroupTrack>> {
    const TTL: std::time::Duration = std::time::Duration::from_secs(86_400);
    const FAIL_TTL: std::time::Duration = std::time::Duration::from_secs(60);

    let (account, tidal_sess, qobuz_sess) = match svc {
        "tidal" => {
            if !tidal::streams(p) {
                return None;
            }
            let sess = tokio::time::timeout_at(deadline, tidal::session(p))
                .await
                .ok()?
                .ok()?;
            (sess.user_id.clone().unwrap_or_default(), Some(sess), None)
        }
        "qobuz" => {
            if !qobuz::streams(p) {
                return None;
            }
            let (app, sess) = qobuz::ready(p).ok()?;
            (sess.user_id.clone().unwrap_or_default(), None, Some((app, sess)))
        }
        _ => return None,
    };

    let key: PhoneGroupCacheKey = (svc.to_string(), account, kind.to_string(), sid.to_string());
    let check_cache = |k: &PhoneGroupCacheKey| -> Option<Option<Vec<PhoneGroupTrack>>> {
        let guard = phone_group_cache().lock().expect("phone group cache");
        match guard.get(k) {
            Some((at, Some(list))) if at.elapsed() < TTL => Some(Some(list.clone())),
            Some((at, None)) if at.elapsed() < FAIL_TTL => Some(None),
            _ => None,
        }
    };
    if let Some(hit) = check_cache(&key) {
        return hit;
    }

    let Ok(_turn) = tokio::time::timeout_at(deadline, phone_group_lock(svc).lock()).await else {
        return None;
    };
    if let Some(hit) = check_cache(&key) {
        return hit;
    }

    let call_timeout = std::time::Duration::from_secs(3);
    let until = deadline.min(tokio::time::Instant::now() + call_timeout);
    let site = item::label(svc).to_string();
    let fetched: Option<Vec<PhoneGroupTrack>> = match (svc, kind) {
        ("tidal", "album") => {
            let sess = tidal_sess.as_ref()?;
            tokio::time::timeout_at(
                until,
                pm_sources::tidal::catalog::album_tracks_capped(
                    &p.http,
                    &p.tidal.v1_base,
                    sess,
                    sid,
                    GROUP_TRACK_CAP,
                ),
            )
            .await
            .ok()
            .and_then(Result::ok)
            .map(|it| {
                it.tracks
                    .into_iter()
                    .take(GROUP_TRACK_CAP)
                    .filter_map(|t| {
                        let page = item::song_page(&t.url)?;
                        let track_sid = t.url.split(':').next_back()?.to_string();
                        Some(PhoneGroupTrack {
                            uri: page,
                            stream_uri: t.url,
                            title: t.title,
                            artist: t.artist.or_else(|| it.creator.clone()),
                            year: it.year,
                            image: it.image.clone(),
                            duration_ms: t.duration_ms,
                            site: site.clone(),
                            svc: "tidal",
                            sid: track_sid,
                        })
                    })
                    .collect()
            })
        }
        ("tidal", "artist") => {
            let sess = tidal_sess.as_ref()?;
            tokio::time::timeout_at(
                until,
                pm_sources::tidal::catalog::artist_top_tracks_with_release_fallback(
                    &p.http,
                    &p.tidal.v1_base,
                    sess,
                    sid,
                    GROUP_TRACK_CAP,
                ),
            )
            .await
            .ok()
            .and_then(Result::ok)
            .map(|hits| {
                hits.into_iter()
                    .take(GROUP_TRACK_CAP)
                    .filter_map(|h| {
                        let stream_uri = h.uri?;
                        let page = item::song_page(&stream_uri).unwrap_or(h.url);
                        let track_sid = stream_uri.split(':').next_back()?.to_string();
                        Some(PhoneGroupTrack {
                            uri: page,
                            stream_uri,
                            title: h.title,
                            artist: h.creator,
                            year: h.year,
                            image: h.image,
                            duration_ms: h.duration_ms,
                            site: site.clone(),
                            svc: "tidal",
                            sid: track_sid,
                        })
                    })
                    .collect()
            })
        }
        ("qobuz", "album") => {
            let (app, sess) = qobuz_sess.as_ref()?;
            tokio::time::timeout_at(
                until,
                pm_sources::qobuz::item(&p.http, app, &sess.token, &format!("album:{sid}")),
            )
            .await
            .ok()
            .and_then(Result::ok)
            .map(|it| {
                it.tracks
                    .into_iter()
                    .take(GROUP_TRACK_CAP)
                    .filter_map(|t| {
                        let page = item::song_page(&t.url)?;
                        let track_sid = t.url.split(':').next_back()?.to_string();
                        Some(PhoneGroupTrack {
                            uri: page,
                            stream_uri: t.url,
                            title: t.title,
                            artist: t.artist.or_else(|| it.creator.clone()),
                            year: it.year,
                            image: it.image.clone(),
                            duration_ms: t.duration_ms,
                            site: site.clone(),
                            svc: "qobuz",
                            sid: track_sid,
                        })
                    })
                    .collect()
            })
        }
        ("qobuz", "artist") => {
            let (app, sess) = qobuz_sess.as_ref()?;
            tokio::time::timeout_at(
                until,
                pm_sources::qobuz::artist_top_tracks(&p.http, app, &sess.token, sid, GROUP_TRACK_CAP),
            )
            .await
            .ok()
            .and_then(Result::ok)
            .map(|hits| {
                hits.into_iter()
                    .take(GROUP_TRACK_CAP)
                    .filter_map(|h| {
                        let stream_uri = h.uri?;
                        let page = item::song_page(&stream_uri).unwrap_or(h.url);
                        let track_sid = stream_uri.split(':').next_back()?.to_string();
                        Some(PhoneGroupTrack {
                            uri: page,
                            stream_uri,
                            title: h.title,
                            artist: h.creator,
                            year: h.year,
                            image: h.image,
                            duration_ms: h.duration_ms,
                            site: site.clone(),
                            svc: "qobuz",
                            sid: track_sid,
                        })
                    })
                    .collect()
            })
        }
        _ => None,
    };

    {
        let mut cache = phone_group_cache().lock().expect("phone group cache");
        if cache.len() > 500 {
            cache.retain(|_, (at, v)| match v {
                Some(_) => at.elapsed() < TTL,
                None => at.elapsed() < FAIL_TTL,
            });
        }
        cache.insert(key, (std::time::Instant::now(), fetched.clone()));
    }
    fetched
}

fn phone_group_kind_of_uri(u: &str) -> Option<&'static str> {
    if let Some((_, k, _)) = item::service_item_of_url(u) {
        return match k {
            "album" => Some("album"),
            "artist" => Some("artist"),
            _ => None,
        };
    }
    match pm_model::MusicUri::parse(u).ok()? {
        pm_model::MusicUri::Release { .. } | pm_model::MusicUri::ReleaseGroup { .. } => Some("album"),
        pm_model::MusicUri::Artist { .. } => Some("artist"),
        _ => None,
    }
}

#[allow(clippy::too_many_arguments)]
async fn expand_phone_groups(
    p: &Arc<Phone>,
    l: &data::Local,
    rules: &Rules,
    want_tags: &[String],
    local_songs: &[super::songs::Song],
    by_url: &HashMap<String, Vec<&super::songs::Song>>,
    net_cards: &[pm_pubky::pinakes::Card],
    net_taggers: &HashMap<String, Vec<pm_pubky::discovery::Tagger>>,
    active: ActiveSources,
    pool: &mut PhonePool<'_>,
) {
    struct Group {
        kind: &'static str,
        uri: String,
        title_hint: Option<String>,
        artist_hint: Option<String>,
        user_labels: HashSet<String>,
        network_labels: HashSet<String>,
        matched_labels: Vec<String>,
        tagged_by: Vec<pm_pubky::discovery::Tagger>,
        from_network: bool,
        also_on: Vec<String>,
    }

    let match_labels = |labels: &HashSet<String>| -> Vec<String> {
        let mut m: Vec<String> = want_tags
            .iter()
            .filter(|w| labels.contains(*w))
            .cloned()
            .collect();
        m.sort();
        m.dedup();
        let ok = if rules.tags_match == "all" {
            !want_tags.is_empty() && m.len() == want_tags.len()
        } else {
            !m.is_empty()
        };
        if ok {
            m
        } else {
            Vec::new()
        }
    };

    let mut groups: Vec<Group> = Vec::new();
    let mut g_idx: HashMap<String, usize> = HashMap::new();

    if matches!(rules.reach.as_str(), "me" | "all") {
        let mut own: HashMap<String, (&'static str, String, HashSet<String>)> = HashMap::new();
        for t in l.tags.values() {
            let Some(kind) = phone_group_kind_of_uri(&t.uri) else {
                continue;
            };
            if (kind == "album" && !rules.tag_albums) || (kind == "artist" && !rules.tag_artists) {
                continue;
            }
            let k = norm_uri(&t.uri);
            let ent = own
                .entry(k)
                .or_insert_with(|| (kind, t.uri.clone(), HashSet::new()));
            ent.2.insert(norm_tag(&t.label));
        }
        for (k, (kind, uri, labels)) in own {
            let matched = match_labels(&labels);
            if rules.reach == "me" && matched.is_empty() {
                continue;
            }
            let idx = groups.len();
            groups.push(Group {
                kind,
                uri,
                title_hint: None,
                artist_hint: None,
                user_labels: labels,
                network_labels: HashSet::new(),
                matched_labels: matched,
                tagged_by: Vec::new(),
                from_network: false,
                also_on: Vec::new(),
            });
            g_idx.insert(k, idx);
        }
    }

    if rules.reach != "me" {
        for card in net_cards {
            let kind = match card.type_.as_deref() {
                Some("MusicAlbum" | "MusicRelease") if rules.tag_albums => "album",
                Some("MusicGroup") if rules.tag_artists => "artist",
                _ => continue,
            };
            let key = norm_uri(&card.uri);
            let tagged_by = net_taggers.get(&key).cloned().unwrap_or_default();
            let mut nlabels = HashSet::new();
            for tb in &tagged_by {
                for lb in &tb.labels {
                    nlabels.insert(norm_tag(lb));
                }
            }
            if nlabels.is_empty() && rules.tags_match == "all" {
                nlabels.extend(want_tags.iter().cloned());
            }
            let also_on: Vec<String> = card.also_on.iter().map(|a| a.uri.clone()).collect();
            if let Some(&idx) = g_idx.get(&key) {
                let g = &mut groups[idx];
                g.from_network = true;
                g.title_hint = g.title_hint.take().or_else(|| card.name.clone());
                g.artist_hint = g.artist_hint.take().or_else(|| card.artist_hint());
                g.network_labels.extend(nlabels);
                g.tagged_by.extend(tagged_by);
                g.also_on.extend(also_on);
                let mut combined = g.user_labels.clone();
                combined.extend(g.network_labels.iter().cloned());
                g.matched_labels = match_labels(&combined);
                if g.matched_labels.is_empty()
                    && g.tagged_by.is_empty()
                    && (rules.tags_match == "all" || want_tags.len() == 1)
                {
                    g.matched_labels = want_tags.to_vec();
                }
            } else {
                let mut matched = match_labels(&nlabels);
                if matched.is_empty()
                    && tagged_by.is_empty()
                    && (rules.tags_match == "all" || want_tags.len() == 1)
                {
                    matched = want_tags.to_vec();
                }
                let idx = groups.len();
                groups.push(Group {
                    kind,
                    uri: card.uri.clone(),
                    title_hint: card.name.clone(),
                    artist_hint: card.artist_hint(),
                    user_labels: HashSet::new(),
                    network_labels: nlabels,
                    matched_labels: matched,
                    tagged_by,
                    from_network: true,
                    also_on,
                });
                g_idx.insert(key, idx);
            }
        }
    }

    groups.retain(|g| {
        if g.from_network {
            true
        } else {
            let mut combined = g.user_labels.clone();
            combined.extend(g.network_labels.iter().cloned());
            !match_labels(&combined).is_empty()
        }
    });
    if groups.is_empty() {
        return;
    }

    let mut apply_cand = |cand: Cand, is_album: bool| {
        let keys = if let Some(s) = &cand.song {
            super::song_ids::keys_for_song(p, s)
        } else {
            super::song_ids::keys_for_uri(p, super::song_ids::LocalSnapshot::Ready(l), &cand.uri, None)
        };
        pool.insert(cand, keys, is_album);
    };

    let order = super::stored_play_order(p.store.as_ref());
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(4);

    for g in groups {
        let tagger_refs: Vec<(Option<&str>, &str, &[String])> = g
            .tagged_by
            .iter()
            .map(|tb| (tb.name.as_deref(), tb.key.as_str(), tb.labels.as_slice()))
            .collect();
        let why = format_group_reason(g.kind, &g.matched_labels, &tagger_refs, g.from_network);
        let is_album = g.kind == "album";

        // Local phone songs first when title/artist match a Pinakes card.
        let mut local_hits: Vec<&super::songs::Song> = Vec::new();
        if let Some(title) = g.title_hint.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let want = title.to_lowercase();
            match g.kind {
                "album" => {
                    let want_artist = g
                        .artist_hint
                        .as_deref()
                        .map(|a| a.trim().to_lowercase())
                        .filter(|a| !a.is_empty());
                    local_hits = local_songs
                        .iter()
                        .filter(|s| {
                            s.album
                                .as_deref()
                                .is_some_and(|a| a.trim().to_lowercase() == want)
                                && want_artist.as_deref().is_none_or(|wa| {
                                    s.album_artist
                                        .as_deref()
                                        .is_some_and(|aa| aa.trim().to_lowercase() == wa)
                                        || s.artists.iter().any(|ar| ar.trim().to_lowercase() == wa)
                                })
                        })
                        .take(GROUP_TRACK_CAP)
                        .collect();
                }
                "artist" => {
                    local_hits = local_songs
                        .iter()
                        .filter(|s| s.artists.iter().any(|ar| ar.trim().to_lowercase() == want))
                        .take(GROUP_TRACK_CAP)
                        .collect();
                }
                _ => {}
            }
        }
        if !local_hits.is_empty() {
            for s in local_hits {
                let uri = s.canonical.clone().unwrap_or_else(|| format!("track:{}", s.id));
                let mut cand = local_song_cand(s, uri, None, s.canonical.clone().into_iter().collect());
                cand.tags = g.user_labels.clone();
                cand.network_tags = g.network_labels.clone();
                cand.from_network = g.from_network;
                cand.why = Some(why.clone());
                cand.tagged_by = g.tagged_by.clone();
                apply_cand(cand, is_album);
            }
            continue;
        }

        if tokio::time::Instant::now() >= deadline {
            continue;
        }

        let mut links: Vec<(&'static str, String)> = Vec::new();
        for u in std::iter::once(g.uri.as_str()).chain(g.also_on.iter().map(String::as_str)) {
            if let Some((svc, k, sid)) = item::service_item_of_url(u) {
                let svc_ok = active.has(svc);
                if k == g.kind && svc_ok && !links.iter().any(|(s, id)| *s == svc && *id == sid) {
                    links.push((svc, sid));
                }
            }
        }
        links.sort_by_key(|(svc, _)| order.iter().position(|o| o == svc).unwrap_or(order.len()));

        for (svc, sid) in links {
            if let Some(tracks) = cached_phone_group_tracks(p, svc, g.kind, &sid, deadline).await {
                if !tracks.is_empty() {
                    for tr in tracks.into_iter().take(GROUP_TRACK_CAP) {
                        let local_s = unique_song_by_url(by_url, &tr.uri).cloned();
                        let (plays_from, stream_uri, sites, svc_lookup) = if local_s.is_some() {
                            (
                                Some(json!({ "service": "library", "label": "This phone" })),
                                None,
                                vec!["This phone".into()],
                                None,
                            )
                        } else {
                            (
                                Some(json!({ "service": svc, "label": tr.site.clone() })),
                                Some(tr.stream_uri),
                                vec![tr.site],
                                Some((tr.svc, tr.sid)),
                            )
                        };
                        let sm = cand_source_meta_for_url(
                            p,
                            &tr.uri,
                            Some(&tr.title),
                            tr.artist.as_deref(),
                            None,
                            None,
                            tr.image.as_deref(),
                            tr.duration_ms,
                            active,
                        );
                        let cand = Cand {
                            uri: tr.uri.clone(),
                            title: Some(tr.title),
                            artist: tr.artist,
                            album: None,
                            year: tr.year,
                            image: tr.image,
                            duration_ms: tr.duration_ms,
                            song: local_s,
                            stream_uri,
                            plays_from,
                            reason: None,
                            sites,
                            tags: g.user_labels.clone(),
                            suggested_tags: Vec::new(),
                            network_tags: g.network_labels.clone(),
                            from_network: g.from_network,
                            bookmarked: false,
                            why: Some(why.clone()),
                            direct_tag_match: false,
                            tagged_by: g.tagged_by.clone(),
                            service_lookup: svc_lookup,
                            entry_uris: vec![tr.uri],
                            sources: sm.into_iter().collect(),
                            ..Default::default()
                        };
                        apply_cand(cand, is_album);
                    }
                    break;
                }
            }
        }
    }
}

struct TrackAccess {
    stream_uri: Option<String>,
    plays_from: Option<Value>,
    reason: Option<String>,
    lookup: Option<(&'static str, String)>,
}

fn track_access(p: &Phone, active: ActiveSources, svc: &'static str, sid: String) -> TrackAccess {
    let on = active.has(svc);
    TrackAccess {
        stream_uri: on.then(|| item::playable_uri(svc, "track", &sid)).flatten(),
        plays_from: on.then(|| json!({ "service": svc, "label": item::label(svc) })),
        reason: (!on).then(|| item::unplayable_reason(p, svc)),
        lookup: on.then_some((svc, sid)),
    }
}

fn cand_from_suggested(
    p: &Phone,
    l: &data::Local,
    m: super::suggested::MergedPhoneSong,
    order: &[String],
    active: ActiveSources,
) -> Option<(Cand, pm_pubky::song_identity::SongKeys)> {
    let resolved = (m.song.is_none()).then(|| {
        super::song_ids::resolve_song_cached(
            p,
            super::song_ids::LocalSnapshot::Ready(l),
            &m.identity(),
            order,
            active,
        )
    });
    let (title, artist, album, album_id, image, duration_ms, mut sm_vec) = if let Some(ref res) = resolved {
        (
            res.meta.title.clone(),
            res.meta.artist.clone(),
            res.meta.album.clone(),
            res.meta.album_id.clone(),
            res.meta.image.clone(),
            res.meta.duration_ms,
            res.sources.clone(),
        )
    } else {
        (None, None, None, None, None, None, Vec::new())
    };
    if let Some(s) = m.song.as_ref() {
        push_cand_source(&mut sm_vec, local_library_source_meta(s));
    }
    let (stream_uri, plays_from, reason, sites, service_lookup) = if let Some(s) = m.song.as_ref() {
        (
            Some(format!("track:{}", s.id)),
            Some(json!({ "service": "library", "label": "This phone" })),
            None,
            vec!["This phone".into()],
            None,
        )
    } else if let Some(win) = resolved.as_ref().and_then(|r| r.winner()) {
        let lookup = win
            .url
            .as_deref()
            .and_then(|u| item::service_item_of_url(u))
            .filter(|(_, k, _)| *k == "track")
            .map(|(svc, _, sid)| (svc, sid));
        (
            win.stream_uri.clone(),
            Some(json!({ "service": win.service, "label": win.label })),
            None,
            vec![win.label.clone()],
            lookup,
        )
    } else if let Some(s) = resolved.as_ref().and_then(|r| r.sources.first()) {
        (
            None,
            None,
            Some(item::unplayable_reason(p, &s.service)),
            vec![item::label(&s.service).to_string()],
            None,
        )
    } else {
        (
            None,
            None,
            Some("Keep it on a node or open it in a connected service to play".into()),
            Vec::new(),
            None,
        )
    };
    // Nothing names it here and no signed-in service will: only the person's own stay
    let own = m.bookmarked || !m.user_tags.is_empty();
    if m.song.is_none() && title.is_none() && service_lookup.is_none() && !own {
        return None;
    }
    let mut sk = if let Some(s) = m.song.as_ref() {
        super::song_ids::keys_for_song(p, s)
    } else {
        super::song_ids::keys_for_uri(p, super::song_ids::LocalSnapshot::Ready(l), &m.primary_uri, None)
    };
    if sk.recording.is_none() {
        sk.recording = m.recording.clone();
    }
    for k in &m.keys {
        if let Some(i) = k.strip_prefix("isrc:") {
            sk.add_isrc(i);
        }
    }
    for u in &m.entry_uris {
        sk.add_url(u);
    }
    sk.add_url(&m.primary_uri);
    let snap = super::song_ids::LocalSnapshot::Ready(l);
    if sk.recording.is_none()
        && !sk
            .isrcs
            .iter()
            .any(|i| p.isrc_cache.is_ambiguous_isrc_in(snap, i))
    {
        let mbs: Vec<&str> = m.keys.iter().filter_map(|k| k.strip_prefix("mb:")).collect();
        sk.set_unambiguous_recordings(&mbs);
    }
    let cand_recording = sk.recording.clone();
    Some((
        Cand {
            uri: m.primary_uri,
            title: m.song.as_ref().map(|s| s.title.clone()).or(title),
            artist: if let Some(s) = &m.song {
                (!s.artists.is_empty()).then(|| s.artists.join(", "))
            } else {
                artist
            },
            album: m.song.as_ref().and_then(|s| s.album.clone()).or(album),
            album_id: m
                .song
                .as_ref()
                .and_then(|s| s.album_id())
                .map(|a| format!("lib-{a}"))
                .or(album_id),
            year: m.song.as_ref().and_then(|s| s.year),
            image: m
                .song
                .as_ref()
                .and_then(|s| {
                    s.cover
                        .is_some()
                        .then(|| s.album_id().map(|a| format!("/v1/library/albums/{a}/cover")))
                        .flatten()
                })
                .or(image),
            duration_ms: m
                .song
                .as_ref()
                .and_then(|s| s.duration_ms)
                .filter(|&d| d > 0)
                .or(duration_ms),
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
            why: None,
            direct_tag_match: true,
            tagged_by: Vec::new(),
            service_lookup,
            entry_uris: m.entry_uris,
            sources: sm_vec,
            recording: cand_recording,
            block_lib_join: false,
        },
        sk,
    ))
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
    let active = p.active_sources();
    let local_songs = p.songs.list();
    let by_url = songs_by_canonical_url(&local_songs);

    // Index user's own tags per normalized URL (preserving exact canonical URL)
    let mut user_tags: HashMap<String, (String, HashSet<String>)> = HashMap::new();
    for t in l.tags.values() {
        let ent = user_tags
            .entry(norm_uri(&t.uri))
            .or_insert_with(|| (t.uri.clone(), HashSet::new()));
        ent.1.insert(norm_tag(&t.label));
    }
    let bm_urls: HashMap<String, String> = l.bookmarks.keys().map(|u| (norm_uri(u), u.clone())).collect();

    let order = super::stored_play_order(p.store.as_ref());
    let mut pool = PhonePool::new(p, l, &order);
    let mut sched_public: Vec<String> = Vec::new();
    let mut sched_private: Vec<String> = Vec::new();
    let mut record_public = |u: &str| {
        if u.starts_with("http") && !sched_public.iter().any(|x| x == u) {
            sched_public.push(u.to_string());
        }
    };
    let mut record_private = |u: &str| {
        if u.starts_with("http") && !sched_private.iter().any(|x| x == u) {
            sched_private.push(u.to_string());
        }
    };

    if rules.reach == "suggested" {
        if super::suggested::enabled(l) {
            for m in super::suggested::merged_songs(p, l) {
                for u in &m.entry_uris {
                    record_private(u);
                }
                record_private(&m.primary_uri);
                if let Some((c, sk)) = cand_from_suggested(p, l, m, &order, active) {
                    pool.insert(c, sk, false);
                }
            }
        }
    } else {
        // 1. Local phone songs + own tags (`me` / `following` / `all` keep files and links apart)
        let want_direct: Vec<String> = rules.tags.iter().map(|t| norm_tag(t)).collect();
        let is_direct_user_song = |labels: &HashSet<String>| {
            !want_direct.is_empty()
                && matches!(rules.reach.as_str(), "me" | "all")
                && reach_matches_tags(rules, &want_direct, false, labels, &HashSet::new())
        };
        for s in &local_songs {
            let uri = s.canonical.clone().unwrap_or_else(|| format!("track:{}", s.id));
            let k = norm_uri(&uri);
            let ut: HashSet<String> = user_tags.get(&k).map(|(_, set)| set.clone()).unwrap_or_default();
            let direct_tag_match = is_direct_user_song(&ut);
            let artist_refs: Vec<&str> = s.artists.iter().map(String::as_str).collect();
            let sk = super::song_ids::keys_for_song(p, s);
            let mut cand = local_song_cand(
                s,
                uri.clone(),
                sk.recording.clone(),
                s.canonical.clone().into_iter().collect(),
            );
            cand.tags = ut;
            cand.suggested_tags =
                super::suggested::tags_for_sources_excluding(l, &[("song", &uri)], &artist_refs)
                    .into_iter()
                    .map(|t| t.label)
                    .collect();
            cand.bookmarked = bm_urls.contains_key(&k);
            cand.direct_tag_match = direct_tag_match;
            pool.insert(cand, sk, false);
        }

        // 2. Tagged & bookmarked music URIs not on this phone (service links AND MBID/ISRC links)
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
            record_private(&orig_uri);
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
            let l_pre_global = data::load(p);
            let snap = super::song_ids::LocalSnapshot::from_result(&l_pre_global);
            let keys = super::song_ids::keys_for_uri(p, snap, &orig_uri, None);
            if let Some((svc, kind, sid)) = item::service_item_of_url(&orig_uri) {
                if kind != "track" {
                    continue;
                }
                let acc = track_access(p, active, svc, sid);
                let suggested_tags = suggested_for_uri();
                let direct_tag_match = is_direct_user_song(&tags);
                let sm = cand_source_meta_for_url(p, &orig_uri, None, None, None, None, None, None, active);
                let cand = Cand {
                    uri: orig_uri.clone(),
                    title: sm.as_ref().and_then(|m| m.title.clone()),
                    artist: sm.as_ref().and_then(|m| m.artist.clone()),
                    album: sm.as_ref().and_then(|m| m.album.clone()),
                    album_id: sm.as_ref().and_then(|m| m.album_id.clone()),
                    year: None,
                    image: sm.as_ref().and_then(|m| m.image.clone()),
                    duration_ms: sm.as_ref().and_then(|m| m.duration_ms),
                    song: None,
                    stream_uri: acc.stream_uri,
                    plays_from: acc.plays_from,
                    reason: acc.reason,
                    sites: vec![item::label(svc).to_string()],
                    tags,
                    suggested_tags,
                    network_tags: HashSet::new(),
                    from_network: false,
                    bookmarked: bm_urls.contains_key(&k_url),
                    why: None,
                    direct_tag_match,
                    tagged_by: Vec::new(),
                    service_lookup: acc.lookup,
                    entry_uris: vec![orig_uri],
                    sources: sm.into_iter().collect(),
                    recording: keys.recording.clone(),
                    block_lib_join: false,
                };
                pool.insert(cand, keys, false);
            } else if let Ok(mu) = pm_model::MusicUri::parse(&orig_uri) {
                if !matches!(
                    mu,
                    pm_model::MusicUri::Recording { .. } | pm_model::MusicUri::Isrc { .. }
                ) {
                    continue;
                }
                let suggested_tags = suggested_for_uri();
                let direct_tag_match = is_direct_user_song(&tags);
                let resolved = super::song_ids::resolve_song_cached(
                    p,
                    snap,
                    &super::song_ids::SongIdentity {
                        recording: keys.recording.clone(),
                        isrcs: keys.isrcs.clone(),
                        uris: vec![orig_uri.clone()],
                        ..Default::default()
                    },
                    &order,
                    active,
                );
                let win = resolved.winner().cloned();
                let sites: Vec<String> = resolved.sources.iter().map(|s| s.label.clone()).collect();
                let service_lookup = win
                    .as_ref()
                    .and_then(|w| w.url.as_deref())
                    .and_then(item::service_item_of_url)
                    .filter(|(_, k, _)| *k == "track")
                    .map(|(svc, _, sid)| (svc, sid));
                pool.insert(
                    Cand {
                        uri: orig_uri.clone(),
                        title: resolved.meta.title,
                        artist: resolved.meta.artist,
                        album: resolved.meta.album,
                        album_id: resolved.meta.album_id,
                        year: None,
                        image: resolved.meta.image,
                        duration_ms: resolved.meta.duration_ms,
                        song: None,
                        stream_uri: win.as_ref().and_then(|w| w.stream_uri.clone()),
                        plays_from: win
                            .as_ref()
                            .map(|w| json!({ "service": w.service, "label": w.label })),
                        reason: win
                            .is_none()
                            .then(|| "Keep it on a node or open it in a connected service to play".into()),
                        sites,
                        tags,
                        suggested_tags,
                        network_tags: HashSet::new(),
                        from_network: false,
                        bookmarked: bm_urls.contains_key(&k_url),
                        why: None,
                        direct_tag_match,
                        tagged_by: Vec::new(),
                        service_lookup,
                        entry_uris: vec![orig_uri],
                        sources: resolved.sources,
                        recording: keys.recording.clone(),
                        block_lib_join: false,
                    },
                    keys,
                    false,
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

    let mut net_group_cards: Vec<pm_pubky::pinakes::Card> = Vec::new();
    let mut net_group_taggers: HashMap<String, Vec<pm_pubky::discovery::Tagger>> = HashMap::new();
    let mut public_net_norms: HashSet<String> = HashSet::new();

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
                                let cards: Vec<_> = page.items.into_iter().filter(|c| c.is_music()).collect();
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
                    if let Some((all_cards, has_more, empty_note)) = stale_fallback {
                        let mut song_cards = Vec::new();
                        for card in all_cards {
                            public_net_norms.insert(norm_uri(&card.uri));
                            for a in &card.also_on {
                                public_net_norms.insert(norm_uri(&a.uri));
                            }
                            match card.type_.as_deref() {
                                Some("MusicAlbum" | "MusicRelease") if rules.tag_albums => {
                                    net_group_cards.push(card)
                                }
                                Some("MusicGroup") if rules.tag_artists => net_group_cards.push(card),
                                Some("MusicRecording" | "MusicComposition") => song_cards.push(card),
                                _ => {}
                            }
                        }
                        if !net_group_cards.is_empty() {
                            net_group_taggers = resolve_phone_group_taggers(
                                d.nexus(),
                                &net_group_cards,
                                &feed_tags,
                                &rules.reach,
                                viewer.as_deref(),
                            )
                            .await;
                        }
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
                        if rules.reach == "wot"
                            && song_cards.is_empty()
                            && net_group_cards.is_empty()
                            && !has_more
                            && network_note.is_none()
                        {
                            if let Some(me) = viewer.as_deref() {
                                if let Ok(note) = pm_pubky::discovery::empty_wot_note(
                                    d.nexus(),
                                    me,
                                    l.following.values().any(|f| f.on),
                                    std::time::Duration::from_millis(if cfg!(test) { 500 } else { 3000 }),
                                )
                                .await
                                {
                                    network_note = Some(note);
                                }
                            }
                        }
                        for card in song_cards {
                            let k = norm_uri(&card.uri);
                            record_public(&card.uri);
                            let img_opt = card
                                .image
                                .as_deref()
                                .filter(|i| i.starts_with("https://"))
                                .map(str::to_string);
                            p.isrc_cache.save_card(
                                &card.uri,
                                &card,
                                Some(&super::song_ids::CachedLinkMeta {
                                    title: card.name.clone(),
                                    artist: card.artist_hint(),
                                    album: card.album.clone(),
                                    album_id: None,
                                    image: img_opt.clone(),
                                    duration_ms: pm_pubky::song_identity::card_duration_ms(&card),
                                }),
                            );
                            let l_pre_global = data::load(p);
                            let snap = super::song_ids::LocalSnapshot::from_result(&l_pre_global);
                            let (keys, compat_also_on) = super::song_ids::card_compat(p, snap, &card);
                            let local_urls =
                                super::song_ids::card_local_match_urls(&card, &keys, &compat_also_on);
                            let card_uri_compat = super::song_ids::uri_compatible_with_recording(
                                p,
                                snap,
                                &card.uri,
                                keys.recording.as_deref(),
                            );
                            let svc_hit = best_ordered_track(
                                card_uri_compat
                                    .then_some(card.uri.as_str())
                                    .into_iter()
                                    .chain(compat_also_on.iter().copied()),
                                &order,
                                active,
                            );
                            let local_s = local_urls
                                .iter()
                                .find_map(|u| {
                                    let s = unique_song_by_url(&by_url, u)?;
                                    super::song_ids::song_matches_card_url(p, snap, s, &card, &keys, u)
                                        .then_some(s)
                                })
                                .cloned();
                            let block_lib_join = local_s.is_none()
                                && (!local_urls.contains(&card.uri.as_str())
                                    || (keys.recording.is_none() && keys.isrcs.is_empty())
                                    || local_urls.iter().any(|u| {
                                        by_url.get(&norm_uri(u)).is_some_and(|list| !list.is_empty())
                                    }));
                            let (plays_from, stream_uri, reason) = if local_s.is_some() {
                                (
                                    Some(json!({ "service": "library", "label": "This phone" })),
                                    None,
                                    None,
                                )
                            } else if let Some((svc, _, ref su)) = svc_hit {
                                (
                                    Some(json!({ "service": svc, "label": item::label(svc) })),
                                    Some(su.clone()),
                                    None,
                                )
                            } else {
                                (None, None, Some("Not on your connected services".into()))
                            };
                            let mut sites = Vec::new();
                            if local_s.is_some() {
                                sites.push("This phone".into());
                            }
                            if let Some((svc, _, _)) = &svc_hit {
                                sites.push(item::label(svc).to_string());
                            }
                            let ut = user_tags.get(&k).map(|(_, set)| set.clone()).unwrap_or_default();
                            let net_tags: HashSet<String> = if rules.tags_match == "all" {
                                rules.tags.iter().map(|t| norm_tag(t)).collect()
                            } else {
                                HashSet::new()
                            };
                            let mut sm_vec = Vec::new();
                            push_card_sources(p, snap, &card, &keys, &compat_also_on, active, &mut sm_vec);
                            let card_compat = !(super::song_ids::card_has_multiple_recordings(
                                &card,
                                keys.recording.as_deref(),
                            ) && keys.recording.is_none())
                                && super::song_ids::uri_compatible_with_recording(
                                    p,
                                    snap,
                                    &card.uri,
                                    keys.recording.as_deref(),
                                );
                            let mut entry_uris = vec![card.uri.clone()];
                            for u in &compat_also_on {
                                if !entry_uris.iter().any(|x| x == *u) {
                                    entry_uris.push((*u).to_string());
                                }
                            }
                            pool.insert(
                                Cand {
                                    uri: card.uri.clone(),
                                    title: card_compat.then_some(card.name.clone()).flatten(),
                                    artist: card_compat.then_some(card.artist_hint()).flatten(),
                                    album: card_compat.then_some(card.album.clone()).flatten(),
                                    year: None,
                                    image: card_compat.then_some(img_opt).flatten(),
                                    duration_ms: card_compat
                                        .then_some(pm_pubky::song_identity::card_duration_ms(&card))
                                        .flatten(),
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
                                    why: None,
                                    direct_tag_match: true,
                                    tagged_by: Vec::new(),
                                    service_lookup: svc_hit.map(|(svc, sid, _)| (svc, sid)),
                                    entry_uris,
                                    sources: sm_vec,
                                    recording: keys.recording.clone(),
                                    block_lib_join,
                                    ..Default::default()
                                },
                                keys,
                                false,
                            );
                        }
                    }
                }
            } else {
                network_note = Some("Pubky unavailable on this phone".into());
            }
        }
    }

    // 3b. Expand tagged albums and artists when enabled (local songs first, then TIDAL/Qobuz, max 20 each).
    let want_tags: Vec<String> = rules.tags.iter().map(|t| norm_tag(t)).collect();
    if (rules.tag_albums || rules.tag_artists) && !want_tags.is_empty() && rules.reach != "suggested" {
        expand_phone_groups(
            p,
            l,
            rules,
            &want_tags,
            &local_songs,
            &by_url,
            &net_group_cards,
            &net_group_taggers,
            active,
            &mut pool,
        )
        .await;
    }

    // 4. Merge any pinned songs (`rules.pinned`), filter by tag/reach first; hydrate TIDAL/Qobuz
    // metadata BEFORE rules, exclusions, or sort when any of them needs title/artist/duration.
    let mut pinned_norms: HashSet<String> = HashSet::new();
    let mut pinned_tids: HashSet<i64> = HashSet::new();
    for raw in &rules.pinned {
        let u = raw.trim();
        if u.is_empty() {
            continue;
        }
        let nu = norm_uri(u);
        pinned_norms.insert(nu.clone());
        if let Some(tid) = u
            .strip_prefix("track:")
            .or_else(|| u.strip_prefix("library:track:"))
            .and_then(|n| n.parse::<i64>().ok())
        {
            pinned_tids.insert(tid);
            if !pool.contains_song_id(tid) {
                if let Some(s) = local_songs.iter().find(|s| s.id == tid) {
                    let suri = s.canonical.clone().unwrap_or_else(|| format!("track:{}", s.id));
                    let sk = super::song_ids::keys_for_song(p, s);
                    let mut cand = local_song_cand(
                        s,
                        suri,
                        sk.recording.clone(),
                        s.canonical.clone().into_iter().collect(),
                    );
                    cand.why = Some("Pinned to this collection".into());
                    cand.direct_tag_match = true;
                    pool.insert(cand, sk, false);
                }
            }
            continue;
        }
        if !pool.contains_url(u) {
            record_private(u);
            if let Some(s) = unique_song_by_url(&by_url, u).filter(|s| {
                super::song_ids::local_song_matches_uri(p, super::song_ids::LocalSnapshot::Ready(l), s, u)
            }) {
                let sk = super::song_ids::keys_for_song(p, s);
                let mut cand = local_song_cand(s, u.to_string(), sk.recording.clone(), vec![u.to_string()]);
                cand.why = Some("Pinned to this collection".into());
                cand.direct_tag_match = true;
                pool.insert(cand, sk, false);
            } else if let Some((svc, "track", sid)) = item::service_item_of_url(u) {
                let acc = track_access(p, active, svc, sid);
                let keys =
                    super::song_ids::keys_for_uri(p, super::song_ids::LocalSnapshot::Ready(l), u, None);
                let sm = cand_source_meta_for_url(p, u, None, None, None, None, None, None, active);
                pool.insert(
                    Cand {
                        uri: u.to_string(),
                        title: sm.as_ref().and_then(|m| m.title.clone()),
                        artist: sm.as_ref().and_then(|m| m.artist.clone()),
                        album: sm.as_ref().and_then(|m| m.album.clone()),
                        album_id: sm.as_ref().and_then(|m| m.album_id.clone()),
                        year: None,
                        image: sm.as_ref().and_then(|m| m.image.clone()),
                        duration_ms: sm.as_ref().and_then(|m| m.duration_ms),
                        song: None,
                        stream_uri: acc.stream_uri,
                        plays_from: acc.plays_from,
                        reason: acc.reason,
                        sites: vec![item::label(svc).to_string()],
                        tags: HashSet::new(),
                        suggested_tags: Vec::new(),
                        network_tags: HashSet::new(),
                        from_network: false,
                        bookmarked: false,
                        why: Some("Pinned to this collection".into()),
                        direct_tag_match: true,
                        tagged_by: Vec::new(),
                        service_lookup: acc.lookup,
                        entry_uris: vec![u.to_string()],
                        sources: sm.into_iter().collect(),
                        recording: keys.recording.clone(),
                        block_lib_join: false,
                    },
                    keys,
                    false,
                );
            } else if u.starts_with("http") {
                let l_pre_global = data::load(p);
                let snap = super::song_ids::LocalSnapshot::from_result(&l_pre_global);
                let keys = super::song_ids::keys_for_uri(p, snap, u, None);
                let resolved = super::song_ids::resolve_song_cached(
                    p,
                    snap,
                    &super::song_ids::SongIdentity {
                        recording: keys.recording.clone(),
                        isrcs: keys.isrcs.clone(),
                        uris: vec![u.to_string()],
                        ..Default::default()
                    },
                    &order,
                    active,
                );
                let win = resolved.winner().cloned();
                let mut title = resolved.meta.title;
                let mut artist = resolved.meta.artist;
                let mut album = resolved.meta.album;
                let album_id = resolved.meta.album_id;
                let mut image = resolved.meta.image;
                let duration_ms = resolved.meta.duration_ms;
                let mut stream_uri = win.as_ref().and_then(|w| w.stream_uri.clone());
                let mut plays_from = win
                    .as_ref()
                    .map(|w| json!({ "service": w.service, "label": w.label }));
                let mut sites: Vec<String> = win.as_ref().map(|w| vec![w.label.clone()]).unwrap_or_default();
                let mut service_lookup = win
                    .as_ref()
                    .and_then(|w| w.url.as_deref())
                    .and_then(|wu| item::service_item_of_url(wu))
                    .filter(|(_, k, _)| *k == "track")
                    .map(|(svc, _, sid)| (svc, sid));
                let mut pinned_entry_uris = vec![u.to_string()];
                let mut pinned_recording = keys.recording.clone();
                let mut pool_keys = keys;
                let mut pinned_sources = resolved.sources;
                let mut block_lib_join = false;
                if public_net_norms.contains(&nu) {
                    if let Some(d) = data::discovery() {
                        if let Ok(Ok(Some(res))) =
                            tokio::time::timeout(std::time::Duration::from_secs(2), d.resource_for(u)).await
                        {
                            let card = {
                                let mut card = res.card;
                                if let Some(f) = res.details.facts {
                                    if card.mbid.is_none() {
                                        card.mbid = f.mbid.clone();
                                    }
                                    if card.isrc.is_none() {
                                        let isrcs = f.isrcs();
                                        if !isrcs.is_empty() {
                                            card.isrc = Some(isrcs.join("; "));
                                        }
                                    }
                                    if card.duration.is_none() {
                                        card.duration = f.duration;
                                    }
                                    if card.album.is_none() {
                                        card.album = f.album;
                                    }
                                    if card.artist.is_none() {
                                        card.artist = f.artist;
                                    }
                                }
                                if card.also_on.is_empty() && !res.details.also_on.is_empty() {
                                    card.also_on = res.details.also_on;
                                }
                                card
                            };
                            let fresh_l = super::data::load(p);
                            let snap = super::song_ids::LocalSnapshot::from_result(&fresh_l);
                            let img_opt = card
                                .image
                                .as_deref()
                                .filter(|i| i.starts_with("https://"))
                                .map(str::to_string);
                            p.isrc_cache.save_card(
                                u,
                                &card,
                                Some(&super::song_ids::CachedLinkMeta {
                                    title: card.name.clone(),
                                    artist: card.artist_hint(),
                                    album: card.album.clone(),
                                    album_id: None,
                                    image: img_opt.clone(),
                                    duration_ms: pm_pubky::song_identity::card_duration_ms(&card),
                                }),
                            );
                            let (card_keys, compat_also_on) = super::song_ids::card_compat(p, snap, &card);
                            let card_local_urls =
                                super::song_ids::card_local_match_urls(&card, &card_keys, &compat_also_on);
                            block_lib_join = !card_local_urls.contains(&card.uri.as_str())
                                || (card_keys.recording.is_none() && card_keys.isrcs.is_empty())
                                || card_local_urls
                                    .iter()
                                    .any(|lu| by_url.get(&norm_uri(lu)).is_some_and(|list| list.len() > 1));
                            if pinned_recording.is_none() {
                                pinned_recording = card_keys.recording.clone();
                            }
                            let card_meta_ok = !(super::song_ids::card_has_multiple_recordings(
                                &card,
                                card_keys.recording.as_deref(),
                            ) && card_keys.recording.is_none())
                                && super::song_ids::uri_compatible_with_recording(
                                    p,
                                    snap,
                                    u,
                                    card_keys.recording.as_deref(),
                                );
                            if card_meta_ok {
                                title = card.name.clone().or(title);
                                artist = card.artist_hint().or(artist);
                                album = card.album.clone().or(album);
                                image = card.image.clone().or(image);
                            }
                            pool_keys = card_keys.clone();
                            if norm_uri(u) != norm_uri(&card.uri) {
                                let keep_isrcs = pool_keys.isrcs.clone();
                                let keep_rec = pool_keys.recording.clone();
                                pool_keys.add_url(u);
                                if card_keys.isrcs.is_empty() {
                                    pool_keys.isrcs = keep_isrcs;
                                }
                                if card_keys.recording.is_none() {
                                    pool_keys.recording = keep_rec;
                                }
                            }
                            for also_u in &compat_also_on {
                                if !pinned_entry_uris.iter().any(|x| norm_uri(x) == norm_uri(also_u)) {
                                    pinned_entry_uris.push((*also_u).to_string());
                                }
                            }
                            push_card_sources(
                                p,
                                snap,
                                &card,
                                &card_keys,
                                &compat_also_on,
                                active,
                                &mut pinned_sources,
                            );
                            if let Some((svc, sid, su)) =
                                best_ordered_track(compat_also_on.iter().copied(), &order, active)
                            {
                                let cur_rank = win
                                    .as_ref()
                                    .filter(|_| stream_uri.is_some())
                                    .map_or(usize::MAX, |w| play_order_rank(&order, &w.service));
                                if stream_uri.is_none() || play_order_rank(&order, svc) < cur_rank {
                                    stream_uri = Some(su);
                                    plays_from = Some(json!({ "service": svc, "label": item::label(svc) }));
                                    service_lookup = Some((svc, sid));
                                }
                                let lbl = item::label(svc).to_string();
                                if !sites.contains(&lbl) {
                                    sites.push(lbl);
                                }
                            }
                        }
                    }
                }
                pool.insert(
                    Cand {
                        uri: u.to_string(),
                        title,
                        artist,
                        album,
                        album_id,
                        year: None,
                        image,
                        duration_ms,
                        song: None,
                        stream_uri,
                        plays_from,
                        reason: None,
                        sites,
                        tags: HashSet::new(),
                        suggested_tags: Vec::new(),
                        network_tags: HashSet::new(),
                        from_network: false,
                        bookmarked: false,
                        why: Some("Pinned to this collection".into()),
                        direct_tag_match: true,
                        tagged_by: Vec::new(),
                        service_lookup,
                        entry_uris: pinned_entry_uris,
                        sources: pinned_sources,
                        recording: pinned_recording,
                        block_lib_join,
                    },
                    pool_keys,
                    false,
                );
            }
        }
    }

    let is_pinned = |c: &Cand| -> bool {
        c.song.as_ref().is_some_and(|s| pinned_tids.contains(&s.id))
            || pinned_norms.contains(&norm_uri(&c.uri))
            || c.entry_uris.iter().any(|eu| pinned_norms.contains(&norm_uri(eu)))
    };

    let excl_artists: HashSet<String> = rules
        .exclude
        .artists
        .iter()
        .map(|a| a.trim().to_lowercase())
        .filter(|a| !a.is_empty())
        .collect();
    let now_unix = pm_pubky::ids::now_micros() / 1_000_000;
    let mut unchecked = 0usize;

    let mut tag_matched: Vec<Cand> = pool
        .finish()
        .into_iter()
        .filter(|c| {
            if is_pinned(c) {
                return true;
            }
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
        if let Some((svc, sid)) = c.service_lookup.clone() {
            if let Some(m) = item::cached_service_track_now_for(p, svc, &sid) {
                apply_hydrated_service_meta(c, svc, &m);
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
            cand_needs_service_lookup(p, c, needs_title, needs_artist, false, needs_duration)
                .map(|(svc, sid)| (idx, svc, sid))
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
    for mut c in tag_matched {
        if is_pinned(&c) {
            if c.why.is_none() {
                c.why = Some("Pinned to this collection".into());
            }
            if !pm_pubky::smart_rules::entry_excluded(&rules.exclude, &excl_artists, &c, now_unix) {
                kept.push(c);
            }
            continue;
        }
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
            cand_needs_service_lookup(p, c, true, false, true, true).map(|(svc, sid)| (idx, svc, sid))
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
    let mut has_bg_remaining = !bg_remaining.is_empty();
    if has_bg_remaining {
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

    let l_pre_global = data::load(p);
    let snap = super::song_ids::LocalSnapshot::from_result(&l_pre_global);
    let global_indices: Vec<(usize, super::song_ids::SongIdentity)> = kept
        .iter()
        .enumerate()
        .filter(|(_, c)| {
            let is_global_uri = matches!(
                pm_model::MusicUri::parse(c.uri.trim()),
                Ok(pm_model::MusicUri::Recording { .. } | pm_model::MusicUri::Isrc { .. })
            ) || c.recording.is_some();
            if c.song.is_some() || !is_global_uri {
                return false;
            }
            if !c.sources.iter().any(|s| s.available) {
                return true;
            }
            matches!(
                pm_model::MusicUri::parse(c.uri.trim()),
                Ok(pm_model::MusicUri::Isrc { .. })
            ) && super::song_ids::keys_for_uri(p, snap, &c.uri, None)
                .isrcs
                .iter()
                .any(|i| !p.isrc_cache.has_recs(i) && !p.isrc_cache.is_ambiguous_isrc_in(snap, i))
        })
        .map(|(idx, c)| {
            let mut uris = Vec::with_capacity(1 + c.entry_uris.len());
            if !c.uri.is_empty() {
                uris.push(c.uri.clone());
            }
            for u in &c.entry_uris {
                if !u.is_empty() && !uris.contains(u) {
                    uris.push(u.clone());
                }
            }
            (
                idx,
                super::song_ids::SongIdentity {
                    uris,
                    ..Default::default()
                },
            )
        })
        .collect();
    let mut global_results: HashMap<usize, super::song_ids::ResolvedSong> = HashMap::new();
    if !global_indices.is_empty() {
        let (head, tail) = if global_indices.len() > 16 {
            global_indices.split_at(16)
        } else {
            (global_indices.as_slice(), &[][..])
        };
        if !tail.is_empty() {
            has_bg_remaining = true;
        }
        let batch_deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(4);
        let resolved: Vec<(usize, super::song_ids::ResolvedSong)> =
            futures_util::stream::iter(head.iter().cloned())
                .map(|(idx, id)| {
                    let p_ref = p.clone();
                    let order_ref = order.clone();
                    async move {
                        let deadline = (tokio::time::Instant::now() + std::time::Duration::from_secs(2))
                            .min(batch_deadline);
                        let r = super::song_ids::resolve_song_until(&p_ref, &id, &order_ref, false, deadline)
                            .await;
                        (idx, r)
                    }
                })
                .buffer_unordered(6)
                .collect()
                .await;
        global_results = resolved.into_iter().collect();
    }

    // Re-read fresh `data.json` + `active_sources()` after all async waits before building output.
    let l_final = data::load(p);
    let final_snap = super::song_ids::LocalSnapshot::from_result(&l_final);
    let active = p.active_sources();
    for (idx, c) in kept.iter_mut().enumerate() {
        if c.song.is_some() {
            continue;
        }
        let mut uris = Vec::with_capacity(1 + c.entry_uris.len());
        if !c.uri.is_empty() {
            uris.push(c.uri.clone());
        }
        for u in &c.entry_uris {
            if !u.is_empty() && !uris.contains(u) {
                uris.push(u.clone());
            }
        }
        let id = super::song_ids::SongIdentity {
            uris,
            ..Default::default()
        };
        let mut res = super::song_ids::resolve_song_cached(p, final_snap, &id, &order, active);
        if !final_snap.is_unreadable() && !p.isrc_cache.is_unreadable() {
            if let Some(prev) = global_results.remove(&idx) {
                res.searched_tidal |= prev.searched_tidal;
                res.searched_qobuz |= prev.searched_qobuz;
            }
        }
        let is_ambig = final_snap.is_unreadable()
            || p.isrc_cache.is_unreadable()
            || res
                .isrcs
                .iter()
                .any(|i| p.isrc_cache.is_ambiguous_isrc_in(final_snap, i));
        let is_isrc_uri = matches!(
            pm_model::MusicUri::parse(c.uri.trim()),
            Ok(pm_model::MusicUri::Isrc { .. })
        );
        c.recording = res.recording;
        c.title = if is_isrc_uri && is_ambig {
            res.meta.title
        } else {
            res.meta.title.or_else(|| c.title.take())
        };
        c.artist = if is_ambig {
            res.meta.artist
        } else {
            res.meta.artist.or_else(|| c.artist.take())
        };
        c.album = if is_isrc_uri && is_ambig {
            res.meta.album
        } else {
            res.meta.album.or_else(|| c.album.take())
        };
        c.album_id = if is_isrc_uri && is_ambig {
            res.meta.album_id
        } else {
            res.meta.album_id.or_else(|| c.album_id.take())
        };
        c.image = if is_isrc_uri && is_ambig {
            res.meta.image
        } else {
            res.meta.image.or_else(|| c.image.take())
        };
        c.duration_ms = if is_isrc_uri && is_ambig {
            res.meta.duration_ms
        } else {
            res.meta.duration_ms.or(c.duration_ms)
        };
        c.sources = res.sources;
        c.sites = c.sources.iter().map(|s| s.label.clone()).collect();
        c.stream_uri = c
            .sources
            .iter()
            .find(|s| s.available)
            .and_then(|s| s.stream_uri.clone());
        c.plays_from = c
            .sources
            .iter()
            .find(|s| s.available)
            .map(|w| json!({ "service": w.service, "label": w.label }));
        c.reason = if c.sources.iter().any(|s| s.available) {
            None
        } else if let Some(unconn) = c.sources.iter().find(|s| !s.available) {
            Some(item::unplayable_reason(p, &unconn.service))
        } else if res.searched_tidal || res.searched_qobuz {
            Some(super::song_ids::not_found_on_services_reason(
                res.searched_tidal,
                res.searched_qobuz,
            ))
        } else {
            c.reason
                .take()
                .or_else(|| Some("No connected source has this song".into()))
        };
    }

    let public_norms: HashSet<String> = sched_public.iter().map(|u| norm_uri(u)).collect();
    sched_private.retain(|u| !public_norms.contains(&norm_uri(u)));
    let bg_public_pending =
        !sched_public.is_empty() && super::song_ids::schedule_links(p, sched_public, true);
    let bg_private_pending =
        !sched_private.is_empty() && super::song_ids::schedule_links(p, sched_private, false);
    let bg_links_pending = bg_public_pending || bg_private_pending;
    let bg_probes_pending = super::song_ids::schedule_song_probes(p, local_songs);
    let identity_pending = bg_links_pending || bg_probes_pending || has_bg_remaining;
    let mut full_order = vec!["library".to_string()];
    for o in &order {
        if !full_order.contains(o) {
            full_order.push(o.clone());
        }
    }
    let pos = |svc: &str| full_order.iter().position(|o| o == svc).unwrap_or(usize::MAX);

    let items: Vec<Value> = kept
        .iter()
        .map(|c| {
            let mut tags: Vec<&String> = c.tags.iter().collect();
            tags.sort();
            let mut sources = c.sources.clone();
            for sm in &mut sources {
                if sm.service == "library" {
                    continue;
                }
                if let Some(u) = &sm.url {
                    if c.recording.as_deref().is_some_and(|rec| {
                        !super::song_ids::uri_compatible_with_recording(p, final_snap, u, Some(rec))
                    }) {
                        continue;
                    }
                    if let Some(fresh) = cand_source_meta_for_url(
                        p,
                        u,
                        sm.title.as_deref(),
                        sm.artist.as_deref(),
                        sm.album.as_deref(),
                        sm.album_id.as_deref(),
                        sm.image.as_deref(),
                        sm.duration_ms,
                        active,
                    ) {
                        if fresh.title.is_some() {
                            sm.title = fresh.title;
                        }
                        if fresh.artist.is_some() {
                            sm.artist = fresh.artist;
                        }
                        if fresh.album.is_some() {
                            sm.album = fresh.album;
                        }
                        if fresh.album_id.is_some() {
                            sm.album_id = fresh.album_id;
                        }
                        if fresh.image.is_some() {
                            sm.image = fresh.image;
                        }
                        if fresh.duration_ms.is_some() {
                            sm.duration_ms = fresh.duration_ms;
                        }
                        sm.available = fresh.available;
                        sm.label = fresh.label;
                        sm.mode = fresh.mode;
                        sm.stream_uri = fresh.stream_uri;
                    }
                }
            }
            sources.sort_by_key(|s| (!s.available, pos(&s.service)));
            let win = pm_model::pick_winner(&sources, &full_order).map(|i| sources[i].clone());
            let plays_from = win
                .as_ref()
                .map(|w| {
                    json!({
                        "service": w.service,
                        "label": w.label,
                        "url": w.url,
                        "mode": w.mode,
                    })
                })
                .or_else(|| c.song.is_some().then(|| c.plays_from.clone()).flatten());
            let win_url = win
                .as_ref()
                .and_then(|w| w.url.clone())
                .unwrap_or_else(|| c.uri.clone());
            let win_stream = win
                .as_ref()
                .and_then(|w| w.stream_uri.clone())
                .or_else(|| c.song.is_some().then(|| c.stream_uri.clone()).flatten());
            let win_title = win
                .as_ref()
                .and_then(|w| w.title.clone())
                .or_else(|| c.title.clone());
            let win_artist = win
                .as_ref()
                .and_then(|w| w.artist.clone())
                .or_else(|| c.artist.clone());
            let win_album = win
                .as_ref()
                .and_then(|w| w.album.clone())
                .or_else(|| c.album.clone());
            let win_album_id = if win.is_some() {
                win.as_ref().and_then(|w| w.album_id.clone())
            } else if !sources.is_empty() {
                sources
                    .iter()
                    .find(|s| s.url.as_deref() == Some(c.uri.as_str()))
                    .or_else(|| sources.first())
                    .and_then(|s| s.album_id.clone())
            } else {
                c.album_id.clone()
            };
            let win_image = win
                .as_ref()
                .and_then(|w| w.image.clone())
                .or_else(|| c.image.clone());
            let win_duration = win.as_ref().and_then(|w| w.duration_ms).or(c.duration_ms);
            let mut obj = json!({
                "uri": win_url,
                "title": win_title,
                "artist": win_artist,
                "album": win_album,
                "album_id": win_album_id,
                "year": c.year,
                "image": win_image,
                "duration_ms": win_duration,
                "track": c.song.as_ref().map(|s| {
                    let mut v = s.track();
                    if v["duration_ms"].as_u64() == Some(0) {
                        v["duration_ms"] = Value::Null;
                    }
                    v
                }),
                "track_id": c.song.as_ref().map(|s| s.id),
                "stream_uri": win_stream,
                "plays_from": plays_from,
                "reason": if win.is_some() { Value::Null } else { json!(c.reason) },
                "sources": sources,
                "sites": c.sites,
                "tags": tags,
                "suggested": c.suggested_tags,
                "tagged_by": c.tagged_by,
                "page": win_url,
                "entry_uris": c.entry_uris,
            });
            if let Some(why) = &c.why {
                obj.as_object_mut()
                    .expect("json object")
                    .insert("why".into(), Value::String(why.clone()));
            }
            obj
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
        "identity_pending": identity_pending,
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
    use pm_sources::SessionStore;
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
        let music_dir = dir.path().join("data/music");
        std::fs::create_dir_all(&music_dir).unwrap();
        std::fs::write(
            music_dir.join("songs.json"),
            serde_json::to_vec(&vec![json!({
                "id": 501,
                "file": "501-local.flac",
                "title": "Local Album Song",
                "artists": ["Local Creator"],
                "album": "Local Dub Album",
                "album_artist": "Local Creator",
                "year": 2024,
                "container": "flac",
                "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                "bytes": 1234
            })])
            .unwrap(),
        )
        .unwrap();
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

    #[tokio::test]
    async fn phone_tag_scopes_keep_saved_collections_compatible_and_expand_services_truthfully() {
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const ANA: &str = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
        const STRANGER: &str = "agjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const TIDAL_ALBUM: &str = "https://tidal.com/album/7101";
        const TIDAL_ARTIST: &str = "https://tidal.com/artist/8101";
        const LOCAL_ALBUM_MB: &str = "https://musicbrainz.org/release/33333333-4444-5555-6666-777777777777";
        const DIRECT_SONG: &str = "https://tidal.com/track/991";

        let alb_hits = Arc::new(AtomicUsize::new(0));
        let art_hits = Arc::new(AtomicUsize::new(0));
        let mock = Router::new()
            .route(
                "/v1/albums/7101",
                get(|| async {
                    Json(json!({"id": 7101, "title": "Phone Dub", "artists": [{"name": "Ph Artist"}]}))
                }),
            )
            .route(
                "/v1/albums/7101/tracks",
                get({
                    let alb_hits = alb_hits.clone();
                    move || {
                        let alb_hits = alb_hits.clone();
                        async move {
                            alb_hits.fetch_add(1, Ordering::SeqCst);
                            let items: Vec<_> = (1..=25)
                                .map(|n| json!({"id": 71_000 + n, "title": format!("PhAlb {n}"), "trackNumber": n, "duration": 190, "artists": [{"name": "Ph Artist"}]}))
                                .collect();
                            Json(json!({"items": items, "totalNumberOfItems": 25}))
                        }
                    }
                }),
            )
            .route(
                "/v1/artists/8101/toptracks",
                get({
                    let art_hits = art_hits.clone();
                    move || {
                        let art_hits = art_hits.clone();
                        async move {
                            art_hits.fetch_add(1, Ordering::SeqCst);
                            let items: Vec<_> = (1..=23)
                                .map(|n| json!({"id": 81_000 + n, "title": format!("PhArt {n}"), "duration": 210, "artists": [{"name": "Ph Top"}]}))
                                .collect();
                            Json(json!({"items": items}))
                        }
                    }
                }),
            )
            .route(
                "/v1/search",
                get(|| async {
                    Json(json!({
                        "items": [
                            {"id": "la1", "uri": LOCAL_ALBUM_MB, "status": "ok", "type": "MusicRelease", "name": "Local Dub Album", "artist": "Local Creator"},
                            {"id": "a1", "uri": TIDAL_ALBUM, "status": "ok", "type": "MusicAlbum", "name": "Phone Dub", "artist": "Ph Artist"},
                            {"id": "ar1", "uri": TIDAL_ARTIST, "status": "ok", "type": "MusicGroup", "name": "Ph Top"}
                        ]
                    }))
                }),
            )
            .route(
                "/nexus/v0/stream/resources/by_ids",
                post(|| async {
                    Json(json!([
                        {
                            "resource": {"id": "rla", "uri": LOCAL_ALBUM_MB},
                            "tags": [
                                {"label": "dub", "taggers": [ANA], "taggers_count": 1}
                            ]
                        },
                        {
                            "resource": {"id": "ra", "uri": TIDAL_ALBUM},
                            "tags": [
                                {"label": "dub", "taggers": [ANA, STRANGER], "taggers_count": 2}
                            ]
                        },
                        {
                            "resource": {"id": "rar", "uri": TIDAL_ARTIST},
                            "tags": [
                                {"label": "dub", "taggers": [ANA], "taggers_count": 1}
                            ]
                        }
                    ]))
                }),
            )
            .route(
                "/nexus/v0/stream/users/by_ids",
                post(|Json(b): Json<Value>| async move {
                    let ids: Vec<String> = serde_json::from_value(b["user_ids"].clone()).unwrap();
                    let out: Vec<_> = ids
                        .into_iter()
                        .filter_map(|id| match id.as_str() {
                            ANA => Some(json!({"details": {"id": ANA, "name": "Ana", "links": []}, "relationship": {"following": true, "followed_by": false}})),
                            STRANGER => Some(json!({"details": {"id": STRANGER, "name": "Stranger", "links": []}, "relationship": {"following": false, "followed_by": false}})),
                            _ => None,
                        })
                        .collect();
                    Json(out)
                }),
            )
            .route(
                "/nexus/v0/user/{id}/following",
                get(|| async { Json(json!([ANA])) }),
            )
            .route(
                "/nexus/v0/user/{id}",
                get(|| async {
                    Json(json!({"details": {"id": ME, "name": "Me", "links": []}, "counts": {"followers": 0, "following": 1}}))
                }),
            );

        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(l, mock).await.unwrap() });
        let base = format!("http://127.0.0.1:{port}");

        super::clear_phone_group_cache();
        let disc = Arc::new(pm_pubky::Discovery::new(
            pm_pubky::PinakesClient::new(&pm_pubky::PmPubkyConfig {
                pinakes_base: base.clone(),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
            pm_pubky::NexusClient::new(&pm_pubky::PmPubkyConfig {
                nexus_base: format!("{base}/nexus"),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
        ));

        let dir = tempfile::tempdir().unwrap();
        let music_dir = dir.path().join("data/music");
        std::fs::create_dir_all(&music_dir).unwrap();
        std::fs::write(
            music_dir.join("songs.json"),
            serde_json::to_vec(&vec![json!({
                "id": 501,
                "file": "501-local.flac",
                "title": "Local Album Song",
                "artists": ["Local Creator"],
                "album": "Local Dub Album",
                "album_artist": "Local Creator",
                "year": 2024,
                "container": "flac",
                "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                "bytes": 1234
            })])
            .unwrap(),
        )
        .unwrap();
        let p = Phone::new(Config {
            dir: dir.path().join("data"),
            cache: dir.path().join("cache"),
            version: "0".into(),
            pubky: Some(ME.into()),
            tidal: TidalConf {
                auth_base: format!("{base}/auth"),
                login_base: format!("{base}/login"),
                v1_base: format!("{base}/v1"),
                browser: None,
                device: None,
            },
        })
        .unwrap();

        let st = pm_sources::tidal::full::ModeState {
            enabled: true,
            session: Some(pm_sources::tidal::full::Session {
                access_token: "AT".into(),
                expires_at: pm_sources::now_unix() + 3600,
                country: "CH".into(),
                user_id: Some("phone-acct".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let sv = serde_json::to_string(&st).unwrap();
        p.store
            .update(pm_sources::tidal::full::STATE_KEY, &mut |_| Some(sv.clone()));

        data::change(&p, |l| {
            l.tags.insert(
                "local-direct".into(),
                super::super::data::StoredTag {
                    uri: DIRECT_SONG.into(),
                    label: "dub".into(),
                    created_at: 1,
                    synced: false,
                    path: None,
                },
            );
            l.tags.insert(
                "local-alb".into(),
                super::super::data::StoredTag {
                    uri: TIDAL_ALBUM.into(),
                    label: "dub".into(),
                    created_at: 2,
                    synced: false,
                    path: None,
                },
            );
            l.tags.insert(
                "local-unrelated".into(),
                super::super::data::StoredTag {
                    uri: "https://tidal.com/track/71001".into(),
                    label: "chill".into(),
                    created_at: 3,
                    synced: false,
                    path: None,
                },
            );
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

                // 1. Saved `main` collection (no tag_albums / tag_artists) picks ONLY the direct song tag
                let (st0, r0) = run_preview(json!({"reach": "me", "tags": ["dub"], "limit": 200})).await;
                assert_eq!(st0, StatusCode::OK, "{r0}");
                assert_eq!(r0["matched"], 1, "{r0}");
                assert_eq!(r0["items"][0]["uri"], DIRECT_SONG);
                assert!(r0["items"][0].get("why").is_none());

                // 2. `tag_albums: true` on `reach: me` expands TIDAL album (capped at 20), with truthful `why`, and caches it
                let (st1, r1) =
                    run_preview(json!({"reach": "me", "tags": ["dub"], "tag_albums": true, "limit": 200}))
                        .await;
                assert_eq!(st1, StatusCode::OK, "{r1}");
                assert_eq!(r1["matched"], 21, "1 direct song + 20 capped album tracks: {r1}");
                assert_eq!(alb_hits.load(Ordering::SeqCst), 1);
                let alb_item = r1["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|it| it["title"] == "PhAlb 1")
                    .unwrap();
                assert_eq!(alb_item["why"], "album tagged #dub");

                // 3. `reach: following` with both switches: TIDAL album hits cache (still 1), artist expands 20, names only Ana (not Stranger), and `exclude`/`limit` win
                let (st2, r2) = run_preview(json!({
                    "reach": "following",
                    "tags": ["dub"],
                    "tag_albums": true,
                    "tag_artists": true,
                    "limit": 200
                }))
                .await;
                assert_eq!(st2, StatusCode::OK, "{r2}");
                assert_eq!(r2["matched"], 41, "{r2}");
                assert_eq!(alb_hits.load(Ordering::SeqCst), 1, "album cached");
                assert_eq!(art_hits.load(Ordering::SeqCst), 1);
                let local_alb = r2["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|it| it["title"] == "Local Album Song")
                    .unwrap();
                assert_eq!(local_alb["why"], "album tagged #dub by Ana", "{local_alb}");
                let net_alb = r2["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|it| it["title"] == "PhAlb 1")
                    .unwrap();
                assert_eq!(net_alb["why"], "album tagged #dub by Ana");
                assert!(!net_alb["why"].as_str().unwrap_or("").contains("Stranger"));

                let (st3, r3) = run_preview(json!({
                    "reach": "following",
                    "tags": ["dub"],
                    "tag_albums": true,
                    "tag_artists": true,
                    "exclude": {"artists": ["Ph Artist"]},
                    "limit": 5
                }))
                .await;
                assert_eq!(st3, StatusCode::OK, "{r3}");
                assert_eq!(r3["matched"], 21);
                assert_eq!(r3["items"].as_array().unwrap().len(), 5);
                assert!(!r3["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|it| it["title"] == "PhAlb 1"));
            })
            .await;
    }

    #[tokio::test]
    async fn suggested_smart_collection_uses_cached_album_and_duration_offline() {
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const URI_NAME_CACHE: &str = "https://tidal.com/track/99101";
        const URI_ISRC_CACHE: &str = "https://tidal.com/track/99102";
        const URI_NAME_SHORT: &str = "https://tidal.com/track/99103";

        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let music_dir = data_dir.join("music");
        std::fs::create_dir_all(&music_dir).unwrap();
        std::fs::write(
            music_dir.join("songs.json"),
            serde_json::to_vec(&vec![json!({
                "id": 701,
                "file": "701-local.flac",
                "title": "Local Canonical Song",
                "artists": ["Phone Artist"],
                "album": "Phone Album",
                "album_artist": "Phone Artist",
                "year": 2024,
                "duration_ms": 150_000,
                "canonical": "https://tidal.com/track/99701",
                "container": "flac",
                "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                "bytes": 1234
            })])
            .unwrap(),
        )
        .unwrap();
        let p = Phone::new(Config {
            dir: data_dir,
            cache: dir.path().join("cache"),
            version: "0".into(),
            pubky: Some(ME.into()),
            tidal: TidalConf {
                auth_base: "http://127.0.0.1:1/auth".into(),
                login_base: "http://127.0.0.1:1/login".into(),
                v1_base: "http://127.0.0.1:1/v1".into(),
                browser: None,
                device: None,
            },
        })
        .unwrap();

        let st = pm_sources::tidal::full::ModeState {
            enabled: true,
            session: Some(pm_sources::tidal::full::Session {
                access_token: "AT".into(),
                expires_at: pm_sources::now_unix() + 3600,
                country: "CH".into(),
                user_id: Some("phone-acct".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let sv = serde_json::to_string(&st).unwrap();
        p.store
            .update(pm_sources::tidal::full::STATE_KEY, &mut |_| Some(sv.clone()));

        p.names
            .put_many(vec![
                (
                    super::super::describe::cache_key(URI_NAME_CACHE),
                    super::super::describe::CachedName {
                        title: "Cached Name Ambient".into(),
                        artist: Some("Cache Artist".into()),
                        image: Some("https://img.example/a.jpg".into()),
                        kind: "track".into(),
                        site: Some("TIDAL".into()),
                        playable: Some("tidal:track:99101".into()),
                        album: Some("Cache Album".into()),
                        album_id: Some("tidal-99501".into()),
                        isrc: None,
                        duration_ms: Some(120_000),
                        at: 1,
                    },
                ),
                (
                    super::super::describe::cache_key(URI_NAME_SHORT),
                    super::super::describe::CachedName {
                        title: "Cached Name Two".into(),
                        artist: Some("Cache Artist".into()),
                        image: None,
                        kind: "track".into(),
                        site: Some("TIDAL".into()),
                        playable: Some("tidal:track:99103".into()),
                        album: Some("Second Album".into()),
                        album_id: Some("tidal-99503".into()),
                        isrc: None,
                        duration_ms: Some(120_000),
                        at: 2,
                    },
                ),
            ])
            .await;

        p.isrc_cache.save_link(
            URI_ISRC_CACHE,
            None,
            None,
            Some(&super::super::song_ids::CachedLinkMeta {
                title: Some("Cached Isrc Ambient".into()),
                artist: Some("Isrc Artist".into()),
                album: Some("Isrc Album".into()),
                album_id: Some("tidal-99502".into()),
                image: Some("https://img.example/b.jpg".into()),
                duration_ms: Some(120_000),
            }),
        );

        data::change(&p, |l| {
            l.suggested_enabled = Some(true);
            for u in [URI_NAME_CACHE, URI_ISRC_CACHE, URI_NAME_SHORT] {
                l.suggested_cache.insert(
                    u.into(),
                    super::super::data::StoredSuggested {
                        uri: u.into(),
                        kind: "track".into(),
                        labels: vec!["ambient".into()],
                        status: "ok".into(),
                        ..Default::default()
                    },
                );
            }
        })
        .unwrap();

        let rules: Rules = serde_json::from_value(json!({
            "reach": "suggested",
            "tags": ["ambient"],
            "minutes": 5,
            "limit": 20
        }))
        .unwrap();
        let (status, body) = read_json(preview(State(p.clone()), Json(rules)).await).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let items = body["items"].as_array().unwrap();
        assert_eq!(
            items.len(),
            3,
            "3 x 120s songs must all fit in 5 min (300s) offline using cached duration_ms: {body}"
        );
        let item_a = items.iter().find(|it| it["uri"] == URI_NAME_CACHE).unwrap();
        assert_eq!(item_a["album"], "Cache Album", "{item_a}");
        assert_eq!(item_a["album_id"], "tidal-99501", "{item_a}");
        assert_eq!(item_a["duration_ms"], 120_000, "{item_a}");
        assert_eq!(item_a["sources"][0]["album"], "Cache Album", "{item_a}");
        assert_eq!(item_a["sources"][0]["album_id"], "tidal-99501", "{item_a}");
        assert_eq!(item_a["sources"][0]["duration_ms"], 120_000, "{item_a}");

        let item_b = items.iter().find(|it| it["uri"] == URI_ISRC_CACHE).unwrap();
        assert_eq!(item_b["title"], "Cached Isrc Ambient", "{item_b}");
        assert_eq!(item_b["album"], "Isrc Album", "{item_b}");
        assert_eq!(item_b["album_id"], "tidal-99502", "{item_b}");
        assert_eq!(item_b["duration_ms"], 120_000, "{item_b}");
        assert_eq!(item_b["sources"][0]["album"], "Isrc Album", "{item_b}");
        assert_eq!(item_b["sources"][0]["duration_ms"], 120_000, "{item_b}");

        // Blank NameCache title must not discard valid cached album, album_id, and duration_ms.
        const URI_BLANK_TITLE: &str = "https://tidal.com/track/99104";
        const URI_BLANK_TWO: &str = "https://tidal.com/track/99105";
        p.names
            .put_many(vec![
                (
                    super::super::describe::cache_key(URI_BLANK_TITLE),
                    super::super::describe::CachedName {
                        title: "   ".into(),
                        artist: Some("Blank Title Artist".into()),
                        image: None,
                        kind: "track".into(),
                        site: Some("TIDAL".into()),
                        playable: Some("tidal:track:99104".into()),
                        album: Some("Blank Title Album".into()),
                        album_id: Some("tidal-99504".into()),
                        isrc: None,
                        duration_ms: Some(90_000),
                        at: 8,
                    },
                ),
                (
                    super::super::describe::cache_key(URI_BLANK_TWO),
                    super::super::describe::CachedName {
                        title: "Blank Title Follow".into(),
                        artist: Some("Blank Title Artist".into()),
                        image: None,
                        kind: "track".into(),
                        site: Some("TIDAL".into()),
                        playable: Some("tidal:track:99105".into()),
                        album: Some("Follow Album".into()),
                        album_id: Some("tidal-99505".into()),
                        isrc: None,
                        duration_ms: Some(60_000),
                        at: 9,
                    },
                ),
            ])
            .await;
        data::change(&p, |l| {
            for u in [URI_BLANK_TITLE, URI_BLANK_TWO] {
                l.suggested_cache.insert(
                    u.into(),
                    super::super::data::StoredSuggested {
                        uri: u.into(),
                        kind: "track".into(),
                        labels: vec!["blanktitle".into()],
                        status: "ok".into(),
                        ..Default::default()
                    },
                );
            }
        })
        .unwrap();
        let blank_rules: Rules = serde_json::from_value(json!({
            "reach": "suggested",
            "tags": ["blanktitle"],
            "sort": "most_played",
            "minutes": 2,
            "limit": 20
        }))
        .unwrap();
        let (bst, bbody) = read_json(preview(State(p.clone()), Json(blank_rules)).await).await;
        assert_eq!(bst, StatusCode::OK, "{bbody}");
        let bitems = bbody["items"].as_array().unwrap();
        assert_eq!(
            bitems.len(),
            2,
            "blank-title NameCache item must use 90s cached duration so second track fits in 2 min: {bbody}"
        );
        let blank_item = bitems.iter().find(|it| it["uri"] == URI_BLANK_TITLE).unwrap();
        assert_eq!(blank_item["album"], "Blank Title Album", "{blank_item}");
        assert_eq!(blank_item["album_id"], "tidal-99504", "{blank_item}");
        assert_eq!(blank_item["duration_ms"], 90_000, "{blank_item}");

        // Cross-service merged song: winning TIDAL source without album_id must not inherit Qobuz's album_id.
        const URI_TIDAL_CROSS: &str = "https://tidal.com/track/88202";
        const URI_QOBUZ_CROSS: &str = "https://open.qobuz.com/track/88101";
        p.names
            .put_many(vec![
                (
                    super::super::describe::cache_key(URI_TIDAL_CROSS),
                    super::super::describe::CachedName {
                        title: "Cross Service".into(),
                        artist: Some("Cross Artist".into()),
                        image: None,
                        kind: "track".into(),
                        site: Some("TIDAL".into()),
                        playable: Some("tidal:track:88202".into()),
                        album: Some("Cross Album".into()),
                        album_id: None,
                        isrc: Some("GBCROSS0001".into()),
                        duration_ms: Some(120_000),
                        at: 3,
                    },
                ),
                (
                    super::super::describe::cache_key(URI_QOBUZ_CROSS),
                    super::super::describe::CachedName {
                        title: "Cross Service".into(),
                        artist: Some("Cross Artist".into()),
                        image: None,
                        kind: "track".into(),
                        site: Some("Qobuz".into()),
                        playable: Some("qobuz:track:88101".into()),
                        album: Some("Cross Album".into()),
                        album_id: Some("qobuz-88555".into()),
                        isrc: Some("GBCROSS0001".into()),
                        duration_ms: Some(120_000),
                        at: 4,
                    },
                ),
            ])
            .await;
        p.isrc_cache
            .save_link(URI_TIDAL_CROSS, Some("GBCRS0000001"), None, None);
        p.isrc_cache
            .save_link(URI_QOBUZ_CROSS, Some("GBCRS0000001"), None, None);
        data::change(&p, |l| {
            for u in [URI_TIDAL_CROSS, URI_QOBUZ_CROSS] {
                l.suggested_cache.insert(
                    u.into(),
                    super::super::data::StoredSuggested {
                        uri: u.into(),
                        kind: "track".into(),
                        labels: vec!["cross".into()],
                        status: "ok".into(),
                        ..Default::default()
                    },
                );
            }
        })
        .unwrap();

        let cross_rules: Rules = serde_json::from_value(json!({
            "reach": "suggested",
            "tags": ["cross"],
            "limit": 20
        }))
        .unwrap();
        let (cst, cbody) = read_json(preview(State(p.clone()), Json(cross_rules)).await).await;
        assert_eq!(cst, StatusCode::OK, "{cbody}");
        let cross_item = &cbody["items"][0];
        assert_eq!(cross_item["plays_from"]["service"], "tidal", "{cross_item}");
        assert!(
            cross_item["album_id"].is_null(),
            "winning TIDAL item without album_id must not leak Qobuz album_id: {cross_item}"
        );
        let tidal_src = cross_item["sources"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["service"] == "tidal")
            .unwrap();
        assert!(tidal_src["album_id"].is_null(), "{tidal_src}");
        let qobuz_src = cross_item["sources"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["service"] == "qobuz")
            .unwrap();
        assert_eq!(qobuz_src["album_id"], "qobuz-88555", "{qobuz_src}");

        // Local phone song with a canonical TIDAL URI and cached TIDAL album_id must still pick "This phone".
        const URI_LOCAL_CANON: &str = "https://tidal.com/track/99701";
        p.names
            .put_many(vec![(
                super::super::describe::cache_key(URI_LOCAL_CANON),
                super::super::describe::CachedName {
                    title: "TIDAL Shadow Title".into(),
                    artist: Some("TIDAL Artist".into()),
                    image: None,
                    kind: "track".into(),
                    site: Some("TIDAL".into()),
                    playable: Some("tidal:track:99701".into()),
                    album: Some("TIDAL Album".into()),
                    album_id: Some("tidal-99701".into()),
                    isrc: None,
                    duration_ms: Some(150_000),
                    at: 5,
                },
            )])
            .await;
        data::change(&p, |l| {
            l.suggested_cache.insert(
                URI_LOCAL_CANON.into(),
                super::super::data::StoredSuggested {
                    uri: URI_LOCAL_CANON.into(),
                    kind: "track".into(),
                    labels: vec!["localcanon".into()],
                    status: "ok".into(),
                    ..Default::default()
                },
            );
        })
        .unwrap();
        let local_rules: Rules = serde_json::from_value(json!({
            "reach": "suggested",
            "tags": ["localcanon"],
            "limit": 20
        }))
        .unwrap();
        let (lst, lbody) = read_json(preview(State(p.clone()), Json(local_rules)).await).await;
        assert_eq!(lst, StatusCode::OK, "{lbody}");
        let local_item = &lbody["items"][0];
        assert_eq!(local_item["plays_from"]["service"], "library", "{local_item}");
        assert_eq!(local_item["stream_uri"], "track:701", "{local_item}");
        assert_eq!(local_item["album"], "Phone Album", "{local_item}");
        assert!(
            local_item["album_id"]
                .as_str()
                .is_some_and(|a| a.starts_with("lib-")),
            "local song must keep its lib- album_id: {local_item}"
        );

        // When no source is connected (win == None), primary Qobuz URI without album_id must not leak TIDAL album_id.
        const URI_QOBUZ_OFF: &str = "https://open.qobuz.com/track/88102";
        const URI_TIDAL_OFF: &str = "https://tidal.com/track/88203";
        p.store.put(pm_sources::tidal::full::STATE_KEY, None).unwrap();
        p.names
            .put_many(vec![
                (
                    super::super::describe::cache_key(URI_QOBUZ_OFF),
                    super::super::describe::CachedName {
                        title: "Offline Cross".into(),
                        artist: Some("Cross Artist".into()),
                        image: None,
                        kind: "track".into(),
                        site: Some("Qobuz".into()),
                        playable: Some("qobuz:track:88102".into()),
                        album: Some("Cross Album".into()),
                        album_id: None,
                        isrc: Some("GBCRS0000002".into()),
                        duration_ms: Some(120_000),
                        at: 6,
                    },
                ),
                (
                    super::super::describe::cache_key(URI_TIDAL_OFF),
                    super::super::describe::CachedName {
                        title: "Offline Cross".into(),
                        artist: Some("Cross Artist".into()),
                        image: None,
                        kind: "track".into(),
                        site: Some("TIDAL".into()),
                        playable: Some("tidal:track:88203".into()),
                        album: Some("Cross Album".into()),
                        album_id: Some("tidal-88666".into()),
                        isrc: Some("GBCRS0000002".into()),
                        duration_ms: Some(120_000),
                        at: 7,
                    },
                ),
            ])
            .await;
        p.isrc_cache
            .save_link(URI_QOBUZ_OFF, Some("GBCRS0000002"), None, None);
        p.isrc_cache
            .save_link(URI_TIDAL_OFF, Some("GBCRS0000002"), None, None);
        data::change(&p, |l| {
            for u in [URI_QOBUZ_OFF, URI_TIDAL_OFF] {
                l.suggested_cache.insert(
                    u.into(),
                    super::super::data::StoredSuggested {
                        uri: u.into(),
                        kind: "track".into(),
                        labels: vec!["crossoffline".into()],
                        status: "ok".into(),
                        ..Default::default()
                    },
                );
            }
        })
        .unwrap();
        let offline_cross_rules: Rules = serde_json::from_value(json!({
            "reach": "suggested",
            "tags": ["crossoffline"],
            "limit": 20
        }))
        .unwrap();
        let (ost, obody) = read_json(preview(State(p), Json(offline_cross_rules)).await).await;
        assert_eq!(ost, StatusCode::OK, "{obody}");
        let off_item = &obody["items"][0];
        assert_eq!(off_item["uri"], URI_QOBUZ_OFF, "{off_item}");
        assert!(
            off_item["sources"]
                .as_array()
                .unwrap()
                .iter()
                .all(|s| s["available"] == false),
            "both sources must be disconnected so win == None is exercised: {off_item}"
        );
        assert!(
            off_item["album_id"].is_null(),
            "disconnected primary Qobuz item without album_id must not leak TIDAL album_id: {off_item}"
        );
    }

    #[tokio::test]
    async fn suggested_smart_collection_ambiguous_isrc_leaks_no_cached_album_or_duration() {
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const ISRC_AMB: &str = "GBAMB0000077";
        const REC_A: &str = "11111111-1111-4111-8111-111111111111";
        const REC_B: &str = "22222222-2222-4222-8222-222222222222";
        const URI_AMB_ISRC: &str = "https://musicbrainz.org/isrc/GBAMB0000077";
        const URI_TIDAL_AMB: &str = "https://tidal.com/track/99201";
        const REC_CLEAN: &str = "33333333-3333-4333-8333-333333333333";
        const URI_CLEAN_REC: &str = "https://musicbrainz.org/recording/33333333-3333-4333-8333-333333333333";

        let dir = tempfile::tempdir().unwrap();
        let p = Phone::new(Config {
            dir: dir.path().join("data"),
            cache: dir.path().join("cache"),
            version: "0".into(),
            pubky: Some(ME.into()),
            tidal: TidalConf {
                auth_base: "http://127.0.0.1:1/auth".into(),
                login_base: "http://127.0.0.1:1/login".into(),
                v1_base: "http://127.0.0.1:1/v1".into(),
                browser: None,
                device: None,
            },
        })
        .unwrap();

        let st = pm_sources::tidal::full::ModeState {
            enabled: true,
            session: Some(pm_sources::tidal::full::Session {
                access_token: "AT".into(),
                expires_at: pm_sources::now_unix() + 3600,
                country: "CH".into(),
                user_id: Some("phone-acct".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let sv = serde_json::to_string(&st).unwrap();
        p.store
            .update(pm_sources::tidal::full::STATE_KEY, &mut |_| Some(sv.clone()));

        p.names
            .put_many(vec![
                (
                    super::super::describe::cache_key(URI_AMB_ISRC),
                    super::super::describe::CachedName {
                        title: "Leaked Amb Title".into(),
                        artist: Some("Leaked Artist".into()),
                        image: Some("https://img.example/amb.jpg".into()),
                        kind: "track".into(),
                        site: Some("MusicBrainz".into()),
                        playable: None,
                        album: Some("Leaked Amb Album".into()),
                        album_id: Some("tidal-99901".into()),
                        isrc: Some(ISRC_AMB.into()),
                        duration_ms: Some(30_000),
                        at: 1,
                    },
                ),
                (
                    super::super::describe::cache_key(URI_CLEAN_REC),
                    super::super::describe::CachedName {
                        title: "Clean Recording".into(),
                        artist: Some("Clean Artist".into()),
                        image: None,
                        kind: "track".into(),
                        site: Some("MusicBrainz".into()),
                        playable: None,
                        album: Some("Clean Album".into()),
                        album_id: None,
                        isrc: None,
                        duration_ms: Some(60_000),
                        at: 2,
                    },
                ),
            ])
            .await;

        p.isrc_cache
            .save_isrc_recs(ISRC_AMB, &[REC_A.into(), REC_B.into()]);
        p.isrc_cache.save_link(
            URI_AMB_ISRC,
            Some(ISRC_AMB),
            None,
            Some(&super::super::song_ids::CachedLinkMeta {
                title: Some("Leaked Isrc Link".into()),
                artist: Some("Leaked Artist".into()),
                album: Some("Leaked Isrc Album".into()),
                album_id: Some("tidal-99902".into()),
                image: Some("https://img.example/amb2.jpg".into()),
                duration_ms: Some(30_000),
            }),
        );
        p.isrc_cache.save_link(
            URI_TIDAL_AMB,
            Some(ISRC_AMB),
            Some(REC_A),
            Some(&super::super::song_ids::CachedLinkMeta {
                title: Some("Leaked Tidal Recording A".into()),
                artist: Some("Leaked Artist A".into()),
                album: Some("Leaked Tidal Album".into()),
                album_id: Some("tidal-99903".into()),
                image: Some("https://img.example/amb3.jpg".into()),
                duration_ms: Some(30_000),
            }),
        );
        p.isrc_cache.save_recording_isrcs(
            URI_CLEAN_REC,
            REC_CLEAN,
            &[],
            Some(&super::super::song_ids::CachedLinkMeta {
                title: Some("Clean Recording".into()),
                artist: Some("Clean Artist".into()),
                album: Some("Clean Album".into()),
                album_id: None,
                image: None,
                duration_ms: Some(60_000),
            }),
            true,
        );

        let now = pm_sources::now_unix();
        data::change(&p, |l| {
            l.suggested_enabled = Some(true);
            l.tags.insert(
                format!("{URI_AMB_ISRC}\0ambig"),
                super::super::data::StoredTag {
                    uri: URI_AMB_ISRC.into(),
                    label: "ambig".into(),
                    created_at: 1,
                    synced: false,
                    path: None,
                },
            );
            l.suggested_isrc_ids.insert(
                ISRC_AMB.into(),
                super::super::song_ids::IsrcIds {
                    recordings: vec![REC_A.into(), REC_B.into()],
                    artists: Vec::new(),
                    artist_names: Vec::new(),
                    next_retry_at: now + 86_400,
                },
            );
            for u in [URI_AMB_ISRC, URI_CLEAN_REC] {
                l.suggested_cache.insert(
                    u.into(),
                    super::super::data::StoredSuggested {
                        uri: u.into(),
                        kind: "track".into(),
                        labels: vec!["ambig".into()],
                        status: "ok".into(),
                        ..Default::default()
                    },
                );
            }
        })
        .unwrap();

        let rules: Rules = serde_json::from_value(json!({
            "reach": "suggested",
            "tags": ["ambig"],
            "sort": "most_played",
            "minutes": 1,
            "limit": 20
        }))
        .unwrap();
        let (status, body) = read_json(preview(State(p.clone()), Json(rules)).await).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let items = body["items"].as_array().unwrap();
        assert_eq!(
            items.len(),
            1,
            "ambiguous ISRC must use default duration budget, not leaked 30s cached duration: {body}"
        );
        let amb = &items[0];
        assert_eq!(amb["uri"], URI_AMB_ISRC, "{amb}");
        assert!(amb["title"].is_null(), "ambiguous ISRC leaked title: {amb}");
        assert!(amb["artist"].is_null(), "ambiguous ISRC leaked artist: {amb}");
        assert!(amb["album"].is_null(), "ambiguous ISRC leaked album: {amb}");
        assert!(amb["album_id"].is_null(), "ambiguous ISRC leaked album_id: {amb}");
        assert!(amb["image"].is_null(), "ambiguous ISRC leaked image: {amb}");
        assert!(
            amb["duration_ms"].is_null(),
            "ambiguous ISRC leaked duration_ms: {amb}"
        );
        assert!(
            amb["stream_uri"].is_null() && amb["plays_from"].is_null(),
            "ambiguous ISRC leaked playable stream: {amb}"
        );
        assert!(
            amb["sources"].as_array().is_some_and(|s| s.is_empty()),
            "ambiguous ISRC leaked source links: {amb}"
        );
    }

    #[tokio::test]
    async fn phone_network_smart_collection_keeps_card_also_on_playable_sources() {
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const REC_SEARCH: &str = "https://musicbrainz.org/recording/44444444-4444-4444-8444-444444444444";
        const QOBUZ_SEARCH: &str = "https://open.qobuz.com/track/31415";
        const REC_PINNED: &str = "https://musicbrainz.org/recording/55555555-5555-4555-8555-555555555555";
        const QOBUZ_PINNED: &str = "https://open.qobuz.com/track/27182";

        let mock = Router::new()
            .route(
                "/v1/search",
                get(|| async {
                    Json(json!({
                        "items": [
                            {
                                "id": "pw-also-1",
                                "uri": REC_SEARCH,
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Card With AlsoOn",
                                "artist": "Net Artist",
                                "also_on": [{"uri": QOBUZ_SEARCH, "site": "Qobuz"}]
                            },
                            {
                                "id": "pw-also-2",
                                "uri": REC_PINNED,
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Pinned Card With AlsoOn",
                                "artist": "Pin Artist",
                                "also_on": [{"uri": QOBUZ_PINNED, "site": "Qobuz"}]
                            }
                        ]
                    }))
                }),
            )
            .route(
                "/v1/resources/by-uri",
                get(|Query(q): Query<HashMap<String, String>>| async move {
                    if q.get("uri").map(String::as_str) == Some(REC_PINNED) {
                        return Json(json!({
                            "id": "pw-also-2",
                            "uri": REC_PINNED,
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Pinned Card With AlsoOn",
                            "artist": "Pin Artist",
                            "also_on": [{"uri": QOBUZ_PINNED, "site": "Qobuz"}]
                        }))
                        .into_response();
                    }
                    StatusCode::NOT_FOUND.into_response()
                }),
            );

        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(l, mock).await.unwrap() });
        let base = format!("http://127.0.0.1:{port}");

        let disc = Arc::new(pm_pubky::Discovery::new(
            pm_pubky::PinakesClient::new(&pm_pubky::PmPubkyConfig {
                pinakes_base: base.clone(),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
            pm_pubky::NexusClient::new(&pm_pubky::PmPubkyConfig {
                nexus_base: format!("{base}/nexus"),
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

        let q_app = pm_sources::qobuz::App {
            id: "app1".into(),
            secret: "sec1".into(),
            private_key: None,
            from: "test".into(),
            bundle_url: None,
        };
        let q_st = pm_sources::qobuz::ModeState {
            enabled: true,
            quality: "cd".into(),
            session: Some(pm_sources::qobuz::Session {
                token: "qtok".into(),
                user_id: Some("99".into()),
                ..Default::default()
            }),
            health: None,
        };
        p.store
            .put(
                pm_sources::qobuz::APP_KEY,
                Some(&serde_json::to_string(&q_app).unwrap()),
            )
            .unwrap();
        p.store
            .put(
                pm_sources::qobuz::STATE_KEY,
                Some(&serde_json::to_string(&q_st).unwrap()),
            )
            .unwrap();

        let p_cloned = p.clone();
        data::TEST_DISCOVERY
            .scope(disc, async {
                let rules: Rules = serde_json::from_value(json!({
                    "reach": "all",
                    "tags": ["alsoondub"],
                    "network_limit": 1,
                    "pinned": [REC_PINNED, QOBUZ_PINNED],
                    "limit": 20
                }))
                .unwrap();
                let (st, body) = read_json(preview(State(p_cloned), Json(rules)).await).await;
                assert_eq!(st, StatusCode::OK, "{body}");
                let items = body["items"].as_array().unwrap();
                assert_eq!(items.len(), 2, "{body}");

                let search_it = items.iter().find(|it| it["title"] == "Card With AlsoOn").unwrap();
                assert_eq!(
                    search_it["stream_uri"], "qobuz:track:31415",
                    "search card must keep playable also_on stream_uri: {search_it}"
                );
                assert_eq!(search_it["plays_from"]["service"], "qobuz", "{search_it}");
                assert!(
                    search_it["sources"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|s| s["service"] == "qobuz" && s["available"] == true),
                    "search card must keep playable qobuz source: {search_it}"
                );
                assert!(
                    search_it["entry_uris"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|u| u == QOBUZ_SEARCH),
                    "search card entry_uris must include also_on link: {search_it}"
                );

                let pinned_it = items
                    .iter()
                    .find(|it| it["title"] == "Pinned Card With AlsoOn")
                    .unwrap();
                assert_eq!(
                    pinned_it["stream_uri"], "qobuz:track:27182",
                    "pinned network card must keep playable also_on stream_uri: {pinned_it}"
                );
                assert_eq!(pinned_it["plays_from"]["service"], "qobuz", "{pinned_it}");
                assert!(
                    pinned_it["entry_uris"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|u| u == QOBUZ_PINNED),
                    "pinned card entry_uris must include also_on link: {pinned_it}"
                );
            })
            .await;
    }

    #[tokio::test]
    async fn suggested_smart_collection_pins_local_songs_playably_and_without_duplicates() {
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const URI_LOCAL_CANON: &str = "https://tidal.com/track/99701";
        const URI_TIDAL_SUG: &str = "https://tidal.com/track/88202";
        const URI_QOBUZ_SUG: &str = "https://open.qobuz.com/track/88101";

        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let music_dir = data_dir.join("music");
        std::fs::create_dir_all(&music_dir).unwrap();
        std::fs::write(
            music_dir.join("songs.json"),
            serde_json::to_vec(&vec![
                json!({
                    "id": 701,
                    "file": "701-local.flac",
                    "title": "Local Suggested Song",
                    "artists": ["Phone Artist"],
                    "album": "Phone Album",
                    "year": 2024,
                    "duration_ms": 150_000,
                    "canonical": URI_LOCAL_CANON,
                    "container": "flac",
                    "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                    "bytes": 1234
                }),
                json!({
                    "id": 702,
                    "file": "702-local.flac",
                    "title": "Local Pinned Only",
                    "artists": ["Phone Artist"],
                    "album": "Phone Album",
                    "year": 2024,
                    "duration_ms": 140_000,
                    "container": "flac",
                    "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                    "bytes": 1234
                }),
            ])
            .unwrap(),
        )
        .unwrap();

        let p = Phone::new(Config {
            dir: data_dir,
            cache: dir.path().join("cache"),
            version: "0".into(),
            pubky: Some(ME.into()),
            tidal: TidalConf {
                auth_base: "http://127.0.0.1:1/auth".into(),
                login_base: "http://127.0.0.1:1/login".into(),
                v1_base: "http://127.0.0.1:1/v1".into(),
                browser: None,
                device: None,
            },
        })
        .unwrap();

        let st = pm_sources::tidal::full::ModeState {
            enabled: true,
            session: Some(pm_sources::tidal::full::Session {
                access_token: "AT".into(),
                expires_at: pm_sources::now_unix() + 3600,
                country: "CH".into(),
                user_id: Some("phone-acct".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let sv = serde_json::to_string(&st).unwrap();
        p.store
            .update(pm_sources::tidal::full::STATE_KEY, &mut |_| Some(sv.clone()));

        const REC_SUG_MERGED: &str = "https://musicbrainz.org/recording/66666666-6666-4666-8666-666666666666";

        p.isrc_cache.save_link(
            URI_TIDAL_SUG,
            Some("GBPIN2400001"),
            Some("66666666-6666-4666-8666-666666666666"),
            Some(&super::super::song_ids::CachedLinkMeta {
                title: Some("Merged Suggested".into()),
                artist: Some("Sug Artist".into()),
                ..Default::default()
            }),
        );
        p.isrc_cache.save_link(
            URI_QOBUZ_SUG,
            Some("GBPIN2400001"),
            Some("66666666-6666-4666-8666-666666666666"),
            Some(&super::super::song_ids::CachedLinkMeta {
                title: Some("Merged Suggested".into()),
                artist: Some("Sug Artist".into()),
                ..Default::default()
            }),
        );

        data::change(&p, |l| {
            l.suggested_enabled = Some(true);
            for u in [URI_LOCAL_CANON, URI_TIDAL_SUG, URI_QOBUZ_SUG] {
                l.suggested_cache.insert(
                    u.into(),
                    super::super::data::StoredSuggested {
                        uri: u.into(),
                        kind: "track".into(),
                        labels: vec!["ambient".into()],
                        status: "ok".into(),
                        ..Default::default()
                    },
                );
            }
        })
        .unwrap();

        let rules: Rules = serde_json::from_value(json!({
            "reach": "suggested",
            "tags": ["ambient"],
            "pinned": ["track:701", "track:702", URI_QOBUZ_SUG, REC_SUG_MERGED],
            "limit": 20
        }))
        .unwrap();
        let (status, body) = read_json(preview(State(p.clone()), Json(rules)).await).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let items = body["items"].as_array().unwrap();
        assert_eq!(
            items.len(),
            3,
            "pinned songs already in Suggested must not duplicate: {body}"
        );

        let local_pinned_only = items.iter().find(|it| it["track_id"] == 702).unwrap();
        assert_eq!(
            local_pinned_only["stream_uri"], "track:702",
            "pinned local song in Suggested must carry stream_uri: {local_pinned_only}"
        );
        assert_eq!(
            local_pinned_only["plays_from"]["service"], "library",
            "{local_pinned_only}"
        );
        assert_eq!(
            local_pinned_only["sources"][0]["stream_uri"], "track:702",
            "pinned local song in Suggested must carry library source: {local_pinned_only}"
        );
        assert_eq!(local_pinned_only["why"], "Pinned to this collection");

        let local_existing = items.iter().find(|it| it["track_id"] == 701).unwrap();
        assert_eq!(local_existing["stream_uri"], "track:701", "{local_existing}");
        assert_eq!(local_existing["why"], "Pinned to this collection");

        let merged_sug = items.iter().find(|it| it["title"] == "Merged Suggested").unwrap();
        assert_eq!(merged_sug["why"], "Pinned to this collection");

        // When Suggested tags are turned off, pinning a local song still goes through Step 4
        // and must stay playable via its library source.
        data::change(&p, |l| {
            l.suggested_enabled = Some(false);
        })
        .unwrap();
        let rules_off: Rules = serde_json::from_value(json!({
            "reach": "suggested",
            "tags": ["ambient"],
            "pinned": ["track:702"],
            "limit": 20
        }))
        .unwrap();
        let (st_off, body_off) = read_json(preview(State(p), Json(rules_off)).await).await;
        assert_eq!(st_off, StatusCode::OK, "{body_off}");
        let items_off = body_off["items"].as_array().unwrap();
        assert_eq!(items_off.len(), 1, "{body_off}");
        assert_eq!(items_off[0]["track_id"], 702);
        assert_eq!(items_off[0]["stream_uri"], "track:702");
        assert_eq!(items_off[0]["sources"][0]["stream_uri"], "track:702");
    }

    #[tokio::test]
    async fn suggested_smart_collection_merges_pinned_recording_when_mbid_only_in_suggested_cache() {
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const URI_SUG: &str = "https://tidal.com/track/77701";
        const REC_MBID: &str = "77777777-7777-4777-8777-777777777777";
        const REC_URI: &str = "https://musicbrainz.org/recording/77777777-7777-4777-8777-777777777777";
        const REC_MBID_2: &str = "88888888-8888-4888-8888-888888888888";

        let dir = tempfile::tempdir().unwrap();
        let p = Phone::new(Config {
            dir: dir.path().join("data"),
            cache: dir.path().join("cache"),
            version: "0".into(),
            pubky: Some(ME.into()),
            tidal: TidalConf {
                auth_base: "http://127.0.0.1:1/auth".into(),
                login_base: "http://127.0.0.1:1/login".into(),
                v1_base: "http://127.0.0.1:1/v1".into(),
                browser: None,
                device: None,
            },
        })
        .unwrap();

        let st = pm_sources::tidal::full::ModeState {
            enabled: true,
            session: Some(pm_sources::tidal::full::Session {
                access_token: "AT".into(),
                expires_at: pm_sources::now_unix() + 3600,
                country: "CH".into(),
                user_id: Some("phone-acct".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let sv = serde_json::to_string(&st).unwrap();
        p.store
            .update(pm_sources::tidal::full::STATE_KEY, &mut |_| Some(sv.clone()));

        // Recording MBID is stored ONLY in `suggested_cache` (never written into `isrc_cache`).
        data::change(&p, |l| {
            l.suggested_enabled = Some(true);
            l.suggested_cache.insert(
                URI_SUG.into(),
                super::super::data::StoredSuggested {
                    uri: URI_SUG.into(),
                    kind: "track".into(),
                    mbid: Some(REC_MBID.into()),
                    labels: vec!["ambient".into()],
                    status: "ok".into(),
                    ..Default::default()
                },
            );
        })
        .unwrap();

        let rules: Rules = serde_json::from_value(json!({
            "reach": "suggested",
            "tags": ["ambient"],
            "pinned": [REC_URI],
            "limit": 20
        }))
        .unwrap();
        let (status, body) = read_json(preview(State(p.clone()), Json(rules)).await).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let items = body["items"].as_array().unwrap();
        assert_eq!(
            items.len(),
            1,
            "Suggested song with recording MBID only in suggested_cache must merge with pinned MB recording URI: {body}"
        );
        assert_eq!(items[0]["why"], "Pinned to this collection", "{body}");
        let entry_uris = items[0]["entry_uris"].as_array().unwrap();
        assert!(entry_uris.iter().any(|u| u == URI_SUG), "{body}");
        assert!(entry_uris.iter().any(|u| u == REC_URI), "{body}");

        // Direct guard checks on `cand_from_suggested`: ambiguous ISRC or multiple `mb:` keys must NOT
        // copy `mb:` into `sk.recording` or `Cand.recording`.
        p.isrc_cache
            .save_isrc_recs("USAMB2400001", &[REC_MBID.into(), REC_MBID_2.into()]);
        let l_snap = data::load(&p).unwrap();
        let order = super::super::stored_play_order(p.store.as_ref());
        let active = p.active_sources();

        let base_merged = |keys: Vec<String>| super::super::suggested::MergedPhoneSong {
            primary_uri: URI_SUG.into(),
            song: None,
            keys,
            artist_names: Vec::new(),
            user_tags: ["ambient".to_string()].into_iter().collect(),
            bookmarked: false,
            suggested_tags: Vec::new(),
            has_ok_suggested: true,
            entry_uris: vec![URI_SUG.into()],
            recording: None,
        };

        let (c_single, sk_single) = super::cand_from_suggested(
            &p,
            &l_snap,
            base_merged(vec![format!("mb:{REC_MBID}"), format!("uri:{URI_SUG}")]),
            &order,
            active,
        )
        .unwrap();
        assert_eq!(sk_single.recording.as_deref(), Some(REC_MBID));
        assert_eq!(c_single.recording.as_deref(), Some(REC_MBID));

        let (c_ambig, sk_ambig) = super::cand_from_suggested(
            &p,
            &l_snap,
            base_merged(vec![
                "isrc:USAMB2400001".into(),
                format!("mb:{REC_MBID}"),
                format!("uri:{URI_SUG}"),
            ]),
            &order,
            active,
        )
        .unwrap();
        assert_eq!(sk_ambig.recording, None);
        assert_eq!(c_ambig.recording, None);

        let (c_multi, sk_multi) = super::cand_from_suggested(
            &p,
            &l_snap,
            base_merged(vec![
                format!("mb:{REC_MBID}"),
                format!("mb:{REC_MBID_2}"),
                format!("uri:{URI_SUG}"),
            ]),
            &order,
            active,
        )
        .unwrap();
        assert_eq!(sk_multi.recording, None);
        assert_eq!(c_multi.recording, None);
    }

    #[tokio::test]
    async fn pinned_network_card_respects_play_order_for_also_on_and_service_lookup() {
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const REC_1: &str = "https://musicbrainz.org/recording/91111111-1111-4111-8111-111111111111";
        const TIDAL_1: &str = "https://tidal.com/track/91001";
        const ARCHIVE_1: &str = "https://archive.org/download/ordercheck-1/song1.flac";

        const REC_2: &str = "https://musicbrainz.org/recording/92222222-2222-4222-8222-222222222222";
        const TIDAL_2: &str = "https://tidal.com/track/92002";
        const ARCHIVE_2: &str = "https://archive.org/download/ordercheck-2/song2.flac";

        const REC_3: &str = "https://musicbrainz.org/recording/93333333-3333-4333-8333-333333333333";
        const TIDAL_3: &str = "https://tidal.com/track/93003";
        const QOBUZ_3: &str = "https://open.qobuz.com/track/93888";
        const ARCHIVE_3: &str = "https://archive.org/download/ordercheck-3/song3.flac";

        let tidal_calls: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let tidal_calls_srv = tidal_calls.clone();

        let mock = Router::new()
            .route(
                "/v1/search",
                get(|| async {
                    Json(json!({
                        "items": [{
                            "id": "pw-ord-seed",
                            "uri": "https://musicbrainz.org/release/90000000-0000-4000-8000-000000000000",
                            "status": "ok",
                            "type": "MusicAlbum",
                            "also_on": [
                                {"uri": REC_1},
                                {"uri": REC_2},
                                {"uri": REC_3}
                            ]
                        }]
                    }))
                }),
            )
            .route(
                "/v1/resources/by-uri",
                get(|Query(q): Query<HashMap<String, String>>| async move {
                    match q.get("uri").map(String::as_str) {
                        Some(REC_1) => Json(json!({
                            "id": "pw-ord-1",
                            "uri": REC_1,
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Order First AlsoOn",
                            "artist": "Order Artist",
                            "also_on": [
                                {"uri": ARCHIVE_1, "site": "Internet Archive"},
                                {"uri": TIDAL_1, "site": "TIDAL"}
                            ]
                        }))
                        .into_response(),
                        Some(REC_2) => Json(json!({
                            "id": "pw-ord-2",
                            "uri": REC_2,
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Keep Higher Winner",
                            "artist": "Order Artist",
                            "also_on": [
                                {"uri": ARCHIVE_2, "site": "Internet Archive"}
                            ]
                        }))
                        .into_response(),
                        Some(REC_3) => Json(json!({
                            "id": "pw-ord-3",
                            "uri": REC_3,
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Upgrade Lower Winner",
                            "artist": "Order Artist",
                            "also_on": [
                                {"uri": ARCHIVE_3, "site": "Internet Archive"},
                                {"uri": TIDAL_3, "site": "TIDAL"}
                            ]
                        }))
                        .into_response(),
                        _ => StatusCode::NOT_FOUND.into_response(),
                    }
                }),
            )
            .route(
                "/v1/tracks/{id}",
                get(move |Path(id): Path<String>| {
                    let tidal_calls_srv = tidal_calls_srv.clone();
                    async move {
                        tidal_calls_srv.lock().unwrap().push(id.clone());
                        Json(json!({
                            "id": id.parse::<u64>().unwrap_or(0),
                            "title": format!("TIDAL Hydrated {id}"),
                            "duration": 215
                        }))
                    }
                }),
            );

        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(l, mock).await.unwrap() });
        let base = format!("http://127.0.0.1:{port}");

        let disc = Arc::new(pm_pubky::Discovery::new(
            pm_pubky::PinakesClient::new(&pm_pubky::PmPubkyConfig {
                pinakes_base: base.clone(),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
            pm_pubky::NexusClient::new(&pm_pubky::PmPubkyConfig {
                nexus_base: format!("{base}/nexus"),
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
                auth_base: format!("{base}/auth"),
                login_base: format!("{base}/login"),
                v1_base: format!("{base}/v1"),
                browser: None,
                device: None,
            },
        })
        .unwrap();
        p.set_archive_base(&base);

        let q_app = pm_sources::qobuz::App {
            id: "app1".into(),
            secret: "sec1".into(),
            private_key: None,
            from: "test".into(),
            bundle_url: None,
        };
        let q_st = pm_sources::qobuz::ModeState {
            enabled: true,
            quality: "cd".into(),
            session: Some(pm_sources::qobuz::Session {
                token: "qtok".into(),
                user_id: Some("99".into()),
                ..Default::default()
            }),
            health: None,
        };
        p.store
            .put(
                pm_sources::qobuz::APP_KEY,
                Some(&serde_json::to_string(&q_app).unwrap()),
            )
            .unwrap();
        p.store
            .put(
                pm_sources::qobuz::STATE_KEY,
                Some(&serde_json::to_string(&q_st).unwrap()),
            )
            .unwrap();

        let st = pm_sources::tidal::full::ModeState {
            enabled: true,
            session: Some(pm_sources::tidal::full::Session {
                access_token: "AT".into(),
                expires_at: pm_sources::now_unix() + 3600,
                country: "CH".into(),
                user_id: Some("phone-acct".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let sv = serde_json::to_string(&st).unwrap();
        p.store
            .update(pm_sources::tidal::full::STATE_KEY, &mut |_| Some(sv.clone()));
        p.store
            .put(
                super::super::PLAY_ORDER_KEY,
                Some(&json!(["tidal", "archive", "qobuz", "jamendo", "audius"]).to_string()),
            )
            .unwrap();

        // Pre-seed REC_2 <-> GBORD2400002 <-> TIDAL_2 (keeps TIDAL over Archive) and
        // REC_3 <-> GBORD2400003 <-> QOBUZ_3 (upgrades Qobuz to higher-ranked TIDAL over Archive).
        p.isrc_cache.save_link(
            REC_2,
            Some("GBORD2400002"),
            Some("92222222-2222-4222-8222-222222222222"),
            None,
        );
        p.isrc_cache.save_link(
            TIDAL_2,
            Some("GBORD2400002"),
            Some("92222222-2222-4222-8222-222222222222"),
            None,
        );
        p.isrc_cache
            .save_isrc_recs("GBORD2400002", &["92222222-2222-4222-8222-222222222222".into()]);
        p.isrc_cache.save_link(
            REC_3,
            Some("GBORD2400003"),
            Some("93333333-3333-4333-8333-333333333333"),
            None,
        );
        p.isrc_cache.save_link(
            QOBUZ_3,
            Some("GBORD2400003"),
            Some("93333333-3333-4333-8333-333333333333"),
            None,
        );
        p.isrc_cache
            .save_isrc_recs("GBORD2400003", &["93333333-3333-4333-8333-333333333333".into()]);

        let p_cloned = p.clone();
        data::TEST_DISCOVERY
            .scope(disc, async {
                let rules: Rules = serde_json::from_value(json!({
                    "reach": "all",
                    "tags": ["ordercheck"],
                    "tag_albums": false,
                    "network_limit": 1,
                    "pinned": [REC_1, REC_2, REC_3],
                    "limit": 20
                }))
                .unwrap();
                let (status, body) = read_json(preview(State(p_cloned), Json(rules)).await).await;
                assert_eq!(status, StatusCode::OK, "{body}");
                let items = body["items"].as_array().unwrap();
                assert_eq!(items.len(), 3, "{body}");

                let it1 = items
                    .iter()
                    .find(|it| {
                        it["entry_uris"]
                            .as_array()
                            .is_some_and(|a| a.iter().any(|u| u == REC_1))
                    })
                    .unwrap_or_else(|| panic!("missing REC_1 in {body}"));
                assert_eq!(it1["stream_uri"], "tidal:track:91001", "{it1}");
                assert_eq!(it1["plays_from"]["service"], "tidal", "{it1}");
                assert_eq!(
                    it1["duration_ms"], 215_000,
                    "service_lookup must hydrate from TIDAL (ranked ahead of Archive in order): {it1}"
                );

                let it2 = items
                    .iter()
                    .find(|it| {
                        it["entry_uris"]
                            .as_array()
                            .is_some_and(|a| a.iter().any(|u| u == REC_2))
                    })
                    .unwrap_or_else(|| panic!("missing REC_2 in {body}"));
                assert_eq!(it2["stream_uri"], "tidal:track:92002", "{it2}");
                assert_eq!(it2["plays_from"]["service"], "tidal", "{it2}");
                assert_eq!(
                    it2["duration_ms"], 215_000,
                    "lower-ranked also_on must not overwrite higher-ranked TIDAL service_lookup: {it2}"
                );

                let it3 = items
                    .iter()
                    .find(|it| {
                        it["entry_uris"]
                            .as_array()
                            .is_some_and(|a| a.iter().any(|u| u == REC_3))
                    })
                    .unwrap_or_else(|| panic!("missing REC_3 in {body}"));
                assert_eq!(it3["stream_uri"], "tidal:track:93003", "{it3}");
                assert_eq!(it3["plays_from"]["service"], "tidal", "{it3}");
                assert_eq!(
                    it3["duration_ms"], 215_000,
                    "lower-ranked Qobuz winner must upgrade to TIDAL ahead of Archive in order: {it3}"
                );

                let calls = tidal_calls.lock().unwrap().clone();
                assert!(
                    calls.contains(&"91001".to_string()),
                    "expected TIDAL 91001 lookup: {calls:?}"
                );
                assert!(
                    calls.contains(&"92002".to_string()),
                    "expected TIDAL 92002 lookup: {calls:?}"
                );
                assert!(
                    calls.contains(&"93003".to_string()),
                    "expected TIDAL 93003 lookup: {calls:?}"
                );
            })
            .await;
    }

    #[tokio::test]
    async fn network_song_card_respects_play_order_for_also_on_and_service_lookup() {
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const REC_1: &str = "https://musicbrainz.org/recording/94444444-4444-4444-8444-444444444444";
        const TIDAL_1: &str = "https://tidal.com/track/94001";
        const ARCHIVE_1: &str = "https://archive.org/download/netordercheck-1/song1.flac";

        const ARCHIVE_2: &str = "https://archive.org/download/netordercheck-2/song2.flac";
        const TIDAL_2: &str = "https://tidal.com/track/94002";

        let tidal_calls: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let tidal_calls_srv = tidal_calls.clone();

        let mock = Router::new()
            .route(
                "/v1/search",
                get(|| async {
                    Json(json!({
                        "items": [
                            {
                                "id": "pw-netord-1",
                                "uri": REC_1,
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Net Order Recording Card",
                                "artist": "Net Order Artist",
                                "also_on": [
                                    {"uri": ARCHIVE_1, "site": "Internet Archive"},
                                    {"uri": TIDAL_1, "site": "TIDAL"}
                                ]
                            },
                            {
                                "id": "pw-netord-2",
                                "uri": ARCHIVE_2,
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Net Order Primary Archive Card",
                                "artist": "Net Order Artist",
                                "also_on": [
                                    {"uri": TIDAL_2, "site": "TIDAL"}
                                ]
                            }
                        ]
                    }))
                }),
            )
            .route(
                "/v1/tracks/{id}",
                get(move |Path(id): Path<String>| {
                    let tidal_calls_srv = tidal_calls_srv.clone();
                    async move {
                        tidal_calls_srv.lock().unwrap().push(id.clone());
                        Json(json!({
                            "id": id.parse::<u64>().unwrap_or(0),
                            "title": format!("TIDAL Net Hydrated {id}"),
                            "duration": 215
                        }))
                    }
                }),
            );

        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(l, mock).await.unwrap() });
        let base = format!("http://127.0.0.1:{port}");

        let disc = Arc::new(pm_pubky::Discovery::new(
            pm_pubky::PinakesClient::new(&pm_pubky::PmPubkyConfig {
                pinakes_base: base.clone(),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
            pm_pubky::NexusClient::new(&pm_pubky::PmPubkyConfig {
                nexus_base: format!("{base}/nexus"),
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
                auth_base: format!("{base}/auth"),
                login_base: format!("{base}/login"),
                v1_base: format!("{base}/v1"),
                browser: None,
                device: None,
            },
        })
        .unwrap();
        p.set_archive_base(&base);

        let st = pm_sources::tidal::full::ModeState {
            enabled: true,
            session: Some(pm_sources::tidal::full::Session {
                access_token: "AT".into(),
                expires_at: pm_sources::now_unix() + 3600,
                country: "CH".into(),
                user_id: Some("phone-acct".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let sv = serde_json::to_string(&st).unwrap();
        p.store
            .update(pm_sources::tidal::full::STATE_KEY, &mut |_| Some(sv.clone()));
        p.store
            .put(
                super::super::PLAY_ORDER_KEY,
                Some(&json!(["tidal", "archive", "qobuz", "jamendo", "audius"]).to_string()),
            )
            .unwrap();

        let p_cloned = p.clone();
        data::TEST_DISCOVERY
            .scope(disc, async {
                let rules: Rules = serde_json::from_value(json!({
                    "reach": "all",
                    "tags": ["netordercheck"],
                    "tag_albums": false,
                    "minutes": 5,
                    "limit": 20
                }))
                .unwrap();
                let (status, body) = read_json(preview(State(p_cloned), Json(rules)).await).await;
                assert_eq!(status, StatusCode::OK, "{body}");
                let items = body["items"].as_array().unwrap();
                assert_eq!(items.len(), 2, "{body}");

                let it1 = items
                    .iter()
                    .find(|it| {
                        it["entry_uris"]
                            .as_array()
                            .is_some_and(|a| a.iter().any(|u| u == REC_1))
                    })
                    .unwrap_or_else(|| panic!("missing Net Order Recording Card in {body}"));
                assert_eq!(it1["stream_uri"], "tidal:track:94001", "{it1}");
                assert_eq!(it1["plays_from"]["service"], "tidal", "{it1}");
                assert_eq!(it1["sites"], json!(["TIDAL", "Internet Archive"]), "{it1}");
                assert_eq!(
                    it1["duration_ms"], 215_000,
                    "network song card svc_hit must hydrate from TIDAL (ranked ahead of Archive in order): {it1}"
                );

                let it2 = items
                    .iter()
                    .find(|it| {
                        it["entry_uris"]
                            .as_array()
                            .is_some_and(|a| a.iter().any(|u| u == ARCHIVE_2))
                    })
                    .unwrap_or_else(|| panic!("missing Net Order Primary Archive Card in {body}"));
                assert_eq!(it2["stream_uri"], "tidal:track:94002", "{it2}");
                assert_eq!(it2["plays_from"]["service"], "tidal", "{it2}");
                assert_eq!(it2["sites"], json!(["TIDAL", "Internet Archive"]), "{it2}");
                assert_eq!(
                    it2["duration_ms"], 215_000,
                    "network song card also_on TIDAL must beat lower-ranked primary Archive card.uri: {it2}"
                );

                let calls = tidal_calls.lock().unwrap().clone();
                assert!(
                    calls.contains(&"94001".to_string()),
                    "expected TIDAL 94001 lookup: {calls:?}"
                );
                assert!(
                    calls.contains(&"94002".to_string()),
                    "expected TIDAL 94002 lookup: {calls:?}"
                );
            })
            .await;
    }

    #[tokio::test]
    async fn merged_network_cards_hydrate_and_play_from_highest_ranked_service() {
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const REC_MBID: &str = "95555555-5555-4555-8555-555555555555";
        const REC: &str = "https://musicbrainz.org/recording/95555555-5555-4555-8555-555555555555";
        const QOBUZ_1: &str = "https://open.qobuz.com/track/55001";
        const TIDAL_1: &str = "https://tidal.com/track/94003";

        let tidal_calls: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let tidal_calls_srv = tidal_calls.clone();

        let mock = Router::new()
            .route(
                "/v1/search",
                get(|| async {
                    Json(json!({
                        "items": [
                            {
                                "id": "pw-merge-q",
                                "uri": QOBUZ_1,
                                "mbid": REC_MBID,
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Qobuz Only Card",
                                "artist": "Merge Artist",
                                "image": "https://qobuz.example/cover.jpg",
                                "duration": 180
                            },
                            {
                                "id": "pw-merge-t",
                                "uri": REC,
                                "status": "ok",
                                "type": "MusicRecording",
                                "also_on": [
                                    {"uri": TIDAL_1, "site": "TIDAL"}
                                ]
                            }
                        ]
                    }))
                }),
            )
            .route(
                "/v1/tracks/{id}",
                get(move |Path(id): Path<String>| {
                    let tidal_calls_srv = tidal_calls_srv.clone();
                    async move {
                        tidal_calls_srv.lock().unwrap().push(id.clone());
                        Json(json!({
                            "id": id.parse::<u64>().unwrap_or(0),
                            "title": format!("TIDAL Merged Hydrated {id}"),
                            "duration": 215
                        }))
                    }
                }),
            );

        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(l, mock).await.unwrap() });
        let base = format!("http://127.0.0.1:{port}");

        let disc = Arc::new(pm_pubky::Discovery::new(
            pm_pubky::PinakesClient::new(&pm_pubky::PmPubkyConfig {
                pinakes_base: base.clone(),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
            pm_pubky::NexusClient::new(&pm_pubky::PmPubkyConfig {
                nexus_base: format!("{base}/nexus"),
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
                auth_base: format!("{base}/auth"),
                login_base: format!("{base}/login"),
                v1_base: format!("{base}/v1"),
                browser: None,
                device: None,
            },
        })
        .unwrap();

        let st = pm_sources::tidal::full::ModeState {
            enabled: true,
            session: Some(pm_sources::tidal::full::Session {
                access_token: "AT".into(),
                expires_at: pm_sources::now_unix() + 3600,
                country: "CH".into(),
                user_id: Some("phone-acct".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        p.store.update(pm_sources::tidal::full::STATE_KEY, &mut |_| {
            Some(serde_json::to_string(&st).unwrap())
        });
        let q_app = pm_sources::qobuz::App {
            id: "app1".into(),
            secret: "sec1".into(),
            private_key: None,
            from: "test".into(),
            bundle_url: None,
        };
        let q_st = pm_sources::qobuz::ModeState {
            enabled: true,
            quality: "cd".into(),
            session: Some(pm_sources::qobuz::Session {
                token: "qtok".into(),
                user_id: Some("99".into()),
                ..Default::default()
            }),
            health: None,
        };
        p.store
            .put(
                pm_sources::qobuz::APP_KEY,
                Some(&serde_json::to_string(&q_app).unwrap()),
            )
            .unwrap();
        p.store
            .put(
                pm_sources::qobuz::STATE_KEY,
                Some(&serde_json::to_string(&q_st).unwrap()),
            )
            .unwrap();
        p.store
            .put(
                super::super::PLAY_ORDER_KEY,
                Some(&json!(["tidal", "qobuz", "archive", "jamendo", "audius"]).to_string()),
            )
            .unwrap();

        let p_cloned = p.clone();
        data::TEST_DISCOVERY
            .scope(disc, async {
                let rules: Rules = serde_json::from_value(json!({
                    "reach": "all",
                    "tags": ["mergeordercheck"],
                    "tag_albums": false,
                    "minutes": 5,
                    "limit": 20
                }))
                .unwrap();
                let (status, body) = read_json(preview(State(p_cloned), Json(rules)).await).await;
                assert_eq!(status, StatusCode::OK, "{body}");
                let items = body["items"].as_array().unwrap();
                assert_eq!(
                    items.len(),
                    1,
                    "two cards for one recording must coalesce: {body}"
                );

                let it = &items[0];
                assert_eq!(it["stream_uri"], "tidal:track:94003", "{it}");
                assert_eq!(it["plays_from"]["service"], "tidal", "{it}");
                assert_eq!(it["title"], "TIDAL Merged Hydrated 94003", "{it}");
                assert_eq!(
                    it["duration_ms"], 215_000,
                    "merged card must hydrate duration from higher-ranked TIDAL, not Qobuz: {it}"
                );
                let calls = tidal_calls.lock().unwrap().clone();
                assert!(
                    calls.contains(&"94003".to_string()),
                    "expected TIDAL 94003 lookup after merging Qobuz + TIDAL cards: {calls:?}"
                );
            })
            .await;
    }

    #[tokio::test]
    async fn smart_preserves_case_sensitive_track_ids_across_pins_and_local_songs() {
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const URI_UPPER: &str = "https://open.spotify.com/track/AbCdEf";
        const URI_LOWER: &str = "https://open.spotify.com/track/aBcDeF";
        const REC_UPPER: &str = "11111111-1111-4111-8111-111111111111";
        const REC_LOWER: &str = "22222222-2222-4222-8222-222222222222";
        const REC_UNP_UPPER: &str = "33333333-3333-4333-8333-333333333333";
        const REC_UNP_LOWER: &str = "44444444-4444-4444-8444-444444444444";
        const UNPARSED_UPPER: &str = "https://example.com/track/AbCdEf";
        const UNPARSED_LOWER: &str = "https://example.com/track/aBcDeF";

        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let music_dir = data_dir.join("music");
        std::fs::create_dir_all(&music_dir).unwrap();
        std::fs::write(
            music_dir.join("songs.json"),
            serde_json::to_vec(&vec![json!({
                "id": 801,
                "file": "801-upper.flac",
                "title": "Case Upper Local",
                "artists": ["Case Artist"],
                "album": "Case Album",
                "year": 2025,
                "duration_ms": 180_000,
                "canonical": URI_UPPER,
                "container": "flac",
                "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                "bytes": 1234
            })])
            .unwrap(),
        )
        .unwrap();

        let p = Phone::new(Config {
            dir: data_dir,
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
        assert_eq!(p.songs.list().len(), 1, "local song 801 must load");

        // Populated identity cache with distinct case-sensitive entries (including unparsed URLs).
        p.isrc_cache.save_link(
            URI_UPPER,
            None,
            Some(REC_UPPER),
            Some(&super::super::song_ids::CachedLinkMeta {
                title: Some("Upper Spotify".into()),
                ..Default::default()
            }),
        );
        p.isrc_cache.save_link(
            URI_LOWER,
            None,
            Some(REC_LOWER),
            Some(&super::super::song_ids::CachedLinkMeta {
                title: Some("Lower Spotify".into()),
                ..Default::default()
            }),
        );
        p.isrc_cache.save_link(
            UNPARSED_UPPER,
            None,
            Some(REC_UNP_UPPER),
            Some(&super::super::song_ids::CachedLinkMeta {
                title: Some("Upper Unparsed".into()),
                ..Default::default()
            }),
        );
        assert!(
            p.isrc_cache.entry(UNPARSED_LOWER).is_none(),
            "case-distinct unparsed URL must not read upper-case cache entry"
        );
        p.isrc_cache.save_link(
            UNPARSED_LOWER,
            None,
            Some(REC_UNP_LOWER),
            Some(&super::super::song_ids::CachedLinkMeta {
                title: Some("Lower Unparsed".into()),
                ..Default::default()
            }),
        );
        // Legacy lowercase cache entry may satisfy an all-lowercase URL variant, never a mixed-case one.
        p.isrc_cache.save_link(
            "https://example.com/legacy/trackone",
            None,
            Some(REC_UNP_UPPER),
            None,
        );
        assert!(p
            .isrc_cache
            .entry("https://www.example.com/legacy/trackone/")
            .is_some());
        assert!(p
            .isrc_cache
            .entry("https://example.com/legacy/TrackOne")
            .is_none());

        let rules_in: Rules = serde_json::from_value(json!({
            "reach": "me",
            "tags": ["casetag"],
            "limit": 20
        }))
        .unwrap();
        let (st, created) = read_json(
            super::create(
                State(p.clone()),
                Json(super::CreateSmart {
                    name: "Case Check".into(),
                    rules: rules_in,
                }),
            )
            .await,
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "{created}");
        let smart_id = created["id"].as_str().unwrap().to_string();

        let (st1, _) = read_json(
            super::pin(
                State(p.clone()),
                Path(smart_id.clone()),
                Json(super::PinSong {
                    uri: URI_UPPER.into(),
                }),
            )
            .await,
        )
        .await;
        assert_eq!(st1, StatusCode::OK);
        let (st2, after_pin) = read_json(
            super::pin(
                State(p.clone()),
                Path(smart_id),
                Json(super::PinSong {
                    uri: URI_LOWER.into(),
                }),
            )
            .await,
        )
        .await;
        assert_eq!(st2, StatusCode::OK, "{after_pin}");
        assert_eq!(
            after_pin["pinned"].as_array().unwrap().len(),
            2,
            "pin() must preserve both case-distinct Spotify track IDs: {after_pin}"
        );

        let rules: Rules = serde_json::from_value(json!({
            "reach": "me",
            "tags": ["casetag"],
            "pinned": [URI_UPPER, URI_LOWER, UNPARSED_UPPER, UNPARSED_LOWER],
            "limit": 20
        }))
        .unwrap();
        let (status, body) = read_json(preview(State(p), Json(rules)).await).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let items = body["items"].as_array().unwrap();
        assert_eq!(
            items.len(),
            4,
            "case-distinct Spotify and unparsed track IDs must all stay separate in smart preview: {body}"
        );
        let upper_it = items
            .iter()
            .find(|it| it["uri"] == URI_UPPER)
            .unwrap_or_else(|| panic!("missing upper-case pin in {body}"));
        assert_eq!(upper_it["stream_uri"], "track:801", "{upper_it}");
        let lower_it = items
            .iter()
            .find(|it| it["uri"] == URI_LOWER)
            .unwrap_or_else(|| panic!("missing distinct lower-case pin in {body}"));
        assert!(
            lower_it["stream_uri"].is_null() && lower_it["plays_from"].is_null(),
            "case-mismatched Spotify ID must not adopt local song 801: {lower_it}"
        );
        assert_eq!(lower_it["title"], "Lower Spotify", "{lower_it}");
        let unp_lower_it = items
            .iter()
            .find(|it| it["uri"] == UNPARSED_LOWER)
            .unwrap_or_else(|| panic!("missing unparsed lower-case pin in {body}"));
        assert_eq!(unp_lower_it["title"], "Lower Unparsed", "{unp_lower_it}");
    }

    #[tokio::test]
    async fn legacy_lowercase_isrc_cache_never_leaks_mbid_to_case_distinct_pin() {
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const REC_UPPER: &str = "11111111-1111-4111-8111-111111111111";
        const SPOTIFY_UPPER: &str = "https://open.spotify.com/track/AbCdEf";
        const SPOTIFY_LOWER_LEGACY: &str = "https://open.spotify.com/track/abcdef";
        const UNPARSED_LOWER_LEGACY: &str = "https://example.com/track/abcdef";
        const TIDAL_NUMERIC: &str = "https://tidal.com/track/101";

        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        // Seed a pre-upgrade v0 isrc-cache.json (no `links_case_preserved` flag), where an
        // earlier version folded `.../AbCdEf` into `.../abcdef`.
        std::fs::write(
            data_dir.join("isrc-cache.json"),
            serde_json::to_vec(&json!({
                "links": {
                    SPOTIFY_LOWER_LEGACY: { "mbid": REC_UPPER, "title": "Old Upper Spotify" },
                    UNPARSED_LOWER_LEGACY: { "mbid": REC_UPPER, "title": "Old Upper Unparsed" },
                    TIDAL_NUMERIC: { "mbid": REC_UPPER, "title": "Numeric Tidal" }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let p = Phone::new(Config {
            dir: data_dir.clone(),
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

        assert!(
            p.isrc_cache.entry(SPOTIFY_LOWER_LEGACY).is_none(),
            "legacy lowercase Spotify key must not expose potentially case-folded MBID"
        );
        assert!(
            p.isrc_cache.entry(UNPARSED_LOWER_LEGACY).is_none(),
            "legacy lowercase unparsed key must not expose potentially case-folded MBID"
        );
        assert!(
            p.isrc_cache.entry(TIDAL_NUMERIC).is_some(),
            "numeric TIDAL entry in v0 cache must remain readable"
        );

        p.isrc_cache.save_link(
            SPOTIFY_UPPER,
            None,
            Some(REC_UPPER),
            Some(&super::super::song_ids::CachedLinkMeta {
                title: Some("Fresh Upper Spotify".into()),
                ..Default::default()
            }),
        );
        let rules: Rules = serde_json::from_value(json!({
            "reach": "me",
            "tags": ["legacycase"],
            "pinned": [SPOTIFY_UPPER, SPOTIFY_LOWER_LEGACY, UNPARSED_LOWER_LEGACY],
            "limit": 20
        }))
        .unwrap();
        let (status, body) = read_json(preview(State(p.clone()), Json(rules)).await).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let items = body["items"].as_array().unwrap();
        assert_eq!(
            items.len(),
            3,
            "legacy lowercase pins must not inherit REC_UPPER and merge with SPOTIFY_UPPER: {body}"
        );

        // Fresh post-upgrade save on the lowercase URI marks it case-preserving across reload.
        p.isrc_cache.save_link(
            SPOTIFY_LOWER_LEGACY,
            None,
            None,
            Some(&super::super::song_ids::CachedLinkMeta {
                title: Some("Fresh Lower Spotify".into()),
                ..Default::default()
            }),
        );
        p.isrc_cache.flush();
        let reopened = super::super::song_ids::IsrcCache::open(&data_dir);
        let got = reopened
            .entry(SPOTIFY_LOWER_LEGACY)
            .expect("refreshed lowercase entry must survive reload");
        assert_eq!(got.meta.title.as_deref(), Some("Fresh Lower Spotify"));
        assert!(
            got.mbid.is_none(),
            "refreshing legacy entry must drop old possibly-folded MBID: {got:?}"
        );
    }

    #[tokio::test]
    async fn smart_ambiguous_or_multi_recording_card_never_plays_unproven_also_on_or_local_song() {
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const REC_1: &str = "https://musicbrainz.org/recording/aaaaaaaa-1111-4111-8111-111111111111";
        const REC_2: &str = "https://musicbrainz.org/recording/bbbbbbbb-2222-4222-8222-222222222222";
        const ISRC_AMB: &str = "USAMB2400099";
        const ISRC_URI: &str = "https://musicbrainz.org/isrc/USAMB2400099";
        const ISRC_SEARCH_URI: &str = "http://musicbrainz.org/isrc/US-AMB-24-00099";
        const ISRC_PIN_MULTI: &str = "https://musicbrainz.org/isrc/USAMB2400088";
        const DUP_CANON_URI: &str = "https://tidal.com/track/88803";
        const TIDAL_UNPROVEN_1: &str = "https://tidal.com/track/99901";
        const TIDAL_UNPROVEN_2: &str = "https://tidal.com/track/99902";

        let mock = Router::new()
            .route(
                "/v1/search",
                get(|| async {
                    Json(json!({
                        "items": [
                            {
                                "id": "amb-search-isrc",
                                "uri": ISRC_SEARCH_URI,
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Ambiguous Search Row"
                            },
                            {
                                "id": "dup-canon-card",
                                "uri": DUP_CANON_URI,
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Dup Canon Network Card"
                            },
                            {
                                "id": "amb-seed-album",
                                "uri": "https://musicbrainz.org/release/90000000-0000-4000-8000-000000000099",
                                "status": "ok",
                                "type": "MusicAlbum",
                                "also_on": [{"uri": REC_1}, {"uri": ISRC_PIN_MULTI}]
                            }
                        ]
                    }))
                }),
            )
            .route(
                "/v1/resources/by-uri",
                get(|Query(q): Query<HashMap<String, String>>| async move {
                    match q.get("uri").map(String::as_str) {
                        Some(REC_1) => Json(json!({
                            "id": "amb-card-1",
                            "uri": REC_1,
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Ambiguous Recording Pin",
                            "facts": {"isrc": ISRC_AMB},
                            "also_on": [{"uri": TIDAL_UNPROVEN_1, "site": "TIDAL"}]
                        }))
                        .into_response(),
                        Some(ISRC_PIN_MULTI) => Json(json!({
                            "id": "amb-card-2",
                            "uri": ISRC_PIN_MULTI,
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Wrong Multi Title",
                            "also_on": [
                                {"uri": REC_1},
                                {"uri": REC_2},
                                {"uri": TIDAL_UNPROVEN_2, "site": "TIDAL"}
                            ]
                        }))
                        .into_response(),
                        _ => StatusCode::NOT_FOUND.into_response(),
                    }
                }),
            );

        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(l, mock).await.unwrap() });
        let base = format!("http://127.0.0.1:{port}");

        let disc = Arc::new(pm_pubky::Discovery::new(
            pm_pubky::PinakesClient::new(&pm_pubky::PmPubkyConfig {
                pinakes_base: base.clone(),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
            pm_pubky::NexusClient::new(&pm_pubky::PmPubkyConfig {
                nexus_base: format!("{base}/nexus"),
                user_agent_contact: "test".into(),
                ..Default::default()
            })
            .unwrap(),
        ));

        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let music_dir = data_dir.join("music");
        std::fs::create_dir_all(&music_dir).unwrap();
        std::fs::write(
            music_dir.join("songs.json"),
            serde_json::to_vec(&vec![
                json!({
                    "id": 802,
                    "file": "802-ambig-isrc.flac",
                    "title": "Local Ambiguous ISRC Song",
                    "artists": ["Ambig Artist"],
                    "album": "Ambig Album",
                    "year": 2025,
                    "duration_ms": 180_000,
                    "canonical": ISRC_URI,
                    "container": "flac",
                    "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                    "bytes": 1234
                }),
                json!({
                    "id": 803,
                    "file": "803-dup-a.flac",
                    "title": "Dup Local A",
                    "artists": ["Dup Artist"],
                    "album": "Dup Album",
                    "year": 2025,
                    "duration_ms": 180_000,
                    "canonical": DUP_CANON_URI,
                    "container": "flac",
                    "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                    "bytes": 1234
                }),
                json!({
                    "id": 804,
                    "file": "804-dup-b.flac",
                    "title": "Dup Local B",
                    "artists": ["Dup Artist"],
                    "album": "Dup Album",
                    "year": 2025,
                    "duration_ms": 180_000,
                    "canonical": DUP_CANON_URI,
                    "container": "flac",
                    "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                    "bytes": 1234
                }),
            ])
            .unwrap(),
        )
        .unwrap();

        let p = Phone::new(Config {
            dir: data_dir,
            cache: dir.path().join("cache"),
            version: "0".into(),
            pubky: Some(ME.into()),
            tidal: TidalConf {
                auth_base: format!("{base}/auth"),
                login_base: format!("{base}/login"),
                v1_base: format!("{base}/v1"),
                browser: None,
                device: None,
            },
        })
        .unwrap();
        assert_eq!(p.songs.list().len(), 3, "all 3 local songs must load");
        let st = pm_sources::tidal::full::ModeState {
            enabled: true,
            session: Some(pm_sources::tidal::full::Session {
                access_token: "AT".into(),
                expires_at: pm_sources::now_unix() + 3600,
                country: "CH".into(),
                user_id: Some("phone-acct".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let sv = serde_json::to_string(&st).unwrap();
        p.store
            .update(pm_sources::tidal::full::STATE_KEY, &mut |_| Some(sv.clone()));
        p.isrc_cache.save_isrc_recs(
            ISRC_AMB,
            &[
                "aaaaaaaa-1111-4111-8111-111111111111".into(),
                "bbbbbbbb-2222-4222-8222-222222222222".into(),
            ],
        );

        let p_cloned = p.clone();
        data::TEST_DISCOVERY
            .scope(disc, async {
                let rules: Rules = serde_json::from_value(json!({
                    "reach": "all",
                    "tags": ["ambigcheck"],
                    "tag_albums": false,
                    "network_limit": 5,
                    "pinned": [REC_1, ISRC_PIN_MULTI],
                    "limit": 20
                }))
                .unwrap();
                let (status, body) = read_json(preview(State(p_cloned), Json(rules)).await).await;
                assert_eq!(status, StatusCode::OK, "{body}");
                let items = body["items"].as_array().unwrap();

                let rec1_it = items
                    .iter()
                    .find(|it| {
                        it["entry_uris"]
                            .as_array()
                            .is_some_and(|a| a.iter().any(|u| u == REC_1))
                    })
                    .unwrap_or_else(|| panic!("missing REC_1 in {body}"));
                assert!(
                    rec1_it["stream_uri"].is_null(),
                    "pinned recording with ambiguous card ISRC must not play unproven also_on track: {rec1_it}"
                );

                let search_isrc_it = items
                    .iter()
                    .find(|it| {
                        it["uri"] == ISRC_SEARCH_URI
                            || (it["stream_uri"].is_null()
                                && it["entry_uris"]
                                    .as_array()
                                    .is_some_and(|a| a.iter().any(|u| u == ISRC_SEARCH_URI)))
                    })
                    .unwrap_or_else(|| panic!("missing Ambiguous Search Row in {body}"));
                assert!(
                    search_isrc_it["stream_uri"].is_null()
                        && search_isrc_it["plays_from"]["service"].as_str() != Some("library")
                        && !search_isrc_it["sites"]
                            .as_array()
                            .is_some_and(|s| s.iter().any(|x| x == "This phone")),
                    "ambiguous primary ISRC card must not merge onto local song 802 in PhonePool: {search_isrc_it}"
                );

                let dup_card_it = items
                    .iter()
                    .find(|it| it["title"] == "Dup Canon Network Card")
                    .unwrap_or_else(|| panic!("missing Dup Canon Network Card in {body}"));
                assert!(
                    dup_card_it["plays_from"]["service"].as_str() != Some("library")
                        && !dup_card_it["sites"]
                            .as_array()
                            .is_some_and(|s| s.iter().any(|x| x == "This phone")),
                    "network card matching duplicate canonical local songs must not adopt library songs in PhonePool: {dup_card_it}"
                );

                let multi_pin_it = items
                    .iter()
                    .find(|it| it["uri"] == ISRC_PIN_MULTI)
                    .unwrap_or_else(|| panic!("missing ISRC_PIN_MULTI in {body}"));
                assert!(
                    multi_pin_it["stream_uri"].is_null(),
                    "multi-recording card must not play unproven also_on track: {multi_pin_it}"
                );
                assert_ne!(
                    multi_pin_it["title"].as_str(),
                    Some("Wrong Multi Title"),
                    "multi-recording card must not leak card title onto ISRC entry: {multi_pin_it}"
                );
            })
            .await;
    }
}
