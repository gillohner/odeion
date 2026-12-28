//! Unified song suggestion scoring, multi-source merging, artist cap (at most 2 per artist),
//! already-present / dismissed filtering, and 10-at-a-time pagination for both hand-made and
//! smart collections (`pm-api` and `pm-offline`).

use crate::smart_rules::norm_url;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub const SUGGESTED_SONGS_PAGE_SIZE: usize = 10;
pub const MAX_SUGGESTED_PER_ARTIST: usize = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SuggestionSource {
    SharedTagFollowing,
    SharedTagYours,
    SharedTagNetwork,
    TidalRadio,
    SimilarLibrary,
    LastfmSimilar,
    ListenbrainzRec,
    MoreByArtist,
    CollectionSeedTag,
}

impl SuggestionSource {
    fn reason_priority(self) -> u8 {
        match self {
            Self::SharedTagFollowing => 9,
            Self::SharedTagYours => 8,
            Self::SharedTagNetwork => 7,
            Self::TidalRadio => 6,
            Self::SimilarLibrary => 5,
            Self::LastfmSimilar => 4,
            Self::ListenbrainzRec => 3,
            Self::MoreByArtist => 2,
            Self::CollectionSeedTag => 1,
        }
    }
}

#[derive(Debug, Clone)]
pub struct SongCandidate {
    pub uri: String,
    pub title: String,
    pub artist: String,
    pub album: Option<String>,
    pub image: Option<String>,
    pub duration_ms: Option<u64>,
    pub track_id: Option<i64>,
    pub stream_uri: Option<String>,
    pub plays_from: Option<String>,
    pub source: SuggestionSource,
    pub reason: String,
    pub weight: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RankedSong {
    pub uri: String,
    pub title: String,
    pub artist: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream_uri: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plays_from: Option<String>,
    pub reason: String,
    pub sources_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct SongSuggestionsPage {
    pub items: Vec<RankedSong>,
    pub total: usize,
    pub offset: usize,
    pub has_more: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_offset: Option<usize>,
}

/// Normalize free-form song/artist text into alphanumeric lowercase tokens for deduplication.
fn clean_tokens(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_space = true;
    for ch in raw.chars() {
        if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
            prev_space = false;
        } else if !prev_space {
            out.push(' ');
            prev_space = true;
        }
    }
    out.trim().to_string()
}

/// Primary artist key for enforcing max-2-per-artist even across `"Artist feat. Guest"` variants.
pub fn primary_artist_key(artist: &str) -> String {
    let lower = artist.trim().to_lowercase();
    let mut head = lower.as_str();
    for sep in [
        " feat.",
        " feat ",
        " featuring ",
        " ft.",
        " ft ",
        " x ",
        " & ",
        ",",
    ] {
        if let Some((left, _)) = head.split_once(sep) {
            head = left;
        }
    }
    let clean = clean_tokens(head);
    if clean.is_empty() {
        clean_tokens(&lower)
    } else {
        clean
    }
}

/// Stable deduplication key combining song title and primary artist across local/streaming/Nexus items.
pub fn song_dedup_key(title: &str, artist: &str) -> String {
    let t = clean_tokens(title);
    let a = primary_artist_key(artist);
    if t.is_empty() || a.is_empty() {
        String::new()
    } else {
        format!("{t}\x1f{a}")
    }
}

/// Canonical exclusion key for a URI (`track:<id>` preserved lowercase; URLs normalized via `norm_url`).
pub fn uri_key(uri: &str) -> String {
    let trimmed = uri.trim();
    if trimmed.starts_with("track:") || trimmed.starts_with("library:") {
        trimmed.to_ascii_lowercase()
    } else {
        norm_url(trimmed)
    }
}

struct AccSong {
    best_uri: String,
    best_uri_rank: u8,
    title: String,
    artist: String,
    album: Option<String>,
    image: Option<String>,
    duration_ms: Option<u64>,
    track_id: Option<i64>,
    stream_uri: Option<String>,
    plays_from: Option<String>,
    source_weights: HashMap<SuggestionSource, f64>,
    best_reason: (f64, u8, String),
}

fn uri_quality(c: &SongCandidate) -> u8 {
    let mut score = 0;
    if c.track_id.is_some() {
        score += 4;
    }
    if c.uri.starts_with("https://") {
        score += 2;
    }
    if c.stream_uri.is_some() {
        score += 1;
    }
    score
}

/// Merge multi-source candidates, filter already-present and dismissed songs, enforce at most
/// [`MAX_SUGGESTED_PER_ARTIST`] songs per artist across the list, and return the requested page.
pub fn rank_song_suggestions(
    candidates: Vec<SongCandidate>,
    exclude_uris: &HashSet<String>,
    exclude_song_keys: &HashSet<String>,
    dismissed_uris: &HashSet<String>,
    offset: usize,
    limit: usize,
) -> SongSuggestionsPage {
    let mut blocked_uris: HashSet<String> = exclude_uris.iter().map(|u| uri_key(u)).collect();
    for u in dismissed_uris {
        blocked_uris.insert(uri_key(u));
    }

    let mut accs: HashMap<String, AccSong> = HashMap::new();
    for c in candidates {
        let title = c.title.trim().to_string();
        if title.is_empty() || c.uri.trim().is_empty() || c.reason.trim().is_empty() {
            continue;
        }
        // Only playable songs belong in suggestions.
        if c.track_id.is_none() && c.stream_uri.is_none() && c.plays_from.is_none() {
            continue;
        }
        let ukey = uri_key(&c.uri);
        if blocked_uris.contains(&ukey) {
            continue;
        }
        if let Some(tid) = c.track_id {
            if blocked_uris.contains(&format!("track:{tid}")) {
                continue;
            }
        }
        if let Some(su) = c.stream_uri.as_deref() {
            if blocked_uris.contains(&uri_key(su)) {
                continue;
            }
        }
        let skey = song_dedup_key(&title, &c.artist);
        if !skey.is_empty() && exclude_song_keys.contains(&skey) {
            continue;
        }
        let merge_key = if !skey.is_empty() {
            format!("song:{skey}")
        } else {
            format!("uri:{ukey}")
        };
        let q = uri_quality(&c);
        let r_pri = c.source.reason_priority();
        match accs.get_mut(&merge_key) {
            Some(ent) => {
                if q > ent.best_uri_rank {
                    ent.best_uri_rank = q;
                    ent.best_uri = c.uri.clone();
                }
                if ent.track_id.is_none() {
                    ent.track_id = c.track_id;
                }
                if ent.stream_uri.is_none() {
                    ent.stream_uri = c.stream_uri.clone();
                }
                if ent.plays_from.is_none() {
                    ent.plays_from = c.plays_from.clone();
                }
                if ent.album.is_none() {
                    ent.album = c.album.clone();
                }
                if ent.image.is_none() {
                    ent.image = c.image.clone();
                }
                if ent.duration_ms.is_none() {
                    ent.duration_ms = c.duration_ms;
                }
                if ent.artist.is_empty() && !c.artist.trim().is_empty() {
                    ent.artist = c.artist.trim().to_string();
                }
                ent.source_weights
                    .entry(c.source)
                    .and_modify(|w| {
                        if c.weight > *w {
                            *w = c.weight;
                        }
                    })
                    .or_insert(c.weight);
                if (c.weight > ent.best_reason.0 + 0.15)
                    || ((c.weight - ent.best_reason.0).abs() <= 0.15 && r_pri > ent.best_reason.1)
                {
                    ent.best_reason = (c.weight, r_pri, c.reason);
                }
            }
            None => {
                let mut sw = HashMap::new();
                sw.insert(c.source, c.weight);
                accs.insert(
                    merge_key,
                    AccSong {
                        best_uri: c.uri,
                        best_uri_rank: q,
                        title,
                        artist: c.artist.trim().to_string(),
                        album: c.album,
                        image: c.image,
                        duration_ms: c.duration_ms,
                        track_id: c.track_id,
                        stream_uri: c.stream_uri,
                        plays_from: c.plays_from,
                        source_weights: sw,
                        best_reason: (c.weight, r_pri, c.reason),
                    },
                );
            }
        }
    }

    let mut scored: Vec<(f64, usize, u8, RankedSong)> = accs
        .into_values()
        .map(|ent| {
            let sources_count = ent.source_weights.len();
            let base: f64 = ent.source_weights.values().sum();
            let consensus = 2.5 * (sources_count.saturating_sub(1) as f64);
            let local_bonus = if ent.track_id.is_some() { 0.2 } else { 0.0 };
            let total = base + consensus + local_bonus;
            let local_flag = u8::from(ent.track_id.is_some());
            (
                total,
                sources_count,
                local_flag,
                RankedSong {
                    uri: ent.best_uri,
                    title: ent.title,
                    artist: ent.artist,
                    album: ent.album,
                    image: ent.image,
                    duration_ms: ent.duration_ms,
                    track_id: ent.track_id,
                    stream_uri: ent.stream_uri,
                    plays_from: ent.plays_from,
                    reason: ent.best_reason.2,
                    sources_count,
                },
            )
        })
        .collect();

    scored.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| b.2.cmp(&a.2))
            .then_with(|| a.3.title.cmp(&b.3.title))
            .then_with(|| a.3.uri.cmp(&b.3.uri))
    });

    // Enforce max 2 songs per primary artist across the entire ranked pool.
    let mut artist_counts: HashMap<String, usize> = HashMap::new();
    let mut capped: Vec<RankedSong> = Vec::with_capacity(scored.len());
    for (_, _, _, song) in scored {
        let akey = primary_artist_key(&song.artist);
        if !akey.is_empty() {
            let cnt = artist_counts.entry(akey).or_default();
            if *cnt >= MAX_SUGGESTED_PER_ARTIST {
                continue;
            }
            *cnt += 1;
        }
        capped.push(song);
    }

    let page_limit = limit.clamp(1, 50);
    let total = capped.len();
    let safe_offset = if total == 0 {
        0
    } else if offset >= total {
        offset % total
    } else {
        offset
    };
    let end = (safe_offset + page_limit).min(total);
    let items = if safe_offset < end {
        capped[safe_offset..end].to_vec()
    } else {
        Vec::new()
    };
    let has_more = total > page_limit;
    let next_offset = if has_more {
        Some(if end < total { end } else { 0 })
    } else {
        None
    };
    SongSuggestionsPage {
        items,
        total,
        offset: safe_offset,
        has_more,
        next_offset,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cand(
        uri: &str,
        title: &str,
        artist: &str,
        source: SuggestionSource,
        weight: f64,
        reason: &str,
    ) -> SongCandidate {
        SongCandidate {
            uri: uri.into(),
            title: title.into(),
            artist: artist.into(),
            album: None,
            image: None,
            duration_ms: Some(180_000),
            track_id: uri.strip_prefix("track:").and_then(|n| n.parse().ok()),
            stream_uri: uri.starts_with("https://listen.tidal.com/").then(|| uri.into()),
            plays_from: Some(
                if uri.starts_with("track:") {
                    "library"
                } else {
                    "tidal"
                }
                .into(),
            ),
            source,
            reason: reason.into(),
            weight,
        }
    }

    #[test]
    fn consensus_outranks_single_source_caps_artists_and_excludes_present_and_dismissed() {
        let exclude_uris = HashSet::from(["https://musicbrainz.org/recording/already-in".to_string()]);
        let exclude_keys = HashSet::from([song_dedup_key("Already Here", "Known Artist")]);
        let dismissed = HashSet::from(["track:99".to_string()]);

        let candidates = vec![
            // Same song found by BOTH Followed Tag and TIDAL Radio -> consensus boosts above higher single weight!
            cand(
                "https://listen.tidal.com/track/100",
                "Dub Horizon",
                "Burial",
                SuggestionSource::TidalRadio,
                3.0,
                "TIDAL radio after “Archangel”",
            ),
            cand(
                "track:10",
                "Dub Horizon",
                "Burial",
                SuggestionSource::SharedTagFollowing,
                3.2,
                "#dub by Ana, like 4 songs here",
            ),
            // Strong single source, still below multi-source consensus (3.0 + 3.2 + 2.5 = 8.7 > 6.0)
            cand(
                "track:11",
                "Solo Strong",
                "Overmono",
                SuggestionSource::SimilarLibrary,
                6.0,
                "Sounds like “Arp”",
            ),
            // 3 songs by Same Artist -> only 2 allowed
            cand(
                "track:21",
                "One",
                "Boards of Canada",
                SuggestionSource::MoreByArtist,
                4.0,
                "More by Boards of Canada",
            ),
            cand(
                "track:22",
                "Two",
                "Boards of Canada feat. Guest",
                SuggestionSource::MoreByArtist,
                3.9,
                "More by Boards of Canada",
            ),
            cand(
                "track:23",
                "Three",
                "Boards of Canada",
                SuggestionSource::MoreByArtist,
                3.8,
                "More by Boards of Canada",
            ),
            // Should be filtered out (already in collection by title+artist, URI, or dismissed)
            cand(
                "track:50",
                "Already Here",
                "Known Artist",
                SuggestionSource::MoreByArtist,
                9.0,
                "More by Known Artist",
            ),
            cand(
                "https://musicbrainz.org/recording/already-in",
                "Duplicate URI",
                "Someone",
                SuggestionSource::SharedTagYours,
                9.0,
                "#dub, like 2 songs here",
            ),
            cand(
                "track:99",
                "Dismissed Song",
                "Someone",
                SuggestionSource::SharedTagYours,
                9.0,
                "#dub, like 2 songs here",
            ),
            // Unplayable candidate (no track_id, stream_uri, or plays_from) must never appear
            SongCandidate {
                uri: "https://musicbrainz.org/recording/unplayable".into(),
                title: "Unplayable".into(),
                artist: "Ghost".into(),
                album: None,
                image: None,
                duration_ms: None,
                track_id: None,
                stream_uri: None,
                plays_from: None,
                source: SuggestionSource::SharedTagNetwork,
                reason: "#dub in network".into(),
                weight: 10.0,
            },
        ];

        let page = rank_song_suggestions(
            candidates,
            &exclude_uris,
            &exclude_keys,
            &dismissed,
            0,
            SUGGESTED_SONGS_PAGE_SIZE,
        );
        assert_eq!(page.items[0].title, "Dub Horizon");
        assert_eq!(page.items[0].sources_count, 2);
        assert_eq!(page.items[0].track_id, Some(10));
        assert_eq!(
            page.items[0].stream_uri.as_deref(),
            Some("https://listen.tidal.com/track/100")
        );
        assert_eq!(page.items[0].reason, "#dub by Ana, like 4 songs here");

        let boc_count = page
            .items
            .iter()
            .filter(|i| primary_artist_key(&i.artist) == "boards of canada")
            .count();
        assert_eq!(boc_count, 2, "at most 2 songs per artist: {:?}", page.items);
        assert!(
            !page.items.iter().any(|i| matches!(
                i.title.as_str(),
                "Already Here" | "Duplicate URI" | "Dismissed Song" | "Unplayable"
            )),
            "filtered items must stay excluded: {:?}",
            page.items
        );
    }

    #[test]
    fn paginates_ten_at_a_time_and_wraps_on_show_others() {
        let candidates: Vec<SongCandidate> = (1..=15)
            .map(|i| {
                cand(
                    &format!("track:{i}"),
                    &format!("Track {i:02}"),
                    &format!("Artist {i}"),
                    SuggestionSource::MoreByArtist,
                    10.0 - (i as f64) * 0.1,
                    &format!("More by Artist {i}"),
                )
            })
            .collect();
        let empty = HashSet::new();
        let p1 = rank_song_suggestions(candidates.clone(), &empty, &empty, &empty, 0, 10);
        assert_eq!(p1.items.len(), 10);
        assert!(p1.has_more);
        assert_eq!(p1.next_offset, Some(10));

        let p2 = rank_song_suggestions(candidates, &empty, &empty, &empty, 10, 10);
        assert_eq!(p2.items.len(), 5);
        assert!(p2.has_more);
        assert_eq!(p2.next_offset, Some(0));
    }
}
