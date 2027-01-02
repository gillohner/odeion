//! Shared Smart Collections (collections-from-tags) types, validation, and normalization
//! used by both the node (`pm-api`) and phone mode (`pm-offline`).

use serde::{Deserialize, Serialize};

pub const DEFAULT_LIMIT: usize = 100;
pub const MAX_LIMIT: usize = 1000;
pub const DEFAULT_NETWORK_LIMIT: usize = 30;
pub const MAX_NETWORK_LIMIT: usize = 100;
/// Maximum songs expanded per tagged album or artist.
pub const GROUP_TRACK_CAP: usize = 20;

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
    /// Whose tags count: `me`, `following`, `friends`, `wot`, `all`, or `suggested`.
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
    /// Also include songs from tagged albums (`false` for existing saved collections until edited).
    #[serde(default, skip_serializing_if = "is_false")]
    pub tag_albums: bool,
    /// Also include songs from tagged artists (`false` by default).
    #[serde(default, skip_serializing_if = "is_false")]
    pub tag_artists: bool,
    /// Songs pinned directly to this smart collection by URI (local or service/MBID URL).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pinned: Vec<String>,
    /// Unknown future fields, kept on rewrite.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

fn is_false(b: &bool) -> bool {
    !*b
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

/// Normalize a music URL for matching while preserving path and query case
/// (such as case-sensitive Spotify track IDs or YouTube video IDs).
pub fn norm_uri(u: &str) -> String {
    let t = u.trim();
    if let Ok(m) = pm_model::MusicUri::parse(t) {
        return m.to_url();
    }
    if let Ok(parsed) = url::Url::parse(t) {
        return parsed.into();
    }
    t.to_string()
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

/// Whether `reach` is supported by this version (`me`, `following`, `friends`, `wot`, `all`, `suggested`).
pub fn is_known_reach(reach: &str) -> bool {
    matches!(
        reach,
        "me" | "following" | "friends" | "wot" | "all" | "suggested"
    )
}

/// Validates structural limits, tag limits, reach, and allowed fields on [`Rules`].
pub fn check_rules(r: &Rules) -> Result<(), String> {
    if !is_known_reach(&r.reach) {
        return Err("Tags from: me, following, friends, wot, all or suggested".into());
    }
    if r.reach != "me" && r.tags.is_empty() {
        return Err(if r.reach == "suggested" {
            "Suggested tags need at least one tag".into()
        } else {
            "Tags from the network need at least one tag".into()
        });
    }
    if r.tags.len() > 20 {
        return Err("Up to 20 tags".into());
    }
    if !r.tags.is_empty() && r.tags.iter().all(|t| norm_tag(t).is_empty()) {
        return Err("A tag can\u{2019}t be empty".into());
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
    let is_network = !matches!(r.reach.as_str(), "me" | "suggested");
    if is_network
        && pubky_music_specs::feed_tags(&r.tags)?
            .is_some_and(|t| t.len() > pubky_social_specs::VALIDATION_LIMITS.feed_tags_max_count)
    {
        return Err("Up to 5 tags".into());
    }
    if !matches!(r.tags_match.as_str(), "any" | "all") {
        return Err("match is any or all".into());
    }
    if is_network && r.tags_match == "all" && r.tags.len() > 3 {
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
    if r.pinned.len() > 500 {
        return Err("Up to 500 pinned songs".into());
    }
    if r.pinned.iter().any(|u| u.trim().is_empty()) {
        return Err("A pinned song reference can\u{2019}t be empty".into());
    }
    if r.rules.is_empty() && r.seeds.is_empty() && r.tags.is_empty() && r.pinned.is_empty() {
        return Err("A smart collection needs at least one tag, rule, or seed".into());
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
    let mut seen_pins = std::collections::HashSet::new();
    r.pinned = r
        .pinned
        .into_iter()
        .map(|u| u.trim().to_string())
        .filter(|u| !u.is_empty() && seen_pins.insert(norm_uri(u)))
        .collect();
    if r.reach == "me" && r.tags.is_empty() && r.rules.is_empty() && r.seeds.is_empty() && r.pinned.is_empty()
    {
        return Err("A smart collection needs at least one tag or rule".into());
    }
    r.limit = r.limit.clamp(1, MAX_LIMIT);
    r.network_limit = r.network_limit.map(|n| n.clamp(1, MAX_NETWORK_LIMIT));
    Ok(r)
}

/// Normalize user tag list into social feed tags via `pubky-music-specs`.
pub fn feed_tags(tags: &[String]) -> Result<Option<Vec<String>>, String> {
    pubky_music_specs::feed_tags(tags)
}

/// Three-valued result for rule evaluation (matches `pm-api::smart::Check`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Check {
    Yes,
    No,
    Unknown,
}

/// Minimal item metadata needed to evaluate rules, exclusions, and tag reach.
pub trait RuleTarget {
    fn has_genres(&self) -> bool;
    fn has_play_stats(&self) -> bool;
    fn has_artists(&self) -> bool;
    fn local_track_id(&self) -> Option<i64>;
    fn genres(&self) -> &[String];
    fn artist_names(&self) -> Vec<&str>;
    fn album_artist(&self) -> Option<&str>;
    fn artist_display(&self) -> Option<&str>;
    fn year(&self) -> Option<i32>;
    fn is_bookmarked(&self) -> bool;
    fn play_count(&self) -> u64;
    fn last_played_at(&self) -> Option<i64>;
    fn user_tags(&self) -> &std::collections::HashSet<String>;
    fn network_tags(&self) -> &std::collections::HashSet<String>;
    fn unknown_artist_is_unchecked(&self) -> bool {
        false
    }
}

pub fn eval_rule(rule: &Rule, e: &dyn RuleTarget, now: i64) -> Check {
    match rule.field.as_str() {
        "genre" => {
            let want = text_val(&rule.value);
            if want.is_empty() {
                return Check::No;
            }
            if !e.has_genres() {
                return Check::Unknown;
            }
            if e.genres().iter().any(|g| {
                let g = g.to_lowercase();
                if rule.op == "is" {
                    g == want
                } else {
                    g.contains(&want)
                }
            }) {
                Check::Yes
            } else {
                Check::No
            }
        }
        "artist" => {
            let want = text_val(&rule.value);
            if want.is_empty() {
                return Check::No;
            }
            if e.has_artists() {
                return if e.artist_names().iter().any(|a| a.to_lowercase().contains(&want)) {
                    Check::Yes
                } else {
                    Check::No
                };
            }
            match e.artist_display() {
                Some(a) if !a.trim().is_empty() => {
                    if a.to_lowercase().contains(&want) {
                        Check::Yes
                    } else {
                        Check::No
                    }
                }
                _ => Check::Unknown,
            }
        }
        "year" => {
            let Some(y) = e.year().map(i64::from) else {
                return Check::Unknown;
            };
            let (lo, hi) = (num_val(&rule.value), rule.to.as_ref().and_then(num_val));
            if lo.is_none_or(|lo| y >= lo) && hi.is_none_or(|hi| y <= hi) {
                Check::Yes
            } else {
                Check::No
            }
        }
        "bookmark" | "favourite" => {
            let on = rule.value.as_bool().unwrap_or(true);
            if e.is_bookmarked() == on {
                Check::Yes
            } else {
                Check::No
            }
        }
        "plays" => {
            if !e.has_play_stats() {
                return Check::Unknown;
            }
            let n = e.play_count() as i64;
            let v = num_val(&rule.value).unwrap_or(0);
            let ok = if rule.op == "at_most" { n <= v } else { n >= v };
            if ok {
                Check::Yes
            } else {
                Check::No
            }
        }
        "last_played" => {
            if !e.has_play_stats() {
                return Check::Unknown;
            }
            let days = num_val(&rule.value).unwrap_or(30);
            let within = e.last_played_at().is_some_and(|l| now - l <= days * 86_400);
            let ok = if rule.op == "not_within_days" {
                !within
            } else {
                within
            };
            if ok {
                Check::Yes
            } else {
                Check::No
            }
        }
        "tag" => {
            let want = norm_tag(rule.value.as_str().unwrap_or_default());
            if !want.is_empty() && e.user_tags().contains(&want) {
                Check::Yes
            } else {
                Check::No
            }
        }
        _ => Check::No,
    }
}

pub fn reach_matches_tags(
    r: &Rules,
    wants: &[String],
    from_network: bool,
    user_tags: &std::collections::HashSet<String>,
    network_tags: &std::collections::HashSet<String>,
) -> bool {
    if r.tags.is_empty() {
        return true;
    }
    if r.reach != "me" && from_network {
        return true;
    }
    if r.reach != "me" && r.reach != "all" {
        return false;
    }
    if wants.is_empty() {
        return true;
    }
    if r.reach == "all" {
        let both: std::collections::HashSet<&String> = user_tags.iter().chain(network_tags.iter()).collect();
        if r.tags_match == "all" {
            wants.iter().all(|w| both.contains(w))
        } else {
            wants.iter().any(|w| both.contains(w))
        }
    } else if r.tags_match == "all" {
        wants.iter().all(|w| user_tags.contains(w))
    } else {
        wants.iter().any(|w| user_tags.contains(w))
    }
}

pub fn entry_excluded(
    x: &Exclude,
    excl_artists: &std::collections::HashSet<String>,
    e: &dyn RuleTarget,
    now: i64,
) -> bool {
    if x.is_empty() {
        return false;
    }
    if let Some(id) = e.local_track_id() {
        if x.tracks.contains(&id) {
            return true;
        }
    }
    if let Some(days) = x.played_within_days {
        if let Some(last) = e.last_played_at() {
            if last > 0 && now - last < i64::from(days) * 86_400 {
                return true;
            }
        }
    }
    if !x.genres.is_empty()
        && x.genres.iter().any(|g| {
            let g = g.to_lowercase();
            e.genres().iter().any(|eg| eg.to_lowercase() == g)
        })
    {
        return true;
    }
    if e.artist_names()
        .iter()
        .any(|a| excl_artists.contains(&a.trim().to_lowercase()))
    {
        return true;
    }
    if e.album_artist()
        .is_some_and(|a| excl_artists.contains(&a.trim().to_lowercase()))
    {
        return true;
    }
    e.artist_display()
        .is_some_and(|a| excl_artists.contains(&a.trim().to_lowercase()))
}

pub fn entry_keeps(
    r: &Rules,
    excl_artists: &std::collections::HashSet<String>,
    e: &dyn RuleTarget,
    now: i64,
) -> Check {
    if entry_excluded(&r.exclude, excl_artists, e, now) {
        return Check::No;
    }
    if (!e.has_genres() && !r.exclude.genres.is_empty())
        || (!e.has_play_stats() && r.exclude.played_within_days.is_some())
        || (e.unknown_artist_is_unchecked()
            && !excl_artists.is_empty()
            && !e.has_artists()
            && e.artist_display().is_none_or(|a| a.trim().is_empty()))
    {
        return Check::Unknown;
    }
    if r.rules.is_empty() {
        return Check::Yes;
    }
    if r.matches == "any" {
        let mut saw_unknown = false;
        for rule in &r.rules {
            match eval_rule(rule, e, now) {
                Check::Yes => return Check::Yes,
                Check::Unknown => saw_unknown = true,
                Check::No => {}
            }
        }
        if saw_unknown {
            Check::Unknown
        } else {
            Check::No
        }
    } else {
        let mut saw_unknown = false;
        for rule in &r.rules {
            match eval_rule(rule, e, now) {
                Check::No => return Check::No,
                Check::Unknown => saw_unknown = true,
                Check::Yes => {}
            }
        }
        if saw_unknown {
            Check::Unknown
        } else {
            Check::Yes
        }
    }
}

/// Abbreviate a Pubky z-base-32 key as the web UI's `shortKey`.
pub fn short_key(k: &str) -> String {
    let b = k.trim().strip_prefix("pubky").unwrap_or(k.trim());
    if b.chars().count() > 20 {
        let head: String = b.chars().take(6).collect();
        let tail: String = b
            .chars()
            .rev()
            .take(10)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        format!("{head}\u{2026}{tail}")
    } else {
        b.to_string()
    }
}

/// Format a truthful match reason for a song brought in by a tagged album or artist.
/// `taggers` must already be filtered to the chosen reach: `(display_name_or_None, key, labels)`.
pub fn format_group_reason(
    kind: &str,
    matched_labels: &[String],
    taggers: &[(Option<&str>, &str, &[String])],
    from_network: bool,
) -> String {
    let mut labels: Vec<String> = matched_labels
        .iter()
        .map(|l| norm_tag(l))
        .filter(|l| !l.is_empty())
        .collect();
    labels.sort();
    labels.dedup();

    if from_network && !taggers.is_empty() {
        let mut who: Vec<String> = Vec::new();
        let mut used_labels: Vec<String> = Vec::new();
        for (name, key, tlabels) in taggers {
            let matching: Vec<String> = tlabels
                .iter()
                .map(|l| norm_tag(l))
                .filter(|l| !l.is_empty() && (labels.is_empty() || labels.contains(l)))
                .collect();
            if matching.is_empty() && !labels.is_empty() {
                continue;
            }
            for l in matching {
                if !used_labels.contains(&l) {
                    used_labels.push(l);
                }
            }
            let disp = name
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| short_key(key));
            if !who.contains(&disp) {
                who.push(disp);
            }
            if who.len() >= 2 {
                break;
            }
        }
        let show_labels = if used_labels.is_empty() {
            &labels
        } else {
            &used_labels
        };
        if !who.is_empty() && !show_labels.is_empty() {
            let tag_str = show_labels
                .iter()
                .take(2)
                .map(|l| format!("#{l}"))
                .collect::<Vec<_>>()
                .join(", ");
            return format!("{kind} tagged {tag_str} by {}", who.join(", "));
        }
        if !who.is_empty() {
            return format!("{kind} tagged by {}", who.join(", "));
        }
    }

    if !labels.is_empty() {
        let tag_str = labels
            .iter()
            .take(2)
            .map(|l| format!("#{l}"))
            .collect::<Vec<_>>()
            .join(", ");
        format!("{kind} tagged {tag_str}")
    } else if from_network {
        format!("{kind} tagged on Pubky")
    } else {
        format!("{kind} tagged")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_rules_without_scope_fields_default_off_and_preserve_unknown_fields() {
        let legacy_json = serde_json::json!({
            "reach": "me",
            "tags": ["dub"],
            "future_switch": true
        });
        let r: Rules = serde_json::from_value(legacy_json).unwrap();
        assert!(!r.tag_albums, "saved main rules must default tag_albums=false");
        assert!(!r.tag_artists, "saved main rules must default tag_artists=false");
        let back = serde_json::to_value(&r).unwrap();
        assert_eq!(back["future_switch"], true);
        assert!(back.get("tag_albums").is_none());
        assert!(back.get("tag_artists").is_none());
    }

    #[test]
    fn group_reason_formats_truthfully() {
        assert_eq!(
            format_group_reason("album", &["dub".into()], &[], false),
            "album tagged #dub"
        );
        assert_eq!(
            format_group_reason(
                "album",
                &["dub".into()],
                &[(Some("Ana"), "k1", &["dub".into()])],
                true
            ),
            "album tagged #dub by Ana"
        );
        assert_eq!(
            format_group_reason("artist", &[], &[], true),
            "artist tagged on Pubky"
        );
    }

    #[test]
    fn suggested_reach_requires_tags_and_is_not_network_capped_at_five() {
        let empty: Rules = serde_json::from_value(serde_json::json!({
            "reach": "suggested"
        }))
        .unwrap();
        assert!(check_rules(&empty).is_err());

        let tags: Vec<String> = (1..=7).map(|i| format!("genre{i}")).collect();
        let seven: Rules = serde_json::from_value(serde_json::json!({
            "reach": "suggested",
            "tags": tags,
            "tags_match": "all",
        }))
        .unwrap();
        assert!(normalize_rules(seven).is_ok());

        let wot_ok: Rules = serde_json::from_value(serde_json::json!({
            "reach": "wot",
            "tags": ["Ambient", "Dub"],
            "match": "any",
        }))
        .unwrap();
        assert!(is_known_reach(&wot_ok.reach));
        let wot_norm = normalize_rules(wot_ok).unwrap();
        assert_eq!(wot_norm.tags, vec!["ambient", "dub"]);

        assert!(!is_known_reach("future_reach"));
        let bad: Rules = serde_json::from_value(serde_json::json!({
            "reach": "future_reach",
            "tags": ["dub"],
        }))
        .unwrap();
        assert!(check_rules(&bad).is_err());
    }

    #[test]
    fn normalize_rules_preserves_case_distinct_pinned_track_ids() {
        let rules: Rules = serde_json::from_value(serde_json::json!({
            "reach": "me",
            "pinned": [
                "https://open.spotify.com/track/AbCdEf",
                "http://open.spotify.com/track/AbCdEf",
                "https://open.spotify.com/track/aBcDeF"
            ],
        }))
        .unwrap();
        let norm = normalize_rules(rules).unwrap();
        assert_eq!(
            norm.pinned,
            vec![
                "https://open.spotify.com/track/AbCdEf",
                "https://open.spotify.com/track/aBcDeF"
            ]
        );
    }

    #[test]
    fn empty_rules_rejection_says_smart_collection() {
        let empty: Rules = serde_json::from_value(serde_json::json!({ "reach": "me" })).unwrap();
        let err = check_rules(&empty).unwrap_err();
        assert_eq!(err, "A smart collection needs at least one tag, rule, or seed");
    }
}
