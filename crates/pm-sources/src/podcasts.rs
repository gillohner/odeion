//! Podcasts (`podcasts`): RSS 2.0 feed parser, Pinakes/iTunes show search, subscriptions,
//! newest unplayed episodes, and episode resume positions, shared by the node and phone mode.

use crate::types::{SourceHit, SourceItem, SourceTrack};
use crate::{SourceError, StatusCode};
use base64::Engine;
use quick_xml::events::Event;
use quick_xml::Reader;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Duration;

pub const SOURCE_ID: &str = "podcasts";
pub const DEFAULT_ITUNES: &str = "https://itunes.apple.com/search";
pub const FEEDS_SETTING: &str = "podcasts.feeds";
pub const PROGRESS_SETTING: &str = "podcasts.progress";
/// Episodes kept per feed (newest first).
pub const MAX_EPISODES: usize = 300;
pub const REFRESH_EVERY: Duration = Duration::from_secs(6 * 3600);
pub const PROGRESS_EVERY: Duration = Duration::from_secs(5);
pub const MAX_UNSUBSCRIBED_PROGRESS: usize = 2000;
pub const FEED_MAX: usize = 32 << 20;
const SEARCH_MAX: usize = 8 << 20;
pub const TRACK_URI_PREFIX: &str = "podcasts:track:";

fn bad_gateway(m: impl std::fmt::Display) -> SourceError {
    SourceError::new(StatusCode::BAD_GATEWAY, format!("{m}"))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Episode {
    pub id: String,
    pub title: String,
    /// The audio file URL.
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
    /// Unix seconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub published: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Feed {
    pub id: String,
    pub url: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
    /// Unix seconds of the last successful refresh.
    #[serde(default)]
    pub refreshed: i64,
    #[serde(default)]
    pub episodes: Vec<Episode>,
}

fn is_zero_u64(v: &u64) -> bool {
    *v == 0
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Default)]
pub struct Progress {
    pub position_ms: u64,
    #[serde(default)]
    pub played: bool,
    /// Unix seconds.
    #[serde(default)]
    pub updated: i64,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub writer_tag: u64,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Show {
    /// `feed:<base64url of the feed URL>`: play or subscribe straight from it.
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    pub feed: String,
    /// The same show elsewhere (Apple Podcasts, Spotify, Podcast Index…).
    #[serde(default)]
    pub links: Vec<Link>,
    #[serde(default)]
    pub subscribed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Link {
    pub site: String,
    pub uri: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Subscription {
    pub id: String,
    pub url: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    pub episodes: usize,
    pub unplayed: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest: Option<i64>,
    pub refreshed: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Subscriptions {
    pub subscriptions: Vec<Subscription>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EpisodeView {
    #[serde(flatten)]
    pub episode: Episode,
    pub feed_id: String,
    pub feed_title: String,
    #[serde(default)]
    pub position_ms: u64,
    #[serde(default)]
    pub played: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FeedView {
    #[serde(flatten)]
    pub subscription: Subscription,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
    pub items: Vec<EpisodeView>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Episodes {
    pub episodes: Vec<EpisodeView>,
}

pub fn feed_id(url: &str) -> String {
    blake3::hash(url.trim().as_bytes()).to_hex()[..16].to_string()
}

pub fn episode_id(feed: &str, guid: &str) -> String {
    blake3::hash(format!("{feed}\n{guid}").as_bytes()).to_hex()[..16].to_string()
}

pub fn show_id(feed: &str) -> String {
    format!(
        "feed:{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(feed.as_bytes())
    )
}

pub fn feed_from_show_id(id: &str) -> Option<String> {
    let b = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(id.strip_prefix("feed:")?)
        .ok()?;
    String::from_utf8(b).ok()
}

pub fn stream_token(url: &str) -> String {
    format!(
        "u-{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(url.as_bytes())
    )
}

pub fn parse_stream_token(token: &str) -> Result<String, SourceError> {
    let enc = token
        .strip_prefix("u-")
        .ok_or_else(|| SourceError::bad_request("bad podcast stream token"))?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(enc)
        .map_err(|_| SourceError::bad_request("bad podcast stream token"))?;
    let raw =
        std::str::from_utf8(&bytes).map_err(|_| SourceError::bad_request("bad podcast stream token"))?;
    if raw.len() > 2048 || !(raw.starts_with("http://") || raw.starts_with("https://")) {
        return Err(SourceError::bad_request("bad podcast stream URL"));
    }
    url::Url::parse(raw).map_err(|_| SourceError::bad_request("bad podcast stream URL"))?;
    Ok(raw.to_string())
}

pub fn ep_track_uri(episode_id: &str) -> String {
    format!("{TRACK_URI_PREFIX}{episode_id}")
}

pub fn url_track_uri(url: &str) -> String {
    format!("{TRACK_URI_PREFIX}{}", stream_token(url))
}

pub fn now_unix() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp()
}

/// `HH:MM:SS`, `MM:SS` or seconds.
pub fn parse_duration(s: &str) -> Option<u64> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    let mut total: f64 = 0.0;
    for part in s.split(':') {
        total = total * 60.0 + part.trim().parse::<f64>().ok()?;
    }
    Some((total * 1000.0) as u64)
}

fn parse_date(s: &str) -> Option<i64> {
    let s = s.trim();
    time::OffsetDateTime::parse(s, &time::format_description::well_known::Rfc2822)
        .or_else(|_| time::OffsetDateTime::parse(s, &time::format_description::well_known::Rfc3339))
        .ok()
        .map(|d| d.unix_timestamp())
}

/// Text without markup, collapsed, at most `max` characters.
fn plain(html: &str, max: usize) -> Option<String> {
    let mut out = String::new();
    let mut in_tag = false;
    for c in html.chars() {
        match c {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                out.push(' ');
            }
            c if !in_tag => out.push(c),
            _ => {}
        }
    }
    let collapsed = out.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    Some(if collapsed.chars().count() > max {
        format!("{}…", collapsed.chars().take(max).collect::<String>())
    } else {
        collapsed
    })
}

fn unref(name: &str) -> String {
    match name {
        "amp" => "&".into(),
        "lt" => "<".into(),
        "gt" => ">".into(),
        "quot" => "\"".into(),
        "apos" => "'".into(),
        n if n.starts_with("#x") => u32::from_str_radix(&n[2..], 16)
            .ok()
            .and_then(char::from_u32)
            .map(String::from)
            .unwrap_or_default(),
        n if n.starts_with('#') => n[1..]
            .parse::<u32>()
            .ok()
            .and_then(char::from_u32)
            .map(String::from)
            .unwrap_or_default(),
        _ => String::new(),
    }
}

fn is_http_url(s: &str) -> bool {
    s.starts_with("http://") || s.starts_with("https://")
}

/// Parse an RSS 2.0 podcast feed (iTunes tags understood).
pub fn parse_feed(url: &str, xml: &str) -> Result<Feed, String> {
    let fid = feed_id(url);
    let mut r = Reader::from_str(xml);
    let mut path: Vec<String> = Vec::new();
    let mut text = String::new();
    let mut feed = Feed {
        id: fid.clone(),
        url: url.trim().to_string(),
        ..Default::default()
    };
    let mut ep: Option<(Episode, String)> = None;
    let mut saw_channel = false;
    let attr = |e: &quick_xml::events::BytesStart, name: &str| -> Option<String> {
        e.attributes()
            .flatten()
            .find(|a| a.key.as_ref() == name)
            .and_then(|a| a.normalized_value(quick_xml::XmlVersion::Implicit1_0).ok())
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };
    loop {
        let ev = r.read_event().map_err(|e| format!("not a feed: {e}"))?;
        match ev {
            Event::Start(ref e) | Event::Empty(ref e) => {
                let name = e.name().as_ref().to_string();
                let empty = matches!(ev, Event::Empty(_));
                let in_item = ep.is_some();
                match name.as_str() {
                    "channel" => saw_channel = true,
                    "item" => ep = Some((Episode::default(), String::new())),
                    "enclosure" if in_item => {
                        if let Some((e2, _)) = ep.as_mut() {
                            if let Some(u) = attr(e, "url") {
                                e2.url = u;
                            }
                            e2.mime = attr(e, "type");
                        }
                    }
                    "itunes:image" => {
                        let href = attr(e, "href").filter(|u| is_http_url(u));
                        match ep.as_mut() {
                            Some((e2, _)) => e2.image = e2.image.take().or(href),
                            None => feed.image = feed.image.take().or(href),
                        }
                    }
                    _ => {}
                }
                if !empty {
                    path.push(name);
                    text.clear();
                }
            }
            Event::Text(t) => text.push_str(&t.xml_content(quick_xml::XmlVersion::Implicit1_0)),
            Event::GeneralRef(g) => text.push_str(&unref(g.as_ref())),
            Event::CData(c) => text.push_str(c.as_ref()),
            Event::End(_) => {
                let name = path.pop().unwrap_or_default();
                let parent = path.last().map(String::as_str).unwrap_or("");
                let v = std::mem::take(&mut text).trim().to_string();
                if name == "item" {
                    if let Some((mut e2, guid)) = ep.take() {
                        if is_http_url(&e2.url) {
                            let key = if guid.is_empty() { e2.url.clone() } else { guid };
                            e2.id = episode_id(&fid, &key);
                            feed.episodes.push(e2);
                        }
                    }
                    continue;
                }
                if let Some((e2, guid)) = ep.as_mut() {
                    match name.as_str() {
                        "title" if e2.title.is_empty() => e2.title = v,
                        "guid" => *guid = v,
                        "pubDate" => e2.published = parse_date(&v),
                        "itunes:duration" => e2.duration_ms = parse_duration(&v),
                        "description" | "itunes:summary" | "content:encoded" if e2.description.is_none() => {
                            e2.description = plain(&v, 600)
                        }
                        _ => {}
                    }
                } else if parent == "channel" {
                    match name.as_str() {
                        "title" if feed.title.is_empty() => feed.title = v,
                        "link" if feed.link.is_none() && is_http_url(&v) => feed.link = Some(v),
                        "itunes:author" if feed.author.is_none() && !v.is_empty() => feed.author = Some(v),
                        "description" | "itunes:summary" if feed.description.is_none() => {
                            feed.description = plain(&v, 1000)
                        }
                        _ => {}
                    }
                } else if parent == "image" && name == "url" && feed.image.is_none() && is_http_url(&v) {
                    feed.image = Some(v);
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    if !saw_channel || feed.title.is_empty() {
        return Err("not an RSS podcast feed".into());
    }
    feed.episodes
        .sort_by_key(|e| std::cmp::Reverse(e.published.unwrap_or(0)));
    feed.episodes.truncate(MAX_EPISODES);
    Ok(feed)
}

pub async fn fetch_feed(http: &reqwest::Client, url: &str) -> Result<Feed, SourceError> {
    let raw = url.trim();
    let parsed = url::Url::parse(raw)
        .ok()
        .filter(|u| matches!(u.scheme(), "http" | "https") && u.host().is_some())
        .ok_or_else(|| SourceError::bad_request("a feed URL starts with http:// or https://"))?;
    let resp = http
        .get(parsed.as_str())
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(|e| bad_gateway(format!("feed: {}", e.without_url())))?;
    if !resp.status().is_success() {
        return Err(bad_gateway(format!("feed answered {}", resp.status())));
    }
    let text = crate::capped::text(resp, FEED_MAX)
        .await
        .map_err(|e| bad_gateway(format!("feed: {e}")))?;
    let mut f = parse_feed(raw, &text).map_err(|e| SourceError::new(StatusCode::UNPROCESSABLE_ENTITY, e))?;
    f.refreshed = now_unix();
    Ok(f)
}

const DIRECTORY_SITES: &[&str] = &[
    "podcasts.apple.com",
    "open.spotify.com",
    "podcastindex.org",
    "castro.fm",
    "pca.st",
    "overcast.fm",
    "music.amazon",
    "youtube.com",
    "pocketcasts.com",
];

fn is_directory(uri: &str) -> bool {
    DIRECTORY_SITES.iter().any(|d| uri.contains(d))
}

/// Extract a direct RSS feed URL from a Pinakes `PodcastSeries` card (`own_uri` or non-derived
/// `also_on` entries), skipping podcast directory websites.
pub fn feed_url_from_card(own_uri: &str, also_on: &[(&str, bool)]) -> Option<String> {
    if !is_directory(own_uri) && (own_uri.starts_with("http://") || own_uri.starts_with("https://")) {
        return Some(own_uri.to_string());
    }
    also_on
        .iter()
        .find(|(uri, derived)| {
            !derived
                && !uri.is_empty()
                && !is_directory(uri)
                && (uri.starts_with("http://") || uri.starts_with("https://"))
        })
        .map(|(uri, _)| (*uri).to_string())
}

/// Whether `id` is a well-formed podcast episode identifier (`episode_id`).
pub fn is_valid_episode_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Pinakes search results (`PodcastSeries`) grouped into shows that have an RSS feed.
pub fn shows_from_pinakes(json: &serde_json::Value) -> Vec<Show> {
    let mut out: Vec<Show> = Vec::new();
    let mut seen_groups: Vec<String> = Vec::new();
    for it in json["items"].as_array().into_iter().flatten() {
        if let Some(g) = it["group"]["id"].as_str() {
            if seen_groups.iter().any(|x| x == g) {
                continue;
            }
            seen_groups.push(g.to_string());
        }
        let own = it["uri"].as_str().unwrap_or_default();
        let mut links: Vec<Link> = Vec::new();
        if is_directory(own) {
            links.push(Link {
                site: it["site"].as_str().unwrap_or_default().to_string(),
                uri: own.to_string(),
            });
        }
        let mut also_refs: Vec<(&str, bool)> = Vec::new();
        for a in it["also_on"].as_array().into_iter().flatten() {
            let uri = a["uri"].as_str().unwrap_or_default();
            if uri.is_empty() {
                continue;
            }
            if is_directory(uri) {
                links.push(Link {
                    site: a["site"].as_str().unwrap_or_default().to_string(),
                    uri: uri.to_string(),
                });
            }
            also_refs.push((uri, a["derived"].as_bool() == Some(true)));
        }
        let Some(feed) = feed_url_from_card(own, &also_refs) else {
            continue;
        };
        let mut sites: Vec<String> = Vec::new();
        links.retain(|l| {
            let new = !sites.contains(&l.site);
            sites.push(l.site.clone());
            new
        });
        out.push(Show {
            id: show_id(&feed),
            title: it["name"].as_str().unwrap_or_default().trim().to_string(),
            author: None,
            description: it["description"].as_str().map(str::to_string),
            image: it["image"].as_str().map(str::to_string),
            feed,
            links,
            subscribed: false,
        });
    }
    out
}

pub fn shows_from_itunes(json: &serde_json::Value) -> Vec<Show> {
    json["results"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|r| {
            let feed = r["feedUrl"].as_str()?.to_string();
            Some(Show {
                id: show_id(&feed),
                title: r["collectionName"].as_str()?.to_string(),
                author: r["artistName"].as_str().map(str::to_string),
                description: None,
                image: r["artworkUrl600"]
                    .as_str()
                    .or(r["artworkUrl100"].as_str())
                    .map(str::to_string),
                links: r["collectionViewUrl"]
                    .as_str()
                    .map(|u| {
                        vec![Link {
                            site: "Apple Podcasts".into(),
                            uri: u.to_string(),
                        }]
                    })
                    .unwrap_or_default(),
                feed,
                subscribed: false,
            })
        })
        .collect()
}

async fn get_json(
    http: &reqwest::Client,
    url: &str,
    q: &[(&str, String)],
    label: &str,
) -> Result<serde_json::Value, SourceError> {
    let resp = http
        .get(url)
        .query(q)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| bad_gateway(format!("{label}: {}", e.without_url())))?;
    if !resp.status().is_success() {
        return Err(bad_gateway(format!("{label} answered {}", resp.status())));
    }
    let body = crate::capped::bytes(resp, SEARCH_MAX)
        .await
        .map_err(|e| bad_gateway(format!("{label}: {e}")))?;
    serde_json::from_slice(&body).map_err(|e| bad_gateway(format!("{label}: {e}")))
}

/// Shows matching `term`: Pinakes first (when base is non-empty), then iTunes Search.
pub async fn search_shows(
    http: &reqwest::Client,
    pinakes_base: &str,
    itunes_base: &str,
    term: &str,
    limit: u32,
    subscribed_urls: &[String],
) -> Result<Vec<Show>, SourceError> {
    search_shows_with_clients(
        http,
        http,
        pinakes_base,
        itunes_base,
        term,
        limit,
        subscribed_urls,
    )
    .await
}

/// Like [`search_shows`], using separate HTTP clients for Pinakes (which asks for a contact) and
/// iTunes Search (which does not).
pub async fn search_shows_with_clients(
    pinakes_http: &reqwest::Client,
    itunes_http: &reqwest::Client,
    pinakes_base: &str,
    itunes_base: &str,
    term: &str,
    limit: u32,
    subscribed_urls: &[String],
) -> Result<Vec<Show>, SourceError> {
    let mut shows = if !pinakes_base.trim().is_empty() {
        let pinakes = format!("{}/v1/search", pinakes_base.trim_end_matches('/'));
        match get_json(
            pinakes_http,
            &pinakes,
            &[
                ("q", term.to_string()),
                ("type", "PodcastSeries".into()),
                ("limit", (limit * 3).to_string()),
            ],
            "Pinakes podcasts",
        )
        .await
        {
            Ok(v) => shows_from_pinakes(&v),
            Err(e) => {
                tracing::info!("podcast search on Pinakes failed: {}", e.message);
                Vec::new()
            }
        }
    } else {
        Vec::new()
    };
    if shows.len() < limit as usize {
        match get_json(
            itunes_http,
            itunes_base,
            &[
                ("media", "podcast".into()),
                ("entity", "podcast".into()),
                ("term", term.to_string()),
                ("limit", limit.to_string()),
            ],
            "iTunes podcasts",
        )
        .await
        {
            Ok(v) => {
                for sh in shows_from_itunes(&v) {
                    if !shows.iter().any(|x| x.feed == sh.feed) {
                        shows.push(sh);
                    }
                }
            }
            Err(e) if !shows.is_empty() => tracing::info!("iTunes search: {}", e.message),
            Err(e) => return Err(e),
        }
    }
    for sh in shows.iter_mut() {
        sh.subscribed = subscribed_urls.contains(&sh.feed);
    }
    shows.truncate(limit as usize);
    Ok(shows)
}

pub fn summary(f: &Feed, prog: &HashMap<String, Progress>) -> Subscription {
    Subscription {
        id: f.id.clone(),
        url: f.url.clone(),
        title: f.title.clone(),
        author: f.author.clone(),
        image: f.image.clone(),
        episodes: f.episodes.len(),
        unplayed: f
            .episodes
            .iter()
            .filter(|e| !prog.get(&e.id).is_some_and(|p| p.played))
            .count(),
        latest: f.episodes.iter().filter_map(|e| e.published).max(),
        refreshed: f.refreshed,
    }
}

pub fn episode_view(f: &Feed, e: &Episode, prog: &HashMap<String, Progress>) -> EpisodeView {
    let p = prog.get(&e.id).copied().unwrap_or_default();
    EpisodeView {
        episode: Episode {
            image: e.image.clone().or_else(|| f.image.clone()),
            ..e.clone()
        },
        feed_id: f.id.clone(),
        feed_title: f.title.clone(),
        position_ms: p.position_ms,
        played: p.played,
    }
}

pub fn newest_episodes(feeds: &[Feed], prog: &HashMap<String, Progress>, limit: usize) -> Vec<EpisodeView> {
    let mut all: Vec<EpisodeView> = feeds
        .iter()
        .flat_map(|f| {
            f.episodes
                .iter()
                .map(|e| episode_view(f, e, prog))
                .collect::<Vec<_>>()
        })
        .filter(|v| !v.played)
        .collect();
    all.sort_by_key(|v| std::cmp::Reverse(v.episode.published.unwrap_or(0)));
    all.truncate(limit);
    all
}

pub fn find_episode(feeds: &[Feed], id: &str) -> Option<(Feed, Episode)> {
    feeds.iter().find_map(|f| {
        f.episodes
            .iter()
            .find(|e| e.id == id)
            .cloned()
            .map(|e| (f.clone(), e))
    })
}

fn writer_tag(writer: Option<&str>) -> u64 {
    let Some(w) = writer.map(str::trim).filter(|s| !s.is_empty()) else {
        return 0;
    };
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in w.as_bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    if h == 0 {
        1
    } else {
        h
    }
}

/// Update or insert episode progress with writer/sequence ordering, 95% auto-played detection,
/// and bounded eviction (`MAX_UNSUBSCRIBED_PROGRESS`) for unsubscribed episode IDs.
#[allow(clippy::too_many_arguments)]
pub fn upsert_progress(
    prog: &mut HashMap<String, Progress>,
    feeds: &[Feed],
    ep_id: String,
    pos_ms: Option<u64>,
    played: Option<bool>,
    duration_ms: Option<u64>,
    writer: Option<&str>,
    seq: Option<u64>,
    now: i64,
) -> (Progress, bool) {
    let wtag = writer_tag(writer);
    if wtag != 0 {
        if let (Some(s), Some(prev)) = (seq, prog.get(&ep_id)) {
            if prev.writer_tag == wtag && s <= prev.seq {
                return (*prev, false);
            }
        }
    }
    let sub_ep = find_episode(feeds, &ep_id);
    if sub_ep.is_none() && !prog.contains_key(&ep_id) {
        let subscribed: std::collections::HashSet<&str> = feeds
            .iter()
            .flat_map(|f| f.episodes.iter().map(|e| e.id.as_str()))
            .collect();
        let mut unsub_count = prog.keys().filter(|k| !subscribed.contains(k.as_str())).count();
        while unsub_count >= MAX_UNSUBSCRIBED_PROGRESS {
            let Some(oldest) = prog
                .iter()
                .filter(|(k, _)| !subscribed.contains(k.as_str()))
                .min_by_key(|(_, p)| p.updated)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            prog.remove(&oldest);
            unsub_count -= 1;
        }
    }
    let dur = duration_ms
        .or_else(|| sub_ep.as_ref().and_then(|(_, ep)| ep.duration_ms))
        .filter(|&d| d > 0);
    let existed = prog.contains_key(&ep_id);
    let mut entry = prog.get(&ep_id).copied().unwrap_or_default();
    let prev = entry;
    if let Some(ms) = pos_ms {
        entry.position_ms = ms;
        if played.is_none() && dur.is_some_and(|d| ms.saturating_mul(100) >= d.saturating_mul(95)) {
            entry.played = true;
        }
    }
    if let Some(pl) = played {
        entry.played = pl;
        if !pl && pos_ms.is_none() {
            entry.position_ms = 0;
        }
    }
    let meta_changed = entry.position_ms != prev.position_ms || entry.played != prev.played;
    let seq_changed = if wtag != 0 {
        if let Some(s) = seq {
            let differs = entry.writer_tag != wtag || entry.seq != s;
            entry.writer_tag = wtag;
            entry.seq = s;
            differs
        } else {
            false
        }
    } else {
        false
    };
    let changed = !existed || meta_changed || seq_changed;
    if changed {
        entry.updated = now;
        prog.insert(ep_id, entry);
    }
    (entry, changed)
}

pub async fn resolve_feed(http: &reqwest::Client, feeds: &[Feed], id: &str) -> Result<Feed, SourceError> {
    if let Some(f) = feeds.iter().find(|f| f.id == id) {
        return Ok(f.clone());
    }
    let url = feed_from_show_id(id).ok_or_else(|| SourceError::not_found(format!("no podcast {id}")))?;
    if let Some(f) = feeds.iter().find(|f| f.url == url) {
        return Ok(f.clone());
    }
    fetch_feed(http, &url).await
}

pub fn item_from_feed(f: &Feed) -> SourceItem {
    SourceItem {
        source: SOURCE_ID.into(),
        id: f.id.clone(),
        title: f.title.clone(),
        creator: f.author.clone(),
        year: None,
        description: f.description.clone(),
        licence: None,
        image: f.image.clone(),
        url: f.link.clone().unwrap_or_else(|| f.url.clone()),
        tracks: f
            .episodes
            .iter()
            .take(100)
            .map(|e| SourceTrack {
                title: e.title.clone(),
                track_no: None,
                disc_no: None,
                duration_ms: e.duration_ms,
                format: e.mime.clone().unwrap_or_else(|| "audio".into()),
                url: e.url.clone(),
                artist: f.author.clone(),
                image: e.image.clone().or_else(|| f.image.clone()),
                album: Some(f.title.clone()),
                album_url: None,
            })
            .collect(),
        library_album_id: None,
        ..Default::default()
    }
}

pub fn item_json(
    f: &Feed,
    feeds: &[Feed],
    prog: &HashMap<String, Progress>,
    track_url: impl Fn(&Episode) -> String,
) -> serde_json::Value {
    let subscribed = feeds.iter().any(|x| x.url == f.url);
    let mut it = item_from_feed(f);
    for (t, ep) in it.tracks.iter_mut().zip(f.episodes.iter()) {
        t.url = track_url(ep);
    }
    let mut val = serde_json::to_value(&it).unwrap_or_default();
    if let Some(obj) = val.as_object_mut() {
        obj.insert("feed_id".into(), serde_json::json!(f.id));
        obj.insert("feed_url".into(), serde_json::json!(f.url));
        obj.insert("subscribed".into(), serde_json::json!(subscribed));
        if let Some(tracks) = obj.get_mut("tracks").and_then(|t| t.as_array_mut()) {
            for (tr, ep) in tracks.iter_mut().zip(f.episodes.iter()) {
                if let Some(to) = tr.as_object_mut() {
                    let pr = prog.get(&ep.id).copied().unwrap_or_default();
                    to.insert("ep_id".into(), serde_json::json!(ep.id));
                    to.insert("position_ms".into(), serde_json::json!(pr.position_ms));
                    to.insert("played".into(), serde_json::json!(pr.played));
                    to.insert("published".into(), serde_json::json!(ep.published));
                }
            }
        }
    }
    val
}

pub fn hit_from_show(sh: Show) -> SourceHit {
    let feed = sh.feed.clone();
    let url = sh.links.first().map(|l| l.uri.clone()).unwrap_or(feed);
    SourceHit {
        id: sh.id,
        title: sh.title,
        creator: sh.author,
        year: None,
        downloads: None,
        image: sh.image,
        kind: "podcast".into(),
        duration_ms: None,
        library_artist_id: None,
        isrc: None,
        upc: None,
        library_track_id: None,
        library_album_id: None,
        uri: None,
        album: None,
        album_url: None,
        url,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>Late Night Signal</title>
    <link>https://example.org/show</link>
    <itunes:author>Ada Lovelace</itunes:author>
    <itunes:image href="https://example.org/cover.jpg"/>
    <description><![CDATA[<p>Notes about <b>sound</b> &amp; boxes.</p>]]></description>
    <item>
      <title>First</title>
      <guid>g1</guid>
      <pubDate>Mon, 01 Jan 2024 12:00:00 +0000</pubDate>
      <itunes:duration>01:02:03</itunes:duration>
      <enclosure url="https://example.org/1.mp3" type="audio/mpeg"/>
    </item>
    <item>
      <title>Second</title>
      <guid>g2</guid>
      <pubDate>Tue, 02 Jan 2024 12:00:00 +0000</pubDate>
      <itunes:duration>90</itunes:duration>
      <enclosure url="https://example.org/2.mp3" type="audio/mpeg"/>
    </item>
  </channel>
</rss>"#;

    #[test]
    fn feed_and_search_documents_parse() {
        let f = parse_feed("https://example.org/feed.xml", SAMPLE).unwrap();
        assert_eq!(f.title, "Late Night Signal");
        assert_eq!(f.episodes.len(), 2);
        assert_eq!(f.episodes[0].title, "Second");
        assert_eq!(f.episodes[0].duration_ms, Some(90_000));
        assert_eq!(f.episodes[1].duration_ms, Some(3_723_000));

        let sid = show_id("https://example.org/feed.xml");
        assert_eq!(
            feed_from_show_id(&sid).as_deref(),
            Some("https://example.org/feed.xml")
        );

        let tok = stream_token("https://example.org/2.mp3");
        assert_eq!(parse_stream_token(&tok).unwrap(), "https://example.org/2.mp3");

        let pinakes = serde_json::json!({"items": [
            {"uri": "https://podcasts.apple.com/us/podcast/x/id1", "type": "PodcastSeries", "name": "Show X", "site": "Apple Podcasts",
             "image": "https://img/x.jpg", "group": {"id": "g1"},
             "also_on": [{"uri": "https://open.spotify.com/show/1", "site": "Spotify"},
                         {"uri": "https://feeds.example/x.xml", "site": "feeds.example"},
                         {"uri": "https://castro.fm/itunes/1", "site": "Castro", "derived": true}]},
            {"uri": "https://open.spotify.com/show/1", "type": "PodcastSeries", "name": "Show X", "group": {"id": "g1"}, "also_on": []},
            {"uri": "https://podcasts.apple.com/us/podcast/y/id2", "type": "PodcastSeries", "name": "No feed", "group": {"id": "g2"}, "also_on": []}
        ]});
        let shows = shows_from_pinakes(&pinakes);
        assert_eq!(shows.len(), 1, "one per group, and only shows with a feed");
        assert_eq!(shows[0].feed, "https://feeds.example/x.xml");
        assert_eq!(shows[0].links.len(), 3, "Apple Podcasts, Spotify, Castro");

        let itunes = serde_json::json!({"results": [
            {"collectionName": "Show Y", "artistName": "Bob", "feedUrl": "https://y/rss", "artworkUrl600": "https://y.jpg", "collectionViewUrl": "https://podcasts.apple.com/y"},
            {"collectionName": "No feed"}
        ]});
        let s2 = shows_from_itunes(&itunes);
        assert_eq!(s2.len(), 1);
        assert_eq!(
            (s2[0].author.as_deref(), s2[0].feed.as_str()),
            (Some("Bob"), "https://y/rss")
        );
        assert_eq!(parse_duration("45:30"), Some(2_730_000));
        assert_eq!(parse_duration(""), None);
    }

    #[tokio::test]
    async fn fetch_feed_keeps_non_canonical_url_identity() {
        use std::io::{Read, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        std::thread::spawn(move || {
            for c in l.incoming() {
                let Ok(mut c) = c else { return };
                let mut req = [0u8; 4096];
                let _ = c.read(&mut req);
                let answer = format!("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{SAMPLE}");
                let _ = c.write_all(answer.as_bytes());
            }
        });
        let client = reqwest::Client::builder()
            .resolve("EXAMPLE.com", addr)
            .build()
            .unwrap();
        let raw_upper = format!("  http://EXAMPLE.com:{}/feed.xml  ", addr.port());
        let trimmed_upper = format!("http://EXAMPLE.com:{}/feed.xml", addr.port());
        let f = fetch_feed(&client, &raw_upper).await.unwrap();
        assert_eq!(f.url, trimmed_upper);
        assert_eq!(f.id, feed_id(&trimmed_upper));
        assert_eq!(f.episodes[0].id, episode_id(&f.id, "g2"));
    }
}
