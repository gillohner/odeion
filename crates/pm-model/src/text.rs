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
