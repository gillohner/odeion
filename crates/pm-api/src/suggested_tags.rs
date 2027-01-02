//! Background Pinakes suggested-tags filler and HTTP handlers.
//!
//! Fetches Pinakes `labels` (catalogue `POST /v1/resources/lookup` in chunks of `<= 8` at
//! `<= 30 req/min`) and stopgap `genre` facts with `credits` (`POST /v1/resolve` at `<= 200/hr`,
//! only when MusicBrainz catalogue is off or for non-MusicBrainz service links) without ever
//! impacting playback or page loads.
//!
//! Streaming songs carrying an ISRC resolve first through the node's shared MusicBrainz gate
//! (`isrc/{isrc}?inc=artists` -> `recording` + `artist` MBIDs) so catalogue lookups work even when
//! Pinakes does not index `isrc:` keys directly.

use crate::state::NodeState;
use crate::types::{ItemPage, TagRef};
use crate::{ApiError, ApiResult};
use axum::extract::{Query, State};
use axum::Json;
use pm_library::musicbrainz::{gap_after, MusicBrainzClient, MusicBrainzConfig};
pub(crate) use pm_library::suggested_tags::recording_uri;
use pm_library::suggested_tags::{
    isrc_uri, IsrcMbRow, PinakesCardWrite, SuggestedCredit, SuggestedStatus, SuggestedTag, ERROR_RETRY_SECS,
    NONE_RETRY_SECS, OK_REFRESH_SECS, PENDING_RETRY_SECS,
};
use pm_library::{db::now_unix, Library};
use pm_model::ids::parse_pinakes_uri;
use pm_model::{Isrc, MusicUri, TrackId};
use pm_pubky::pinakes::{
    Card as PinakesCard, Credit as PinakesCredit, LabelsCheck, PinakesError, ResourceDetail,
    CATALOGUE_LOOKUP_CHUNK,
};
use pm_pubky::tags_util::{extract_pinakes_tags, kind_of_music_uri};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

pub(crate) const SUGGESTED_TAGS_KEY: &str = "discover.suggested_tags";
pub(crate) const COOLDOWN_KEY: &str = "suggested_tags.cooldown_until";
pub(crate) const HOUR_BUDGET_KEY: &str = "suggested_tags.hour_budget";
pub(crate) const SOURCE_SIG_KEY: &str = "suggested_tags.source_sig";
/// Set once the cards of recordings read before their links were kept have been made due again.
pub(crate) const LINKS_READ_KEY: &str = "suggested_tags.links_read";
pub(crate) const CATALOGUE_ON_KEY: &str = "suggested_tags.catalogue_on";
/// The last [`LabelsCheck`], as JSON.
pub(crate) const LABELS_CHECK_KEY: &str = "suggested_tags.labels_check";

/// Paced background resolve rate: 200/hr (well under 300/hr shared cap; 1 every 18s).
pub const RESOLVES_PER_HOUR: u32 = 200;
pub const RESOLVE_PACE: Duration = Duration::from_secs(18);
/// Paced catalogue lookup rate: <= 30 req/min (1/4 of Pinakes's 120/min budget).
pub const CATALOGUE_LOOKUP_PACE: Duration = Duration::from_millis(2100);
const IDLE_INTERVAL: Duration = Duration::from_secs(15 * 60);
const WAKE_COOLDOWN_SECS: Duration = Duration::from_secs(10);
const MAX_BULK_BATCHES_PER_PASS: usize = 8;
const MAX_RESOLVES_PER_PASS: usize = 25;
const MAX_ISRC_MB_PER_PASS: usize = 25;

/// Signal a node's background suggested-tags filler that wanted items or settings changed.
pub(crate) fn wake(s: &NodeState) {
    s.suggested_wake.notify_one();
}

/// Whether suggested tags from Pinakes are enabled (default ON unless explicitly turned off).
pub(crate) fn enabled(lib: &Library) -> bool {
    lib.get_setting(SUGGESTED_TAGS_KEY)
        .ok()
        .flatten()
        .is_none_or(|v| v != "0")
}

pub(crate) fn cached_catalogue_on(lib: &Library) -> bool {
    lib.get_setting(CATALOGUE_ON_KEY)
        .ok()
        .flatten()
        .is_some_and(|v| v == "1")
}

fn kept_labels_check(lib: &Library) -> Option<LabelsCheck> {
    let kept = lib.get_setting(LABELS_CHECK_KEY).ok().flatten()?;
    serde_json::from_str(&kept).ok()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct HourBudget {
    window_start: i64,
    used: u32,
}

fn read_cooldown(lib: &Library) -> i64 {
    lib.get_setting(COOLDOWN_KEY)
        .ok()
        .flatten()
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(0)
}

fn write_cooldown(lib: &Library, until: i64) {
    let _ = lib.set_setting(COOLDOWN_KEY, &until.to_string());
}

fn read_budget(lib: &Library, now: i64) -> HourBudget {
    let b: HourBudget = lib
        .get_setting(HOUR_BUDGET_KEY)
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    if now - b.window_start >= 3600 {
        HourBudget {
            window_start: now,
            used: 0,
        }
    } else {
        b
    }
}

fn write_budget(lib: &Library, b: &HourBudget) {
    if let Ok(json) = serde_json::to_string(b) {
        let _ = lib.set_setting(HOUR_BUDGET_KEY, &json);
    }
}

fn convert_credits(credits: &[PinakesCredit]) -> Vec<SuggestedCredit> {
    credits
        .iter()
        .filter(|c| !c.provider.trim().is_empty())
        .map(|c| SuggestedCredit {
            field: c.field.clone(),
            provider: c.provider.clone(),
            source_url: c.source_url.clone(),
            author: c.author.clone(),
            license: c.license.clone(),
            license_url: c.license_url.clone(),
        })
        .collect()
}

fn build_card_write(
    uri: &str,
    kind: &str,
    card: &PinakesCard,
    mbid: Option<String>,
    isrcs: Vec<String>,
    raw_genres: &[String],
    empty: (&str, i64, i64),
) -> PinakesCardWrite {
    let (empty_status, now, empty_retry_at) = empty;
    let cleaned = extract_pinakes_tags(card.labels.as_deref(), raw_genres, &card.credits);
    let has_any = !cleaned.labels.is_empty() || !cleaned.genres.is_empty();
    PinakesCardWrite {
        uri: uri.to_string(),
        kind: kind.to_string(),
        mbid,
        isrcs,
        labels: cleaned.labels,
        genres: cleaned.genres,
        credits: convert_credits(&cleaned.credits),
        status: if has_any { "ok".into() } else { empty_status.into() },
        fetched_at: now,
        next_retry_at: if has_any {
            now + OK_REFRESH_SECS
        } else {
            empty_retry_at
        },
    }
}

/// Ingest a Pinakes `ResourceDetail` already read for `uri` (from `pinakes_reader` or `resolve`).
pub(crate) fn ingest_resource_detail(
    s: &NodeState,
    uri: &str,
    kind: &str,
    detail: &ResourceDetail,
    is_pending: bool,
    start_epoch: u64,
) {
    if s.is_scanning() {
        return;
    }
    let lib = s.library.lock().expect("library poisoned");
    if !enabled(&lib) || s.pinakes_epoch() != start_epoch {
        return;
    }
    let now = now_unix();
    let genres = detail.facts().genres();
    let (empty_status, empty_retry) = if is_pending || detail.card.status == "pending" {
        ("pending", now + PENDING_RETRY_SECS)
    } else {
        ("none", now + NONE_RETRY_SECS)
    };
    let write = build_card_write(
        uri,
        kind,
        &detail.card,
        detail.mbid(),
        detail.isrcs(),
        &genres,
        (empty_status, now, empty_retry),
    );
    if let Err(e) = lib.upsert_pinakes_card(&write) {
        tracing::debug!(%uri, "suggested_tags ingest failed: {e}");
    }
}

/// Hook called by `pinakes_reader` whenever it receives a Pinakes response card.
pub(crate) fn ingest_reader_card(
    s: &NodeState,
    uri: &str,
    card: &crate::pinakes_reader::Card,
    start_epoch: u64,
) {
    let kind = kind_of_music_uri(uri, "track");
    if let crate::pinakes_reader::Card::Found(detail) = card {
        let lib = s.library.lock().expect("library poisoned");
        if s.pinakes_epoch() == start_epoch {
            crate::song_identity::keep_card(&lib, uri, detail);
        }
    }
    match card {
        crate::pinakes_reader::Card::Found(detail) => {
            ingest_resource_detail(s, uri, kind, detail, false, start_epoch);
        }
        crate::pinakes_reader::Card::Reading(Some(detail)) => {
            ingest_resource_detail(s, uri, kind, detail, true, start_epoch);
        }
        _ => {}
    }
}

/// Mark a canonical or allowlisted music URI as wanted (`open`, `play`, `bookmark`, `tag`).
pub(crate) fn mark_wanted_uri(
    s: &NodeState,
    uri: &str,
    who: &str,
    kind: &str,
    reason: &str,
    isrc: Option<&str>,
    artist_names: &[&str],
) {
    let Some(canonical_uri) = parse_pinakes_uri(uri) else {
        return;
    };
    let now = now_unix();
    let changed = {
        let lib = s.library.lock().expect("library poisoned");
        if !enabled(&lib) {
            return;
        }
        let mut any = lib
            .mark_wanted_uri(&canonical_uri, who, kind, reason, None, isrc, artist_names, now)
            .is_ok();
        if let Some(code) = isrc.and_then(isrc_uri) {
            any |= lib
                .mark_wanted_uri(&code, who, "track", reason, None, isrc, artist_names, now)
                .is_ok();
        }
        any
    };
    if changed {
        wake(s);
    }
}

/// Mark a local track's recording and ISRC as wanted (`open`, `play`, `bookmark`, `tag`).
pub(crate) fn mark_wanted_track_id(s: &NodeState, track_id: i64, who: &str, reason: &str) {
    let now = now_unix();
    let changed = {
        let lib = s.library.lock().expect("library poisoned");
        if !enabled(&lib) {
            return;
        }
        let Ok(Some(t)) = lib.get_track(TrackId(track_id)) else {
            return;
        };
        let mut any = false;
        let artist_names: Vec<&str> = t.artists.iter().map(|a| a.name.as_str()).collect();
        if let Some(mbid) = t.recording() {
            let u = recording_uri(&mbid.to_string());
            let _ = lib.mark_wanted_uri(
                &u,
                who,
                "track",
                reason,
                Some(&mbid.to_string()),
                t.isrc.as_ref().map(|i| i.as_str()),
                &artist_names,
                now,
            );
            any = true;
        }
        if let Some(code) = t.isrc.as_ref().and_then(|i| isrc_uri(i.as_str())) {
            let _ = lib.mark_wanted_uri(
                &code,
                who,
                "track",
                reason,
                None,
                t.isrc.as_ref().map(|i| i.as_str()),
                &artist_names,
                now,
            );
            any = true;
        }
        any
    };
    if changed {
        wake(s);
    }
}

/// Mark opened item page URIs as wanted so service or library items without tags resolve lazily.
pub(crate) fn mark_wanted_from_page(s: &NodeState, who: &str, pg: &ItemPage) {
    let kind = kind_of_music_uri(pg.uri.as_deref().unwrap_or(""), &pg.kind);
    if let Some(tid) = pg.target.get("track_id").and_then(|v| v.as_i64()) {
        mark_wanted_track_id(s, tid, who, "open");
        return;
    }
    let isrc = pg.song_uri.as_deref().and_then(|u| match MusicUri::parse(u) {
        Ok(MusicUri::Isrc { isrc }) => Some(isrc.as_str().to_string()),
        _ => None,
    });
    let mut artist_names: Vec<&str> = Vec::new();
    if let Some(a) = pg.artist.as_ref() {
        if !a.name.trim().is_empty() {
            artist_names.push(a.name.as_str());
        }
    }
    if pg.kind == "artist" {
        if let Some(title) = pg.title.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
            artist_names.push(title);
        }
    }
    if let Some(u) = pg.song_uri.as_deref() {
        mark_wanted_uri(s, u, who, kind, "open", isrc.as_deref(), &artist_names);
    }
    if let Some(u) = pg.uri.as_deref() {
        mark_wanted_uri(s, u, who, kind, "open", isrc.as_deref(), &artist_names);
    }
}

/// Build suggested tags for an [`ItemPage`] cleanly (empty when the feature switch is OFF).
pub(crate) fn suggested_for_page(lib: &Library, pg: &ItemPage) -> Vec<SuggestedTag> {
    if !enabled(lib) {
        return Vec::new();
    }
    if let Some(tid) = pg.target.get("track_id").and_then(|v| v.as_i64()) {
        return lib.suggested_tags_for_track(TrackId(tid)).unwrap_or_default();
    }
    if let Some(aid) = pg.target.get("album_id").and_then(|v| v.as_i64()) {
        return lib.suggested_tags_for_album(aid).unwrap_or_default();
    }
    if let Some(arid) = pg.target.get("artist_id").and_then(|v| v.as_i64()) {
        return lib.suggested_tags_for_artist(arid).unwrap_or_default();
    }

    let kind: &'static str = match pg.kind.as_str() {
        "artist" => "artist",
        "album" => "album",
        _ => "song",
    };
    let mut sources: Vec<(&'static str, String)> = Vec::new();
    if let Some(u) = pg.song_uri.as_deref().filter(|u| !u.is_empty()) {
        sources.push((kind, u.to_string()));
    }
    if let Some(u) = pg.uri.as_deref().filter(|u| !u.is_empty()) {
        if !sources.iter().any(|(_, existing)| existing == u) {
            sources.push((kind, u.to_string()));
        }
    }
    let mut artist_names: Vec<&str> = Vec::new();
    if let Some(a) = pg.artist.as_ref() {
        if !a.name.trim().is_empty() {
            artist_names.push(a.name.as_str());
        }
    }
    if pg.kind == "artist" {
        if let Some(title) = pg.title.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
            artist_names.push(title);
        }
    }
    lib.suggested_tags_for_sources(&sources, &artist_names)
        .unwrap_or_default()
}

/// Build suggested tags for a [`TagRef`] target (shared by `/v1/tags/suggested` and `/v1/tags/suggestions`).
pub(crate) fn suggested_for_ref(lib: &Library, r: &TagRef) -> Result<Vec<SuggestedTag>, ApiError> {
    if !enabled(lib) {
        return Ok(Vec::new());
    }
    if let Some(tid) = r.track_id {
        if lib.get_track(TrackId(tid))?.is_none() {
            return Err(ApiError::not_found(format!("track {tid}")));
        }
        return Ok(lib.suggested_tags_for_track(TrackId(tid))?);
    }
    if let Some(aid) = r.album_id {
        if lib.get_album(aid)?.is_none() {
            return Err(ApiError::not_found(format!("album {aid}")));
        }
        return Ok(lib.suggested_tags_for_album(aid)?);
    }
    if let Some(arid) = r.artist_id {
        if lib.get_artist(arid)?.is_none() {
            return Err(ApiError::not_found(format!("artist {arid}")));
        }
        return Ok(lib.suggested_tags_for_artist(arid)?);
    }
    if let Some(uri) = r.uri.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
        let parsed = MusicUri::parse(uri)
            .map(|u| u.to_url())
            .unwrap_or_else(|_| uri.to_string());
        let kind: &'static str = if parsed.contains("/artist/") {
            "artist"
        } else if parsed.contains("/release-group/") || parsed.contains("/album/") {
            "album"
        } else {
            "song"
        };
        let mut sources = vec![(kind, parsed.clone())];
        if parsed != uri {
            sources.push((kind, uri.to_string()));
        }
        let mut local_artist_name: Option<String> = None;
        if let Some(mbid) = parsed.strip_prefix("https://musicbrainz.org/artist/") {
            if let Ok(Some(name)) = lib.artist_name_by_mbid(mbid) {
                local_artist_name = Some(name);
            }
        }
        let artist_refs: Vec<&str> = local_artist_name.iter().map(String::as_str).collect();
        return Ok(lib.suggested_tags_for_sources(&sources, &artist_refs)?);
    }
    Ok(Vec::new())
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PassReport {
    pub bulk_asked: usize,
    pub bulk_found: usize,
    pub resolved: usize,
    pub pending: usize,
    pub cooled_down: bool,
    #[serde(default)]
    pub isrc_resolved: usize,
    #[serde(default)]
    pub invalidated: bool,
    #[serde(default)]
    pub catalogue_on: bool,
    #[serde(default)]
    pub has_more: bool,
}

fn retry_secs(d: Option<Duration>) -> i64 {
    d.unwrap_or(Duration::from_secs(60)).as_secs().clamp(5, 86_400) as i64
}

fn mb_client_for_isrc(s: &NodeState, interval: Duration) -> Option<MusicBrainzClient> {
    let contact = s.contact();
    if contact.trim().is_empty() {
        return None;
    }
    let mut cfg = MusicBrainzConfig::new(contact);
    cfg.base_url = s.mb_base.read().expect("mb lock").clone();
    cfg.min_interval = interval;
    MusicBrainzClient::new(cfg).ok()
}

/// Spawn the background Pinakes suggested-tags filler.
pub fn spawn(s: &Arc<NodeState>) {
    let s = s.clone();
    tokio::spawn(async move {
        // Brief startup settle so initial local scans / UI don't contend on startup.
        tokio::time::sleep(Duration::from_secs(5)).await;
        loop {
            let report = if !s.is_scanning() {
                pass(&s, RESOLVE_PACE).await
            } else {
                PassReport::default()
            };
            let wait = if report.cooled_down {
                let cd = on_library(&s, |lib| (read_cooldown(lib) - now_unix()).clamp(5, 900))
                    .await
                    .unwrap_or(60) as u64;
                Duration::from_secs(cd)
            } else if report.has_more && !s.is_scanning() {
                Duration::from_secs(2)
            } else if report.pending > 0 {
                Duration::from_secs(PENDING_RETRY_SECS as u64)
            } else {
                IDLE_INTERVAL
            };
            let _ = tokio::time::timeout(wait, s.suggested_wake.notified()).await;
            if !report.has_more {
                tokio::time::sleep(WAKE_COOLDOWN_SECS).await;
            }
        }
    });
}

/// Run one blocking library operation without stalling the tokio reactor, aborting inside
/// the lock if [`NodeState::pinakes_epoch`] changed since `start_epoch` (prevents TOCTOU writes
/// from an old Pinakes server after `set_pinakes_base` wipes cache).
async fn on_library_epoch<T, F>(s: &NodeState, start_epoch: u64, f: F) -> Option<T>
where
    T: Send + 'static,
    F: FnOnce(&Library) -> T + Send + 'static,
{
    let lib_lock = s.library.clone();
    let epoch = s.pinakes_epoch.clone();
    tokio::task::spawn_blocking(move || {
        let lib = lib_lock.lock().expect("library poisoned");
        if epoch.load(Ordering::SeqCst) != start_epoch {
            return None;
        }
        Some(f(&lib))
    })
    .await
    .ok()
    .flatten()
}

/// Run one blocking library operation without stalling the tokio reactor.
async fn on_library<T, F>(s: &NodeState, f: F) -> Option<T>
where
    T: Send + 'static,
    F: FnOnce(&Library) -> T + Send + 'static,
{
    let lib_lock = s.library.clone();
    tokio::task::spawn_blocking(move || {
        let lib = lib_lock.lock().expect("library poisoned");
        f(&lib)
    })
    .await
    .ok()
}

/// One pass over source/catalogue check, ISRC->MB, chunked catalogue lookups, and due resolves.
/// Tests pass `Duration::ZERO`.
pub(crate) async fn pass(s: &NodeState, pace: Duration) -> PassReport {
    let mut report = PassReport::default();
    let (start_epoch, Some(d)) = s.discovery_snapshot() else {
        return report;
    };
    if s.suggested_running.swap(true, Ordering::SeqCst) {
        return report;
    }
    struct ResetRunning<'a>(&'a std::sync::atomic::AtomicBool);
    impl Drop for ResetRunning<'_> {
        fn drop(&mut self) {
            self.0.store(false, Ordering::SeqCst);
        }
    }
    let _reset = ResetRunning(&s.suggested_running);

    let pinakes = d.pinakes().clone();
    let base = pinakes.base().trim_end_matches('/').to_string();

    let now = now_unix();
    let here = base.clone();
    let (en, cooled, prev_cat, prev_sig, labels_check) = on_library_epoch(s, start_epoch, move |lib| {
        let mut sig = lib.get_setting(SOURCE_SIG_KEY).ok().flatten();
        // The default address changed since the last pass: what the old one asked for (a wait, its
        // hourly budget) and had (its catalogue) says nothing about this one, and it is asked for
        // everything once
        let moved = sig
            .as_deref()
            .is_some_and(|old| old.split("|cat:").next() != Some(here.as_str()));
        if moved && enabled(lib) && lib.renew_pinakes_cache().is_ok() {
            for key in [COOLDOWN_KEY, HOUR_BUDGET_KEY, CATALOGUE_ON_KEY] {
                let _ = lib.delete_setting(key);
            }
            let new = format!("{here}|cat:?");
            let _ = lib.set_setting(SOURCE_SIG_KEY, &new);
            sig = Some(new);
        }
        // Cards read before this version are good for 90 days and their links weren't kept: read the
        // recordings' ones once more, at the usual pace
        let links_read = lib.get_setting(LINKS_READ_KEY).ok().flatten().is_some();
        if enabled(lib) && !links_read && lib.renew_recording_cards().is_ok() {
            let _ = lib.set_setting(LINKS_READ_KEY, "1");
        }
        (
            enabled(lib),
            read_cooldown(lib) > now,
            cached_catalogue_on(lib),
            sig,
            kept_labels_check(lib),
        )
    })
    .await
    .unwrap_or((false, false, false, None, None));
    if !en || cooled {
        report.cooled_down = cooled;
        report.catalogue_on = prev_cat;
        return report;
    }

    // Whether this Pinakes has MusicBrainz's labels, and whether its address or that changed since
    // the last pass; and whether finding out took a lookup.
    let (catalogue_on, asked_labels) = match pinakes.musicbrainz_labels(labels_check.as_ref(), now).await {
        Ok(check) => {
            if s.pinakes_epoch() != start_epoch {
                return report;
            }
            let (on, asked) = (check.on, check.asked);
            let _ = on_library_epoch(s, start_epoch, move |lib| {
                if enabled(lib) {
                    let _ = lib.set_setting(CATALOGUE_ON_KEY, if on { "1" } else { "0" });
                    if let Some(json) = check.asked.then(|| serde_json::to_string(&check).ok()).flatten() {
                        let _ = lib.set_setting(LABELS_CHECK_KEY, &json);
                    }
                }
            })
            .await;
            (on, asked)
        }
        Err(PinakesError::RateLimited { retry_after })
        | Err(PinakesError::ServiceUnavailable { retry_after }) => {
            if s.pinakes_epoch() != start_epoch {
                return report;
            }
            let sec = retry_secs(retry_after);
            let _ = on_library_epoch(s, start_epoch, move |lib| {
                if enabled(lib) {
                    write_cooldown(lib, now_unix() + sec);
                }
            })
            .await;
            report.cooled_down = true;
            report.catalogue_on = prev_cat;
            return report;
        }
        Err(PinakesError::Transport(e)) if !e.is_timeout() => {
            tracing::debug!("suggested_tags labels check transport error: {e}");
            report.catalogue_on = prev_cat;
            return report;
        }
        Err(e) => {
            if s.pinakes_epoch() != start_epoch {
                return report;
            }
            tracing::debug!("suggested_tags labels check failed: {e}");
            (prev_cat, true)
        }
    };
    report.catalogue_on = catalogue_on;

    let sig = format!("{base}|cat:{}", if catalogue_on { "1" } else { "0" });
    if prev_sig.as_deref() != Some(sig.as_str()) {
        let had_prev = prev_sig.is_some();
        let sig_owned = sig.clone();
        let did_invalidate = on_library_epoch(s, start_epoch, move |lib| {
            if !enabled(lib) {
                return false;
            }
            if had_prev {
                let _ = lib.invalidate_catalogue_cache();
            }
            let _ = lib.set_setting(SOURCE_SIG_KEY, &sig_owned);
            had_prev
        })
        .await
        .unwrap_or(false);
        report.invalidated = did_invalidate;
    }

    // Backfill MBIDs discovered by song identification only when library/identify changed,
    // releasing `s.library.lock()` during JSON parsing.
    if !s.is_scanning() && s.suggested_backfill_dirty.swap(false, Ordering::SeqCst) {
        let lib_lock = s.library.clone();
        let ok = tokio::task::spawn_blocking(move || {
            Library::backfill_matches_from_identify_with_lock(&lib_lock, now)
        })
        .await
        .ok()
        .is_some_and(|r| r.is_ok());
        if !ok {
            s.suggested_backfill_dirty.store(true, Ordering::SeqCst);
        }
    }

    let mut isrc_full = false;
    // Phase 0: Resolve ISRCs on wanted streaming songs via the node's shared MusicBrainz gate.
    if !s.is_scanning() && s.pinakes_epoch() == start_epoch {
        let interval = pace.min(Duration::from_secs(1));
        if let Some(mb) = mb_client_for_isrc(s, interval) {
            let (isrcs, planned_more) = on_library_epoch(s, start_epoch, move |lib| {
                if !enabled(lib) {
                    return (Vec::new(), false);
                }
                lib.plan_wanted_isrcs(now_unix(), MAX_ISRC_MB_PER_PASS)
                    .unwrap_or_default()
            })
            .await
            .unwrap_or_default();
            isrc_full = planned_more;
            let mut consecutive_isrc_errors = 0u32;
            let (mut gap, mut refusals) = (Duration::ZERO, 0);
            for isrc_str in isrcs {
                gap = gap_after(gap, mb.refusals() > refusals, interval);
                refusals = mb.refusals();
                tokio::time::sleep(gap).await;
                if s.is_scanning() || !on_library_epoch(s, start_epoch, enabled).await.unwrap_or(false) {
                    isrc_full = false;
                    break;
                }
                let Ok(code) = Isrc::parse(&isrc_str) else {
                    let row = IsrcMbRow {
                        isrc: isrc_str,
                        recording_mbid: None,
                        artist_mbids: Vec::new(),
                        artist_names: Vec::new(),
                    };
                    let _ = on_library_epoch(s, start_epoch, move |lib| {
                        if enabled(lib) {
                            let ts = now_unix();
                            let _ = lib.upsert_isrc_mb(&row, ts, ts + NONE_RETRY_SECS);
                        }
                    })
                    .await;
                    continue;
                };
                match mb.isrc_recording_and_artists(&code).await {
                    Ok(Some((rec_mbid, artists))) => {
                        if s.pinakes_epoch() != start_epoch {
                            return report;
                        }
                        consecutive_isrc_errors = 0;
                        let artist_mbids: Vec<String> =
                            artists.iter().map(|(id, _)| id.to_string()).collect();
                        let artist_names: Vec<String> = artists
                            .into_iter()
                            .map(|(_, name)| name)
                            .filter(|n| !n.trim().is_empty())
                            .collect();
                        let row = IsrcMbRow {
                            isrc: isrc_str,
                            recording_mbid: Some(rec_mbid.to_string()),
                            artist_mbids,
                            artist_names,
                        };
                        let _ = on_library_epoch(s, start_epoch, move |lib| {
                            if enabled(lib) {
                                let ts = now_unix();
                                let _ = lib.upsert_isrc_mb(&row, ts, ts + OK_REFRESH_SECS);
                            }
                        })
                        .await;
                        report.isrc_resolved += 1;
                    }
                    Ok(None) => {
                        consecutive_isrc_errors = 0;
                        let row = IsrcMbRow {
                            isrc: isrc_str,
                            recording_mbid: None,
                            artist_mbids: Vec::new(),
                            artist_names: Vec::new(),
                        };
                        let _ = on_library_epoch(s, start_epoch, move |lib| {
                            if enabled(lib) {
                                let ts = now_unix();
                                let _ = lib.upsert_isrc_mb(&row, ts, ts + NONE_RETRY_SECS);
                            }
                        })
                        .await;
                    }
                    Err(pm_library::LibraryError::MusicBrainzNetwork(e)) => {
                        tracing::debug!(%isrc_str, "suggested_tags MB ISRC network unreachable: {e}");
                        isrc_full = false;
                        break;
                    }
                    Err(e) => {
                        tracing::debug!(%isrc_str, "suggested_tags MB ISRC lookup failed: {e}");
                        let row = IsrcMbRow {
                            isrc: isrc_str,
                            recording_mbid: None,
                            artist_mbids: Vec::new(),
                            artist_names: Vec::new(),
                        };
                        let _ = on_library_epoch(s, start_epoch, move |lib| {
                            if enabled(lib) {
                                let ts = now_unix();
                                let _ = lib.upsert_isrc_mb(&row, ts, ts + ERROR_RETRY_SECS);
                            }
                        })
                        .await;
                        consecutive_isrc_errors += 1;
                        if consecutive_isrc_errors >= 3 {
                            isrc_full = false;
                            break;
                        }
                    }
                }
            }
        }
    }

    // Phase 1: Catalogue lookup in chunks of <= 8 URIs (never silently skipped past 8).
    let bulk_cap = CATALOGUE_LOOKUP_CHUNK * MAX_BULK_BATCHES_PER_PASS;
    let (planned, mut bulk_full) = on_library_epoch(s, start_epoch, move |lib| {
        if !enabled(lib) {
            return (Vec::new(), false);
        }
        lib.plan_bulk_lookup(now_unix(), bulk_cap, catalogue_on)
            .unwrap_or_default()
    })
    .await
    .unwrap_or_default();

    let mut transport_aborted = false;
    let mut consecutive_lookup_errors = 0u32;
    for (chunk_idx, batch) in planned.chunks(CATALOGUE_LOOKUP_CHUNK).enumerate() {
        if s.is_scanning() || !on_library_epoch(s, start_epoch, enabled).await.unwrap_or(false) {
            return report;
        }
        if (chunk_idx > 0 || asked_labels) && !pace.is_zero() {
            tokio::time::sleep(CATALOGUE_LOOKUP_PACE).await;
            if s.is_scanning() || !on_library_epoch(s, start_epoch, enabled).await.unwrap_or(false) {
                return report;
            }
        }
        let uris: Vec<String> = batch.iter().map(|(u, _)| u.clone()).collect();
        let kind_by_uri: HashMap<String, String> = batch.iter().cloned().collect();
        report.bulk_asked += uris.len();
        match pinakes.lookup_catalogue_once(&uris).await {
            Ok(cards) => {
                if s.pinakes_epoch() != start_epoch {
                    return report;
                }
                consecutive_lookup_errors = 0;
                let mut by_uri: HashMap<String, PinakesCard> = HashMap::new();
                for card in cards {
                    by_uri.insert(card.uri.trim_end_matches('/').to_string(), card);
                }
                let ok_count = on_library_epoch(s, start_epoch, move |lib| {
                    if !enabled(lib) {
                        return 0;
                    }
                    let ts = now_unix();
                    let mut found = 0usize;
                    for uri in &uris {
                        let kind = kind_by_uri.get(uri).map(String::as_str).unwrap_or("track");
                        let key = uri.trim_end_matches('/');
                        if let Some(card) = by_uri.get(key) {
                            crate::song_identity::keep_card_links(lib, uri, card, &card.also_on);
                            let isrcs = card
                                .isrc
                                .iter()
                                .map(|s| s.to_ascii_uppercase())
                                .collect::<Vec<_>>();
                            let w = build_card_write(
                                uri,
                                kind,
                                card,
                                card.mbid.clone(),
                                isrcs,
                                &[],
                                ("lookup_empty", ts, ts + NONE_RETRY_SECS),
                            );
                            if w.status == "ok" {
                                found += 1;
                            }
                            let _ = lib.upsert_pinakes_card(&w);
                        } else {
                            let _ = lib.upsert_pinakes_card(&PinakesCardWrite {
                                uri: uri.clone(),
                                kind: kind.into(),
                                mbid: None,
                                isrcs: Vec::new(),
                                labels: Vec::new(),
                                genres: Vec::new(),
                                credits: Vec::new(),
                                status: "lookup_empty".into(),
                                fetched_at: ts,
                                next_retry_at: ts + NONE_RETRY_SECS,
                            });
                        }
                    }
                    found
                })
                .await
                .unwrap_or(0);
                report.bulk_found += ok_count;
            }
            Err(PinakesError::RateLimited { retry_after })
            | Err(PinakesError::ServiceUnavailable { retry_after }) => {
                if s.pinakes_epoch() != start_epoch {
                    return report;
                }
                let sec = retry_secs(retry_after);
                let _ = on_library_epoch(s, start_epoch, move |lib| {
                    if enabled(lib) {
                        write_cooldown(lib, now_unix() + sec);
                    }
                })
                .await;
                report.cooled_down = true;
                return report;
            }
            Err(PinakesError::Transport(e)) if !e.is_timeout() => {
                tracing::debug!("suggested_tags catalogue lookup transport error: {e}");
                transport_aborted = true;
                bulk_full = false;
                break;
            }
            Err(e) => {
                if s.pinakes_epoch() != start_epoch {
                    return report;
                }
                tracing::debug!("suggested_tags catalogue lookup failed: {e}");
                let _ = on_library_epoch(s, start_epoch, move |lib| {
                    if enabled(lib) {
                        let ts = now_unix();
                        for uri in &uris {
                            let kind = kind_by_uri.get(uri).map(String::as_str).unwrap_or("track");
                            let _ = lib.upsert_pinakes_card(&PinakesCardWrite {
                                uri: uri.clone(),
                                kind: kind.into(),
                                mbid: None,
                                isrcs: Vec::new(),
                                labels: Vec::new(),
                                genres: Vec::new(),
                                credits: Vec::new(),
                                status: "error".into(),
                                fetched_at: ts,
                                next_retry_at: ts + ERROR_RETRY_SECS,
                            });
                        }
                    }
                })
                .await;
                consecutive_lookup_errors += 1;
                if consecutive_lookup_errors >= 3 {
                    bulk_full = false;
                    break;
                }
            }
        }
    }

    // Phase 2: Slow resolve for wanted items (skips MB entities when `catalogue_on` is true).
    // While more lookups wait, one a pass: a pass of lookups takes as long as the wait between two
    // resolves, so neither holds the other up (25 of them would hold the labels up for 7 minutes).
    let max_resolves = if (bulk_full || isrc_full) && catalogue_on {
        1
    } else {
        MAX_RESOLVES_PER_PASS
    };
    let mut consecutive_errors = 0u32;
    let mut resolves_attempted = 0usize;
    if !transport_aborted {
        for i in 0..max_resolves {
            if s.is_scanning() || s.pinakes_epoch() != start_epoch {
                break;
            }
            let check_now = now_unix();
            let cand_and_budget = on_library_epoch(s, start_epoch, move |lib| {
                if !enabled(lib) || read_cooldown(lib) > check_now {
                    return None;
                }
                let budget = read_budget(lib, check_now);
                if budget.used >= RESOLVES_PER_HOUR {
                    return None;
                }
                lib.next_resolve_candidates(check_now, 1, catalogue_on)
                    .ok()
                    .and_then(|v| v.into_iter().next())
                    .map(|c| (c, budget))
            })
            .await
            .flatten();
            let Some(((uri, kind), mut budget)) = cand_and_budget else {
                break;
            };
            if i > 0 && !pace.is_zero() {
                tokio::time::sleep(pace).await;
                if s.is_scanning() || !on_library_epoch(s, start_epoch, enabled).await.unwrap_or(false) {
                    break;
                }
            }
            resolves_attempted += 1;

            match pinakes.resolve_once(&uri).await {
                Ok(detail) => {
                    if s.pinakes_epoch() != start_epoch {
                        return report;
                    }
                    consecutive_errors = 0;
                    budget.used += 1;
                    let uri_c = uri.clone();
                    let kind_c = kind_of_music_uri(&uri, &kind).to_string();
                    let detail_pending = detail.card.status == "pending";
                    let got_tags = on_library_epoch(s, start_epoch, move |lib| {
                        write_budget(lib, &budget);
                        let ts = now_unix();
                        if enabled(lib) {
                            let genres = detail.facts().genres();
                            let empty_retry = if detail_pending {
                                ts + PENDING_RETRY_SECS
                            } else {
                                ts + NONE_RETRY_SECS
                            };
                            let write = build_card_write(
                                &uri_c,
                                &kind_c,
                                &detail.card,
                                detail.mbid(),
                                detail.isrcs(),
                                &genres,
                                (if detail_pending { "pending" } else { "none" }, ts, empty_retry),
                            );
                            let is_ok = write.status == "ok";
                            let _ = lib.upsert_pinakes_card(&write);
                            return is_ok;
                        }
                        false
                    })
                    .await
                    .unwrap_or(false);
                    if detail_pending && !got_tags {
                        report.pending += 1;
                    } else {
                        report.resolved += 1;
                    }
                }
                Err(PinakesError::Pending(detail)) => {
                    if s.pinakes_epoch() != start_epoch {
                        return report;
                    }
                    consecutive_errors = 0;
                    budget.used += 1;
                    let uri_c = uri.clone();
                    let kind_c = kind_of_music_uri(&uri, &kind).to_string();
                    let _ = on_library_epoch(s, start_epoch, move |lib| {
                        write_budget(lib, &budget);
                        let ts = now_unix();
                        if enabled(lib) {
                            let genres = detail.facts().genres();
                            let write = build_card_write(
                                &uri_c,
                                &kind_c,
                                &detail.card,
                                detail.mbid(),
                                detail.isrcs(),
                                &genres,
                                ("pending", ts, ts + PENDING_RETRY_SECS),
                            );
                            let _ = lib.upsert_pinakes_card(&write);
                        }
                    })
                    .await;
                    report.pending += 1;
                }
                Err(PinakesError::NotFound) => {
                    if s.pinakes_epoch() != start_epoch {
                        return report;
                    }
                    consecutive_errors = 0;
                    budget.used += 1;
                    let uri_c = uri.clone();
                    let kind_c = kind_of_music_uri(&uri, &kind).to_string();
                    let _ = on_library_epoch(s, start_epoch, move |lib| {
                        write_budget(lib, &budget);
                        let ts = now_unix();
                        if enabled(lib) {
                            let _ = lib.upsert_pinakes_card(&PinakesCardWrite {
                                uri: uri_c,
                                kind: kind_c,
                                mbid: None,
                                isrcs: Vec::new(),
                                labels: Vec::new(),
                                genres: Vec::new(),
                                credits: Vec::new(),
                                status: "none".into(),
                                fetched_at: ts,
                                next_retry_at: ts + NONE_RETRY_SECS,
                            });
                        }
                    })
                    .await;
                    report.resolved += 1;
                }
                Err(PinakesError::RateLimited { retry_after })
                | Err(PinakesError::ServiceUnavailable { retry_after }) => {
                    if s.pinakes_epoch() != start_epoch {
                        return report;
                    }
                    let sec = retry_secs(retry_after);
                    let _ = on_library_epoch(s, start_epoch, move |lib| {
                        if enabled(lib) {
                            write_cooldown(lib, now_unix() + sec);
                        }
                    })
                    .await;
                    report.cooled_down = true;
                    break;
                }
                Err(PinakesError::Transport(e)) if !e.is_timeout() => {
                    tracing::debug!(%uri, "suggested_tags resolve transport error: {e}");
                    transport_aborted = true;
                    break;
                }
                Err(e) => {
                    if s.pinakes_epoch() != start_epoch {
                        return report;
                    }
                    tracing::debug!(%uri, "suggested_tags resolve failed: {e}");
                    let uri_c = uri.clone();
                    let kind_c = kind_of_music_uri(&uri, &kind).to_string();
                    let _ = on_library_epoch(s, start_epoch, move |lib| {
                        if enabled(lib) {
                            let ts = now_unix();
                            let _ = lib.upsert_pinakes_card(&PinakesCardWrite {
                                uri: uri_c,
                                kind: kind_c,
                                mbid: None,
                                isrcs: Vec::new(),
                                labels: Vec::new(),
                                genres: Vec::new(),
                                credits: Vec::new(),
                                status: "error".into(),
                                fetched_at: ts,
                                next_retry_at: ts + ERROR_RETRY_SECS,
                            });
                        }
                    })
                    .await;
                    consecutive_errors += 1;
                    if consecutive_errors >= 3 {
                        break;
                    }
                }
            }
        }
    }

    let resolve_has_more = if resolves_attempted == MAX_RESOLVES_PER_PASS
        && !report.cooled_down
        && !transport_aborted
        && s.pinakes_epoch() == start_epoch
        && !s.is_scanning()
    {
        on_library_epoch(s, start_epoch, move |lib| {
            enabled(lib)
                && lib
                    .next_resolve_candidates(now_unix(), 1, catalogue_on)
                    .is_ok_and(|v| !v.is_empty())
        })
        .await
        .unwrap_or(false)
    } else {
        false
    };
    report.has_more = (bulk_full || isrc_full || resolve_has_more)
        && !report.cooled_down
        && !transport_aborted
        && s.pinakes_epoch() == start_epoch
        && !s.is_scanning();
    report
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SuggestedTagsResponse {
    pub tags: Vec<SuggestedTag>,
    pub credits: Vec<SuggestedCredit>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SuggestedStatusView {
    pub enabled: bool,
    pub catalogue_on: bool,
    #[serde(flatten)]
    pub counts: SuggestedStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cooldown_until: Option<i64>,
}

pub(crate) fn dedup_credits(tags: &[SuggestedTag]) -> Vec<SuggestedCredit> {
    let mut out: Vec<SuggestedCredit> = Vec::new();
    let mut seen = HashSet::new();
    for t in tags {
        if let Some(c) = &t.credit {
            let key = (c.provider.clone(), c.license.clone(), c.source_url.clone());
            if seen.insert(key) {
                out.push(c.clone());
            }
        }
    }
    out
}

/// `GET /v1/tags/suggested?uri=|track_id=|album_id=|artist_id=`
pub(crate) async fn list_for_item(
    State(s): State<Arc<NodeState>>,
    Query(r): Query<TagRef>,
) -> ApiResult<SuggestedTagsResponse> {
    let tags = on_library(&s, move |lib| suggested_for_ref(lib, &r))
        .await
        .ok_or_else(|| {
            ApiError::new(
                axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                "suggested tags task failed",
            )
        })??;
    let credits = dedup_credits(&tags);
    Ok(Json(SuggestedTagsResponse { tags, credits }))
}

/// `GET /v1/tags/suggested/status`
pub(crate) async fn status(
    State(s): State<Arc<NodeState>>,
    axum::Extension(c): axum::Extension<crate::accounts::Caller>,
) -> ApiResult<SuggestedStatusView> {
    let owner = c.role == crate::accounts::Role::Owner;
    let res = on_library(&s, move |lib| {
        let en = enabled(lib);
        let cat = cached_catalogue_on(lib);
        let counts = lib.suggested_tags_status(cat, owner);
        let now = now_unix();
        let cd = read_cooldown(lib);
        counts.map(|counts| SuggestedStatusView {
            enabled: en,
            catalogue_on: cat,
            counts,
            cooldown_until: (owner && cd > now).then_some(cd),
        })
    })
    .await
    .ok_or_else(|| {
        ApiError::new(
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            "status task failed",
        )
    })??;
    Ok(Json(res))
}
