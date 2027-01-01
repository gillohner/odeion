//! Shared per-link song identity cache, non-blocking background ISRC/MusicBrainz lookup, and
//! exact non-chaining identity grouping for `pm-api` (`ADR 0001`, `ADR 0015`).

use crate::state::NodeState;
use pm_library::Library;
use pm_model::{MusicUri, ServiceLinkKind};
use pm_pubky::song_identity::{is_multi_recording, norm_mbid, validated_isrc, SongAddresses, SongKeys};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const LINK_META_PREFIX: &str = "meta.of.link.";
const LINK_ISRC_PREFIX: &str = "isrc.of.link.";
const LINK_MBID_PREFIX: &str = "mbid.of.link.";
const LINK_AMBIG_PREFIX: &str = "id.ambig.link.";
const LINK_NO_ISRC_AT_PREFIX: &str = "id.no_isrc_at.";
const MB_ISRC_RECS_PREFIX: &str = "mb.isrc.recs.";
const MB_REC_ISRCS_PREFIX: &str = "mb.rec.isrcs.";
const MB_ISRC_EMPTY_AT_PREFIX: &str = "id.mb_empty_at.";
const EMPTY_RESULT_TTL_SECS: i64 = 7 * 86_400;
const NEGATIVE_COOLDOWN: Duration = Duration::from_secs(30);
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(4);
const SAVE_WAIT: Duration = Duration::from_millis(1500);
const WAVE_LIMIT: usize = 12;
const CONCURRENCY: usize = 4;

/// Cached presentation facts for a link learned alongside its ISRC/Pinakes fetch.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct CachedLinkMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
}

/// Everything known synchronously in SQLite for a song link.
#[derive(Debug, Clone, Default)]
pub(crate) struct CachedLinkIdentity {
    pub isrc: Option<String>,
    pub mbid: Option<String>,
    pub ambiguous: bool,
    pub no_isrc_checked: bool,
    pub meta: Option<CachedLinkMeta>,
}

fn norm_key(uri: &str) -> String {
    let trimmed = uri.trim();
    if let Ok(mu) = MusicUri::parse(trimmed) {
        return mu.to_url();
    }
    pm_pubky::smart_rules::norm_url(trimmed)
}

/// One key for a song's link however it is written (`qobuz:track:1`, its page with or without
/// `open.`).
pub(crate) fn link_key(uri: &str) -> String {
    norm_key(&pm_sources::pages::page_of_queue_uri(uri.trim()).unwrap_or_else(|| uri.into()))
}

/// What is known by name about a link, without what only names its service ("Open Qobuz") and with
/// its album as a page id.
fn clean_meta(uri: &str, mut m: CachedLinkMeta) -> CachedLinkMeta {
    m.title = m
        .title
        .filter(|t| !t.trim().is_empty() && !crate::discover::only_the_site(uri, Some(t)));
    m.album_id = m.album_id.map(|a| {
        if a.contains("://") {
            pm_sources::pages::page_id(&a)
        } else {
            a
        }
    });
    m
}

/// Queue items that came without a name (queued from a page that didn't know it, or kept from
/// before) get the one known here; asks nobody. Every look at a queue comes through here, so an item
/// with its name costs nothing and a link without one a single read.
pub(crate) fn name_queue_items(lib: &Library, items: &mut [pm_zones::QueueItem]) {
    let mut known: HashMap<String, CachedLinkMeta> = HashMap::new();
    for it in items.iter_mut() {
        let title = it.title.as_deref().filter(|t| !t.trim().is_empty());
        if title.is_some_and(|t| !crate::discover::site_title(t)) {
            continue;
        }
        let link = link_key(&it.uri);
        let named = title.is_some_and(|t| !crate::discover::only_the_site(&link, Some(t)));
        if named || parse_service_track(&link).is_none() {
            continue;
        }
        let m = known
            .entry(link)
            .or_insert_with_key(|l| cached_link_meta(lib, l).unwrap_or_default())
            .clone();
        it.title = m.title;
        it.artist = it.artist.take().or(m.artist);
        it.album = it.album.take().or(m.album);
        it.album_id = it.album_id.take().or(m.album_id);
        it.image = it.image.take().or(m.image);
        it.duration_ms = it.duration_ms.or(m.duration_ms);
    }
}

/// Parse a track link for a streaming service (`("tidal", "42")`, `("qobuz", "99")`, ...).
pub(crate) fn parse_service_track(uri: &str) -> Option<(String, String)> {
    let mu = MusicUri::parse(uri.trim()).ok()?;
    let MusicUri::Service(link) = mu else {
        return None;
    };
    if link.kind != ServiceLinkKind::Track {
        return None;
    }
    let id = link.id?;
    if id.is_empty() {
        return None;
    }
    let svc = link.service.label().to_ascii_lowercase();
    Some((svc, id))
}

fn isrc_setting_key(svc: &str, id: &str) -> String {
    format!("isrc.of.{svc}.{id}")
}

fn service_track_url(svc: &str, id: &str) -> Option<String> {
    let url = match svc {
        "tidal" => format!("https://tidal.com/track/{id}"),
        "qobuz" => format!("https://open.qobuz.com/track/{id}"),
        "deezer" => format!("https://www.deezer.com/track/{id}"),
        "spotify" => format!("https://open.spotify.com/track/{id}"),
        "jamendo" => format!("https://www.jamendo.com/track/{id}"),
        _ => return None,
    };
    Some(url)
}

/// Locally cached streaming-service URLs known for `uri` via ISRC or unambiguous MBID mappings.
pub(crate) fn cached_service_urls_for(lib: &Library, uri: &str) -> Vec<String> {
    let trimmed = uri.trim();
    let self_norm = norm_key(trimmed);
    let cached = cached_link_identity(lib, trimmed);
    let parsed = MusicUri::parse(trimmed).ok();
    let mut want_mbid = trimmed
        .strip_prefix("https://musicbrainz.org/recording/")
        .and_then(|m| norm_mbid(m.trim_end_matches('/')))
        .or_else(|| {
            parsed
                .as_ref()
                .and_then(|m| m.mbid().map(|id| id.to_string().to_lowercase()))
        })
        .or_else(|| (!cached.ambiguous).then_some(cached.mbid.clone()).flatten());
    let mut want_isrc = trimmed
        .strip_prefix("https://musicbrainz.org/isrc/")
        .and_then(|i| validated_isrc(i.trim_end_matches('/')))
        .or_else(|| match &parsed {
            Some(MusicUri::Isrc { isrc }) => Some(isrc.to_string()),
            _ => None,
        })
        .or(cached.isrc.clone());
    if want_mbid.is_some()
        && !matches!(parsed, Some(MusicUri::Isrc { .. }))
        && want_isrc
            .as_deref()
            .is_some_and(|i| is_multi_recording_isrc(lib, i))
    {
        want_isrc = None;
    }
    if want_isrc.is_none() {
        if let Some(mbid) = &want_mbid {
            want_isrc = cached_recording_isrcs(lib, mbid)
                .into_iter()
                .find(|isrc| !is_multi_recording_isrc(lib, isrc));
        }
    }
    if want_mbid.is_none() {
        if let Some(isrc) = &want_isrc {
            let recs = cached_isrc_recordings(lib, isrc);
            if recs.len() == 1 && !is_multi_recording(&recs) {
                want_mbid = recs.into_iter().next();
            }
        }
    }
    let mut out = Vec::new();
    let mut push_if_service = |raw: &str| {
        if pm_sources::pages::service_link(raw).is_some() {
            let n = norm_key(raw);
            if n != self_norm && !out.contains(&n) {
                out.push(n);
            }
        }
    };
    if let Some(isrc) = &want_isrc {
        if let Ok(rows) = lib.settings_with_prefix("isrc.of.") {
            for (k, v) in rows {
                if validated_isrc(&v).as_deref() != Some(isrc.as_str()) {
                    continue;
                }
                if let Some(raw_u) = k.strip_prefix(LINK_ISRC_PREFIX) {
                    push_if_service(raw_u);
                } else if let Some(rest) = k.strip_prefix("isrc.of.") {
                    if let Some((svc, id)) = rest.split_once('.') {
                        if let Some(url) = service_track_url(svc, id) {
                            push_if_service(&url);
                        }
                    }
                }
            }
        }
    }
    if let Some(mbid) = &want_mbid {
        if let Ok(rows) = lib.settings_with_prefix(LINK_MBID_PREFIX) {
            for (k, v) in rows {
                if norm_mbid(&v).as_deref() != Some(mbid.as_str()) {
                    continue;
                }
                if let Some(raw_u) = k.strip_prefix(LINK_MBID_PREFIX) {
                    let ambig = lib
                        .get_setting(&format!("{LINK_AMBIG_PREFIX}{raw_u}"))
                        .ok()
                        .flatten()
                        .is_some_and(|flag| flag == "1");
                    if !ambig {
                        push_if_service(raw_u);
                    }
                }
            }
        }
    }
    out.sort();
    out
}

/// What is known by name about a link, in one read.
pub(crate) fn cached_link_meta(lib: &Library, uri: &str) -> Option<CachedLinkMeta> {
    let n = norm_key(uri);
    let v = lib
        .get_setting(&format!("{LINK_META_PREFIX}{n}"))
        .ok()
        .flatten()?;
    let m = serde_json::from_str::<CachedLinkMeta>(&v).ok()?;
    Some(clean_meta(&n, m))
}

/// What this node has saved that tells songs with one ISRC apart, and which songs the tagged links
/// of services are. Read once for a request that asks about many songs: it goes through all of it.
#[derive(Default)]
pub(crate) struct SavedSongs {
    /// The recordings each ISRC can name: by the recordings' own lists, and by the links that have it
    recordings: HashMap<String, Vec<String>>,
    /// ISRCs of a link that stands for several recordings
    several: HashSet<String>,
    tagged: Vec<(String, CachedLinkIdentity)>,
}

impl SavedSongs {
    /// `tagged`: the addresses that have tags.
    pub(crate) fn read<'a>(lib: &Library, tagged: impl IntoIterator<Item = &'a str>) -> Self {
        let under = |prefix: &str| -> Vec<(String, String)> {
            let rows = lib.settings_with_prefix(prefix).unwrap_or_default();
            rows.into_iter()
                .filter_map(|(k, v)| Some((k.strip_prefix(prefix)?.to_string(), v)))
                .collect()
        };
        let mut a = Self::default();
        for (mbid, list) in under(MB_REC_ISRCS_PREFIX) {
            for isrc in serde_json::from_str::<Vec<String>>(&list).unwrap_or_default() {
                a.recordings.entry(isrc).or_default().push(mbid.clone());
            }
        }
        let of_link: HashMap<String, String> = under(LINK_MBID_PREFIX).into_iter().collect();
        let several = under(LINK_AMBIG_PREFIX).into_iter().filter(|(_, v)| v == "1");
        let several: HashSet<String> = several.map(|(link, _)| link).collect();
        for (link, isrc) in under(LINK_ISRC_PREFIX) {
            let Some(isrc) = validated_isrc(&isrc) else {
                continue;
            };
            if several.contains(&link) {
                a.several.insert(isrc);
            } else if let Some(mbid) = of_link.get(&link) {
                a.recordings.entry(isrc).or_default().push(mbid.clone());
            }
        }
        let links: HashSet<&str> = tagged
            .into_iter()
            .filter(|t| parse_service_track(t).is_some())
            .collect();
        a.tagged = links
            .into_iter()
            .map(|t| (t.to_string(), cached_link_identity(lib, t)))
            .collect();
        a
    }

    /// Every address a person's own tags on the song behind `uri` can be kept under (no request).
    pub(crate) fn addresses_of(&self, lib: &Library, uri: &str) -> SongAddresses {
        let parsed = MusicUri::parse(uri.trim()).ok();
        if !is_song(parsed.as_ref()) {
            return SongAddresses::only(uri);
        }
        let keys = keys_for_entry(lib, uri, None, None, None);
        let recording = keys.recording.or_else(|| cached_link_identity(lib, uri).mbid);
        let mut isrcs = keys.isrcs;
        if let Some(MusicUri::Recording { mbid }) = &parsed {
            isrcs.extend(cached_recording_isrcs(lib, &mbid.to_string()));
            // (the ISRC in the files of a library song)
            let songs = lib.tracks_by_mbid(*mbid).unwrap_or_default();
            isrcs.extend(
                songs
                    .iter()
                    .filter_map(|t| t.isrc.as_ref().map(|i| i.to_string())),
            );
        }
        let mut a = SongAddresses::of_song(uri, recording.as_deref(), &isrcs, |i| {
            if self.several.contains(i) {
                return None;
            }
            let mut recs = cached_isrc_recordings(lib, i);
            recs.extend(self.recordings.get(i).into_iter().flatten().cloned());
            Some(recs)
        });
        for (link, known) in self.tagged.iter().filter(|(_, k)| !k.ambiguous) {
            a.add_link(link, known.mbid.as_deref(), known.isrc.as_deref());
        }
        a
    }
}

fn is_song(uri: Option<&MusicUri>) -> bool {
    match uri {
        Some(MusicUri::Recording { .. } | MusicUri::Isrc { .. }) => true,
        Some(MusicUri::Service(l)) => l.kind == ServiceLinkKind::Track,
        _ => false,
    }
}

/// [`SavedSongs::addresses_of`] for one song. `tagged`: the addresses that have tags, so that
/// nothing is looked up when there are no others.
pub(crate) fn addresses_of<'a>(
    lib: &Library,
    uri: &str,
    tagged: impl IntoIterator<Item = &'a str>,
) -> SongAddresses {
    let tagged: HashSet<&str> = tagged.into_iter().filter(|t| *t != uri).collect();
    if tagged.is_empty() || !is_song(MusicUri::parse(uri.trim()).ok().as_ref()) {
        return SongAddresses::only(uri);
    }
    SavedSongs::read(lib, tagged).addresses_of(lib, uri)
}

/// Read all cached identity + presentation facts for `uri` synchronously from SQLite.
pub(crate) fn cached_link_identity(lib: &Library, uri: &str) -> CachedLinkIdentity {
    let n = norm_key(uri);
    let mut isrc = parse_service_track(uri).and_then(|(svc, id)| {
        lib.get_setting(&isrc_setting_key(&svc, &id))
            .ok()
            .flatten()
            .and_then(|v| validated_isrc(&v))
    });
    let parsed_rec = match MusicUri::parse(&n) {
        Ok(MusicUri::Recording { mbid }) => Some(mbid.to_string()),
        _ => None,
    };
    if isrc.is_none() {
        isrc = lib
            .get_setting(&format!("{LINK_ISRC_PREFIX}{n}"))
            .ok()
            .flatten()
            .and_then(|v| validated_isrc(&v));
    }
    if parsed_rec.is_some() && isrc.as_deref().is_some_and(|i| is_multi_recording_isrc(lib, i)) {
        isrc = None;
    }
    if isrc.is_none() {
        if let Some(mbid) = &parsed_rec {
            isrc = cached_recording_isrcs(lib, mbid)
                .into_iter()
                .find(|i| !is_multi_recording_isrc(lib, i));
        }
    }
    let ambiguous = lib
        .get_setting(&format!("{LINK_AMBIG_PREFIX}{n}"))
        .ok()
        .flatten()
        .is_some_and(|v| v == "1");
    let mbid = if ambiguous {
        None
    } else {
        lib.get_setting(&format!("{LINK_MBID_PREFIX}{n}"))
            .ok()
            .flatten()
            .and_then(|v| norm_mbid(&v))
    };
    let no_isrc_checked = isrc.is_none()
        && lib
            .get_setting(&format!("{LINK_NO_ISRC_AT_PREFIX}{n}"))
            .ok()
            .flatten()
            .and_then(|v| v.parse::<i64>().ok())
            .is_some_and(|at| pm_library::db::now_unix().saturating_sub(at) < EMPTY_RESULT_TTL_SECS);
    let meta = cached_link_meta(lib, uri);
    CachedLinkIdentity {
        isrc,
        mbid,
        ambiguous,
        no_isrc_checked,
        meta,
    }
}

pub(crate) fn cached_recording_isrcs(lib: &Library, mbid: &str) -> Vec<String> {
    let Some(norm_m) = norm_mbid(mbid) else {
        return Vec::new();
    };
    lib.get_setting(&format!("{MB_REC_ISRCS_PREFIX}{norm_m}"))
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_str::<Vec<String>>(&v).ok())
        .unwrap_or_default()
}

pub(crate) fn save_recording_isrcs(lib: &Library, mbid: &str, isrcs: &[String]) {
    let Some(norm_m) = norm_mbid(mbid) else {
        return;
    };
    let mut clean = cached_recording_isrcs(lib, &norm_m);
    for raw in isrcs {
        if let Some(i) = validated_isrc(raw) {
            if !clean.contains(&i) {
                clean.push(i);
            }
        }
    }
    if clean.is_empty() {
        return;
    }
    if let Ok(json) = serde_json::to_string(&clean) {
        let _ = lib.set_setting(&format!("{MB_REC_ISRCS_PREFIX}{norm_m}"), &json);
    }
    let rec_url = format!("https://musicbrainz.org/recording/{norm_m}");
    if let Some(first) = clean.iter().find(|i| !is_multi_recording_isrc(lib, i)) {
        let _ = lib.set_setting(&format!("{LINK_ISRC_PREFIX}{rec_url}"), first);
        let _ = lib.set_setting(&format!("{LINK_MBID_PREFIX}{rec_url}"), &norm_m);
    }
}

/// Outcome of resolving a song reference for saving under ADR 0001.
#[derive(Debug, Clone)]
pub(crate) struct ResolvedSaveTarget {
    pub url: String,
    pub pin: Option<pm_pubky::ItemSource>,
}

pub(crate) async fn resolve_save_targets_bounded(
    s: &Arc<NodeState>,
    uris: &[String],
    batch_budget: Duration,
) -> Vec<ResolvedSaveTarget> {
    use futures_util::StreamExt;
    let batch_deadline = Instant::now() + batch_budget;
    let mut unique: Vec<String> = Vec::new();
    let mut index_of: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let mut keys: Vec<String> = Vec::with_capacity(uris.len());
    for raw in uris {
        let t = raw.trim().to_string();
        if !index_of.contains_key(&t) {
            index_of.insert(t.clone(), unique.len());
            unique.push(t.clone());
        }
        keys.push(t);
    }
    let unique_len = unique.len();
    let resolved_unique: Vec<ResolvedSaveTarget> = futures_util::stream::iter(unique)
        .map(|u| {
            let s = s.clone();
            async move {
                let d = (Instant::now() + SAVE_WAIT).min(batch_deadline);
                resolve_save_target_until(&s, &u, d).await
            }
        })
        .buffered(6)
        .collect()
        .await;
    debug_assert_eq!(resolved_unique.len(), unique_len);
    keys.into_iter()
        .map(|k| resolved_unique[index_of[&k]].clone())
        .collect()
}

/// Resolve a link to its ADR 0001 song address (`recording/<mbid>`, else `isrc/<ISRC>`, else
/// normalized link) within a short wait (`SAVE_WAIT`), keeping ISRC beside any saved MBID and
/// returning the picked service track as a collection pin when promoted.
pub(crate) async fn resolve_save_target(s: &Arc<NodeState>, raw: &str) -> ResolvedSaveTarget {
    resolve_save_target_until(s, raw, Instant::now() + SAVE_WAIT).await
}

pub(crate) async fn resolve_save_target_until(
    s: &Arc<NodeState>,
    raw: &str,
    deadline: Instant,
) -> ResolvedSaveTarget {
    let trimmed = raw.trim();
    if trimmed.is_empty() || pm_pubky::schemas::post_uri(trimmed).is_some() {
        return ResolvedSaveTarget {
            url: trimmed.to_string(),
            pin: None,
        };
    }
    let normalized = pm_sources::pages::page_of_queue_uri(trimmed).unwrap_or_else(|| trimmed.to_string());
    let Ok(mu) = MusicUri::parse(&normalized) else {
        return ResolvedSaveTarget {
            url: normalized,
            pin: None,
        };
    };

    match mu {
        MusicUri::Recording { mbid } => {
            let rec_url = format!(
                "https://musicbrainz.org/recording/{}",
                mbid.to_string().to_lowercase()
            );
            let cached = {
                let lib = s.library.lock().expect("library poisoned");
                cached_link_identity(&lib, &rec_url)
            };
            if cached.isrc.is_none() && !cached.no_isrc_checked {
                if let Some(mb) = mb_client_if_active(s) {
                    let rem = deadline.saturating_duration_since(Instant::now());
                    if !rem.is_zero() {
                        if let Ok(Ok(Some(rec))) = tokio::time::timeout(rem, mb.recording_by_mbid(mbid)).await
                        {
                            let isrcs: Vec<String> =
                                rec.isrcs.iter().map(|i| i.as_str().to_string()).collect();
                            let meta = CachedLinkMeta {
                                title: (!rec.title.is_empty()).then_some(rec.title),
                                artist: (!rec.artists.is_empty()).then(|| {
                                    rec.artists
                                        .iter()
                                        .map(|(_, n)| n.as_str())
                                        .collect::<Vec<_>>()
                                        .join(", ")
                                }),
                                album: rec.releases.first().map(|(_, t)| t.clone()),
                                album_id: None,
                                image: None,
                                duration_ms: rec.length_ms.filter(|&d| d > 0),
                            };
                            let lib = s.library.lock().expect("library poisoned");
                            save_recording_isrcs(&lib, &mbid.to_string(), &isrcs);
                            save_link_identity_with(
                                &lib,
                                &rec_url,
                                isrcs.first().map(String::as_str),
                                Some(&mbid.to_string()),
                                Some(&meta),
                                false,
                                isrcs.is_empty(),
                            );
                        }
                    }
                }
            }
            ResolvedSaveTarget {
                url: rec_url,
                pin: None,
            }
        }
        MusicUri::Isrc { isrc } => {
            let code_str = isrc.to_string();
            let (mut recs, multi) = {
                let lib = s.library.lock().expect("library poisoned");
                if has_cached_isrc_recordings(&lib, &code_str) {
                    (
                        cached_isrc_recordings(&lib, &code_str),
                        is_multi_recording_isrc(&lib, &code_str),
                    )
                } else {
                    (Vec::new(), false)
                }
            };
            if recs.is_empty() && !multi {
                let cached = {
                    let lib = s.library.lock().expect("library poisoned");
                    has_cached_isrc_recordings(&lib, &code_str)
                };
                if !cached {
                    if let Some(mb) = mb_client_if_active(s) {
                        let rem = deadline.saturating_duration_since(Instant::now());
                        if !rem.is_zero() {
                            if let Ok(Ok(found)) =
                                tokio::time::timeout(rem, mb.recordings_by_isrc(&isrc)).await
                            {
                                let strs: Vec<String> =
                                    found.into_iter().map(|m| m.to_string().to_lowercase()).collect();
                                let lib = s.library.lock().expect("library poisoned");
                                save_isrc_recordings(&lib, &code_str, &strs);
                                recs = strs;
                            }
                        }
                    }
                }
            }
            if recs.len() == 1 && !is_multi_recording(&recs) {
                let mbid = recs[0].clone();
                let rec_url = format!("https://musicbrainz.org/recording/{mbid}");
                let lib = s.library.lock().expect("library poisoned");
                save_recording_isrcs(&lib, &mbid, std::slice::from_ref(&code_str));
                ResolvedSaveTarget {
                    url: rec_url,
                    pin: None,
                }
            } else {
                ResolvedSaveTarget {
                    url: format!("https://musicbrainz.org/isrc/{code_str}"),
                    pin: None,
                }
            }
        }
        MusicUri::Service(ref link) if link.kind == ServiceLinkKind::Track => {
            let svc_url = mu.to_url();
            let svc = link.service.label().to_string();
            let sid = link.id.clone().unwrap_or_default();

            let mut cached = {
                let lib = s.library.lock().expect("library poisoned");
                cached_link_identity(&lib, &svc_url)
            };

            if ((cached.isrc.is_none() && !cached.no_isrc_checked) || cached.meta.is_none())
                && !sid.is_empty()
                && matches!(svc.as_str(), "tidal" | "qobuz" | "deezer" | "spotify")
            {
                let rem = deadline.saturating_duration_since(Instant::now());
                if !rem.is_zero() {
                    if let Ok(detail_opt) =
                        tokio::time::timeout(rem, crate::item::service_track_detail(s, &svc, &sid)).await
                    {
                        if let Some((it, isrc_opt)) = detail_opt {
                            let first = it.tracks.first();
                            let meta = CachedLinkMeta {
                                title: (!it.title.is_empty()).then_some(it.title),
                                artist: first.and_then(|t| t.artist.clone()).or(it.creator),
                                album: first.and_then(|t| t.album.clone()),
                                album_id: None,
                                image: first.and_then(|t| t.image.clone()).or(it.image),
                                duration_ms: first.and_then(|t| t.duration_ms),
                            };
                            let clean_i = isrc_opt
                                .as_deref()
                                .and_then(validated_isrc)
                                .or_else(|| cached.isrc.clone());
                            let lib = s.library.lock().expect("library poisoned");
                            save_link_identity_with(
                                &lib,
                                &svc_url,
                                clean_i.as_deref(),
                                None,
                                Some(&meta),
                                false,
                                clean_i.is_none(),
                            );
                            cached = cached_link_identity(&lib, &svc_url);
                        } else {
                            let rem2 = deadline.saturating_duration_since(Instant::now());
                            if !rem2.is_zero() && matches!(svc.as_str(), "deezer" | "spotify") {
                                if let Ok(Some(i)) =
                                    tokio::time::timeout(rem2, crate::item::service_isrc(s, &svc, &sid)).await
                                {
                                    let lib = s.library.lock().expect("library poisoned");
                                    save_link_identity(&lib, &svc_url, Some(&i), None, None);
                                    cached = cached_link_identity(&lib, &svc_url);
                                }
                            }
                            let rem3 = deadline.saturating_duration_since(Instant::now());
                            if cached.meta.is_none() && !rem3.is_zero() {
                                if let Ok(Some(desc)) = tokio::time::timeout(
                                    rem3,
                                    crate::discover::describe_from_provider(s, &svc_url),
                                )
                                .await
                                {
                                    if desc.title.as_deref().is_some_and(|t| !t.trim().is_empty()) {
                                        let meta = CachedLinkMeta {
                                            title: desc.title,
                                            artist: desc.artist,
                                            album: desc.album,
                                            album_id: desc.album_id,
                                            image: desc.image,
                                            duration_ms: None,
                                        };
                                        let lib = s.library.lock().expect("library poisoned");
                                        save_link_identity(&lib, &svc_url, None, None, Some(&meta));
                                        cached = cached_link_identity(&lib, &svc_url);
                                    }
                                }
                            }
                        }
                    }
                }
            }

            if let Some(mbid) = cached.mbid.clone().filter(|_| !cached.ambiguous) {
                let rec_url = format!("https://musicbrainz.org/recording/{mbid}");
                if let Some(i) = &cached.isrc {
                    let lib = s.library.lock().expect("library poisoned");
                    save_recording_isrcs(&lib, &mbid, std::slice::from_ref(i));
                    if let Some(meta) = &cached.meta {
                        save_link_identity(&lib, &rec_url, Some(i), Some(&mbid), Some(meta));
                    }
                }
                return ResolvedSaveTarget {
                    url: rec_url,
                    pin: Some(pm_pubky::ItemSource {
                        service: svc,
                        uri: Some(svc_url),
                    }),
                };
            }

            if let Some(isrc) = cached.isrc.clone() {
                let (mut recs, cached_recs) = {
                    let lib = s.library.lock().expect("library poisoned");
                    (
                        cached_isrc_recordings(&lib, &isrc),
                        has_cached_isrc_recordings(&lib, &isrc),
                    )
                };
                if !cached_recs && recs.is_empty() && !cached.ambiguous {
                    if let (Some(mb), Ok(code)) = (mb_client_if_active(s), pm_model::Isrc::parse(&isrc)) {
                        let rem = deadline.saturating_duration_since(Instant::now());
                        if !rem.is_zero() {
                            if let Ok(Ok(found)) =
                                tokio::time::timeout(rem, mb.recordings_by_isrc(&code)).await
                            {
                                let strs: Vec<String> =
                                    found.into_iter().map(|m| m.to_string().to_lowercase()).collect();
                                let lib = s.library.lock().expect("library poisoned");
                                save_isrc_recordings(&lib, &isrc, &strs);
                                recs = strs;
                            }
                        }
                    }
                }
                let canonical = if recs.len() == 1 && !is_multi_recording(&recs) && !cached.ambiguous {
                    let mbid = recs[0].clone();
                    let rec_url = format!("https://musicbrainz.org/recording/{mbid}");
                    let lib = s.library.lock().expect("library poisoned");
                    save_recording_isrcs(&lib, &mbid, std::slice::from_ref(&isrc));
                    save_link_identity(&lib, &rec_url, Some(&isrc), Some(&mbid), cached.meta.as_ref());
                    save_link_identity(&lib, &svc_url, Some(&isrc), Some(&mbid), None);
                    rec_url
                } else {
                    let isrc_url = format!("https://musicbrainz.org/isrc/{isrc}");
                    if let Some(meta) = cached.meta.as_ref() {
                        let lib = s.library.lock().expect("library poisoned");
                        save_link_identity(&lib, &isrc_url, Some(&isrc), None, Some(meta));
                    }
                    isrc_url
                };
                return ResolvedSaveTarget {
                    url: canonical,
                    pin: Some(pm_pubky::ItemSource {
                        service: svc,
                        uri: Some(svc_url),
                    }),
                };
            }

            ResolvedSaveTarget {
                url: svc_url,
                pin: None,
            }
        }
        other => ResolvedSaveTarget {
            url: other.to_url(),
            pin: None,
        },
    }
}

pub(crate) fn cached_isrc_recordings(lib: &Library, isrc: &str) -> Vec<String> {
    let Some(norm_i) = validated_isrc(isrc) else {
        return Vec::new();
    };
    lib.get_setting(&format!("{MB_ISRC_RECS_PREFIX}{norm_i}"))
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_str::<Vec<String>>(&v).ok())
        .unwrap_or_default()
}

pub(crate) fn has_cached_isrc_recordings(lib: &Library, isrc: &str) -> bool {
    let Some(norm_i) = validated_isrc(isrc) else {
        return false;
    };
    if !cached_isrc_recordings(lib, &norm_i).is_empty() {
        return true;
    }
    lib.get_setting(&format!("{MB_ISRC_EMPTY_AT_PREFIX}{norm_i}"))
        .ok()
        .flatten()
        .and_then(|v| v.parse::<i64>().ok())
        .is_some_and(|at| pm_library::db::now_unix().saturating_sub(at) < EMPTY_RESULT_TTL_SECS)
}

pub(crate) fn is_multi_recording_isrc(lib: &Library, isrc: &str) -> bool {
    is_multi_recording(&cached_isrc_recordings(lib, isrc))
}

/// Persist ISRC, optional unambiguous recording MBID, and metadata for `uri` permanently.
pub(crate) fn save_link_identity(
    lib: &Library,
    uri: &str,
    isrc: Option<&str>,
    mbid: Option<&str>,
    meta: Option<&CachedLinkMeta>,
) {
    save_link_identity_with(lib, uri, isrc, mbid, meta, false, false);
}

/// Persist Pinakes card facts while discarding and flagging any ambiguous card-level MBID.
pub(crate) fn save_card_identity(
    lib: &Library,
    uri: &str,
    card: &pm_pubky::pinakes::Card,
    meta: Option<&CachedLinkMeta>,
) {
    let raw_isrc = card
        .isrc
        .as_deref()
        .and_then(|s| pm_pubky::song_identity::isrcs_from_raw(s).into_iter().next());
    let recs = pm_pubky::song_identity::card_recordings(card);
    let multi_card = is_multi_recording(&recs);
    if multi_card {
        if let Some(i) = &raw_isrc {
            save_isrc_recordings(lib, i, &recs);
        }
    }
    let mbid = if multi_card { None } else { card.mbid.as_deref() };
    save_link_identity_with(lib, uri, raw_isrc.as_deref(), mbid, meta, multi_card, false);
}

pub(crate) fn save_link_identity_with(
    lib: &Library,
    uri: &str,
    isrc: Option<&str>,
    mbid: Option<&str>,
    meta: Option<&CachedLinkMeta>,
    ambiguous: bool,
    checked_no_isrc: bool,
) {
    let n = norm_key(uri);
    if n.is_empty() {
        return;
    }
    let norm_i = isrc.and_then(validated_isrc);
    if let Some(i) = &norm_i {
        let _ = lib.set_setting(&format!("{LINK_ISRC_PREFIX}{n}"), i);
        let _ = lib.delete_setting(&format!("{LINK_NO_ISRC_AT_PREFIX}{n}"));
        if let Some((svc, id)) = parse_service_track(uri) {
            let _ = lib.set_setting(&isrc_setting_key(&svc, &id), i);
        }
    } else if checked_no_isrc {
        let _ = lib.set_setting(
            &format!("{LINK_NO_ISRC_AT_PREFIX}{n}"),
            &pm_library::db::now_unix().to_string(),
        );
    }
    if ambiguous {
        let _ = lib.set_setting(&format!("{LINK_AMBIG_PREFIX}{n}"), "1");
        let _ = lib.delete_setting(&format!("{LINK_MBID_PREFIX}{n}"));
    } else if let Some(m) = mbid.and_then(norm_mbid) {
        let multi = norm_i.as_deref().is_some_and(|i| is_multi_recording_isrc(lib, i));
        let already_ambig = lib
            .get_setting(&format!("{LINK_AMBIG_PREFIX}{n}"))
            .ok()
            .flatten()
            .is_some_and(|v| v == "1");
        if !multi && !already_ambig {
            let _ = lib.set_setting(&format!("{LINK_MBID_PREFIX}{n}"), &m);
        }
    }
    if let Some(new_meta) = meta {
        let existing = lib
            .get_setting(&format!("{LINK_META_PREFIX}{n}"))
            .ok()
            .flatten()
            .and_then(|v| serde_json::from_str::<CachedLinkMeta>(&v).ok())
            .unwrap_or_default();
        let new_meta = clean_meta(&n, new_meta.clone());
        let merged = CachedLinkMeta {
            title: new_meta.title.or(existing.title),
            artist: new_meta.artist.or(existing.artist),
            album: new_meta.album.or(existing.album),
            album_id: new_meta.album_id.or(existing.album_id),
            image: new_meta.image.or(existing.image),
            duration_ms: new_meta.duration_ms.or(existing.duration_ms),
        };
        if let Ok(json) = serde_json::to_string(&merged) {
            let _ = lib.set_setting(&format!("{LINK_META_PREFIX}{n}"), &json);
        }
    }
}

pub(crate) fn save_isrc_recordings(lib: &Library, isrc: &str, recs: &[String]) {
    let Some(norm_i) = validated_isrc(isrc) else {
        return;
    };
    let clean: Vec<String> = recs.iter().filter_map(|r| norm_mbid(r)).collect();
    if let Ok(json) = serde_json::to_string(&clean) {
        let _ = lib.set_setting(&format!("{MB_ISRC_RECS_PREFIX}{norm_i}"), &json);
    }
    if clean.is_empty() {
        let _ = lib.set_setting(
            &format!("{MB_ISRC_EMPTY_AT_PREFIX}{norm_i}"),
            &pm_library::db::now_unix().to_string(),
        );
    } else {
        let _ = lib.delete_setting(&format!("{MB_ISRC_EMPTY_AT_PREFIX}{norm_i}"));
    }
}

/// Build non-chaining exact [`SongKeys`] from `uri`, optional local `Track` fields, optional
/// Pinakes [`Card`], and SQLite caches.
pub(crate) fn keys_for_entry(
    lib: &Library,
    uri: &str,
    track_isrc: Option<&str>,
    track_mbid: Option<&str>,
    card: Option<&pm_pubky::pinakes::Card>,
) -> SongKeys {
    let cached = cached_link_identity(lib, uri);
    let mut extra_isrcs: Vec<String> = Vec::new();
    for cand in [track_isrc, cached.isrc.as_deref()].into_iter().flatten() {
        if let Some(i) = validated_isrc(cand) {
            if !extra_isrcs.contains(&i) {
                extra_isrcs.push(i);
            }
        }
    }
    let (mut keys, multi) =
        pm_pubky::song_identity::card_keys(uri, card, &extra_isrcs, |i| cached_isrc_recordings(lib, i));
    if !multi && !cached.ambiguous && keys.recording.is_none() {
        if let Some(m) = track_mbid.and_then(norm_mbid).or_else(|| cached.mbid.clone()) {
            keys.recording = Some(m);
        }
    }
    keys
}

/// Check if a track has a matching local library song by canonical URL, recording MBID, or ISRC
/// (never by title/artist). Note: respects unambiguous MBIDs when checking ISRC links.
pub(crate) fn matching_library_tracks(
    lib: &Library,
    uri: &str,
    card: Option<&pm_pubky::pinakes::Card>,
) -> Vec<pm_model::Track> {
    let mut seen: HashSet<i64> = HashSet::new();
    let mut out = Vec::new();
    let mut push = |list: Vec<pm_model::Track>| {
        for t in list {
            if let Some(tid) = t.id {
                if seen.insert(tid.0) {
                    out.push(t);
                }
            } else {
                out.push(t);
            }
        }
    };
    if let Ok(mu) = MusicUri::parse(uri.trim()) {
        if let Ok(list) = lib.tracks_by_canonical(&mu) {
            push(list);
        }
    }
    let keys = keys_for_entry(lib, uri, None, None, card);
    if let Some(mbid_str) = &keys.recording {
        if let Ok(mbid) = pm_model::Mbid::parse(mbid_str) {
            if let Ok(list) = lib.tracks_by_mbid(mbid) {
                push(list);
            }
        }
    }
    for isrc in &keys.isrcs {
        if let Ok(list) = lib.tracks_by_isrc(isrc) {
            push(list);
        }
    }
    out
}

#[derive(Default)]
struct LookupGate {
    inflight: HashSet<String>,
    cooldown: HashMap<String, Instant>,
}

fn gate() -> &'static Mutex<LookupGate> {
    static GATE: OnceLock<Mutex<LookupGate>> = OnceLock::new();
    GATE.get_or_init(Default::default)
}

fn can_try_now(key: &str) -> bool {
    let mut g = gate().lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    g.cooldown.retain(|_, until| *until > now);
    if g.cooldown.contains_key(key) {
        return false;
    }
    g.inflight.insert(key.to_string())
}

fn finish_try(key: &str, ok: bool) {
    let mut g = gate().lock().unwrap_or_else(|e| e.into_inner());
    g.inflight.remove(key);
    if !ok {
        g.cooldown
            .insert(key.to_string(), Instant::now() + NEGATIVE_COOLDOWN);
    }
}

fn mb_client_if_active(s: &NodeState) -> Option<pm_library::musicbrainz::MusicBrainzClient> {
    let base = s.mb_base.read().expect("mb lock").clone();
    #[cfg(any(test, feature = "test-hooks"))]
    if base == pm_library::musicbrainz::DEFAULT_BASE {
        return None;
    }
    let contact = s.contact();
    let contact = if contact.trim().is_empty() {
        #[cfg(any(test, feature = "test-hooks"))]
        {
            "odeion-test@example.org".to_string()
        }
        #[cfg(not(any(test, feature = "test-hooks")))]
        return None;
    } else {
        contact
    };
    let mut cfg = pm_library::musicbrainz::MusicBrainzConfig::new(contact);
    #[cfg(any(test, feature = "test-hooks"))]
    if base.starts_with("http://127.0.0.1") || base.starts_with("http://localhost") {
        cfg.min_interval = Duration::from_millis(0);
    }
    cfg.base_url = base;
    pm_library::musicbrainz::MusicBrainzClient::new(cfg).ok()
}

/// Queue a non-blocking background wave to learn missing ISRCs and MusicBrainz ISRC recording lists
/// for `uris`. Returns `true` when work is still pending or running so callers can set
/// `identity_pending = true` without waiting on slow services.
pub(crate) fn schedule_missing(s: &Arc<NodeState>, uris: Vec<String>, allow_pinakes: bool) -> bool {
    let mut need_link: Vec<String> = Vec::new();
    let mut need_mb_isrc: Vec<String> = Vec::new();
    let mut seen_link: HashSet<String> = HashSet::new();
    let mut seen_isrc: HashSet<String> = HashSet::new();
    let mut any_inflight = false;
    let mb_active = mb_client_if_active(s).is_some();

    {
        let lib = s.library.lock().expect("library poisoned");
        let g = gate().lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        for raw in uris {
            let n = norm_key(&raw);
            if n.is_empty() || !seen_link.insert(n.clone()) {
                continue;
            }
            if g.inflight.contains(&n) {
                any_inflight = true;
                continue;
            }
            let ident = cached_link_identity(&lib, &raw);
            if let Some(isrc) = ident.isrc {
                if mb_active && !has_cached_isrc_recordings(&lib, &isrc) {
                    if g.inflight.contains(&format!("mb:{isrc}")) {
                        any_inflight = true;
                    } else if seen_isrc.insert(isrc.clone())
                        && !g.cooldown.get(&format!("mb:{isrc}")).is_some_and(|t| *t > now)
                    {
                        need_mb_isrc.push(isrc);
                    }
                }
            } else if !ident.no_isrc_checked {
                let svc_capable = parse_service_track(&raw)
                    .is_some_and(|(svc, _)| matches!(svc.as_str(), "tidal" | "qobuz" | "deezer" | "spotify"));
                let pinakes_capable = allow_pinakes && s.discovery().is_some();
                if (svc_capable || pinakes_capable) && !g.cooldown.get(&n).is_some_and(|t| *t > now) {
                    need_link.push(raw);
                }
            }
        }
    }

    if need_link.is_empty() && need_mb_isrc.is_empty() {
        return any_inflight;
    }

    let wave_links: Vec<String> = need_link.into_iter().take(WAVE_LIMIT).collect();
    let wave_isrcs: Vec<String> = need_mb_isrc.into_iter().take(WAVE_LIMIT).collect();
    let mut work_keys: Vec<(String, String)> = Vec::new();
    for raw in &wave_links {
        let k = norm_key(raw);
        if can_try_now(&k) {
            work_keys.push((raw.clone(), k));
        }
    }
    let mut mb_work: Vec<String> = Vec::new();
    for isrc in &wave_isrcs {
        let mk = format!("mb:{isrc}");
        if can_try_now(&mk) {
            mb_work.push(isrc.clone());
        }
    }

    if work_keys.is_empty() && mb_work.is_empty() {
        return !gate()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .inflight
            .is_empty();
    }

    let s = s.clone();
    crate::accounts::spawn_asking(async move {
        use futures_util::stream::{self, StreamExt};

        let learned_isrcs: Mutex<Vec<String>> = Mutex::new(Vec::new());
        let s_ref = &s;
        let isrcs_ref = &learned_isrcs;
        stream::iter(work_keys)
            .for_each_concurrent(CONCURRENCY, |(raw, k)| async move {
                let mut ok = false;
                let mut found_isrc: Option<String> = None;
                let mut found_card: Option<pm_pubky::pinakes::Card> = None;
                let mut found_meta: Option<CachedLinkMeta> = None;

                if let Some((svc, id)) = parse_service_track(&raw) {
                    if let Ok(Some((detail, isrc))) = tokio::time::timeout(
                        LOOKUP_TIMEOUT,
                        crate::item::service_track_detail(s_ref, &svc, &id),
                    )
                    .await
                    {
                        ok = true;
                        found_isrc = isrc;
                        let first = detail.tracks.first();
                        let album = first.and_then(|t| t.album.clone());
                        let album_id = first
                            .and_then(|t| t.album_url.as_deref())
                            .and_then(|u| MusicUri::parse(u).ok())
                            .map(|m| m.to_url());
                        found_meta = Some(CachedLinkMeta {
                            title: Some(detail.title),
                            artist: first.and_then(|t| t.artist.clone()).or(detail.creator),
                            album,
                            album_id,
                            image: first.and_then(|t| t.image.clone()).or(detail.image),
                            duration_ms: first.and_then(|t| t.duration_ms),
                        });
                    } else if let Ok(Some(isrc)) =
                        tokio::time::timeout(LOOKUP_TIMEOUT, crate::item::service_isrc(s_ref, &svc, &id))
                            .await
                    {
                        ok = true;
                        found_isrc = Some(isrc);
                    }
                }

                if found_isrc.is_none() && allow_pinakes {
                    if let Some(disc) = s_ref.discovery() {
                        if let Ok(Ok(Some(card))) =
                            tokio::time::timeout(LOOKUP_TIMEOUT, disc.pinakes().card_for_uri(&raw)).await
                        {
                            ok = true;
                            if let Some(raw_i) = card.isrc.as_deref() {
                                found_isrc =
                                    pm_pubky::song_identity::isrcs_from_raw(raw_i).into_iter().next();
                            }
                            found_meta.get_or_insert_with(|| CachedLinkMeta {
                                title: card.name.clone(),
                                artist: card.artist.clone(),
                                album: card.album.clone(),
                                album_id: None,
                                image: card.image.clone(),
                                duration_ms: pm_pubky::song_identity::card_duration_ms(&card),
                            });
                            found_card = Some(card);
                        }
                    }
                }

                if let Some(i) = &found_isrc {
                    isrcs_ref
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .push(i.clone());
                }
                if ok {
                    let lib = s_ref.library.lock().expect("library poisoned");
                    if let Some(card) = found_card.as_ref() {
                        save_card_identity(&lib, &raw, card, found_meta.as_ref());
                        save_link_identity_with(
                            &lib,
                            &raw,
                            found_isrc.as_deref(),
                            None,
                            found_meta.as_ref(),
                            pm_pubky::song_identity::card_is_multi_recording(card),
                            found_isrc.is_none(),
                        );
                    } else {
                        save_link_identity_with(
                            &lib,
                            &raw,
                            found_isrc.as_deref(),
                            None,
                            found_meta.as_ref(),
                            false,
                            found_isrc.is_none(),
                        );
                    }
                }
                finish_try(&k, ok);
            })
            .await;

        let mut all_isrcs = mb_work;
        for i in learned_isrcs.into_inner().unwrap_or_else(|e| e.into_inner()) {
            let mk = format!("mb:{i}");
            let already = {
                let lib = s.library.lock().expect("library poisoned");
                has_cached_isrc_recordings(&lib, &i)
            };
            if !already && !all_isrcs.contains(&i) && can_try_now(&mk) {
                all_isrcs.push(i);
            }
        }

        if let Some(mb) = mb_client_if_active(&s) {
            let mb_ref = &mb;
            let s_ref = &s;
            stream::iter(all_isrcs)
                .for_each_concurrent(CONCURRENCY, |isrc| async move {
                    let mk = format!("mb:{isrc}");
                    let ok = if let Ok(code) = pm_model::Isrc::parse(&isrc) {
                        match tokio::time::timeout(LOOKUP_TIMEOUT, mb_ref.recordings_by_isrc(&code)).await {
                            Ok(Ok(recs)) => {
                                let strs: Vec<String> =
                                    recs.into_iter().map(|m| m.to_string().to_lowercase()).collect();
                                let lib = s_ref.library.lock().expect("library poisoned");
                                save_isrc_recordings(&lib, &isrc, &strs);
                                true
                            }
                            _ => false,
                        }
                    } else {
                        true
                    };
                    finish_try(&mk, ok);
                })
                .await;
        } else {
            for i in all_isrcs {
                finish_try(&format!("mb:{i}"), true);
            }
        }
    });

    true
}
