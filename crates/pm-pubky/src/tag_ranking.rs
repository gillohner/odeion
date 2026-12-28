//! Unified tag suggestion scoring, user-spelling preference, noise filtering,
//! and private per-person learning from taken vs passed suggestions.

use crate::tags_util::{is_artist_name_label, normal_label};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub const MAX_RANKED_SUGGESTIONS: usize = 8;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct AffinityStats {
    #[serde(default)]
    pub taken: u32,
    #[serde(default)]
    pub passed: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Origin {
    Mine,
    Following,
    Network,
    Suggested,
    Genre,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum EvidenceKind {
    OwnAlbum,
    OwnArtist,
    OwnSameAlbum,
    OwnSameArtist,
    OwnSameCollection,
    OwnSameCatalogue,
    FollowingSong,
    FollowingAlbum,
    FollowingArtist,
    NetworkSong,
    NetworkAlbum,
    NetworkArtist,
    SuggestedSong,
    SuggestedAlbum,
    SuggestedArtist,
    FileGenre,
    MinePrior,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RankedTag {
    pub label: String,
    pub origin: Origin,
    pub count: usize,
    pub by: Vec<String>,
}

const EXTRA_NOISE_WORDS: &[&str] = &[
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
    "other",
    "misc",
    "miscellaneous",
    "seen-live",
    "untitled",
    "null",
    "na",
    "test",
    "playlist",
    "playlists",
    "imported",
    "local",
];

/// Canonical concept key for deduplicating spelling variants (`dnb` <-> `drum-and-bass`).
pub fn concept_key(raw: &str) -> String {
    let norm = raw.trim().trim_start_matches('#').trim().to_lowercase();
    let skeleton: String = norm
        .chars()
        .filter(|c| !matches!(c, '-' | '_' | ' ' | '&' | '+' | '.' | '\''))
        .collect();
    match skeleton.as_str() {
        "dnb" | "drumnbass" | "drumandbass" | "drumsnbass" => "drumandbass".into(),
        "rb" | "rnb" | "randb" | "rhythmnblues" | "rhythmandblues" => "rhythmandblues".into(),
        "idm" | "intelligentdancemusic" => "idm".into(),
        "ukg" | "ukgarage" => "ukgarage".into(),
        "altrock" | "alternativerock" => "alternativerock".into(),
        "indierock" => "indierock".into(),
        "lofi" | "lowfi" => "lofi".into(),
        "hifi" | "highfi" => "hifi".into(),
        _ => {
            if skeleton.is_empty() {
                norm
            } else {
                skeleton
            }
        }
    }
}

/// Normalize free-form input labels (`"Drum & Bass"`, `"Drum and Bass"`, `"Seen Live"`)
/// into valid social-v1 labels before scoring and noise checks.
fn clean_input_label(raw: &str) -> Result<String, String> {
    let expanded = raw.replace('&', " and ");
    let hyphenated = crate::tags_util::hyphenate_tag_label(&expanded);
    normal_label(&hyphenated)
}

/// Whether a label is empty, pure digits/year, a placeholder/utility word, or an artist name.
pub fn is_noise_tag(label: &str, artist_names: &[&str]) -> bool {
    let Ok(norm) = clean_input_label(label) else {
        return true;
    };
    if norm.is_empty() || norm.chars().count() < 2 {
        return true;
    }
    if norm.chars().all(|c| c.is_ascii_digit() || c == '-') && norm.chars().any(|c| c.is_ascii_digit()) {
        return true;
    }
    if EXTRA_NOISE_WORDS.contains(&norm.as_str()) {
        return true;
    }
    is_artist_name_label(&norm, artist_names)
}

#[derive(Debug, Clone)]
struct Acc {
    best_non_user_label: Option<(f64, String)>,
    best_origin: (u8, Origin),
    score: f64,
    families: HashSet<u8>,
    count: usize,
    by: Vec<String>,
}

impl Default for Acc {
    fn default() -> Self {
        Self {
            best_non_user_label: None,
            best_origin: (0, Origin::Genre),
            score: 0.0,
            families: HashSet::new(),
            count: 0,
            by: Vec::new(),
        }
    }
}

/// Inputs gathered for one target track/album/artist before unified scoring.
#[derive(Debug)]
pub struct RankInput<'a> {
    /// Tags already on the target itself (never suggested again, including spelling variants).
    pub applied: &'a HashSet<String>,
    /// All labels the user uses across their library/account with usage counts.
    pub mine_counts: &'a HashMap<String, usize>,
    /// Target's artist names (for dropping artist-name noise).
    pub artist_names: &'a [&'a str],
    /// Personal learning table keyed by `concept_key(label)`.
    pub feedback: &'a HashMap<String, AffinityStats>,
    pub signals: Vec<Signal>,
}

#[derive(Debug, Clone)]
pub struct Signal {
    pub raw_label: String,
    pub kind: EvidenceKind,
    pub hits: usize,
    pub count: usize,
    pub by: Vec<String>,
    /// Optional explicit strength override (used for TF-IDF / lift signals like `OwnSameCatalogue`).
    pub custom_weight: Option<f64>,
}

fn family_of(kind: EvidenceKind) -> u8 {
    match kind {
        EvidenceKind::OwnAlbum | EvidenceKind::OwnArtist => 1,
        EvidenceKind::OwnSameAlbum | EvidenceKind::OwnSameArtist | EvidenceKind::OwnSameCollection => 2,
        EvidenceKind::OwnSameCatalogue => 3,
        EvidenceKind::FollowingSong | EvidenceKind::FollowingAlbum | EvidenceKind::FollowingArtist => 4,
        EvidenceKind::NetworkSong | EvidenceKind::NetworkAlbum | EvidenceKind::NetworkArtist => 5,
        EvidenceKind::SuggestedSong | EvidenceKind::SuggestedAlbum | EvidenceKind::SuggestedArtist => 6,
        EvidenceKind::FileGenre => 7,
        EvidenceKind::MinePrior => 8,
    }
}

fn origin_of(kind: EvidenceKind) -> (u8, Origin) {
    match kind {
        EvidenceKind::OwnAlbum
        | EvidenceKind::OwnArtist
        | EvidenceKind::OwnSameAlbum
        | EvidenceKind::OwnSameArtist
        | EvidenceKind::OwnSameCollection
        | EvidenceKind::OwnSameCatalogue
        | EvidenceKind::MinePrior => (4, Origin::Mine),
        EvidenceKind::FollowingSong | EvidenceKind::FollowingAlbum | EvidenceKind::FollowingArtist => {
            (5, Origin::Following)
        }
        EvidenceKind::NetworkSong | EvidenceKind::NetworkAlbum | EvidenceKind::NetworkArtist => {
            (3, Origin::Network)
        }
        EvidenceKind::SuggestedSong | EvidenceKind::SuggestedAlbum | EvidenceKind::SuggestedArtist => {
            (2, Origin::Suggested)
        }
        EvidenceKind::FileGenre => (1, Origin::Genre),
    }
}

fn weight_of(sig: &Signal) -> f64 {
    if let Some(w) = sig.custom_weight {
        return w;
    }
    let h = sig.hits.max(1) as f64;
    let c = sig.count.max(1) as f64;
    match sig.kind {
        EvidenceKind::OwnAlbum => 4.6,
        EvidenceKind::OwnArtist => 3.6,
        EvidenceKind::OwnSameAlbum => 5.6 * (1.0 + h.ln()).min(2.2),
        EvidenceKind::OwnSameArtist => 4.6 * (1.0 + h.ln()).min(2.2),
        EvidenceKind::OwnSameCollection => 3.9 * (1.0 + h.ln()).min(2.0),
        EvidenceKind::OwnSameCatalogue => 3.4 * (1.0 + h.ln()).min(2.0),
        EvidenceKind::FollowingSong => 5.0 + 0.7 * (c - 1.0).min(3.0),
        EvidenceKind::FollowingAlbum => 3.5 + 0.45 * (c - 1.0).min(3.0),
        EvidenceKind::FollowingArtist => 2.5 + 0.35 * (c - 1.0).min(3.0),
        EvidenceKind::NetworkSong => 3.3 + 0.5 * (c - 1.0).min(4.0),
        EvidenceKind::NetworkAlbum => 2.2 + 0.3 * (c - 1.0).min(3.0),
        EvidenceKind::NetworkArtist => 1.6 + 0.25 * (c - 1.0).min(3.0),
        EvidenceKind::SuggestedSong => 2.4,
        EvidenceKind::SuggestedAlbum => 1.9,
        EvidenceKind::SuggestedArtist => 1.4,
        EvidenceKind::FileGenre => 1.7,
        EvidenceKind::MinePrior => 0.35 * (1.0 + c).ln().min(3.0),
    }
}

/// Score, deduplicate across spelling variants (preferring user's own spelling), apply private
/// learning nudges, and return at most 8 suggestions.
pub fn rank_suggestions(input: RankInput<'_>) -> Vec<RankedTag> {
    let applied_concepts: HashSet<String> = input.applied.iter().map(|l| concept_key(l)).collect();
    let applied_exact: HashSet<String> = input
        .applied
        .iter()
        .filter_map(|l| clean_input_label(l).ok())
        .collect();

    // Map concept_key -> user's preferred spelling (most-used label wins; alphabetical tie-break).
    let mut user_spelling: HashMap<String, (usize, String)> = HashMap::new();
    for (lbl, &cnt) in input.mine_counts {
        if is_noise_tag(lbl, input.artist_names) {
            continue;
        }
        let Ok(norm) = clean_input_label(lbl) else {
            continue;
        };
        let key = concept_key(&norm);
        user_spelling
            .entry(key)
            .and_modify(|(best_cnt, best_lbl)| {
                if cnt > *best_cnt || (cnt == *best_cnt && norm < *best_lbl) {
                    *best_cnt = cnt;
                    *best_lbl = norm.clone();
                }
            })
            .or_insert((cnt, norm));
    }

    let mut accs: HashMap<String, Acc> = HashMap::new();

    let mut add_signal = |sig: Signal| {
        let Ok(norm) = clean_input_label(&sig.raw_label) else {
            return;
        };
        if is_noise_tag(&norm, input.artist_names) {
            return;
        }
        let key = concept_key(&norm);
        if applied_exact.contains(&norm) || applied_concepts.contains(&key) {
            return;
        }
        let w = weight_of(&sig);
        if w <= 0.0 {
            return;
        }
        let fam = family_of(sig.kind);
        let orig = origin_of(sig.kind);
        let ent = accs.entry(key).or_default();
        ent.score += w;
        ent.families.insert(fam);
        if orig.0 > ent.best_origin.0 {
            ent.best_origin = orig;
        }
        if matches!(
            ent.best_non_user_label.as_ref(),
            Some((bw, _)) if *bw >= w
        ) {
            // keep higher-weight non-user label
        } else {
            ent.best_non_user_label = Some((w, norm));
        }
        ent.count = ent.count.max(sig.count);
        for who in sig.by {
            if !ent.by.contains(&who) && ent.by.len() < 3 {
                ent.by.push(who);
            }
        }
    };

    for sig in input.signals {
        add_signal(sig);
    }

    // Small background prior for the user's own tags (helps personal spelling win and fills cold targets).
    for (lbl, &cnt) in input.mine_counts {
        add_signal(Signal {
            raw_label: lbl.clone(),
            kind: EvidenceKind::MinePrior,
            hits: cnt,
            count: cnt,
            by: Vec::new(),
            custom_weight: None,
        });
    }

    let mut scored: Vec<(f64, usize, RankedTag)> = accs
        .into_iter()
        .filter_map(|(key, ent)| {
            // Require either real target/similarity signal or user spelling usage (>0 score already guaranteed).
            let label = if let Some((_, u_lbl)) = user_spelling.get(&key) {
                u_lbl.clone()
            } else {
                ent.best_non_user_label.map(|(_, l)| l)?
            };
            let own_cnt = user_spelling.get(&key).map(|(c, _)| *c).unwrap_or(0);
            let mut total = ent.score;
            // Personal vocabulary boost when non-personal evidence matches a tag the user actually uses.
            if own_cnt > 0 && ent.families.iter().any(|&f| f != 8) {
                total += 1.0 + 0.25 * (own_cnt as f64).ln_1p().min(2.0);
            }
            // Multi-source agreement boost.
            let non_prior_fams = ent.families.iter().filter(|&&f| f != 8).count();
            if non_prior_fams >= 2 {
                total += 1.1 * ((non_prior_fams - 1).min(3) as f64);
            }
            // Private learning adjustment from taken/passed affinity.
            if let Some(st) = input.feedback.get(&key) {
                let t = st.taken as f64;
                let p = st.passed as f64;
                let nudge = (2.6 * ((t + 1.0) / (t + p + 4.0) - 0.25)).clamp(-1.5, 2.6);
                total += nudge;
            }
            let count = if own_cnt > 0 && ent.best_origin.1 == Origin::Mine {
                own_cnt
            } else {
                ent.count
            };
            Some((
                total,
                own_cnt,
                RankedTag {
                    label,
                    origin: ent.best_origin.1,
                    count,
                    by: ent.by,
                },
            ))
        })
        .collect();

    scored.sort_by(|(sa, ca, ta), (sb, cb, tb)| {
        sb.partial_cmp(sa)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| cb.cmp(ca))
            .then_with(|| tb.count.cmp(&ta.count))
            .then_with(|| ta.label.cmp(&tb.label))
    });
    scored.truncate(MAX_RANKED_SUGGESTIONS);
    scored.into_iter().map(|(_, _, t)| t).collect()
}

/// Update `feedback` privately after showing `shown_labels` (top-8) and having the user pick `chosen_label`.
pub fn record_feedback(
    feedback: &mut HashMap<String, AffinityStats>,
    chosen_label: &str,
    shown_labels: &[String],
) {
    let Ok(norm_chosen) = clean_input_label(chosen_label) else {
        return;
    };
    let chosen_key = concept_key(&norm_chosen);
    let mut seen_passed = HashSet::new();
    for shown in shown_labels {
        let sk = concept_key(shown);
        if sk != chosen_key && !sk.is_empty() && seen_passed.insert(sk.clone()) {
            let st = feedback.entry(sk).or_default();
            st.passed = st.passed.saturating_add(1);
        }
    }
    let chosen_st = feedback.entry(chosen_key).or_default();
    chosen_st.taken = chosen_st.taken.saturating_add(1);
    if feedback.len() > 500 {
        let mut drop_keys: Vec<(u32, String)> = feedback
            .iter()
            .map(|(k, v)| (v.taken + v.passed, k.clone()))
            .collect();
        drop_keys.sort();
        for (_, k) in drop_keys.into_iter().take(feedback.len() - 500) {
            feedback.remove(&k);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn user_spelling_wins_noise_and_doubles_dropped_and_capped_at_eight() {
        let mut mine = HashMap::new();
        mine.insert("dnb".into(), 6);
        let applied = HashSet::from(["house".into()]);
        let feedback = HashMap::new();
        let mut signals = vec![
            Signal {
                raw_label: "drum-and-bass".into(),
                kind: EvidenceKind::SuggestedSong,
                hits: 1,
                count: 0,
                by: Vec::new(),
                custom_weight: None,
            },
            Signal {
                raw_label: "drum & bass".into(),
                kind: EvidenceKind::FileGenre,
                hits: 1,
                count: 0,
                by: Vec::new(),
                custom_weight: None,
            },
            Signal {
                raw_label: "2024".into(),
                kind: EvidenceKind::FileGenre,
                hits: 1,
                count: 0,
                by: Vec::new(),
                custom_weight: None,
            },
            Signal {
                raw_label: "seen-live".into(),
                kind: EvidenceKind::SuggestedSong,
                hits: 1,
                count: 0,
                by: Vec::new(),
                custom_weight: None,
            },
            Signal {
                raw_label: "Aphex Twin".into(),
                kind: EvidenceKind::SuggestedSong,
                hits: 1,
                count: 0,
                by: Vec::new(),
                custom_weight: None,
            },
        ];
        for i in 0..15 {
            signals.push(Signal {
                raw_label: format!("style{i}"),
                kind: EvidenceKind::SuggestedAlbum,
                hits: 1,
                count: 0,
                by: Vec::new(),
                custom_weight: None,
            });
        }
        let ranked = rank_suggestions(RankInput {
            applied: &applied,
            mine_counts: &mine,
            artist_names: &["Aphex Twin"],
            feedback: &feedback,
            signals,
        });
        assert_eq!(ranked.len(), 8);
        assert_eq!(
            ranked[0].label, "dnb",
            "user spelling must win over drum-and-bass: {ranked:?}"
        );
        assert_eq!(
            ranked
                .iter()
                .filter(|r| concept_key(&r.label) == "drumandbass")
                .count(),
            1,
            "no spelling doubles"
        );
        assert!(!ranked.iter().any(|r| r.label == "2024"
            || r.label == "seen-live"
            || r.label == "aphex-twin"
            || r.label == "house"));
    }

    #[test]
    fn multi_word_file_genre_is_cleaned_and_unified() {
        let applied = HashSet::new();
        let mine = HashMap::new();
        let feedback = HashMap::new();
        let ranked = rank_suggestions(RankInput {
            applied: &applied,
            mine_counts: &mine,
            artist_names: &["Goldie"],
            feedback: &feedback,
            signals: vec![
                Signal {
                    raw_label: "Drum & Bass".into(),
                    kind: EvidenceKind::FileGenre,
                    hits: 1,
                    count: 0,
                    by: Vec::new(),
                    custom_weight: None,
                },
                Signal {
                    raw_label: "Drum and Bass".into(),
                    kind: EvidenceKind::SuggestedSong,
                    hits: 1,
                    count: 0,
                    by: Vec::new(),
                    custom_weight: None,
                },
            ],
        });
        assert_eq!(ranked.len(), 1, "merged into one clean label: {ranked:?}");
        assert_eq!(ranked[0].label, "drum-and-bass");
    }

    #[test]
    fn learns_privately_from_taken_and_passed() {
        let mut mine = HashMap::new();
        mine.insert("alpha".into(), 2);
        mine.insert("beta".into(), 2);
        let applied = HashSet::new();
        let mut feedback = HashMap::new();
        let make_signals = || {
            vec![
                Signal {
                    raw_label: "alpha".into(),
                    kind: EvidenceKind::SuggestedSong,
                    hits: 1,
                    count: 0,
                    by: Vec::new(),
                    custom_weight: None,
                },
                Signal {
                    raw_label: "beta".into(),
                    kind: EvidenceKind::SuggestedSong,
                    hits: 1,
                    count: 0,
                    by: Vec::new(),
                    custom_weight: None,
                },
            ]
        };
        let before = rank_suggestions(RankInput {
            applied: &applied,
            mine_counts: &mine,
            artist_names: &[],
            feedback: &feedback,
            signals: make_signals(),
        });
        assert_eq!(before[0].label, "alpha");

        for _ in 0..4 {
            record_feedback(&mut feedback, "beta", &["alpha".into(), "beta".into()]);
        }
        let after = rank_suggestions(RankInput {
            applied: &applied,
            mine_counts: &mine,
            artist_names: &[],
            feedback: &feedback,
            signals: make_signals(),
        });
        assert_eq!(
            after[0].label, "beta",
            "repeatedly taken tag outranks passed tag: {after:?}"
        );
    }

    #[test]
    fn measure_old_vs_new_hit_at_5() {
        // Leave-one-out benchmark on a realistic multi-genre, multi-artist/album/collection library
        // with general high-frequency user tags ("favorites", "morning", "vinyl", "2020s", "chill", "late-night")
        // plus per-track true style tags, catalogue tags, file genres, and followed friend tags.
        struct Song {
            id: usize,
            artist: usize,
            album: usize,
            collection: usize,
            true_tags: Vec<&'static str>,
            cat_tags: Vec<&'static str>,
            file_genre: &'static str,
            follow_tags: Vec<&'static str>,
        }

        let styles = [
            ("dub", "dub-techno", "Dub", &["deep", "vinyl"][..]),
            (
                "dnb",
                "drum-and-bass",
                "Drum and Bass",
                &["bass", "breakbeat"][..],
            ),
            ("ambient", "dark-ambient", "Ambient", &["chill", "drone"][..]),
            ("shoegaze", "dream-pop", "Shoegaze", &["guitar", "reverb"][..]),
            ("techno", "minimal-techno", "Techno", &["peak-time", "club"][..]),
            ("house", "deep-house", "House", &["groove", "warm"][..]),
        ];
        let mut songs = Vec::new();
        let mut id = 0usize;
        for (st_idx, &(user_style, cat_main, file_gen, extras)) in styles.iter().enumerate() {
            for a_off in 0..2 {
                let artist = st_idx * 2 + a_off;
                for al_off in 0..2 {
                    let album = artist * 2 + al_off;
                    for t_off in 0..3 {
                        id += 1;
                        let mut true_tags = vec![user_style, extras[t_off % extras.len()]];
                        if id.is_multiple_of(3) {
                            true_tags.push("late-night");
                        }
                        if id.is_multiple_of(4) {
                            true_tags.push("favorites");
                        }
                        if id.is_multiple_of(5) {
                            true_tags.push("morning");
                        }
                        if id.is_multiple_of(6) {
                            true_tags.push("vinyl");
                        }
                        songs.push(Song {
                            id,
                            artist,
                            album,
                            collection: st_idx,
                            true_tags,
                            cat_tags: vec![cat_main, extras[0]],
                            file_genre: file_gen,
                            follow_tags: if t_off == 0 { vec![user_style] } else { vec![] },
                        });
                    }
                }
            }
        }

        let mut old_hits = 0usize;
        let mut new_hits = 0usize;
        let mut total_trials = 0usize;
        let empty_fb = HashMap::new();

        for target in &songs {
            // Only hide specific style/descriptive tags from the user's true tags (keep global distractors in remaining).
            for &hidden in &target.true_tags {
                let mut mine_counts: HashMap<String, usize> = HashMap::new();
                let mut same_artist: HashMap<String, usize> = HashMap::new();
                let mut same_album: HashMap<String, usize> = HashMap::new();
                let mut same_col: HashMap<String, usize> = HashMap::new();
                // Catalogue co-occurrence across other library songs
                let mut cat_co: HashMap<String, usize> = HashMap::new();
                let mut cat_tot: HashMap<String, usize> = HashMap::new();
                let target_cats: HashSet<String> = target
                    .cat_tags
                    .iter()
                    .chain(std::iter::once(&target.file_genre))
                    .map(|s| concept_key(s))
                    .collect();

                let mut applied = HashSet::new();
                for &lbl in &target.true_tags {
                    if lbl != hidden {
                        applied.insert(lbl.to_string());
                    }
                }

                for other in &songs {
                    for &lbl in &other.true_tags {
                        if other.id == target.id && lbl == hidden {
                            continue;
                        }
                        *mine_counts.entry(lbl.to_string()).or_default() += 1;
                        *cat_tot.entry(lbl.to_string()).or_default() += 1;
                        if other.id != target.id {
                            if other.album == target.album {
                                *same_album.entry(lbl.to_string()).or_default() += 1;
                            }
                            if other.artist == target.artist {
                                *same_artist.entry(lbl.to_string()).or_default() += 1;
                            }
                            if other.collection == target.collection {
                                *same_col.entry(lbl.to_string()).or_default() += 1;
                            }
                            if other
                                .cat_tags
                                .iter()
                                .chain(std::iter::once(&other.file_genre))
                                .any(|c| target_cats.contains(&concept_key(c)))
                            {
                                *cat_co.entry(lbl.to_string()).or_default() += 1;
                            }
                        }
                    }
                }

                // Today's ("old") order: mine sorted by global count desc, then following, then suggested, then file genre
                let mut old_list: Vec<String> = Vec::new();
                let mut old_seen: HashSet<String> = applied.clone();
                let mut mine_sorted: Vec<(&String, &usize)> = mine_counts
                    .iter()
                    .filter(|(l, _)| !old_seen.contains(*l))
                    .collect();
                mine_sorted.sort_by(|a, b| b.1.cmp(a.1).then_with(|| a.0.cmp(b.0)));
                for (l, _) in mine_sorted {
                    old_seen.insert(l.clone());
                    old_list.push(l.clone());
                }
                for &l in &target.follow_tags {
                    if old_seen.insert(l.to_string()) {
                        old_list.push(l.to_string());
                    }
                }
                for &l in &target.cat_tags {
                    if old_seen.insert(l.to_string()) {
                        old_list.push(l.to_string());
                    }
                }
                if let Ok(fg) = clean_input_label(target.file_genre) {
                    if old_seen.insert(fg.clone()) {
                        old_list.push(fg);
                    }
                }

                // New unified scorer
                let mut signals = Vec::new();
                for (l, h) in same_album {
                    signals.push(Signal {
                        raw_label: l,
                        kind: EvidenceKind::OwnSameAlbum,
                        hits: h,
                        count: 0,
                        by: Vec::new(),
                        custom_weight: None,
                    });
                }
                for (l, h) in same_artist {
                    signals.push(Signal {
                        raw_label: l,
                        kind: EvidenceKind::OwnSameArtist,
                        hits: h,
                        count: 0,
                        by: Vec::new(),
                        custom_weight: None,
                    });
                }
                for (l, h) in same_col {
                    signals.push(Signal {
                        raw_label: l,
                        kind: EvidenceKind::OwnSameCollection,
                        hits: h,
                        count: 0,
                        by: Vec::new(),
                        custom_weight: None,
                    });
                }
                for (l, overlap) in cat_co {
                    let tot = cat_tot.get(&l).copied().unwrap_or(1) as f64;
                    let lift = 3.8 * (overlap as f64).ln_1p().min(2.0) / (tot + 3.0).ln();
                    signals.push(Signal {
                        raw_label: l,
                        kind: EvidenceKind::OwnSameCatalogue,
                        hits: overlap,
                        count: 0,
                        by: Vec::new(),
                        custom_weight: Some(lift),
                    });
                }
                for &l in &target.follow_tags {
                    signals.push(Signal {
                        raw_label: l.into(),
                        kind: EvidenceKind::FollowingSong,
                        hits: 1,
                        count: 1,
                        by: vec!["ana".into()],
                        custom_weight: None,
                    });
                }
                for &l in &target.cat_tags {
                    signals.push(Signal {
                        raw_label: l.into(),
                        kind: EvidenceKind::SuggestedSong,
                        hits: 1,
                        count: 0,
                        by: Vec::new(),
                        custom_weight: None,
                    });
                }
                signals.push(Signal {
                    raw_label: target.file_genre.into(),
                    kind: EvidenceKind::FileGenre,
                    hits: 1,
                    count: 0,
                    by: Vec::new(),
                    custom_weight: None,
                });

                let new_list = rank_suggestions(RankInput {
                    applied: &applied,
                    mine_counts: &mine_counts,
                    artist_names: &[],
                    feedback: &empty_fb,
                    signals,
                });

                let hidden_key = concept_key(hidden);
                total_trials += 1;
                if old_list.iter().take(5).any(|l| l == hidden) {
                    old_hits += 1;
                }
                if new_list
                    .iter()
                    .take(5)
                    .any(|r| r.label == hidden || concept_key(&r.label) == hidden_key)
                {
                    new_hits += 1;
                }
            }
        }

        let old_pct = (old_hits as f64) * 100.0 / (total_trials as f64);
        let new_pct = (new_hits as f64) * 100.0 / (total_trials as f64);
        eprintln!(
            "TAG_RANK_BENCH: trials={total_trials} old_top5={old_hits} ({old_pct:.1}%) new_top5={new_hits} ({new_pct:.1}%)"
        );
        assert!(
            new_hits > old_hits,
            "new ranking ({new_hits}/{total_trials}) must beat old order ({old_hits}/{total_trials})"
        );
    }
}
