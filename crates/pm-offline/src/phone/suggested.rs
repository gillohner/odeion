//! Suggested tags in phone mode: asks Pinakes under the app's own name (`phone_user_agent`) for songs
//! opened, bookmarked, or tagged on the phone and keeps everything inside `data.json`.

use super::{data, err, item, song_ids, source_err, Phone};
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_model::ids::{parse_pinakes_uri, Isrc, Mbid, MusicUri};
use pm_model::{ServiceLink, ServiceLinkKind};
use pm_pubky::config::{current_pinakes_base, DEFAULT_PINAKES_BASE};
use pm_pubky::pinakes::{Card, PinakesClient, PinakesError, ResourceDetail, CATALOGUE_LOOKUP_CHUNK};
use pm_pubky::smart_rules::norm_tag;
use pm_pubky::tags_util::{
    clean_suggested_label, decide_cache_update, extract_pinakes_tags, kind_of_music_uri, CacheDecision,
    CacheStatus, ERROR_RETRY_SECS, NONE_RETRY_SECS, OK_REFRESH_SECS, PENDING_RETRY_SECS,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const WANTED_TOUCH_SECS: i64 = 3_600;
const MAX_WANTED: usize = 500;
/// (with room for the MusicBrainz links of the songs `song_ids` looks after)
const MAX_CACHE: usize = 2_000 + song_ids::MAX_SONGS * (song_ids::MAX_RECORDINGS + song_ids::MAX_ARTISTS);
const MAX_BULK_CHUNKS_PER_PASS: usize = 8;
const MAX_RESOLVES_PER_PASS: usize = 12;
/// Slow resolves (a service's link, one each 18 s) are only a second way to labels: a few after the
/// app started and a few a day, so that one song played never keeps a phone busy for hours.
const RESOLVES_PER_START: u32 = 12;
const RESOLVES_PER_DAY: u32 = 24;

pub(super) fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

pub(crate) fn enabled(l: &data::Local) -> bool {
    l.suggested_enabled.unwrap_or(true)
}

pub(crate) fn effective_pinakes_base_from(mem_base: &str, l: &data::Local) -> String {
    l.suggested_pinakes_base
        .as_deref()
        .map(current_pinakes_base)
        .filter(|s| !s.is_empty())
        .unwrap_or(mem_base)
        .to_string()
}

pub(crate) fn effective_pinakes_base(p: &Phone, l: &data::Local) -> String {
    let (_, mem_base) = p.pinakes_snapshot();
    effective_pinakes_base_from(&mem_base, l)
}

/// Whether `uri` (and its optional stored `kind`) identifies a single song (`track`), never an
/// album, artist, or social post.
pub(crate) fn is_track_uri(uri: &str, explicit_kind: Option<&str>) -> bool {
    if pm_pubky::schemas::post_uri(uri).is_some() {
        return false;
    }
    if explicit_kind.is_some_and(|k| k != "track") {
        return false;
    }
    if let Some((_, k, _)) = item::service_item_of_url(uri) {
        return k == "track";
    }
    if let Ok(mu) = MusicUri::parse(uri) {
        return matches!(
            mu,
            MusicUri::Recording { .. }
                | MusicUri::Isrc { .. }
                | MusicUri::Service(ServiceLink {
                    kind: ServiceLinkKind::Track,
                    ..
                })
        );
    }
    kind_of_music_uri(uri, explicit_kind.unwrap_or("track")) == "track"
}

/// Canonical identity keys (`mb:<uuid>`, `isrc:<ISRC>`, `uri:<url>`) for a phone song or track
/// link so status counts, `#tag` search, and `Suggested` collections deduplicate uniformly.
/// An ISRC with several recordings joins only links with that same ISRC (`song_ids::names_several`).
/// Non-track URIs and invalid IDs (`"NONE"`, `"N/A"`, malformed UUIDs/ISRCs) are rejected.
pub(crate) fn song_keys(l: &data::Local, uri: &str) -> Vec<String> {
    let mut keys = Vec::new();
    let canon = parse_pinakes_uri(uri).unwrap_or_else(|| uri.trim().trim_end_matches('/').to_string());
    if canon.is_empty() || !is_track_uri(&canon, None) {
        return keys;
    }
    let mut push_key = |k: String| {
        if !keys.contains(&k) {
            keys.push(k);
        }
    };
    if let Ok(mu) = MusicUri::parse(&canon) {
        match mu {
            MusicUri::Recording { mbid } => push_key(format!("mb:{mbid}")),
            MusicUri::Isrc { isrc } => push_key(format!("isrc:{isrc}")),
            _ => {}
        }
    }
    let own_isrc = song_ids::isrc_of(l, &canon);
    let one_recording = !own_isrc.as_deref().is_some_and(|i| song_ids::names_several(l, i));
    if let Some(r) = l.suggested_cache.get(&canon).filter(|r| r.kind == "track") {
        let mbid = r.mbid.as_deref().filter(|_| one_recording);
        if let Some(m) = mbid.and_then(|s| Mbid::parse(s).ok()) {
            push_key(format!("mb:{m}"));
        }
        for isrc in r.isrcs.iter().filter_map(|raw| Isrc::parse(raw).ok()) {
            if !song_ids::names_several(l, &isrc.to_string()) {
                push_key(format!("isrc:{isrc}"));
            }
        }
    }
    if let Some(isrc) = own_isrc {
        push_key(format!("isrc:{isrc}"));
    }
    if one_recording {
        for recording in song_ids::ids_of(l, &canon).iter().flat_map(|ids| &ids.recordings) {
            push_key(format!("mb:{recording}"));
        }
    }
    push_key(format!("uri:{}", canon.trim_end_matches('/')));
    keys
}

/// Canonical merged song view used by `/v1/tags/suggested/status`, `#tag` search, and `Suggested`
/// smart collections. Every local file stays its own song; external links (from `tags`,
/// `bookmarks`, `suggested_wanted`, and `ok` `suggested_cache` `"track"` entries) merge onto any
/// matching local file or into one canonical non-local entry by validated `mb:`, `isrc:`, or `uri:`.
pub(crate) struct MergedPhoneSong {
    pub primary_uri: String,
    pub song: Option<super::songs::Song>,
    pub keys: Vec<String>,
    pub artist_names: Vec<String>,
    pub user_tags: HashSet<String>,
    pub bookmarked: bool,
    pub suggested_tags: Vec<String>,
    pub has_ok_suggested: bool,
    pub entry_uris: Vec<String>,
    pub recording: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct KeptSongMeta {
    pub title: String,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub album_id: Option<String>,
    pub image: Option<String>,
    pub duration_ms: Option<u64>,
}

impl MergedPhoneSong {
    /// Metadata this phone already keeps for a song that isn't on it, under any of its addresses:
    /// from Bookmarks (`NameCache`), a service page opened since start (`track_cache`), or the
    /// per-link cache (`isrc_cache`). Asks nobody.
    pub(crate) fn kept_meta(&self, p: &Phone) -> Option<KeptSongMeta> {
        #[derive(Default)]
        struct Acc {
            title: Option<String>,
            artist: Option<String>,
            album: Option<String>,
            album_id: Option<String>,
            image: Option<String>,
            duration_ms: Option<u64>,
        }
        impl Acc {
            fn merge(
                &mut self,
                t: Option<String>,
                ar: Option<String>,
                al: Option<String>,
                al_id: Option<String>,
                img: Option<String>,
                dur: Option<u64>,
            ) {
                let non_empty = |s: Option<String>| s.filter(|v| !v.trim().is_empty());
                if self.title.is_none() {
                    self.title = non_empty(t);
                }
                if self.artist.is_none() {
                    self.artist = non_empty(ar);
                }
                if self.album.is_none() {
                    self.album = non_empty(al);
                }
                if self.album_id.is_none() {
                    self.album_id = non_empty(al_id);
                }
                if self.image.is_none() {
                    self.image = non_empty(img);
                }
                if self.duration_ms.is_none() {
                    self.duration_ms = dur.filter(|&d| d > 0);
                }
            }

            fn is_complete(&self) -> bool {
                self.title.is_some()
                    && self.artist.is_some()
                    && self.album.is_some()
                    && self.album_id.is_some()
                    && self.image.is_some()
                    && self.duration_ms.is_some()
            }
        }

        let mut acc = Acc::default();
        let addresses = self
            .keys
            .iter()
            .filter_map(|k| k.strip_prefix("uri:"))
            .chain(self.entry_uris.iter().map(String::as_str));
        for u in addresses {
            if let Some(c) = p.names.get(&super::describe::cache_key(u)) {
                acc.merge(
                    Some(c.title),
                    c.artist,
                    c.album,
                    c.album_id,
                    c.image,
                    c.duration_ms,
                );
            }
            if let Some((svc, kind, id)) = item::service_item_of_url(u) {
                if kind == "track" {
                    if let Some(m) = item::cached_service_track_now_for(p, svc, &id) {
                        acc.merge(
                            Some(m.title),
                            m.artist,
                            m.album,
                            m.album_id,
                            m.image,
                            m.duration_ms,
                        );
                    }
                }
            }
            if let Some(c) = p.isrc_cache.entry(u) {
                acc.merge(
                    c.meta.title,
                    c.meta.artist,
                    c.meta.album,
                    c.meta.album_id,
                    c.meta.image,
                    c.meta.duration_ms,
                );
            }
            if acc.is_complete() {
                break;
            }
        }

        acc.title.map(|title| KeptSongMeta {
            title,
            artist: acc.artist,
            album: acc.album,
            album_id: acc.album_id,
            image: acc.image,
            duration_ms: acc.duration_ms,
        })
    }

    /// Title, artist and cover this phone keeps for a song that isn't on it, under any of its
    /// addresses: from Bookmarks, a service page opened since start, or `isrc_cache`. Asks nobody.
    pub(crate) fn kept_name(&self, p: &Phone) -> Option<(String, Option<String>, Option<String>)> {
        self.kept_meta(p).map(|m| (m.title, m.artist, m.image))
    }
}

pub(crate) fn merged_songs(p: &Phone, l: &data::Local) -> Vec<MergedPhoneSong> {
    #[derive(Default)]
    struct UriFacts {
        user_tags: HashSet<String>,
        bookmarked: bool,
        artist_names: Vec<String>,
        has_ok: bool,
    }

    let mut out: Vec<MergedPhoneSong> = Vec::new();
    let mut out_uris: Vec<Vec<String>> = Vec::new();
    let mut local_by_key: HashMap<String, Vec<usize>> = HashMap::new();

    for s in p.songs.list() {
        let idx = out.len();
        let sk = super::song_ids::keys_for_song(p, &s);
        let rec = sk.recording.clone();
        let (primary_uri, mut keys, is_external) = match s.canonical.as_deref().and_then(parse_pinakes_uri) {
            Some(canon) if is_track_uri(&canon, Some("track")) => {
                let mut k = song_keys(l, &canon);
                for x in sk.to_strings() {
                    if !k.contains(&x) {
                        k.push(x);
                    }
                }
                let keys = if k.is_empty() {
                    vec![format!("uri:{canon}")]
                } else {
                    k
                };
                (canon, keys, true)
            }
            _ => {
                let u = format!("track:{}", s.id);
                let mut k = vec![format!("uri:{u}")];
                for x in sk.to_strings() {
                    if !k.contains(&x) {
                        k.push(x);
                    }
                }
                (u, k, false)
            }
        };
        let mb_count = keys.iter().filter(|k| k.starts_with("mb:")).count();
        if mb_count > 1 {
            keys.retain(|k| !k.starts_with("mb:"));
        }
        for k in &keys {
            local_by_key.entry(k.clone()).or_default().push(idx);
        }
        let mut uris = Vec::new();
        if is_external {
            uris.push(primary_uri.clone());
        }
        out_uris.push(uris.clone());
        out.push(MergedPhoneSong {
            primary_uri,
            song: Some(s.clone()),
            keys,
            artist_names: s.artists.clone(),
            user_tags: HashSet::new(),
            bookmarked: false,
            suggested_tags: Vec::new(),
            has_ok_suggested: false,
            entry_uris: uris,
            recording: rec,
        });
    }

    let mut uri_info: BTreeMap<String, UriFacts> = BTreeMap::new();
    let canon_track = |raw: &str, kind: Option<&str>| -> Option<String> {
        let c = parse_pinakes_uri(raw)?;
        is_track_uri(&c, kind).then_some(c)
    };
    for t in l.tags.values() {
        if let Some(canon) = canon_track(&t.uri, None) {
            uri_info
                .entry(canon)
                .or_default()
                .user_tags
                .insert(norm_tag(&t.label));
        }
    }
    for u in l.bookmarks.keys() {
        if let Some(canon) = canon_track(u, None) {
            uri_info.entry(canon).or_default().bookmarked = true;
        }
    }
    for (u, (k, _)) in &l.suggested_wanted {
        if let Some(canon) = canon_track(u, Some(k.as_str())) {
            uri_info.entry(canon).or_default();
        }
    }
    let of_other_links = song_ids::recordings(l);
    for (u, r) in &l.suggested_cache {
        if r.status == "ok" {
            let canon = canon_track(u, Some(r.kind.as_str()))
                .filter(|c| uri_info.contains_key(c) || !of_other_links.contains(c));
            if let Some(canon) = canon {
                let ent = uri_info.entry(canon).or_default();
                ent.has_ok = true;
                for a in &r.artist_names {
                    if !a.trim().is_empty() && !ent.artist_names.contains(a) {
                        ent.artist_names.push(a.clone());
                    }
                }
            }
        }
    }
    for (canon, ent) in &mut uri_info {
        if let Some(r) = l.suggested_cache.get(canon).filter(|r| r.kind == "track") {
            if r.status == "ok" {
                ent.has_ok = true;
            }
            for a in &r.artist_names {
                if !a.trim().is_empty() && !ent.artist_names.contains(a) {
                    ent.artist_names.push(a.clone());
                }
            }
        }
    }

    let uri_tier = |u: &str| -> u8 {
        match item::service_item_of_url(u) {
            Some((svc, "track", _)) if p.is_source_active(svc) => 0,
            Some((_, "track", _)) => 1,
            _ => 2,
        }
    };
    let mut sorted_uris: Vec<(u8, String, UriFacts)> = uri_info
        .into_iter()
        .map(|(u, info)| (uri_tier(&u), u, info))
        .collect();
    sorted_uris.sort_by(|(ta, a, _), (tb, b, _)| ta.cmp(tb).then_with(|| a.cmp(b)));

    let mut link_by_key: HashMap<String, usize> = HashMap::new();
    let rec_compat = |a: &Option<String>, b: &Option<String>| match (a, b) {
        (Some(x), Some(y)) => x == y,
        _ => true,
    };
    let fold_into = |target: &mut MergedPhoneSong,
                     uris: &mut Vec<String>,
                     canon: &str,
                     keys: &[String],
                     rec: &Option<String>,
                     info: &UriFacts| {
        if !uris.iter().any(|u| u == canon) {
            uris.push(canon.to_string());
        }
        if !target.entry_uris.iter().any(|u| u == canon) {
            target.entry_uris.push(canon.to_string());
        }
        if target.recording.is_none() {
            target.recording = rec.clone();
        }
        for k in keys {
            if !target.keys.contains(k) {
                target.keys.push(k.clone());
            }
        }
        target.user_tags.extend(info.user_tags.iter().cloned());
        target.bookmarked |= info.bookmarked;
        target.has_ok_suggested |= info.has_ok;
        for a in &info.artist_names {
            if !a.trim().is_empty() && !target.artist_names.contains(a) {
                target.artist_names.push(a.clone());
            }
        }
    };

    for (_, canon, info) in sorted_uris {
        let sk = super::song_ids::keys_for_uri(p, Some(l), &canon, None);
        let rec = sk.recording.clone();
        let mut keys = song_keys(l, &canon);
        for x in sk.to_strings() {
            if !keys.contains(&x) {
                keys.push(x);
            }
        }
        if sk.recording.is_none() {
            let mbs: Vec<&str> = keys.iter().filter_map(|k| k.strip_prefix("mb:")).collect();
            if mbs.len() > 1 {
                keys.retain(|k| !k.starts_with("mb:"));
            }
        }
        if keys.is_empty() {
            continue;
        }
        let mut local_hits: Vec<usize> = Vec::new();
        for k in &keys {
            if let Some(idxs) = local_by_key.get(k) {
                for &idx in idxs {
                    if !local_hits.contains(&idx) && rec_compat(&out[idx].recording, &rec) {
                        local_hits.push(idx);
                    }
                }
            }
        }
        if !local_hits.is_empty() {
            for idx in local_hits {
                fold_into(&mut out[idx], &mut out_uris[idx], &canon, &keys, &rec, &info);
            }
            continue;
        }
        if let Some(idx) = keys.iter().find_map(|k| {
            link_by_key
                .get(k)
                .copied()
                .filter(|&i| rec_compat(&out[i].recording, &rec))
        }) {
            fold_into(&mut out[idx], &mut out_uris[idx], &canon, &keys, &rec, &info);
            for k in out[idx].keys.clone() {
                link_by_key.entry(k).or_insert(idx);
            }
        } else {
            let idx = out.len();
            for k in &keys {
                link_by_key.insert(k.clone(), idx);
            }
            out_uris.push(vec![canon.clone()]);
            out.push(MergedPhoneSong {
                primary_uri: canon.clone(),
                song: None,
                keys,
                artist_names: info.artist_names,
                user_tags: info.user_tags,
                bookmarked: info.bookmarked,
                suggested_tags: Vec::new(),
                has_ok_suggested: info.has_ok,
                entry_uris: vec![canon],
                recording: rec,
            });
        }
    }

    if enabled(l) {
        for (entry, uris) in out.iter_mut().zip(out_uris.iter()) {
            if uris.is_empty() {
                continue;
            }
            let sources: Vec<(&str, &str)> = uris.iter().map(|u| ("song", u.as_str())).collect();
            let artist_refs: Vec<&str> = entry.artist_names.iter().map(String::as_str).collect();
            entry.suggested_tags = tags_for_sources_excluding(l, &sources, &artist_refs)
                .into_iter()
                .map(|t| t.label)
                .collect();
            entry.has_ok_suggested |= !entry.suggested_tags.is_empty();
        }
    }

    out
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct PhoneSuggestedTag {
    pub label: String,
    pub from: String,
    pub source_uri: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credit: Option<data::StoredSuggestedCredit>,
}

fn is_musicbrainz_entity_uri(uri: &str) -> bool {
    MusicUri::parse(uri)
        .map(|u| u.is_musicbrainz_or_isrc())
        .unwrap_or(false)
}

fn retry_secs(d: Option<Duration>) -> i64 {
    d.unwrap_or(Duration::from_secs(60)).as_secs().clamp(5, 86_400) as i64
}

fn convert_credits(c: &[pm_pubky::pinakes::Credit]) -> Vec<data::StoredSuggestedCredit> {
    c.iter()
        .filter(|x| !x.provider.trim().is_empty())
        .map(|x| data::StoredSuggestedCredit {
            field: x.field.clone(),
            provider: x.provider.clone(),
            source_url: x.source_url.clone(),
            author: x.author.clone(),
            license: x.license.clone(),
            license_url: x.license_url.clone(),
        })
        .collect()
}

fn artist_hints_from_detail(detail: &ResourceDetail) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(a) = detail.card.artist_hint() {
        let t = a.trim();
        if !t.is_empty() {
            out.push(t.to_string());
        }
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn entry_from_card(
    uri: &str,
    kind: &str,
    card: &Card,
    mbid: Option<String>,
    isrcs: Vec<String>,
    artist_names: Vec<String>,
    raw_genres: &[String],
    empty_status: &str,
    now: i64,
    empty_retry: i64,
) -> data::StoredSuggested {
    let cleaned = extract_pinakes_tags(card.labels.as_deref(), raw_genres, &card.credits);
    let has_any = !cleaned.labels.is_empty() || !cleaned.genres.is_empty();
    data::StoredSuggested {
        uri: uri.to_string(),
        kind: kind.to_string(),
        mbid,
        isrcs,
        artist_names,
        labels: cleaned.labels,
        genres: cleaned.genres,
        credits: convert_credits(&cleaned.credits),
        status: if has_any { "ok".into() } else { empty_status.into() },
        fetched_at: now,
        next_retry_at: if has_any {
            now + OK_REFRESH_SECS
        } else {
            empty_retry
        },
    }
}

fn evict_cache_if_needed(l: &mut data::Local) {
    while l.suggested_cache.len() > MAX_CACHE {
        let victim = l
            .suggested_cache
            .iter()
            .min_by_key(|(_, v)| (v.status == "ok", v.fetched_at))
            .map(|(k, _)| k.clone());
        match victim {
            Some(k) => {
                l.suggested_cache.remove(&k);
            }
            None => break,
        }
    }
}

/// Insert/update one cached suggestion entry via the shared [`decide_cache_update`] table so
/// node and phone preserve existing `'ok'`, `'pending'`, and `'error'` entries identically.
fn upsert_local_entry(l: &mut data::Local, mut incoming: data::StoredSuggested) {
    let Some(canon) = parse_pinakes_uri(&incoming.uri) else {
        return;
    };
    incoming.uri = canon;
    let existing = l.suggested_cache.get(&incoming.uri).cloned();
    let has_incoming_tags = !incoming.labels.is_empty() || !incoming.genres.is_empty();
    let incoming_status = CacheStatus::parse(&incoming.status).unwrap_or(CacheStatus::Error);
    match decide_cache_update(
        existing.as_ref().map(|p| (p.status.as_str(), p.next_retry_at)),
        incoming_status,
        has_incoming_tags,
        incoming.fetched_at,
        incoming.next_retry_at,
    ) {
        CacheDecision::KeepExisting { next_retry_at } => {
            if let Some(mut merged) = existing {
                merged.fetched_at = incoming.fetched_at;
                merged.next_retry_at = next_retry_at;
                l.suggested_cache.insert(merged.uri.clone(), merged);
            }
        }
        CacheDecision::Write {
            status,
            next_retry_at,
        } => {
            incoming.status = status.as_str().into();
            incoming.next_retry_at = next_retry_at;
            if let Some(prev) = existing {
                if incoming.mbid.is_none() {
                    incoming.mbid = prev.mbid;
                }
                if incoming.isrcs.is_empty() {
                    incoming.isrcs = prev.isrcs;
                }
                if incoming.artist_names.is_empty() {
                    incoming.artist_names = prev.artist_names;
                }
                if !has_incoming_tags {
                    incoming.labels.clear();
                    incoming.genres.clear();
                    if !matches!(status, CacheStatus::None | CacheStatus::Error) {
                        if incoming.credits.is_empty() {
                            incoming.credits = prev.credits;
                        }
                    } else {
                        incoming.credits.clear();
                    }
                } else if incoming.credits.is_empty() {
                    incoming.credits = prev.credits;
                }
            }
            l.suggested_cache.insert(incoming.uri.clone(), incoming);
            evict_cache_if_needed(l);
        }
    }
}

pub(crate) fn pinakes_client_for_base(base: &str) -> Option<PinakesClient> {
    PinakesClient::with_user_agent(base, &pm_sources::lyrics::phone_user_agent()).ok()
}

fn invalidate_local_cache(l: &mut data::Local, catalogue_on: bool) {
    l.suggested_cache
        .retain(|_, v| !matches!(v.status.as_str(), "none" | "lookup_empty" | "error" | "pending"));
    if catalogue_on {
        for v in l.suggested_cache.values_mut() {
            if !v.genres.is_empty() {
                v.next_retry_at = 0;
            }
        }
    }
}

/// Record a wanted URI inside an existing `Local` mutation without forcing a redundant write.
/// Returns `true` when background fetching should run.
pub(crate) fn record_wanted_in_local(l: &mut data::Local, uri: &str, kind: &str) -> bool {
    if !enabled(l) {
        return false;
    }
    let Some(canon) = parse_pinakes_uri(uri) else {
        return false;
    };
    let now = now_unix();
    let fresh_ok = l
        .suggested_cache
        .get(&canon)
        .is_some_and(|c| c.status == "ok" && c.next_retry_at > now);
    let ids_due = song_ids::due(l, &canon, now);
    if fresh_ok && !ids_due {
        return false;
    }
    let recently_wanted = l
        .suggested_wanted
        .get(&canon)
        .is_some_and(|(_, at)| now - *at < WANTED_TOUCH_SECS);
    if !recently_wanted {
        while l.suggested_wanted.len() >= MAX_WANTED {
            let oldest = l
                .suggested_wanted
                .iter()
                .min_by_key(|(_, (_, at))| *at)
                .map(|(k, _)| k.clone());
            match oldest {
                Some(k) => {
                    l.suggested_wanted.remove(&k);
                }
                None => break,
            }
        }
        l.suggested_wanted.insert(canon.clone(), (kind.to_string(), now));
    }
    ids_due || !l.suggested_cache.contains_key(&canon)
}

/// Whether nothing more is to be asked now: phone mode was left, or the app is off the screen (then
/// it goes on when the app is back: [`Phone::set_on_screen`]).
pub(super) fn halted(p: &Phone) -> bool {
    let away = p.off_screen.load(Ordering::SeqCst);
    if away {
        p.suggested_waits.store(true, Ordering::SeqCst);
    }
    away || p.closed()
}

/// Whether the app is back on the screen after something had to wait for that; says so once.
pub(super) fn resumed(p: &Phone) -> bool {
    !p.off_screen.load(Ordering::SeqCst) && p.suggested_waits.swap(false, Ordering::SeqCst)
}

/// Spawn paced background fetching when phone mode is open and not already busy.
pub(crate) fn spawn_if_idle(p: &Arc<Phone>) {
    if halted(p) || p.suggested_busy.load(Ordering::SeqCst) {
        return;
    }
    let phone = p.clone();
    tokio::spawn(async move {
        loop {
            if phone.closed() {
                break;
            }
            let (_updated, pending, has_more) =
                pass_internal(&phone, prod_lookup_pace(), prod_resolve_pace()).await;
            if phone.closed() {
                break;
            }
            if resumed(&phone) || has_more {
                // (the next pass begins with a lookup: as far from the last one as any two)
                tokio::time::sleep(prod_lookup_pace()).await;
                continue;
            }
            if pending > 0 {
                tokio::time::sleep(Duration::from_secs(PENDING_RETRY_SECS as u64)).await;
                if !phone.closed() {
                    let _ = pass_internal(&phone, prod_lookup_pace(), prod_resolve_pace()).await;
                }
            }
            break;
        }
    });
}

/// Record a song/album/artist URI wanted by opening on the phone and wake background fetching
/// only when not disabled, cached, or recently wanted (avoids unnecessary `data.json` rewrites).
pub(crate) fn mark_wanted(p: &Arc<Phone>, uri: &str, kind: &str) {
    let Some(canon) = parse_pinakes_uri(uri) else {
        return;
    };
    let mut need_fetch = false;
    let mut touched = false;
    let _ = data::try_change(p, |l| {
        if !enabled(l) {
            return Err(());
        }
        let now = now_unix();
        if let Some(c) = l.suggested_cache.get(&canon) {
            if c.status == "ok" && c.next_retry_at > now && !song_ids::due(l, &canon, now) {
                return Err(());
            }
        }
        if l.suggested_wanted
            .get(&canon)
            .is_some_and(|(_, at)| now - *at < WANTED_TOUCH_SECS)
        {
            return Err(());
        }
        need_fetch = record_wanted_in_local(l, &canon, kind);
        touched = true;
        Ok(())
    });
    if touched && need_fetch {
        spawn_if_idle(p);
    }
}

fn prod_lookup_pace() -> Duration {
    if cfg!(test) {
        Duration::ZERO
    } else {
        Duration::from_millis(2100)
    }
}

fn prod_resolve_pace() -> Duration {
    if cfg!(test) {
        Duration::ZERO
    } else {
        Duration::from_secs(18)
    }
}

/// Fetch unseen/due wanted URIs for this phone in tests without multi-second waits.
#[cfg(test)]
pub async fn pass(p: &Arc<Phone>) -> usize {
    pass_internal(p, Duration::ZERO, Duration::ZERO).await.0
}

/// How many slow resolves are left, of this start of the app and of this day.
fn resolves_left(p: &Phone, l: &data::Local, now: i64) -> usize {
    let today = if (0..86_400).contains(&(now - l.suggested_day_window)) {
        l.suggested_day_used
    } else {
        0
    };
    let started = p.suggested_resolves.load(Ordering::SeqCst);
    let left = RESOLVES_PER_START.saturating_sub(started);
    left.min(RESOLVES_PER_DAY.saturating_sub(today)) as usize
}

/// Counts one slow resolve about to be sent; `false` when there is none left.
fn take_resolve(p: &Phone, now: i64) -> bool {
    let mut taken = false;
    let saved = data::try_change(p, |l| {
        if !enabled(l) || l.suggested_cooldown_until > now || resolves_left(p, l, now) == 0 {
            return Err(());
        }
        if !(0..86_400).contains(&(now - l.suggested_day_window)) {
            l.suggested_day_window = now;
            l.suggested_day_used = 0;
        }
        l.suggested_day_used += 1;
        taken = true;
        Ok(())
    });
    if taken {
        p.suggested_resolves.fetch_add(1, Ordering::SeqCst);
    }
    taken && saved.is_ok()
}

async fn pass_internal(
    p: &Arc<Phone>,
    lookup_pace: Duration,
    resolve_pace: Duration,
) -> (usize, usize, bool) {
    if halted(p) || p.suggested_busy.swap(true, Ordering::SeqCst) {
        return (0, 0, false);
    }
    struct Reset<'a>(&'a Phone);
    impl Drop for Reset<'_> {
        fn drop(&mut self) {
            self.0.suggested_busy.store(false, Ordering::SeqCst);
        }
    }
    let _reset = Reset(p);
    let (mut local_snap, start_epoch, mem_base) = {
        let _g = p.data_lock.lock().unwrap_or_else(|e| e.into_inner());
        let snap = match data::load(p) {
            Ok(l) => l,
            Err(_) => return (0, 0, false),
        };
        let (ep, base) = p.pinakes_snapshot();
        (snap, ep, base)
    };
    let active_base = effective_pinakes_base_from(&mem_base, &local_snap);
    // A test's phone never asks the real Pinakes
    #[cfg(any(test, feature = "test-hooks"))]
    if active_base == DEFAULT_PINAKES_BASE {
        return (0, 0, false);
    }
    let now = now_unix();
    let asked_before = local_snap.suggested_source_sig.as_deref();
    let moved = asked_before.is_some_and(|s| s.split("|cat:").next() != Some(active_base.as_str()));
    if moved && enabled(&local_snap) {
        // The default address changed since the last pass: what the old one said, had and asked for
        // (a wait) goes, and the new one is asked for everything once
        let _ = data::try_change(p, |l| {
            if !enabled(l) || p.pinakes_epoch() != start_epoch {
                return Err(());
            }
            l.suggested_cache.clear();
            l.suggested_cooldown_until = 0;
            l.suggested_catalogue_on = None;
            l.suggested_source_sig = Some(format!("{active_base}|cat:?"));
            Ok(())
        });
        local_snap = match data::load(p) {
            Ok(l) => l,
            Err(_) => return (0, 0, false),
        };
    }
    if !enabled(&local_snap) || local_snap.suggested_cooldown_until > now {
        return (0, 0, false);
    }
    let Some(client) = pinakes_client_for_base(&active_base) else {
        return (0, 0, false);
    };

    let prev_cat = local_snap.suggested_catalogue_on.unwrap_or(false);
    let kept_check = local_snap.suggested_labels_check.as_ref();
    let (catalogue_on, asked_labels) = match client.musicbrainz_labels(kept_check, now).await {
        Ok(check) => {
            if p.pinakes_epoch() != start_epoch || p.closed() {
                return (0, 0, false);
            }
            let (on, asked) = (check.on, check.asked);
            if asked || local_snap.suggested_catalogue_on != Some(on) {
                let _ = data::try_change(p, |l| {
                    if !enabled(l) || p.pinakes_epoch() != start_epoch {
                        return Err(());
                    }
                    l.suggested_catalogue_on = Some(on);
                    if asked {
                        l.suggested_labels_check = Some(check);
                    }
                    Ok(())
                });
            }
            (on, asked)
        }
        Err(PinakesError::RateLimited { retry_after })
        | Err(PinakesError::ServiceUnavailable { retry_after }) => {
            if p.pinakes_epoch() != start_epoch || p.closed() {
                return (0, 0, false);
            }
            let secs = retry_secs(retry_after);
            let _ = data::try_change(p, |l| {
                if !enabled(l) || p.pinakes_epoch() != start_epoch {
                    return Err(());
                }
                l.suggested_cooldown_until = now_unix() + secs;
                Ok(())
            });
            return (0, 0, false);
        }
        Err(PinakesError::Transport(e)) if !e.is_timeout() => {
            return (0, 0, false);
        }
        Err(_) => (prev_cat, true),
    };

    let sig = format!(
        "{}|cat:{}",
        client.base().trim_end_matches('/'),
        if catalogue_on { "1" } else { "0" }
    );
    if local_snap.suggested_source_sig.as_deref() != Some(sig.as_str()) {
        let had_prev = local_snap.suggested_source_sig.is_some();
        let sig_owned = sig.clone();
        let _ = data::try_change(p, |l| {
            if !enabled(l) || p.pinakes_epoch() != start_epoch {
                return Err(());
            }
            if had_prev {
                invalidate_local_cache(l, catalogue_on);
            }
            l.suggested_source_sig = Some(sig_owned);
            Ok(())
        });
    }

    let mut updated = 0usize;
    let mut pending_count = 0usize;

    // The songs' MusicBrainz IDs, for the labels kept under them
    let ids_have_more =
        catalogue_on && song_ids::look_up(p, start_epoch, lookup_pace.min(Duration::from_secs(1))).await;

    // Gather unseen or due URIs sorted newest wanted_at DESC, capped per pass.
    let bulk_cap = CATALOGUE_LOOKUP_CHUNK * MAX_BULK_CHUNKS_PER_PASS;
    let mut unseen: Vec<(String, String)> = match data::load(p) {
        Ok(l) => {
            if !enabled(&l) || l.suggested_cooldown_until > now_unix() || p.pinakes_epoch() != start_epoch {
                return (0, 0, false);
            }
            let ts = now_unix();
            let mut out = Vec::new();
            let mut seen = HashSet::new();
            let mut wanted_sorted: Vec<(&String, &(String, i64))> = l.suggested_wanted.iter().collect();
            wanted_sorted.sort_by(|a, b| b.1 .1.cmp(&a.1 .1).then_with(|| a.0.cmp(b.0)));
            let is_due_for_lookup = |canon: &str, c: Option<&data::StoredSuggested>| match c {
                None => true,
                Some(c) if catalogue_on && is_musicbrainz_entity_uri(canon) => c.next_retry_at <= ts,
                Some(_) => false,
            };
            for (u, (k, _)) in wanted_sorted {
                let Some(canon) = parse_pinakes_uri(u) else {
                    continue;
                };
                if is_due_for_lookup(&canon, l.suggested_cache.get(&canon)) && seen.insert(canon.clone()) {
                    out.push((canon, k.clone()));
                }
            }
            let of_songs = if catalogue_on {
                song_ids::links(&l)
            } else {
                Vec::new()
            };
            for (u, k) in of_songs {
                if is_due_for_lookup(&u, l.suggested_cache.get(&u)) && seen.insert(u.clone()) {
                    out.push((u, k.to_string()));
                }
            }
            for u in l.tags.values().map(|t| &t.uri).chain(l.bookmarks.keys()) {
                let Some(canon) = parse_pinakes_uri(u) else {
                    continue;
                };
                if is_due_for_lookup(&canon, l.suggested_cache.get(&canon)) && seen.insert(canon.clone()) {
                    out.push((canon.clone(), kind_of_music_uri(&canon, "track").to_string()));
                }
            }
            out
        }
        Err(_) => return (0, 0, false),
    };
    let mut bulk_has_more = unseen.len() > bulk_cap;
    unseen.truncate(bulk_cap);

    let mut cooled_down = false;
    let mut transport_aborted = false;
    let mut consecutive_lookup_errors = 0u32;

    for (chunk_idx, chunk) in unseen.chunks(CATALOGUE_LOOKUP_CHUNK).enumerate() {
        if halted(p) || p.pinakes_epoch() != start_epoch || data::load(p).is_ok_and(|l| !enabled(&l)) {
            return (updated, pending_count, false);
        }
        if (chunk_idx > 0 || asked_labels) && !lookup_pace.is_zero() {
            tokio::time::sleep(lookup_pace).await;
            if halted(p) || p.pinakes_epoch() != start_epoch || data::load(p).is_ok_and(|l| !enabled(&l)) {
                return (updated, pending_count, false);
            }
        }
        let uris: Vec<String> = chunk.iter().map(|(u, _)| u.clone()).collect();
        let kind_map: HashMap<&str, &str> = chunk.iter().map(|(u, k)| (u.as_str(), k.as_str())).collect();
        match client.lookup_catalogue_once(&uris).await {
            Ok(cards) => {
                if p.pinakes_epoch() != start_epoch || p.closed() {
                    return (updated, pending_count, false);
                }
                consecutive_lookup_errors = 0;
                let mut by_uri: HashMap<String, Card> = HashMap::new();
                for c in cards {
                    by_uri.insert(c.uri.trim_end_matches('/').to_string(), c);
                }
                let ts = now_unix();
                let _ = data::try_change(p, |l| {
                    if !enabled(l) || p.pinakes_epoch() != start_epoch {
                        return Err(());
                    }
                    for u in &uris {
                        let kind = kind_map.get(u.as_str()).copied().unwrap_or("track");
                        let key = u.trim_end_matches('/');
                        if let Some(card) = by_uri.get(key) {
                            let isrcs: Vec<String> =
                                card.isrc.iter().map(|s| s.to_ascii_uppercase()).collect();
                            let artist_names = card.artist_hint().into_iter().collect();
                            let row = entry_from_card(
                                u,
                                kind,
                                card,
                                card.mbid.clone(),
                                isrcs,
                                artist_names,
                                &[],
                                "lookup_empty",
                                ts,
                                ts + NONE_RETRY_SECS,
                            );
                            if row.status == "ok" {
                                updated += 1;
                            }
                            upsert_local_entry(l, row);
                        } else {
                            upsert_local_entry(
                                l,
                                data::StoredSuggested {
                                    uri: u.clone(),
                                    kind: kind.into(),
                                    status: "lookup_empty".into(),
                                    fetched_at: ts,
                                    next_retry_at: ts + NONE_RETRY_SECS,
                                    ..Default::default()
                                },
                            );
                        }
                    }
                    Ok(())
                });
            }
            Err(PinakesError::RateLimited { retry_after })
            | Err(PinakesError::ServiceUnavailable { retry_after }) => {
                let secs = retry_secs(retry_after);
                let _ = data::try_change(p, |l| {
                    if p.pinakes_epoch() != start_epoch {
                        return Err(());
                    }
                    l.suggested_cooldown_until = now_unix() + secs;
                    Ok(())
                });
                return (updated, pending_count, false);
            }
            Err(PinakesError::Transport(e)) if !e.is_timeout() => {
                transport_aborted = true;
                bulk_has_more = false;
                break;
            }
            Err(_) => {
                if p.pinakes_epoch() != start_epoch || p.closed() {
                    return (updated, pending_count, false);
                }
                let ts = now_unix();
                let _ = data::try_change(p, |l| {
                    if !enabled(l) || p.pinakes_epoch() != start_epoch {
                        return Err(());
                    }
                    for u in &uris {
                        let kind = kind_map.get(u.as_str()).copied().unwrap_or("track");
                        upsert_local_entry(
                            l,
                            data::StoredSuggested {
                                uri: u.clone(),
                                kind: kind.into(),
                                status: "error".into(),
                                fetched_at: ts,
                                next_retry_at: ts + ERROR_RETRY_SECS,
                                ..Default::default()
                            },
                        );
                    }
                    Ok(())
                });
                consecutive_lookup_errors += 1;
                if consecutive_lookup_errors >= 3 {
                    bulk_has_more = false;
                    break;
                }
            }
        }
    }

    // Slow resolve on wanted/tagged/bookmarked items that are due (skip MB URIs when catalogue_on)
    let mut left = 0;
    let mut due: Vec<(String, String)> = if transport_aborted {
        Vec::new()
    } else {
        match data::load(p) {
            Ok(l) => {
                if !enabled(&l) || l.suggested_cooldown_until > now_unix() || p.pinakes_epoch() != start_epoch
                {
                    return (updated, pending_count, false);
                }
                let ts = now_unix();
                let mut list = Vec::new();
                let mut seen = HashSet::new();
                let mut wanted_sorted: Vec<(&String, &(String, i64))> = l.suggested_wanted.iter().collect();
                wanted_sorted.sort_by(|a, b| b.1 .1.cmp(&a.1 .1).then_with(|| a.0.cmp(b.0)));
                for (u, (k, _)) in wanted_sorted {
                    let Some(canon) = parse_pinakes_uri(u) else {
                        continue;
                    };
                    if catalogue_on && is_musicbrainz_entity_uri(&canon) {
                        continue;
                    }
                    if seen.insert(canon.clone()) {
                        let is_due = match l.suggested_cache.get(&canon) {
                            None => true,
                            Some(c) if c.status == "lookup_empty" => true,
                            Some(c) => c.next_retry_at <= ts,
                        };
                        if is_due {
                            list.push((canon, k.clone()));
                        }
                    }
                }
                for u in l.tags.values().map(|t| &t.uri).chain(l.bookmarks.keys()) {
                    let Some(canon) = parse_pinakes_uri(u) else {
                        continue;
                    };
                    if !(catalogue_on && is_musicbrainz_entity_uri(&canon)) && seen.insert(canon.clone()) {
                        let is_due = match l.suggested_cache.get(&canon) {
                            None => true,
                            Some(c) if c.status == "lookup_empty" => true,
                            Some(c) => c.next_retry_at <= ts,
                        };
                        if is_due {
                            list.push((canon.clone(), kind_of_music_uri(&canon, "track").to_string()));
                        }
                    }
                }
                // (these have what they need)
                list.retain(|(u, _)| !song_ids::labelled(&l, u));
                left = resolves_left(p, &l, ts);
                list
            }
            Err(_) => return (updated, pending_count, false),
        }
    };

    // (one a pass while labels wait: 12 of them would hold those up for minutes)
    let max_resolves = if (bulk_has_more || ids_have_more) && catalogue_on {
        1
    } else {
        MAX_RESOLVES_PER_PASS
    }
    .min(left);
    let mut resolve_has_more = due.len() > max_resolves && left > max_resolves;
    due.truncate(max_resolves);

    let mut consecutive_errors = 0u32;
    for (idx, (uri, kind)) in due.into_iter().enumerate() {
        if halted(p) || p.pinakes_epoch() != start_epoch {
            return (updated, pending_count, false);
        }
        if idx > 0 && !resolve_pace.is_zero() {
            tokio::time::sleep(resolve_pace).await;
            if halted(p) || p.pinakes_epoch() != start_epoch {
                return (updated, pending_count, false);
            }
        }
        if !take_resolve(p, now_unix()) {
            resolve_has_more = false;
            break;
        }
        match client.resolve_once(&uri).await {
            Ok(detail) => {
                if p.pinakes_epoch() != start_epoch || p.closed() {
                    return (updated, pending_count, false);
                }
                consecutive_errors = 0;
                let resolved_kind = kind_of_music_uri(&uri, &kind).to_string();
                let is_pending_card = detail.card.status == "pending";
                let mut wrote_ok = false;
                let _ = data::try_change(p, |l| {
                    if p.pinakes_epoch() != start_epoch {
                        return Err(());
                    }
                    let now = now_unix();
                    if !enabled(l) {
                        return Ok(());
                    }
                    let genres = detail.facts().genres();
                    let empty_st = if is_pending_card { "pending" } else { "none" };
                    let empty_retry = if is_pending_card {
                        now + PENDING_RETRY_SECS
                    } else {
                        now + NONE_RETRY_SECS
                    };
                    let row = entry_from_card(
                        &uri,
                        &resolved_kind,
                        &detail.card,
                        detail.mbid(),
                        detail.isrcs(),
                        artist_hints_from_detail(&detail),
                        &genres,
                        empty_st,
                        now,
                        empty_retry,
                    );
                    wrote_ok = row.status == "ok";
                    upsert_local_entry(l, row);
                    Ok(())
                });
                if is_pending_card && !wrote_ok {
                    pending_count += 1;
                } else {
                    updated += 1;
                }
            }
            Err(PinakesError::Pending(detail)) => {
                if p.pinakes_epoch() != start_epoch || p.closed() {
                    return (updated, pending_count, false);
                }
                consecutive_errors = 0;
                let resolved_kind = kind_of_music_uri(&uri, &kind).to_string();
                let _ = data::try_change(p, |l| {
                    if p.pinakes_epoch() != start_epoch {
                        return Err(());
                    }
                    let now = now_unix();
                    if !enabled(l) {
                        return Ok(());
                    }
                    let genres = detail.facts().genres();
                    let row = entry_from_card(
                        &uri,
                        &resolved_kind,
                        &detail.card,
                        detail.mbid(),
                        detail.isrcs(),
                        artist_hints_from_detail(&detail),
                        &genres,
                        "pending",
                        now,
                        now + PENDING_RETRY_SECS,
                    );
                    upsert_local_entry(l, row);
                    Ok(())
                });
                pending_count += 1;
            }
            Err(PinakesError::NotFound) => {
                if p.pinakes_epoch() != start_epoch || p.closed() {
                    return (updated, pending_count, false);
                }
                consecutive_errors = 0;
                let resolved_kind = kind_of_music_uri(&uri, &kind).to_string();
                let _ = data::try_change(p, |l| {
                    if p.pinakes_epoch() != start_epoch {
                        return Err(());
                    }
                    let now = now_unix();
                    if enabled(l) {
                        upsert_local_entry(
                            l,
                            data::StoredSuggested {
                                uri: uri.clone(),
                                kind: resolved_kind,
                                status: "none".into(),
                                fetched_at: now,
                                next_retry_at: now + NONE_RETRY_SECS,
                                ..Default::default()
                            },
                        );
                    }
                    Ok(())
                });
            }
            Err(PinakesError::RateLimited { retry_after })
            | Err(PinakesError::ServiceUnavailable { retry_after }) => {
                let secs = retry_secs(retry_after);
                let _ = data::try_change(p, |l| {
                    if p.pinakes_epoch() != start_epoch {
                        return Err(());
                    }
                    l.suggested_cooldown_until = now_unix() + secs;
                    Ok(())
                });
                cooled_down = true;
                resolve_has_more = false;
                break;
            }
            Err(PinakesError::Transport(e)) if !e.is_timeout() => {
                transport_aborted = true;
                resolve_has_more = false;
                break;
            }
            Err(_) => {
                if p.pinakes_epoch() != start_epoch || p.closed() {
                    return (updated, pending_count, false);
                }
                let resolved_kind = kind_of_music_uri(&uri, &kind).to_string();
                let _ = data::try_change(p, |l| {
                    if p.pinakes_epoch() != start_epoch || !enabled(l) {
                        return Err(());
                    }
                    let now = now_unix();
                    upsert_local_entry(
                        l,
                        data::StoredSuggested {
                            uri: uri.clone(),
                            kind: resolved_kind,
                            status: "error".into(),
                            fetched_at: now,
                            next_retry_at: now + ERROR_RETRY_SECS,
                            ..Default::default()
                        },
                    );
                    Ok(())
                });
                consecutive_errors += 1;
                if consecutive_errors >= 3 {
                    resolve_has_more = false;
                    break;
                }
            }
        }
    }
    let has_more = (bulk_has_more || resolve_has_more || ids_have_more)
        && !cooled_down
        && !transport_aborted
        && p.pinakes_epoch() == start_epoch
        && !p.closed();
    (updated, pending_count, has_more)
}

fn merge_credit(c: &[data::StoredSuggestedCredit], genre: bool) -> Option<data::StoredSuggestedCredit> {
    let target = if genre { "genre" } else { "labels" };
    c.iter()
        .find(|x| x.field == target)
        .or_else(|| c.iter().find(|x| x.provider == "musicbrainz"))
        .or_else(|| c.first())
        .cloned()
}

/// Ordered suggested tags (`song` -> `album` -> `artist`) from `Local.suggested_cache` for a URI.
#[cfg(test)]
pub(crate) fn tags_for_sources(l: &data::Local, sources: &[(&str, &str)]) -> Vec<PhoneSuggestedTag> {
    tags_for_sources_excluding(l, sources, &[])
}

pub(crate) fn tags_for_sources_excluding(
    l: &data::Local,
    sources: &[(&str, &str)],
    artist_names: &[&str],
) -> Vec<PhoneSuggestedTag> {
    if !enabled(l) {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let (sources, more_artists) = song_ids::with_ids(l, sources);
    let artist_names: Vec<&str> = artist_names
        .iter()
        .copied()
        .chain(more_artists.iter().map(String::as_str))
        .collect();
    for (from, uri) in &sources {
        let canon = parse_pinakes_uri(uri);
        let row = l
            .suggested_cache
            .get(uri)
            .or_else(|| canon.as_deref().and_then(|c| l.suggested_cache.get(c)));
        let Some(row) = row else {
            continue;
        };
        if row.status != "ok" {
            continue;
        }
        let mut combined_artists: Vec<&str> = artist_names.clone();
        for a in &row.artist_names {
            if !a.trim().is_empty() && !combined_artists.contains(&a.as_str()) {
                combined_artists.push(a.as_str());
            }
        }
        for label in &row.labels {
            if let Some(clean) = clean_suggested_label(label, &combined_artists) {
                if seen.insert(clean.clone()) {
                    out.push(PhoneSuggestedTag {
                        label: clean,
                        from: from.clone(),
                        source_uri: row.uri.clone(),
                        credit: merge_credit(&row.credits, false),
                    });
                }
            }
        }
        for genre in &row.genres {
            if let Some(clean) = clean_suggested_label(genre, &combined_artists) {
                if seen.insert(clean.clone()) {
                    out.push(PhoneSuggestedTag {
                        label: clean,
                        from: from.clone(),
                        source_uri: row.uri.clone(),
                        credit: merge_credit(&row.credits, true),
                    });
                }
            }
        }
    }
    out
}

pub(crate) fn dedup_credits(tags: &[PhoneSuggestedTag]) -> Vec<data::StoredSuggestedCredit> {
    let mut out: Vec<data::StoredSuggestedCredit> = Vec::new();
    let mut seen = HashSet::new();
    for t in tags {
        if let Some(c) = &t.credit {
            if seen.insert((c.provider.clone(), c.license.clone(), c.source_url.clone())) {
                out.push(c.clone());
            }
        }
    }
    out
}

#[derive(Deserialize, Default)]
pub(crate) struct SuggestedQuery {
    uri: Option<String>,
    track_id: Option<i64>,
}

/// `GET /v1/tags/suggested?uri=|track_id=`
pub(crate) async fn list_for_item(State(p): State<Arc<Phone>>, Query(q): Query<SuggestedQuery>) -> Response {
    let uri = match data::item_url(&p, q.uri.as_deref(), q.track_id) {
        Ok(u) => u,
        Err(e) => return source_err(e),
    };
    let kind = match kind_of_music_uri(&uri, "track") {
        "album" => "album",
        "artist" => "artist",
        _ => item::service_item_of_url(&uri)
            .map(|(_, k, _)| match k {
                "album" => "album",
                "artist" => "artist",
                _ => "song",
            })
            .unwrap_or("song"),
    };
    let l = match data::load(&p) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let artist_names: Vec<String> = p
        .songs
        .list()
        .into_iter()
        .filter(|s| q.track_id == Some(s.id) || s.canonical.as_deref() == Some(uri.as_str()))
        .flat_map(|s| s.artists)
        .collect();
    let artist_refs: Vec<&str> = artist_names.iter().map(String::as_str).collect();
    let tags = tags_for_sources_excluding(&l, &[(kind, uri.as_str())], &artist_refs);
    let credits = dedup_credits(&tags);
    Json(json!({ "tags": tags, "credits": credits })).into_response()
}

/// `GET /v1/tags/suggested/status`
pub(crate) async fn status(State(p): State<Arc<Phone>>) -> Response {
    let l = match data::load(&p) {
        Ok(l) => l,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let cat_on = l.suggested_catalogue_on.unwrap_or(false);
    let songs = merged_songs(&p, &l);
    let total_songs = songs.len() as u64;
    let with_tags = songs.iter().filter(|m| m.has_ok_suggested).count() as u64;
    let cached_ok = l.suggested_cache.values().filter(|c| c.status == "ok").count() as u64;
    let wanted_waiting = l
        .suggested_wanted
        .keys()
        .filter(|u| match l.suggested_cache.get(*u) {
            None => true,
            Some(c) if c.status == "lookup_empty" => {
                !(cat_on && is_musicbrainz_entity_uri(u)) && !song_ids::labelled(&l, u)
            }
            Some(c) => c.status == "pending",
        })
        .count() as u64;
    let now = now_unix();
    Json(json!({
        "enabled": enabled(&l),
        "catalogue_on": cat_on,
        "pinakes_base": effective_pinakes_base(&p, &l),
        "total_songs": total_songs,
        "with_tags": with_tags,
        "waiting": wanted_waiting,
        "cached_ok": cached_ok,
        "waiting_artists": 0,
        "waiting_albums": 0,
        "waiting_wanted": wanted_waiting,
        "cooldown_until": (l.suggested_cooldown_until > now).then_some(l.suggested_cooldown_until),
    }))
    .into_response()
}

#[derive(Deserialize, Default)]
pub(crate) struct ToggleBody {
    enabled: Option<bool>,
    pinakes_base: Option<String>,
}

/// `PUT /v1/tags/suggested/settings { enabled?, pinakes_base? }`
pub(crate) async fn set_enabled(State(p): State<Arc<Phone>>, Json(b): Json<ToggleBody>) -> Response {
    if let Some(ref base) = b.pinakes_base {
        let trimmed = current_pinakes_base(base);
        if !trimmed.is_empty()
            && !url::Url::parse(trimmed)
                .ok()
                .is_some_and(|u| matches!(u.scheme(), "http" | "https") && u.host_str().is_some())
        {
            return err(
                StatusCode::BAD_REQUEST,
                "pinakes_base must be an http:// or https:// URL",
            );
        }
    }
    let mut now_enabled = false;
    if let Err(e) = data::change(&p, |l| {
        if let Some(en) = b.enabled {
            l.suggested_enabled = Some(en);
        }
        if let Some(ref base) = b.pinakes_base {
            let prev_base = effective_pinakes_base(&p, l);
            let trimmed = current_pinakes_base(base);
            let next_base = if trimmed.is_empty() {
                DEFAULT_PINAKES_BASE
            } else {
                trimmed
            };
            l.suggested_pinakes_base = (!trimmed.is_empty()).then(|| trimmed.to_string());
            if next_base != prev_base {
                p.switch_pinakes_base(next_base);
                l.suggested_cooldown_until = 0;
                l.suggested_catalogue_on = None;
                l.suggested_cache.clear();
                l.suggested_source_sig = None;
            }
        }
        now_enabled = enabled(l);
    }) {
        return data::not_kept(e);
    }
    if now_enabled {
        spawn_if_idle(&p);
    }
    status(State(p)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        extract::State as AxumState,
        http::HeaderMap,
        routing::{get, post},
        Router,
    };
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering as AtomicOrdering};
    use std::sync::Mutex;

    /// What a service said about a song: its name and artist only.
    fn named(title: &str, artist: Option<&str>) -> item::SvcTrackMeta {
        item::SvcTrackMeta {
            title: title.into(),
            artist: artist.map(Into::into),
            image: None,
            duration_ms: None,
            album: None,
            album_id: None,
        }
    }

    fn open_test_phone(dir: &tempfile::TempDir) -> Arc<Phone> {
        Phone::open(super::super::Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: None,
            tidal: Default::default(),
        })
        .unwrap()
    }

    #[tokio::test]
    async fn phone_fetches_pinakes_under_its_own_name_and_exposes_suggested_tags() {
        let seen_ua: Arc<Mutex<Vec<String>>> = Default::default();
        let ua1 = seen_ua.clone();
        let ua2 = seen_ua.clone();
        let mock = Router::new()
            .route("/v1/info", get(|| async { Json(json!({ "catalogues": [] })) }))
            .route(
                "/v1/resources/lookup",
                post(
                    move |AxumState(u): AxumState<Arc<Mutex<Vec<String>>>>, headers: HeaderMap| async move {
                        if let Some(v) = headers.get("user-agent").and_then(|h| h.to_str().ok()) {
                            u.lock().unwrap().push(v.to_string());
                        }
                        Json(json!([]))
                    },
                )
                .with_state(ua1),
            )
            .route(
                "/v1/resolve",
                post(
                    move |AxumState(u): AxumState<Arc<Mutex<Vec<String>>>>,
                          headers: HeaderMap,
                          Json(body): Json<serde_json::Value>| async move {
                        if let Some(v) = headers.get("user-agent").and_then(|h| h.to_str().ok()) {
                            u.lock().unwrap().push(v.to_string());
                        }
                        let uri = body["uri"].as_str().unwrap_or("");
                        Json(json!({
                            "id": "res-1",
                            "uri": uri,
                            "status": "ok",
                            "type": "MusicRecording",
                            "labels": ["dub"],
                            "credits": [{
                                "field": "genre",
                                "provider": "musicbrainz",
                                "author": "MusicBrainz contributors",
                                "license": "CC-BY-NC-SA-3.0",
                                "license_url": "https://creativecommons.org/licenses/by-nc-sa/3.0/",
                                "source_url": uri,
                            }],
                            "details": {
                                "facts": {
                                    "genre": "french house; music"
                                }
                            }
                        }))
                    },
                )
                .with_state(ua2),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let phone = open_test_phone(&dir);
        phone.set_pinakes_base(&format!("http://127.0.0.1:{port}"));

        let song_uri = "https://tidal.com/track/42";
        let _ = data::change(&phone, |l| {
            l.suggested_wanted.insert(song_uri.into(), ("track".into(), 100));
        });
        let updated = pass(&phone).await;
        assert_eq!(updated, 1);

        let agents = seen_ua.lock().unwrap().clone();
        assert!(!agents.is_empty());
        let own = pm_sources::lyrics::phone_user_agent();
        assert!(agents.iter().all(|a| *a == own), "{agents:?}");

        let l = data::load(&phone).unwrap();
        let tags = tags_for_sources(&l, &[("song", "https://tidal.com/browse/track/42")]);
        let labels: Vec<&str> = tags.iter().map(|t| t.label.as_str()).collect();
        assert_eq!(labels, vec!["dub", "french-house"]);
        assert_eq!(
            tags[1].credit.as_ref().unwrap().license.as_deref(),
            Some("CC-BY-NC-SA-3.0")
        );
    }

    #[tokio::test]
    async fn phone_chunks_catalogue_lookup_skips_mb_resolve_and_invalidates_on_info_change() {
        let cat_on = Arc::new(AtomicBool::new(false));
        let lookup_batches: Arc<Mutex<Vec<usize>>> = Default::default();
        let resolve_calls = Arc::new(AtomicUsize::new(0));

        let cat_flag = cat_on.clone();
        let cat_lookup = cat_on.clone();
        let batches = lookup_batches.clone();
        let r_calls = resolve_calls.clone();

        let mock = Router::new()
            .route(
                "/v1/info",
                get(move || {
                    let on = cat_flag.load(AtomicOrdering::SeqCst);
                    async move {
                        Json(json!({
                            "catalogues": [{ "name": "musicbrainz", "enabled": on }]
                        }))
                    }
                }),
            )
            .route(
                "/v1/resources/lookup",
                post(move |Json(body): Json<serde_json::Value>| {
                    let batches = batches.clone();
                    let on = cat_lookup.clone();
                    async move {
                        let uris = body["uris"].as_array().cloned().unwrap_or_default();
                        batches.lock().unwrap().push(uris.len());
                        if on.load(AtomicOrdering::SeqCst) {
                            let cards: Vec<_> = uris
                                .iter()
                                .filter_map(|u| u.as_str())
                                .map(|u| {
                                    json!({
                                        "id": format!("mb:{u}"),
                                        "uri": u,
                                        "status": "ok",
                                        "type": "MusicRecording",
                                        "labels": ["dub-techno"],
                                        "credits": []
                                    })
                                })
                                .collect();
                            Json(json!(cards))
                        } else {
                            Json(json!([]))
                        }
                    }
                }),
            )
            .route(
                "/v1/resolve",
                post(move |Json(_body): Json<serde_json::Value>| {
                    r_calls.fetch_add(1, AtomicOrdering::SeqCst);
                    async { (StatusCode::NOT_FOUND, "missing") }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let phone = open_test_phone(&dir);
        phone.set_pinakes_base(&format!("http://127.0.0.1:{port}"));

        // 10 MusicBrainz recordings: with catalogue OFF, resolve answers 404 (`none`)
        let _ = data::change(&phone, |l| {
            for i in 0..10 {
                let mbid = format!("00000000-0000-4000-8000-{i:012}");
                l.suggested_wanted.insert(
                    format!("https://musicbrainz.org/recording/{mbid}"),
                    ("track".into(), 100 + i as i64),
                );
            }
        });
        let _ = pass(&phone).await;
        assert!(
            lookup_batches
                .lock()
                .unwrap()
                .iter()
                .all(|n| *n <= CATALOGUE_LOOKUP_CHUNK),
            "expected chunks <= 8: {:?}",
            *lookup_batches.lock().unwrap()
        );
        assert!(resolve_calls.load(AtomicOrdering::SeqCst) > 0);

        // Flip /v1/info catalogue ON: invalidated `none` entries must re-lookup in <=8 chunks
        // and NEVER hit `/v1/resolve` for MusicBrainz entities.
        let prev_resolves = resolve_calls.load(AtomicOrdering::SeqCst);
        lookup_batches.lock().unwrap().clear();
        cat_on.store(true, AtomicOrdering::SeqCst);

        let updated = pass(&phone).await;
        assert_eq!(updated, 10);
        assert_eq!(resolve_calls.load(AtomicOrdering::SeqCst), prev_resolves);
        assert_eq!(*lookup_batches.lock().unwrap(), vec![8, 2]);
    }

    #[tokio::test]
    async fn phone_preserves_ok_tags_on_pending_and_sets_cooldown_on_503() {
        let resolve_hits = Arc::new(AtomicUsize::new(0));
        let r_hits = resolve_hits.clone();
        let mock = Router::new()
            .route("/v1/info", get(|| async { Json(json!({ "catalogues": [] })) }))
            .route("/v1/resources/lookup", post(|| async { Json(json!([])) }))
            .route(
                "/v1/resolve",
                post(move || {
                    let r_hits = r_hits.clone();
                    async move {
                        r_hits.fetch_add(1, AtomicOrdering::SeqCst);
                        (StatusCode::SERVICE_UNAVAILABLE, [("retry-after", "300")], "busy")
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let phone = open_test_phone(&dir);
        phone.set_pinakes_base(&format!("http://127.0.0.1:{port}"));

        let song = "https://tidal.com/track/99";
        let _ = data::change(&phone, |l| {
            upsert_local_entry(
                l,
                data::StoredSuggested {
                    uri: song.into(),
                    kind: "track".into(),
                    labels: vec!["ambient".into()],
                    status: "ok".into(),
                    fetched_at: 10,
                    next_retry_at: 20,
                    ..Default::default()
                },
            );
            // Empty 202 pending and error must NOT erase previously cached `"ok"` labels.
            upsert_local_entry(
                l,
                data::StoredSuggested {
                    uri: song.into(),
                    kind: "track".into(),
                    status: "pending".into(),
                    fetched_at: 30,
                    next_retry_at: 150,
                    ..Default::default()
                },
            );
            upsert_local_entry(
                l,
                data::StoredSuggested {
                    uri: song.into(),
                    kind: "track".into(),
                    status: "error".into(),
                    fetched_at: 35,
                    next_retry_at: 3635,
                    ..Default::default()
                },
            );
            // Also seed a non-MB wanted song due for resolve to trigger 503 cooldown,
            // plus an unallowlisted URL that must be dropped.
            l.suggested_wanted
                .insert("https://open.qobuz.com/track/55".into(), ("track".into(), 1));
            l.suggested_wanted.insert(
                "https://user:secret@open.spotify.com/track/1".into(),
                ("track".into(), 2),
            );
        });

        let l_before = data::load(&phone).unwrap();
        assert_eq!(l_before.suggested_cache[song].status, "ok");
        assert_eq!(l_before.suggested_cache[song].labels, vec!["ambient"]);

        let _ = pass(&phone).await;
        let l_after = data::load(&phone).unwrap();
        assert!(l_after.suggested_cooldown_until > now_unix());
        // A second pass while cooldown holds must make zero Pinakes `/v1/resolve` requests!
        let before_cd_hits = resolve_hits.load(AtomicOrdering::SeqCst);
        let _ = pass(&phone).await;
        assert_eq!(resolve_hits.load(AtomicOrdering::SeqCst), before_cd_hits);
    }

    #[tokio::test]
    async fn phone_switches_pinakes_base_cleanly_and_filters_artist_and_sync() {
        let dir = tempfile::tempdir().unwrap();
        let phone = open_test_phone(&dir);
        let song = "https://tidal.com/track/77";
        let _ = data::change(&phone, |l| {
            upsert_local_entry(
                l,
                data::StoredSuggested {
                    uri: song.into(),
                    kind: "track".into(),
                    artist_names: vec!["Therapy?".into()],
                    labels: vec!["alt-rock".into(), "therapy".into(), "rapy".into()],
                    status: "ok".into(),
                    fetched_at: 10,
                    next_retry_at: 9_999_999_999,
                    ..Default::default()
                },
            );
        });
        let l = data::load(&phone).unwrap();
        let tags = tags_for_sources(&l, &[("song", song)]);
        let labels: Vec<&str> = tags.iter().map(|t| t.label.as_str()).collect();
        assert_eq!(labels, vec!["alt-rock", "rapy"]);

        // Switching Pinakes base via set_enabled clears cache + cooldown
        let _ = data::change(&phone, |l| l.suggested_cooldown_until = now_unix() + 500);
        let r = set_enabled(
            State(phone.clone()),
            Json(ToggleBody {
                enabled: Some(false),
                pinakes_base: Some("http://127.0.0.1:9999".into()),
            }),
        )
        .await;
        assert_eq!(r.status(), StatusCode::OK);
        let l_after = data::load(&phone).unwrap();
        assert!(l_after.suggested_cache.is_empty());
        assert_eq!(l_after.suggested_cooldown_until, 0);
    }

    #[tokio::test]
    #[allow(deprecated)]
    async fn phone_stand_in_homeserver_never_receives_suggested_tags_or_suggested_smart() {
        use axum::body::Body;
        use axum::extract::Request;
        use axum::http::Method;
        use axum::response::IntoResponse;
        use pm_pubky::homeserver::{NodeHomeserver, PHONE_CAPABILITIES, PREFS_PATH};
        use pubky::pkarr::dns::rdata::SVCB;
        use pubky::pkarr::{Cache, InMemoryCache, SignedPacket};
        use pubky::{Keypair, Pubky, PubkyHttpClient};
        use std::num::NonZeroUsize;

        #[derive(Clone)]
        struct Recorded {
            method: Method,
            path: String,
            body: Vec<u8>,
        }
        struct RecordingHs {
            owner: String,
            session: Vec<u8>,
            files: Mutex<HashMap<String, Vec<u8>>>,
            writes: Mutex<Vec<Recorded>>,
        }

        async fn hs_handler(AxumState(hs): AxumState<Arc<RecordingHs>>, req: Request<Body>) -> Response {
            let path = req.uri().path().to_string();
            let query = req.uri().query().unwrap_or("").to_string();
            if path == "/info" {
                return Json(json!({"features": []})).into_response();
            }
            let expected = format!("{}=phone-hs-cookie", hs.owner);
            if req.headers().get("cookie").and_then(|h| h.to_str().ok()) != Some(&expected) {
                return StatusCode::UNAUTHORIZED.into_response();
            }
            if path == "/session" {
                return hs.session.clone().into_response();
            }
            let method = req.method().clone();
            match method {
                Method::GET => {
                    if query.contains("limit=") || path.ends_with('/') {
                        let files = hs.files.lock().unwrap();
                        let mut keys: Vec<String> = files
                            .keys()
                            .filter(|k| k.starts_with(&path))
                            .map(|k| format!("pubky://{}{k}", hs.owner))
                            .collect();
                        keys.sort();
                        return keys.join("\n").into_response();
                    }
                    if let Some(bytes) = hs.files.lock().unwrap().get(&path).cloned() {
                        return bytes.into_response();
                    }
                    StatusCode::NOT_FOUND.into_response()
                }
                Method::PUT | Method::POST => {
                    let body = axum::body::to_bytes(req.into_body(), usize::MAX)
                        .await
                        .unwrap()
                        .to_vec();
                    hs.files.lock().unwrap().insert(path.clone(), body.clone());
                    hs.writes.lock().unwrap().push(Recorded { method, path, body });
                    StatusCode::CREATED.into_response()
                }
                Method::DELETE => {
                    hs.files.lock().unwrap().remove(&path);
                    hs.writes.lock().unwrap().push(Recorded {
                        method,
                        path,
                        body: Vec::new(),
                    });
                    StatusCode::NO_CONTENT.into_response()
                }
                _ => StatusCode::METHOD_NOT_ALLOWED.into_response(),
            }
        }

        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let owner = Keypair::random();
        let hs_key = Keypair::random();
        let hs = Arc::new(RecordingHs {
            owner: owner.public_key().z32(),
            session: pubky::CookieSessionRecord::new(
                &owner.public_key(),
                PHONE_CAPABILITIES.parse().unwrap(),
                None,
            )
            .serialize(),
            files: Default::default(),
            writes: Default::default(),
        });
        let cert = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let tls = axum_server::tls_rustls::RustlsConfig::from_pem(
            cert.cert.pem().into_bytes(),
            cert.signing_key.serialize_pem().into_bytes(),
        )
        .await
        .unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = axum_server::Handle::new();
        let handle = server.clone();
        let hs_router = Router::new().fallback(hs_handler).with_state(hs.clone());
        tokio::spawn(async move {
            axum_server::from_tcp_rustls(listener, tls)
                .unwrap()
                .handle(handle)
                .serve(hs_router.into_make_service())
                .await
                .unwrap();
        });
        tokio::time::timeout(Duration::from_secs(5), server.listening())
            .await
            .unwrap()
            .unwrap();

        let cache = Arc::new(InMemoryCache::new(NonZeroUsize::new(2).unwrap()));
        let mut target = SVCB::new(1, "localhost".try_into().unwrap());
        target.set_port(port);
        let hs_packet = SignedPacket::builder()
            .https(".".try_into().unwrap(), target, 3600)
            .sign(&hs_key)
            .unwrap();
        let user_packet = SignedPacket::builder()
            .https(
                "_pubky".try_into().unwrap(),
                SVCB::new(0, hs_key.public_key().z32().as_str().try_into().unwrap()),
                3600,
            )
            .sign(&owner)
            .unwrap();
        cache.put(&hs_packet.public_key().into(), &hs_packet);
        cache.put(&user_packet.public_key().into(), &user_packet);
        let mut builder = PubkyHttpClient::builder();
        builder.pkarr(|b| b.no_default_network().bootstrap(&["127.0.0.1:1"]).cache(cache));
        builder
            .add_root_certificates_pem(cert.cert.pem().as_bytes())
            .unwrap();
        let pubky = Pubky::with_client(builder.build().unwrap());
        let session = pubky
            .restore_session(&format!("{}:phone-hs-cookie", hs.owner))
            .await
            .unwrap();
        let acct = super::super::account::Account::of(
            NodeHomeserver::from_pubky_on(pubky, pm_pubky::Network::Testnet),
            session,
        );

        let pk_mock = Router::new()
            .route("/v1/info", get(|| async { Json(json!({ "catalogues": [] })) }))
            .route("/v1/resources/lookup", post(|| async { Json(json!([])) }))
            .route(
                "/v1/resolve",
                post(|Json(b): Json<serde_json::Value>| async move {
                    Json(json!({
                        "id": "p-res",
                        "uri": b["uri"],
                        "status": "ok",
                        "type": "MusicRecording",
                        "labels": ["dub", "techno"]
                    }))
                }),
            );
        let pk_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let pk_port = pk_l.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(pk_l, pk_mock).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let lib_mbid = "77771111-1111-4111-8111-111111111111";
        let lib_canon = format!("https://musicbrainz.org/recording/{lib_mbid}");
        std::fs::create_dir_all(dir.path().join("music")).unwrap();
        std::fs::write(
            dir.path().join("music/songs.json"),
            serde_json::to_vec(&vec![super::super::songs::Song {
                id: 1,
                file: "0001-phone.flac".into(),
                title: "Phone Song".into(),
                artists: vec!["Phone Act".into()],
                album: Some("Phone LP".into()),
                album_artist: None,
                year: Some(2024),
                track_no: Some(1),
                disc_no: Some(1),
                duration_ms: Some(180_000),
                container: "flac".into(),
                format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                bytes: 1000,
                cover: None,
                canonical: Some(lib_canon.clone()),
            }])
            .unwrap(),
        )
        .unwrap();
        let phone = open_test_phone(&dir);
        phone.set_pinakes_base(&format!("http://127.0.0.1:{pk_port}"));

        // Start real phone HTTP router to test bookmarks, tags, picker, smart collections,
        // search, status, settings, and tapping one suggestion!
        let phone_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let phone_port = phone_l.local_addr().unwrap().port();
        let p_router = super::super::router(phone.clone());
        tokio::spawn(async move { axum::serve(phone_l, p_router).await.unwrap() });
        let req = |method: reqwest::Method, path: &str, body: Option<serde_json::Value>| {
            let mut rb = phone
                .http
                .request(method, format!("http://127.0.0.1:{phone_port}{path}"))
                .bearer_auth(phone.key());
            if let Some(b) = body {
                rb = rb.json(&b);
            }
            rb.send()
        };

        // Bookmark + human-tag a service song, populate suggested tags via Pinakes, open tag lists
        let song_uri = "https://tidal.com/track/42";
        assert!(req(
            reqwest::Method::PUT,
            "/v1/bookmarks",
            Some(json!({ "uri": song_uri })),
        )
        .await
        .unwrap()
        .status()
        .is_success());
        assert!(req(
            reqwest::Method::PUT,
            "/v1/tags",
            Some(json!({ "uri": song_uri, "label": "human-note" })),
        )
        .await
        .unwrap()
        .status()
        .is_success());
        // Wait briefly if background `spawn_if_idle` already picked up the bookmark/tag wake,
        // otherwise drive `pass(&phone)` directly; either way, suggested_cache must hold labels.
        for _ in 0..40 {
            if !phone.suggested_busy.load(AtomicOrdering::SeqCst)
                && data::load(&phone)
                    .ok()
                    .and_then(|l| l.suggested_cache.get(song_uri).map(|c| !c.labels.is_empty()))
                    .unwrap_or(false)
            {
                break;
            }
            if !phone.suggested_busy.load(AtomicOrdering::SeqCst) {
                let _ = pass(&phone).await;
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(data::load(&phone)
            .unwrap()
            .suggested_cache
            .get(song_uri)
            .is_some_and(|c| c.labels == vec!["dub".to_string(), "techno".to_string()]));

        let sugg: serde_json::Value = req(
            reqwest::Method::GET,
            "/v1/tags/suggested?uri=https%3A%2F%2Ftidal.com%2Ftrack%2F42",
            None,
        )
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
        assert_eq!(sugg["tags"].as_array().unwrap().len(), 2, "{sugg}");
        let picker: serde_json::Value = req(
            reqwest::Method::GET,
            "/v1/tags/suggestions?uri=https%3A%2F%2Ftidal.com%2Ftrack%2F42",
            None,
        )
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
        assert_eq!(picker["suggested"].as_array().unwrap().len(), 2, "{picker}");
        assert!(req(reqwest::Method::GET, "/v1/tags", None)
            .await
            .unwrap()
            .status()
            .is_success());

        // Create `"suggested"` smart collection, edit `"me"` -> `"suggested"`, create & delete `"suggested"`
        let sc_del: serde_json::Value = req(
            reqwest::Method::POST,
            "/v1/smart",
            Some(json!({
                "name": "To Delete",
                "reach": "suggested",
                "tags": ["dub"],
                "matches": "all",
                "sort": "title",
                "limit": 10
            })),
        )
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
        assert!(req(
            reqwest::Method::DELETE,
            &format!("/v1/smart/{}", sc_del["id"].as_str().unwrap()),
            None,
        )
        .await
        .unwrap()
        .status()
        .is_success());

        let sc_edit: serde_json::Value = req(
            reqwest::Method::POST,
            "/v1/smart",
            Some(json!({
                "name": "Edited To Suggested",
                "reach": "me",
                "tags": ["dub"],
                "matches": "all",
                "sort": "title",
                "limit": 10
            })),
        )
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
        let sc_edit_id = sc_edit["id"].as_str().unwrap().to_string();
        let reject_to_sugg = req(
            reqwest::Method::PUT,
            &format!("/v1/smart/{sc_edit_id}"),
            Some(json!({
                "name": "Edited To Suggested",
                "reach": "suggested",
                "tags": ["dub"],
                "matches": "all",
                "sort": "title",
                "limit": 10
            })),
        )
        .await
        .unwrap();
        assert_eq!(reject_to_sugg.status(), reqwest::StatusCode::BAD_REQUEST);

        let _ = data::change(&phone, |l| {
            upsert_local_entry(
                l,
                data::StoredSuggested {
                    uri: lib_canon.clone(),
                    kind: "track".into(),
                    mbid: Some(lib_mbid.into()),
                    labels: vec!["dub".into()],
                    status: "ok".into(),
                    fetched_at: 100,
                    next_retry_at: 9_999_999_999,
                    ..Default::default()
                },
            );
            l.smart.insert(
                "local-sug".into(),
                data::StoredSmart {
                    id: "local-sug".into(),
                    name: "Local Suggested".into(),
                    rules: serde_json::from_value(serde_json::json!({
                        "reach": "suggested",
                        "tags": ["dub"],
                    }))
                    .unwrap(),
                    updated_at: 100,
                },
            );
            l.smart.insert(
                "sync-me".into(),
                data::StoredSmart {
                    id: "sync-me".into(),
                    name: "Synced Me".into(),
                    rules: serde_json::from_value(serde_json::json!({
                        "reach": "me",
                        "tags": ["chill"],
                    }))
                    .unwrap(),
                    updated_at: 101,
                },
            );
            l.pending.push(data::Pending::Smart {
                id: Some("sync-me".into()),
                at: 101,
            });
        });

        let _report = data::sync(&phone, &acct).await;

        let writes = hs.writes.lock().unwrap().clone();
        let tag_writes: Vec<String> = writes
            .iter()
            .filter(|w| {
                w.path.starts_with("/pub/social/v1/tags/") || w.path.starts_with("/pub/pubky.app/tags/")
            })
            .map(|w| format!("{} {} ({})", w.method, w.path, String::from_utf8_lossy(&w.body)))
            .collect();
        assert_eq!(
            tag_writes.len(),
            1,
            "only explicit human tag must sync: {tag_writes:?}"
        );
        assert!(
            tag_writes[0].contains("\"label\":\"human-note\""),
            "{tag_writes:?}"
        );
        let prefs_bytes = hs
            .files
            .lock()
            .unwrap()
            .get(PREFS_PATH)
            .cloned()
            .expect("prefs.json should be uploaded");
        let prefs_json: serde_json::Value = serde_json::from_slice(&prefs_bytes).unwrap();
        let prefs_txt = String::from_utf8_lossy(&prefs_bytes);
        let sc = prefs_json["smart_collections"].as_object().unwrap();
        assert!(sc.contains_key("sync-me"));
        assert!(sc.contains_key(&sc_edit_id));
        assert!(
            !sc.contains_key("local-sug")
                && !sc.contains_key(sc_del["id"].as_str().unwrap())
                && !prefs_txt.contains("\"suggested\""),
            "suggested smart collection leaked into prefs.json: {prefs_json}"
        );

        // Switching `"local-sug"` `suggested -> me` is also rejected with 400 and stays local-only.
        let reject_to_me = req(
            reqwest::Method::PUT,
            "/v1/smart/local-sug",
            Some(json!({
                "name": "Local Suggested",
                "reach": "me",
                "tags": ["dub"],
                "matches": "all",
                "sort": "title",
                "limit": 10
            })),
        )
        .await
        .unwrap();
        assert_eq!(reject_to_me.status(), reqwest::StatusCode::BAD_REQUEST);

        let _ = data::sync(&phone, &acct).await;
        let phone_after = data::load(&phone).unwrap();
        assert!(
            phone_after
                .smart
                .get("local-sug")
                .is_some_and(|s| s.rules.reach == "suggested"),
            "suggested collection must remain untouched after rejected reach switch"
        );
        let prefs_bytes2 = hs
            .files
            .lock()
            .unwrap()
            .get(PREFS_PATH)
            .cloned()
            .expect("prefs.json should be updated");
        let prefs_json2: serde_json::Value = serde_json::from_slice(&prefs_bytes2).unwrap();
        let sc2 = prefs_json2["smart_collections"].as_object().unwrap();
        assert!(!sc2.contains_key("local-sug"));
        assert!(
            sc2.get(&sc_edit_id).is_some_and(|v| {
                v["name"] == "Edited To Suggested"
                    && v.get("deleted_at").is_none()
                    && v.get("reach").is_none_or(|r| r == "me")
            }),
            "collection must stay synced as `me` in prefs.json: {prefs_json2}"
        );

        // Tap ONE suggestion (`"dub"`) -> sync -> ONLY `"dub"` hits HS (`"techno"` never does!)
        assert!(req(
            reqwest::Method::PUT,
            "/v1/tags",
            Some(json!({ "uri": song_uri, "label": "dub" })),
        )
        .await
        .unwrap()
        .status()
        .is_success());
        let _ = data::sync(&phone, &acct).await;
        let tag_bodies: Vec<String> = hs
            .writes
            .lock()
            .unwrap()
            .iter()
            .filter(|w| w.path.starts_with("/pub/social/v1/tags/"))
            .map(|w| String::from_utf8_lossy(&w.body).into_owned())
            .collect();
        assert_eq!(tag_bodies.len(), 2, "{tag_bodies:?}");
        assert!(tag_bodies.iter().any(|b| b.contains("\"label\":\"dub\"")));
        assert!(!tag_bodies.iter().any(|b| b.contains("\"label\":\"techno\"")));

        // Suggested-only label `techno` never appears in `/v1/tags`, `/v1/search/tags`, or picker tagger/count fields.
        let phone_tags: serde_json::Value = req(reqwest::Method::GET, "/v1/tags", None)
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(
            !phone_tags["tags"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|t| t["label"] == "techno"),
            "suggested label leaked into phone /v1/tags: {phone_tags}"
        );
        let phone_tag_search: serde_json::Value =
            req(reqwest::Method::GET, "/v1/search/tags?prefix=tech", None)
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
        assert!(
            !phone_tag_search["mine"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|t| t["label"] == "techno")
                && !phone_tag_search["others"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|t| t == "techno"),
            "suggested label leaked into phone /v1/search/tags: {phone_tag_search}"
        );
        let phone_picker: serde_json::Value = req(
            reqwest::Method::GET,
            "/v1/tags/suggestions?uri=https%3A%2F%2Ftidal.com%2Ftrack%2F42",
            None,
        )
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
        assert!(
            !phone_picker["mine"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|t| t["label"] == "techno")
                && !phone_picker["following"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|t| t["label"] == "techno"),
            "suggested label leaked into mine/following picker lists: {phone_picker}"
        );
        let techno_sugg = phone_picker["suggested"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["label"] == "techno")
            .expect("techno present in suggested picker list");
        assert_eq!(
            techno_sugg.get("count").and_then(|v| v.as_u64()).unwrap_or(0),
            0,
            "{phone_picker}"
        );
        assert!(
            techno_sugg
                .get("by")
                .and_then(|v| v.as_array())
                .is_none_or(|a| a.is_empty()),
            "{phone_picker}"
        );

        // Also verify HTTP routes `/v1/tags/suggested/status`, `/v1/item/song/lib-1`,
        // `/v1/search?q=%23dub`, and `/v1/smart/preview` on `phone::router` both ON and OFF.
        let status_on: serde_json::Value = req(reqwest::Method::GET, "/v1/tags/suggested/status", None)
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(status_on["enabled"], true);
        let item_on: serde_json::Value = req(reqwest::Method::GET, "/v1/item/song/lib-1", None)
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(
            item_on["suggested_tags"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["label"] == "dub"),
            "phone /v1/item/song/lib-1 should carry suggested tags: {item_on}"
        );
        let search_txt = req(reqwest::Method::GET, "/v1/search?q=%23dub", None)
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        let search_hits: Vec<serde_json::Value> = search_txt
            .lines()
            .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
            .flat_map(|v| {
                v["hits"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .cloned()
                    .collect::<Vec<_>>()
            })
            .collect();
        assert!(
            search_hits
                .iter()
                .any(|h| h["id"] == "lib-1" && h["suggested"].as_str().is_some_and(|s| s.contains("#dub"))),
            "phone /v1/search?q=%23dub should return lib-1 suggested hit: {search_txt}"
        );
        let smart_on: serde_json::Value = req(
            reqwest::Method::POST,
            "/v1/smart/preview",
            Some(json!({ "reach": "suggested", "tags": ["dub"] })),
        )
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
        assert!(smart_on["matched"].as_u64().unwrap_or(0) >= 1, "{smart_on}");
        assert!(
            smart_on["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|it| it["suggested"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|x| x == "dub"))
                    && it
                        .get("tags")
                        .and_then(|t| t.as_array())
                        .is_none_or(|a| a.is_empty())),
            "phone /v1/smart/preview must separate suggested from tags: {smart_on}"
        );

        // Verify HTTP switch-off clears suggested routes cleanly on phone HTTP router too
        let st_off: serde_json::Value = req(
            reqwest::Method::PUT,
            "/v1/tags/suggested/settings",
            Some(json!({ "enabled": false })),
        )
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
        assert_eq!(st_off["enabled"], false);
        let sugg_off: serde_json::Value = req(
            reqwest::Method::GET,
            "/v1/tags/suggested?uri=https%3A%2F%2Ftidal.com%2Ftrack%2F42",
            None,
        )
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
        assert!(sugg_off["tags"].as_array().unwrap().is_empty(), "{sugg_off}");
        let item_off: serde_json::Value = req(reqwest::Method::GET, "/v1/item/song/lib-1", None)
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(
            item_off["suggested_tags"].as_array().unwrap().is_empty(),
            "{item_off}"
        );
        let search_off = req(reqwest::Method::GET, "/v1/search?q=%23dub", None)
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        let search_off_sug: Vec<serde_json::Value> = search_off
            .lines()
            .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
            .flat_map(|v| {
                v["hits"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .cloned()
                    .collect::<Vec<_>>()
            })
            .filter(|h| h.get("suggested").is_some_and(|v| !v.is_null()))
            .collect();
        assert!(
            search_off_sug.is_empty(),
            "disabled phone search leaked suggested: {search_off}"
        );
        let smart_off: serde_json::Value = req(
            reqwest::Method::POST,
            "/v1/smart/preview",
            Some(json!({ "reach": "suggested", "tags": ["dub"] })),
        )
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
        assert_eq!(smart_off["matched"], 0, "{smart_off}");

        server.shutdown();
    }

    #[tokio::test]
    async fn phone_reset_pinakes_base_empty_clears_cache_cooldown_and_inflight_write() {
        let hold_hit = Arc::new(tokio::sync::Notify::new());
        let hold_rel = Arc::new(tokio::sync::Notify::new());
        let hh = hold_hit.clone();
        let hr = hold_rel.clone();
        let pk1 = Router::new()
            .route("/v1/info", get(|| async { Json(json!({ "catalogues": [] })) }))
            .route("/v1/resources/lookup", post(|| async { Json(json!([])) }))
            .route(
                "/v1/resolve",
                post(move |Json(b): Json<serde_json::Value>| {
                    let hit = hh.clone();
                    let rel = hr.clone();
                    async move {
                        hit.notify_one();
                        rel.notified().await;
                        Json(json!({
                            "id": "old-ph",
                            "uri": b["uri"],
                            "status": "ok",
                            "type": "MusicRecording",
                            "labels": ["stale-phone"]
                        }))
                    }
                }),
            );
        let l1 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let p1 = l1.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(l1, pk1).await.unwrap() });
        let pk1_url = format!("http://127.0.0.1:{p1}");

        let dir = tempfile::tempdir().unwrap();
        let phone = open_test_phone(&dir);

        // N7: set custom pinakes_base, populate cache & 503 cooldown, then reset via `pinakes_base: ""`
        let r_set = set_enabled(
            State(phone.clone()),
            Json(ToggleBody {
                enabled: Some(true),
                pinakes_base: Some(pk1_url.clone()),
            }),
        )
        .await;
        assert_eq!(r_set.status(), StatusCode::OK);
        let _ = data::change(&phone, |l| {
            upsert_local_entry(
                l,
                data::StoredSuggested {
                    uri: "https://tidal.com/track/42".into(),
                    kind: "track".into(),
                    labels: vec!["dub".into()],
                    status: "ok".into(),
                    fetched_at: 100,
                    next_retry_at: 9_999_999_999,
                    ..Default::default()
                },
            );
            l.suggested_cooldown_until = now_unix() + 3600;
        });

        let r_reset = set_enabled(
            State(phone.clone()),
            Json(ToggleBody {
                enabled: Some(true),
                pinakes_base: Some(String::new()),
            }),
        )
        .await;
        assert_eq!(r_reset.status(), StatusCode::OK);
        let body_bytes = axum::body::to_bytes(r_reset.into_body(), usize::MAX)
            .await
            .unwrap();
        let st_json: serde_json::Value = serde_json::from_slice(&body_bytes).unwrap();
        assert_eq!(st_json["pinakes_base"], DEFAULT_PINAKES_BASE);
        assert!(st_json.get("cooldown_until").is_none() || st_json["cooldown_until"].is_null());
        let l_after = data::load(&phone).unwrap();
        assert!(
            l_after.suggested_cache.is_empty(),
            "pinakes_base='' must clear old cache: {l_after:?}"
        );
        assert_eq!(
            l_after.suggested_cooldown_until, 0,
            "pinakes_base='' must clear old cooldown"
        );

        // Phone address changed while request is held open: stale answer must be dropped
        let _ = set_enabled(
            State(phone.clone()),
            Json(ToggleBody {
                enabled: Some(true),
                pinakes_base: Some(pk1_url.clone()),
            }),
        )
        .await;
        let _ = data::change(&phone, |l| {
            l.suggested_wanted
                .insert("https://tidal.com/track/909".into(), ("track".into(), 100));
        });
        let phone_task = phone.clone();
        let pass_fut = tokio::spawn(async move { pass(&phone_task).await });
        tokio::time::timeout(Duration::from_secs(3), hold_hit.notified())
            .await
            .unwrap();
        let _ = set_enabled(
            State(phone.clone()),
            Json(ToggleBody {
                enabled: Some(true),
                pinakes_base: Some("http://127.0.0.1:9998".into()),
            }),
        )
        .await;
        hold_rel.notify_one();
        let _ = pass_fut.await.unwrap();
        let l_race = data::load(&phone).unwrap();
        assert!(
            l_race.suggested_cache.is_empty(),
            "stale phone resolve after base switch must not be stored: {:?}",
            l_race.suggested_cache
        );

        // Restart Phone with saved custom `pk1_url`, then reset via `pinakes_base: ""` while resolve is held open
        let dir2 = tempfile::tempdir().unwrap();
        let phone_pre = open_test_phone(&dir2);
        let _ = data::change(&phone_pre, |l| {
            l.suggested_enabled = Some(true);
            l.suggested_pinakes_base = Some(pk1_url);
            l.suggested_wanted
                .insert("https://tidal.com/track/910".into(), ("track".into(), 100));
        });
        drop(phone_pre);
        let phone2 = open_test_phone(&dir2);
        let phone2_task = phone2.clone();
        let pass2_fut = tokio::spawn(async move { pass(&phone2_task).await });
        tokio::time::timeout(Duration::from_secs(3), hold_hit.notified())
            .await
            .unwrap();
        let _ = set_enabled(
            State(phone2.clone()),
            Json(ToggleBody {
                enabled: Some(true),
                pinakes_base: Some(String::new()),
            }),
        )
        .await;
        hold_rel.notify_one();
        let _ = pass2_fut.await.unwrap();
        let l_race2 = data::load(&phone2).unwrap();
        assert!(
            l_race2.suggested_cache.is_empty(),
            "stale phone resolve after restart + pinakes_base='' reset must not be stored: {:?}",
            l_race2.suggested_cache
        );
    }

    #[tokio::test]
    #[allow(deprecated)]
    async fn phone_two_devices_suggested_rename_revert_leaves_one_collection() {
        use axum::body::Body;
        use axum::extract::Request;
        use axum::http::Method;
        use axum::response::IntoResponse;
        use pm_pubky::homeserver::{NodeHomeserver, PHONE_CAPABILITIES, PREFS_PATH};
        use pubky::pkarr::dns::rdata::SVCB;
        use pubky::pkarr::{Cache, InMemoryCache, SignedPacket};
        use pubky::{Keypair, Pubky, PubkyHttpClient};
        use std::num::NonZeroUsize;

        struct Hs {
            owner: String,
            session: Vec<u8>,
            files: Mutex<HashMap<String, Vec<u8>>>,
        }
        async fn hs_fn(AxumState(hs): AxumState<Arc<Hs>>, req: Request<Body>) -> Response {
            let path = req.uri().path().to_string();
            let query = req.uri().query().unwrap_or("").to_string();
            if path == "/info" {
                return Json(json!({"features": []})).into_response();
            }
            let expected = format!("{}=phone-hs-cookie", hs.owner);
            if req.headers().get("cookie").and_then(|h| h.to_str().ok()) != Some(&expected) {
                return StatusCode::UNAUTHORIZED.into_response();
            }
            if path == "/session" {
                return hs.session.clone().into_response();
            }
            match req.method().clone() {
                Method::GET => {
                    if query.contains("limit=") || path.ends_with('/') {
                        let files = hs.files.lock().unwrap();
                        let mut keys: Vec<String> = files
                            .keys()
                            .filter(|k| k.starts_with(&path))
                            .map(|k| format!("pubky://{}{k}", hs.owner))
                            .collect();
                        keys.sort();
                        return keys.join("\n").into_response();
                    }
                    hs.files
                        .lock()
                        .unwrap()
                        .get(&path)
                        .cloned()
                        .map(|b| b.into_response())
                        .unwrap_or_else(|| StatusCode::NOT_FOUND.into_response())
                }
                Method::PUT | Method::POST => {
                    let body = axum::body::to_bytes(req.into_body(), usize::MAX)
                        .await
                        .unwrap()
                        .to_vec();
                    hs.files.lock().unwrap().insert(path, body);
                    StatusCode::CREATED.into_response()
                }
                Method::DELETE => {
                    hs.files.lock().unwrap().remove(&path);
                    StatusCode::NO_CONTENT.into_response()
                }
                _ => StatusCode::METHOD_NOT_ALLOWED.into_response(),
            }
        }

        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let owner = Keypair::random();
        let hs_key = Keypair::random();
        let hs = Arc::new(Hs {
            owner: owner.public_key().z32(),
            session: pubky::CookieSessionRecord::new(
                &owner.public_key(),
                PHONE_CAPABILITIES.parse().unwrap(),
                None,
            )
            .serialize(),
            files: Default::default(),
        });
        let cert = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let tls = axum_server::tls_rustls::RustlsConfig::from_pem(
            cert.cert.pem().into_bytes(),
            cert.signing_key.serialize_pem().into_bytes(),
        )
        .await
        .unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = axum_server::Handle::new();
        let handle = server.clone();
        let hs_srv = hs.clone();
        tokio::spawn(async move {
            axum_server::from_tcp_rustls(listener, tls)
                .unwrap()
                .handle(handle)
                .serve(
                    Router::new()
                        .fallback(hs_fn)
                        .with_state(hs_srv)
                        .into_make_service(),
                )
                .await
                .unwrap();
        });
        tokio::time::timeout(Duration::from_secs(5), server.listening())
            .await
            .unwrap()
            .unwrap();

        let cache = Arc::new(InMemoryCache::new(NonZeroUsize::new(2).unwrap()));
        let mut target = SVCB::new(1, "localhost".try_into().unwrap());
        target.set_port(port);
        let hs_packet = SignedPacket::builder()
            .https(".".try_into().unwrap(), target, 3600)
            .sign(&hs_key)
            .unwrap();
        let user_packet = SignedPacket::builder()
            .https(
                "_pubky".try_into().unwrap(),
                SVCB::new(0, hs_key.public_key().z32().as_str().try_into().unwrap()),
                3600,
            )
            .sign(&owner)
            .unwrap();
        cache.put(&hs_packet.public_key().into(), &hs_packet);
        cache.put(&user_packet.public_key().into(), &user_packet);
        let mut builder = PubkyHttpClient::builder();
        builder.pkarr(|b| b.no_default_network().bootstrap(&["127.0.0.1:1"]).cache(cache));
        builder
            .add_root_certificates_pem(cert.cert.pem().as_bytes())
            .unwrap();
        let pubky = Pubky::with_client(builder.build().unwrap());
        let session = pubky
            .restore_session(&format!("{}:phone-hs-cookie", hs.owner))
            .await
            .unwrap();
        let acct = super::super::account::Account::of(
            NodeHomeserver::from_pubky_on(pubky, pm_pubky::Network::Testnet),
            session,
        );

        let dir_a = tempfile::tempdir().unwrap();
        let dir_b = tempfile::tempdir().unwrap();
        let phone_a = open_test_phone(&dir_a);
        let phone_b = open_test_phone(&dir_b);
        let id1 = "0000000000001";

        // Step 1: Both phones hold synced `"me"` collection ID1
        let _ = data::change(&phone_a, |l| {
            l.smart.insert(
                id1.into(),
                data::StoredSmart {
                    id: id1.into(),
                    name: "Original".into(),
                    rules: serde_json::from_value(json!({ "reach": "me", "tags": ["dub"] })).unwrap(),
                    updated_at: 100,
                },
            );
            l.pending.push(data::Pending::Smart {
                id: Some(id1.into()),
                at: 100,
            });
        });
        let _ = data::sync(&phone_a, &acct).await;
        let _ = data::sync(&phone_b, &acct).await;
        assert!(data::load(&phone_b).unwrap().smart.contains_key(id1));

        // Step 2: Phone A tries to switch ID1 `me -> suggested`; rejected with 400 and keeps ID1 untouched.
        let r_a1 = super::super::smart::update(
            State(phone_a.clone()),
            axum::extract::Path(id1.into()),
            Json(
                serde_json::from_value(json!({
                    "name": "Original",
                    "reach": "suggested",
                    "tags": ["dub"],
                    "matches": "all",
                    "sort": "title",
                    "limit": 10
                }))
                .unwrap(),
            ),
        )
        .await;
        assert_eq!(r_a1.status(), StatusCode::BAD_REQUEST);
        assert_eq!(data::load(&phone_a).unwrap().smart[id1].rules.reach, "me");

        // Step 3: Phone A creates a local `"suggested"` collection and tries to switch it to `"me"`;
        // also rejected with 400, leaving `"suggested"` on Phone A only and never syncing to HS.
        let r_create = super::super::smart::create(
            State(phone_a.clone()),
            Json(
                serde_json::from_value(json!({
                    "name": "Device Picks",
                    "reach": "suggested",
                    "tags": ["dub"],
                    "matches": "all",
                    "sort": "title",
                    "limit": 10
                }))
                .unwrap(),
            ),
        )
        .await;
        assert_eq!(r_create.status(), StatusCode::CREATED);
        let c_bytes = axum::body::to_bytes(r_create.into_body(), usize::MAX)
            .await
            .unwrap();
        let c_json: serde_json::Value = serde_json::from_slice(&c_bytes).unwrap();
        let sugg_id = c_json["id"].as_str().unwrap().to_string();
        let r_a2 = super::super::smart::update(
            State(phone_a.clone()),
            axum::extract::Path(sugg_id.clone()),
            Json(
                serde_json::from_value(json!({
                    "name": "Device Picks",
                    "reach": "me",
                    "tags": ["dub"],
                    "matches": "all",
                    "sort": "title",
                    "limit": 10
                }))
                .unwrap(),
            ),
        )
        .await;
        assert_eq!(r_a2.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            data::load(&phone_a).unwrap().smart[&sugg_id].rules.reach,
            "suggested"
        );

        // Step 4: Phone B renames ID1 and syncs; Phone A syncs -> both agree on ID1, and
        // Phone A's `"suggested"` collection stays local-only and off the homeserver.
        tokio::time::sleep(Duration::from_millis(2)).await;
        let r_b = super::super::smart::update(
            State(phone_b.clone()),
            axum::extract::Path(id1.into()),
            Json(
                serde_json::from_value(json!({
                    "name": "Renamed On B",
                    "reach": "me",
                    "tags": ["dub"],
                    "matches": "all",
                    "sort": "title",
                    "limit": 10
                }))
                .unwrap(),
            ),
        )
        .await;
        assert_eq!(r_b.status(), StatusCode::OK);
        let _ = data::sync(&phone_b, &acct).await;
        let _ = data::sync(&phone_a, &acct).await;

        let la = data::load(&phone_a).unwrap();
        let lb = data::load(&phone_b).unwrap();
        assert_eq!(
            la.smart.len(),
            2,
            "Phone A must keep ID1 + local suggested: {:?}",
            la.smart
        );
        assert_eq!(lb.smart.len(), 1, "Phone B must only see ID1: {:?}", lb.smart);
        assert_eq!(la.smart[id1].name, "Renamed On B");
        assert!(la.smart.contains_key(&sugg_id));
        let prefs: serde_json::Value =
            serde_json::from_slice(hs.files.lock().unwrap().get(PREFS_PATH).unwrap()).unwrap();
        let live_remote: Vec<_> = prefs["smart_collections"]
            .as_object()
            .unwrap()
            .values()
            .filter(|v| v.get("deleted_at").is_none())
            .collect();
        assert_eq!(
            live_remote.len(),
            1,
            "homeserver must only hold synced ID1: {prefs}"
        );
        server.shutdown();
    }

    #[tokio::test]
    async fn phone_dedups_local_and_service_song_in_status_search_and_smart() {
        let dir = tempfile::tempdir().unwrap();
        let rec_mbid = "77771111-1111-4111-8111-111111111111";
        let local_canon = format!("https://musicbrainz.org/recording/{rec_mbid}");
        let service_uri = "https://tidal.com/track/42";
        std::fs::create_dir_all(dir.path().join("music")).unwrap();
        std::fs::write(
            dir.path().join("music/songs.json"),
            serde_json::to_vec(&vec![super::super::songs::Song {
                id: 1,
                file: "0001-dedup.flac".into(),
                title: "Same Track".into(),
                artists: vec!["Act".into()],
                album: Some("LP".into()),
                album_artist: None,
                year: Some(2024),
                track_no: Some(1),
                disc_no: Some(1),
                duration_ms: Some(180_000),
                container: "flac".into(),
                format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                bytes: 1000,
                cover: None,
                canonical: Some(local_canon.clone()),
            }])
            .unwrap(),
        )
        .unwrap();
        let phone = open_test_phone(&dir);
        let _ = data::change(&phone, |l| {
            l.suggested_wanted
                .insert(service_uri.into(), ("track".into(), 100));
            l.suggested_wanted
                .insert("https://open.spotify.com/track/99".into(), ("track".into(), 90));
            upsert_local_entry(
                l,
                data::StoredSuggested {
                    uri: local_canon.clone(),
                    kind: "track".into(),
                    mbid: Some(rec_mbid.into()),
                    labels: vec!["dub".into()],
                    status: "ok".into(),
                    fetched_at: 100,
                    next_retry_at: 9_999_999_999,
                    ..Default::default()
                },
            );
            upsert_local_entry(
                l,
                data::StoredSuggested {
                    uri: service_uri.into(),
                    kind: "track".into(),
                    mbid: Some(rec_mbid.into()),
                    labels: vec!["dub".into()],
                    status: "ok".into(),
                    fetched_at: 100,
                    next_retry_at: 9_999_999_999,
                    ..Default::default()
                },
            );
            upsert_local_entry(
                l,
                data::StoredSuggested {
                    uri: "https://open.spotify.com/track/99".into(),
                    kind: "track".into(),
                    mbid: Some(rec_mbid.into()),
                    labels: vec!["dub".into()],
                    status: "ok".into(),
                    fetched_at: 100,
                    next_retry_at: 9_999_999_999,
                    ..Default::default()
                },
            );
        });

        // 1. Status counts: 1 song, 1 with_tags
        let st_resp = status(State(phone.clone())).await;
        let st_bytes = axum::body::to_bytes(st_resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let st_json: serde_json::Value = serde_json::from_slice(&st_bytes).unwrap();
        assert_eq!(st_json["total_songs"], 1, "{st_json}");
        assert_eq!(st_json["with_tags"], 1, "{st_json}");

        // 2. `#dub` search: 1 hit (the local `lib-1` song)
        let app = super::super::router(phone.clone());
        let app_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let app_port = app_listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(app_listener, app).await.unwrap() });
        let client = reqwest::Client::new();
        let base_url = format!("http://127.0.0.1:{app_port}");
        let search_txt = client
            .get(format!("{base_url}/v1/search?q=%23dub"))
            .bearer_auth(phone.key())
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        let hits: Vec<serde_json::Value> = search_txt
            .lines()
            .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
            .flat_map(|v| v["hits"].as_array().cloned().unwrap_or_default())
            .collect();
        assert_eq!(
            hits.len(),
            1,
            "must not duplicate song in #dub search: {search_txt}"
        );
        assert_eq!(hits[0]["id"], "lib-1");

        // 3. Suggested collection preview: 1 item
        let sm_json: serde_json::Value = client
            .post(format!("{base_url}/v1/smart/preview"))
            .bearer_auth(phone.key())
            .json(&json!({ "reach": "suggested", "tags": ["dub"] }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(sm_json["matched"], 1, "{sm_json}");

        // 4. Even when the service URL is human-tagged `#dub`, `#dub` search and Suggested
        // collection still deduplicate it against the local song!
        let _ = data::change(&phone, |l| {
            l.tags.insert(
                "ht1".into(),
                data::StoredTag {
                    uri: service_uri.into(),
                    label: "dub".into(),
                    created_at: 200,
                    synced: false,
                    path: None,
                },
            );
        });
        let search_txt2 = client
            .get(format!("{base_url}/v1/search?q=%23dub"))
            .bearer_auth(phone.key())
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        let hits2: Vec<serde_json::Value> = search_txt2
            .lines()
            .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
            .flat_map(|v| v["hits"].as_array().cloned().unwrap_or_default())
            .collect();
        assert_eq!(
            hits2.len(),
            1,
            "human-tagged service URL must deduplicate against local song: {search_txt2}"
        );
        let sm_json2: serde_json::Value = client
            .post(format!("{base_url}/v1/smart/preview"))
            .bearer_auth(phone.key())
            .json(&json!({ "reach": "suggested", "tags": ["dub"] }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(sm_json2["matched"], 1, "{sm_json2}");
    }

    #[tokio::test]
    async fn phone_s2_s3_preserves_duplicate_files_validates_ids_and_keeps_me_apart() {
        let dir = tempfile::tempdir().unwrap();
        let rec_mbid = "88881111-1111-4111-8111-111111111111";
        let local_canon = format!("https://musicbrainz.org/recording/{rec_mbid}");
        let service_uri = "https://tidal.com/track/42";
        std::fs::create_dir_all(dir.path().join("music")).unwrap();
        std::fs::write(
            dir.path().join("music/songs.json"),
            serde_json::to_vec(&vec![
                super::super::songs::Song {
                    id: 1,
                    file: "0001-copy-a.flac".into(),
                    title: "Dup File A".into(),
                    artists: vec!["Act".into()],
                    album: Some("LP".into()),
                    album_artist: None,
                    year: Some(2024),
                    track_no: Some(1),
                    disc_no: Some(1),
                    duration_ms: Some(180_000),
                    container: "flac".into(),
                    format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                    bytes: 1000,
                    cover: None,
                    canonical: Some(local_canon.clone()),
                },
                super::super::songs::Song {
                    id: 2,
                    file: "0002-copy-b.mp3".into(),
                    title: "Dup File B".into(),
                    artists: vec!["Act".into()],
                    album: Some("LP".into()),
                    album_artist: None,
                    year: Some(2024),
                    track_no: Some(1),
                    disc_no: Some(1),
                    duration_ms: Some(180_000),
                    container: "mp3".into(),
                    format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                    bytes: 500,
                    cover: None,
                    canonical: Some(local_canon.clone()),
                },
            ])
            .unwrap(),
        )
        .unwrap();
        let phone = open_test_phone(&dir);
        let _ = data::change(&phone, |l| {
            // Suggested labels on local MBID + same-MBID TIDAL track
            upsert_local_entry(
                l,
                data::StoredSuggested {
                    uri: local_canon.clone(),
                    kind: "track".into(),
                    mbid: Some(rec_mbid.into()),
                    labels: vec!["dub".into()],
                    status: "ok".into(),
                    fetched_at: 100,
                    next_retry_at: 9_999_999_999,
                    ..Default::default()
                },
            );
            upsert_local_entry(
                l,
                data::StoredSuggested {
                    uri: service_uri.into(),
                    kind: "track".into(),
                    mbid: Some(rec_mbid.into()),
                    labels: vec!["dub".into()],
                    status: "ok".into(),
                    fetched_at: 100,
                    next_retry_at: 9_999_999_999,
                    ..Default::default()
                },
            );
            // Human tag `#dub` on both local canonical URL and service URL
            l.tags.insert(
                "ht-loc".into(),
                data::StoredTag {
                    uri: local_canon.clone(),
                    label: "dub".into(),
                    created_at: 100,
                    synced: false,
                    path: None,
                },
            );
            l.tags.insert(
                "ht-svc".into(),
                data::StoredTag {
                    uri: service_uri.into(),
                    label: "dub".into(),
                    created_at: 100,
                    synced: false,
                    path: None,
                },
            );
            // Invalid IDs (`"NONE"`, `"N/A"`) must NEVER collapse unrelated tracks!
            upsert_local_entry(
                l,
                data::StoredSuggested {
                    uri: "https://tidal.com/track/801".into(),
                    kind: "track".into(),
                    mbid: Some("NONE".into()),
                    isrcs: vec!["N/A".into()],
                    labels: vec!["jazz".into()],
                    status: "ok".into(),
                    fetched_at: 100,
                    next_retry_at: 9_999_999_999,
                    ..Default::default()
                },
            );
            upsert_local_entry(
                l,
                data::StoredSuggested {
                    uri: "https://open.spotify.com/track/802".into(),
                    kind: "track".into(),
                    mbid: Some("NONE".into()),
                    isrcs: vec!["N/A".into()],
                    labels: vec!["jazz".into()],
                    status: "ok".into(),
                    fetched_at: 100,
                    next_retry_at: 9_999_999_999,
                    ..Default::default()
                },
            );
            // Hyphenated lowercase ISRC must join uppercase canonical ISRC link into 1 song
            upsert_local_entry(
                l,
                data::StoredSuggested {
                    uri: "https://tidal.com/track/803".into(),
                    kind: "track".into(),
                    isrcs: vec!["us-abc-12-34567".into()],
                    labels: vec!["ambient".into()],
                    status: "ok".into(),
                    fetched_at: 100,
                    next_retry_at: 9_999_999_999,
                    ..Default::default()
                },
            );
            upsert_local_entry(
                l,
                data::StoredSuggested {
                    uri: "https://musicbrainz.org/isrc/USABC1234567".into(),
                    kind: "track".into(),
                    labels: vec!["ambient".into()],
                    status: "ok".into(),
                    fetched_at: 100,
                    next_retry_at: 9_999_999_999,
                    ..Default::default()
                },
            );
            // Album & artist wanted/bookmarked/cached items must NOT count as songs
            l.bookmarks.insert("https://tidal.com/album/777".into(), 100);
            l.suggested_wanted.insert(
                "https://musicbrainz.org/artist/99991111-1111-4111-8111-111111111111".into(),
                ("artist".into(), 100),
            );
            upsert_local_entry(
                l,
                data::StoredSuggested {
                    uri: "https://musicbrainz.org/artist/99991111-1111-4111-8111-111111111111".into(),
                    kind: "artist".into(),
                    labels: vec!["jazz".into()],
                    status: "ok".into(),
                    fetched_at: 100,
                    next_retry_at: 9_999_999_999,
                    ..Default::default()
                },
            );
        });

        // Named, so that a collection lists them
        for n in [801, 803] {
            let meta = named(&format!("Song {n}"), None);
            item::keep_service_track("tidal", &n.to_string(), meta);
        }
        phone
            .names
            .remember_hint(
                "https://open.spotify.com/track/802",
                Some("Song 802"),
                None,
                None,
                None,
            )
            .await;

        let app = super::super::router(phone.clone());
        let app_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let app_port = app_listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(app_listener, app).await.unwrap() });
        let client = reqwest::Client::new();
        let base_url = format!("http://127.0.0.1:{app_port}");

        // Status: 2 local files + 2 unrelated invalid-ID tracks + 1 ISRC-joined pair = 5 songs, all 5 with tags!
        let st_json: serde_json::Value = client
            .get(format!("{base_url}/v1/tags/suggested/status"))
            .bearer_auth(phone.key())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(st_json["total_songs"], 5, "{st_json}");
        assert_eq!(st_json["with_tags"], 5, "{st_json}");

        // Two local files stay 2 hits in `#dub` search and 2 items in Suggested collection
        let search_txt = client
            .get(format!("{base_url}/v1/search?q=%23dub"))
            .bearer_auth(phone.key())
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        let hits: Vec<serde_json::Value> = search_txt
            .lines()
            .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
            .flat_map(|v| v["hits"].as_array().cloned().unwrap_or_default())
            .collect();
        assert_eq!(hits.len(), 2, "two local files must stay two hits: {search_txt}");

        let sugg_dub: serde_json::Value = client
            .post(format!("{base_url}/v1/smart/preview"))
            .bearer_auth(phone.key())
            .json(&json!({ "reach": "suggested", "tags": ["dub"] }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(sugg_dub["matched"], 2, "{sugg_dub}");

        // `"me"` collection keeps local song and service link apart (`main` behavior)
        let me_dub: serde_json::Value = client
            .post(format!("{base_url}/v1/smart/preview"))
            .bearer_auth(phone.key())
            .json(&json!({ "reach": "me", "tags": ["dub"] }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            me_dub["items"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|it| it["uri"] == service_uri)
                .count(),
            1,
            "`me` collection must keep service link separate from local song: {me_dub}"
        );

        // `#jazz` -> 2 distinct tracks (invalid NONE/N/A must NOT merge; artist must NOT leak)
        let jazz_sugg: serde_json::Value = client
            .post(format!("{base_url}/v1/smart/preview"))
            .bearer_auth(phone.key())
            .json(&json!({ "reach": "suggested", "tags": ["jazz"] }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(jazz_sugg["matched"], 2, "{jazz_sugg}");

        // `#ambient` -> hyphenated & uppercase ISRC join into 1 song
        let amb_sugg: serde_json::Value = client
            .post(format!("{base_url}/v1/smart/preview"))
            .bearer_auth(phone.key())
            .json(&json!({ "reach": "suggested", "tags": ["ambient"] }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(amb_sugg["matched"], 1, "{amb_sugg}");
    }

    #[test]
    fn phone_s4_lookup_empty_transitions_pending_and_error_and_ok_keeps_tags() {
        let dir = tempfile::tempdir().unwrap();
        let phone = open_test_phone(&dir);
        let now = 1_000_000i64;
        let _ = data::change(&phone, |l| {
            upsert_local_entry(
                l,
                data::StoredSuggested {
                    uri: "https://tidal.com/track/101".into(),
                    kind: "track".into(),
                    status: "pending".into(),
                    fetched_at: now - 10,
                    next_retry_at: now + PENDING_RETRY_SECS - 10,
                    ..Default::default()
                },
            );
            upsert_local_entry(
                l,
                data::StoredSuggested {
                    uri: "https://tidal.com/track/101".into(),
                    kind: "track".into(),
                    status: "lookup_empty".into(),
                    fetched_at: now,
                    next_retry_at: now + NONE_RETRY_SECS,
                    ..Default::default()
                },
            );
            upsert_local_entry(
                l,
                data::StoredSuggested {
                    uri: "https://tidal.com/track/102".into(),
                    kind: "track".into(),
                    status: "error".into(),
                    fetched_at: now - 10,
                    next_retry_at: now + ERROR_RETRY_SECS - 10,
                    ..Default::default()
                },
            );
            upsert_local_entry(
                l,
                data::StoredSuggested {
                    uri: "https://tidal.com/track/102".into(),
                    kind: "track".into(),
                    status: "lookup_empty".into(),
                    fetched_at: now,
                    next_retry_at: now + NONE_RETRY_SECS,
                    ..Default::default()
                },
            );
        });
        let l = data::load(&phone).unwrap();
        let p_row = &l.suggested_cache["https://tidal.com/track/101"];
        assert_eq!(p_row.status, "lookup_empty");
        assert_eq!(p_row.next_retry_at, now + NONE_RETRY_SECS);
        let e_row = &l.suggested_cache["https://tidal.com/track/102"];
        assert_eq!(e_row.status, "lookup_empty");
        assert_eq!(e_row.next_retry_at, now + NONE_RETRY_SECS);

        // An `ok` row keeps its tags on anything that isn't a new answer with tags (even `none` / `error` / `pending` / `lookup_empty`)
        let _ = data::change(&phone, |l| {
            upsert_local_entry(
                l,
                data::StoredSuggested {
                    uri: "https://tidal.com/track/103".into(),
                    kind: "track".into(),
                    labels: vec!["dub".into()],
                    status: "ok".into(),
                    fetched_at: now - 10,
                    next_retry_at: now - 1,
                    ..Default::default()
                },
            );
            upsert_local_entry(
                l,
                data::StoredSuggested {
                    uri: "https://tidal.com/track/103".into(),
                    kind: "track".into(),
                    status: "none".into(),
                    fetched_at: now,
                    next_retry_at: now + NONE_RETRY_SECS,
                    ..Default::default()
                },
            );
        });
        let ok_row = &data::load(&phone).unwrap().suggested_cache["https://tidal.com/track/103"];
        assert_eq!(ok_row.status, "ok");
        assert_eq!(ok_row.labels, vec!["dub".to_string()]);
        assert_eq!(ok_row.next_retry_at, now + NONE_RETRY_SECS);
    }

    #[tokio::test]
    async fn phone_x1_user_tagged_link_ranks_ahead_of_suggested_local_files_at_limit() {
        let dir = tempfile::tempdir().unwrap();
        let now = 1_000_000i64;
        std::fs::create_dir_all(dir.path().join("music")).unwrap();
        let songs: Vec<super::super::songs::Song> = (1..=20)
            .map(|i| super::super::songs::Song {
                id: i,
                file: format!("{i:04}-song.flac"),
                title: format!("Suggested File {i}"),
                artists: vec![format!("Artist {i}")],
                album: Some("Local".into()),
                album_artist: None,
                year: Some(2024),
                track_no: Some(i as u32),
                disc_no: Some(1),
                duration_ms: Some(180_000),
                container: "flac".into(),
                format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                bytes: 1000,
                cover: None,
                canonical: Some(format!(
                    "https://musicbrainz.org/recording/60000000-0000-0000-0000-{i:012}"
                )),
            })
            .collect();
        std::fs::write(
            dir.path().join("music/songs.json"),
            serde_json::to_vec(&songs).unwrap(),
        )
        .unwrap();
        let phone = open_test_phone(&dir);

        let user_link = "https://tidal.com/track/888042";
        data::change(&phone, |l| {
            for i in 1..=20 {
                let u = format!("https://musicbrainz.org/recording/60000000-0000-0000-0000-{i:012}");
                upsert_local_entry(
                    l,
                    data::StoredSuggested {
                        uri: u,
                        kind: "track".into(),
                        labels: vec!["dub".into()],
                        status: "ok".into(),
                        fetched_at: now,
                        next_retry_at: now + OK_REFRESH_SECS,
                        ..Default::default()
                    },
                );
            }
            l.tags.insert(
                "t-user-dub".into(),
                data::StoredTag {
                    uri: user_link.into(),
                    label: "dub".into(),
                    created_at: now,
                    synced: false,
                    path: None,
                },
            );
        })
        .unwrap();

        let app = super::super::router(phone.clone());
        let app_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let app_port = app_listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(app_listener, app).await.unwrap() });
        let base_url = format!("http://127.0.0.1:{app_port}");

        let search_txt = reqwest::Client::new()
            .get(format!("{base_url}/v1/search?q=%23dub"))
            .bearer_auth(phone.key())
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        let hits: Vec<serde_json::Value> = search_txt
            .lines()
            .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
            .flat_map(|v| v["hits"].as_array().cloned().unwrap_or_default())
            .collect();
        assert_eq!(
            hits.len(),
            20,
            "limit=20 fills remaining slots with suggested: {search_txt}"
        );
        assert_eq!(
            hits[0]["page"].as_str(),
            Some(user_link),
            "user-tagged link must come first instead of being pushed out by 20 suggested files: {hits:?}"
        );
        assert_eq!(hits[0]["tagged"].as_str(), Some("#dub"));
    }

    /// A tag search and a suggested collection show a service's song by the name this phone keeps
    /// for it, never by its address.
    #[tokio::test]
    async fn phone_service_songs_found_by_a_tag_have_their_names() {
        let dir = tempfile::tempdir().unwrap();
        let phone = open_test_phone(&dir);
        // (kept by Bookmarks; not known; tagged by the person; opened on its service's page)
        let (known, unknown, mine, opened) = (
            "https://tidal.com/track/888101",
            "https://tidal.com/track/888102",
            "https://tidal.com/track/888103",
            "https://tidal.com/track/888104",
        );
        let meta = named("Opened Song", Some("The Act"));
        item::keep_service_track("tidal", "888104", meta);
        data::change(&phone, |l| {
            for uri in [known, unknown, opened] {
                upsert_local_entry(
                    l,
                    data::StoredSuggested {
                        uri: uri.into(),
                        kind: "track".into(),
                        labels: vec!["dub".into()],
                        status: "ok".into(),
                        fetched_at: 100,
                        next_retry_at: 9_999_999_999,
                        ..Default::default()
                    },
                );
            }
            l.tags.insert(
                "t-mine".into(),
                data::StoredTag {
                    uri: mine.into(),
                    label: "dub".into(),
                    created_at: 100,
                    synced: false,
                    path: None,
                },
            );
        })
        .unwrap();
        let cover = "https://img.example/c.jpg";
        phone
            .names
            .remember_hint(
                known,
                Some("Known Song"),
                Some("The Act".into()),
                Some(cover.into()),
                None,
            )
            .await;

        let app = super::super::router(phone.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let text = reqwest::Client::new()
            .get(format!("{base}/v1/search?q=%23dub"))
            .bearer_auth(phone.key())
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        let hits: Vec<serde_json::Value> = text
            .lines()
            .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
            .flat_map(|v| v["hits"].as_array().cloned().unwrap_or_default())
            .collect();
        let shown: Vec<_> = hits
            .iter()
            .map(|h| {
                (
                    h["page"].as_str().unwrap(),
                    h["title"].as_str().unwrap(),
                    h["subtitle"].as_str(),
                    h["image"].as_str(),
                )
            })
            .collect();
        assert_eq!(
            shown,
            [
                (mine, "Untitled on TIDAL", None, None),
                (known, "Known Song", Some("The Act"), Some(cover)),
                (opened, "Opened Song", Some("The Act"), None),
            ],
            "{unknown} waits for its name"
        );

        let collection: serde_json::Value = reqwest::Client::new()
            .post(format!("{base}/v1/smart/preview"))
            .bearer_auth(phone.key())
            .json(&json!({ "reach": "suggested", "tags": ["dub"], "sort": "title" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let rows: Vec<_> = collection["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| (&r["title"], &r["artist"], &r["image"]))
            .collect();
        assert_eq!(
            rows,
            [
                (&json!("Known Song"), &json!("The Act"), &json!(cover)),
                (&json!("Opened Song"), &json!("The Act"), &json!(null)),
            ],
            "{collection}"
        );
    }
}
