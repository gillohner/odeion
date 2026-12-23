//! Shared Smart Collections (collections-from-tags) types, validation, and normalization
//! used by both the node (`pm-api`) and phone mode (`pm-offline`).

use serde::{Deserialize, Serialize};

pub const DEFAULT_LIMIT: usize = 100;
pub const MAX_LIMIT: usize = 1000;
pub const DEFAULT_NETWORK_LIMIT: usize = 30;
pub const MAX_NETWORK_LIMIT: usize = 100;

/// One rule. `field`: `genre`, `artist`, `year`, `bookmark`, `plays`, `last_played`, `tag`.
/// `favourite` is the older name of `bookmark`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Rule {
    pub field: String,
    /// `is`, `contains`, `between`, `at_least`, `at_most`, `within_days`, `not_within_days`.
    #[serde(default)]
    pub op: String,
    #[serde(default)]
    pub value: serde_json::Value,
    /// `between`: the upper end.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<serde_json::Value>,
}

/// Something a collection grows from: `{kind: track|artist|album|genre, id}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Seed {
    pub kind: String,
    pub id: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// What to leave out.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Exclude {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artists: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub genres: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tracks: Vec<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub played_within_days: Option<u32>,
}

impl Exclude {
    pub fn is_empty(&self) -> bool {
        self.artists.is_empty()
            && self.genres.is_empty()
            && self.tracks.is_empty()
            && self.played_within_days.is_none()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Rules {
    #[serde(default)]
    pub rules: Vec<Rule>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub seeds: Vec<Seed>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub minutes: Option<u32>,
    #[serde(default, skip_serializing_if = "Exclude::is_empty")]
    pub exclude: Exclude,
    /// `all` (default) or `any`.
    #[serde(default = "all")]
    pub matches: String,
    /// `random` (default), `most_played`, `least_recent`, `newest`, `title`.
    #[serde(default = "random")]
    pub sort: String,
    /// At most this many songs (default 100, up to 1000).
    #[serde(default = "hundred")]
    pub limit: usize,
    /// Whose tags count: `me`, `following`, `friends`, or `all`.
    #[serde(default = "me", skip_serializing_if = "is_me")]
    pub reach: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    /// `any` (default) or `all` of `tags`.
    #[serde(default = "any", rename = "match", skip_serializing_if = "is_any")]
    pub tags_match: String,
    /// How many network items a preview lists (30 by default, up to 100).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network_limit: Option<usize>,
}

fn me() -> String {
    "me".into()
}
fn is_me(r: &str) -> bool {
    r == "me"
}
fn any() -> String {
    "any".into()
}
fn is_any(m: &str) -> bool {
    m == "any"
}
fn all() -> String {
    "all".into()
}
fn random() -> String {
    "random".into()
}
fn hundred() -> usize {
    DEFAULT_LIMIT
}

pub fn num_val(v: &serde_json::Value) -> Option<i64> {
    v.as_i64()
        .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
}

pub fn text_val(v: &serde_json::Value) -> String {
    v.as_str().unwrap_or_default().trim().to_lowercase()
}

pub fn norm_tag(s: &str) -> String {
    s.trim().trim_start_matches('#').to_lowercase()
}

pub fn norm_isrc(s: &str) -> String {
    s.trim()
        .chars()
        .filter(|c| *c != '-' && *c != ' ')
        .collect::<String>()
        .to_uppercase()
}

pub fn norm_url(u: &str) -> String {
    let mut s = u
        .trim()
        .trim_end_matches('/')
        .replace("://www.", "://")
        .replace("://open.", "://")
        .replace("://play.", "://")
        .replace("://listen.", "://")
        .to_lowercase();
    s = s.replace("tidal.com/browse/", "tidal.com/");
    s
}

pub fn service_label(src: &str) -> String {
    match src {
        "library" => "Library".into(),
        "tidal" => "TIDAL".into(),
        "qobuz" => "Qobuz".into(),
        "spotify" => "Spotify".into(),
        "deezer" => "Deezer".into(),
        "bandcamp" => "Bandcamp".into(),
        "soundcloud" => "SoundCloud".into(),
        "jamendo" => "Jamendo".into(),
        other => other.to_string(),
    }
}

/// Validates structural limits, tag limits, reach, and allowed fields on [`Rules`].
pub fn check_rules(r: &Rules) -> Result<(), String> {
    if !matches!(r.reach.as_str(), "me" | "following" | "friends" | "all") {
        return Err("Tags from: me, following, friends or all".into());
    }
    if r.reach != "me" && r.tags.is_empty() {
        return Err("Tags from the network need at least one tag".into());
    }
    if r.tags.len() > 20 {
        return Err("Up to 20 tags".into());
    }
    for t in &r.tags {
        let clean = t.trim().trim_start_matches('#');
        if clean.chars().count() > pubky_social_specs::VALIDATION_LIMITS.tag_label_max_length {
            return Err(format!(
                "Tags are at most {} characters",
                pubky_social_specs::VALIDATION_LIMITS.tag_label_max_length
            ));
        }
    }
    if r.reach != "me"
        && pubky_music_specs::feed_tags(&r.tags)?
            .is_some_and(|t| t.len() > pubky_social_specs::VALIDATION_LIMITS.feed_tags_max_count)
    {
        return Err("Up to 5 tags".into());
    }
    if !matches!(r.tags_match.as_str(), "any" | "all") {
        return Err("match is any or all".into());
    }
    if r.reach != "me" && r.tags_match == "all" && r.tags.len() > 3 {
        return Err("Every tag at once works with up to 3 tags".into());
    }
    if r.network_limit.is_some_and(|n| n == 0 || n > 100) {
        return Err("network_limit is 1 to 100".into());
    }
    if r.seeds.len() > 20 {
        return Err("Up to 20 seeds".into());
    }
    if r.exclude.artists.len() > 100 || r.exclude.genres.len() > 100 || r.exclude.tracks.len() > 500 {
        return Err("Too many exclusions".into());
    }
    if r.rules.is_empty() && r.seeds.is_empty() && r.tags.is_empty() {
        return Err("A smart playlist needs at least one tag, rule, or seed".into());
    }
    if r.rules.len() > 20 {
        return Err("Up to 20 rules".into());
    }
    for rule in &r.rules {
        if !matches!(
            rule.field.as_str(),
            "genre" | "artist" | "year" | "bookmark" | "favourite" | "plays" | "last_played" | "tag"
        ) {
            return Err(format!("No rule about \u{201c}{}\u{201d}", rule.field));
        }
    }
    Ok(())
}

/// Normalizes and bounds [`Rules`] before saving or evaluating.
pub fn normalize_rules(mut r: Rules) -> Result<Rules, String> {
    check_rules(&r)?;
    r.tags = r
        .tags
        .into_iter()
        .map(|t| norm_tag(&t))
        .filter(|t| !t.is_empty())
        .collect();
    r.tags.sort();
    r.tags.dedup();
    if r.reach == "me" && r.tags.is_empty() && r.rules.is_empty() && r.seeds.is_empty() {
        return Err("A smart collection needs at least one tag or rule".into());
    }
    r.limit = r.limit.clamp(1, MAX_LIMIT);
    r.network_limit = r.network_limit.map(|n| n.clamp(1, MAX_NETWORK_LIMIT));
    Ok(r)
}
