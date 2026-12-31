//! Exact, non-chaining song identity matching and play-order winner selection shared across
//! node and phone mode (`ADR 0001`, `ADR 0015`).
//!
//! Rules enforced here:
//! - Entries match only by exact canonical URL/service link, unambiguous MusicBrainz recording
//!   MBID, or valid ISRC — never by title and artist.
//! - An ISRC naming multiple recordings in MusicBrainz joins none of them by recording; two
//!   entries carrying that ISRC directly still join.
//! - Multiple recordings on one entry (`[R1, R2]`, `[R2, R3]`, `[R3, R4]`) never chain: any
//!   entry with more than one recording emits no recording match key.
//! - Merged entries pick playback, badge, cover, and album from the first available source in the
//!   person's play order, while keeping every underlying source and entry URI.

use crate::smart_rules::norm_uri;
pub use pm_model::{pick_winner, SourceMeta};
use pm_model::{Isrc, Mbid, MusicUri};
use std::collections::{HashMap, HashSet};

/// Normalize a MusicBrainz recording/release/artist UUID to lowercase, returning `None` if invalid.
pub fn norm_mbid(raw: &str) -> Option<String> {
    Mbid::parse(raw.trim()).ok().map(|m| m.to_string().to_lowercase())
}

/// Normalize an ISRC to 12 uppercase characters, returning `None` if invalid.
pub fn validated_isrc(raw: &str) -> Option<String> {
    Isrc::parse(raw.trim()).ok().map(|i| i.to_string())
}

/// Extract validated normalized ISRCs from raw text (single or `;`/`,`-delimited).
pub fn isrcs_from_raw(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    for part in raw.split([';', ',']) {
        if let Some(i) = validated_isrc(part) {
            if !out.contains(&i) {
                out.push(i);
            }
        }
    }
    out
}

/// Extract duration in milliseconds from a Pinakes [`crate::pinakes::Card`] JSON value (`duration` seconds or ISO 8601).
pub fn card_duration_ms(card: &crate::pinakes::Card) -> Option<u64> {
    match &card.duration {
        Some(serde_json::Value::Number(n)) => n.as_f64().map(|f| (f * 1000.0).round() as u64),
        Some(serde_json::Value::String(s)) => {
            s.trim().parse::<f64>().ok().map(|f| (f * 1000.0).round() as u64)
        }
        _ => None,
    }
}

fn recording_mbid(raw: &str) -> Option<String> {
    norm_mbid(raw).or_else(|| match MusicUri::parse(raw.trim()) {
        Ok(MusicUri::Recording { mbid }) => norm_mbid(&mbid.to_string()),
        _ => None,
    })
}

/// Extract validated recording MBIDs declared in a Pinakes card's `recordings` field.
pub fn card_recordings(card: &crate::pinakes::Card) -> Vec<String> {
    card.extra
        .get("recordings")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.as_str().and_then(recording_mbid))
                .collect()
        })
        .unwrap_or_default()
}

/// Whether a Pinakes card declares multiple distinct recording MBIDs.
pub fn card_is_multi_recording(card: &crate::pinakes::Card) -> bool {
    is_multi_recording(&card_recordings(card))
}

/// Build exact non-chaining keys for a Pinakes card. If any of the card's or supplied ISRCs maps
/// to more than one MusicBrainz recording, or the card itself carries multiple recordings, no
/// `mb:` recording key or derived `also_on` link is attached so ambiguous ISRCs never join
/// recordings or chain across clusters (`ADR 0001`).
pub fn card_keys(
    uri: &str,
    card: Option<&crate::pinakes::Card>,
    extra_isrcs: &[String],
    recs_for_isrc: impl Fn(&str) -> Vec<String>,
) -> (SongKeys, bool) {
    let mut k = SongKeys::default();
    k.add_url(uri);
    let mut all_isrcs: Vec<String> = Vec::new();
    for raw in extra_isrcs {
        if let Some(i) = validated_isrc(raw) {
            if !all_isrcs.contains(&i) {
                all_isrcs.push(i);
            }
        }
    }
    let mut multi = false;
    if let Some(c) = card {
        if !c.uri.is_empty() {
            k.add_url(&c.uri);
        }
        if let Some(raw) = &c.isrc {
            for i in isrcs_from_raw(raw) {
                if !all_isrcs.contains(&i) {
                    all_isrcs.push(i);
                }
            }
        }
        if card_is_multi_recording(c) {
            multi = true;
        }
    }
    for i in &all_isrcs {
        k.add_isrc(i);
        if is_multi_recording(&recs_for_isrc(i)) {
            multi = true;
        }
    }
    if let Some(c) = card {
        if !multi {
            if let Some(m) = c.mbid.as_deref().and_then(norm_mbid) {
                if k.recording.is_none() {
                    k.recording = Some(m);
                }
            }
            for a in &c.also_on {
                k.add_url(&a.uri);
            }
        }
    }
    (k, multi)
}

/// Return the single MusicBrainz recording MBID when `recordings` unambiguously names one
/// recording (`len == 1` after validation & deduplication). If zero or multiple recordings are
/// present, return `None` so multi-recording ISRCs and `[R1,R2]`/`[R2,R3]` sets never chain.
pub fn unambiguous_recording<S: AsRef<str>>(recordings: &[S]) -> Option<String> {
    let mut unique: Vec<String> = Vec::new();
    for raw in recordings {
        if let Some(m) = norm_mbid(raw.as_ref()) {
            if !unique.contains(&m) {
                unique.push(m);
            }
            if unique.len() > 1 {
                return None;
            }
        }
    }
    unique.into_iter().next()
}

/// Whether `recordings` names more than one distinct valid recording MBID.
pub fn is_multi_recording<S: AsRef<str>>(recordings: &[S]) -> bool {
    let mut seen: HashSet<String> = HashSet::new();
    for raw in recordings {
        if let Some(m) = norm_mbid(raw.as_ref()) {
            seen.insert(m);
            if seen.len() > 1 {
                return true;
            }
        }
    }
    false
}

/// Normalized exact identity keys extracted for a single song entry.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SongKeys {
    pub recording: Option<String>,
    pub isrcs: Vec<String>,
    pub svcs: Vec<String>,
    pub urls: Vec<String>,
}

impl SongKeys {
    pub fn add_url(&mut self, raw: &str) {
        let u = norm_uri(raw);
        if !u.is_empty() && !self.urls.contains(&u) {
            self.urls.push(u);
        }
        if let Ok(mu) = MusicUri::parse(raw.trim()) {
            let cu = norm_uri(&mu.to_url());
            if !cu.is_empty() && !self.urls.contains(&cu) {
                self.urls.push(cu);
            }
            match mu {
                MusicUri::Recording { mbid } => {
                    let m = mbid.to_string().to_lowercase();
                    if self.recording.is_none() {
                        self.recording = Some(m);
                    }
                }
                MusicUri::Isrc { isrc } => self.add_isrc(&isrc.to_string()),
                MusicUri::Service(l) => {
                    if let Some(id) = l.id {
                        let k = format!(
                            "{}:{}:{id}",
                            l.service.label().to_lowercase(),
                            format!("{:?}", l.kind).to_lowercase()
                        );
                        if !self.svcs.contains(&k) {
                            self.svcs.push(k);
                        }
                    }
                }
                _ => {}
            }
        }
    }

    pub fn add_isrc(&mut self, raw: &str) {
        if let Some(i) = validated_isrc(raw) {
            if !self.isrcs.contains(&i) {
                self.isrcs.push(i);
            }
        }
    }

    /// Set the single unambiguous recording MBID only if no recording is set and `recordings` has
    /// exactly one entry (never overrides an ambiguous multi-recording set).
    pub fn set_unambiguous_recordings<S: AsRef<str>>(&mut self, recordings: &[S]) {
        if let Some(rec) = unambiguous_recording(recordings) {
            if self.recording.is_none() {
                self.recording = Some(rec);
            }
        } else if is_multi_recording(recordings) {
            // If this entry's identity only came via an ambiguous recording list, drop recording match.
            // (A literal `https://musicbrainz.org/recording/...` URI retains its URL key and own MBID.)
        }
    }

    /// Exact non-chaining string keys (`mb:`, `isrc:`, `svc:`, `url:`).
    pub fn to_strings(&self) -> Vec<String> {
        let mut out = Vec::new();
        if let Some(m) = &self.recording {
            out.push(format!("mb:{m}"));
        }
        for i in &self.isrcs {
            out.push(format!("isrc:{i}"));
        }
        for s in &self.svcs {
            out.push(format!("svc:{s}"));
        }
        for u in &self.urls {
            out.push(format!("url:{u}"));
        }
        out
    }
}

/// Non-chaining cluster grouper indexed by `mb:`, `isrc:`, `svc:`, and `url:` keys.
/// Refuses to merge two existing clusters with different unambiguous recording MBIDs.
pub struct IdentityGrouper<T> {
    slots: Vec<ClusterSlot<T>>,
    key_index: HashMap<String, usize>,
}

struct ClusterSlot<T> {
    item: Option<T>,
    recording: Option<String>,
    keys: Vec<String>,
}

impl<T> Default for IdentityGrouper<T> {
    fn default() -> Self {
        Self::new()
    }
}

impl<T> IdentityGrouper<T> {
    pub fn new() -> Self {
        Self {
            slots: Vec::new(),
            key_index: HashMap::new(),
        }
    }

    /// Insert `item` with `keys`, either creating a new group or merging into compatible matching
    /// group(s) via `merge(kept, incoming)`. Returns the winning group index.
    pub fn insert_with(&mut self, keys: &SongKeys, item: T, mut merge: impl FnMut(&mut T, T)) -> usize {
        let key_strs = keys.to_strings();
        let mut hits: Vec<usize> = Vec::new();
        for k in &key_strs {
            if let Some(&idx) = self.key_index.get(k) {
                if self.slots[idx].item.is_some() && !hits.contains(&idx) {
                    // Reject bridging clusters whose unambiguous MB recordings conflict.
                    let compat = match (&self.slots[idx].recording, &keys.recording) {
                        (Some(a), Some(b)) => a == b,
                        _ => true,
                    };
                    if compat {
                        hits.push(idx);
                    }
                }
            }
        }
        let target = if let Some(&first) = hits.first() {
            merge(self.slots[first].item.as_mut().expect("live slot"), item);
            if self.slots[first].recording.is_none() {
                self.slots[first].recording = keys.recording.clone();
            }
            for &dup in &hits[1..] {
                let conflict = match (&self.slots[first].recording, &self.slots[dup].recording) {
                    (Some(a), Some(b)) => a != b,
                    _ => false,
                };
                if conflict {
                    continue;
                }
                if let Some(dep) = self.slots[dup].item.take() {
                    merge(self.slots[first].item.as_mut().expect("live slot"), dep);
                    if self.slots[first].recording.is_none() {
                        self.slots[first].recording = self.slots[dup].recording.take();
                    }
                    let moved_keys = std::mem::take(&mut self.slots[dup].keys);
                    for mk in moved_keys {
                        self.key_index.insert(mk.clone(), first);
                        if !self.slots[first].keys.contains(&mk) {
                            self.slots[first].keys.push(mk);
                        }
                    }
                }
            }
            first
        } else {
            let idx = self.slots.len();
            self.slots.push(ClusterSlot {
                item: Some(item),
                recording: keys.recording.clone(),
                keys: Vec::new(),
            });
            idx
        };
        for k in key_strs {
            self.key_index.entry(k.clone()).or_insert(target);
            if !self.slots[target].keys.contains(&k) {
                self.slots[target].keys.push(k);
            }
        }
        target
    }

    pub fn get_mut(&mut self, idx: usize) -> Option<&mut T> {
        self.slots.get_mut(idx).and_then(|s| s.item.as_mut())
    }

    pub fn finish(self) -> Vec<T> {
        self.slots.into_iter().filter_map(|s| s.item).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unambiguous_recording_blocks_multi_recording_chaining() {
        let r1 = "11111111-1111-4111-8111-111111111101";
        let r2 = "11111111-1111-4111-8111-111111111102";
        let r3 = "11111111-1111-4111-8111-111111111103";
        let r4 = "11111111-1111-4111-8111-111111111104";

        assert_eq!(unambiguous_recording(&[r1]), Some(r1.to_string()));
        assert_eq!(unambiguous_recording(&[r1, r1]), Some(r1.to_string()));
        assert_eq!(unambiguous_recording(&[r1, r2]), None);
        assert!(is_multi_recording(&[r1, r2]));
        assert!(!is_multi_recording(&[r1, r1]));

        // A=[R1,R2], B=[R2,R3], C=[R3,R4] stay three separate songs in IdentityGrouper.
        let mut g = IdentityGrouper::new();
        for (idx, (u, recs)) in [
            ("https://tidal.com/track/1", vec![r1, r2]),
            ("https://tidal.com/track/2", vec![r2, r3]),
            ("https://tidal.com/track/3", vec![r3, r4]),
        ]
        .into_iter()
        .enumerate()
        {
            let mut k = SongKeys::default();
            k.add_url(u);
            k.set_unambiguous_recordings(&recs);
            g.insert_with(&k, vec![idx], |a, b| a.extend(b));
        }
        assert_eq!(g.finish(), vec![vec![0], vec![1], vec![2]]);
    }

    #[test]
    fn equal_ambiguous_isrcs_join_each_other_but_never_join_recordings() {
        let r1 = "11111111-1111-4111-8111-111111111101";
        let r2 = "11111111-1111-4111-8111-111111111102";
        let ambig_isrc = "GBA000000001";

        let mut g = IdentityGrouper::new();
        for (id, url) in [
            ("tidal", "https://tidal.com/track/101"),
            ("qobuz", "https://open.qobuz.com/track/201"),
        ] {
            let mut k = SongKeys::default();
            k.add_url(url);
            k.add_isrc(ambig_isrc);
            k.set_unambiguous_recordings(&[r1, r2]);
            g.insert_with(&k, vec![id], |a, b| a.extend(b));
        }
        let mut k_rec = SongKeys::default();
        k_rec.add_url(&format!("https://musicbrainz.org/recording/{r1}"));
        g.insert_with(&k_rec, vec!["rec1"], |a, b| a.extend(b));

        assert_eq!(g.finish(), vec![vec!["tidal", "qobuz"], vec!["rec1"]]);
    }

    #[test]
    fn song_keys_preserve_case_sensitive_service_and_url_ids() {
        let mut upper = SongKeys::default();
        upper.add_url("https://open.spotify.com/track/AbCdEf");
        let mut lower = SongKeys::default();
        lower.add_url("https://open.spotify.com/track/aBcDeF");

        assert_ne!(upper.urls, lower.urls);
        assert_ne!(upper.svcs, lower.svcs);

        let mut g = IdentityGrouper::new();
        g.insert_with(&upper, vec!["upper"], |a, b| a.extend(b));
        g.insert_with(&lower, vec!["lower"], |a, b| a.extend(b));
        assert_eq!(g.finish(), vec![vec!["upper"], vec!["lower"]]);
    }
}
