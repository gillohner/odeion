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
const PINAKES_ISRC_MBIDS_PREFIX: &str = "pinakes.isrc.mbids.";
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

// ---- what is known of a song ------------------------------------------------------------------
//
// One answer to "which song is this" for every screen: the file's tags and MusicBrainz (the
// recording and its ISRCs), the person's own services (a track's ISRC) and Pinakes (the same song
// elsewhere). Joined only by an exact link, one MusicBrainz recording, or an ISRC that names one
// recording; never by title and artist, and never by a link Pinakes only calls probable.

/// Where the same song's links are kept, per song address ([`link_key`]).
const SONG_LINKS_PREFIX: &str = "song.links.";
/// When a recording's ISRCs were last asked for, also when it has none.
const REC_ASKED_PREFIX: &str = "mb.rec.at.";
/// How long a recording without ISRCs isn't asked about again.
const REC_AGAIN_SECS: i64 = 30 * 86_400;
/// How many recordings or ISRCs one MusicBrainz search asks about, and the most rows it answers.
const MB_BATCH: usize = 25;
const MB_ROWS: usize = 100;
/// Recordings one search may ask for: each answers one row.
const MB_RECORDINGS: usize = 80;
/// The library's own lookups leave MusicBrainz's next second to what someone is waiting for.
const LIBRARY_PACE: Duration = Duration::from_secs(2);

/// A link to the same song, as it was learned.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct SongLink {
    pub url: String,
    pub site: String,
    /// Only probably the same song: shown as that, never joins anything.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub maybe: bool,
    /// Who said so (`pinakes`, `tidal`, `qobuz`…).
    pub from: String,
}

/// The one recording an ISRC names in MusicBrainz; `None` for several, or when nobody looked yet.
pub(crate) fn sure_recording(lib: &Library, isrc: &str) -> Option<String> {
    pm_pubky::song_identity::unambiguous_recording(&cached_isrc_recordings(lib, isrc))
}

/// A recording's ISRCs that name it and no other recording.
pub(crate) fn sure_isrcs(lib: &Library, mbid: &str) -> Vec<String> {
    let Some(mbid) = norm_mbid(mbid) else {
        return Vec::new();
    };
    cached_recording_isrcs(lib, &mbid)
        .into_iter()
        .filter(|i| sure_recording(lib, i).as_deref() == Some(mbid.as_str()))
        .collect()
}

/// Keeps what `from` says about where the song `uri` is too, in place of what it said before (a
/// link it no longer names is gone).
pub(crate) fn keep_song_links(lib: &Library, uri: &str, from: &str, links: Vec<SongLink>) {
    let key = format!("{SONG_LINKS_PREFIX}{}", link_key(uri));
    let was = kept_song_links(lib, uri);
    let mut all: Vec<SongLink> = was.iter().filter(|l| l.from != from).cloned().collect();
    all.extend(links);
    if all == was {
        return;
    }
    if let Ok(json) = serde_json::to_string(&all) {
        let _ = lib.set_setting(&key, &json);
    }
}

/// Clears every Pinakes-owned link and ISRC recording declaration when switching servers.
pub(crate) fn forget_pinakes_links(lib: &Library) {
    for (key, json) in lib.settings_with_prefix(SONG_LINKS_PREFIX).unwrap_or_default() {
        let was: Vec<SongLink> = serde_json::from_str(&json).unwrap_or_default();
        let left: Vec<&SongLink> = was.iter().filter(|l| !l.from.starts_with("pinakes")).collect();
        if left.is_empty() {
            let _ = lib.delete_setting(&key);
        } else if let Ok(json) = serde_json::to_string(&left) {
            let _ = lib.set_setting(&key, &json);
        }
    }
    for (key, _) in lib
        .settings_with_prefix(PINAKES_ISRC_MBIDS_PREFIX)
        .unwrap_or_default()
    {
        let _ = lib.delete_setting(&key);
    }
}

fn kept_song_links(lib: &Library, uri: &str) -> Vec<SongLink> {
    lib.get_setting(&format!("{SONG_LINKS_PREFIX}{}", link_key(uri)))
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_str(&v).ok())
        .unwrap_or_default()
}

fn isrc_mbids_key(from: &str, norm_isrc: &str) -> String {
    if from == "pinakes" {
        format!("{PINAKES_ISRC_MBIDS_PREFIX}{norm_isrc}")
    } else {
        format!("{PINAKES_ISRC_MBIDS_PREFIX}{from}.{norm_isrc}")
    }
}

fn pinakes_isrc_mbids_for(lib: &Library, from: &str, isrc: &str) -> Vec<String> {
    let Some(norm_i) = validated_isrc(isrc) else {
        return Vec::new();
    };
    lib.get_setting(&isrc_mbids_key(from, &norm_i))
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_str::<Vec<String>>(&v).ok())
        .unwrap_or_default()
}

fn song_links_from(
    card: &pm_pubky::pinakes::Card,
    also_on: &[pm_pubky::pinakes::AlsoOn],
    from: &str,
) -> Vec<SongLink> {
    let link = |a: &pm_pubky::pinakes::AlsoOn, maybe: bool| SongLink {
        url: a.uri.clone(),
        site: a.site.clone().unwrap_or_else(|| "link".into()),
        maybe,
        from: from.into(),
    };
    also_on
        .iter()
        .map(|a| link(a, false))
        .chain(card.probable().iter().map(|a| link(a, true)))
        .filter(|l| !l.url.contains("://musicbrainz.org/"))
        .collect()
}

/// Keeps the links of a song's Pinakes card, the probable ones marked. A card about several
/// recordings says nothing sure.
pub(crate) fn keep_card_links(
    lib: &Library,
    uri: &str,
    card: &pm_pubky::pinakes::Card,
    also_on: &[pm_pubky::pinakes::AlsoOn],
) {
    if !card.is_ok() {
        return;
    }
    let claim = CardRecordingClaim::from_card(card, also_on);
    let links = song_links_from(card, also_on, "pinakes");
    let _ = keep_pinakes_links(lib, uri, "pinakes", &claim, links);
}

/// Validates and stores Pinakes links from an exact-key search (`pinakes-key`). Returns `false`
/// when rejected for a multi-recording or conflicting ISRC.
pub(crate) fn keep_key_cards(lib: &Library, uri: &str, cards: &[pm_pubky::pinakes::Card]) -> bool {
    let claim = CardRecordingClaim::from_cards(cards);
    let links = links_of_cards(cards);
    keep_pinakes_links(lib, uri, "pinakes-key", &claim, links)
}

/// The links of every card that carries one ISRC or recording: the cards' own, and the ones they name.
/// None when the cards are of several recordings: then the ISRC they share is no song's own.
pub(crate) fn links_of_cards(cards: &[pm_pubky::pinakes::Card]) -> Vec<SongLink> {
    let link = |url: &str, site: &Option<String>, maybe: bool| SongLink {
        url: url.into(),
        site: site.clone().unwrap_or_else(|| "link".into()),
        maybe,
        from: "pinakes-key".into(),
    };
    let sure = |c: &&pm_pubky::pinakes::Card| {
        c.is_ok()
            && c.type_.as_deref() == Some("MusicRecording")
            && !pm_pubky::song_identity::card_is_multi_recording(c)
    };
    let recordings: Vec<String> = cards
        .iter()
        .flat_map(|c| {
            let of_card = c.mbid.as_deref().and_then(norm_mbid);
            pm_pubky::song_identity::card_recordings(c)
                .into_iter()
                .chain(of_card)
        })
        .collect();
    if is_multi_recording(&recordings) {
        return Vec::new();
    }
    let mut out: Vec<SongLink> = Vec::new();
    for c in cards.iter().filter(sure) {
        out.push(link(&c.uri, &c.site, false));
        out.extend(c.also_on.iter().map(|a| link(&a.uri, &a.site, false)));
        out.extend(c.probable().iter().map(|a| link(&a.uri, &a.site, true)));
    }
    out.retain(|l| !l.url.contains("://musicbrainz.org/"));
    out.sort_by_key(|l| l.maybe);
    let mut seen = HashSet::new();
    out.retain(|l| seen.insert(link_key(&l.url)));
    out
}

fn mbids_from_was_val(val: Option<&serde_json::Value>) -> Vec<String> {
    val.and_then(|v| v.as_str())
        .into_iter()
        .flat_map(|s| s.split([';', ',']))
        .filter_map(norm_mbid)
        .collect()
}

fn mbids_from_also_on(also_on: &[pm_pubky::pinakes::AlsoOn]) -> Vec<String> {
    let mut out: Vec<String> = also_on
        .iter()
        .filter_map(|a| match MusicUri::parse(a.uri.trim()) {
            Ok(MusicUri::Recording { mbid }) => norm_mbid(&mbid.to_string()),
            _ => None,
        })
        .collect();
    out.sort();
    out.dedup();
    out
}

struct CardRecordingClaim {
    card_recs: Vec<String>,
    mbids: Vec<String>,
    also_recs: Vec<String>,
    was: Vec<String>,
    multi_card: bool,
}

impl CardRecordingClaim {
    fn from_resource(r: &pm_pubky::pinakes::ResourceDetail) -> Self {
        let mut claim = Self::from_card(&r.card, r.also_on());
        if let Some(m) = r.mbid().and_then(|m| norm_mbid(&m)) {
            if !claim.mbids.contains(&m) {
                claim.mbids.push(m);
            }
        }
        claim
            .was
            .extend(mbids_from_was_val(r.facts().extra.get("mbid_was")));
        claim.was.sort();
        claim.was.dedup();
        claim
    }

    fn from_card(card: &pm_pubky::pinakes::Card, also_on: &[pm_pubky::pinakes::AlsoOn]) -> Self {
        let card_recs = pm_pubky::song_identity::card_recordings(card);
        let facts = card.extra.get("facts");
        let mbids: Vec<String> = facts
            .and_then(|f| f.get("mbid"))
            .and_then(|v| v.as_str())
            .and_then(norm_mbid)
            .or_else(|| card.mbid.as_deref().and_then(norm_mbid))
            .into_iter()
            .collect();
        let also_recs = mbids_from_also_on(also_on);
        let was = mbids_from_was_val(
            facts
                .and_then(|f| f.get("mbid_was"))
                .or_else(|| card.extra.get("mbid_was")),
        );
        let multi_card = pm_pubky::song_identity::card_is_multi_recording(card);
        Self {
            card_recs,
            mbids,
            also_recs,
            was,
            multi_card,
        }
    }

    fn from_cards(cards: &[pm_pubky::pinakes::Card]) -> Self {
        let mut card_recs = Vec::new();
        let mut mbids = Vec::new();
        let mut also_on = Vec::new();
        let mut was = Vec::new();
        let mut multi_card = false;
        for c in cards.iter().filter(|c| c.is_ok()) {
            if pm_pubky::song_identity::card_is_multi_recording(c) {
                multi_card = true;
            }
            let one = Self::from_card(c, &c.also_on);
            card_recs.extend(one.card_recs);
            mbids.extend(one.mbids);
            also_on.extend(c.also_on.iter().cloned());
            was.extend(one.was);
        }
        card_recs.sort();
        card_recs.dedup();
        mbids.sort();
        mbids.dedup();
        was.sort();
        was.dedup();
        let also_recs = mbids_from_also_on(&also_on);
        let mut primary = card_recs.clone();
        primary.extend(mbids.iter().cloned());
        if is_multi_recording(&primary) {
            multi_card = true;
        }
        Self {
            card_recs,
            mbids,
            also_recs,
            was,
            multi_card,
        }
    }

    fn declared(&self) -> Vec<String> {
        let mut out = self.card_recs.clone();
        out.extend(self.mbids.iter().cloned());
        out.extend(self.was.iter().cloned());
        out.extend(self.also_recs.iter().cloned());
        out.sort();
        out.dedup();
        out
    }

    fn is_consistent(&self) -> bool {
        if self.multi_card {
            return false;
        }
        let declared = self.declared();
        declared.is_empty() || declared.iter().any(|m| self.matches(m))
    }

    fn matches(&self, want_mbid: &str) -> bool {
        let Some(want) = norm_mbid(want_mbid) else {
            return true;
        };
        if self.multi_card || self.declared().is_empty() {
            return false;
        }
        let was_ok = || self.was.iter().any(|m| m == &want);
        if is_multi_recording(&self.also_recs) && !was_ok() {
            return false;
        }
        if !self.card_recs.is_empty() && !self.card_recs.iter().any(|m| m == &want) && !was_ok() {
            return false;
        }
        if !self.mbids.is_empty() && !self.mbids.iter().any(|m| m == &want) && !was_ok() {
            return false;
        }
        self.also_recs.is_empty() || self.also_recs.iter().any(|m| m == &want) || was_ok()
    }
}

/// Whether a Pinakes card's declared recording identity is known and agrees with `want_mbid`.
pub(crate) fn resource_matches_recording(r: &pm_pubky::pinakes::ResourceDetail, want_mbid: &str) -> bool {
    CardRecordingClaim::from_resource(r).matches(want_mbid)
}

/// Single ISRC recording check and storage path for every Pinakes link writer (`keep_card`,
/// `keep_card_links`, `keep_key_cards`).
fn keep_pinakes_links(
    lib: &Library,
    uri: &str,
    from: &str,
    claim: &CardRecordingClaim,
    links: Vec<SongLink>,
) -> bool {
    let track = matches!(
        MusicUri::parse(uri.trim()),
        Ok(MusicUri::Recording { .. } | MusicUri::Isrc { .. })
    ) || parse_service_track(uri).is_some();
    if !track {
        return false;
    }
    if !claim.is_consistent() {
        if let Ok(MusicUri::Isrc { isrc }) = MusicUri::parse(uri.trim()) {
            if is_multi_recording(&claim.card_recs) {
                save_isrc_recordings(lib, &isrc.to_string(), &claim.card_recs);
            }
        }
        keep_song_links(lib, uri, from, Vec::new());
        return false;
    }
    if let Ok(MusicUri::Isrc { isrc }) = MusicUri::parse(uri.trim()) {
        let code = isrc.to_string();
        if is_multi_recording_isrc(lib, &code) {
            keep_song_links(lib, uri, from, Vec::new());
            return false;
        }
        let declared = claim.declared();
        if let Some(sure) = sure_recording(lib, &code) {
            if !(links.is_empty() && declared.is_empty()) && !claim.matches(&sure) {
                return false;
            }
        }
        let key = isrc_mbids_key(from, &code);
        if declared.is_empty() {
            let _ = lib.delete_setting(&key);
        } else if let Ok(json) = serde_json::to_string(&declared) {
            let _ = lib.set_setting(&key, &json);
        }
    }
    keep_song_links(lib, uri, from, links);
    true
}

/// Keeps what a full Pinakes read says of a song: its links, and a recording's ISRCs.
pub(crate) fn keep_card(lib: &Library, uri: &str, r: &pm_pubky::pinakes::ResourceDetail) {
    if !r.card.is_ok() {
        return;
    }
    let claim = CardRecordingClaim::from_resource(r);
    let links = song_links_from(&r.card, r.also_on(), "pinakes");
    let _ = keep_pinakes_links(lib, uri, "pinakes", &claim, links);
    if let Ok(MusicUri::Recording { mbid }) = MusicUri::parse(uri.trim()) {
        save_recording_isrcs(lib, &mbid.to_string(), &r.isrcs());
    }
}

/// The addresses a song goes by here: its own link, its MusicBrainz recording, and the ISRCs that
/// name only this song.
pub(crate) fn song_addresses(lib: &Library, uri: &str) -> Vec<String> {
    let own = link_key(uri);
    let known = cached_link_identity(lib, &own);
    let (mut rec, mut isrcs) = (None, Vec::new());
    match MusicUri::parse(&own) {
        Ok(MusicUri::Recording { mbid }) => rec = norm_mbid(&mbid.to_string()),
        Ok(MusicUri::Isrc { isrc }) => isrcs.push(isrc.to_string()),
        _ => {
            rec = known.mbid.filter(|_| !known.ambiguous);
            isrcs.extend(known.isrc);
        }
    }
    let rec = rec.or_else(|| isrcs.first().and_then(|i| sure_recording(lib, i)));
    if let Some(r) = &rec {
        isrcs.extend(sure_isrcs(lib, r));
    }
    isrcs.retain(|i| {
        !is_multi_recording_isrc(lib, i)
            && rec
                .as_ref()
                .is_none_or(|r1| sure_recording(lib, i).is_none_or(|r2| &r2 == r1))
    });
    let mut out = vec![own];
    let of_rec = rec.map(|r| format!("https://musicbrainz.org/recording/{r}"));
    let of_isrc = isrcs
        .into_iter()
        .map(|i| format!("https://musicbrainz.org/isrc/{i}"));
    for a in of_rec.into_iter().chain(of_isrc) {
        if !out.contains(&a) {
            out.push(a);
        }
    }
    out
}

/// Single reading check for Pinakes ISRC links: when `rec` is known, only links whose card
/// declared a matching recording may be shown as sure; when `rec` is unknown, only multi-recording
/// ISRCs are excluded.
pub(crate) fn isrc_pinakes_links_fit(lib: &Library, from: &str, isrc: &str, rec: Option<&str>) -> bool {
    if is_multi_recording_isrc(lib, isrc) {
        return false;
    }
    let Some(r1) = rec.and_then(norm_mbid) else {
        return true;
    };
    pinakes_isrc_mbids_for(lib, from, isrc).iter().any(|m| m == &r1)
}

/// Every link kept for a song, sure ones first, each address once.
#[cfg(test)]
pub(crate) fn known_song_links(lib: &Library, uri: &str) -> Vec<SongLink> {
    known_song_links_for(lib, uri, None)
}

/// Every link kept for a song, filtering out ISRC links whose declared recording is absent or does
/// not match `expected_recording` (or the song's own recording address) when known.
pub(crate) fn known_song_links_for(
    lib: &Library,
    uri: &str,
    expected_recording: Option<&str>,
) -> Vec<SongLink> {
    let addresses = song_addresses(lib, uri);
    let rec = addresses
        .iter()
        .find_map(|a| {
            if let Ok(MusicUri::Recording { mbid }) = MusicUri::parse(a) {
                norm_mbid(&mbid.to_string())
            } else {
                None
            }
        })
        .or_else(|| expected_recording.and_then(norm_mbid));
    // (what was kept for an ISRC of several recordings is of any of them)
    let several = |a: &String| {
        let isrc = a.strip_prefix("https://musicbrainz.org/isrc/");
        isrc.is_some_and(|i| is_multi_recording_isrc(lib, i))
    };
    let mut all: Vec<SongLink> = addresses
        .iter()
        .filter(|a| !several(a))
        .flat_map(|a| {
            let mut links = kept_song_links(lib, a);
            if let Some(isrc) = a.strip_prefix("https://musicbrainz.org/isrc/") {
                links.retain(|l| {
                    !l.from.starts_with("pinakes")
                        || isrc_pinakes_links_fit(lib, &l.from, isrc, rec.as_deref())
                });
            }
            links
        })
        .collect();
    all.sort_by_key(|l| l.maybe);
    let mut seen: HashSet<String> = addresses.into_iter().collect();
    all.retain(|l| seen.insert(link_key(&l.url)));
    all
}

/// The keys a search row joins other sources' rows by, beside its own: the recording its ISRC
/// names, the ISRCs its recording has, and the song's own pages on the services.
pub(crate) fn add_song_keys(lib: &Library, hits: &mut [crate::search::SearchHit]) {
    for h in hits.iter_mut().filter(|h| h.kind == "song") {
        let mut addresses: Vec<String> = Vec::new();
        for k in &h.keys {
            if let Some(m) = k.strip_prefix("mb:") {
                addresses.push(format!("https://musicbrainz.org/recording/{m}"));
            } else if let Some(i) = k.strip_prefix("isrc:") {
                addresses.push(format!("https://musicbrainz.org/isrc/{i}"));
            }
        }
        addresses.extend(h.page.clone().filter(|p| parse_service_track(p).is_some()));
        let expected_recording = addresses.iter().find_map(|a| match MusicUri::parse(a) {
            Ok(MusicUri::Recording { mbid }) => norm_mbid(&mbid.to_string()),
            _ => None,
        });
        let mut keys = Vec::new();
        for a in &addresses {
            for known in song_addresses(lib, a) {
                keys.push(match known.strip_prefix("https://musicbrainz.org/") {
                    Some(m) => match m.split_once('/') {
                        Some(("recording", r)) => format!("mb:{r}"),
                        Some((_, i)) => format!("isrc:{i}"),
                        None => continue,
                    },
                    None => format!("link:{known}"),
                });
            }
            keys.extend(
                known_song_links_for(lib, a, expected_recording.as_deref())
                    .into_iter()
                    .filter(|l| !l.maybe && parse_service_track(&l.url).is_some())
                    .map(|l| format!("link:{}", link_key(&l.url))),
            );
        }
        for k in keys {
            if !h.keys.contains(&k) {
                h.keys.push(k);
            }
        }
    }
}

/// The ISRCs of search rows nobody asked MusicBrainz about yet: asked now, in one request, so that
/// the next search joins them with the library.
pub(crate) fn learn_isrcs_of(s: &Arc<NodeState>, hits: &[crate::search::SearchHit]) {
    let mut ask: Vec<String> = Vec::new();
    {
        let lib = s.library.lock().expect("library poisoned");
        for h in hits.iter().filter(|h| h.kind == "song") {
            for i in h.keys.iter().filter_map(|k| k.strip_prefix("isrc:")) {
                let new = !ask.iter().any(|a| a == i) && !has_cached_isrc_recordings(&lib, i);
                if new && ask.len() < MB_BATCH && can_try_now(&format!("mb:{i}")) {
                    ask.push(i.to_string());
                }
            }
        }
    }
    if ask.is_empty() {
        return;
    }
    let s = s.clone();
    tokio::spawn(async move {
        let ok = match mb_client_if_active(&s) {
            Some(mb) => ask_isrcs(&s, &mb, &ask).await,
            None => false,
        };
        for i in &ask {
            finish_try(&format!("mb:{i}"), ok);
        }
    });
}

/// One MusicBrainz search (`query` on recordings) as (recording, its ISRCs); `None` when it didn't
/// answer, or has more rows than it sends at once.
async fn mb_recordings(
    mb: &pm_library::musicbrainz::MusicBrainzClient,
    field: &str,
    ids: &[String],
) -> Option<Vec<(String, Vec<String>)>> {
    let query = format!("{field}:({})", ids.join(" OR "));
    let limit = MB_ROWS.to_string();
    let v = mb
        .get_json(
            "recording",
            &[("query", query.as_str()), ("limit", limit.as_str())],
        )
        .await
        .inspect_err(|e| tracing::debug!("MusicBrainz recordings by {field}: {e}"))
        .ok()??;
    let rows = v["recordings"].as_array()?;
    if v["count"].as_u64()? > rows.len() as u64 {
        return None;
    }
    Some(
        rows.iter()
            .filter_map(|r| {
                let isrcs = r["isrcs"].as_array().into_iter().flatten();
                let isrcs = isrcs.filter_map(|i| validated_isrc(i.as_str()?)).collect();
                Some((norm_mbid(r["id"].as_str()?)?, isrcs))
            })
            .collect(),
    )
}

/// Asks which recordings have these ISRCs ([`MB_BATCH`] at most) and keeps it, several included:
/// that is what says an ISRC joins none.
async fn ask_isrcs(s: &NodeState, mb: &pm_library::musicbrainz::MusicBrainzClient, isrcs: &[String]) -> bool {
    let found = match mb_recordings(mb, "isrc", isrcs).await {
        Some(f) => f,
        // (too many rows for one answer: one by one)
        None => {
            let mut all = true;
            for i in isrcs {
                let Ok(code) = pm_model::Isrc::parse(i) else {
                    continue;
                };
                match mb.recordings_by_isrc(&code).await {
                    Ok(recs) => {
                        let recs: Vec<String> = recs.iter().map(|m| m.to_string().to_lowercase()).collect();
                        save_isrc_recordings(&s.library.lock().expect("library poisoned"), i, &recs);
                    }
                    Err(_) => {
                        all = false;
                        break;
                    }
                }
            }
            return all;
        }
    };
    let lib = s.library.lock().expect("library poisoned");
    for i in isrcs {
        let recs: Vec<String> = found
            .iter()
            .filter(|(_, of)| of.contains(i))
            .map(|(r, _)| r.clone())
            .collect();
        save_isrc_recordings(&lib, i, &recs);
    }
    true
}

/// Learns the ISRCs of recordings ([`MB_RECORDINGS`] at most) and whether each names only one.
async fn learn_recordings(
    s: &NodeState,
    mb: &pm_library::musicbrainz::MusicBrainzClient,
    recs: &[String],
) -> bool {
    let (ask, now) = {
        let lib = s.library.lock().expect("library poisoned");
        let now = pm_library::db::now_unix();
        let ask: Vec<String> = recs
            .iter()
            .filter(|r| !isrcs_asked(&lib, r, now))
            .cloned()
            .collect();
        (ask, now)
    };
    if !ask.is_empty() {
        let Some(found) = mb_recordings(mb, "rid", &ask).await else {
            return false;
        };
        let lib = s.library.lock().expect("library poisoned");
        for r in &ask {
            if let Some((_, isrcs)) = found.iter().find(|(m, _)| m == r) {
                save_recording_isrcs(&lib, r, isrcs);
            }
            let _ = lib.set_setting(&format!("{REC_ASKED_PREFIX}{r}"), &now.to_string());
        }
    }
    let unsure: Vec<String> = {
        let lib = s.library.lock().expect("library poisoned");
        let mut all: Vec<String> = recs
            .iter()
            .flat_map(|r| cached_recording_isrcs(&lib, r))
            .collect();
        all.sort();
        all.dedup();
        all.retain(|i| !has_cached_isrc_recordings(&lib, i));
        all
    };
    for chunk in unsure.chunks(MB_BATCH) {
        if !ask_isrcs(s, mb, chunk).await {
            return false;
        }
    }
    true
}

fn isrcs_asked(lib: &Library, mbid: &str, now: i64) -> bool {
    let at = lib
        .get_setting(&format!("{REC_ASKED_PREFIX}{mbid}"))
        .ok()
        .flatten();
    at.and_then(|v| v.parse::<i64>().ok())
        .is_some_and(|at| now - at < REC_AGAIN_SECS || !cached_recording_isrcs(lib, mbid).is_empty())
}

/// A recording's sure ISRCs, asked of MusicBrainz when nobody did yet; waited for `wait` long, a
/// later answer is there for the next look.
pub(crate) async fn isrcs_of_recording(s: &Arc<NodeState>, mbid: &str, wait: Duration) -> Vec<String> {
    let Some(mbid) = norm_mbid(mbid) else {
        return Vec::new();
    };
    let known = || {
        let lib = s.library.lock().expect("library poisoned");
        let asked = isrcs_asked(&lib, &mbid, pm_library::db::now_unix());
        let of = cached_recording_isrcs(&lib, &mbid);
        let done = asked && of.iter().all(|i| has_cached_isrc_recordings(&lib, i));
        (done, sure_isrcs(&lib, &mbid))
    };
    let (done, sure) = known();
    let key = format!("rec:{mbid}");
    if done || !can_try_now(&key) {
        return sure;
    }
    let (st, m) = (s.clone(), mbid.clone());
    let asked = tokio::spawn(async move {
        let ok = match mb_client_if_active(&st) {
            Some(mb) => learn_recordings(&st, &mb, std::slice::from_ref(&m)).await,
            None => false,
        };
        finish_try(&format!("rec:{m}"), ok);
    });
    let _ = tokio::time::timeout(wait, asked).await;
    known().1
}

/// Learns the ISRCs of the library's songs, so that they meet the services' songs in search and on
/// their pages: the files' own ISRC tags first, then MusicBrainz, many recordings a request and kept
/// for good. `false`: MusicBrainz didn't answer, the rest waits for the next time.
pub(crate) async fn learn_library(s: &NodeState, pace: Duration) -> bool {
    if s.is_scanning() {
        return false;
    }
    let lib = s.library.clone();
    let listed = tokio::task::spawn_blocking(move || {
        library_recordings_to_learn(&lib.lock().expect("library poisoned")).unwrap_or_default()
    });
    let todo = listed.await.unwrap_or_default();
    if todo.is_empty() {
        return true;
    }
    let Some(mb) = mb_client_paced(s, pace) else {
        return false;
    };
    for batch in todo.chunks(MB_RECORDINGS) {
        if s.is_scanning() || !learn_recordings(s, &mb, batch).await {
            return false;
        }
    }
    true
}

/// The library's recordings MusicBrainz still has to be asked about (their ISRCs, or whether one of
/// those names several recordings). Keeps the ISRCs the files themselves carry on the way.
fn library_recordings_to_learn(lib: &Library) -> pm_library::Result<Vec<String>> {
    let now = pm_library::db::now_unix();
    let kept = |prefix: &str| -> pm_library::Result<HashMap<String, String>> {
        let rows = lib.settings_with_prefix(prefix)?;
        Ok(rows
            .into_iter()
            .filter_map(|(k, v)| Some((k.strip_prefix(prefix)?.to_string(), v)))
            .collect())
    };
    let (asked, isrcs) = (kept(REC_ASKED_PREFIX)?, kept(MB_REC_ISRCS_PREFIX)?);
    let (named, nameless) = (kept(MB_ISRC_RECS_PREFIX)?, kept(MB_ISRC_EMPTY_AT_PREFIX)?);
    let list = |v: &String| serde_json::from_str::<Vec<String>>(v).unwrap_or_default();
    let looked_up = |i: &String| {
        let empty_at = nameless.get(i).and_then(|v| v.parse::<i64>().ok());
        named.get(i).is_some_and(|v| !list(v).is_empty())
            || empty_at.is_some_and(|at| now - at < EMPTY_RESULT_TTL_SECS)
    };
    let (mut todo, mut seen) = (Vec::new(), HashSet::new());
    for (rec, tag) in lib.recordings_with_isrc()? {
        let Some(rec) = norm_mbid(&rec) else { continue };
        let mut of = isrcs.get(&rec).map(list).unwrap_or_default();
        if let Some(i) = tag
            .as_deref()
            .and_then(validated_isrc)
            .filter(|i| !of.contains(i))
        {
            save_recording_isrcs(lib, &rec, std::slice::from_ref(&i));
            of.push(i);
        }
        let asked_at = asked.get(&rec).and_then(|v| v.parse::<i64>().ok());
        let done = asked_at.is_some_and(|at| !of.is_empty() || now - at < REC_AGAIN_SECS);
        if !(done && of.iter().all(looked_up)) && seen.insert(rec.clone()) {
            todo.push(rec);
        }
    }
    Ok(todo)
}

/// Keeps `learn_library` going in the background.
pub fn spawn(s: &Arc<NodeState>) {
    let s = s.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(30)).await;
        loop {
            // (all done: new songs wait an hour at most; MusicBrainz busy, or a scan: ten minutes)
            let done = learn_library(&s, LIBRARY_PACE).await;
            tokio::time::sleep(Duration::from_secs(if done { 3600 } else { 600 })).await;
        }
    });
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
    // (an ISRC that turned out to name several recordings takes back what was kept before that)
    let several = isrc.as_deref().is_some_and(|i| is_multi_recording_isrc(lib, i));
    let mbid = if ambiguous || several {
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
        let isrc_uri = format!("https://musicbrainz.org/isrc/{norm_i}");
        if is_multi_recording(&clean) {
            keep_song_links(lib, &isrc_uri, "pinakes", Vec::new());
            keep_song_links(lib, &isrc_uri, "pinakes-key", Vec::new());
        } else if let Some(sure) = clean.first() {
            for from in ["pinakes", "pinakes-key"] {
                if !pinakes_isrc_mbids_for(lib, from, &norm_i).is_empty()
                    && !isrc_pinakes_links_fit(lib, from, &norm_i, Some(sure))
                {
                    keep_song_links(lib, &isrc_uri, from, Vec::new());
                }
            }
        }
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
            // (a song identified without an ID in its tags)
            if let Ok(list) = lib.tracks_by_canonical(&MusicUri::Recording { mbid }) {
                push(list.into_iter().filter(|t| t.recording() == Some(mbid)).collect());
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
    mb_client_paced(s, Duration::from_secs(1))
}

fn mb_client_paced(s: &NodeState, pace: Duration) -> Option<pm_library::musicbrainz::MusicBrainzClient> {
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
    cfg.min_interval = pace;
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
