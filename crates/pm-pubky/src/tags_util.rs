//! Shared social v1 tag normalization, validation, and counting helpers
//! used by both `pm-api` (node) and `pm-offline` (phone mode).

use crate::{ids, v1};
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

/// Trim and lowercase a label (stripping leading `#`), then validate it as a social v1 tag label.
pub fn normal_label(label: &str) -> Result<String, String> {
    let trimmed = label.trim().trim_start_matches('#').to_lowercase();
    let probe = "https://musicbrainz.org/recording/00000000-0000-0000-0000-000000000000";
    let (tag, _, _) = v1::music_tag(probe, &trimmed, 1)?;
    Ok(tag.label)
}

/// Validate and construct a `(PubkySocialTag, hash_id)` pair for any canonical music or post URL.
pub fn make_tag_url(url: &str, label: &str) -> Result<(PubkySocialTag, String), String> {
    let normalized = label.trim().trim_start_matches('#').to_lowercase();
    let (tag, id, _) = v1::music_tag(url, &normalized, ids::now_micros())?;
    Ok((tag, id))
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
/// given existing `(id, uri, label)` rows. Existing targets on `to` are preserved without duplicates.
pub fn plan_rename_or_merge<'a>(
    rows: impl IntoIterator<Item = (&'a str, &'a str, &'a str)>,
    from_labels: &[String],
    to_label: &str,
) -> Result<RenamePlan, String> {
    let to = normal_label(to_label)?;
    let sources: HashSet<String> = from_labels
        .iter()
        .map(|s| normal_label(s))
        .collect::<Result<_, _>>()?;
    if sources.is_empty() {
        return Err("Provide at least one source label".into());
    }
    let collected: Vec<(&'a str, &'a str, &'a str)> = rows.into_iter().collect();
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
