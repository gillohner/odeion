//! Small text helpers that several layers need.

/// `%XX` in a URL path or a `file://` link, decoded. `+` stays `+` (a path is not a form), and
/// a `%` that is not followed by two hex digits is kept as it is. The result is read as UTF-8,
/// with U+FFFD for bytes that are not.
pub fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        // (bytes, not a slice of the text: the two after a `%` may be half of a character)
        if b[i] == b'%' && i + 2 < b.len() {
            if let (Some(hi), Some(lo)) = ((b[i + 1] as char).to_digit(16), (b[i + 2] as char).to_digit(16)) {
                out.push((hi * 16 + lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Hyphenate runs of whitespace/underscores/hyphens and fold to lowercase, matching Pinakes
/// catalogue label normalization (without leading `#`).
pub fn hyphenate_tag_label(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_dash = false;
    for ch in raw.trim().trim_start_matches('#').chars() {
        if ch.is_whitespace() || ch == '_' || ch == '-' {
            if !out.is_empty() && !prev_dash {
                out.push('-');
                prev_dash = true;
            }
        } else {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
            prev_dash = false;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    out
}

fn alnum_folded(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// True when `label` exactly equals an artist name (normalized/hyphenated or alphanumeric,
/// including without leading `the`).
pub fn is_artist_name_label(label: &str, artist_names: &[&str]) -> bool {
    let norm = hyphenate_tag_label(label);
    let folded = alnum_folded(&norm);
    for artist in artist_names {
        let a_norm = hyphenate_tag_label(artist);
        let a_no_the = a_norm.strip_prefix("the-").unwrap_or(&a_norm);
        if a_norm == norm || a_no_the == norm {
            return true;
        }
        let a_folded = alnum_folded(&a_norm);
        let a_folded_no_the = alnum_folded(a_no_the);
        if !folded.is_empty() && (a_folded == folded || a_folded_no_the == folded) {
            return true;
        }
    }
    false
}

/// Refresh `ok` Pinakes cache entries after 90 days.
pub const OK_REFRESH_SECS: i64 = 90 * 86_400;
/// Re-check empty (`none` / `lookup_empty`) Pinakes entries after 21 days.
pub const NONE_RETRY_SECS: i64 = 21 * 86_400;
/// Re-check `202` pending resolve entries after 2 minutes.
pub const PENDING_RETRY_SECS: i64 = 120;
/// Re-check failed Pinakes requests after 1 hour.
pub const ERROR_RETRY_SECS: i64 = 3_600;

/// Persisted status of a Pinakes tag cache entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CacheStatus {
    Ok,
    None,
    LookupEmpty,
    Pending,
    Error,
}

impl CacheStatus {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "ok" => Some(Self::Ok),
            "none" => Some(Self::None),
            "lookup_empty" => Some(Self::LookupEmpty),
            "pending" => Some(Self::Pending),
            "error" => Some(Self::Error),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::None => "none",
            Self::LookupEmpty => "lookup_empty",
            Self::Pending => "pending",
            Self::Error => "error",
        }
    }
}

/// Pure transition outcome for updating one Pinakes cache entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CacheDecision {
    /// Keep existing status, labels, genres, and credits; only advance `fetched_at` and `next_retry_at`.
    KeepExisting { next_retry_at: i64 },
    /// Write or replace the row with `status` and `next_retry_at`.
    Write { status: CacheStatus, next_retry_at: i64 },
}

/// Decide how one Pinakes cache write updates an optional existing row `(status, next_retry_at)`.
///
/// Shared by both node (`pm-library`) and phone (`pm-offline`) so empty catalogue lookups,
/// `202 Pending`, and transient errors never clobber valid `ok` tags or distort retry windows.
pub fn decide_cache_update(
    current: Option<(&str, i64)>,
    incoming_status: CacheStatus,
    has_incoming_tags: bool,
    now: i64,
    requested_retry_at: i64,
) -> CacheDecision {
    if has_incoming_tags {
        return CacheDecision::Write {
            status: CacheStatus::Ok,
            next_retry_at: requested_retry_at,
        };
    }
    let min_wait = match incoming_status {
        CacheStatus::Ok => 0,
        CacheStatus::Pending => PENDING_RETRY_SECS,
        CacheStatus::Error => ERROR_RETRY_SECS,
        CacheStatus::LookupEmpty | CacheStatus::None => NONE_RETRY_SECS,
    };
    let next_retry = requested_retry_at.max(now + min_wait);
    let cur = current.and_then(|(s, r)| CacheStatus::parse(s).map(|st| (st, r)));
    match (cur, incoming_status) {
        // An `ok` row keeps its tags on anything that isn't a new answer with tags.
        (Some((CacheStatus::Ok, cur_retry)), _) => CacheDecision::KeepExisting {
            next_retry_at: cur_retry.max(next_retry),
        },
        // `lookup_empty` keeps a prior `none`, while replacing `pending`/`error` with `lookup_empty` (21d wait).
        (Some((CacheStatus::None, cur_retry)), CacheStatus::LookupEmpty) => CacheDecision::KeepExisting {
            next_retry_at: cur_retry.max(next_retry),
        },
        (_, next) => CacheDecision::Write {
            status: next,
            next_retry_at: next_retry,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::{is_artist_name_label, percent_decode};

    /// `%` followed by anything that is not two hex digits is kept as it is, also when the
    /// bytes after it are part of a longer character (the text was cut inside it).
    #[test]
    fn percent_decoding_takes_any_text() {
        assert_eq!(percent_decode("a%20b%2Fc"), "a b/c");
        assert_eq!(percent_decode("%C3%A9t%c3%a9"), "été");
        assert_eq!(percent_decode("A%2BB+C%"), "A+B+C%");
        for kept in ["%aé", "%é1", "100%", "%2", "%zz", "%+f", "%-1", "50%é", "%"] {
            assert_eq!(percent_decode(kept), kept);
        }
        assert_eq!(percent_decode("%FFx"), "\u{fffd}x");
    }

    #[test]
    fn artist_name_matching_only_strips_leading_the_word() {
        assert!(!is_artist_name_label("rapy", &["Therapy?"]));
        assert!(is_artist_name_label("therapy", &["Therapy?"]));
        assert!(is_artist_name_label("cure", &["The Cure"]));
        assert!(is_artist_name_label("the-cure", &["The Cure"]));
        assert!(is_artist_name_label("thecure", &["The Cure"]));
        assert!(!is_artist_name_label("thee", &["Thee Oh Sees"]));
    }
}
