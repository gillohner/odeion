//! Small ring buffer of recent playback lifecycle events (`service`, `session`, `focus`,
//! `transport`) with timestamps, shareable from Settings without adb or URLs with tokens.

use std::collections::VecDeque;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_LINES: usize = 200;
const MAX_DETAIL: usize = 240;

struct Ring {
    lines: VecDeque<String>,
    cap: usize,
}

impl Ring {
    fn new(cap: usize) -> Self {
        Self {
            lines: VecDeque::new(),
            cap,
        }
    }

    fn push(&mut self, line: String) {
        if self.cap == 0 {
            return;
        }
        while self.lines.len() >= self.cap {
            self.lines.pop_front();
        }
        self.lines.push_back(line);
    }
}

fn buffer() -> &'static Mutex<Ring> {
    static BUF: OnceLock<Mutex<Ring>> = OnceLock::new();
    BUF.get_or_init(|| Mutex::new(Ring::new(MAX_LINES)))
}

/// Format `now` as `YYYY-MM-DD HH:MM:SS.mmm UTC`.
fn utc_stamp(now: SystemTime) -> String {
    let d = now.duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = d.as_secs() as i64;
    let ms = d.subsec_millis();
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let h = rem / 3_600;
    let m = (rem % 3_600) / 60;
    let s = rem % 60;
    // Howard Hinnant's civil-from-days conversion (days since 1970-01-01).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let mon = if mp < 10 { mp + 3 } else { mp - 9 };
    let yr = if mon <= 2 { y + 1 } else { y };
    format!("{yr:04}-{mon:02}-{day:02} {h:02}:{m:02}:{s:02}.{ms:03} UTC")
}

/// Skip the secret value right after `=` or `Bearer ` (handling optional `'...'` / `"..."` quotes).
fn skip_secret(chars: &mut std::iter::Peekable<std::str::CharIndices<'_>>, stop_amp: bool) {
    if let Some(&(_, q @ ('"' | '\''))) = chars.peek() {
        chars.next();
        for (_, c) in chars.by_ref() {
            if c == q || c == '\n' || c == '\r' {
                break;
            }
        }
        return;
    }
    while let Some(&(_, c)) = chars.peek() {
        if c.is_whitespace() || matches!(c, '"' | '\'' | ')' | ',' | ';') || (stop_amp && c == '&') {
            break;
        }
        chars.next();
    }
}

/// Match a URL scheme prefix at byte `i` (`http://`, `https://`, `ws://`, `wss://`) on a token boundary.
fn url_scheme_len(raw: &str, i: usize) -> Option<usize> {
    if raw[..i]
        .chars()
        .next_back()
        .is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
    {
        return None;
    }
    let rest = &raw[i..];
    for prefix in ["https://", "http://", "wss://", "ws://"] {
        if rest
            .get(..prefix.len())
            .is_some_and(|s| s.eq_ignore_ascii_case(prefix))
        {
            return Some(prefix.len());
        }
    }
    None
}

/// If `raw[i..]` starts with a bare IPv4 (`1.2.3.4[:port]`) or IPv6 (`[::1][:port]` or `fe80::1`)
/// token at a boundary, return its byte length.
fn bare_ip_len(raw: &str, i: usize) -> Option<usize> {
    let prev = raw[..i].chars().next_back();
    if prev.is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.')) {
        return None;
    }
    let rest = &raw[i..];
    if rest.starts_with('[') && prev != Some(':') {
        let end = rest.find(']')?;
        let inner = &rest[1..end];
        if inner.parse::<std::net::Ipv6Addr>().is_ok() {
            let mut total = end + 1;
            if let Some(after) = rest.get(total..).and_then(|s| s.strip_prefix(':')) {
                let digits = after.bytes().take_while(|b| b.is_ascii_digit()).count();
                if digits > 0 {
                    total += 1 + digits;
                }
            }
            return Some(total);
        }
        return None;
    }
    let tok_len = rest
        .char_indices()
        .find(|&(_, c)| {
            c.is_whitespace() || matches!(c, '"' | '\'' | ')' | '(' | ',' | ';' | '?' | '#' | '/')
        })
        .map_or(rest.len(), |(p, _)| p);
    let trimmed = rest[..tok_len].trim_end_matches(['.', ':']);
    if trimmed.is_empty() {
        return None;
    }
    if prev != Some(':') && trimmed.parse::<std::net::Ipv6Addr>().is_ok() {
        return Some(trimmed.len());
    }
    let host = match trimmed.rsplit_once(':') {
        Some((h, p)) if !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) => h,
        _ => trimmed,
    };
    if host.parse::<std::net::Ipv4Addr>().is_ok() {
        return Some(trimmed.len());
    }
    None
}

/// Strip URL origins (`scheme://host[:port]`), bare IPs, queries/fragments, and secret-bearing
/// fields (`Bearer ...`, `token=...`) from `raw`.
pub fn sanitize(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(MAX_DETAIL));
    let mut chars = raw.char_indices().peekable();
    while let Some((i, ch)) = chars.next() {
        if out.len() >= MAX_DETAIL {
            break;
        }
        if let Some(slen) = url_scheme_len(raw, i) {
            for _ in 0..(slen - 1) {
                chars.next();
            }
            while let Some(&(_, c)) = chars.peek() {
                if c.is_whitespace() || matches!(c, '"' | '\'' | ')' | ',' | ';' | '/' | '?' | '#') {
                    break;
                }
                chars.next();
            }
            if !matches!(chars.peek(), Some(&(_, '/'))) {
                out.push_str("[redacted]");
            }
            if matches!(chars.peek(), Some(&(_, '?' | '#'))) {
                while let Some(&(_, c)) = chars.peek() {
                    if c.is_whitespace() || matches!(c, '"' | '\'' | ')' | ',' | ';') {
                        break;
                    }
                    chars.next();
                }
            }
            continue;
        }
        if let Some(iplen) = bare_ip_len(raw, i) {
            let end = i + iplen;
            while matches!(chars.peek(), Some(&(p, _)) if p < end) {
                chars.next();
            }
            out.push_str("[redacted]");
            continue;
        }
        // Any query or fragment on a URL/path (`?token=...`, `#d=...`): drop until delimiter.
        if ch == '?' || ch == '#' {
            let prev = raw[..i].chars().next_back();
            if prev.is_some_and(|c| !c.is_whitespace()) {
                while let Some(&(_, c)) = chars.peek() {
                    if c.is_whitespace() || matches!(c, '"' | '\'' | ')' | ',' | ';') {
                        break;
                    }
                    chars.next();
                }
                continue;
            }
        }
        if (raw[i..]
            .get(..7)
            .is_some_and(|s| s.eq_ignore_ascii_case("bearer "))
            || raw[i..]
                .get(..7)
                .is_some_and(|s| s.eq_ignore_ascii_case("bearer\t")))
            && raw[..i]
                .chars()
                .next_back()
                .is_none_or(|c| !c.is_ascii_alphanumeric())
        {
            out.push_str("Bearer [redacted]");
            for _ in 0..6 {
                chars.next();
            }
            while matches!(chars.peek(), Some(&(_, ' ' | '\t'))) {
                chars.next();
            }
            skip_secret(&mut chars, false);
            continue;
        }
        if ch == '=' {
            let key_start = raw[..i]
                .char_indices()
                .rfind(|&(_, c)| !c.is_ascii_alphanumeric() && c != '_' && c != '-')
                .map_or(0, |(p, c)| p + c.len_utf8());
            let key = &raw[key_start..i];
            if matches!(
                key.to_ascii_lowercase().as_str(),
                "token" | "access_token" | "refresh_token" | "code" | "password" | "secret"
            ) {
                out.push_str("=[redacted]");
                skip_secret(&mut chars, true);
                continue;
            }
        }
        if ch != '\n' && ch != '\r' {
            out.push(ch);
        } else {
            out.push(' ');
        }
    }
    out.trim().to_string()
}

/// Record one playback diagnostic line (`service`, `session`, `focus`, or `transport`).
pub fn record(kind: &str, detail: &str) {
    let line = format!("{} [{}] {}", utc_stamp(SystemTime::now()), kind, sanitize(detail));
    buffer().lock().unwrap_or_else(|e| e.into_inner()).push(line);
}

/// Export the recorded lines with a brief header for sharing or copying in Settings.
pub fn export(version: &str, platform: &str) -> String {
    let b = buffer().lock().unwrap_or_else(|e| e.into_inner());
    let mut out = format!("Odeion {version} ({platform}) playback log\n");
    if b.lines.is_empty() {
        out.push_str("(no playback events recorded yet)");
    } else {
        for (i, line) in b.lines.iter().enumerate() {
            if i > 0 {
                out.push('\n');
            }
            out.push_str(line);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_strips_url_queries_fragments_and_tokens() {
        let dirty = "playing https://127.0.0.1:18490/v1/sources/tidal/stream/1001?token=secret-123&pmp=a#access_token=abc Authorization: Bearer supersecret password=xyz";
        let clean = sanitize(dirty);
        assert!(clean.contains("/v1/sources/tidal/stream/1001"), "{clean}");
        assert!(!clean.contains("secret-123"), "{clean}");
        assert!(!clean.contains("supersecret"), "{clean}");
        assert!(clean.contains("Authorization: Bearer [redacted]"), "{clean}");
        assert!(!clean.contains("xyz"), "{clean}");
        assert!(!clean.contains("?token="), "{clean}");
        assert!(!clean.contains("#access_token"), "{clean}");

        let path_only = sanitize("/v1/library/tracks/9/file?token=tok123");
        assert_eq!(path_only, "/v1/library/tracks/9/file");
        let bare = sanitize("refused token=topsecret, retry");
        assert_eq!(bare, "refused token=[redacted], retry");

        // Case-insensitive Bearer (with extra whitespace) and quoted secrets.
        let quoted = sanitize(
            r#"auth bearer  "quoted secret" token="multi word" secret='single_q' Bearer   bare_tok"#,
        );
        assert!(!quoted.contains("quoted secret"), "{quoted}");
        assert!(!quoted.contains("multi word"), "{quoted}");
        assert!(!quoted.contains("single_q"), "{quoted}");
        assert!(!quoted.contains("bare_tok"), "{quoted}");
        assert!(quoted.contains("Bearer [redacted]"), "{quoted}");

        // Multi-byte UTF-8 right before `=` and across MAX_DETAIL must never panic.
        let utf8 = sanitize(&format!("“token=hide_me” café=bar {}", "é".repeat(MAX_DETAIL)));
        assert!(!utf8.contains("hide_me"), "{utf8}");
        assert!(utf8.contains("café=bar"), "{utf8}");
    }

    #[test]
    fn utc_stamp_formats_epoch_and_known_date() {
        assert_eq!(utc_stamp(UNIX_EPOCH), "1970-01-01 00:00:00.000 UTC");
        let t = UNIX_EPOCH + std::time::Duration::from_millis(1_766_500_000_123);
        let s = utc_stamp(t);
        assert!(s.ends_with(".123 UTC"), "{s}");
        assert!(s.starts_with("2025-12-23 "), "{s}");
    }

    #[test]
    fn ring_buffer_is_bounded_and_exported_with_categories() {
        let mut r = Ring::new(MAX_LINES);
        for i in 0..(MAX_LINES + 25) {
            r.push(format!("line {i}"));
        }
        assert_eq!(r.lines.len(), MAX_LINES);
        assert_eq!(r.lines.front().unwrap(), "line 25");

        record("service", "started (app)");
        record("session", "active=true zone=browser state=playing");
        record("focus", "request want=true ducks=true");
        record(
            "transport",
            "the app's own player: playing /v1/sources/tidal/stream/1001?token=hide",
        );
        let dumped = export("0.1.0", "android");
        assert!(
            dumped.starts_with("Odeion 0.1.0 (android) playback log\n"),
            "{dumped}"
        );
        assert!(dumped.contains("[service] started (app)"), "{dumped}");
        assert!(
            dumped.contains("[session] active=true zone=browser state=playing"),
            "{dumped}"
        );
        assert!(
            dumped.contains("[focus] request want=true ducks=true"),
            "{dumped}"
        );
        assert!(
            dumped.contains("[transport] the app's own player: playing /v1/sources/tidal/stream/1001"),
            "{dumped}"
        );
        assert!(!dumped.contains("hide"), "{dumped}");
    }

    #[test]
    fn sanitize_strips_url_origin_and_bare_ips() {
        let dirty_url = "connect failed on https://192.168.1.42:7788/v1/sources/tidal/stream/9?token=sec";
        let clean_url = sanitize(dirty_url);
        assert!(clean_url.contains("/v1/sources/tidal/stream/9"), "{clean_url}");
        assert!(!clean_url.contains("192.168.1.42"), "{clean_url}");
        assert!(!clean_url.contains("7788"), "{clean_url}");
        assert!(!clean_url.contains("https://"), "{clean_url}");
        assert!(!clean_url.contains("sec"), "{clean_url}");

        let bare_ip =
            sanitize("timeout talking to 10.0.0.7:7788, host:192.168.1.5. and [fd00::5]:7788 or fe80::1");
        assert!(!bare_ip.contains("10.0.0.7"), "{bare_ip}");
        assert!(!bare_ip.contains("192.168.1.5"), "{bare_ip}");
        assert!(!bare_ip.contains("7788"), "{bare_ip}");
        assert!(!bare_ip.contains("fd00::5"), "{bare_ip}");
        assert!(!bare_ip.contains("fe80::1"), "{bare_ip}");
        assert!(bare_ip.contains("[redacted]"), "{bare_ip}");
    }
}
