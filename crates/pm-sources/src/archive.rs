//! Internet Archive audio collections (Live Music Archive, netlabels, public domain 78s).
//!
//! Search goes through `advancedsearch.php` (never matching restricted items); an item's tracks come
//! from `/metadata/{id}`, keeping the best public audio format per recording.

use crate::types::{SourceHit, SourceItem, SourceTrack};
use crate::{SourceError, StatusCode};
use base64::Engine;

pub const SOURCE_ID: &str = "archive";
pub const DEFAULT_BASE: &str = "https://archive.org";
pub const TRACK_URI_PREFIX: &str = "archive:track:";

/// The part of every search query that keeps to audio items anyone may play.
const OPEN_ITEMS: &str = "mediatype:(audio) AND NOT access-restricted-item:(true)";

fn upstream(e: impl std::fmt::Display) -> SourceError {
    SourceError::new(StatusCode::BAD_GATEWAY, format!("internet archive: {e}"))
}

/// Canonical page URL of an Internet Archive item (`https://archive.org/details/<id>`).
pub fn page_url(id: &str) -> String {
    format!("https://archive.org/details/{id}")
}

/// Queue URI used on phone mode so audio streams through the app's own local proxy
/// (`/v1/sources/archive/stream/{token}`) rather than straight off-origin HTTP.
pub fn track_uri(id: &str, file: &str) -> String {
    format!("{TRACK_URI_PREFIX}{}", track_token(id, file))
}

/// URL-safe token encoding `(id, file)` with a NUL separator (`[A-Za-z0-9_-]` only).
pub fn track_token(id: &str, file: &str) -> String {
    let mut raw = Vec::with_capacity(id.len() + 1 + file.len());
    raw.extend_from_slice(id.as_bytes());
    raw.push(0);
    raw.extend_from_slice(file.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw)
}

/// Decode `archive:track:<token>` back to `(item_id, file)`, rejecting traversal segments.
pub fn parse_track_uri(uri: &str) -> Option<(String, String)> {
    parse_track_token(uri.strip_prefix(TRACK_URI_PREFIX)?)
}

/// Whether a decoded Archive track file path stays strictly within its item directory.
pub fn valid_track_file(file: &str) -> bool {
    !file.is_empty()
        && !file.starts_with('/')
        && !file.contains('\0')
        && !file.split('/').any(|s| s.is_empty() || s == "." || s == "..")
}

/// Decode an Archive stream token back to `(item_id, file)`, rejecting traversal segments.
pub fn parse_track_token(token: &str) -> Option<(String, String)> {
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(token)
        .ok()?;
    let sep = raw.iter().position(|&b| b == 0)?;
    let id = std::str::from_utf8(&raw[..sep]).ok()?;
    let file = std::str::from_utf8(&raw[sep + 1..]).ok()?;
    if !valid_id(id) || !valid_track_file(file) {
        return None;
    }
    Some((id.to_string(), file.to_string()))
}

pub fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id != "."
        && id != ".."
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

pub fn stream_url(base: &str, id: &str, file: &str) -> String {
    format!(
        "{}/download/{id}/{}",
        base.trim_end_matches('/'),
        urlencode_path(file)
    )
}

/// Search Internet Archive audio collections.
pub async fn search(
    http: &reqwest::Client,
    base: &str,
    term: &str,
    limit: u32,
) -> Result<Vec<SourceHit>, SourceError> {
    let query = search_query(term);
    let url = format!("{}/advancedsearch.php", base.trim_end_matches('/'));
    let resp = http
        .get(&url)
        .query(&[
            ("q", query.as_str()),
            ("fl[]", "identifier"),
            ("fl[]", "title"),
            ("fl[]", "creator"),
            ("fl[]", "year"),
            ("fl[]", "downloads"),
            ("rows", &limit.to_string()),
            ("page", "1"),
            ("output", "json"),
        ])
        .send()
        .await
        .map_err(|e| upstream(e.without_url()))?;
    if !resp.status().is_success() {
        return Err(upstream(format!("search answered {}", resp.status())));
    }
    let v: serde_json::Value = crate::capped::json(resp, crate::capped::MAX_JSON_BYTES)
        .await
        .map_err(upstream)?;
    Ok(parse_search(&v))
}

/// Fetch one Archive item from `{base}/metadata/{id}`.
pub async fn item(http: &reqwest::Client, base: &str, id: &str) -> Result<SourceItem, SourceError> {
    let (item, _) = item_with_files(http, base, id).await?;
    Ok(item)
}

/// Fetch one Archive item along with each track's raw archive filename (for phone stream tokens).
pub async fn item_with_files(
    http: &reqwest::Client,
    base: &str,
    id: &str,
) -> Result<(SourceItem, Vec<String>), SourceError> {
    if !valid_id(id) {
        return Err(SourceError::bad_request("bad item id"));
    }
    let base = base.trim_end_matches('/');
    let url = format!("{base}/metadata/{id}");
    let resp = http
        .get(&url)
        .send()
        .await
        .map_err(|e| upstream(e.without_url()))?;
    if !resp.status().is_success() {
        return Err(upstream(format!("metadata answered {}", resp.status())));
    }
    let v: serde_json::Value = crate::capped::json(resp, crate::capped::MAX_JSON_BYTES)
        .await
        .map_err(upstream)?;
    item_with_files_from_metadata(id, &v, base)
}

/// Escape a user term for the archive's Lucene query: every word in the title or artist, ranked by
/// title then artist, open audio items only.
pub fn search_query(term: &str) -> String {
    let t = lucene(term);
    let rank = format!("(title:({t})^4 OR creator:({t})^3)");
    let each: Vec<String> = term
        .split_whitespace()
        .map(lucene)
        .map(|w| format!("(title:({w}) OR creator:({w}))"))
        .collect();
    if each.is_empty() {
        return format!("{rank} AND {OPEN_ITEMS}");
    }
    format!("({}) AND {rank} AND {OPEN_ITEMS}", each.join(" AND "))
}

pub fn item_from_metadata(id: &str, v: &serde_json::Value, base: &str) -> Result<SourceItem, SourceError> {
    let (item, _) = item_with_files_from_metadata(id, v, base)?;
    Ok(item)
}

pub fn item_with_files_from_metadata(
    id: &str,
    v: &serde_json::Value,
    base: &str,
) -> Result<(SourceItem, Vec<String>), SourceError> {
    if let Some(why) = restricted_reason(v) {
        return Err(SourceError::new(StatusCode::FORBIDDEN, why));
    }
    parse_item_with_files(id, v, base).ok_or_else(|| SourceError::not_found(format!("no audio in item {id}")))
}

/// Why an item can't be played when the archive restricts it (`access-restricted-item` or every
/// audio file marked `private`). None for an open item.
pub fn restricted_reason(v: &serde_json::Value) -> Option<String> {
    let flag = |x: &serde_json::Value| x.as_bool() == Some(true) || x.as_str() == Some("true");
    let audio: Vec<&serde_json::Value> = v["files"]
        .as_array()
        .map(|fs| {
            fs.iter()
                .filter(|f| f["format"].as_str().and_then(format_rank).is_some())
                .collect()
        })
        .unwrap_or_default();
    let all_private = !audio.is_empty() && audio.iter().all(|f| flag(&f["private"]));
    (flag(&v["metadata"]["access-restricted-item"]) || all_private)
        .then(|| "Restricted on the Internet Archive: its recordings can't be streamed.".to_string())
}

fn lucene(term: &str) -> String {
    let mut out = String::with_capacity(term.len() + 8);
    for c in term.chars() {
        if "+-&|!(){}[]^\"~*?:\\/".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

fn str_or_first(v: &serde_json::Value) -> Option<String> {
    match v {
        serde_json::Value::String(s) => Some(s.clone()),
        serde_json::Value::Array(a) => a.iter().find_map(|x| x.as_str().map(str::to_string)),
        serde_json::Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

pub fn parse_search(v: &serde_json::Value) -> Vec<SourceHit> {
    v["response"]["docs"]
        .as_array()
        .map(|docs| {
            docs.iter()
                .filter_map(|d| {
                    let id = d["identifier"].as_str()?.to_string();
                    Some(SourceHit {
                        url: page_url(&id),
                        image: Some(format!("https://archive.org/services/img/{id}")),
                        kind: "item".into(),
                        duration_ms: None,
                        library_artist_id: None,
                        isrc: None,
                        upc: None,
                        library_track_id: None,
                        library_album_id: None,
                        uri: None,
                        album: None,
                        album_url: None,
                        title: str_or_first(&d["title"]).unwrap_or_else(|| id.clone()),
                        creator: str_or_first(&d["creator"]),
                        year: str_or_first(&d["year"])
                            .and_then(|y| y.get(..4).and_then(|p| p.parse::<i32>().ok())),
                        downloads: d["downloads"].as_u64(),
                        id,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Rank of a file format for playback: lossless first, then the better lossy.
fn format_rank(format: &str) -> Option<u8> {
    let f = format.to_ascii_lowercase();
    Some(match f.as_str() {
        "flac" | "24bit flac" => 0,
        "apple lossless audio" => 1,
        "vbr mp3" => 2,
        "ogg vorbis" => 3,
        "mp3" | "128kbps mp3" | "64kbps mp3" => 4,
        _ => return None,
    })
}

fn parse_duration_secs(s: &str) -> Option<f64> {
    if let Ok(v) = s.trim().parse::<f64>() {
        return Some(v);
    }
    let parts: Vec<&str> = s.trim().split(':').collect();
    let mut secs = 0.0;
    for p in &parts {
        secs = secs * 60.0 + p.parse::<f64>().ok()?;
    }
    Some(secs)
}

pub fn parse_item(id: &str, v: &serde_json::Value, base: &str) -> Option<SourceItem> {
    parse_item_with_files(id, v, base).map(|(item, _)| item)
}

pub fn parse_item_with_files(
    id: &str,
    v: &serde_json::Value,
    base: &str,
) -> Option<(SourceItem, Vec<String>)> {
    let meta = &v["metadata"];
    let files = v["files"].as_array()?;
    let mut best: std::collections::BTreeMap<String, (u8, &serde_json::Value)> = Default::default();
    for f in files {
        let Some(name) = f["name"].as_str() else { continue };
        let Some(rank) = f["format"].as_str().and_then(format_rank) else {
            continue;
        };
        if f["private"].as_bool() == Some(true) || f["private"].as_str() == Some("true") {
            continue;
        }
        let key = match f["original"].as_str() {
            Some(o) if f["source"].as_str() == Some("derivative") => o.to_string(),
            _ => name.to_string(),
        };
        let key = key
            .rsplit_once('.')
            .map(|(stem, _)| stem.to_string())
            .unwrap_or(key);
        match best.get(&key) {
            Some((r, _)) if *r <= rank => {}
            _ => {
                best.insert(key, (rank, f));
            }
        }
    }
    if best.is_empty() {
        return None;
    }
    let base = base.trim_end_matches('/');
    let mut pairs: Vec<(SourceTrack, String)> = best
        .into_values()
        .map(|(_, f)| {
            let name = f["name"].as_str().unwrap_or("").to_string();
            let title = str_or_first(&f["title"]).unwrap_or_else(|| {
                name.rsplit_once('.')
                    .map(|(s, _)| s)
                    .unwrap_or(&name)
                    .replace('_', " ")
            });
            let track = SourceTrack {
                title,
                track_no: str_or_first(&f["track"])
                    .and_then(|t| t.split('/').next()?.trim().parse::<u32>().ok()),
                disc_no: None,
                duration_ms: str_or_first(&f["length"])
                    .and_then(|l| parse_duration_secs(&l))
                    .map(|s| (s * 1000.0) as u64),
                format: f["format"].as_str().unwrap_or("").to_string(),
                url: stream_url(base, id, &name),
                artist: str_or_first(&f["creator"]).or_else(|| str_or_first(&meta["creator"])),
                ..Default::default()
            };
            (track, name)
        })
        .collect();
    pairs.sort_by(|a, b| {
        a.0.track_no
            .unwrap_or(u32::MAX)
            .cmp(&b.0.track_no.unwrap_or(u32::MAX))
            .then_with(|| a.0.title.cmp(&b.0.title))
    });
    let (tracks, raw_files): (Vec<_>, Vec<_>) = pairs.into_iter().unzip();
    let item = SourceItem {
        source: SOURCE_ID.into(),
        id: id.to_string(),
        image: Some(format!("https://archive.org/services/img/{id}")),
        title: str_or_first(&meta["title"]).unwrap_or_else(|| id.to_string()),
        creator: str_or_first(&meta["creator"]),
        year: str_or_first(&meta["year"])
            .or_else(|| str_or_first(&meta["date"]))
            .and_then(|y| y.get(..4).and_then(|p| p.parse::<i32>().ok())),
        description: str_or_first(&meta["description"]).map(|d| strip_tags(&d)),
        licence: str_or_first(&meta["licenseurl"]),
        url: page_url(id),
        tracks,
        library_album_id: None,
        ..Default::default()
    };
    Some((item, raw_files))
}

fn strip_tags(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    for c in html.chars() {
        match c {
            '<' => in_tag = true,
            '>' => in_tag = false,
            c if !in_tag => out.push(c),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn urlencode_path(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for b in name.bytes() {
        match b {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'~'
            | b'/'
            | b'('
            | b')'
            | b',' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_asks_for_every_word_in_the_title_or_artist() {
        let q = search_query("pink floyd");
        assert_eq!(
            q,
            "((title:(pink) OR creator:(pink)) AND (title:(floyd) OR creator:(floyd))) AND (title:(pink floyd)^4 OR creator:(pink floyd)^3) AND mediatype:(audio) AND NOT access-restricted-item:(true)"
        );
        assert!(!q.contains(" OR (pink"), "no match on the description alone");
        assert!(
            search_query("AC/DC").contains("title:(AC\\/DC)"),
            "{}",
            search_query("AC/DC")
        );
        assert_eq!(
            search_query(""),
            "(title:()^4 OR creator:()^3) AND mediatype:(audio) AND NOT access-restricted-item:(true)"
        );
        assert!(
            q.ends_with(" AND mediatype:(audio) AND NOT access-restricted-item:(true)"),
            "restricted items never reach the results: {q}"
        );
    }

    #[test]
    fn private_files_are_never_offered_and_a_restricted_item_says_why() {
        let locked = serde_json::json!({
            "metadata": {"title": "Locked", "access-restricted-item": "true"},
            "files": [
                {"name": "x.mp3", "format": "VBR MP3", "source": "original", "private": "true"},
                {"name": "x.png", "format": "PNG", "source": "derivative", "private": "true"},
                {"name": "__ia_thumb.jpg", "format": "Item Tile", "source": "original"}
            ]
        });
        assert!(parse_item("locked", &locked, "b").is_none(), "no playable file");
        assert!(restricted_reason(&locked)
            .unwrap()
            .starts_with("Restricted on the Internet Archive"));
        let flagged = serde_json::json!({"metadata": {"access-restricted-item": true}, "files": [{"name": "a.mp3", "format": "VBR MP3"}]});
        assert!(restricted_reason(&flagged).is_some());
        let refused = item_from_metadata("flagged", &flagged, "b").expect_err("refused");
        assert_eq!(refused.status, StatusCode::FORBIDDEN);
        let private_only = serde_json::json!({"metadata": {}, "files": [{"name": "a.mp3", "format": "VBR MP3", "private": true}]});
        assert!(restricted_reason(&private_only).is_some());
        let mixed = serde_json::json!({
            "metadata": {"title": "Mixed"},
            "files": [
                {"name": "open.flac", "format": "Flac", "source": "original", "title": "Open", "track": "1"},
                {"name": "kept.flac", "format": "Flac", "source": "original", "title": "Kept back", "track": "2", "private": "true"},
                {"name": "kept.mp3", "format": "VBR MP3", "source": "derivative", "original": "kept.flac", "title": "Kept back", "track": "2", "private": "true"}
            ]
        });
        let it = parse_item("mixed", &mixed, "b").unwrap();
        assert_eq!(
            it.tracks.iter().map(|t| t.title.as_str()).collect::<Vec<_>>(),
            ["Open"]
        );
        assert!(restricted_reason(&mixed).is_none());
        let text = serde_json::json!({"metadata": {}, "files": [{"name": "a.txt", "format": "Text"}]});
        assert!(parse_item("t", &text, "b").is_none() && restricted_reason(&text).is_none());
    }

    #[test]
    fn track_tokens_round_trip_and_reject_traversal() {
        let uri = track_uri("gd1977-05-08.sbd", "set 1/track 01.flac");
        assert_eq!(
            parse_track_uri(&uri),
            Some(("gd1977-05-08.sbd".into(), "set 1/track 01.flac".into()))
        );
        assert_eq!(parse_track_token(&track_token("ok", "../../secret")), None);
        assert_eq!(parse_track_token(&track_token("bad/id", "a.mp3")), None);
    }

    #[test]
    fn search_and_item_documents_parse() {
        let search = serde_json::json!({"response": {"docs": [
            {"identifier": "gd1977-05-08.sbd", "title": "Grateful Dead Live at Barton Hall", "creator": "Grateful Dead", "year": "1977", "downloads": 123456},
            {"identifier": "noisy", "title": ["Noise"], "creator": ["A", "B"]}
        ]}});
        let hits = parse_search(&search);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].year, Some(1977));
        assert_eq!(hits[1].creator.as_deref(), Some("A"));
        let item = serde_json::json!({
            "metadata": {"title": "Barton Hall", "creator": "Grateful Dead", "date": "1977-05-08", "description": "<b>Soundboard</b> recording", "licenseurl": "http://creativecommons.org/licenses/by-nc-sa/3.0/"},
            "files": [
                {"name": "gd77-05-08d1t01.flac", "format": "Flac", "source": "original", "title": "New Minglewood Blues", "track": "01", "length": "283.5"},
                {"name": "gd77-05-08d1t01.mp3", "format": "VBR MP3", "source": "derivative", "original": "gd77-05-08d1t01.flac", "title": "New Minglewood Blues", "track": "01", "length": "04:43"},
                {"name": "gd77-05-08d1t02.mp3", "format": "VBR MP3", "source": "derivative", "original": "gd77-05-08d1t02.shn", "title": "Loser", "track": "02", "length": "07:40"},
                {"name": "gd77-05-08d1t02.shn", "format": "Shorten", "source": "original"},
                {"name": "cover.jpg", "format": "JPEG"}
            ]
        });
        let it = parse_item("gd1977-05-08.sbd", &item, "https://archive.org").unwrap();
        assert_eq!(it.year, Some(1977));
        assert_eq!(it.description.as_deref(), Some("Soundboard recording"));
        assert_eq!(it.tracks.len(), 2, "one playable file per recording, best format");
        assert_eq!(it.tracks[0].format, "Flac");
        assert_eq!(
            it.tracks[0].url,
            "https://archive.org/download/gd1977-05-08.sbd/gd77-05-08d1t01.flac"
        );
        assert_eq!(it.tracks[0].duration_ms, Some(283_500));
        assert_eq!(it.tracks[1].title, "Loser");
        assert_eq!(it.tracks[1].format, "VBR MP3");
        assert_eq!(it.tracks[1].duration_ms, Some(460_000));
        assert_eq!(lucene("a+b (c)"), "a\\+b \\(c\\)");
        assert!(parse_item(
            "x",
            &serde_json::json!({"metadata": {}, "files": [{"name": "a.txt", "format": "Text"}]}),
            "b"
        )
        .is_none());
    }

    #[tokio::test]
    async fn archive_oversized_json_rejected() {
        use std::io::{Read, Write};
        // False Content-Length (> 16 MiB)
        let len_srv = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let len_base = format!("http://{}", len_srv.local_addr().unwrap());
        std::thread::spawn(move || {
            for mut c in len_srv.incoming().flatten() {
                let mut r = [0u8; 512];
                let _ = c.read(&mut r);
                let _ = c.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 999999999\r\nConnection: close\r\n\r\n{}",
                );
            }
        });
        let client = reqwest::Client::new();
        let err_s = search(&client, &len_base, "test", 5).await.unwrap_err();
        assert!(err_s.message.contains("longer than"), "got: {}", err_s.message);
        let err_i = item_with_files(&client, &len_base, "gd1977-05-08.sbd")
            .await
            .unwrap_err();
        assert!(err_i.message.contains("longer than"), "got: {}", err_i.message);

        // Chunked/open-ended body exceeding 16 MiB without Content-Length
        let chunk_srv = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let chunk_base = format!("http://{}", chunk_srv.local_addr().unwrap());
        std::thread::spawn(move || {
            for mut c in chunk_srv.incoming().flatten() {
                let mut r = [0u8; 512];
                let _ = c.read(&mut r);
                let _ = c.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n",
                );
                let filler = vec![b' '; 64 << 10];
                for _ in 0..300 {
                    if c.write_all(&filler).is_err() {
                        break;
                    }
                }
            }
        });
        let err_c = item_with_files(&client, &chunk_base, "gd1977-05-08.sbd")
            .await
            .unwrap_err();
        assert!(err_c.message.contains("longer than"), "got: {}", err_c.message);
    }
}
