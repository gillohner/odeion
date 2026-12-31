//! Shared social v1 tag normalization, validation, counting, and Pinakes cache policy helpers
//! used by both `pm-api` (node) and `pm-offline` (phone mode).

use crate::{ids, pinakes::Credit, v1};
pub use pm_model::text::{
    decide_cache_update, hyphenate_tag_label, is_artist_name_label, CacheDecision, CacheStatus,
    ERROR_RETRY_SECS, NONE_RETRY_SECS, OK_REFRESH_SECS, PENDING_RETRY_SECS,
};
use pubky_social_specs::traits::HasIdPath;
use pubky_social_specs::PubkySocialTag;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TagSummary {
    pub label: String,
    pub count: usize,
    pub last_used: i64,
}

/// Canonical social v1 path for a tag id (`/pub/social/v1/tags/<id>.json`).
pub fn v1_tag_path(id: &str) -> String {
    PubkySocialTag::create_path(id)
}

/// Trim and lowercase a label (stripping leading `#` and trimming again), then validate it as a
/// social v1 tag label.
pub fn normal_label(label: &str) -> Result<String, String> {
    let trimmed = label.trim().trim_start_matches('#').trim().to_lowercase();
    let probe = "https://musicbrainz.org/recording/00000000-0000-0000-0000-000000000000";
    let (tag, _, _) = v1::music_tag(probe, &trimmed, 1)?;
    Ok(tag.label)
}

const NOISE_SUGGESTED_LABELS: &[&str] = &[
    "music",
    "library",
    "track",
    "tracks",
    "song",
    "songs",
    "album",
    "albums",
    "artist",
    "artists",
    "record",
    "records",
    "release",
    "audio",
    "sound",
    "single",
    "ep",
    "lp",
    "spotify",
    "tidal",
    "qobuz",
    "deezer",
    "apple",
    "apple-music",
    "youtube",
    "youtube-music",
    "bandcamp",
    "soundcloud",
    "jamendo",
    "musicbrainz",
    "amazon",
    "amazon-music",
    "lastfm",
    "last-fm",
    "listenbrainz",
    "unknown",
    "various",
    "various-artists",
    "favorites",
    "favourites",
    "favourite",
    "favorite",
    "liked",
    "bookmark",
    "bookmarked",
    "none",
];

/// Normalized labels, genres, and credits extracted cleanly from a Pinakes card response.
pub struct CleanedCardTags {
    pub labels: Vec<String>,
    pub genres: Vec<String>,
    pub credits: Vec<Credit>,
}

/// Extract, normalize, dedupe, and noise-filter Pinakes `labels`, `genre` facts, and `credits`.
pub fn extract_pinakes_tags(
    raw_labels: Option<&[String]>,
    raw_genres: &[String],
    credits: &[Credit],
) -> CleanedCardTags {
    let clean_vec = |items: &[String]| -> Vec<String> {
        let mut out = Vec::new();
        for raw in items {
            if let Some(c) = clean_suggested_label(raw, &[]) {
                if !out.contains(&c) {
                    out.push(c);
                }
            }
        }
        out
    };
    CleanedCardTags {
        labels: clean_vec(raw_labels.unwrap_or(&[])),
        genres: clean_vec(raw_genres),
        credits: credits
            .iter()
            .filter(|c| !c.provider.trim().is_empty())
            .cloned()
            .collect(),
    }
}

/// Pick cache/query entity kind (`"track"`, `"album"`, `"artist"`) from URI shape.
pub fn kind_of_music_uri(uri: &str, fallback: &str) -> &'static str {
    if uri.contains("/artist/") {
        "artist"
    } else if uri.contains("/release-group/") || uri.contains("/album/") {
        "album"
    } else if fallback == "artist" {
        "artist"
    } else if fallback == "album" {
        "album"
    } else {
        "track"
    }
}

/// Normalize a Pinakes label or MusicBrainz genre string using [`normal_label`]
/// rules (matching Pinakes hyphenation of spaces/underscores) and drop meaningless
/// words, service names, and exact artist-name matches.
pub fn clean_suggested_label(raw: &str, artist_names: &[&str]) -> Option<String> {
    let hyphenated = hyphenate_tag_label(raw);
    let label = normal_label(&hyphenated).ok()?;
    if NOISE_SUGGESTED_LABELS.contains(&label.as_str()) {
        return None;
    }
    if label.chars().all(|c| !c.is_alphanumeric()) {
        return None;
    }
    if is_artist_name_label(&label, artist_names) {
        return None;
    }
    Some(label)
}

/// Validate and construct a `(PubkySocialTag, hash_id)` pair for any canonical music or post URL.
/// Preserves a leading `#` when passed by API/import callers while still trimming/lowercasing.
pub fn make_tag_url(url: &str, label: &str) -> Result<(PubkySocialTag, String), String> {
    let normalized = label.trim().to_lowercase();
    let (tag, id, _) = v1::music_tag(url, &normalized, ids::now_micros())?;
    Ok((tag, id))
}

/// Match `asked` against `have`: as written, else in small letters, else without a leading `#`
/// (other apps, and older versions, may have kept one).
pub fn stored_label<'a>(have: impl Iterator<Item = &'a str>, asked: &str) -> Result<String, String> {
    stored_label_with_fallback(have, std::iter::empty(), asked)
}

/// Match `asked` tier-by-tier (`as_is`, `lower`, `plain` without `#`) across `(primary, fallback)`,
/// checking `primary` before `fallback` within each tier, else falling back to the normalized
/// plain label. Checking each tier across both sets keeps an exact legacy spelling in `fallback`
/// from being shadowed by a normalized `plain` spelling in `primary`.
pub fn stored_label_with_fallback<'a>(
    primary: impl Iterator<Item = &'a str>,
    fallback: impl Iterator<Item = &'a str>,
    asked: &str,
) -> Result<String, String> {
    let as_is = asked.trim();
    let lower = as_is.to_lowercase();
    let plain = lower.trim_start_matches('#').trim();
    if plain.is_empty() {
        return Err("label is required".into());
    }
    let p: HashSet<&str> = primary.collect();
    let f: HashSet<&str> = fallback.collect();
    for cand in [as_is, lower.as_str(), plain] {
        if p.contains(cand) || f.contains(cand) {
            return Ok(cand.to_string());
        }
    }
    Ok(plain.to_string())
}

/// The labels a rename or merge into `to` takes the place of.
pub fn source_labels<'a>(
    have: impl Iterator<Item = &'a str>,
    sources: &[String],
    to: &str,
) -> Result<HashSet<String>, String> {
    source_labels_with_fallback(have, std::iter::empty(), sources, to)
}

/// The labels a rename or merge into `to` takes the place of, resolving each source against
/// `primary` with `fallback` so an exact legacy `#label` on a non-editable item is not shadowed
/// by a normalized `label` on an editable item.
pub fn source_labels_with_fallback<'a>(
    primary: impl Iterator<Item = &'a str>,
    fallback: impl Iterator<Item = &'a str>,
    sources: &[String],
    to: &str,
) -> Result<HashSet<String>, String> {
    let primary: HashSet<&str> = primary.collect();
    let fallback: HashSet<&str> = fallback.collect();
    let mut from = HashSet::new();
    for asked in sources
        .iter()
        .filter(|x| !x.trim().trim_start_matches('#').trim().is_empty())
    {
        from.insert(stored_label_with_fallback(
            primary.iter().copied(),
            fallback.iter().copied(),
            asked,
        )?);
    }
    if from.is_empty() {
        return Err("at least one source tag is required".into());
    }
    from.remove(to);
    Ok(from)
}

/// Aggregate `(label, created_at)` tuples into sorted tag counts (most used first, newest second).
pub fn summarize_tags<'a>(entries: impl IntoIterator<Item = (&'a str, i64)>) -> Vec<TagSummary> {
    let mut by_label: HashMap<String, (usize, i64)> = HashMap::new();
    for (label, created_at) in entries {
        let e = by_label.entry(label.to_string()).or_insert((0, 0));
        e.0 += 1;
        e.1 = e.1.max(created_at);
    }
    let mut out: Vec<TagSummary> = by_label
        .into_iter()
        .map(|(label, (count, last_used))| TagSummary {
            label,
            count,
            last_used,
        })
        .collect();
    out.sort_by(|a, b| {
        b.count
            .cmp(&a.count)
            .then_with(|| b.last_used.cmp(&a.last_used))
            .then_with(|| a.label.cmp(&b.label))
    });
    out
}

/// Planned write-before-delete steps for renaming or merging tags:
/// `(new_adds: [(uri, new_id, tag)], delete_ids: Vec<String>)`.
pub struct RenamePlan {
    pub adds: Vec<(String, String, PubkySocialTag)>,
    pub deletes: Vec<String>,
}

/// Plan safe write-before-delete updates for renaming `from` -> `to` (or merging multiple `froms` -> `to`)
/// given existing `(id, uri, label)` rows. Matches stored `#label` variants via `source_labels`,
/// preserves existing targets on `to` without duplicates, and creates new tags via `normal_label(to)`.
pub fn plan_rename_or_merge<'a>(
    rows: impl IntoIterator<Item = (&'a str, &'a str, &'a str)>,
    from_labels: &[String],
    to_label: &str,
) -> Result<RenamePlan, String> {
    plan_rename_or_merge_with_fallback(rows, std::iter::empty(), from_labels, to_label)
}

/// Like [`plan_rename_or_merge`], resolving source spellings against `rows`' labels with
/// `fallback` labels (e.g., non-editable or read-only tags).
pub fn plan_rename_or_merge_with_fallback<'a>(
    rows: impl IntoIterator<Item = (&'a str, &'a str, &'a str)>,
    fallback: impl Iterator<Item = &'a str>,
    from_labels: &[String],
    to_label: &str,
) -> Result<RenamePlan, String> {
    let to = normal_label(to_label)?;
    let collected: Vec<(&'a str, &'a str, &'a str)> = rows.into_iter().collect();
    let sources =
        source_labels_with_fallback(collected.iter().map(|(_, _, l)| *l), fallback, from_labels, &to)?;
    let existing_to_uris: HashSet<&str> = collected
        .iter()
        .filter(|(_, _, l)| *l == to)
        .map(|(_, u, _)| *u)
        .collect();
    let mut adds = Vec::new();
    let mut seen_new_uris: HashSet<String> = HashSet::new();
    let mut deletes = Vec::new();
    for (id, uri, label) in collected {
        if !sources.contains(label) || label == to {
            continue;
        }
        if !existing_to_uris.contains(uri) && seen_new_uris.insert(uri.to_string()) {
            let (tag, new_id) = make_tag_url(uri, &to)?;
            adds.push((uri.to_string(), new_id, tag));
        }
        deletes.push(id.to_string());
    }
    Ok(RenamePlan { adds, deletes })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_suggested_label_normalizes_and_filters_noise_and_artists() {
        assert_eq!(
            clean_suggested_label("  French House ", &["Daft Punk"]).as_deref(),
            Some("french-house")
        );
        assert_eq!(
            clean_suggested_label("#Trip_Hop", &["Massive Attack"]).as_deref(),
            Some("trip-hop")
        );
        assert_eq!(clean_suggested_label("music", &[]), None);
        assert_eq!(clean_suggested_label("library", &[]), None);
        assert_eq!(clean_suggested_label("track", &[]), None);
        assert_eq!(clean_suggested_label("Spotify", &[]), None);
        assert_eq!(clean_suggested_label("TIDAL", &[]), None);
        assert_eq!(clean_suggested_label("daft-punk", &["Daft Punk"]), None);
        assert_eq!(clean_suggested_label("cure", &["The Cure"]), None);
        // Single-word label that is only one word of a multi-word artist name stays valid
        assert_eq!(
            clean_suggested_label("punk", &["Daft Punk"]).as_deref(),
            Some("punk")
        );
        // Over 20 characters is dropped cleanly by normal_label
        assert_eq!(clean_suggested_label("supercalifragilisticgenre", &[]), None);
        // Invalid social tag chars like ':' or ',' are dropped
        assert_eq!(clean_suggested_label("bad:tag", &[]), None);
    }

    #[test]
    fn stored_label_with_fallback_prefers_primary_then_fallback_before_plain() {
        assert!(stored_label(["chill"].into_iter(), "  ").is_err());

        // Primary miss falls back to secondary (keeping legacy `#` or case spelling when present there)
        assert_eq!(
            stored_label_with_fallback(["ambient"].into_iter(), ["#chill"].into_iter(), "#chill").unwrap(),
            "#chill"
        );
        // Exact tier in fallback is not shadowed by normalized plain spelling in primary
        assert_eq!(
            stored_label_with_fallback(["chill"].into_iter(), ["#chill"].into_iter(), "#chill").unwrap(),
            "#chill"
        );
        // When both lack `#chill`, normalized plain spelling in primary matches
        assert_eq!(
            stored_label_with_fallback(["chill"].into_iter(), ["ambient"].into_iter(), "#chill").unwrap(),
            "chill"
        );
        // Neither matching falls back to normalized plain label
        assert_eq!(
            stored_label_with_fallback(["ambient"].into_iter(), ["focus"].into_iter(), "#Chill").unwrap(),
            "chill"
        );
    }

    #[test]
    fn source_labels_and_plan_with_fallback_keep_legacy_hash_from_shadowing_editable_plain() {
        let sources = vec!["#chill".to_string()];
        let resolved =
            source_labels_with_fallback(["chill"].into_iter(), ["#chill"].into_iter(), &sources, "ambient")
                .unwrap();
        assert_eq!(resolved, HashSet::from(["#chill".to_string()]));

        let plan = plan_rename_or_merge_with_fallback(
            [("id1", "https://tidal.com/track/1", "chill")],
            ["chill", "#chill"].into_iter(),
            &sources,
            "ambient",
        )
        .unwrap();
        assert!(plan.adds.is_empty());
        assert!(plan.deletes.is_empty());
    }

    #[test]
    fn decide_cache_update_covers_all_status_and_outcome_pairs() {
        let now = 1_000_000;
        let currents = [
            None,
            Some((CacheStatus::Ok, now - 1)),
            Some((CacheStatus::Ok, now + OK_REFRESH_SECS)),
            Some((CacheStatus::None, now + 100)),
            Some((CacheStatus::None, now + OK_REFRESH_SECS)),
            Some((CacheStatus::LookupEmpty, now + 100)),
            Some((CacheStatus::Pending, now + 60)),
            Some((CacheStatus::Error, now + 600)),
        ];
        let incomings = [
            (CacheStatus::Ok, true, now + OK_REFRESH_SECS),
            (CacheStatus::LookupEmpty, false, now - 1),
            (CacheStatus::Pending, false, now - 1),
            (CacheStatus::None, false, now - 1),
            (CacheStatus::Error, false, now - 1),
        ];

        for cur in currents {
            let cur_arg = cur.map(|(st, r)| (st.as_str(), r));
            let cur_retry = cur.map(|(_, r)| r).unwrap_or(0);
            for &(inc_st, has_tags, req_retry) in &incomings {
                let dec = decide_cache_update(cur_arg, inc_st, has_tags, now, req_retry);
                if has_tags {
                    assert_eq!(
                        dec,
                        CacheDecision::Write {
                            status: CacheStatus::Ok,
                            next_retry_at: req_retry,
                        },
                        "tags found must always write ok (cur={cur:?})"
                    );
                    continue;
                }
                let min_wait = match inc_st {
                    CacheStatus::Pending => PENDING_RETRY_SECS,
                    CacheStatus::Error => ERROR_RETRY_SECS,
                    CacheStatus::LookupEmpty | CacheStatus::None => NONE_RETRY_SECS,
                    CacheStatus::Ok => 0,
                };
                let floor = req_retry.max(now + min_wait);
                match (cur.map(|(s, _)| s), inc_st) {
                    (
                        Some(CacheStatus::Ok),
                        CacheStatus::Error
                        | CacheStatus::Pending
                        | CacheStatus::LookupEmpty
                        | CacheStatus::None,
                    ) => {
                        assert_eq!(
                            dec,
                            CacheDecision::KeepExisting {
                                next_retry_at: cur_retry.max(floor),
                            },
                            "ok row must keep tags and respect floor/cur_retry (cur={cur:?}, inc={inc_st:?})"
                        );
                    }
                    (Some(CacheStatus::None), CacheStatus::LookupEmpty) => assert_eq!(
                        dec,
                        CacheDecision::KeepExisting {
                            next_retry_at: cur_retry.max(floor),
                        }
                    ),
                    (Some(CacheStatus::Pending | CacheStatus::Error), CacheStatus::LookupEmpty) => {
                        assert_eq!(
                            dec,
                            CacheDecision::Write {
                                status: CacheStatus::LookupEmpty,
                                next_retry_at: floor,
                            },
                            "lookup_empty over pending/error must write lookup_empty with 21d wait (cur={cur:?})"
                        )
                    }
                    (_, CacheStatus::Pending | CacheStatus::Error | CacheStatus::None)
                    | (None | Some(CacheStatus::LookupEmpty), CacheStatus::LookupEmpty) => assert_eq!(
                        dec,
                        CacheDecision::Write {
                            status: inc_st,
                            next_retry_at: floor,
                        }
                    ),
                    _ => unreachable!("handled above: cur={cur:?} inc={inc_st:?}"),
                }
            }
        }
    }
}
