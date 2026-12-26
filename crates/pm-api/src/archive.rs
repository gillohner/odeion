//! The first streaming source that needs no account: the Internet Archive's
//! audio collections (Live Music Archive, netlabels, public domain 78s).
//! Search goes through `advancedsearch.php`, an item's tracks come from the
//! `/metadata/<id>` document, and playback is plain HTTP streaming of the
//! item's files (FLAC when present, else MP3/Ogg) through the node's stream
//! source, so every zone and the browser can play them. Items are not
//! MusicBrainz entities, so they cannot be hearted or tagged (constraint 4).

use crate::state::NodeState;
use crate::streaming::StreamingService;
use crate::types::*;
use crate::ApiError;
use axum::http::StatusCode;
use pm_zones::QueueItem;

pub const SOURCE_ID: &str = "archive";

fn base(s: &NodeState) -> String {
    s.archive_base
        .read()
        .expect("archive base")
        .trim_end_matches('/')
        .to_string()
}

/// The Internet Archive as a [`StreamingService`].
pub struct InternetArchive;

#[async_trait::async_trait]
impl StreamingService for InternetArchive {
    fn id(&self) -> &'static str {
        SOURCE_ID
    }

    fn features(&self) -> &'static [&'static str] {
        &["search", "play"]
    }

    fn info(&self, _s: &NodeState) -> SourceInfo {
        SourceInfo {
            id: SOURCE_ID.into(),
            name: "Internet Archive".into(),
            description: "Live Music Archive, netlabels and public-domain recordings; no account needed"
                .into(),
            status: "ready".into(),
        }
    }

    async fn search(&self, s: &NodeState, term: &str, limit: u32) -> Result<Vec<SourceHit>, ApiError> {
        let query = search_query(term);
        let url = format!("{}/advancedsearch.php", base(s));
        let resp = s
            .http_client()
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
            .map_err(upstream)?;
        if !resp.status().is_success() {
            return Err(upstream(format!("search answered {}", resp.status())));
        }
        let v: serde_json::Value = resp.json().await.map_err(upstream)?;
        Ok(parse_search(&v))
    }

    async fn item(&self, s: &NodeState, id: &str) -> Result<SourceItem, ApiError> {
        if id.trim().is_empty() || id.contains('/') {
            return Err(ApiError::bad_request("bad item id"));
        }
        let url = format!("{}/metadata/{}", base(s), id);
        let resp = s.http_client().get(&url).send().await.map_err(upstream)?;
        if !resp.status().is_success() {
            return Err(upstream(format!("metadata answered {}", resp.status())));
        }
        let v: serde_json::Value = resp.json().await.map_err(upstream)?;
        item_from_metadata(id, &v, &base(s))
    }
}

fn upstream(e: impl std::fmt::Display) -> ApiError {
    ApiError::new(StatusCode::BAD_GATEWAY, format!("internet archive: {e}"))
}

/// Escape a user term for the archive's Lucene query.
/// The search query for `term`: every word in the item's title or artist (never only in its
/// description or subjects: "pink floyd" found radio shows and unrelated bands that way), ranked
/// by how well the title, then the artist, matches rather than by downloads ("grateful dead" found
/// a popular radio series first). Audio items only, and never one the archive restricts (its
/// files answer 401: podcast and SoundCloud mirrors, mostly; 13 of the first 50 hits for "test").
fn search_query(term: &str) -> String {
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

/// An item from its metadata. A restricted item is a plain answer, not "no audio" (the pages say
/// why it can't play), and is checked first: a flagged item's files answer 401 even when they
/// don't say `private`.
fn item_from_metadata(id: &str, v: &serde_json::Value, base: &str) -> Result<SourceItem, ApiError> {
    if let Some(why) = restricted_reason(v) {
        return Err(ApiError::new(StatusCode::FORBIDDEN, why));
    }
    parse_item(id, v, base).ok_or_else(|| ApiError::not_found(format!("no audio in item {id}")))
}

/// The part of every search query that keeps to audio items anyone may play.
const OPEN_ITEMS: &str = "mediatype:(audio) AND NOT access-restricted-item:(true)";

/// Why an item can't be played, when the archive restricts it: the item says so, or every audio
/// file is private (its download answers 401). None for an open item.
pub(crate) fn restricted_reason(v: &serde_json::Value) -> Option<String> {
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

pub(crate) fn parse_search(v: &serde_json::Value) -> Vec<SourceHit> {
    v["response"]["docs"]
        .as_array()
        .map(|docs| {
            docs.iter()
                .filter_map(|d| {
                    let id = d["identifier"].as_str()?.to_string();
                    Some(SourceHit {
                        url: format!("https://archive.org/details/{id}"),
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

pub(crate) fn parse_item(id: &str, v: &serde_json::Value, base: &str) -> Option<SourceItem> {
    let meta = &v["metadata"];
    let files = v["files"].as_array()?;
    // One entry per "original" (or per name stem): keep the best format.
    let mut best: std::collections::BTreeMap<String, (u8, &serde_json::Value)> = Default::default();
    for f in files {
        let Some(name) = f["name"].as_str() else { continue };
        let Some(rank) = f["format"].as_str().and_then(format_rank) else {
            continue;
        };
        // A private file (a restricted item's) answers 401: never offered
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
    let mut tracks: Vec<SourceTrack> = best
        .into_values()
        .map(|(_, f)| {
            let name = f["name"].as_str().unwrap_or("").to_string();
            let title = str_or_first(&f["title"]).unwrap_or_else(|| {
                name.rsplit_once('.')
                    .map(|(s, _)| s)
                    .unwrap_or(&name)
                    .replace('_', " ")
            });
            SourceTrack {
                title,
                track_no: str_or_first(&f["track"])
                    .and_then(|t| t.split('/').next()?.trim().parse::<u32>().ok()),
                disc_no: None,
                duration_ms: str_or_first(&f["length"])
                    .and_then(|l| parse_duration_secs(&l))
                    .map(|s| (s * 1000.0) as u64),
                format: f["format"].as_str().unwrap_or("").to_string(),
                url: format!("{base}/download/{id}/{}", urlencode_path(&name)),
                artist: str_or_first(&f["creator"]).or_else(|| str_or_first(&meta["creator"])),
                ..Default::default()
            }
        })
        .collect();
    tracks.sort_by(|a, b| {
        a.track_no
            .unwrap_or(u32::MAX)
            .cmp(&b.track_no.unwrap_or(u32::MAX))
            .then_with(|| a.title.cmp(&b.title))
    });
    Some(SourceItem {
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
        url: format!("https://archive.org/details/{id}"),
        tracks,
        library_album_id: None,
    })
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

fn urlencode_path(name: &str) -> String {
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

/// The queue item that streams `track` of `item`.
pub fn queue_item(track: &SourceTrack, item: &SourceItem) -> QueueItem {
    let mut q = QueueItem::new(track.url.clone());
    q.title = Some(track.title.clone());
    q.artist = track.artist.clone().or_else(|| item.creator.clone());
    q.album = track
        .album
        .clone()
        .or_else(|| (!item.id.starts_with("track:") && item.source != "audius").then(|| item.title.clone()));
    q.duration_ms = track.duration_ms;
    q.image = track.image.clone().or_else(|| item.image.clone());
    q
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
        // Every audio file private, as a restricted podcast mirror answers (the thumbnail and the
        // metadata files have no `private`)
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
        // The flag alone (`true` as a bool too), and private files alone, each say it
        let flagged = serde_json::json!({"metadata": {"access-restricted-item": true}, "files": [{"name": "a.mp3", "format": "VBR MP3"}]});
        assert!(restricted_reason(&flagged).is_some());
        // A flagged item whose files don't say `private` is still refused, before its files count
        let refused = item_from_metadata("flagged", &flagged, "b").expect_err("refused");
        assert_eq!(refused.status, StatusCode::FORBIDDEN);
        let private_only = serde_json::json!({"metadata": {}, "files": [{"name": "a.mp3", "format": "VBR MP3", "private": true}]});
        assert!(restricted_reason(&private_only).is_some());
        // A mixed item keeps its public files only, and is not restricted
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
        // An open item with no audio at all is "no audio", not restricted
        let text = serde_json::json!({"metadata": {}, "files": [{"name": "a.txt", "format": "Text"}]});
        assert!(parse_item("t", &text, "b").is_none() && restricted_reason(&text).is_none());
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
        let q = queue_item(&it.tracks[1], &it);
        assert_eq!(q.album.as_deref(), Some("Barton Hall"));
        assert_eq!(q.artist.as_deref(), Some("Grateful Dead"));
        assert_eq!(lucene("a+b (c)"), "a\\+b \\(c\\)");
        assert!(parse_item(
            "x",
            &serde_json::json!({"metadata": {}, "files": [{"name": "a.txt", "format": "Text"}]}),
            "b"
        )
        .is_none());
    }
}
