//! LRCLIB (`https://lrclib.net`) lyrics client: stepped lookup (`/api/get` with album,
//! `/api/get` without album, `/api/search` by title and artist), version-safe matching,
//! synced-duration checks, and immediate stop on HTTP 429.

use crate::lyrics::{FoundLyrics, LookupError, LyricsSource, Outcome, Query};
use reqwest::header::USER_AGENT;
use serde::Deserialize;
use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

pub const SOURCE_ID: &str = "lrclib";
pub const DEFAULT_BASE: &str = "https://lrclib.net";

const REQUEST_TIMEOUT: Duration = Duration::from_secs(6);
const MAX_DURATION_DIFF_SECS: f64 = 6.0;
const MAX_SYNC_END_SLACK_MS: u64 = 6_000;

/// LRCLIB source implementation.
#[derive(Debug, Clone)]
pub struct Client {
    http: reqwest::Client,
    base_url: String,
    user_agent: Option<String>,
}

impl Client {
    pub fn new(http: reqwest::Client, base_url: impl Into<String>, user_agent: Option<String>) -> Self {
        Self {
            http,
            base_url: base_url.into().trim_end_matches('/').to_string(),
            user_agent,
        }
    }
}

impl LyricsSource for Client {
    fn id(&self) -> &'static str {
        SOURCE_ID
    }

    fn lookup<'a>(
        &'a self,
        query: &'a Query<'a>,
    ) -> Pin<Box<dyn Future<Output = Result<Outcome, LookupError>> + Send + 'a>> {
        Box::pin(lookup(
            &self.http,
            &self.base_url,
            self.user_agent.as_deref(),
            query,
        ))
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Hit {
    #[serde(default)]
    track_name: Option<String>,
    #[serde(default)]
    artist_name: Option<String>,
    #[serde(default)]
    album_name: Option<String>,
    #[serde(default)]
    duration: Option<f64>,
    #[serde(default)]
    instrumental: bool,
    #[serde(default)]
    plain_lyrics: Option<String>,
    #[serde(default)]
    synced_lyrics: Option<String>,
}

/// Look up lyrics on LRCLIB in steps, stopping at the first good answer or on 429/upstream error.
pub async fn lookup(
    http: &reqwest::Client,
    base_url: &str,
    user_agent: Option<&str>,
    query: &Query<'_>,
) -> Result<Outcome, LookupError> {
    let title = query.title.trim();
    let artist = query.artist.trim();
    if title.is_empty() || artist.is_empty() {
        return Ok(Outcome::NotFound);
    }
    let album = query.album.map(str::trim).filter(|a| !a.is_empty());
    let clean_query = Query {
        title,
        artist,
        album,
        duration_ms: query.duration_ms.filter(|&d| d > 0),
    };
    let base = base_url.trim_end_matches('/');
    let duration_s = clean_query
        .duration_ms
        .map(|d| (d + 500) / 1000)
        .filter(|&s| s > 0);

    // Step 1: /api/get with title, artist, album (when present), and duration.
    let mut q1: Vec<(&str, String)> = vec![
        ("track_name", title.to_string()),
        ("artist_name", artist.to_string()),
    ];
    if let Some(a) = album {
        q1.push(("album_name", a.to_string()));
    }
    if let Some(s) = duration_s {
        q1.push(("duration", s.to_string()));
    }
    if let Some(hit) = fetch_get(http, base, user_agent, &q1).await? {
        if let Some(outcome) = eval_hit(&clean_query, &hit, false) {
            return Ok(outcome);
        }
    }

    // Step 2: /api/get without album (only when album was sent in step 1).
    if album.is_some() {
        let mut q2: Vec<(&str, String)> = vec![
            ("track_name", title.to_string()),
            ("artist_name", artist.to_string()),
        ];
        if let Some(s) = duration_s {
            q2.push(("duration", s.to_string()));
        }
        if let Some(hit) = fetch_get(http, base, user_agent, &q2).await? {
            if let Some(outcome) = eval_hit(&clean_query, &hit, false) {
                return Ok(outcome);
            }
        }
    }

    // Step 3: /api/search by tidied title and artist.
    let search_t = search_title(title);
    let q3 = [("track_name", search_t.as_str()), ("artist_name", artist)];
    let hits = fetch_search(http, base, user_agent, &q3).await?;
    if let Some(outcome) = pick_best_search_hit(&clean_query, &hits) {
        return Ok(outcome);
    }

    // Step 3b: if multi-artist credit ("A, B" or "A & B") returned no match, try primary artist
    // once; strict matching still rejects unrelated prefixes like "Tyler" for "Tyler, The Creator".
    if let Some(primary) = primary_artist(artist) {
        let q3b = [
            ("track_name", search_t.as_str()),
            ("artist_name", primary.as_str()),
        ];
        let hits = fetch_search(http, base, user_agent, &q3b).await?;
        if let Some(outcome) = pick_best_search_hit(&clean_query, &hits) {
            return Ok(outcome);
        }
    }

    Ok(Outcome::NotFound)
}

async fn send_request(
    http: &reqwest::Client,
    url: &str,
    query: &[(&str, impl AsRef<str>)],
    user_agent: Option<&str>,
) -> Result<reqwest::Response, LookupError> {
    let pairs: Vec<(&str, &str)> = query.iter().map(|(k, v)| (*k, v.as_ref())).collect();
    let mut req = http.get(url).query(&pairs);
    if let Some(ua) = user_agent.filter(|u| !u.trim().is_empty()) {
        req = req.header(USER_AGENT, ua);
    }
    let resp = tokio::time::timeout(REQUEST_TIMEOUT, req.send())
        .await
        .map_err(|_| LookupError::Upstream("LRCLIB timed out".into()))?
        .map_err(|e| LookupError::Upstream(format!("LRCLIB unreachable: {e}")))?;

    let status = resp.status().as_u16();
    if status == 429 {
        return Err(LookupError::RateLimited);
    }
    if status >= 500 {
        return Err(LookupError::Upstream(format!("LRCLIB answered {status}")));
    }
    Ok(resp)
}

async fn fetch_get(
    http: &reqwest::Client,
    base: &str,
    user_agent: Option<&str>,
    query: &[(&str, String)],
) -> Result<Option<Hit>, LookupError> {
    let url = format!("{base}/api/get");
    let resp = send_request(http, &url, query, user_agent).await?;
    let status = resp.status();
    if status.as_u16() == 404 {
        return Ok(None);
    }
    if !status.is_success() {
        return Err(LookupError::Upstream(format!(
            "LRCLIB answered {}",
            status.as_u16()
        )));
    }
    let hit = crate::capped::json::<Hit>(resp, crate::capped::MAX_PLAYBACK_JSON_BYTES)
        .await
        .map_err(|e| LookupError::Upstream(format!("LRCLIB response unreadable: {e}")))?;
    Ok(Some(hit))
}

async fn fetch_search(
    http: &reqwest::Client,
    base: &str,
    user_agent: Option<&str>,
    query: &[(&str, &str)],
) -> Result<Vec<Hit>, LookupError> {
    let url = format!("{base}/api/search");
    let resp = send_request(http, &url, query, user_agent).await?;
    let status = resp.status();
    if status.as_u16() == 404 {
        return Ok(Vec::new());
    }
    if !status.is_success() {
        return Err(LookupError::Upstream(format!(
            "LRCLIB answered {}",
            status.as_u16()
        )));
    }
    let hits = crate::capped::json::<Vec<Hit>>(resp, crate::capped::MAX_PLAYBACK_JSON_BYTES)
        .await
        .map_err(|e| LookupError::Upstream(format!("LRCLIB search unreadable: {e}")))?;
    Ok(hits)
}

fn eval_hit(query: &Query<'_>, hit: &Hit, require_names: bool) -> Option<Outcome> {
    let synced_raw = hit
        .synced_lyrics
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let plain_raw = hit
        .plain_lyrics
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if synced_raw.is_none() && plain_raw.is_none() && !hit.instrumental {
        return None;
    }

    let hit_title = hit.track_name.as_deref().map(str::trim).unwrap_or("");
    let hit_artist = hit.artist_name.as_deref().map(str::trim).unwrap_or("");

    if require_names {
        if hit_title.is_empty() || hit_artist.is_empty() {
            return None;
        }
        if !titles_match(query.title, hit_title) || !artists_match(query.artist, hit_artist, query.title) {
            return None;
        }
    } else {
        // Even on /api/get, refuse if the returned names exist and name a different version/artist.
        if !hit_title.is_empty() && !titles_match(query.title, hit_title) {
            return None;
        }
        if !hit_artist.is_empty() && !artists_match(query.artist, hit_artist, query.title) {
            return None;
        }
    }

    if !versions_compatible(
        query.title,
        query.album,
        query.artist,
        hit_title,
        hit.album_name.as_deref(),
        hit_artist,
    ) {
        return None;
    }

    // Duration gate: on /api/search, known song duration requires a hit duration within a few seconds.
    if let Some(song_ms) = query.duration_ms {
        let song_s = song_ms as f64 / 1000.0;
        match hit.duration.filter(|&d| d > 0.0) {
            Some(hit_s) if (hit_s - song_s).abs() > MAX_DURATION_DIFF_SECS => return None,
            None if require_names => return None,
            _ => {}
        }
    }

    if synced_raw.is_none() && plain_raw.is_none() && hit.instrumental {
        return Some(Outcome::Instrumental { source: SOURCE_ID });
    }

    if let Some(synced) = synced_raw {
        if synced_fits(synced, query.duration_ms) {
            return Some(Outcome::Found(FoundLyrics {
                source: SOURCE_ID,
                text: synced.to_string(),
                synced: true,
            }));
        }
        if let Some(plain) = plain_raw {
            return Some(Outcome::Found(FoundLyrics {
                source: SOURCE_ID,
                text: plain.to_string(),
                synced: false,
            }));
        }
        let stripped = strip_lrc_timestamps(synced);
        if !stripped.trim().is_empty() {
            return Some(Outcome::Found(FoundLyrics {
                source: SOURCE_ID,
                text: stripped,
                synced: false,
            }));
        }
    }

    plain_raw.map(|plain| {
        Outcome::Found(FoundLyrics {
            source: SOURCE_ID,
            text: plain.to_string(),
            synced: false,
        })
    })
}

fn pick_best_search_hit(query: &Query<'_>, hits: &[Hit]) -> Option<Outcome> {
    let mut best: Option<(u8, u8, u8, i64, Outcome)> = None;
    for hit in hits {
        let Some(outcome) = eval_hit(query, hit, true) else {
            continue;
        };
        let kind_rank = match &outcome {
            Outcome::Found(f) if f.synced => 0,
            Outcome::Found(_) => 1,
            Outcome::Instrumental { .. } => 2,
            Outcome::NotFound => continue,
        };
        let album_rank = match (query.album, hit.album_name.as_deref()) {
            (Some(qa), Some(ha)) if !qa.trim().is_empty() && fold_text(qa) == fold_text(ha) => 0,
            _ => 1,
        };
        let exact_rank = if hit
            .track_name
            .as_deref()
            .is_some_and(|t| t.trim().eq_ignore_ascii_case(query.title))
            && hit
                .artist_name
                .as_deref()
                .is_some_and(|a| a.trim().eq_ignore_ascii_case(query.artist))
        {
            0
        } else {
            1
        };
        let dur_diff_ms = match (query.duration_ms, hit.duration.filter(|&d| d > 0.0)) {
            (Some(ms), Some(d)) => ((d * 1000.0) - ms as f64).abs() as i64,
            _ => 0,
        };
        let score = (kind_rank, album_rank, exact_rank, dur_diff_ms);
        let replace = match &best {
            None => true,
            Some((k, a, e, d, _)) => score < (*k, *a, *e, *d),
        };
        if replace {
            best = Some((kind_rank, album_rank, exact_rank, dur_diff_ms, outcome));
        }
    }
    best.map(|(_, _, _, _, outcome)| outcome)
}

fn synced_fits(synced: &str, song_duration_ms: Option<u64>) -> bool {
    let Some(song_ms) = song_duration_ms.filter(|&d| d > 0) else {
        // Without knowing the song's length we cannot confirm synced timings fit.
        return false;
    };
    let Some(max_ts) = max_lrc_timestamp_ms(synced) else {
        return false;
    };
    max_ts <= song_ms.saturating_add(MAX_SYNC_END_SLACK_MS)
}

fn max_lrc_timestamp_ms(text: &str) -> Option<u64> {
    let mut max_ms: Option<u64> = None;
    for raw in text.lines() {
        let mut rest = raw.trim_start();
        while let Some(stripped) = rest.strip_prefix('[') {
            let Some(end) = stripped.find(']') else { break };
            let tag = &stripped[..end];
            if let Some(ms) = parse_timestamp_ms(tag) {
                max_ms = Some(max_ms.map_or(ms, |m| m.max(ms)));
            }
            rest = stripped[end + 1..].trim_start();
        }
    }
    max_ms
}

fn parse_timestamp_ms(tag: &str) -> Option<u64> {
    let mut parts: Vec<&str> = tag.split(':').collect();
    if parts.len() < 2 || parts.len() > 3 {
        return None;
    }
    let last = parts.pop()?;
    let (secs, frac) = match last.split_once('.') {
        Some((s, f)) => (s, f),
        None => (last, ""),
    };
    let digits = |s: &str| -> Option<u64> {
        if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        s.parse().ok()
    };
    let secs = digits(secs)?;
    if !frac.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let frac_ms = match frac.len() {
        0 => 0,
        1 => frac.parse::<u64>().ok()? * 100,
        2 => frac.parse::<u64>().ok()? * 10,
        _ => frac[..3].parse::<u64>().ok()?,
    };
    let mut ms = secs.checked_mul(1000)?.checked_add(frac_ms)?;
    let mins = digits(parts.pop()?)?;
    ms = ms.checked_add(mins.checked_mul(60_000)?)?;
    if let Some(h) = parts.pop() {
        ms = ms.checked_add(digits(h)?.checked_mul(3_600_000)?)?;
    }
    Some(ms)
}

/// Strip LRC timestamp prefixes and metadata tags so timed lyrics can be shown as plain text.
pub fn strip_lrc_timestamps(text: &str) -> String {
    let mut out = Vec::new();
    for raw in text.lines() {
        let mut rest = raw.trim_end().trim_start();
        let mut had_ts = false;
        let mut metadata = false;
        while let Some(stripped) = rest.strip_prefix('[') {
            let Some(end) = stripped.find(']') else { break };
            let tag = &stripped[..end];
            if parse_timestamp_ms(tag).is_some() {
                had_ts = true;
            } else if tag.contains(':')
                && tag
                    .split(':')
                    .next()
                    .is_some_and(|k| !k.is_empty() && k.chars().all(|c| c.is_ascii_alphabetic()))
            {
                metadata = true;
            } else {
                break;
            }
            rest = stripped[end + 1..].trim_start();
        }
        if metadata && !had_ts {
            continue;
        }
        let line = rest.trim();
        if !line.is_empty() {
            out.push(line.to_string());
        }
    }
    out.join("\n")
}

/// Fold case, diacritics, `&` -> `and`, and punctuation to spaces.
pub fn fold_text(s: &str) -> String {
    let mut folded = String::with_capacity(s.len());
    for c in s.to_lowercase().chars() {
        match c {
            '\u{0300}'..='\u{036f}'
            | '\u{1ab0}'..='\u{1aff}'
            | '\u{1dc0}'..='\u{1dff}'
            | '\u{20d0}'..='\u{20ff}'
            | '\u{fe20}'..='\u{fe2f}' => continue,
            'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' | 'ă' | 'ą' => folded.push('a'),
            'æ' => folded.push_str("ae"),
            'ç' | 'ć' | 'č' => folded.push('c'),
            'ď' | 'đ' => folded.push('d'),
            'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ė' | 'ę' | 'ě' => folded.push('e'),
            'ì' | 'í' | 'î' | 'ï' | 'ī' | 'į' | 'ı' => folded.push('i'),
            'ł' | 'ľ' | 'ĺ' => folded.push('l'),
            'ñ' | 'ń' | 'ň' => folded.push('n'),
            'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' | 'ő' => folded.push('o'),
            'œ' => folded.push_str("oe"),
            'ŕ' | 'ř' => folded.push('r'),
            'ś' | 'š' | 'ş' => folded.push('s'),
            'ß' => folded.push_str("ss"),
            'ť' | 'ţ' => folded.push('t'),
            'ù' | 'ú' | 'û' | 'ü' | 'ū' | 'ů' | 'ű' => folded.push('u'),
            'ý' | 'ÿ' => folded.push('y'),
            'ź' | 'ż' | 'ž' => folded.push('z'),
            '&' => folded.push_str(" and "),
            _ => folded.push(c),
        }
    }
    folded
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn strip_leading_the(folded: &str) -> &str {
    match folded.strip_prefix("the ") {
        Some(rest) if !rest.is_empty() => rest,
        _ => folded,
    }
}

/// Strip bracketed suffixes, `" - ..."`, and unbracketed `feat./ft./featuring ...` for title matching.
fn bare_title(s: &str) -> String {
    let head = s.split(" - ").next().unwrap_or(s);
    let mut out = String::new();
    let mut depth = 0u32;
    for c in head.chars() {
        match c {
            '(' | '[' => depth += 1,
            ')' | ']' => depth = depth.saturating_sub(1),
            _ if depth == 0 => out.push(c),
            _ => {}
        }
    }
    // Strip unbracketed "feat. X" / "ft. X" / "featuring X" from the tail.
    let lower = out.to_ascii_lowercase();
    for sep in [" feat. ", " feat ", " ft. ", " ft ", " featuring "] {
        if let Some(at) = lower.find(sep) {
            out.truncate(at);
            break;
        }
    }
    let clean = out.split_whitespace().collect::<Vec<_>>().join(" ");
    if fold_text(&clean).is_empty() {
        s.trim().to_string()
    } else {
        clean
    }
}

/// Title sent to `/api/search`: brackets and neutral `- Remaster` suffixes removed while keeping
/// non-neutral words if the title itself needs them.
fn search_title(s: &str) -> String {
    let bare = bare_title(s);
    if bare.is_empty() {
        s.trim().to_string()
    } else {
        bare
    }
}

fn titles_match(query_title: &str, hit_title: &str) -> bool {
    let qt = fold_text(&bare_title(query_title));
    let ht = fold_text(&bare_title(hit_title));
    !qt.is_empty() && qt == ht
}

fn artist_parts(s: &str) -> Vec<String> {
    let mut t = format!(" {} ", s.to_lowercase());
    for sep in [
        " featuring ",
        " feat. ",
        " feat ",
        " ft. ",
        " ft ",
        " with ",
        " and ",
        " x ",
        " vs. ",
        " vs ",
    ] {
        t = t.replace(sep, "|");
    }
    t.split(['|', ',', ';', '/', '&', '+'])
        .map(fold_text)
        .filter(|p| !p.is_empty())
        .collect()
}

fn primary_artist(s: &str) -> Option<String> {
    let parts = split_raw_artists(s);
    if parts.len() < 2 {
        return None;
    }
    let first = parts[0].trim();
    if first.is_empty() || first == s.trim() {
        return None;
    }
    // Never truncate single artists with commas like "Tyler, The Creator" or "Sammy Davis, Jr."
    let second_folded = fold_text(parts[1]);
    if second_folded.starts_with("the ")
        || matches!(
            second_folded.as_str(),
            "jr" | "sr" | "ii" | "iii" | "iv" | "inc" | "ltd"
        )
    {
        return None;
    }
    Some(first.to_string())
}

fn split_raw_artists(s: &str) -> Vec<&str> {
    let lower = s.to_ascii_lowercase();
    for sep in [
        " featuring ",
        " feat. ",
        " feat ",
        " ft. ",
        " ft ",
        " & ",
        ", ",
        "; ",
        " / ",
    ] {
        if let Some(idx) = lower.find(sep) {
            let left = s[..idx].trim();
            let right = s[idx + sep.len()..].trim();
            if !left.is_empty() && !right.is_empty() {
                return vec![left, right];
            }
        }
    }
    vec![s.trim()]
}

fn artists_match(query_artist: &str, hit_artist: &str, query_title: &str) -> bool {
    let qa = fold_text(query_artist);
    let ha = fold_text(hit_artist);
    if qa.is_empty() || ha.is_empty() {
        return false;
    }
    if qa == ha || strip_leading_the(&qa) == strip_leading_the(&ha) {
        return true;
    }
    let qp = artist_parts(query_artist);
    let hp = artist_parts(hit_artist);
    if qp.is_empty() || hp.is_empty() {
        return false;
    }
    if qp == hp {
        return true;
    }
    // Query names multiple artists ("Dr. Peacock, Sefa") and hit names the primary/subset ("Dr. Peacock").
    if qp.len() >= 2 && hp.len() < qp.len() && hp[0] == qp[0] && hp.iter().all(|p| qp.contains(p)) {
        let dropped_looks_like_single_name = qp.iter().any(|p| {
            !hp.contains(p)
                && (p.starts_with("the ")
                    || matches!(p.as_str(), "jr" | "sr" | "ii" | "iii" | "iv" | "inc" | "ltd"))
        });
        if !dropped_looks_like_single_name {
            return true;
        }
    }
    // Hit names extra featured artist that appears in the query's title ("Song (feat. B)" by "A").
    if hp.len() > qp.len() && hp[0] == qp[0] && qp.iter().all(|p| hp.contains(p)) {
        let qt = fold_text(query_title);
        if hp.iter().all(|p| qp.contains(p) || qt.contains(p)) {
            return true;
        }
    }
    false
}

const NEUTRAL_WORDS: &[&str] = &[
    "remaster",
    "remastered",
    "remasters",
    "remastering",
    "mastered",
    "digital",
    "digitally",
    "version",
    "album",
    "single",
    "lp",
    "original",
    "mix",
    "deluxe",
    "edition",
    "expanded",
    "anniversary",
    "bonus",
    "track",
    "main",
    "explicit",
    "clean",
    "mono",
    "stereo",
    "audio",
    "official",
    "the",
    "a",
];

fn neutral_qualifier(words: &[&str]) -> bool {
    if words.is_empty() {
        return true;
    }
    let year = |w: &str| {
        w.len() == 4 && w.chars().all(|c| c.is_ascii_digit()) && (w.starts_with("19") || w.starts_with("20"))
    };
    let ordinal = |w: &str| {
        let d: String = w.chars().take_while(|c| c.is_ascii_digit()).collect();
        !d.is_empty() && ["st", "nd", "rd", "th"].contains(&&w[d.len()..])
    };
    let has = |x: &str| words.contains(&x);
    words
        .iter()
        .all(|w| NEUTRAL_WORDS.contains(w) || year(w) || ordinal(w))
        && (!has("mix") || has("original"))
        && (!has("version")
            || [
                "album",
                "single",
                "lp",
                "original",
                "main",
                "remaster",
                "remastered",
            ]
            .iter()
            .any(|x| has(x)))
}

fn title_parts(title: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut depth = 0u32;
    let mut cur = String::new();
    let (head, tail) = match title.split_once(" - ") {
        Some((h, t)) => (h, Some(t)),
        None => (title, None),
    };
    for c in head.chars() {
        match c {
            '(' | '[' => {
                if depth == 0 {
                    cur.clear();
                }
                depth += 1;
            }
            ')' | ']' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    parts.push(std::mem::take(&mut cur));
                }
            }
            c if depth > 0 => cur.push(c),
            _ => {}
        }
    }
    if let Some(t) = tail {
        let mut plain = String::new();
        let mut d = 0u32;
        let mut inner = String::new();
        for c in t.chars() {
            match c {
                '(' | '[' => {
                    d += 1;
                    inner.clear();
                }
                ')' | ']' => {
                    d = d.saturating_sub(1);
                    if d == 0 {
                        parts.push(std::mem::take(&mut inner));
                    }
                }
                c if d > 0 => inner.push(c),
                c => plain.push(c),
            }
        }
        parts.push(plain);
    }
    parts
}

fn is_featuring_part(part: &str, credits: &[&str]) -> bool {
    let folded = fold_text(part);
    let mut words = folded.split_whitespace();
    match words.next() {
        Some("feat" | "ft" | "featuring") => true,
        Some("with") => {
            let rest = words.collect::<Vec<_>>().join(" ");
            !rest.is_empty()
                && credits.iter().any(|c| {
                    let cf = fold_text(c);
                    cf == rest || format!(" {cf} ").contains(&format!(" {rest} "))
                })
        }
        _ => false,
    }
}

fn normal_qualifier_words(part: &str) -> Vec<String> {
    const FILLER: &[&str] = &["at", "the", "a", "an", "in", "on", "of", "and", "from"];
    let folded = fold_text(part);
    let mut words: Vec<String> = folded
        .split_whitespace()
        .filter(|w| !w.is_empty() && !FILLER.contains(w))
        .map(str::to_string)
        .collect();
    words.sort();
    words.dedup();
    words
}

fn title_qualifiers(title: &str, credits: &[&str]) -> Vec<String> {
    let mut out: Vec<String> = title_parts(title)
        .iter()
        .filter(|p| !is_featuring_part(p, credits))
        .map(|p| normal_qualifier_words(p))
        .filter(|w| {
            let ws: Vec<&str> = w.iter().map(String::as_str).collect();
            !neutral_qualifier(&ws)
        })
        .map(|w| w.join(" "))
        .collect();
    out.sort();
    out.dedup();
    out
}

const VERSION_WORDS: &[(&str, &str)] = &[
    ("live", "live"),
    ("concert", "live"),
    ("unplugged", "live"),
    ("remix", "remix"),
    ("remixed", "remix"),
    ("remixes", "remix"),
    ("rmx", "remix"),
    ("rework", "remix"),
    ("bootleg", "remix"),
    ("mashup", "remix"),
    ("cover", "cover"),
    ("covers", "cover"),
    ("tribute", "cover"),
    ("karaoke", "karaoke"),
    ("parody", "cover"),
    ("instrumental", "instrumental"),
    ("acoustic", "acoustic"),
    ("demo", "demo"),
    ("rehearsal", "demo"),
    ("acapella", "acapella"),
    ("cappella", "acapella"),
    ("slowed", "slowed"),
    ("nightcore", "nightcore"),
];

fn album_version_markers(album: Option<&str>) -> Vec<&'static str> {
    let Some(album) = album.map(str::trim).filter(|a| !a.is_empty()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    // 1. Bracketed / " - " parts of the album name.
    for part in title_parts(album) {
        let folded = fold_text(&part);
        for w in folded.split_whitespace() {
            if let Some((_, kind)) = VERSION_WORDS.iter().find(|(word, _)| *word == w) {
                if !out.contains(kind) {
                    out.push(*kind);
                }
            }
        }
    }
    // 2. Unambiguous phrases anywhere in the album name.
    let f = format!(" {} ", fold_text(album));
    for (phrase, kind) in [
        (" live at ", "live"),
        (" live in ", "live"),
        (" live from ", "live"),
        (" live on ", "live"),
        (" mtv unplugged ", "live"),
        (" karaoke ", "karaoke"),
        (" tribute to ", "cover"),
        (" originally performed by ", "cover"),
        (" made famous by ", "cover"),
        (" in the style of ", "cover"),
        (" cover version ", "cover"),
        (" remixed ", "remix"),
    ] {
        if f.contains(phrase) && !out.contains(&kind) {
            out.push(kind);
        }
    }
    out.sort_unstable();
    out
}

fn artist_looks_like_cover_or_karaoke(artist: &str) -> bool {
    let f = format!(" {} ", fold_text(artist));
    [
        " karaoke ",
        " tribute ",
        " cover ",
        " originally performed ",
        " made famous ",
        " in the style of ",
    ]
    .iter()
    .any(|p| f.contains(p))
}

fn versions_compatible(
    query_title: &str,
    query_album: Option<&str>,
    query_artist: &str,
    hit_title: &str,
    hit_album: Option<&str>,
    hit_artist: &str,
) -> bool {
    if artist_looks_like_cover_or_karaoke(hit_artist) && !artist_looks_like_cover_or_karaoke(query_artist) {
        return false;
    }
    let credits = [query_artist, hit_artist];
    let q_ctx = album_version_markers(query_album);
    let h_ctx = album_version_markers(hit_album);

    let q_quals: Vec<String> = title_qualifiers(query_title, &credits)
        .into_iter()
        .filter(|q| !q_ctx.iter().any(|m| q == m))
        .collect();
    let h_quals: Vec<String> = title_qualifiers(hit_title, &credits)
        .into_iter()
        .filter(|q| !h_ctx.iter().any(|m| q == m))
        .collect();
    if q_quals != h_quals {
        return false;
    }
    // Also reject if one album carries a live/remix/cover/karaoke marker the other side doesn't.
    let q_all: Vec<&str> = q_ctx
        .iter()
        .copied()
        .chain(
            VERSION_WORDS
                .iter()
                .filter(|(w, _)| fold_text(query_title).split_whitespace().any(|tw| tw == *w))
                .map(|(_, k)| *k),
        )
        .collect();
    let h_all: Vec<&str> = h_ctx
        .iter()
        .copied()
        .chain(
            VERSION_WORDS
                .iter()
                .filter(|(w, _)| fold_text(hit_title).split_whitespace().any(|tw| tw == *w))
                .map(|(_, k)| *k),
        )
        .collect();
    for m in &h_ctx {
        if !q_all.contains(m) {
            return false;
        }
    }
    for m in &q_ctx {
        if !h_all.contains(m) {
            return false;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::{Query as AxumQuery, State};
    use axum::http::StatusCode;
    use axum::routing::get;
    use axum::{Json, Router};
    use serde_json::{json, Value};
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    #[test]
    fn tidying_and_version_safety_match_only_safe_variants() {
        assert!(titles_match("Blinding Lights (2020 Remaster)", "Blinding Lights"));
        assert!(titles_match("Café Del Mar", "Cafe del Mar"));
        assert!(titles_match("Song (feat. Guest)", "Song"));
        assert!(titles_match("Mr. Brightside", "Mr Brightside"));

        assert!(artists_match(
            "Tyler, The Creator",
            "Tyler, The Creator",
            "See You Again"
        ));
        assert!(!artists_match("Tyler, The Creator", "Tyler", "See You Again"));
        assert!(artists_match(
            "Earth, Wind & Fire",
            "Earth, Wind and Fire",
            "September"
        ));
        assert!(artists_match("Dr. Peacock, Sefa", "Dr. Peacock", "Come On"));
        assert!(artists_match("The Killers", "Killers", "Mr. Brightside"));

        // Wrong versions must be refused
        assert!(!versions_compatible(
            "Yesterday",
            Some("Help!"),
            "The Beatles",
            "Yesterday (Live at Shea Stadium)",
            Some("Anthology"),
            "The Beatles",
        ));
        assert!(!versions_compatible(
            "Blinding Lights",
            Some("After Hours"),
            "The Weeknd",
            "Blinding Lights (Major Lazer Remix)",
            Some("After Hours (Remix)"),
            "The Weeknd",
        ));
        assert!(!versions_compatible(
            "Creep",
            Some("Pablo Honey"),
            "Radiohead",
            "Creep",
            Some("Creep (Karaoke Tribute to Radiohead)"),
            "Radiohead",
        ));
        assert!(!versions_compatible(
            "Creep",
            Some("Pablo Honey"),
            "Radiohead",
            "Creep (Cover)",
            Some("Covers"),
            "Radiohead",
        ));
        // Neutral remasters and matching live versions pass
        assert!(versions_compatible(
            "Mr. Brightside (2013 Remaster)",
            Some("Hot Fuss"),
            "The Killers",
            "Mr. Brightside",
            Some("Direct Hits"),
            "The Killers",
        ));
        assert!(versions_compatible(
            "Live Forever",
            Some("Definitely Maybe"),
            "Oasis",
            "Live Forever",
            Some("Time Flies"),
            "Oasis",
        ));
        // Plural "Remixes" / "Covers" in album names refused
        assert!(!versions_compatible(
            "Blinding Lights",
            Some("After Hours"),
            "The Weeknd",
            "Blinding Lights",
            Some("After Hours (Remixes)"),
            "The Weeknd",
        ));
        // Non-ASCII byte-length-changing characters must never panic or corrupt slices
        assert_eq!(bare_title("ẞé feat. Guest"), "ẞé");
        assert_eq!(split_raw_artists("İ, É"), vec!["İ", "É"]);
        assert_eq!(split_raw_artists("ẞ, Artist"), vec!["ẞ", "Artist"]);
    }

    #[test]
    fn strip_lrc_timestamps_turns_synced_into_plain() {
        let lrc =
            "[ti:Song]\n[ar:Artist]\n[00:01.00]First line\n[00:05.50][00:10.00]Second line\n[00:12.00]\n";
        assert_eq!(strip_lrc_timestamps(lrc), "First line\nSecond line");
    }

    #[derive(Default)]
    struct MockState {
        gets: AtomicUsize,
        searches: AtomicUsize,
        last_ua: std::sync::Mutex<Option<String>>,
        mode: std::sync::Mutex<String>,
    }

    async fn mock_server(mode: &str) -> (Arc<MockState>, String) {
        let st = Arc::new(MockState {
            mode: std::sync::Mutex::new(mode.into()),
            ..Default::default()
        });
        let app =
            Router::new()
                .route(
                    "/api/get",
                    get(
                        |State(st): State<Arc<MockState>>,
                         headers: axum::http::HeaderMap,
                         AxumQuery(q): AxumQuery<HashMap<String, String>>| async move {
                            st.gets.fetch_add(1, Ordering::SeqCst);
                            *st.last_ua.lock().unwrap() = headers
                                .get("user-agent")
                                .and_then(|v| v.to_str().ok())
                                .map(str::to_string);
                            let mode = st.mode.lock().unwrap().clone();
                            match mode.as_str() {
                                "429" => (StatusCode::TOO_MANY_REQUESTS, Json(json!({"error": "slow down"}))),
                                "500" => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({"error": "boom"}))),
                                "no-album-fallback" => {
                                    if q.contains_key("album_name") {
                                        (StatusCode::NOT_FOUND, Json(json!({"statusCode": 404})))
                                    } else {
                                        (
                                            StatusCode::OK,
                                            Json(json!({
                                                "trackName": q.get("track_name"),
                                                "artistName": q.get("artist_name"),
                                                "duration": 200,
                                                "instrumental": false,
                                                "syncedLyrics": "[00:01.00]Found without album",
                                                "plainLyrics": "Found without album"
                                            })),
                                        )
                                    }
                                }
                                "instrumental" => (
                                    StatusCode::OK,
                                    Json(json!({
                                        "trackName": q.get("track_name"),
                                        "artistName": q.get("artist_name"),
                                        "duration": 200,
                                        "instrumental": true,
                                        "plainLyrics": "",
                                        "syncedLyrics": ""
                                    })),
                                ),
                                "search-only" | "wrong-versions" | "bad-sync-len" => {
                                    (StatusCode::NOT_FOUND, Json(json!({"statusCode": 404})))
                                }
                                _ => (StatusCode::NOT_FOUND, Json(json!({"statusCode": 404}))),
                            }
                        },
                    ),
                )
                .route(
                    "/api/search",
                    get(
                        |State(st): State<Arc<MockState>>,
                         AxumQuery(_q): AxumQuery<HashMap<String, String>>| async move {
                            st.searches.fetch_add(1, Ordering::SeqCst);
                            let mode = st.mode.lock().unwrap().clone();
                            let body: Value = match mode.as_str() {
                                "search-only" => json!([
                                    {
                                        "trackName": "Animals (Live at Tomorrowland)",
                                        "artistName": "Martin Garrix",
                                        "duration": 304,
                                        "instrumental": false,
                                        "plainLyrics": "Wrong live words",
                                        "syncedLyrics": "[00:01.00]Wrong live words"
                                    },
                                    {
                                        "trackName": "Animals",
                                        "artistName": "Martin Garrix",
                                        "duration": 304,
                                        "instrumental": false,
                                        "plainLyrics": "We are the animals",
                                        "syncedLyrics": "[00:02.00]We are the animals"
                                    }
                                ]),
                                "primary-artist-fallback" => {
                                    if _q.get("artist_name").map(String::as_str) == Some("Dr. Peacock") {
                                        json!([{
                                            "trackName": "Come On",
                                            "artistName": "Dr. Peacock",
                                            "duration": 200,
                                            "plainLyrics": "Step 3b words"
                                        }])
                                    } else {
                                        json!([])
                                    }
                                }
                                "wrong-versions" => json!([
                                    {
                                        "trackName": "Song (Live)",
                                        "artistName": "Band",
                                        "duration": 200,
                                        "plainLyrics": "Live words"
                                    },
                                    {
                                        "trackName": "Song (Club Remix)",
                                        "artistName": "Band",
                                        "duration": 200,
                                        "plainLyrics": "Remix words"
                                    },
                                    {
                                        "trackName": "Song (Cover)",
                                        "artistName": "Band",
                                        "duration": 200,
                                        "plainLyrics": "Cover words"
                                    },
                                    {
                                        "trackName": "Song",
                                        "artistName": "Band",
                                        "duration": 250,
                                        "plainLyrics": "Too long"
                                    }
                                ]),
                                "bad-sync-len" => json!([
                                    {
                                        "trackName": "Song",
                                        "artistName": "Band",
                                        "duration": 200,
                                        "plainLyrics": "Plain fallback",
                                        "syncedLyrics": "[00:05.00]Line 1\n[04:30.00]Past end"
                                    }
                                ]),
                                _ => json!([]),
                            };
                            (StatusCode::OK, Json(body))
                        },
                    ),
                )
                .with_state(st.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (st, format!("http://{addr}"))
    }

    #[tokio::test]
    async fn stepped_lookup_drops_album_then_uses_filtered_search() {
        let http = reqwest::Client::new();

        // Step 2: /api/get without album succeeds
        let (st, base) = mock_server("no-album-fallback").await;
        let ua = crate::lyrics::phone_user_agent();
        let q = Query {
            title: "Blinding Lights",
            artist: "The Weeknd",
            album: Some("After Hours (Deluxe)"),
            duration_ms: Some(200_000),
        };
        let got = lookup(&http, &base, Some(&ua), &q).await.unwrap();
        assert_eq!(
            got,
            Outcome::Found(FoundLyrics {
                source: "lrclib",
                text: "[00:01.00]Found without album".into(),
                synced: true,
            })
        );
        assert_eq!(st.gets.load(Ordering::SeqCst), 2);
        assert_eq!(st.searches.load(Ordering::SeqCst), 0);
        assert_eq!(st.last_ua.lock().unwrap().as_deref(), Some(ua.as_str()));

        // Step 3: /api/search matches 4s duration diff and refuses live version
        let (st, base) = mock_server("search-only").await;
        let q = Query {
            title: "Animals (Remastered)",
            artist: "Martin Garrix",
            album: Some("Other Album"),
            duration_ms: Some(300_000),
        };
        let got = lookup(&http, &base, None, &q).await.unwrap();
        assert_eq!(
            got,
            Outcome::Found(FoundLyrics {
                source: "lrclib",
                text: "[00:02.00]We are the animals".into(),
                synced: true,
            })
        );
        assert_eq!(st.gets.load(Ordering::SeqCst), 2);
        assert_eq!(st.searches.load(Ordering::SeqCst), 1);

        // Step 3b: multi-artist credit ("Dr. Peacock, Sefa") falls back to primary artist search,
        // while single-artist comma name ("Tyler, The Creator") does NOT fire Step 3b.
        let (st, base) = mock_server("primary-artist-fallback").await;
        let q = Query {
            title: "Come On",
            artist: "Dr. Peacock, Sefa",
            album: None,
            duration_ms: Some(200_000),
        };
        assert_eq!(
            lookup(&http, &base, None, &q).await.unwrap(),
            Outcome::Found(FoundLyrics {
                source: "lrclib",
                text: "Step 3b words".into(),
                synced: false,
            })
        );
        assert_eq!(st.searches.load(Ordering::SeqCst), 2);

        let (st, base) = mock_server("primary-artist-fallback").await;
        let q_tyler = Query {
            title: "See You Again",
            artist: "Tyler, The Creator",
            album: None,
            duration_ms: Some(200_000),
        };
        assert_eq!(
            lookup(&http, &base, None, &q_tyler).await.unwrap(),
            Outcome::NotFound
        );
        assert_eq!(st.searches.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn refuses_wrong_versions_handles_instrumental_stops_on_429_and_downgrades_unfit_sync() {
        let http = reqwest::Client::new();

        let (_st, base) = mock_server("wrong-versions").await;
        let q = Query {
            title: "Song",
            artist: "Band",
            album: None,
            duration_ms: Some(200_000),
        };
        assert_eq!(lookup(&http, &base, None, &q).await.unwrap(), Outcome::NotFound);

        let (_st, base) = mock_server("instrumental").await;
        assert_eq!(
            lookup(&http, &base, None, &q).await.unwrap(),
            Outcome::Instrumental { source: "lrclib" }
        );

        let (st, base) = mock_server("429").await;
        let q_with_album = Query {
            title: "Song",
            artist: "Band",
            album: Some("Album"),
            duration_ms: Some(200_000),
        };
        assert_eq!(
            lookup(&http, &base, None, &q_with_album).await,
            Err(LookupError::RateLimited)
        );
        assert_eq!(st.gets.load(Ordering::SeqCst), 1, "must stop immediately on 429");
        assert_eq!(st.searches.load(Ordering::SeqCst), 0);

        // Synced timestamps past song duration -> plain text fallback
        let (_st, base) = mock_server("bad-sync-len").await;
        assert_eq!(
            lookup(&http, &base, None, &q).await.unwrap(),
            Outcome::Found(FoundLyrics {
                source: "lrclib",
                text: "Plain fallback".into(),
                synced: false,
            })
        );

        // Unknown song duration -> synced cannot be verified, shown as plain text
        assert_eq!(
            lookup(
                &http,
                &base,
                None,
                &Query {
                    title: "Song",
                    artist: "Band",
                    album: None,
                    duration_ms: None,
                }
            )
            .await
            .unwrap(),
            Outcome::Found(FoundLyrics {
                source: "lrclib",
                text: "Plain fallback".into(),
                synced: false,
            })
        );
    }

    #[tokio::test]
    async fn oversized_lrclib_answer_is_refused() {
        let max = crate::capped::MAX_PLAYBACK_JSON_BYTES;
        let mut body =
            br#"{"trackName":"Song","artistName":"Band","plainLyrics":"Words","duration":180.0}"#.to_vec();
        body.resize(max + 1, b' ');
        let app = Router::new().route("/api/get", get(move || async move { body }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let q = Query {
            title: "Song",
            artist: "Band",
            album: None,
            duration_ms: Some(180_000),
        };
        let err = lookup(&reqwest::Client::new(), &format!("http://{addr}"), None, &q)
            .await
            .unwrap_err();
        let needle = format!("longer than {} KiB", max >> 10);
        assert!(
            matches!(err, LookupError::Upstream(ref msg) if msg.contains(&needle)),
            "{err:?}"
        );
    }
}
