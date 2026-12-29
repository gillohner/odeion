//! Shared per-link song identity cache, non-blocking background ISRC/MusicBrainz lookup, and
//! exact non-chaining identity grouping for `pm-api` (`ADR 0001`, `ADR 0015`).

use crate::state::NodeState;
use pm_library::Library;
use pm_model::{MusicUri, ServiceLinkKind};
use pm_pubky::song_identity::{is_multi_recording, norm_mbid, validated_isrc, SongKeys};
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
const MB_ISRC_EMPTY_AT_PREFIX: &str = "id.mb_empty_at.";
const EMPTY_RESULT_TTL_SECS: i64 = 7 * 86_400;
const NEGATIVE_COOLDOWN: Duration = Duration::from_secs(30);
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(4);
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

/// Read all cached identity + presentation facts for `uri` synchronously from SQLite.
pub(crate) fn cached_link_identity(lib: &Library, uri: &str) -> CachedLinkIdentity {
    let n = norm_key(uri);
    let mut isrc = parse_service_track(uri).and_then(|(svc, id)| {
        lib.get_setting(&isrc_setting_key(&svc, &id))
            .ok()
            .flatten()
            .and_then(|v| validated_isrc(&v))
    });
    if isrc.is_none() {
        isrc = lib
            .get_setting(&format!("{LINK_ISRC_PREFIX}{n}"))
            .ok()
            .flatten()
            .and_then(|v| validated_isrc(&v));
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
    let meta = lib
        .get_setting(&format!("{LINK_META_PREFIX}{n}"))
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_str::<CachedLinkMeta>(&v).ok());
    CachedLinkIdentity {
        isrc,
        mbid,
        ambiguous,
        no_isrc_checked,
        meta,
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
        let merged = CachedLinkMeta {
            title: new_meta.title.clone().or(existing.title),
            artist: new_meta.artist.clone().or(existing.artist),
            album: new_meta.album.clone().or(existing.album),
            album_id: new_meta.album_id.clone().or(existing.album_id),
            image: new_meta.image.clone().or(existing.image),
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
                        if let Some(i) = &found_isrc {
                            save_link_identity_with(
                                &lib,
                                &raw,
                                Some(i),
                                None,
                                found_meta.as_ref(),
                                pm_pubky::song_identity::card_is_multi_recording(card),
                                false,
                            );
                        }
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
