//! Collection song suggestions in phone mode, sharing ranking, artist caps, and paging with
//! the node via `pm_pubky::song_suggestions`, plus phone-mode TIDAL track radio (`pm-sources`).

use super::{data, err, item, qobuz, smart, songs, tidal, Phone};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_pubky::discovery::suggest_reach_tags_for;
use pm_pubky::pinakes::SearchQuery;
use pm_pubky::smart_rules::norm_url;
use pm_pubky::song_suggestions::{
    rank_song_suggestions, song_dedup_key, uri_key, SongCandidate, SongSuggestionsPage, SuggestionSource,
    SUGGESTED_SONGS_PAGE_SIZE,
};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const DISMISS_MAX: usize = 500;
const CACHE_TTL: Duration = Duration::from_secs(900);
const CACHE_MAX: usize = 64;

#[derive(Debug, Deserialize, Default)]
pub(crate) struct SuggestQuery {
    #[serde(default)]
    offset: usize,
}

#[derive(Debug, Deserialize)]
pub(crate) struct DismissBody {
    uri: String,
}

type TimedHits = HashMap<String, (Instant, Vec<pm_sources::types::SourceHit>)>;
fn phone_radio_cache() -> &'static Mutex<TimedHits> {
    static C: OnceLock<Mutex<TimedHits>> = OnceLock::new();
    C.get_or_init(Default::default)
}

fn radio_sema() -> &'static tokio::sync::Semaphore {
    static S: OnceLock<tokio::sync::Semaphore> = OnceLock::new();
    S.get_or_init(|| tokio::sync::Semaphore::new(2))
}

struct PhoneCollectionSeeds {
    name: String,
    collection_tags: Vec<String>,
    exclude_uris: HashSet<String>,
    exclude_song_keys: HashSet<String>,
    seed_songs: Vec<songs::Song>,
    target_uris_for_tags: Vec<String>,
    artist_names: Vec<String>,
    tidal_seeds: Vec<(String, String)>,
}

#[derive(Default)]
struct CachedItemMeta {
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    image: Option<String>,
    duration_ms: Option<u64>,
}

fn fill_text(dst: &mut Option<String>, src: Option<&str>) {
    if dst.is_none() {
        if let Some(clean) = src.map(str::trim).filter(|s| !s.is_empty()) {
            *dst = Some(clean.to_string());
        }
    }
}

fn cached_item_meta(p: &Phone, uri: &str) -> CachedItemMeta {
    let mut out = CachedItemMeta::default();
    merge_cached_item_meta(&mut out, p, uri);
    out
}

fn merge_cached_item_meta(out: &mut CachedItemMeta, p: &Phone, uri: &str) {
    let local_res = super::data::load(p);
    let order = super::stored_play_order(p.store.as_ref());
    let resolved = super::song_ids::resolve_song_cached(
        p,
        super::song_ids::LocalSnapshot::from_result(&local_res),
        &super::song_ids::SongIdentity::from_uri(uri),
        &order,
        p.active_sources(),
    );
    fill_text(&mut out.title, resolved.meta.title.as_deref());
    fill_text(&mut out.artist, resolved.meta.artist.as_deref());
    fill_text(&mut out.album, resolved.meta.album.as_deref());
    fill_text(&mut out.image, resolved.meta.image.as_deref());
    if out.duration_ms.is_none() {
        out.duration_ms = resolved.meta.duration_ms.filter(|&d| d > 0);
    }
}

fn push_artist(seen_artists: &mut HashSet<String>, artist_names: &mut Vec<String>, raw: &str) {
    let a = raw.trim();
    if !a.is_empty() && seen_artists.insert(a.to_lowercase()) {
        artist_names.push(a.to_string());
    }
}

fn known_song_artists(all_songs: &[songs::Song]) -> HashSet<String> {
    all_songs
        .iter()
        .flat_map(|s| s.artists.iter().map(|a| a.trim().to_lowercase()))
        .filter(|a| !a.is_empty())
        .collect()
}

fn push_cached_artists(
    known_artists: &HashSet<String>,
    seen_artists: &mut HashSet<String>,
    artist_names: &mut Vec<String>,
    raw: &str,
) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return;
    }
    // Keep comma-containing artist names intact when they match a local artist or when no
    // split part matches locally (so Qobuz searches the intact name without crowding out
    // other collection artists); split when local artists match the comma-joined parts.
    if known_artists.contains(&trimmed.to_lowercase()) {
        push_artist(seen_artists, artist_names, trimmed);
        return;
    }
    let parts: Vec<&str> = trimmed
        .split(',')
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .collect();
    if parts.len() > 1 && parts.iter().all(|p| known_artists.contains(&p.to_lowercase())) {
        for part in parts {
            push_artist(seen_artists, artist_names, part);
        }
        return;
    }
    push_artist(seen_artists, artist_names, trimmed);
    if parts.len() > 1 {
        for part in parts {
            if known_artists.contains(&part.to_lowercase()) {
                push_artist(seen_artists, artist_names, part);
            }
        }
    }
}

fn service_track_of_uri(raw: &str) -> Option<(&'static str, String)> {
    let t = raw.trim();
    if let Some((svc, "track", sid)) = item::service_item_of_url(t) {
        return Some((svc, sid));
    }
    let (svc_raw, rest) = t.split_once(':')?;
    let (kind, sid) = rest.split_once(':')?;
    if !kind.eq_ignore_ascii_case("track") || sid.is_empty() {
        return None;
    }
    match svc_raw.to_ascii_lowercase().as_str() {
        "tidal" => Some(("tidal", sid.to_string())),
        "qobuz" => Some(("qobuz", sid.to_string())),
        "jamendo" => Some(("jamendo", sid.to_string())),
        "audius" => Some(("audius", sid.to_string())),
        "archive" => Some(("archive", sid.to_string())),
        _ => None,
    }
}

fn insert_blocked_uri(blocked_uris: &mut HashSet<String>, raw: &str) {
    let uk = uri_key(raw);
    if uk.is_empty() {
        return;
    }
    blocked_uris.insert(uk);
    if let Some((svc, sid)) = service_track_of_uri(raw) {
        blocked_uris.insert(format!("{svc}:track:{sid}"));
        blocked_uris.insert(uri_key(&fallback_phone_url(svc, None, &sid)));
    }
}

fn is_blocked_uri(blocked_uris: &HashSet<String>, raw: &str) -> bool {
    if blocked_uris.contains(&uri_key(raw)) {
        return true;
    }
    if let Some((svc, sid)) = service_track_of_uri(raw) {
        return blocked_uris.contains(&format!("{svc}:track:{sid}"))
            || blocked_uris.contains(&uri_key(&fallback_phone_url(svc, None, &sid)));
    }
    false
}

fn push_target_uri(targets: &mut Vec<String>, raw: &str) {
    let u = raw.trim();
    if !u.is_empty()
        && !u.starts_with("track:")
        && !u.starts_with("library:")
        && !targets.iter().any(|x| x == u)
    {
        targets.push(u.to_string());
    }
}

fn push_tidal_seed(tidal_seeds: &mut Vec<(String, String)>, sid: &str, title: String) {
    if tidal_seeds.len() < 3 && !tidal_seeds.iter().any(|x| x.0 == sid) {
        tidal_seeds.push((sid.to_string(), title));
    }
}

fn phone_candidate(s: &songs::Song, source: SuggestionSource, reason: String, weight: f64) -> SongCandidate {
    let uri = s.canonical.clone().unwrap_or_else(|| format!("track:{}", s.id));
    SongCandidate {
        uri,
        title: s.title.clone(),
        artist: s.artists.join(", "),
        album: s.album.clone(),
        image: s
            .cover
            .is_some()
            .then(|| s.album_id().map(|a| format!("/v1/library/albums/{a}/cover")))
            .flatten(),
        duration_ms: s.duration_ms.filter(|&d| d > 0),
        track_id: Some(s.id),
        stream_uri: None,
        plays_from: Some("library".into()),
        source,
        reason,
        weight,
    }
}

fn play_order_rank(order: &[String], svc: &str) -> usize {
    order.iter().position(|o| o == svc).unwrap_or(usize::MAX)
}

fn fallback_phone_url(service: &str, stream_uri: Option<&str>, id: &str) -> String {
    let raw_id = stream_uri
        .and_then(|u| u.rsplit(':').next())
        .filter(|s| !s.is_empty())
        .unwrap_or(id);
    match service {
        "tidal" => format!("https://listen.tidal.com/track/{raw_id}"),
        "qobuz" => format!("https://open.qobuz.com/track/{raw_id}"),
        _ => stream_uri.unwrap_or(id).to_string(),
    }
}

fn hit_to_phone_candidate(
    by_url: &HashMap<String, &songs::Song>,
    h: &pm_sources::types::SourceHit,
    service: &str,
    source: SuggestionSource,
    reason: String,
    weight: f64,
) -> Option<SongCandidate> {
    let su = h.uri.clone()?;
    let canonical = if h.url.trim().is_empty() {
        fallback_phone_url(service, Some(&su), &h.id)
    } else {
        h.url.trim().to_string()
    };
    let matched = by_url.get(&norm_url(&canonical)).copied();
    Some(SongCandidate {
        uri: matched.and_then(|s| s.canonical.clone()).unwrap_or(canonical),
        title: matched
            .map(|s| s.title.clone())
            .unwrap_or_else(|| h.title.clone()),
        artist: matched
            .map(|s| s.artists.join(", "))
            .filter(|a| !a.is_empty())
            .or_else(|| h.creator.clone())
            .unwrap_or_default(),
        album: matched.and_then(|s| s.album.clone()),
        image: matched
            .and_then(|s| {
                s.cover
                    .is_some()
                    .then(|| s.album_id().map(|a| format!("/v1/library/albums/{a}/cover")))
                    .flatten()
            })
            .or_else(|| h.image.clone()),
        duration_ms: h.duration_ms.filter(|&d| d > 0),
        track_id: matched.map(|s| s.id),
        stream_uri: Some(su),
        plays_from: Some(service.to_string()),
        source,
        reason,
        weight,
    })
}

fn store_phone_dismissed(p: &Phone, storage_key: &str, uri: &str) -> Result<(), Box<Response>> {
    let clean = uri.trim();
    if clean.is_empty() {
        return Err(Box::new(err(StatusCode::BAD_REQUEST, "uri is required")));
    }
    let target = uri_key(clean);
    data::change(p, |l| {
        let list = l
            .song_suggestions_dismissed
            .entry(storage_key.to_string())
            .or_default();
        if !list.iter().any(|x| uri_key(x) == target) {
            list.push(clean.to_string());
            if list.len() > DISMISS_MAX {
                let drop_n = list.len() - DISMISS_MAX;
                list.drain(0..drop_n);
            }
        }
    })
    .map_err(|e| Box::new(data::not_kept(e)))?;
    Ok(())
}

async fn gather_and_rank_phone(
    p: &Arc<Phone>,
    l: &data::Local,
    seeds: PhoneCollectionSeeds,
    dismiss_key: &str,
    offset: usize,
) -> SongSuggestionsPage {
    let all_songs = p.songs.list();
    let by_url: HashMap<String, &songs::Song> = all_songs
        .iter()
        .filter_map(|s| s.canonical.as_ref().map(|u| (norm_url(u), s)))
        .collect();
    let by_id: HashMap<i64, &songs::Song> = all_songs.iter().map(|s| (s.id, s)).collect();

    let mut uri_tags: HashMap<String, Vec<String>> = HashMap::new();
    let mut tag_uris: HashMap<String, Vec<String>> = HashMap::new();
    for t in l.tags.values() {
        let nu = norm_url(&t.uri);
        uri_tags.entry(nu).or_default().push(t.label.clone());
        tag_uris.entry(t.label.clone()).or_default().push(t.uri.clone());
    }

    let mut shared_counts: HashMap<String, usize> = HashMap::new();
    let mut seed_tag_uris: HashSet<String> = HashSet::new();
    for s in &seeds.seed_songs {
        let nu = norm_url(s.canonical.as_deref().unwrap_or(&format!("track:{}", s.id)));
        seed_tag_uris.insert(nu.clone());
        if let Some(ls) = uri_tags.get(&nu) {
            for lbl in ls {
                *shared_counts.entry(lbl.clone()).or_default() += 1;
            }
        }
        let tk = format!("track:{}", s.id);
        seed_tag_uris.insert(tk.clone());
        if nu != tk {
            if let Some(ls) = uri_tags.get(&tk) {
                for lbl in ls {
                    *shared_counts.entry(lbl.clone()).or_default() += 1;
                }
            }
        }
    }
    for u in &seeds.target_uris_for_tags {
        let nu = norm_url(u);
        if !seed_tag_uris.insert(nu.clone()) {
            continue;
        }
        if let Some(ls) = uri_tags.get(&nu) {
            for lbl in ls {
                *shared_counts.entry(lbl.clone()).or_default() += 1;
            }
        }
    }

    let mut shared_sorted: Vec<(String, usize)> = shared_counts.into_iter().collect();
    shared_sorted.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    shared_sorted.truncate(5);

    let mut candidates: Vec<SongCandidate> = Vec::new();
    let seed_ids: HashSet<i64> = seeds.seed_songs.iter().map(|s| s.id).collect();

    // 1) Shared tags from your own tags + offline suggested labels on phone songs
    for (lbl, hits) in &shared_sorted {
        let reason = if *hits > 1 {
            format!("#{lbl}, like {hits} songs here")
        } else {
            format!("#{lbl}, in this collection")
        };
        let w = 3.2 + ((*hits).min(6) as f64) * 0.55;
        if let Some(us) = tag_uris.get(lbl) {
            for u in us.iter().take(40) {
                if let Some(tid) = u
                    .strip_prefix("track:")
                    .or_else(|| u.strip_prefix("library:track:"))
                    .and_then(|n| n.parse::<i64>().ok())
                {
                    if let Some(s) = by_id.get(&tid).filter(|s| !seed_ids.contains(&s.id)) {
                        candidates.push(phone_candidate(
                            s,
                            SuggestionSource::SharedTagYours,
                            reason.clone(),
                            w,
                        ));
                    }
                } else if let Some(s) = by_url.get(&norm_url(u)).filter(|s| !seed_ids.contains(&s.id)) {
                    candidates.push(phone_candidate(
                        s,
                        SuggestionSource::SharedTagYours,
                        reason.clone(),
                        w,
                    ));
                }
            }
        }
    }

    // 2) More by collection artists & similar album/genre songs on phone
    let artist_set: HashSet<String> = seeds.artist_names.iter().map(|a| a.to_lowercase()).collect();
    for s in &all_songs {
        if seed_ids.contains(&s.id) {
            continue;
        }
        if let Some(a) = s.artists.iter().find(|a| artist_set.contains(&a.to_lowercase())) {
            candidates.push(phone_candidate(
                s,
                SuggestionSource::MoreByArtist,
                format!("More by {a}"),
                3.0,
            ));
        } else if seeds
            .seed_songs
            .iter()
            .any(|seed| seed.album.is_some() && seed.album == s.album)
        {
            if let Some(seed) = seeds.seed_songs.iter().find(|seed| seed.album == s.album) {
                candidates.push(phone_candidate(
                    s,
                    SuggestionSource::SimilarLibrary,
                    format!("Sounds like “{}”", seed.title),
                    3.6,
                ));
            }
        }
    }

    // 3) Empty (or sparse) collection: match from name and collection tags
    if (seeds.seed_songs.is_empty() && seeds.tidal_seeds.is_empty()) || candidates.len() < 5 {
        let mut terms: Vec<String> = seeds.collection_tags.clone();
        for w in seeds.name.split(|c: char| !c.is_alphanumeric()) {
            let t = w.trim().to_lowercase();
            if t.chars().count() >= 3 && !terms.contains(&t) {
                terms.push(t);
            }
        }
        for tag in &seeds.collection_tags {
            let reason = format!("#{tag}, matches collection tags");
            if let Some(us) = tag_uris.get(tag) {
                for u in us.iter().take(25) {
                    if let Some(s) = u
                        .strip_prefix("track:")
                        .or_else(|| u.strip_prefix("library:track:"))
                        .and_then(|n| n.parse::<i64>().ok())
                        .and_then(|id| by_id.get(&id).copied())
                        .or_else(|| by_url.get(&norm_url(u)).copied())
                        .filter(|s| !seed_ids.contains(&s.id))
                    {
                        candidates.push(phone_candidate(
                            s,
                            SuggestionSource::CollectionSeedTag,
                            reason.clone(),
                            3.6,
                        ));
                    }
                }
            }
        }
        let name_reason = if seeds.name.trim().is_empty() {
            "On this phone".into()
        } else {
            format!("Matches “{}”", seeds.name.trim())
        };
        for s in &all_songs {
            if seed_ids.contains(&s.id) {
                continue;
            }
            let hay = format!(
                "{} {} {}",
                s.title,
                s.artists.join(" "),
                s.album.as_deref().unwrap_or("")
            )
            .to_lowercase();
            if terms.iter().any(|t| hay.contains(t)) {
                candidates.push(phone_candidate(
                    s,
                    SuggestionSource::CollectionSeedTag,
                    name_reason.clone(),
                    2.6,
                ));
            }
        }
    }

    let dismissed: HashSet<String> = l
        .song_suggestions_dismissed
        .get(dismiss_key)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .collect();
    let mut blocked_uris: HashSet<String> = HashSet::new();
    for u in &seeds.exclude_uris {
        insert_blocked_uri(&mut blocked_uris, u);
    }
    for u in &dismissed {
        insert_blocked_uri(&mut blocked_uris, u);
    }

    // 4) Follow / Network shared tags via Pinakes/Nexus (playable songs only)
    let tidal_on = tidal::streams(p);
    let qobuz_on = qobuz::streams(p);
    if let (Some(d), Some(vw)) = (data::discovery(), p.pubky.as_deref()) {
        let vw_clean = vw.trim_start_matches("pubky");
        let mut net_counts: HashMap<String, (usize, String, Option<String>)> = HashMap::new();
        let mut tagger_names: HashMap<String, String> = HashMap::new();
        if !seeds.target_uris_for_tags.is_empty() {
            let targets: Vec<(&str, &str)> = seeds
                .target_uris_for_tags
                .iter()
                .take(5)
                .map(|u| ("song", u.as_str()))
                .collect();
            let reach_tags = tokio::time::timeout(
                Duration::from_secs(3),
                suggest_reach_tags_for(d.nexus(), &targets, vw),
            )
            .await
            .unwrap_or_default();
            let mut who_keys: Vec<String> = Vec::new();
            for rt in &reach_tags {
                for k in &rt.tag.by {
                    if !who_keys.contains(k) {
                        who_keys.push(k.clone());
                    }
                }
            }
            if !who_keys.is_empty() {
                tagger_names = tokio::time::timeout(
                    Duration::from_secs(2),
                    pm_pubky::discovery::resolve_tagger_names(d.nexus(), &who_keys, Some(vw_clean)),
                )
                .await
                .unwrap_or_default();
            }
            for rt in reach_tags {
                let first_name = rt.tag.by.first().and_then(|k| {
                    tagger_names
                        .get(k)
                        .cloned()
                        .or_else(|| Some(k.chars().take(8).collect()))
                });
                net_counts
                    .entry(rt.tag.label)
                    .and_modify(|(c, o, who_nm)| {
                        *c += 1;
                        if rt.tag.origin == "following" {
                            *o = "following".into();
                        }
                        if who_nm.is_none() {
                            *who_nm = first_name.clone();
                        }
                    })
                    .or_insert((1, rt.tag.origin.to_string(), first_name));
            }
        }
        let mut qtags: Vec<String> = net_counts.keys().take(3).cloned().collect();
        for (l, _) in &shared_sorted {
            if !qtags.contains(l) && qtags.len() < 3 {
                qtags.push(l.clone());
            }
        }
        for l in &seeds.collection_tags {
            if !qtags.contains(l) && qtags.len() < 3 {
                qtags.push(l.clone());
            }
        }
        let mut per_tag_cards: Vec<(String, pm_pubky::pinakes::Card)> = Vec::new();
        for lbl in qtags {
            let q = SearchQuery {
                tags: Some(lbl.clone()),
                reach: Some("wot_2".into()),
                viewer: Some(vw_clean.to_string()),
                limit: Some(15),
                ..Default::default()
            };
            if let Ok(Ok(page)) = tokio::time::timeout(Duration::from_secs(3), d.pinakes().search(&q)).await {
                for card in page.items {
                    if matches!(card.type_.as_deref(), Some("MusicRecording" | "MusicComposition")) {
                        per_tag_cards.push((lbl.clone(), card));
                    }
                }
            }
        }
        if !per_tag_cards.is_empty() {
            let card_uris: Vec<String> = per_tag_cards.iter().map(|(_, c)| c.uri.clone()).collect();
            let views = tokio::time::timeout(
                Duration::from_secs(3),
                d.nexus().resources_by_uris(&card_uris, Some(vw_clean)),
            )
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default();
            let all_taggers: Vec<String> = views
                .iter()
                .flat_map(|v| v.tags.iter().flat_map(|t| t.taggers.iter().cloned()))
                .collect();
            let in_reach = if all_taggers.is_empty() {
                HashSet::new()
            } else {
                pm_pubky::discovery::in_reach_authors(d.nexus(), &all_taggers, "wot", Some(vw_clean))
                    .await
                    .unwrap_or_default()
            };
            let need_names: Vec<String> = all_taggers
                .into_iter()
                .filter(|k| in_reach.contains(k) && !tagger_names.contains_key(k))
                .collect();
            if !need_names.is_empty() {
                tagger_names.extend(
                    pm_pubky::discovery::resolve_tagger_names(d.nexus(), &need_names, Some(vw_clean)).await,
                );
            }
            let view_by_uri: HashMap<&str, &pm_pubky::nexus::ResourceView> =
                views.iter().map(|v| (v.resource.uri.as_str(), v)).collect();

            let fresh_l = super::data::load(p);
            let snap = super::song_ids::LocalSnapshot::from_result(&fresh_l);
            let active_now = p.active_sources();
            let order = super::stored_play_order(p.store.as_ref());
            for (lbl, card) in per_tag_cards {
                if is_blocked_uri(&blocked_uris, &card.uri) {
                    continue;
                }
                let card_keys = super::song_ids::keys_for_uri(p, snap, &card.uri, Some(&card));
                let card_multi = pm_pubky::song_identity::card_is_multi_recording(&card)
                    || card_keys
                        .isrcs
                        .iter()
                        .any(|i| p.isrc_cache.is_ambiguous_isrc_in(snap, i));
                let compat_also_on: Vec<&str> = if card_multi {
                    Vec::new()
                } else {
                    card.also_on
                        .iter()
                        .map(|a| a.uri.as_str())
                        .filter(|u| {
                            matches!(
                                pm_model::MusicUri::parse(u.trim()),
                                Ok(pm_model::MusicUri::Recording { .. })
                            ) || super::song_ids::uri_compatible_with_recording(
                                p,
                                snap,
                                u,
                                card_keys.recording.as_deref(),
                            )
                        })
                        .collect()
                };
                if compat_also_on.iter().any(|u| is_blocked_uri(&blocked_uris, u)) {
                    continue;
                }
                let local = by_url.get(&norm_url(&card.uri)).copied().or_else(|| {
                    compat_also_on
                        .iter()
                        .find_map(|u| by_url.get(&norm_url(u)).copied())
                });
                let svc_match = std::iter::once(card.uri.as_str())
                    .chain(compat_also_on.iter().copied())
                    .filter_map(|u| {
                        let (s, k, sid) = item::service_item_of_url(u)?;
                        if k != "track" || !active_now.has(s) {
                            return None;
                        }
                        let su = item::playable_uri(s, "track", &sid)?;
                        Some((s, u, su))
                    })
                    .min_by_key(|(s, _, _)| play_order_rank(&order, s));
                if local.is_none() && svc_match.is_none() {
                    continue;
                }
                let card_tagger_key = view_by_uri.get(card.uri.as_str()).and_then(|v| {
                    v.tags
                        .iter()
                        .find(|t| t.label == lbl)
                        .and_then(|t| t.taggers.iter().find(|k| in_reach.contains(*k)))
                });
                let who_nm = card_tagger_key
                    .and_then(|k| {
                        tagger_names
                            .get(k)
                            .cloned()
                            .or_else(|| Some(k.chars().take(8).collect()))
                    })
                    .or_else(|| net_counts.get(&lbl).and_then(|x| x.2.clone()));
                let hits_here = net_counts
                    .get(&lbl)
                    .map(|x| x.0)
                    .or_else(|| shared_sorted.iter().find(|x| x.0 == lbl).map(|x| x.1))
                    .unwrap_or(1);
                let is_fol = net_counts.get(&lbl).is_some_and(|x| x.1 == "following");
                let reason = match (who_nm.as_deref(), hits_here > 1) {
                    (Some(nm), true) => format!("#{lbl} by {nm}, like {hits_here} songs here"),
                    (Some(nm), false) => format!("#{lbl} by {nm}"),
                    (None, true) => format!("#{lbl}, like {hits_here} songs here"),
                    (None, false) => format!("#{lbl} in your network"),
                };
                let stream_uri = svc_match.as_ref().map(|(_, _, su)| su.clone());
                let cached = if local.is_none() {
                    let mut m = cached_item_meta(p, &card.uri);
                    if let Some((_, svc_url, _)) = svc_match {
                        merge_cached_item_meta(&mut m, p, svc_url);
                    }
                    m
                } else {
                    CachedItemMeta::default()
                };
                candidates.push(SongCandidate {
                    uri: local
                        .and_then(|s| s.canonical.clone())
                        .unwrap_or_else(|| card.uri.clone()),
                    title: local
                        .map(|s| s.title.clone())
                        .or_else(|| card.name.clone().filter(|s| !s.trim().is_empty()))
                        .or(cached.title)
                        .unwrap_or_default(),
                    artist: local
                        .map(|s| s.artists.join(", "))
                        .or_else(|| card.artist_hint().filter(|s| !s.trim().is_empty()))
                        .or(cached.artist)
                        .unwrap_or_default(),
                    album: local.and_then(|s| s.album.clone()).or(cached.album),
                    image: local
                        .and_then(|s| {
                            s.cover
                                .is_some()
                                .then(|| s.album_id().map(|a| format!("/v1/library/albums/{a}/cover")))
                                .flatten()
                        })
                        .or_else(|| card.image.filter(|s| !s.trim().is_empty()))
                        .or(cached.image),
                    duration_ms: local
                        .and_then(|s| s.duration_ms.filter(|&d| d > 0))
                        .or(cached.duration_ms),
                    track_id: local.map(|s| s.id),
                    stream_uri,
                    plays_from: Some(
                        local
                            .map(|_| "library")
                            .or_else(|| svc_match.as_ref().map(|(s, _, _)| *s))
                            .unwrap_or("tidal")
                            .into(),
                    ),
                    source: if is_fol {
                        SuggestionSource::SharedTagFollowing
                    } else {
                        SuggestionSource::SharedTagNetwork
                    },
                    reason,
                    weight: if is_fol { 4.6 } else { 3.4 },
                });
            }
        }
    }

    // 5) TIDAL track radio via `pm-sources` + Qobuz more-by when signed in on the phone
    if tidal_on && !seeds.tidal_seeds.is_empty() {
        if let Ok(sess) = tidal::session(p).await {
            let who_id = sess.user_id.clone().unwrap_or_default();
            for (tid, song_title) in seeds.tidal_seeds.iter().take(3) {
                let ck = format!("{who_id}:{tid}");
                let cached = {
                    let mut g = phone_radio_cache().lock().expect("phone radio cache poisoned");
                    g.retain(|_, (at, _)| at.elapsed() < CACHE_TTL);
                    g.get(&ck).map(|(_, v)| v.clone())
                };
                let hits = match cached {
                    Some(h) => h,
                    None => {
                        let _permit = radio_sema().acquire().await.ok();
                        let fetched = tokio::time::timeout(
                            Duration::from_secs(4),
                            pm_sources::tidal::library::track_radio(
                                &p.http,
                                &p.tidal.v1_base,
                                &sess,
                                tid,
                                12,
                            ),
                        )
                        .await
                        .ok()
                        .and_then(|r| r.ok())
                        .unwrap_or_default();
                        if !fetched.is_empty() {
                            let mut g = phone_radio_cache().lock().expect("phone radio cache poisoned");
                            if g.len() >= CACHE_MAX {
                                g.clear();
                            }
                            g.insert(ck, (Instant::now(), fetched.clone()));
                        }
                        fetched
                    }
                };
                let reason = if song_title.trim().is_empty() {
                    "TIDAL radio".to_string()
                } else {
                    format!("TIDAL radio after “{}”", song_title.trim())
                };
                for h in hits.iter().take(12) {
                    if let Some(c) = hit_to_phone_candidate(
                        &by_url,
                        h,
                        "tidal",
                        SuggestionSource::TidalRadio,
                        reason.clone(),
                        4.1,
                    ) {
                        candidates.push(c);
                    }
                }
            }
        }
    }

    if qobuz_on && !seeds.artist_names.is_empty() {
        if let Ok((app, sess)) = qobuz::ready(p) {
            for artist in seeds.artist_names.iter().take(2) {
                let want = artist.to_lowercase();
                if let Ok(Ok(hits)) = tokio::time::timeout(
                    Duration::from_secs(3),
                    pm_sources::qobuz::search(&p.http, &app, &sess.token, artist, 20),
                )
                .await
                {
                    let reason = format!("More by {artist}");
                    for h in hits
                        .into_iter()
                        .filter(|h| {
                            h.kind == "track"
                                && h.creator
                                    .as_deref()
                                    .is_some_and(|c| c.to_lowercase().contains(&want))
                        })
                        .take(8)
                    {
                        if let Some(c) = hit_to_phone_candidate(
                            &by_url,
                            &h,
                            "qobuz",
                            SuggestionSource::MoreByArtist,
                            reason.clone(),
                            2.8,
                        ) {
                            candidates.push(c);
                        }
                    }
                }
            }
        }
    }

    rank_song_suggestions(
        candidates,
        &seeds.exclude_uris,
        &seeds.exclude_song_keys,
        &blocked_uris,
        offset,
        SUGGESTED_SONGS_PAGE_SIZE,
    )
}

/// `GET /v1/playlists/{id}/suggestions?offset=0`.
pub(crate) async fn playlist_suggestions(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
    Query(q): Query<SuggestQuery>,
) -> Response {
    let l = match data::load(&p) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let Some(col) = l.playlists.get(&id).cloned() else {
        return err(StatusCode::NOT_FOUND, &format!("no collection {id}"));
    };
    let all_songs = p.songs.list();
    let known_artists = known_song_artists(&all_songs);
    let by_id: HashMap<i64, &songs::Song> = all_songs.iter().map(|s| (s.id, s)).collect();
    let by_url: HashMap<String, &songs::Song> = all_songs
        .iter()
        .filter_map(|s| s.canonical.as_ref().map(|u| (norm_url(u), s)))
        .collect();
    let mut exclude_uris = HashSet::new();
    let mut exclude_song_keys = HashSet::new();
    let mut seed_songs = Vec::new();
    let mut target_uris_for_tags = Vec::new();
    let mut artist_names = Vec::new();
    let mut seen_artists = HashSet::new();
    let mut tidal_seeds = Vec::new();

    for it in &col.playlist.items {
        exclude_uris.insert(it.uri.clone());
        let src_uri = it.source.as_ref().and_then(|src| src.uri.as_deref());
        if let Some(su) = src_uri {
            exclude_uris.insert(su.to_string());
        }
        let local_tid = it
            .uri
            .strip_prefix("track:")
            .or_else(|| it.uri.strip_prefix("library:track:"))
            .and_then(|n| n.parse::<i64>().ok());
        let local = local_tid
            .and_then(|tid| by_id.get(&tid).copied())
            .or_else(|| by_url.get(&norm_url(&it.uri)).copied());
        if let Some(s) = local {
            seed_songs.push((*s).clone());
            exclude_uris.insert(format!("track:{}", s.id));
            if let Some(canon) = s.canonical.as_deref() {
                exclude_uris.insert(canon.to_string());
                push_target_uri(&mut target_uris_for_tags, canon);
            } else {
                push_target_uri(&mut target_uris_for_tags, &it.uri);
            }
            let a_str = s.artists.join(", ");
            let sk = song_dedup_key(&s.title, &a_str);
            if !sk.is_empty() {
                exclude_song_keys.insert(sk);
            }
            for a in &s.artists {
                push_artist(&mut seen_artists, &mut artist_names, a);
            }
            if let Some((svc, "track", sid)) = item::service_item_of_url(&it.uri)
                .or_else(|| s.canonical.as_deref().and_then(item::service_item_of_url))
                .or_else(|| src_uri.and_then(item::service_item_of_url))
            {
                exclude_uris.insert(format!("{svc}:track:{sid}"));
                exclude_uris.insert(fallback_phone_url(svc, None, &sid));
                if svc == "tidal" {
                    push_tidal_seed(&mut tidal_seeds, &sid, s.title.clone());
                }
            }
        } else {
            push_target_uri(&mut target_uris_for_tags, &it.uri);
            let mut cached = cached_item_meta(&p, &it.uri);
            if let Some(su) = src_uri {
                merge_cached_item_meta(&mut cached, &p, su);
            }
            if let (Some(t), Some(a)) = (cached.title.as_deref(), cached.artist.as_deref()) {
                let sk = song_dedup_key(t, a);
                if !sk.is_empty() {
                    exclude_song_keys.insert(sk);
                }
            }
            if let Some(a) = cached.artist.as_deref() {
                push_cached_artists(&known_artists, &mut seen_artists, &mut artist_names, a);
            }
            if let Some((svc, "track", sid)) =
                item::service_item_of_url(&it.uri).or_else(|| src_uri.and_then(item::service_item_of_url))
            {
                exclude_uris.insert(format!("{svc}:track:{sid}"));
                exclude_uris.insert(fallback_phone_url(svc, None, &sid));
                if svc == "tidal" {
                    push_tidal_seed(&mut tidal_seeds, &sid, cached.title.unwrap_or_default());
                }
            }
        }
    }

    let own_post = data::own_collection_uri(&p, &id);
    let post_suffix = format!("/pub/social/v1/posts/{id}");
    let mut collection_tags = Vec::new();
    for t in l.tags.values() {
        let is_this_col = own_post.as_deref().map_or_else(
            || t.uri.ends_with(&post_suffix),
            |u| pm_pubky::schemas::post_uri(&t.uri).as_deref() == Some(u) || t.uri == u,
        );
        if is_this_col && !collection_tags.contains(&t.label) {
            collection_tags.push(t.label.clone());
        }
    }

    let seeds = PhoneCollectionSeeds {
        name: col.playlist.name,
        collection_tags,
        exclude_uris,
        exclude_song_keys,
        seed_songs,
        target_uris_for_tags,
        artist_names,
        tidal_seeds,
    };
    let page = gather_and_rank_phone(&p, &l, seeds, &format!("playlist:{id}"), q.offset).await;
    Json(page).into_response()
}

/// `POST /v1/playlists/{id}/suggestions/dismiss { uri }`.
pub(crate) async fn dismiss_playlist_suggestion(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
    Json(body): Json<DismissBody>,
) -> Response {
    let l = match data::load(&p) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    if !l.playlists.contains_key(&id) {
        return err(StatusCode::NOT_FOUND, &format!("no collection {id}"));
    }
    if let Err(resp) = store_phone_dismissed(&p, &format!("playlist:{id}"), &body.uri) {
        return *resp;
    }
    Json(serde_json::json!({ "dismissed": body.uri.trim() })).into_response()
}

/// `GET /v1/smart/{id}/suggestions?offset=0`.
pub(crate) async fn smart_suggestions(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
    Query(q): Query<SuggestQuery>,
) -> Response {
    let l = match data::load(&p) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let Some(sp) = l.smart.get(&id).cloned() else {
        return err(StatusCode::NOT_FOUND, "Smart collection not found");
    };
    let eval = smart::evaluate_for_suggestions(&p, &l, &sp.rules).await;
    let all_songs = p.songs.list();
    let known_artists = known_song_artists(&all_songs);
    let by_id: HashMap<i64, &songs::Song> = all_songs.iter().map(|s| (s.id, s)).collect();
    let by_url: HashMap<String, &songs::Song> = all_songs
        .iter()
        .filter_map(|s| s.canonical.as_ref().map(|u| (norm_url(u), s)))
        .collect();

    let mut exclude_uris: HashSet<String> = sp.rules.pinned.iter().cloned().collect();
    for tid in &sp.rules.exclude.tracks {
        exclude_uris.insert(format!("track:{tid}"));
    }
    let mut exclude_song_keys = HashSet::new();
    let mut seed_songs = Vec::new();
    let mut target_uris_for_tags = Vec::new();
    let mut artist_names = Vec::new();
    let mut seen_artists = HashSet::new();
    let mut tidal_seeds = Vec::new();

    if let Some(items) = eval["items"].as_array() {
        for it in items {
            let uri = it["uri"].as_str().unwrap_or_default();
            if !uri.is_empty() {
                exclude_uris.insert(uri.to_string());
                push_target_uri(&mut target_uris_for_tags, uri);
            }
            if let Some(pg) = it["page"].as_str().filter(|s| !s.is_empty()) {
                exclude_uris.insert(pg.to_string());
                push_target_uri(&mut target_uris_for_tags, pg);
            }
            if let Some(su) = it["stream_uri"].as_str() {
                exclude_uris.insert(su.to_string());
                if let Some(("tidal", "track", tid)) = item::service_item_of_url(su) {
                    if tidal_seeds.len() < 3 && !tidal_seeds.iter().any(|x: &(String, String)| x.0 == tid) {
                        tidal_seeds.push((tid.to_string(), it["title"].as_str().unwrap_or("").into()));
                    }
                }
            }
            if let Some(eus) = it["entry_uris"].as_array() {
                for eu in eus.iter().filter_map(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    exclude_uris.insert(eu.to_string());
                    push_target_uri(&mut target_uris_for_tags, eu);
                }
            }
            if let Some(srcs) = it["sources"].as_array() {
                for src in srcs {
                    if let Some(u) = src["url"].as_str().filter(|s| !s.is_empty()) {
                        exclude_uris.insert(u.to_string());
                    }
                    if let Some(su) = src["stream_uri"].as_str().filter(|s| !s.is_empty()) {
                        exclude_uris.insert(su.to_string());
                    }
                }
            }
            if let Some(("tidal", "track", tid)) = item::service_item_of_url(uri) {
                if tidal_seeds.len() < 3 && !tidal_seeds.iter().any(|x: &(String, String)| x.0 == tid) {
                    tidal_seeds.push((tid.to_string(), it["title"].as_str().unwrap_or("").into()));
                }
            }
            let local = it["track_id"]
                .as_i64()
                .and_then(|tid| by_id.get(&tid).copied())
                .or_else(|| by_url.get(&norm_url(uri)).copied());
            if let Some(s) = local {
                exclude_uris.insert(format!("track:{}", s.id));
                seed_songs.push(s.clone());
                let sk = song_dedup_key(&s.title, &s.artists.join(", "));
                if !sk.is_empty() {
                    exclude_song_keys.insert(sk);
                }
                for a in &s.artists {
                    if seen_artists.insert(a.to_lowercase()) {
                        artist_names.push(a.clone());
                    }
                }
            } else if let (Some(t), Some(a)) = (it["title"].as_str(), it["artist"].as_str()) {
                let sk = song_dedup_key(t, a);
                if !sk.is_empty() {
                    exclude_song_keys.insert(sk);
                }
                push_cached_artists(&known_artists, &mut seen_artists, &mut artist_names, a);
            }
        }
    }

    let seeds = PhoneCollectionSeeds {
        name: sp.name,
        collection_tags: sp.rules.tags,
        exclude_uris,
        exclude_song_keys,
        seed_songs,
        target_uris_for_tags,
        artist_names,
        tidal_seeds,
    };
    let page = gather_and_rank_phone(&p, &l, seeds, &format!("smart:{id}"), q.offset).await;
    Json(page).into_response()
}

/// `POST /v1/smart/{id}/suggestions/dismiss { uri }`.
pub(crate) async fn dismiss_smart_suggestion(
    State(p): State<Arc<Phone>>,
    Path(id): Path<String>,
    Json(body): Json<DismissBody>,
) -> Response {
    let l = match data::load(&p) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    if !l.smart.contains_key(&id) {
        return err(StatusCode::NOT_FOUND, "Smart collection not found");
    }
    if let Err(resp) = store_phone_dismissed(&p, &format!("smart:{id}"), &body.uri) {
        return *resp;
    }
    Json(serde_json::json!({ "dismissed": body.uri.trim() })).into_response()
}

#[cfg(test)]
mod phone_song_suggestions_tests {
    use super::*;
    use pm_sources::tidal::full::Session;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn read_body_json(resp: Response) -> serde_json::Value {
        let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn phone_playlist_uses_shared_tags_tidal_radio_dismiss_and_smart_pin() {
        // Start tiny local HTTP mock for TIDAL /tracks/777/radio
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                if let Ok((mut sock, _)) = listener.accept().await {
                    tokio::spawn(async move {
                        let mut buf = [0u8; 4096];
                        let _ = sock.read(&mut buf).await;
                        let body = serde_json::json!({
                            "items": [
                                {
                                    "id": 9001,
                                    "title": "Radio Pulse",
                                    "duration": 200,
                                    "streamReady": true,
                                    "allowStreaming": true,
                                    "artist": { "name": "Bicep" }
                                }
                            ]
                        })
                        .to_string();
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                    });
                }
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let music_dir = dir.path().join("data/music");
        std::fs::create_dir_all(&music_dir).unwrap();
        let u_seed = "https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111";
        let u_other = "https://musicbrainz.org/recording/22222222-2222-4222-8222-222222222222";
        let song_json = |id: i64, title: &str, artist: &str, album: &str, canon: &str| {
            serde_json::json!({
                "id": id,
                "file": format!("{id}-t.flac"),
                "title": title,
                "artists": [artist],
                "album": album,
                "album_artist": artist,
                "year": 2023,
                "container": "flac",
                "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                "bytes": 1000,
                "canonical": canon,
            })
        };
        std::fs::write(
            music_dir.join("songs.json"),
            serde_json::to_vec(&vec![
                song_json(1, "Archangel", "Burial", "Untrue", u_seed),
                song_json(2, "Near Dark", "Burial", "Untrue", u_other),
            ])
            .unwrap(),
        )
        .unwrap();

        let p = Phone::new(super::super::Config {
            dir: dir.path().join("data"),
            cache: dir.path().join("cache"),
            version: "0".into(),
            pubky: None,
            tidal: super::super::TidalConf {
                auth_base: format!("http://{addr}"),
                login_base: format!("http://{addr}"),
                v1_base: format!("http://{addr}"),
                browser: None,
                device: None,
            },
        })
        .unwrap();

        let sess: Session = serde_json::from_value(serde_json::json!({
            "access_token": "tok",
            "refresh_token": "ref",
            "expires_at": pm_sources::now_unix() + 3600,
            "user_id": "u1",
            "country": "GB",
        }))
        .unwrap();
        pm_sources::tidal::full::update(p.store.as_ref(), |st| {
            st.enabled = true;
            st.session = Some(sess.clone());
        });

        let now = pm_pubky::ids::now_micros();
        data::change(&p, |l| {
            l.tags.insert(
                "t1".into(),
                data::StoredTag {
                    uri: u_seed.into(),
                    label: "dubstep".into(),
                    created_at: now,
                    synced: true,
                    path: None,
                },
            );
            l.tags.insert(
                "t2".into(),
                data::StoredTag {
                    uri: u_other.into(),
                    label: "dubstep".into(),
                    created_at: now,
                    synced: true,
                    path: None,
                },
            );
            let mut pl = pm_pubky::Playlist::new("Phone Crate", None, None, vec![]);
            pl.items.push(pm_pubky::PlaylistItem {
                uri: "https://listen.tidal.com/track/777".into(),
                added_at: now,
                source: None,
            });
            pl.items.push(pm_pubky::PlaylistItem {
                uri: u_seed.into(),
                added_at: now,
                source: None,
            });
            l.playlists.insert(
                "pl1".into(),
                data::StoredCollection {
                    id: "pl1".into(),
                    playlist: pl,
                    visibility: "private".into(),
                    synced: true,
                    priv_head: None,
                    pub_head: None,
                    base: None,
                    pub_retry: false,
                    local_sources: Default::default(),
                },
            );
            l.smart.insert(
                "sm1".into(),
                data::StoredSmart {
                    id: "sm1".into(),
                    name: "Phone Dub".into(),
                    rules: serde_json::from_value(serde_json::json!({
                        "rules": [{ "field": "artist", "op": "contains", "value": "NoSuchArtist" }],
                        "tags": ["dubstep"],
                        "reach": "me"
                    }))
                    .unwrap(),
                    updated_at: now,
                },
            );
        })
        .unwrap();

        let resp = playlist_suggestions(
            State(p.clone()),
            Path("pl1".into()),
            Query(SuggestQuery::default()),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK);
        let body = read_body_json(resp).await;
        let titles: Vec<&str> = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x["title"].as_str().unwrap())
            .collect();
        assert!(
            titles.contains(&"Near Dark"),
            "local tag+album pick present: {body}"
        );
        assert!(
            titles.contains(&"Radio Pulse"),
            "TIDAL radio via pm-sources works on phone mode: {body}"
        );

        // Dismiss Near Dark on phone
        let dresp = dismiss_playlist_suggestion(
            State(p.clone()),
            Path("pl1".into()),
            Json(DismissBody { uri: u_other.into() }),
        )
        .await;
        assert_eq!(dresp.status(), StatusCode::OK);
        let body2 = read_body_json(
            playlist_suggestions(
                State(p.clone()),
                Path("pl1".into()),
                Query(SuggestQuery::default()),
            )
            .await,
        )
        .await;
        assert!(
            !body2["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|x| x["title"].as_str() == Some("Near Dark")),
            "dismissed track stays excluded: {body2}"
        );

        // Smart collection pin: + pins Near Dark locally
        let presp = smart::pin(
            State(p.clone()),
            Path("sm1".into()),
            Json(smart::PinSong { uri: u_other.into() }),
        )
        .await;
        assert_eq!(presp.status(), StatusCode::OK);
        let tresp = smart::tracks(State(p.clone()), Path("sm1".into())).await;
        let tjson = read_body_json(tresp).await;
        assert!(
            tjson["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|x| x["title"].as_str() == Some("Near Dark")),
            "pinned song appears in phone smart collection: {tjson}"
        );
    }

    #[tokio::test]
    async fn phone_playlist_suggestions_resolve_track_uri_and_cached_streaming_meta() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                if let Ok((mut sock, _)) = listener.accept().await {
                    tokio::spawn(async move {
                        let mut buf = [0u8; 4096];
                        let _ = sock.read(&mut buf).await;
                        let body = serde_json::json!({
                            "items": [
                                {
                                    "id": 9002,
                                    "title": "TIDAL Follow-up",
                                    "duration": 210,
                                    "streamReady": true,
                                    "allowStreaming": true,
                                    "artist": { "name": "Some Artist" }
                                }
                            ]
                        })
                        .to_string();
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                    });
                }
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let music_dir = dir.path().join("data/music");
        std::fs::create_dir_all(&music_dir).unwrap();
        let u_match = "https://musicbrainz.org/recording/33333333-3333-4333-8333-333333333333";
        let u_in_via_track = "https://musicbrainz.org/recording/44444444-4444-4444-8444-444444444444";
        let u_tagged = "https://musicbrainz.org/recording/55555555-5555-4555-8555-555555555555";
        let u_cached_artist = "https://musicbrainz.org/recording/66666666-6666-4666-8666-666666666666";
        let u_cached_dup = "https://musicbrainz.org/recording/77777777-7777-4777-8777-777777777777";
        let u_resolved_mb = "https://musicbrainz.org/recording/88888888-8888-4888-8888-888888888888";
        let u_split_artist = "https://musicbrainz.org/recording/99999999-9999-4999-8999-999999999999";
        let song_json = |id: i64, title: &str, artist: &str, album: &str, canon: Option<&str>| {
            serde_json::json!({
                "id": id,
                "file": format!("{id}-t.flac"),
                "title": title,
                "artists": [artist],
                "album": album,
                "album_artist": artist,
                "year": 2023,
                "container": "flac",
                "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                "bytes": 1000,
                "canonical": canon,
            })
        };
        std::fs::write(
            music_dir.join("songs.json"),
            serde_json::to_vec(&vec![
                song_json(1, "Local Seed", "Actress", "R.I.P", None),
                song_json(2, "Local Match", "Actress", "Splazsh", Some(u_match)),
                song_json(
                    3,
                    "Already In Via Track Uri",
                    "Actress",
                    "R.I.P",
                    Some(u_in_via_track),
                ),
                song_json(
                    4,
                    "Tagged Same Tag",
                    "Andy Stott",
                    "Luxury Problems",
                    Some(u_tagged),
                ),
                song_json(
                    5,
                    "By Cached Artist",
                    "Cached Artist",
                    "Other Album",
                    Some(u_cached_artist),
                ),
                song_json(
                    6,
                    "Cached TIDAL Seed",
                    "Cached Artist",
                    "Seed Album",
                    Some(u_cached_dup),
                ),
                song_json(
                    7,
                    "Split Source Artist",
                    "Joined Second",
                    "Other Album",
                    Some(u_split_artist),
                ),
            ])
            .unwrap(),
        )
        .unwrap();

        let p = Phone::new(super::super::Config {
            dir: dir.path().join("data"),
            cache: dir.path().join("cache"),
            version: "0".into(),
            pubky: None,
            tidal: super::super::TidalConf {
                auth_base: format!("http://{addr}"),
                login_base: format!("http://{addr}"),
                v1_base: format!("http://{addr}"),
                browser: None,
                device: None,
            },
        })
        .unwrap();

        let sess: Session = serde_json::from_value(serde_json::json!({
            "access_token": "tok",
            "refresh_token": "ref",
            "expires_at": pm_sources::now_unix() + 3600,
            "user_id": "u1",
            "country": "GB",
        }))
        .unwrap();
        pm_sources::tidal::full::update(p.store.as_ref(), |st| {
            st.enabled = true;
            st.session = Some(sess.clone());
        });

        p.names
            .remember_hint(
                "https://listen.tidal.com/track/888",
                Some("Cached TIDAL Seed"),
                Some("Cached Artist, Joined Second".into()),
                None,
                Some("TIDAL".into()),
            )
            .await;
        p.names
            .remember_hint(
                "https://listen.tidal.com/track/889",
                Some("Resolved Source Seed"),
                Some("Source Artist".into()),
                None,
                Some("TIDAL".into()),
            )
            .await;

        let now = pm_pubky::ids::now_micros();
        data::change(&p, |l| {
            l.tags.insert(
                "t1".into(),
                data::StoredTag {
                    uri: u_in_via_track.into(),
                    label: "dubstep".into(),
                    created_at: now,
                    synced: true,
                    path: None,
                },
            );
            l.tags.insert(
                "t2".into(),
                data::StoredTag {
                    uri: u_tagged.into(),
                    label: "dubstep".into(),
                    created_at: now,
                    synced: true,
                    path: None,
                },
            );
            let mut pl = pm_pubky::Playlist::new("Mixed Crate", None, None, vec![]);
            pl.items.push(pm_pubky::PlaylistItem {
                uri: "track:1".into(),
                added_at: now,
                source: None,
            });
            pl.items.push(pm_pubky::PlaylistItem {
                uri: "track:3".into(),
                added_at: now,
                source: None,
            });
            pl.items.push(pm_pubky::PlaylistItem {
                uri: "https://listen.tidal.com/track/888".into(),
                added_at: now,
                source: None,
            });
            l.playlists.insert(
                "pl1".into(),
                data::StoredCollection {
                    id: "pl1".into(),
                    playlist: pl,
                    visibility: "private".into(),
                    synced: true,
                    priv_head: None,
                    pub_head: None,
                    base: None,
                    pub_retry: false,
                    local_sources: Default::default(),
                },
            );
        })
        .unwrap();

        let resp = playlist_suggestions(
            State(p.clone()),
            Path("pl1".into()),
            Query(SuggestQuery::default()),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK);
        let body = read_body_json(resp).await;
        let items = body["items"].as_array().unwrap();
        let titles: Vec<&str> = items.iter().map(|x| x["title"].as_str().unwrap()).collect();
        assert!(
            titles.contains(&"Local Match"),
            "track:1 seed should resolve local artist matches: {body}"
        );
        let tagged_item = items
            .iter()
            .find(|x| x["title"].as_str() == Some("Tagged Same Tag"))
            .expect("Tagged Same Tag present");
        assert_eq!(
            tagged_item["reason"].as_str(),
            Some("#dubstep, in this collection"),
            "single tagged track:3 seed must not double-count in shared_counts: {tagged_item}"
        );
        assert!(
            !titles.contains(&"Already In Via Track Uri"),
            "track:3 seed must stay excluded even via canonical URL: {body}"
        );
        assert!(
            titles.contains(&"By Cached Artist"),
            "cached TIDAL seed artist should resolve local More by artist matches: {body}"
        );
        assert!(
            titles.contains(&"Split Source Artist"),
            "comma-joined cached artist should match individual local artist: {body}"
        );
        assert!(
            !titles.contains(&"Cached TIDAL Seed"),
            "local duplicate of cached TIDAL seed must stay excluded: {body}"
        );
        let tidal_item = items
            .iter()
            .find(|x| x["title"].as_str() == Some("TIDAL Follow-up"))
            .expect("TIDAL Follow-up present");
        assert_eq!(
            tidal_item["reason"].as_str(),
            Some("TIDAL radio after “Cached TIDAL Seed”"),
            "TIDAL radio reason should include cached track title: {tidal_item}"
        );

        // Resolved MBID item with source.uri pointing to TIDAL should also seed TIDAL radio
        let mut pl2 = pm_pubky::Playlist::new("Resolved Source Crate", None, None, vec![]);
        pl2.items.push(pm_pubky::PlaylistItem {
            uri: u_resolved_mb.into(),
            added_at: now,
            source: Some(pm_pubky::ItemSource {
                service: "tidal".into(),
                uri: Some("https://listen.tidal.com/track/889".into()),
            }),
        });
        data::change(&p, |l| {
            l.playlists.insert(
                "pl2".into(),
                data::StoredCollection {
                    id: "pl2".into(),
                    playlist: pl2,
                    visibility: "private".into(),
                    synced: true,
                    priv_head: None,
                    pub_head: None,
                    base: None,
                    pub_retry: false,
                    local_sources: Default::default(),
                },
            );
        })
        .unwrap();
        let resp2 = playlist_suggestions(
            State(p.clone()),
            Path("pl2".into()),
            Query(SuggestQuery::default()),
        )
        .await;
        assert_eq!(resp2.status(), StatusCode::OK);
        let body2 = read_body_json(resp2).await;
        let tidal2 = body2["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|x| x["title"].as_str() == Some("TIDAL Follow-up"))
            .expect("resolved MBID item with TIDAL source.uri must seed TIDAL radio");
        assert_eq!(
            tidal2["reason"].as_str(),
            Some("TIDAL radio after “Resolved Source Seed”"),
            "resolved source.uri seed must use cached title: {tidal2}"
        );
    }

    #[tokio::test]
    async fn phone_cached_comma_artist_matches_intact_and_splits_joined() {
        let dir = tempfile::tempdir().unwrap();
        let music_dir = dir.path().join("data/music");
        std::fs::create_dir_all(&music_dir).unwrap();
        let song_json = |id: i64, title: &str, artist: &str, album: &str| {
            serde_json::json!({
                "id": id,
                "file": format!("{id}-t.flac"),
                "title": title,
                "artists": [artist],
                "album": album,
                "album_artist": artist,
                "year": 2023,
                "container": "flac",
                "format": {"kind": "pcm", "bits": 16, "rate_hz": 44100, "channels": 2},
                "bytes": 1000,
                "canonical": null,
            })
        };
        std::fs::write(
            music_dir.join("songs.json"),
            serde_json::to_vec(&vec![
                song_json(1, "Earfquake Song", "Tyler, The Creator", "Igor"),
                song_json(2, "September Song", "Earth, Wind & Fire", "Gratitude"),
                song_json(3, "Solo Part", "Cached Artist", "A1"),
                song_json(4, "Second Part", "Joined Second", "A2"),
            ])
            .unwrap(),
        )
        .unwrap();

        let p = Phone::new(super::super::Config {
            dir: dir.path().join("data"),
            cache: dir.path().join("cache"),
            version: "0".into(),
            pubky: None,
            tidal: super::super::TidalConf::default(),
        })
        .unwrap();

        p.names
            .remember_hint(
                "https://listen.tidal.com/track/901",
                Some("Tidal Seed One"),
                Some("Tyler, The Creator".into()),
                None,
                Some("TIDAL".into()),
            )
            .await;
        p.names
            .remember_hint(
                "https://listen.tidal.com/track/902",
                Some("Tidal Seed Two"),
                Some("earth, wind & fire".into()),
                None,
                Some("TIDAL".into()),
            )
            .await;
        p.names
            .remember_hint(
                "https://listen.tidal.com/track/903",
                Some("Tidal Seed Three"),
                Some("Cached Artist, Joined Second".into()),
                None,
                Some("TIDAL".into()),
            )
            .await;

        let now = pm_pubky::ids::now_micros();
        data::change(&p, |l| {
            let mut pl = pm_pubky::Playlist::new("Comma Artists", None, None, vec![]);
            for u in [
                "https://listen.tidal.com/track/901",
                "https://listen.tidal.com/track/902",
                "https://listen.tidal.com/track/903",
            ] {
                pl.items.push(pm_pubky::PlaylistItem {
                    uri: u.into(),
                    added_at: now,
                    source: None,
                });
            }
            l.playlists.insert(
                "pl_comma".into(),
                data::StoredCollection {
                    id: "pl_comma".into(),
                    playlist: pl,
                    visibility: "private".into(),
                    synced: true,
                    priv_head: None,
                    pub_head: None,
                    base: None,
                    pub_retry: false,
                    local_sources: Default::default(),
                },
            );
            for (k, u) in [
                ("tk1", "https://listen.tidal.com/track/901"),
                ("tk2", "https://listen.tidal.com/track/903"),
            ] {
                l.tags.insert(
                    k.into(),
                    data::StoredTag {
                        uri: u.into(),
                        label: "comma".into(),
                        created_at: now,
                        synced: true,
                        path: None,
                    },
                );
            }
            l.smart.insert(
                "sm_comma".into(),
                data::StoredSmart {
                    id: "sm_comma".into(),
                    name: "Smart Comma".into(),
                    rules: serde_json::from_value(serde_json::json!({
                        "rules": [],
                        "tags": ["comma"],
                        "reach": "me"
                    }))
                    .unwrap(),
                    updated_at: now,
                },
            );
        })
        .unwrap();

        let resp = playlist_suggestions(
            State(p.clone()),
            Path("pl_comma".into()),
            Query(SuggestQuery::default()),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK);
        let body = read_body_json(resp).await;
        let items = body["items"].as_array().unwrap();
        let reason_for = |title: &str| {
            items
                .iter()
                .find(|x| x["title"].as_str() == Some(title))
                .and_then(|x| x["reason"].as_str())
                .map(str::to_string)
        };
        assert_eq!(
            reason_for("Earfquake Song").as_deref(),
            Some("More by Tyler, The Creator"),
            "comma-containing cached artist must stay intact: {body}"
        );
        assert_eq!(
            reason_for("September Song").as_deref(),
            Some("More by Earth, Wind & Fire"),
            "case-insensitive comma-containing cached artist must stay intact: {body}"
        );
        assert_eq!(
            reason_for("Solo Part").as_deref(),
            Some("More by Cached Artist"),
            "comma-joined cached artists must still split when whole string is not an artist: {body}"
        );
        assert_eq!(
            reason_for("Second Part").as_deref(),
            Some("More by Joined Second"),
            "second joined cached artist must still match: {body}"
        );

        let sresp = smart_suggestions(
            State(p.clone()),
            Path("sm_comma".into()),
            Query(SuggestQuery::default()),
        )
        .await;
        assert_eq!(sresp.status(), StatusCode::OK);
        let sbody = read_body_json(sresp).await;
        let sitems = sbody["items"].as_array().unwrap();
        let sreason_for = |title: &str| {
            sitems
                .iter()
                .find(|x| x["title"].as_str() == Some(title))
                .and_then(|x| x["reason"].as_str())
                .map(str::to_string)
        };
        assert_eq!(
            sreason_for("Earfquake Song").as_deref(),
            Some("More by Tyler, The Creator"),
            "smart collection comma artist must stay intact: {sbody}"
        );
        assert_eq!(
            sreason_for("Solo Part").as_deref(),
            Some("More by Cached Artist"),
            "smart collection joined artists must split to match local artist: {sbody}"
        );
        assert_eq!(
            sreason_for("Second Part").as_deref(),
            Some("More by Joined Second"),
            "smart collection second joined artist must split to match local artist: {sbody}"
        );

        // Streaming-only comma artist (no local song) must keep intact name only without
        // fragmenting into unknown comma pieces, while partial local matches keep both.
        let known = known_song_artists(&p.songs.list());
        let mut seen = HashSet::new();
        let mut names = Vec::new();
        push_cached_artists(&known, &mut seen, &mut names, "Crosby, Stills & Nash");
        assert_eq!(names, vec!["Crosby, Stills & Nash"]);

        let mut seen2 = HashSet::new();
        let mut names2 = Vec::new();
        push_cached_artists(&known, &mut seen2, &mut names2, "Cached Artist, Unknown Guest");
        assert_eq!(names2, vec!["Cached Artist, Unknown Guest", "Cached Artist"]);
    }

    #[tokio::test]
    async fn smart_suggestions_excludes_losing_also_on_source_aliases() {
        use super::super::{Config, TidalConf};
        use axum::extract::Query as AxumQuery;
        use axum::routing::get;
        use axum::Router;
        use pm_sources::SessionStore;
        use std::collections::HashMap;

        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const REC_WIN: &str = "https://musicbrainz.org/recording/77777777-7777-4777-8777-777777777777";
        const TIDAL_WIN: &str = "https://tidal.com/track/55501";
        const QOBUZ_LOSE: &str = "https://open.qobuz.com/track/66602";
        const QOBUZ_FRESH: &str = "https://open.qobuz.com/track/66699";

        let mock = Router::new().route(
            "/v1/search",
            get(|AxumQuery(q): AxumQuery<HashMap<String, String>>| async move {
                let tags = q.get("tags").map(String::as_str).unwrap_or("");
                if tags.contains("ambient") {
                    return Json(serde_json::json!({
                        "items": [{
                            "id": "c-win",
                            "uri": REC_WIN,
                            "status": "ok",
                            "type": "MusicRecording",
                            "name": "Winner Card",
                            "artist": "Alias Artist",
                            "also_on": [
                                {"uri": TIDAL_WIN, "site": "TIDAL"},
                                {"uri": QOBUZ_LOSE, "site": "Qobuz"}
                            ]
                        }]
                    }));
                }
                if tags == "nettag" {
                    return Json(serde_json::json!({
                        "items": [
                            {
                                "id": "c-lose-alias",
                                "uri": QOBUZ_LOSE,
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Completely Different Title",
                                "artist": "Other Artist",
                                "site": "Qobuz"
                            },
                            {
                                "id": "c-fresh",
                                "uri": QOBUZ_FRESH,
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Truly Fresh Suggestion",
                                "artist": "Fresh Artist",
                                "site": "Qobuz"
                            }
                        ]
                    }));
                }
                Json(serde_json::json!({ "items": [] }))
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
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
                auth_base: "http://127.0.0.1:1/auth".into(),
                login_base: "http://127.0.0.1:1/login".into(),
                v1_base: "http://127.0.0.1:1/v1".into(),
                browser: None,
                device: None,
            },
        })
        .unwrap();

        let t_st = pm_sources::tidal::full::ModeState {
            enabled: true,
            session: Some(pm_sources::tidal::full::Session {
                access_token: "AT".into(),
                expires_at: pm_sources::now_unix() + 3600,
                country: "CH".into(),
                user_id: Some("phone-tidal".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let t_sv = serde_json::to_string(&t_st).unwrap();
        p.store
            .update(pm_sources::tidal::full::STATE_KEY, &mut |_| Some(t_sv.clone()));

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

        let now = pm_pubky::ids::now_micros() / 1_000_000;
        data::change(&p, |l| {
            l.smart.insert(
                "sm_alias".into(),
                data::StoredSmart {
                    id: "sm_alias".into(),
                    name: "Smart Alias".into(),
                    rules: serde_json::from_value(serde_json::json!({
                        "rules": [],
                        "tags": ["ambient", "nettag"],
                        "reach": "all"
                    }))
                    .unwrap(),
                    updated_at: now,
                },
            );
        })
        .unwrap();

        data::TEST_DISCOVERY
            .scope(disc, async {
                let resp = smart_suggestions(
                    State(p.clone()),
                    Path("sm_alias".into()),
                    Query(SuggestQuery::default()),
                )
                .await;
                assert_eq!(resp.status(), StatusCode::OK);
                let body = read_body_json(resp).await;
                let items = body["items"].as_array().unwrap();
                assert!(
                    items.iter().any(|x| x["uri"] == "qobuz:track:66699" || x["title"] == "Truly Fresh Suggestion"),
                    "fresh suggestion should appear: {body}"
                );
                assert!(
                    items.iter().all(|x| x["title"] != "Completely Different Title" && x["uri"] != "qobuz:track:66602"),
                    "losing also_on alias already in smart collection must be excluded from suggestions: {body}"
                );
            })
            .await;
    }

    #[tokio::test]
    async fn phone_network_suggestions_honor_play_order_and_active_playable_services() {
        use super::super::{Config, TidalConf};
        use axum::extract::Query as AxumQuery;
        use axum::routing::get;
        use axum::Router;
        use pm_sources::SessionStore;
        use std::collections::HashMap;

        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const REC_1: &str = "https://musicbrainz.org/recording/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        const REC_2: &str = "https://musicbrainz.org/recording/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        const TIDAL_U: &str = "https://listen.tidal.com/track/11101";
        const QOBUZ_U: &str = "https://open.qobuz.com/track/22202";
        const JAMENDO_U: &str = "https://www.jamendo.com/track/33303/free-drift";

        let mock = Router::new().route(
            "/v1/search",
            get(|AxumQuery(q): AxumQuery<HashMap<String, String>>| async move {
                if q.get("tags").map(String::as_str) == Some("ambient") {
                    return Json(serde_json::json!({
                        "items": [
                            {
                                "id": "c-order",
                                "uri": REC_1,
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Preferred Order Track",
                                "artist": "Order Artist",
                                "also_on": [
                                    {"uri": TIDAL_U, "site": "TIDAL"},
                                    {"uri": QOBUZ_U, "site": "Qobuz"}
                                ]
                            },
                            {
                                "id": "c-jamendo",
                                "uri": REC_2,
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Jamendo Open Track",
                                "artist": "Open Artist",
                                "also_on": [
                                    {"uri": JAMENDO_U, "site": "Jamendo"}
                                ]
                            }
                        ]
                    }));
                }
                Json(serde_json::json!({ "items": [] }))
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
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
                auth_base: "http://127.0.0.1:1/auth".into(),
                login_base: "http://127.0.0.1:1/login".into(),
                v1_base: "http://127.0.0.1:1/v1".into(),
                browser: None,
                device: None,
            },
        })
        .unwrap();

        let t_st = pm_sources::tidal::full::ModeState {
            enabled: true,
            session: Some(pm_sources::tidal::full::Session {
                access_token: "AT".into(),
                expires_at: pm_sources::now_unix() + 3600,
                country: "CH".into(),
                user_id: Some("phone-tidal".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        p.store.update(pm_sources::tidal::full::STATE_KEY, &mut |_| {
            Some(serde_json::to_string(&t_st).unwrap())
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
        p.set_jamendo("http://127.0.0.1:1", "jam-id");
        p.store
            .put(
                super::super::PLAY_ORDER_KEY,
                Some(&serde_json::to_string(&vec!["qobuz", "tidal", "jamendo"]).unwrap()),
            )
            .unwrap();

        let now = pm_pubky::ids::now_micros();
        data::change(&p, |l| {
            let pl = pm_pubky::Playlist::new("Order Crate", None, None, vec![]);
            l.playlists.insert(
                "pl_ord".into(),
                data::StoredCollection {
                    id: "pl_ord".into(),
                    playlist: pl,
                    visibility: "private".into(),
                    synced: true,
                    priv_head: None,
                    pub_head: None,
                    base: None,
                    pub_retry: false,
                    local_sources: Default::default(),
                },
            );
            let post_uri = data::own_collection_uri(&p, "pl_ord").unwrap();
            l.tags.insert(
                "tk_col".into(),
                data::StoredTag {
                    uri: post_uri,
                    label: "ambient".into(),
                    created_at: now,
                    synced: true,
                    path: None,
                },
            );
        })
        .unwrap();

        data::TEST_DISCOVERY
            .scope(disc, async {
                let resp = playlist_suggestions(
                    State(p.clone()),
                    Path("pl_ord".into()),
                    Query(SuggestQuery::default()),
                )
                .await;
                assert_eq!(resp.status(), StatusCode::OK);
                let body = read_body_json(resp).await;
                let items = body["items"].as_array().unwrap();
                let ord_item = items
                    .iter()
                    .find(|x| x["title"] == "Preferred Order Track")
                    .expect("Preferred Order Track present");
                assert_eq!(
                    ord_item["plays_from"].as_str(),
                    Some("qobuz"),
                    "Qobuz ahead of TIDAL in play order must win over Pinakes list order: {ord_item}"
                );
                assert_eq!(
                    ord_item["stream_uri"].as_str(),
                    Some("qobuz:track:22202"),
                    "stream_uri must come from winning Qobuz link: {ord_item}"
                );
                let jam_item = items
                    .iter()
                    .find(|x| x["title"] == "Jamendo Open Track")
                    .expect("Jamendo active playable suggestion must be included");
                assert_eq!(jam_item["plays_from"].as_str(), Some("jamendo"));
                assert_eq!(jam_item["stream_uri"].as_str(), Some("jamendo:track:33303"));
            })
            .await;
    }
}
