//! Internet radio (`radio`): radio-browser.info directory, SomaFM channels, and Radio Paradise
//! lossless FLAC channels, shared by the node (`pm-api`) and phone mode (`pm-offline`).
//!
//! No account is needed. Channel lists follow Music Assistant's SomaFM and Radio Paradise providers
//! (Apache-2.0): which mounts carry FLAC with titles.

use crate::types::{SourceHit, SourceItem, SourceTrack};
use crate::{SourceError, StatusCode};
use base64::Engine;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const SOURCE_ID: &str = "radio";
pub const DEFAULT_DIRECTORY: &str = "https://all.api.radio-browser.info/json";
pub const DEFAULT_SOMAFM: &str = "https://somafm.com/channels.json";
/// The most one directory answer may be (radio-browser, SomaFM).
pub const DIRECTORY_MAX: usize = 8 << 20;
const SOMAFM_TTL: Duration = Duration::from_secs(3600);
pub const TRACK_URI_PREFIX: &str = "radio:track:";

fn bad_gateway(e: impl std::fmt::Display) -> SourceError {
    SourceError::new(StatusCode::BAD_GATEWAY, format!("{e}"))
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Default)]
pub struct Station {
    /// Directory id when it came from radio-browser, else `somafm:...`, `rp:...`, or `url-...`.
    pub id: String,
    pub name: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub favicon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codec: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bitrate: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub country: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
}

impl Station {
    pub fn byline(&self) -> Option<String> {
        let mut by = Vec::new();
        if let Some(c) = &self.country {
            by.push(c.clone());
        }
        if !self.tags.is_empty() {
            by.push(self.tags.iter().take(3).cloned().collect::<Vec<_>>().join(", "));
        }
        (!by.is_empty()).then(|| by.join(" · "))
    }

    pub fn with_id(mut self) -> Self {
        if self.id.trim().is_empty() {
            self.id = format!("url-{}", blake3_short(&self.url));
        }
        self
    }
}

fn blake3_short(s: &str) -> String {
    let h = blake3::hash(s.as_bytes());
    h.to_hex()[..16].to_string()
}

/// Queue URI token `u-<b64url(url)>` for streaming a station on the app's own origin proxy.
pub fn stream_token(url: &str) -> String {
    format!(
        "u-{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(url.as_bytes())
    )
}

/// Decode a radio stream token back into an HTTP(S) URL.
pub fn parse_stream_token(token: &str) -> Result<String, SourceError> {
    let enc = token
        .strip_prefix("u-")
        .ok_or_else(|| SourceError::bad_request("bad radio stream token"))?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(enc)
        .map_err(|_| SourceError::bad_request("bad radio stream token"))?;
    let raw = std::str::from_utf8(&bytes).map_err(|_| SourceError::bad_request("bad radio stream token"))?;
    if raw.len() > 2048 || !(raw.starts_with("http://") || raw.starts_with("https://")) {
        return Err(SourceError::bad_request("bad radio stream URL"));
    }
    url::Url::parse(raw).map_err(|_| SourceError::bad_request("bad radio stream URL"))?;
    Ok(raw.to_string())
}

/// Queue URI used on phone mode so radio streams through `/v1/sources/radio/stream/{token}`.
pub fn track_uri(url: &str) -> String {
    format!("{TRACK_URI_PREFIX}{}", stream_token(url))
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct Stations {
    pub stations: Vec<Station>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, Default)]
pub struct RadioSearch {
    #[serde(default)]
    pub q: Option<String>,
    #[serde(default)]
    pub tag: Option<String>,
    #[serde(default)]
    pub country: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

/// Extract the first HTTP(S) stream URL from a `.pls` or `.m3u` playlist body (SomaFM, etc.).
pub fn playlist_stream_url(body: &str) -> Option<String> {
    for raw in body.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with('[') {
            continue;
        }
        // Check full HTTP(S) URLs before splitting on `=` so `.m3u` URLs with query parameters work.
        let valid_url = |s: &str| {
            url::Url::parse(s)
                .ok()
                .filter(|u| matches!(u.scheme(), "http" | "https") && u.host().is_some())
                .map(|u| u.to_string())
        };
        if line.starts_with("http://") || line.starts_with("https://") {
            if let Some(u) = valid_url(line) {
                return Some(u);
            }
        }
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        if !k.trim().to_ascii_lowercase().starts_with("file") {
            continue;
        }
        let candidate = v.trim();
        if let Some(u) = valid_url(candidate) {
            return Some(u);
        }
    }
    None
}

#[derive(Debug, serde::Deserialize)]
struct DirectoryStation {
    stationuuid: String,
    name: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    url_resolved: String,
    #[serde(default)]
    homepage: String,
    #[serde(default)]
    favicon: String,
    #[serde(default)]
    codec: String,
    #[serde(default)]
    bitrate: u32,
    #[serde(default)]
    country: String,
    #[serde(default)]
    tags: String,
    #[serde(default)]
    hls: u8,
}

impl From<DirectoryStation> for Station {
    fn from(d: DirectoryStation) -> Self {
        let url = if d.url_resolved.is_empty() {
            d.url
        } else {
            d.url_resolved
        };
        let non_empty = |s: String| if s.trim().is_empty() { None } else { Some(s) };
        Station {
            id: d.stationuuid,
            name: d.name.trim().to_string(),
            url,
            homepage: non_empty(d.homepage),
            favicon: non_empty(d.favicon),
            codec: non_empty(d.codec),
            bitrate: (d.bitrate > 0).then_some(d.bitrate),
            country: non_empty(d.country),
            tags: d
                .tags
                .split(',')
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty())
                .collect(),
        }
    }
}

/// Parse a radio-browser search response into stations with a playable continuous HTTP(S) URL.
pub fn parse_directory(json: &str) -> Result<Vec<Station>, serde_json::Error> {
    let rows: Vec<DirectoryStation> = serde_json::from_str(json)?;
    Ok(rows
        .into_iter()
        .filter(|d| d.hls == 0 && !d.url_resolved.to_ascii_lowercase().contains(".m3u8"))
        .map(Station::from)
        .filter(|s| s.url.starts_with("http://") || s.url.starts_with("https://"))
        .collect())
}

/// Radio Paradise's channels: `-flacm` mounts are FLAC (in Ogg) with stream titles.
pub const RADIO_PARADISE: &[(&str, &str, &str, &str)] = &[
    (
        "0",
        "Radio Paradise · Main Mix",
        "Eclectic mix, hand-picked by real humans",
        "https://stream.radioparadise.com/flacm",
    ),
    (
        "1",
        "Radio Paradise · Mellow Mix",
        "A mellower selection from the RP library",
        "https://stream.radioparadise.com/mellow-flacm",
    ),
    (
        "2",
        "Radio Paradise · Rock Mix",
        "Heavier selections from the RP library",
        "https://stream.radioparadise.com/rock-flacm",
    ),
    (
        "3",
        "Radio Paradise · Global",
        "Global music and experimental selections",
        "https://stream.radioparadise.com/global-flacm",
    ),
    (
        "4",
        "Radio Paradise · Beyond",
        "Exploring the frontiers of improvisational music",
        "https://stream.radioparadise.com/beyond-flacm",
    ),
    (
        "5",
        "Radio Paradise · Serenity",
        "Ambient and nature sounds",
        "https://stream.radioparadise.com/serenity",
    ),
];

pub fn radio_paradise() -> Vec<Station> {
    RADIO_PARADISE
        .iter()
        .map(|(id, name, desc, url)| Station {
            id: format!("rp:{id}"),
            name: (*name).into(),
            url: (*url).into(),
            homepage: Some("https://radioparadise.com".into()),
            favicon: None,
            codec: Some(if url.ends_with("flacm") { "FLAC" } else { "AAC" }.into()),
            bitrate: None,
            country: Some("United States".into()),
            tags: vec![(*desc).to_string()],
        })
        .collect()
}

#[derive(serde::Deserialize)]
struct SomaChannels {
    channels: Vec<SomaChannel>,
}

#[derive(serde::Deserialize)]
struct SomaChannel {
    id: String,
    title: String,
    #[serde(default)]
    genre: String,
    #[serde(default)]
    image: String,
    #[serde(default, rename = "largeimage")]
    large_image: String,
    #[serde(default)]
    playlists: Vec<SomaPlaylist>,
}

#[derive(serde::Deserialize)]
struct SomaPlaylist {
    url: String,
    #[serde(default)]
    format: String,
    #[serde(default)]
    quality: String,
}

/// SomaFM's `channels.json` as stations: the highest-quality MP3 playlist, else the best AAC.
pub fn parse_somafm(json: &str) -> Result<Vec<Station>, serde_json::Error> {
    let list: SomaChannels = serde_json::from_str(json)?;
    let rank = |p: &SomaPlaylist| {
        let q = match p.quality.as_str() {
            "highest" => 0,
            "high" => 1,
            _ => 2,
        };
        let f = match p.format.as_str() {
            "mp3" => 0,
            "aac" => 1,
            _ => 2,
        };
        (q, f)
    };
    Ok(list
        .channels
        .into_iter()
        .filter_map(|c| {
            let best = c.playlists.iter().min_by_key(|p| rank(p))?;
            Some(Station {
                id: format!("somafm:{}", c.id),
                name: format!("SomaFM · {}", c.title),
                url: best.url.clone(),
                homepage: Some(format!("https://somafm.com/{}/", c.id)),
                favicon: Some(if c.large_image.is_empty() {
                    c.image
                } else {
                    c.large_image
                })
                .filter(|s| !s.is_empty()),
                codec: Some(best.format.to_uppercase()).filter(|s| !s.is_empty()),
                bitrate: None,
                country: Some("United States".into()),
                tags: c
                    .genre
                    .split('|')
                    .map(|g| g.trim().to_string())
                    .filter(|g| !g.is_empty())
                    .collect(),
            })
        })
        .collect())
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq)]
pub struct Facet {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    pub stations: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct Facets {
    pub items: Vec<Facet>,
}

#[derive(serde::Deserialize)]
struct DirFacet {
    name: String,
    #[serde(default)]
    iso_3166_1: Option<String>,
    #[serde(default)]
    stationcount: u64,
}

pub fn parse_facets(json: &str) -> Result<Vec<Facet>, serde_json::Error> {
    let rows: Vec<DirFacet> = serde_json::from_str(json)?;
    Ok(rows
        .into_iter()
        .filter(|r| r.stationcount > 0 && !r.name.trim().is_empty())
        .map(|r| Facet {
            name: r.name.trim().to_string(),
            code: r.iso_3166_1.filter(|c| !c.is_empty()),
            stations: r.stationcount,
        })
        .collect())
}

async fn get_text(
    http: &reqwest::Client,
    url: &str,
    params: &[(&str, String)],
    label: &str,
) -> Result<String, SourceError> {
    let resp = http
        .get(url)
        .query(params)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| bad_gateway(format!("{label}: {}", e.without_url())))?;
    if !resp.status().is_success() {
        return Err(bad_gateway(format!("{label} answered {}", resp.status())));
    }
    crate::capped::text(resp, DIRECTORY_MAX)
        .await
        .map_err(|e| bad_gateway(format!("{label}: {e}")))
}

type SomafmCache = HashMap<String, (Instant, Vec<Station>)>;

static SOMAFM_CACHE: Mutex<Option<SomafmCache>> = Mutex::new(None);

async fn somafm(http: &reqwest::Client, somafm_url: &str) -> Result<Vec<Station>, SourceError> {
    let key = somafm_url.trim().to_string();
    {
        let g = SOMAFM_CACHE.lock().expect("somafm cache");
        if let Some((at, list)) = g.as_ref().and_then(|m| m.get(&key)) {
            if at.elapsed() < SOMAFM_TTL {
                return Ok(list.clone());
            }
        }
    }
    let text = get_text(http, &key, &[], "SomaFM").await?;
    let list = parse_somafm(&text).map_err(|e| bad_gateway(format!("SomaFM: {e}")))?;
    let mut g = SOMAFM_CACHE.lock().expect("somafm cache");
    g.get_or_insert_with(HashMap::new)
        .insert(key, (Instant::now(), list.clone()));
    Ok(list)
}

/// Curated stations: SomaFM, then Radio Paradise.
pub async fn curated(http: &reqwest::Client, somafm_url: &str) -> Vec<Station> {
    let mut out = match somafm(http, somafm_url).await {
        Ok(v) => v,
        Err(e) => {
            tracing::info!("SomaFM channels unavailable: {}", e.message);
            Vec::new()
        }
    };
    out.extend(radio_paradise());
    out
}

/// Search the radio-browser directory by name, tag, and/or country.
pub async fn search_directory(
    http: &reqwest::Client,
    dir_base: &str,
    q: Option<&str>,
    tag: Option<&str>,
    country: Option<&str>,
    limit: u32,
) -> Result<Vec<Station>, SourceError> {
    let limit = limit.clamp(1, 200);
    let mut params: Vec<(&str, String)> = vec![
        ("limit", limit.to_string()),
        ("hidebroken", "true".into()),
        ("order", "votes".into()),
        ("reverse", "true".into()),
    ];
    if let Some(v) = q.map(str::trim).filter(|v| !v.is_empty()) {
        params.push(("name", v.to_string()));
    }
    if let Some(v) = tag.map(str::trim).filter(|v| !v.is_empty()) {
        params.push(("tag", v.to_string()));
    }
    if let Some(v) = country.map(str::trim).filter(|v| !v.is_empty()) {
        params.push(("country", v.to_string()));
    }
    if params.len() == 4 {
        return Err(SourceError::bad_request("give q, tag or country"));
    }
    let url = format!("{}/stations/search", dir_base.trim_end_matches('/'));
    let text = get_text(http, &url, &params, "radio directory").await?;
    parse_directory(&text).map_err(|e| bad_gateway(format!("radio directory: {e}")))
}

pub async fn facets(
    http: &reqwest::Client,
    dir_base: &str,
    kind: &str,
    limit: u32,
) -> Result<Vec<Facet>, SourceError> {
    let url = format!("{}/{kind}", dir_base.trim_end_matches('/'));
    let text = get_text(
        http,
        &url,
        &[
            ("order", "stationcount".into()),
            ("reverse", "true".into()),
            ("hidebroken", "true".into()),
            ("limit", limit.to_string()),
        ],
        "radio directory",
    )
    .await?;
    parse_facets(&text).map_err(|e| bad_gateway(format!("radio directory: {e}")))
}

pub fn hit(st: &Station) -> SourceHit {
    SourceHit {
        id: st.id.clone(),
        title: st.name.clone(),
        creator: st.byline(),
        year: None,
        downloads: None,
        image: st.favicon.clone(),
        kind: "track".into(),
        duration_ms: None,
        library_artist_id: None,
        isrc: None,
        upc: None,
        library_track_id: None,
        library_album_id: None,
        uri: Some(st.url.clone()),
        album: Some("Internet radio".into()),
        album_url: None,
        url: st.homepage.clone().unwrap_or_else(|| st.url.clone()),
    }
}

pub fn item_from_station(st: &Station) -> SourceItem {
    let format = match (&st.codec, st.bitrate) {
        (Some(c), Some(b)) => format!("{c} {b} kbps"),
        (Some(c), None) => c.clone(),
        (None, Some(b)) => format!("{b} kbps"),
        (None, None) => "stream".into(),
    };
    let by = st.byline();
    SourceItem {
        source: SOURCE_ID.into(),
        id: st.id.clone(),
        title: st.name.clone(),
        creator: by.clone(),
        year: None,
        description: Some(st.tags.join(", ")).filter(|d| !d.is_empty()),
        licence: None,
        image: st.favicon.clone(),
        url: st.homepage.clone().unwrap_or_else(|| st.url.clone()),
        tracks: vec![SourceTrack {
            title: st.name.clone(),
            track_no: None,
            disc_no: None,
            duration_ms: None,
            format,
            url: st.url.clone(),
            artist: by,
            image: st.favicon.clone(),
            album: Some("Internet radio".into()),
            album_url: None,
        }],
        library_album_id: None,
        ..Default::default()
    }
}

pub async fn search_source(
    http: &reqwest::Client,
    dir_base: &str,
    somafm_url: &str,
    term: &str,
    limit: u32,
) -> Result<Vec<SourceHit>, SourceError> {
    let t = term.to_lowercase();
    let mut out: Vec<SourceHit> = curated(http, somafm_url)
        .await
        .iter()
        .filter(|st| st.name.to_lowercase().contains(&t) || st.tags.iter().any(|g| g.to_lowercase() == t))
        .map(hit)
        .collect();
    let dir_url = format!("{}/stations/search", dir_base.trim_end_matches('/'));
    match get_text(
        http,
        &dir_url,
        &[
            ("name", term.to_string()),
            ("limit", limit.to_string()),
            ("hidebroken", "true".into()),
            ("order", "votes".into()),
            ("reverse", "true".into()),
        ],
        "radio directory",
    )
    .await
    {
        Ok(text) => {
            let rows = parse_directory(&text).map_err(|e| bad_gateway(format!("radio directory: {e}")))?;
            out.extend(rows.iter().map(hit));
        }
        Err(e) if !out.is_empty() => tracing::info!("radio directory: {}", e.message),
        Err(e) => return Err(e),
    }
    out.truncate(limit as usize);
    Ok(out)
}

pub async fn station_by_id(
    http: &reqwest::Client,
    dir_base: &str,
    somafm_url: &str,
    saved: &[Station],
    id: &str,
) -> Result<Station, SourceError> {
    if id.starts_with("rp:") || id.starts_with("somafm:") {
        return curated(http, somafm_url)
            .await
            .into_iter()
            .find(|st| st.id == id)
            .ok_or_else(|| SourceError::not_found(format!("no station {id}")));
    }
    if let Some(st) = saved.iter().find(|st| st.id == id) {
        return Ok(st.clone());
    }
    if id.is_empty()
        || id.contains('/')
        || id.contains('\\')
        || id.contains('?')
        || id.contains('#')
        || id.contains("..")
    {
        return Err(SourceError::bad_request("bad station id"));
    }
    let url = format!("{}/stations/byuuid/{id}", dir_base.trim_end_matches('/'));
    let text = get_text(http, &url, &[], "radio directory").await?;
    parse_directory(&text)
        .map_err(|e| bad_gateway(format!("radio directory: {e}")))?
        .into_iter()
        .next()
        .ok_or_else(|| SourceError::not_found(format!("no station {id}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn directory_rows_become_stations() {
        let json = r#"[{"stationuuid":"u1","name":" FIP ","url":"http://x/pl.m3u","url_resolved":"https://icecast.radiofrance.fr/fip-hifi.aac","homepage":"https://www.fip.fr","favicon":"","codec":"AAC","bitrate":192,"country":"France","tags":"eclectic,jazz,public radio","votes":9},
                      {"stationuuid":"u2","name":"Broken","url":"rtsp://no","url_resolved":"","codec":"","bitrate":0,"country":"","tags":""},
                      {"stationuuid":"u3","name":"HLS only","url":"https://hls.example/x.m3u8","url_resolved":"https://hls.example/x.m3u8","hls":1,"codec":"AAC","bitrate":320,"country":"","tags":""}]"#;
        let st = parse_directory(json).unwrap();
        assert_eq!(st.len(), 1, "non-http and HLS streams are dropped");
        let fip = &st[0];
        assert_eq!(fip.name, "FIP");
        assert_eq!(fip.url, "https://icecast.radiofrance.fr/fip-hifi.aac");
        assert_eq!(
            fip.byline().as_deref(),
            Some("France · eclectic, jazz, public radio")
        );
    }

    #[test]
    fn somafm_and_playlists_parse_cleanly() {
        let json = r#"{"channels":[{"id":"groovesalad","title":"Groove Salad","genre":"ambient|electronica","image":"https://api.somafm.com/img/groovesalad120.png","largeimage":"https://api.somafm.com/logos/256/groovesalad256.png","playlists":[{"url":"https://api.somafm.com/groovesalad256.pls","format":"mp3","quality":"highest"}]}]}"#;
        let st = parse_somafm(json).unwrap();
        assert_eq!(st.len(), 1);
        assert_eq!(st[0].id, "somafm:groovesalad");
        assert_eq!(
            playlist_stream_url(
                "[playlist]\nNumberOfEntries=1\nFile1=https://ice2.somafm.com/groovesalad-256-mp3\n"
            ),
            Some("https://ice2.somafm.com/groovesalad-256-mp3".into())
        );
        assert_eq!(
            playlist_stream_url(
                "#EXTM3U\n#EXTINF:-1,FIP\nhttps://icecast.radiofrance.fr/fip-midfi.mp3?mount=live&token=1\n"
            ),
            Some("https://icecast.radiofrance.fr/fip-midfi.mp3?mount=live&token=1".into())
        );
    }

    #[tokio::test]
    async fn station_by_id_rejects_path_traversal() {
        let http = reqwest::Client::new();
        assert!(
            station_by_id(&http, "http://127.0.0.1:1/json", "", &[], "../secret")
                .await
                .is_err()
        );
        assert!(
            station_by_id(&http, "http://127.0.0.1:1/json", "", &[], "a/b?x=1")
                .await
                .is_err()
        );
    }

    #[test]
    fn stream_tokens_round_trip_and_reject_bad_urls() {
        let tok = stream_token("https://stream.radioparadise.com/flacm");
        assert_eq!(
            parse_stream_token(&tok).unwrap(),
            "https://stream.radioparadise.com/flacm"
        );
        assert!(parse_stream_token("not-a-tok").is_err());
        let file_tok = stream_token("file:///etc/passwd");
        assert!(parse_stream_token(&file_tok).is_err());
    }
}
