//! Unified suggested songs for hand-made and smart collections:
//! mixes shared tags across the collection (yours, following, network via Pinakes/Nexus),
//! TIDAL track radio, more by its artists, similar library songs, Last.fm similar artists,
//! and ListenBrainz recommendations; empty collections fall back to name and tags.

use crate::accounts::{Caller, Role, Who, ASKING};
use crate::state::NodeState;
use crate::{ApiError, ApiResult};
use axum::extract::{Path, Query, State};
use axum::{Extension, Json};
use pm_library::Library;
use pm_model::{Mbid, MusicUri, Track, TrackId};
use pm_pubky::discovery::suggest_reach_tags_for;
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
const CACHE_MAX: usize = 128;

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
fn tidal_radio_cache() -> &'static Mutex<TimedHits> {
    static C: OnceLock<Mutex<TimedHits>> = OnceLock::new();
    C.get_or_init(Default::default)
}

fn tidal_radio_sema() -> &'static tokio::sync::Semaphore {
    static S: OnceLock<tokio::sync::Semaphore> = OnceLock::new();
    S.get_or_init(|| tokio::sync::Semaphore::new(2))
}

type TimedLastfm = HashMap<String, (Instant, serde_json::Value)>;
fn lastfm_sim_cache() -> &'static Mutex<TimedLastfm> {
    static C: OnceLock<Mutex<TimedLastfm>> = OnceLock::new();
    C.get_or_init(Default::default)
}

fn dismiss_key(listener_key: Option<&str>, scope: &str, id: &str) -> String {
    match listener_key {
        Some(k) => {
            let clean = k.trim_start_matches("pubky");
            format!("person.{clean}.{scope}.suggestions.dismissed.{id}")
        }
        None => format!("{scope}.suggestions.dismissed.{id}"),
    }
}

fn load_dismissed(lib: &Library, key: &str) -> Vec<String> {
    lib.get_setting(key)
        .ok()
        .flatten()
        .and_then(|j| serde_json::from_str::<Vec<String>>(&j).ok())
        .unwrap_or_default()
}

fn store_dismissed(lib: &Library, key: &str, uri: &str) -> Result<Vec<String>, ApiError> {
    let clean = uri.trim();
    if clean.is_empty() {
        return Err(ApiError::bad_request("uri is required"));
    }
    let mut list = load_dismissed(lib, key);
    let target = uri_key(clean);
    if !list.iter().any(|x| uri_key(x) == target) {
        list.push(clean.to_string());
        if list.len() > DISMISS_MAX {
            let drop_n = list.len() - DISMISS_MAX;
            list.drain(0..drop_n);
        }
        lib.set_setting(key, &serde_json::to_string(&list).expect("serializes"))?;
    }
    Ok(list)
}

struct CollectionSeeds {
    name: String,
    collection_tags: Vec<String>,
    exclude_uris: HashSet<String>,
    exclude_song_keys: HashSet<String>,
    exclude_track_ids: Vec<TrackId>,
    lib_tracks: Vec<Track>,
    target_uris_for_tags: Vec<String>,
    artist_seeds: Vec<(Option<i64>, Option<Mbid>, String)>,
    tidal_seeds: Vec<(String, String)>,
    qobuz_artists: Vec<String>,
}

impl CollectionSeeds {
    fn new(name: String, collection_tags: Vec<String>) -> Self {
        Self {
            name,
            collection_tags,
            exclude_uris: HashSet::new(),
            exclude_song_keys: HashSet::new(),
            exclude_track_ids: Vec::new(),
            lib_tracks: Vec::new(),
            target_uris_for_tags: Vec::new(),
            artist_seeds: Vec::new(),
            tidal_seeds: Vec::new(),
            qobuz_artists: Vec::new(),
        }
    }

    fn push_track(&mut self, t: &Track, uri_override: Option<&str>, seen_artists: &mut HashSet<String>) {
        if let Some(tid) = t.id {
            if !self.exclude_track_ids.contains(&tid) {
                self.exclude_track_ids.push(tid);
            }
            self.exclude_uris.insert(format!("track:{}", tid.0));
            self.exclude_uris.insert(format!("library:track:{}", tid.0));
        }
        if let Some(pu) = t.publishable_uri() {
            let u = pu.to_url();
            self.exclude_uris.insert(u.clone());
            if !self.target_uris_for_tags.contains(&u) && self.target_uris_for_tags.len() < 8 {
                self.target_uris_for_tags.push(u);
            }
        }
        if let Some(u) = uri_override {
            self.exclude_uris.insert(u.to_string());
        }
        let artist_str = t
            .artists
            .iter()
            .map(|a| a.name.as_str())
            .collect::<Vec<_>>()
            .join(", ");
        let sk = song_dedup_key(&t.title, &artist_str);
        if !sk.is_empty() {
            self.exclude_song_keys.insert(sk);
        }
        self.lib_tracks.push(t.clone());
        for a in &t.artists {
            let k = a.name.trim().to_lowercase();
            if !k.is_empty() && seen_artists.insert(k) {
                self.artist_seeds.push((a.id, a.mbid, a.name.clone()));
            }
        }
    }
}

fn lib_candidate(t: &Track, source: SuggestionSource, reason: String, weight: f64) -> Option<SongCandidate> {
    let tid = t.id.map(|i| i.0)?;
    let uri = t
        .publishable_uri()
        .map(|u| u.to_url())
        .unwrap_or_else(|| format!("track:{tid}"));
    let artist = t
        .artists
        .iter()
        .map(|a| a.name.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    Some(SongCandidate {
        uri,
        title: t.title.clone(),
        artist,
        album: t.album.as_ref().map(|a| a.title.clone()),
        image: t
            .album
            .as_ref()
            .and_then(|a| a.id)
            .map(|aid| format!("/v1/library/albums/{aid}/cover")),
        duration_ms: t.duration_ms.filter(|&d| d > 0),
        track_id: Some(tid),
        stream_uri: None,
        plays_from: Some("library".into()),
        source,
        reason,
        weight,
    })
}

fn fallback_service_url(service: &str, stream_uri: Option<&str>, id: &str) -> String {
    let raw_id = stream_uri
        .and_then(|u| u.rsplit(':').next())
        .filter(|s| !s.is_empty())
        .unwrap_or(id);
    match service {
        "tidal" => format!("https://listen.tidal.com/track/{raw_id}"),
        "qobuz" => format!("https://www.qobuz.com/track/{raw_id}"),
        _ => stream_uri.unwrap_or(id).to_string(),
    }
}

fn hit_to_candidate(
    lib: &Library,
    h: &pm_sources::types::SourceHit,
    service: &str,
    source: SuggestionSource,
    reason: String,
    weight: f64,
) -> Option<SongCandidate> {
    let su = h.uri.clone()?;
    let canonical = if h.url.trim().is_empty() {
        fallback_service_url(service, Some(&su), &h.id)
    } else {
        h.url.trim().to_string()
    };
    let artist = h.creator.clone().unwrap_or_default();
    let matched_lib = MusicUri::parse(&canonical)
        .ok()
        .and_then(|mu| lib.tracks_by_canonical(&mu).ok())
        .and_then(|ts| ts.into_iter().next());
    Some(SongCandidate {
        uri: matched_lib
            .as_ref()
            .and_then(|t| t.publishable_uri().map(|u| u.to_url()))
            .unwrap_or(canonical),
        title: matched_lib
            .as_ref()
            .map(|t| t.title.clone())
            .unwrap_or_else(|| h.title.clone()),
        artist: matched_lib
            .as_ref()
            .map(|t| {
                t.artists
                    .iter()
                    .map(|a| a.name.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            })
            .filter(|a| !a.is_empty())
            .unwrap_or(artist),
        album: matched_lib
            .as_ref()
            .and_then(|t| t.album.as_ref().map(|a| a.title.clone())),
        image: matched_lib
            .as_ref()
            .and_then(|t| t.album.as_ref().and_then(|a| a.id))
            .map(|aid| format!("/v1/library/albums/{aid}/cover"))
            .or_else(|| h.image.clone()),
        duration_ms: h.duration_ms.filter(|&d| d > 0),
        track_id: matched_lib.and_then(|t| t.id.map(|i| i.0)),
        stream_uri: Some(su),
        plays_from: Some(service.to_string()),
        source,
        reason,
        weight,
    })
}

fn collection_tags_for_playlist(
    lib: &Library,
    id: &str,
    extra_listener_tags: Option<&HashMap<String, Vec<String>>>,
) -> Vec<String> {
    let mut out = Vec::new();
    let suffix = format!("/posts/{id}");
    if let Some(by_u) = extra_listener_tags {
        for (u, ls) in by_u {
            if u.ends_with(&suffix) {
                for l in ls {
                    if !out.contains(l) {
                        out.push(l.clone());
                    }
                }
            }
        }
    } else if let Ok(rows) = lib.list_tags(None) {
        for row in rows {
            if row.uri.ends_with(&suffix) && !out.contains(&row.label) {
                out.push(row.label);
            }
        }
    }
    out
}

async fn gather_and_rank(
    s: &Arc<NodeState>,
    caller: &Caller,
    who: Who,
    mut seeds: CollectionSeeds,
    playlist_id_for_tags: Option<&str>,
    dismiss_storage_key: String,
    offset: usize,
) -> Result<SongSuggestionsPage, ApiError> {
    let listener_key = match caller.role {
        Role::Listener => caller.key.as_deref(),
        _ => None,
    };
    let viewer = listener_key
        .map(|k| k.trim_start_matches("pubky").to_string())
        .or_else(|| {
            s.sync_handle()
                .map(|h| h.z32().trim_start_matches("pubky").to_string())
        })
        .or_else(|| {
            s.test_owner_z32()
                .map(|k| k.trim_start_matches("pubky").to_string())
        });

    let (personal_tags_by_uri, mut user_tagged_by_label) = if let Some(key) = listener_key {
        let entries = crate::personal_tags::all_tags(s, key).await?;
        let mut by_u: HashMap<String, Vec<String>> = HashMap::new();
        let mut by_l: HashMap<String, Vec<String>> = HashMap::new();
        for e in entries {
            by_u.entry(e.uri.clone()).or_default().push(e.label.clone());
            by_l.entry(e.label).or_default().push(e.uri);
        }
        (Some(by_u), by_l)
    } else {
        (None, HashMap::new())
    };

    if let Some(pid) = playlist_id_for_tags {
        let lib = s.library.lock().expect("library poisoned");
        let extra = if listener_key.is_some() {
            collection_tags_for_playlist(&lib, pid, personal_tags_by_uri.as_ref())
        } else {
            collection_tags_for_playlist(&lib, pid, None)
        };
        for lbl in extra {
            if !seeds.collection_tags.contains(&lbl) {
                seeds.collection_tags.push(lbl);
            }
        }
    }

    // 1) Synchronous library phase: resolve user tags, shared tags across songs, more-by-artist,
    //    similar library tracks, empty-collection name/tag fallback, and dismissed list.
    let (mut candidates, shared_user_labels, seed_track_urls, dismissed, lastfm_app) = {
        let lib = s.library.lock().expect("library poisoned");
        let dismissed: HashSet<String> = load_dismissed(&lib, &dismiss_storage_key).into_iter().collect();

        if personal_tags_by_uri.is_none() {
            for row in lib.list_tags(None)? {
                user_tagged_by_label.entry(row.label).or_default().push(row.uri);
            }
            for (tid, list) in crate::tags::pending_labels(&lib) {
                let tk = format!("track:{tid}");
                for l in list {
                    user_tagged_by_label.entry(l).or_default().push(tk.clone());
                }
            }
        }

        // Map each track in the user's tagged URIs -> label counts
        let mut track_labels_map: HashMap<i64, HashSet<String>> = HashMap::new();
        for (lbl, uris) in &user_tagged_by_label {
            for u in uris {
                if let Some(tid) = u
                    .strip_prefix("track:")
                    .or_else(|| u.strip_prefix("library:track:"))
                    .and_then(|n| n.parse::<i64>().ok())
                {
                    track_labels_map.entry(tid).or_default().insert(lbl.clone());
                } else if let Ok(mu) = MusicUri::parse(u) {
                    if let Ok(ts) = lib.tracks_by_canonical(&mu) {
                        for t in ts {
                            if let Some(tid) = t.id.map(|i| i.0) {
                                track_labels_map.entry(tid).or_default().insert(lbl.clone());
                            }
                        }
                    }
                }
            }
        }

        let mut shared_tag_counts: HashMap<String, usize> = HashMap::new();
        for t in &seeds.lib_tracks {
            if let Some(tid) = t.id.map(|i| i.0) {
                if let Some(lbls) = track_labels_map.get(&tid) {
                    for l in lbls {
                        *shared_tag_counts.entry(l.clone()).or_default() += 1;
                    }
                }
            }
        }
        let mut col_tags = seeds.collection_tags.clone();
        if let Some(by_u) = personal_tags_by_uri.as_ref() {
            for u in &seeds.target_uris_for_tags {
                if !seeds
                    .lib_tracks
                    .iter()
                    .any(|t| t.publishable_uri().map(|p| p.to_url()).as_deref() == Some(u.as_str()))
                {
                    if let Some(ls) = by_u.get(u) {
                        for l in ls {
                            *shared_tag_counts.entry(l.clone()).or_default() += 1;
                        }
                    }
                }
            }
        }
        let _ = &mut col_tags;

        let mut shared_sorted: Vec<(String, usize)> = shared_tag_counts.into_iter().collect();
        shared_sorted.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        shared_sorted.truncate(5);

        let mut cands: Vec<SongCandidate> = Vec::new();
        let seed_tid_set: HashSet<i64> = seeds.exclude_track_ids.iter().map(|i| i.0).collect();

        // Source: songs sharing your tags from the collection
        for (lbl, song_hits) in &shared_sorted {
            let reason = if *song_hits > 1 {
                format!("#{lbl}, like {song_hits} songs here")
            } else {
                format!("#{lbl}, in this collection")
            };
            let weight = 3.2 + ((*song_hits).min(6) as f64) * 0.55;
            if let Some(uris) = user_tagged_by_label.get(lbl) {
                for u in uris.iter().take(40) {
                    if let Some(tid) = u
                        .strip_prefix("track:")
                        .or_else(|| u.strip_prefix("library:track:"))
                        .and_then(|n| n.parse::<i64>().ok())
                    {
                        if !seed_tid_set.contains(&tid) {
                            if let Ok(Some(t)) = lib.get_track(TrackId(tid)) {
                                if let Some(c) = lib_candidate(
                                    &t,
                                    SuggestionSource::SharedTagYours,
                                    reason.clone(),
                                    weight,
                                ) {
                                    cands.push(c);
                                }
                            }
                        }
                    } else if let Ok(mu) = MusicUri::parse(u) {
                        if let Ok(ts) = lib.tracks_by_canonical(&mu) {
                            for t in ts {
                                if t.id.is_some_and(|i| !seed_tid_set.contains(&i.0)) {
                                    if let Some(c) = lib_candidate(
                                        &t,
                                        SuggestionSource::SharedTagYours,
                                        reason.clone(),
                                        weight,
                                    ) {
                                        cands.push(c);
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if crate::suggested_tags::enabled(&lib) {
                if let Ok(hits) = lib.search_tracks_by_suggested_tags(std::slice::from_ref(lbl), false, 15) {
                    for (tid, _) in hits {
                        if !seed_tid_set.contains(&tid) {
                            if let Ok(Some(t)) = lib.get_track(TrackId(tid)) {
                                if let Some(c) = lib_candidate(
                                    &t,
                                    SuggestionSource::SharedTagYours,
                                    reason.clone(),
                                    weight * 0.72,
                                ) {
                                    cands.push(c);
                                }
                            }
                        }
                    }
                }
            }
        }

        // Source: similar library songs
        for seed in seeds.lib_tracks.iter().take(3) {
            let reason = format!("Sounds like “{}”", seed.title);
            if let Ok(sim) = lib.similar_tracks(seed, &seeds.exclude_track_ids, 12) {
                for t in sim {
                    if let Some(c) = lib_candidate(&t, SuggestionSource::SimilarLibrary, reason.clone(), 4.2)
                    {
                        cands.push(c);
                    }
                }
            }
        }

        // Source: more by its artists (library)
        for (aid_opt, _, artist_name) in seeds.artist_seeds.iter().take(6) {
            if let Some(aid) = aid_opt {
                let reason = format!("More by {artist_name}");
                if let Ok(ts) = lib.artist_tracks(*aid) {
                    for t in ts.into_iter().take(8) {
                        if t.id.is_some_and(|i| !seed_tid_set.contains(&i.0)) {
                            if let Some(c) =
                                lib_candidate(&t, SuggestionSource::MoreByArtist, reason.clone(), 3.0)
                            {
                                cands.push(c);
                            }
                        }
                    }
                }
            }
        }

        // Empty (or sparse) collection fallback: search from collection's name and tags
        if seeds.lib_tracks.is_empty() && seeds.tidal_seeds.is_empty() || cands.len() < 5 {
            let mut terms: Vec<String> = seeds.collection_tags.clone();
            for word in seeds.name.split(|c: char| !c.is_alphanumeric()) {
                let w = word.trim().to_lowercase();
                if w.chars().count() >= 3 && !terms.contains(&w) {
                    terms.push(w);
                }
            }
            for tag in &seeds.collection_tags {
                let reason = format!("#{tag}, matches collection tags");
                if let Some(uris) = user_tagged_by_label.get(tag) {
                    for u in uris.iter().take(25) {
                        if let Some(tid) = u.strip_prefix("track:").and_then(|n| n.parse::<i64>().ok()) {
                            if let Ok(Some(t)) = lib.get_track(TrackId(tid)) {
                                if let Some(c) = lib_candidate(
                                    &t,
                                    SuggestionSource::CollectionSeedTag,
                                    reason.clone(),
                                    3.6,
                                ) {
                                    cands.push(c);
                                }
                            }
                        } else if let Ok(mu) = MusicUri::parse(u) {
                            if let Ok(ts) = lib.tracks_by_canonical(&mu) {
                                for t in ts {
                                    if let Some(c) = lib_candidate(
                                        &t,
                                        SuggestionSource::CollectionSeedTag,
                                        reason.clone(),
                                        3.6,
                                    ) {
                                        cands.push(c);
                                    }
                                }
                            }
                        }
                    }
                }
                if crate::suggested_tags::enabled(&lib) {
                    if let Ok(hits) =
                        lib.search_tracks_by_suggested_tags(std::slice::from_ref(tag), false, 15)
                    {
                        for (tid, _) in hits {
                            if let Ok(Some(t)) = lib.get_track(TrackId(tid)) {
                                if let Some(c) = lib_candidate(
                                    &t,
                                    SuggestionSource::CollectionSeedTag,
                                    reason.clone(),
                                    3.1,
                                ) {
                                    cands.push(c);
                                }
                            }
                        }
                    }
                }
            }
            let name_reason = if seeds.name.trim().is_empty() {
                "In your library".to_string()
            } else {
                format!("Matches “{}”", seeds.name.trim())
            };
            for term in terms.iter().take(4) {
                if let Ok(ts) = lib.search_tracks(term, 15) {
                    for t in ts {
                        if let Some(c) =
                            lib_candidate(&t, SuggestionSource::CollectionSeedTag, name_reason.clone(), 2.6)
                        {
                            cands.push(c);
                        }
                    }
                }
            }
        }

        let lastfm_app = if listener_key.is_none() {
            crate::lastfm::app_of(&lib)
        } else {
            None
        };
        (
            cands,
            shared_sorted,
            seeds.target_uris_for_tags.clone(),
            dismissed,
            lastfm_app,
        )
    };
    let lb_account = if listener_key.is_none() {
        crate::listenbrainz::need_account(s).ok()
    } else {
        None
    };

    // 2) Shared tags from people you follow / your network via Nexus & Pinakes (playable only!
    // Always query strictly as `viewer` so listeners never inspect the owner's social graph.)
    if let (Some(d), Some(vw)) = (s.discovery(), viewer.as_deref()) {
        let mut net_tag_counts: HashMap<String, (usize, String, Option<String>)> = HashMap::new();
        if !seed_track_urls.is_empty() {
            let targets: Vec<(&str, &str)> = seed_track_urls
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
            let names = if who_keys.is_empty() {
                HashMap::new()
            } else {
                tokio::time::timeout(
                    Duration::from_secs(2),
                    pm_pubky::discovery::resolve_tagger_names(d.nexus(), &who_keys, Some(vw)),
                )
                .await
                .unwrap_or_default()
            };
            for rt in reach_tags {
                let first_name = rt.tag.by.first().and_then(|k| {
                    names
                        .get(k)
                        .cloned()
                        .or_else(|| Some(k.chars().take(8).collect()))
                });
                net_tag_counts
                    .entry(rt.tag.label.clone())
                    .and_modify(|(cnt, orig, who_nm)| {
                        *cnt += 1;
                        if rt.tag.origin == "following" {
                            *orig = "following".into();
                        }
                        if who_nm.is_none() {
                            *who_nm = first_name.clone();
                        }
                    })
                    .or_insert((1, rt.tag.origin.to_string(), first_name));
            }
        }

        let mut query_tags: Vec<String> = net_tag_counts.keys().take(3).cloned().collect();
        for (l, _) in &shared_user_labels {
            if !query_tags.contains(l) && query_tags.len() < 3 {
                query_tags.push(l.clone());
            }
        }
        for l in &seeds.collection_tags {
            if !query_tags.contains(l) && query_tags.len() < 3 {
                query_tags.push(l.clone());
            }
        }

        if !query_tags.is_empty() {
            let mut per_tag_cards: Vec<(String, pm_pubky::pinakes::Card)> = Vec::new();
            for lbl in &query_tags {
                let q = pm_pubky::pinakes::SearchQuery {
                    tags: Some(lbl.clone()),
                    reach: Some("wot_2".into()),
                    viewer: Some(vw.to_string()),
                    limit: Some(15),
                    ..Default::default()
                };
                if let Ok(Ok(page)) =
                    tokio::time::timeout(Duration::from_secs(3), d.pinakes().search(&q)).await
                {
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
                    d.nexus().resources_by_uris(&card_uris, Some(vw)),
                )
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or_default();
                let all_taggers: Vec<String> = views
                    .iter()
                    .flat_map(|v| v.tags.iter().flat_map(|t| t.taggers.iter().cloned()))
                    .collect();
                let in_reach =
                    pm_pubky::discovery::in_reach_authors(d.nexus(), &all_taggers, "wot", Some(vw))
                        .await
                        .unwrap_or_default();
                let reach_taggers: Vec<String> =
                    all_taggers.into_iter().filter(|k| in_reach.contains(k)).collect();
                let tagger_names = if reach_taggers.is_empty() {
                    HashMap::new()
                } else {
                    pm_pubky::discovery::resolve_tagger_names(d.nexus(), &reach_taggers, Some(vw)).await
                };
                let view_by_uri: HashMap<&str, &pm_pubky::nexus::ResourceView> =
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
                for (lbl, card) in per_tag_cards {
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
                    let res = crate::play_from::resolve_item(&acc, &order, 0, &pi, lib_track.clone(), &di);
                    if res.view.plays_from.is_none() {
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
                        .or_else(|| net_tag_counts.get(&lbl).and_then(|x| x.2.clone()));
                    let hits_here = net_tag_counts
                        .get(&lbl)
                        .map(|x| x.0)
                        .or_else(|| shared_user_labels.iter().find(|x| x.0 == lbl).map(|x| x.1))
                        .unwrap_or(1);
                    let is_following = net_tag_counts.get(&lbl).is_some_and(|x| x.1 == "following");
                    let reason = match (who_nm.as_deref(), hits_here > 1) {
                        (Some(nm), true) => format!("#{lbl} by {nm}, like {hits_here} songs here"),
                        (Some(nm), false) => format!("#{lbl} by {nm}"),
                        (None, true) => format!("#{lbl}, like {hits_here} songs here"),
                        (None, false) => format!("#{lbl} in your network"),
                    };
                    candidates.push(SongCandidate {
                        uri: res.view.uri.clone(),
                        title: res.view.title.or(card.name).unwrap_or_default(),
                        artist: res.view.artist.or_else(|| di.artist.clone()).unwrap_or_default(),
                        album: lib_track
                            .as_ref()
                            .and_then(|t| t.album.as_ref().map(|a| a.title.clone())),
                        image: res.view.image.or(card.image),
                        duration_ms: res.view.duration_ms,
                        track_id: res.view.track_id,
                        stream_uri: res.view.stream_uri,
                        plays_from: res.view.plays_from.map(|pf| pf.service),
                        source: if is_following {
                            SuggestionSource::SharedTagFollowing
                        } else {
                            SuggestionSource::SharedTagNetwork
                        },
                        reason,
                        weight: if is_following { 4.8 } else { 3.5 },
                    });
                }
            }
        }
    }

    // 3) TIDAL radio & Qobuz more-by (run inside caller's `ASKING` scope, never another person's!)
    if who != Who::Nobody {
        let who_key = match &who {
            Who::Owner => "owner".to_string(),
            Who::Listener(k) | Who::ListenerOnNode(k) => k.clone(),
            Who::Nobody => String::new(),
        };
        if s.source_enabled("tidal") {
            for (tidal_id, song_title) in seeds.tidal_seeds.iter().take(3) {
                let cache_k = format!("{who_key}:{tidal_id}");
                let cached = {
                    let mut g = tidal_radio_cache().lock().expect("tidal cache poisoned");
                    g.retain(|_, (at, _)| at.elapsed() < CACHE_TTL);
                    g.get(&cache_k).map(|(_, v)| v.clone())
                };
                let hits = match cached {
                    Some(h) => h,
                    None => {
                        let _permit = tidal_radio_sema().acquire().await.ok();
                        let fetched = tokio::time::timeout(
                            Duration::from_secs(4),
                            ASKING.scope(who.clone(), crate::keep_playing::tidal_radio(s, tidal_id)),
                        )
                        .await
                        .unwrap_or_default();
                        if !fetched.is_empty() {
                            let mut g = tidal_radio_cache().lock().expect("tidal cache poisoned");
                            if g.len() >= CACHE_MAX {
                                g.clear();
                            }
                            g.insert(cache_k, (Instant::now(), fetched.clone()));
                        }
                        fetched
                    }
                };
                let lib = s.library.lock().expect("library poisoned");
                let reason = if song_title.trim().is_empty() {
                    "TIDAL radio".to_string()
                } else {
                    format!("TIDAL radio after “{}”", song_title.trim())
                };
                for h in hits.iter().take(12) {
                    if let Some(c) = hit_to_candidate(
                        &lib,
                        h,
                        "tidal",
                        SuggestionSource::TidalRadio,
                        reason.clone(),
                        4.0,
                    ) {
                        candidates.push(c);
                    }
                }
            }
        }
        let acc = ASKING
            .scope(who.clone(), async { crate::discover::service_access(s) })
            .await;
        let qobuz_ready = s.source_enabled("qobuz")
            && crate::discover::access(&acc, "qobuz") == crate::discover::Access::Full;
        if qobuz_ready {
            for artist in seeds.qobuz_artists.iter().take(2) {
                let hits = tokio::time::timeout(
                    Duration::from_secs(3),
                    ASKING.scope(who.clone(), crate::keep_playing::qobuz_more_by(s, artist)),
                )
                .await
                .unwrap_or_default();
                let lib = s.library.lock().expect("library poisoned");
                let reason = format!("More by {artist}");
                for h in hits.iter().take(8) {
                    if let Some(c) = hit_to_candidate(
                        &lib,
                        h,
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

    // 4) Last.fm similar artists (when set up on node)
    if let Some(app) = lastfm_app {
        for (_, mbid_opt, artist_name) in seeds.artist_seeds.iter().take(2) {
            let ck = mbid_opt
                .map(|m| m.to_string())
                .unwrap_or_else(|| artist_name.to_lowercase());
            let cached = {
                let mut g = lastfm_sim_cache().lock().expect("lfm cache poisoned");
                g.retain(|_, (at, _)| at.elapsed() < CACHE_TTL);
                g.get(&ck).map(|(_, v)| v.clone())
            };
            let val = match cached {
                Some(v) => Some(v),
                None => {
                    let mut params = vec![("limit", "10".to_string()), ("autocorrect", "1".to_string())];
                    if let Some(m) = mbid_opt {
                        params.push(("mbid", m.to_string()));
                    } else {
                        params.push(("artist", artist_name.clone()));
                    }
                    let fetched = tokio::time::timeout(
                        Duration::from_secs(3),
                        crate::lastfm::get(s, &app, "artist.getSimilar", &params),
                    )
                    .await
                    .ok()
                    .and_then(|r| r.ok());
                    if let Some(ref v) = fetched {
                        let mut g = lastfm_sim_cache().lock().expect("lfm cache poisoned");
                        if g.len() >= CACHE_MAX {
                            g.clear();
                        }
                        g.insert(ck, (Instant::now(), v.clone()));
                    }
                    fetched
                }
            };
            if let Some(v) = val {
                let lib = s.library.lock().expect("library poisoned");
                let reason = format!("Similar to {artist_name} on Last.fm");
                for sa in crate::lastfm::similar_from(&v, &lib).into_iter().take(6) {
                    if let Some(aid) = sa.library_artist_id {
                        if let Ok(ts) = lib.artist_tracks(aid) {
                            for t in ts.into_iter().take(4) {
                                if let Some(c) = lib_candidate(
                                    &t,
                                    SuggestionSource::LastfmSimilar,
                                    reason.clone(),
                                    3.1 + sa.score.clamp(0.0, 1.0),
                                ) {
                                    candidates.push(c);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // 5) ListenBrainz recommendations (when set up on node, playable here only)
    if let Some(acct) = lb_account {
        if let Ok(Ok(Some(v))) = tokio::time::timeout(
            Duration::from_secs(3),
            crate::listenbrainz::get_json(
                s,
                &format!("/1/cf/recommendation/user/{}/recording", acct.user),
                None,
                &[("count", "20".into())],
            ),
        )
        .await
        {
            let uris: Vec<String> = v["payload"]["mbids"]
                .as_array()
                .map(|l| {
                    l.iter()
                        .filter_map(|m| m["recording_mbid"].as_str())
                        .filter_map(|m| Mbid::parse(m).ok())
                        .map(|m| MusicUri::recording(m).to_url())
                        .collect()
                })
                .unwrap_or_default();
            if !uris.is_empty() {
                if let Ok(items) =
                    tokio::time::timeout(Duration::from_secs(4), crate::discover::describe_uris(s, &uris))
                        .await
                {
                    let (acc, order) = ASKING
                        .scope(who.clone(), async {
                            let acc = crate::discover::service_access(s);
                            let lib = s.library.lock().expect("library poisoned");
                            let order = crate::play_from::global_order(&lib);
                            (acc, order)
                        })
                        .await;
                    let lib = s.library.lock().expect("library poisoned");
                    for di in items {
                        let lib_track = di.in_library.clone().or_else(|| {
                            MusicUri::parse(&di.uri)
                                .ok()
                                .and_then(|mu| lib.tracks_by_canonical(&mu).ok())
                                .and_then(|ts| ts.into_iter().next())
                        });
                        let pi = pm_pubky::PlaylistItem {
                            uri: di.uri.clone(),
                            added_at: 0,
                            source: None,
                        };
                        let res =
                            crate::play_from::resolve_item(&acc, &order, 0, &pi, lib_track.clone(), &di);
                        if res.view.plays_from.is_none() {
                            continue;
                        }
                        if res.view.track_id.is_none()
                            && res.view.stream_uri.is_none()
                            && res.view.connect.is_empty()
                        {
                            continue;
                        }
                        let title = res.view.title.or(di.title).unwrap_or_default();
                        let artist = res.view.artist.or(di.artist).unwrap_or_default();
                        candidates.push(SongCandidate {
                            uri: res.view.uri,
                            title,
                            artist,
                            album: lib_track
                                .as_ref()
                                .and_then(|t| t.album.as_ref().map(|a| a.title.clone())),
                            image: res.view.image.or(di.image),
                            duration_ms: res.view.duration_ms,
                            track_id: res.view.track_id,
                            stream_uri: res.view.stream_uri,
                            plays_from: res.view.plays_from.map(|pf| pf.service),
                            source: SuggestionSource::ListenbrainzRec,
                            reason: "Recommended for you on ListenBrainz".into(),
                            weight: 3.3,
                        });
                    }
                }
            }
        }
    }

    Ok(rank_song_suggestions(
        candidates,
        &seeds.exclude_uris,
        &seeds.exclude_song_keys,
        &dismissed,
        offset,
        SUGGESTED_SONGS_PAGE_SIZE,
    ))
}

fn caller_who(caller: &Caller, lib: &pm_library::Library) -> Who {
    Who::of(caller).resolved(lib)
}

/// `GET /v1/playlists/{id}/suggestions?offset=0`.
pub(crate) async fn playlist_suggestions(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
    Query(q): Query<SuggestQuery>,
) -> ApiResult<SongSuggestionsPage> {
    let listener_key = (caller.role == Role::Listener)
        .then(|| caller.key.clone())
        .flatten();
    if caller.role == Role::Listener && listener_key.is_none() {
        return Err(ApiError::new(
            axum::http::StatusCode::FORBIDDEN,
            "listener identity missing",
        ));
    }
    let listener_pl = if let Some(key) = listener_key.as_deref() {
        Some(
            crate::personal_collections::get_playlist(&s, key, &id)?
                .ok_or_else(|| ApiError::not_found(format!("no playlist {id}")))?,
        )
    } else {
        None
    };

    let (seeds, who) = {
        let lib = s.library.lock().expect("library poisoned");
        let (pl, local_tids) = match listener_pl {
            Some(p) => (p, Vec::new()),
            None => (
                crate::playlists::load_playlist_locked(&lib, &id)?,
                crate::playlists::local_ids(&lib, &id),
            ),
        };
        let mut seeds = CollectionSeeds::new(pl.name, Vec::new());
        let mut seen_artists = HashSet::new();

        for it in &pl.items {
            seeds.exclude_uris.insert(it.uri.clone());
            let link = crate::discover::service_link(&it.uri, true);
            if let Some(ref l) = link {
                if l.kind == "track" {
                    seeds.exclude_uris.insert(format!("{}:track:{}", l.service, l.id));
                }
            }
            let tidal_id_opt = link
                .as_ref()
                .filter(|l| l.service == "tidal" && l.kind == "track")
                .map(|l| l.id.clone())
                .or_else(|| {
                    it.uri
                        .strip_prefix(crate::tidal::TRACK_URI_PREFIX)
                        .map(str::to_string)
                });
            if let Some(tid) = tidal_id_opt.as_deref() {
                if seeds.tidal_seeds.len() < 3 && !seeds.tidal_seeds.iter().any(|x| x.0 == tid) {
                    seeds.tidal_seeds.push((tid.to_string(), String::new()));
                }
            }
            if let Some(t) = crate::playlists::resolve(&lib, it) {
                seeds.push_track(&t, Some(&it.uri), &mut seen_artists);
                if let Some(tid) = tidal_id_opt.as_deref() {
                    if let Some(entry) = seeds
                        .tidal_seeds
                        .iter_mut()
                        .find(|x| x.0 == tid && x.1.is_empty())
                    {
                        entry.1 = t.title.clone();
                    }
                }
                if link
                    .as_ref()
                    .is_some_and(|l| l.service == "qobuz" && l.kind == "track")
                    || it.uri.starts_with(crate::qobuz::TRACK_URI_PREFIX)
                {
                    if let Some(a) = t.artists.first() {
                        if !seeds.qobuz_artists.contains(&a.name) {
                            seeds.qobuz_artists.push(a.name.clone());
                        }
                    }
                }
            } else {
                seeds.target_uris_for_tags.push(it.uri.clone());
            }
        }
        for tid in local_tids {
            if let Ok(Some(t)) = lib.get_track(TrackId(tid)) {
                seeds.push_track(&t, None, &mut seen_artists);
            }
        }
        let artist_names: Vec<String> = seeds.artist_seeds.iter().map(|(_, _, a)| a.clone()).collect();
        for a in artist_names {
            if !seeds.qobuz_artists.contains(&a) {
                seeds.qobuz_artists.push(a);
            }
        }
        (seeds, caller_who(&caller, &lib))
    };

    let dkey = dismiss_key(listener_key.as_deref(), "playlist", &id);
    let page = gather_and_rank(&s, &caller, who, seeds, Some(&id), dkey, q.offset).await?;
    Ok(Json(page))
}

/// `POST /v1/playlists/{id}/suggestions/dismiss { uri }`.
pub(crate) async fn dismiss_playlist_suggestion(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
    Json(body): Json<DismissBody>,
) -> ApiResult<serde_json::Value> {
    let listener_key = (caller.role == Role::Listener)
        .then(|| caller.key.clone())
        .flatten();
    if caller.role == Role::Listener && listener_key.is_none() {
        return Err(ApiError::new(
            axum::http::StatusCode::FORBIDDEN,
            "listener identity missing",
        ));
    }
    if let Some(key) = listener_key.as_deref() {
        if crate::personal_collections::get_playlist(&s, key, &id)?.is_none() {
            return Err(ApiError::not_found(format!("no playlist {id}")));
        }
    } else {
        let _ = crate::playlists::load_playlist(&s, &id)?;
    }
    let key = dismiss_key(listener_key.as_deref(), "playlist", &id);
    let lib = s.library.lock().expect("library poisoned");
    let _ = store_dismissed(&lib, &key, &body.uri)?;
    Ok(Json(serde_json::json!({ "dismissed": body.uri.trim() })))
}

/// `GET /v1/smart/{id}/suggestions?offset=0`.
pub(crate) async fn smart_suggestions(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
    Query(q): Query<SuggestQuery>,
) -> ApiResult<SongSuggestionsPage> {
    let listener_key = (caller.role == Role::Listener)
        .then(|| caller.key.clone())
        .flatten();
    if caller.role == Role::Listener && listener_key.is_none() {
        return Err(ApiError::new(
            axum::http::StatusCode::FORBIDDEN,
            "listener identity missing",
        ));
    }
    let sp = if let Some(key) = listener_key.as_deref() {
        crate::personal_smart::load_for_suggestions(&s, key, &id).await?
    } else {
        crate::smart::load_playlist(&s, &id)?
    };
    let res = crate::smart::evaluate_playlist_pool_for(&s, &caller, &sp.rules).await?;
    let (seeds, who) = {
        let lib = s.library.lock().expect("library poisoned");
        let mut seeds = CollectionSeeds::new(sp.name, sp.rules.tags.clone());
        let mut seen_artists = HashSet::new();

        for p in &sp.rules.pinned {
            seeds.exclude_uris.insert(p.clone());
        }
        for u in &sp.rules.exclude.tracks {
            seeds.exclude_uris.insert(format!("track:{u}"));
            seeds.exclude_uris.insert(format!("library:track:{u}"));
            seeds.exclude_track_ids.push(TrackId(*u));
        }
        for it in &res.items {
            seeds.exclude_uris.insert(it.uri.clone());
            for u in &it.entry_uris {
                seeds.exclude_uris.insert(u.clone());
            }
            for sm in &it.sources {
                if let Some(u) = &sm.url {
                    seeds.exclude_uris.insert(u.clone());
                }
            }
            if let Some(link) = crate::discover::service_link(&it.uri, true) {
                if link.kind == "track" {
                    seeds
                        .exclude_uris
                        .insert(format!("{}:track:{}", link.service, link.id));
                }
                if link.service == "tidal"
                    && link.kind == "track"
                    && seeds.tidal_seeds.len() < 3
                    && !seeds.tidal_seeds.iter().any(|x| x.0 == link.id)
                {
                    seeds
                        .tidal_seeds
                        .push((link.id, it.title.clone().unwrap_or_default()));
                }
            }
            if let Some(su) = &it.stream_uri {
                seeds.exclude_uris.insert(su.clone());
                if let Some(tid) = su.strip_prefix(crate::tidal::TRACK_URI_PREFIX) {
                    if seeds.tidal_seeds.len() < 3
                        && !seeds.tidal_seeds.iter().any(|x: &(String, String)| x.0 == tid)
                    {
                        seeds
                            .tidal_seeds
                            .push((tid.to_string(), it.title.clone().unwrap_or_default()));
                    }
                }
            }
            if let Some(tid) = it.uri.strip_prefix(crate::tidal::TRACK_URI_PREFIX) {
                if seeds.tidal_seeds.len() < 3
                    && !seeds.tidal_seeds.iter().any(|x: &(String, String)| x.0 == tid)
                {
                    seeds
                        .tidal_seeds
                        .push((tid.to_string(), it.title.clone().unwrap_or_default()));
                }
            }
            if let Some(t) = &it.track {
                seeds.push_track(t, Some(&it.uri), &mut seen_artists);
            } else {
                if let Some(tid) = it.track_id {
                    if let Ok(Some(t)) = lib.get_track(TrackId(tid)) {
                        seeds.push_track(&t, Some(&it.uri), &mut seen_artists);
                        continue;
                    }
                }
                if let (Some(title), Some(artist)) = (it.title.as_deref(), it.artist.as_deref()) {
                    let sk = song_dedup_key(title, artist);
                    if !sk.is_empty() {
                        seeds.exclude_song_keys.insert(sk);
                    }
                    let ak = artist.trim().to_lowercase();
                    if !ak.is_empty() && seen_artists.insert(ak) {
                        seeds.artist_seeds.push((None, None, artist.to_string()));
                    }
                }
                seeds.target_uris_for_tags.push(it.uri.clone());
            }
        }
        let artist_names: Vec<String> = seeds.artist_seeds.iter().map(|(_, _, a)| a.clone()).collect();
        for a in artist_names {
            if !seeds.qobuz_artists.contains(&a) {
                seeds.qobuz_artists.push(a);
            }
        }
        (seeds, caller_who(&caller, &lib))
    };
    let dkey = dismiss_key(listener_key.as_deref(), "smart", &id);
    let page = gather_and_rank(&s, &caller, who, seeds, None, dkey, q.offset).await?;
    Ok(Json(page))
}

/// `POST /v1/smart/{id}/suggestions/dismiss { uri }`.
pub(crate) async fn dismiss_smart_suggestion(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
    Json(body): Json<DismissBody>,
) -> ApiResult<serde_json::Value> {
    let listener_key = (caller.role == Role::Listener)
        .then(|| caller.key.clone())
        .flatten();
    if caller.role == Role::Listener && listener_key.is_none() {
        return Err(ApiError::new(
            axum::http::StatusCode::FORBIDDEN,
            "listener identity missing",
        ));
    }
    if let Some(key) = listener_key.as_deref() {
        let _ = crate::personal_smart::load_for_suggestions(&s, key, &id).await?;
    } else {
        let _ = crate::smart::load_playlist(&s, &id)?;
    }
    let key = dismiss_key(listener_key.as_deref(), "smart", &id);
    let lib = s.library.lock().expect("library poisoned");
    let _ = store_dismissed(&lib, &key, &body.uri)?;
    Ok(Json(serde_json::json!({ "dismissed": body.uri.trim() })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::CreatePlaylist;
    use pm_model::Mbid;

    #[tokio::test]
    async fn playlist_and_smart_suggestions_rank_dismiss_paginate_and_pin() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let owner = Caller {
            role: Role::Owner,
            key: None,
        };

        let (seed_tid, _tids_by_artist, tids_extra, dub_tid) = {
            let lib = s.library.lock().unwrap();
            let make_song = |path: &str, title: &str, art: &str, gen: &str, mb_byte: u8| {
                let mut t = crate::tests::untagged_track(std::path::PathBuf::from(path), title, art);
                t.genres = vec![gen.into()];
                let mb = Mbid::parse(&format!(
                    "{mb_byte:02x}{mb_byte:02x}1111-1111-4111-8111-111111111111"
                ))
                .unwrap();
                t.recording_mbid = Some(mb);
                t.canonical = Some((MusicUri::Recording { mbid: mb }, pm_model::Confidence::TaggedMbid));
                lib.upsert_track(&t).unwrap().0
            };

            let seed = make_song("/m/seed.flac", "Night Dub Step", "King Tubby", "dub", 0x01);
            // 3 more by same artist King Tubby -> at most 2 may appear in suggestions
            let a1 = make_song("/m/k1.flac", "King One", "King Tubby", "dub", 0x02);
            let a2 = make_song("/m/k2.flac", "King Two", "King Tubby", "dub", 0x03);
            let a3 = make_song("/m/k3.flac", "King Three", "King Tubby", "dub", 0x04);
            // Multi-source song: shared tag #sub + similar genre/sound + same collection overlap
            let dub_t = make_song("/m/dub.flac", "Echoes in Dub", "Scientist", "dub", 0x05);
            // 10 more tracks across distinct artists & another genre so they stay single-source (#sub only) -> total > 10
            let mut extra = Vec::new();
            for i in 0..10u8 {
                let id = make_song(
                    &format!("/m/ex_{i}.flac"),
                    &format!("Riddim {i:02}"),
                    &format!("Selecta {i:02}"),
                    "reggae",
                    0x10 + i,
                );
                extra.push(id);
            }
            (seed, vec![a1, a2, a3], extra, dub_t)
        };

        // Tag seed track AND dub_tid with "#sub" -> dub_tid gets SharedTagYours + SimilarLibrary!
        for tid in [seed_tid, dub_tid] {
            let body: crate::types::TagRef =
                serde_json::from_value(serde_json::json!({"track_id": tid, "label": "sub"})).unwrap();
            let _ = crate::tags::put(State(s.clone()), Extension(owner.clone()), Json(body))
                .await
                .unwrap();
        }
        // Tag extra tracks (other artists/genre) with "#sub" so page exceeds 10 items cleanly
        for tid in &tids_extra {
            let body: crate::types::TagRef =
                serde_json::from_value(serde_json::json!({"track_id": *tid, "label": "sub"})).unwrap();
            let _ = crate::tags::put(State(s.clone()), Extension(owner.clone()), Json(body))
                .await
                .unwrap();
        }

        // 1) Empty hand-made collection named "Night Dub" suggests playable tracks from its name
        let Json(empty_pl) = crate::playlists::create(
            State(s.clone()),
            Json(CreatePlaylist {
                name: "Night Dub".into(),
                description: None,
                image: None,
                uris: vec![],
                track_ids: vec![],
                sources: vec![],
                layout: None,
                public: Some(false),
                original: None,
            }),
        )
        .await
        .unwrap();
        let Json(empty_sugs) = playlist_suggestions(
            State(s.clone()),
            Extension(owner.clone()),
            Path(empty_pl.summary.id.clone()),
            Query(SuggestQuery::default()),
        )
        .await
        .unwrap();
        assert!(
            !empty_sugs.items.is_empty(),
            "empty collection must suggest from its name"
        );
        assert!(
            empty_sugs.items[0].reason.contains("Night Dub"),
            "truthful name reason: {:?}",
            empty_sugs.items[0]
        );

        // 2) Populated collection: max 10 items, max 2 per artist, excludes seed, supports dismiss + paging
        let Json(pop_pl) = crate::playlists::create(
            State(s.clone()),
            Json(CreatePlaylist {
                name: "Dub Crate".into(),
                description: None,
                image: None,
                uris: vec![],
                track_ids: vec![seed_tid],
                sources: vec![],
                layout: None,
                public: Some(false),
                original: None,
            }),
        )
        .await
        .unwrap();
        let Json(page1) = playlist_suggestions(
            State(s.clone()),
            Extension(owner.clone()),
            Path(pop_pl.summary.id.clone()),
            Query(SuggestQuery { offset: 0 }),
        )
        .await
        .unwrap();
        assert_eq!(page1.items.len(), 10, "10 per page: {:?}", page1.items.len());
        assert!(page1.has_more);
        assert!(
            !page1.items.iter().any(|x| x.track_id == Some(seed_tid)),
            "never suggests song already in collection"
        );
        let kt_count = page1.items.iter().filter(|x| x.artist == "King Tubby").count();
        assert!(kt_count <= 2, "at most 2 per artist: {kt_count}");
        let echo_pos = page1
            .items
            .iter()
            .position(|x| x.title == "Echoes in Dub")
            .expect("Echoes in Dub present");
        let riddim_pos = page1
            .items
            .iter()
            .position(|x| x.title.starts_with("Riddim "))
            .expect("single-source Riddim present");
        assert!(
            page1.items[echo_pos].sources_count >= 2 && echo_pos < riddim_pos,
            "multi-source Echoes in Dub must outrank single-source Riddim tracks: {:?}",
            page1.items
        );

        // Dismiss first suggestion -> gone immediately
        let dismissed_uri = page1.items[0].uri.clone();
        let _ = dismiss_playlist_suggestion(
            State(s.clone()),
            Extension(owner.clone()),
            Path(pop_pl.summary.id.clone()),
            Json(DismissBody {
                uri: dismissed_uri.clone(),
            }),
        )
        .await
        .unwrap();
        let Json(after_dismiss) = playlist_suggestions(
            State(s.clone()),
            Extension(owner.clone()),
            Path(pop_pl.summary.id.clone()),
            Query(SuggestQuery { offset: 0 }),
        )
        .await
        .unwrap();
        assert!(
            !after_dismiss.items.iter().any(|x| x.uri == dismissed_uri),
            "dismissed song never returns"
        );

        // Show others page 2
        let Json(page2) = playlist_suggestions(
            State(s.clone()),
            Extension(owner.clone()),
            Path(pop_pl.summary.id.clone()),
            Query(SuggestQuery { offset: 10 }),
        )
        .await
        .unwrap();
        assert!(!page2.items.is_empty(), "Show others yields next songs");

        // 3) Smart collection: suggestions exclude matching song and + pins a song locally
        let resp_sm = crate::smart::create(
            State(s.clone()),
            Extension(owner.clone()),
            Json(crate::smart::SaveSmart {
                name: "Sub Club".into(),
                rules: serde_json::from_value(serde_json::json!({
                    "tags": ["sub"],
                    "reach": "me"
                }))
                .unwrap(),
            }),
        )
        .await
        .unwrap();
        let sm: crate::smart::SmartPlaylist = serde_json::from_slice(
            &axum::body::to_bytes(resp_sm.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        // Exclude Scientist from auto rules? Instead create smart collection matching only Night Dub Step artist
        let resp_sm2 = crate::smart::create(
            State(s.clone()),
            Extension(owner.clone()),
            Json(crate::smart::SaveSmart {
                name: "Tubby Core".into(),
                rules: serde_json::from_value(serde_json::json!({
                    "rules": [{ "field": "artist", "op": "contains", "value": "King Tubby" }]
                }))
                .unwrap(),
            }),
        )
        .await
        .unwrap();
        let sm2: crate::smart::SmartPlaylist = serde_json::from_slice(
            &axum::body::to_bytes(resp_sm2.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        let Json(sm_sugs) = smart_suggestions(
            State(s.clone()),
            Extension(owner.clone()),
            Path(sm2.id.clone()),
            Query(SuggestQuery { offset: 0 }),
        )
        .await
        .unwrap();
        let pick = sm_sugs
            .items
            .iter()
            .find(|x| x.title == "Echoes in Dub")
            .cloned()
            .expect("Echoes in Dub suggested for Tubby Core");
        let resp_pin = crate::smart::pin(
            State(s.clone()),
            Extension(owner.clone()),
            Path(sm2.id.clone()),
            Json(crate::smart::PinSong {
                uri: pick.uri.clone(),
            }),
        )
        .await
        .unwrap();
        let pinned_sm: crate::smart::SmartPlaylist = serde_json::from_slice(
            &axum::body::to_bytes(resp_pin.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert!(pinned_sm.feed.is_none(), "pin never publishes by itself");
        let resp_tr = crate::smart::tracks(State(s.clone()), Extension(owner.clone()), Path(sm2.id.clone()))
            .await
            .unwrap();
        let sm_tracks: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(resp_tr.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        let titles: Vec<&str> = sm_tracks["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|x| x["title"].as_str())
            .collect();
        assert!(
            titles.contains(&"Echoes in Dub"),
            "pinned song must appear in smart collection tracks: {titles:?}"
        );
        let Json(sm_sugs_after) = smart_suggestions(
            State(s),
            Extension(owner),
            Path(sm2.id),
            Query(SuggestQuery { offset: 0 }),
        )
        .await
        .unwrap();
        assert!(
            !sm_sugs_after.items.iter().any(|x| x.title == "Echoes in Dub"),
            "pinned song leaves smart collection suggestions"
        );
        let _ = sm;
    }

    #[test]
    fn hit_to_candidate_emits_canonical_url_and_service_link_extracts_tidal_seed() {
        let dir = tempfile::tempdir().unwrap();
        let lib = Library::open(&dir.path().join("lib.db")).unwrap();
        let hit = pm_sources::types::SourceHit {
            id: "12345".into(),
            title: "Radio Track".into(),
            creator: Some("Bicep".into()),
            year: None,
            downloads: None,
            image: None,
            kind: "track".into(),
            duration_ms: Some(190_000),
            library_artist_id: None,
            isrc: None,
            upc: None,
            library_track_id: None,
            library_album_id: None,
            uri: Some("tidal:track:12345".into()),
            album: None,
            album_url: None,
            url: "https://listen.tidal.com/track/12345".into(),
        };
        let c = hit_to_candidate(
            &lib,
            &hit,
            "tidal",
            SuggestionSource::TidalRadio,
            "TIDAL radio".into(),
            4.0,
        )
        .unwrap();
        assert_eq!(c.uri, "https://listen.tidal.com/track/12345");
        assert_eq!(c.stream_uri.as_deref(), Some("tidal:track:12345"));
        let link = crate::discover::service_link(&c.uri, true).unwrap();
        assert_eq!(link.service, "tidal");
        assert_eq!(link.id, "12345");
    }

    #[tokio::test]
    async fn listener_playlist_suggestions_resolve_on_node_and_reject_missing_key() {
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        let listener_k = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        {
            let lib = s.library.lock().unwrap();
            lib.set_setting(crate::accounts::SOURCE_POLICY_KEY, "node")
                .unwrap();
            let on_node = Caller {
                role: Role::Listener,
                key: Some(listener_k.to_string()),
            };
            assert!(matches!(
                caller_who(&on_node, &lib),
                Who::ListenerOnNode(ref k) if k == listener_k
            ));
        }

        let no_key = Caller {
            role: Role::Listener,
            key: None,
        };
        let err = playlist_suggestions(
            State(s.clone()),
            Extension(no_key.clone()),
            Path("missing".into()),
            Query(SuggestQuery { offset: 0 }),
        )
        .await
        .unwrap_err();
        assert_eq!(err.status, axum::http::StatusCode::FORBIDDEN);

        let err_dis = dismiss_playlist_suggestion(
            State(s),
            Extension(no_key),
            Path("missing".into()),
            Json(DismissBody {
                uri: "https://example.com/1".into(),
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(err_dis.status, axum::http::StatusCode::FORBIDDEN);
    }
}
