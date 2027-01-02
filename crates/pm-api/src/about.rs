//! "About" for library artists, albums and songs from open sources, keyed by their MusicBrainz
//! ids (from the tags or `library_match`): MusicBrainz URL relations give the "Also on" links
//! (TIDAL, Qobuz, Spotify, Apple Music, Deezer, Bandcamp, YouTube, SoundCloud, Discogs, the
//! official site) and the Wikidata item; Wikidata gives the Wikipedia article in the reader's
//! language (English when there is none), a few facts with labels in that language, and the
//! artist's picture on Wikimedia Commons with its author and licence; Wikipedia's REST summary
//! gives the text, shown with its CC BY-SA credit.
//!
//! Every Wikimedia request carries the node's User-Agent (with its contact) and waits its turn
//! at the node's Wikimedia pace (200 a minute at most); MusicBrainz goes through the shared gate.
//! Answers are cached in the library settings per MusicBrainz id and language: 30 days when
//! something was found, a day when not. A page never waits for them: it shows what is cached,
//! starts the fetch and says `about_pending`, and the web page asks again a few seconds later.

use crate::state::NodeState;
use crate::types::{AboutText, Fact, FactKind, ImageCredit, Version};
use serde_json::Value;
use std::collections::HashMap;
use std::time::{Duration, Instant};

pub(crate) const HIT_TTL_SECS: i64 = 30 * 24 * 3600;
pub(crate) const MISS_TTL_SECS: i64 = 24 * 3600;
/// Wikipedia's text licence.
const WIKIPEDIA_LICENCE: &str = "CC BY-SA 4.0";
const WIKIPEDIA_LICENCE_URL: &str = "https://creativecommons.org/licenses/by-sa/4.0/";
/// The Wikipedias a page is shown in (the larger ones); any other language reads English, so a
/// client can't fill the cache with made-up codes.
const LANGUAGES: &[&str] = &[
    "af", "ar", "az", "be", "bg", "bn", "bs", "ca", "cs", "cy", "da", "de", "el", "en", "eo", "es", "et",
    "eu", "fa", "fi", "fr", "ga", "gl", "he", "hi", "hr", "hu", "hy", "id", "is", "it", "ja", "ka", "kk",
    "ko", "la", "lt", "lv", "mk", "ms", "nl", "nn", "no", "pl", "pt", "ro", "ru", "sh", "sk", "sl", "sq",
    "sr", "sv", "ta", "th", "tr", "uk", "ur", "uz", "vi", "zh",
];

/// The reader's language for Wikipedia: `?lang=` (the browser's), else the first of
/// Accept-Language; a bare code of a Wikipedia in [`LANGUAGES`] (`de`, `pt`, `zh`), English
/// otherwise.
pub(crate) fn language(query: Option<&str>, headers: &axum::http::HeaderMap) -> String {
    let header = headers
        .get(axum::http::header::ACCEPT_LANGUAGE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next());
    query
        .into_iter()
        .chain(header)
        .filter_map(|l| {
            let code = l.trim().split(['-', '_', ';']).next()?.to_ascii_lowercase();
            // Norwegian Bokmål's Wikipedia is `no`
            let code = if code == "nb" { "no".to_string() } else { code };
            LANGUAGES.contains(&code.as_str()).then_some(code)
        })
        .next()
        .unwrap_or_else(|| "en".into())
}

/// One request at a time to Wikimedia, `interval` apart (200 a minute by default).
async fn wikimedia_turn(interval: Duration) {
    static NEXT: tokio::sync::Mutex<Option<Instant>> = tokio::sync::Mutex::const_new(None);
    let mut next = NEXT.lock().await;
    if let Some(t) = *next {
        let now = Instant::now();
        if t > now {
            tokio::time::sleep(t - now).await;
        }
    }
    *next = Some(Instant::now() + interval);
}

/// What a MusicBrainz / Wikimedia JSON lookup returned, separating confirmed absence (404)
/// from transient upstream failures so temporary errors are never cached negatively.
pub(crate) enum MbResponse {
    Json(Value),
    Missing,
    Unavailable,
}

/// A GET of JSON: MusicBrainz (`/ws/2/`) through the node's gate, Wikimedia at its pace.
pub(crate) async fn get_json(s: &NodeState, url: &str) -> Option<Value> {
    match get_json_status(s, url).await {
        MbResponse::Json(v) => Some(v),
        _ => None,
    }
}

/// A GET of JSON without personal contact (for services that do not ask for one).
pub(crate) async fn get_json_plain(s: &NodeState, url: &str) -> Option<Value> {
    let resp = s
        .http_client()
        .get(url)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    crate::capped::json(resp, crate::capped::SERVICE_JSON_MAX)
        .await
        .ok()
}

/// Like [`get_json`], reporting whether a failure was 404 ([`MbResponse::Missing`]) or a
/// network / 5xx / 429 error ([`MbResponse::Unavailable`]).
pub(crate) async fn get_json_status(s: &NodeState, url: &str) -> MbResponse {
    let http = s.http_client_with_contact();
    let bases = s.info_bases.read().expect("info bases").clone();
    let mut turn = None;
    if url.contains("/ws/2/") {
        turn = Some(pm_library::musicbrainz::take_turn(url, Duration::from_secs(1)).await);
    } else if bases.is_wikimedia(url) {
        wikimedia_turn(bases.wikimedia_interval).await;
    }
    let Ok(resp) = http
        .get(url)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
    else {
        return MbResponse::Unavailable;
    };
    if matches!(resp.status().as_u16(), 503 | 429) {
        if let Some(t) = turn.as_mut() {
            t.back_off(pm_library::musicbrainz::retry_after(
                resp.headers(),
                Duration::from_secs(2),
            ));
        }
    }
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return MbResponse::Missing;
    }
    if !resp.status().is_success() {
        return MbResponse::Unavailable;
    }
    match crate::capped::json(resp, crate::capped::SERVICE_JSON_MAX).await {
        Ok(v) => MbResponse::Json(v),
        Err(_) => MbResponse::Unavailable,
    }
}

pub(crate) fn urlencode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'(' | b')' | b',' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// What an entity's MusicBrainz URL relations say.
#[derive(Debug, Default, Clone, PartialEq)]
pub(crate) struct Relations {
    pub wikidata: Option<String>,
    /// A Wikipedia article linked directly: (language, title).
    pub wikipedia: Vec<(String, String)>,
    pub homepage: Option<String>,
    /// "Also on": one link per service.
    pub links: Vec<Version>,
}

/// The services "Also on" shows, by host: (slug, name).
fn service_of(url: &str) -> Option<(&'static str, &'static str)> {
    let u = url::Url::parse(url).ok()?;
    let host = u.host_str()?.trim_start_matches("www.");
    Some(match host {
        "tidal.com" | "listen.tidal.com" => ("tidal", "TIDAL"),
        "qobuz.com" | "open.qobuz.com" | "play.qobuz.com" => ("qobuz", "Qobuz"),
        "open.spotify.com" => ("spotify", "Spotify"),
        "music.apple.com" | "itunes.apple.com" => ("apple-music", "Apple Music"),
        "deezer.com" => ("deezer", "Deezer"),
        "bandcamp.com" => ("bandcamp", "Bandcamp"),
        h if h.ends_with(".bandcamp.com") => ("bandcamp", "Bandcamp"),
        "youtube.com" | "music.youtube.com" | "youtu.be" => ("youtube", "YouTube"),
        "soundcloud.com" => ("soundcloud", "SoundCloud"),
        "discogs.com" => ("discogs", "Discogs"),
        _ => return None,
    })
}

/// Sort an entity's `relations` (from `inc=url-rels`) into Wikidata, Wikipedia, the official
/// site and one "Also on" link per service. Anyone can edit MusicBrainz: only web links count.
pub(crate) fn relations(v: &Value) -> Relations {
    let mut r = Relations::default();
    for rel in v["relations"].as_array().into_iter().flatten() {
        let kind = rel["type"].as_str().unwrap_or("");
        let Some(url) = rel["url"]["resource"].as_str().and_then(crate::web::web_link) else {
            continue;
        };
        if kind == "wikidata" {
            let q = url.rsplit('/').next().unwrap_or("");
            if r.wikidata.is_none()
                && q.len() > 1
                && q.starts_with('Q')
                && q[1..].bytes().all(|b| b.is_ascii_digit())
            {
                r.wikidata = Some(q.to_string());
            }
            continue;
        }
        if kind == "wikipedia" {
            if let Ok(u) = url::Url::parse(&url) {
                let lang = u
                    .host_str()
                    .unwrap_or("")
                    .split('.')
                    .next()
                    .unwrap_or("")
                    .to_string();
                // The path is encoded; the title is kept as text (encoded once when asked)
                if let Some(title) = u
                    .path()
                    .strip_prefix("/wiki/")
                    .map(pm_model::text::percent_decode)
                {
                    r.wikipedia.push((lang, title.replace(' ', "_")));
                }
            }
            continue;
        }
        let (slug, name) = match service_of(&url) {
            Some(s) => s,
            None if kind == "official homepage" => ("homepage", "Official site"),
            None => continue,
        };
        if slug == "homepage" && r.homepage.is_none() {
            r.homepage = Some(url.clone());
        }
        if r.links.iter().any(|l| l.source == slug) {
            continue;
        }
        let id = crate::discover::service_link(&url, true)
            .map(|l| format!("{}:{}", l.kind, l.id))
            .unwrap_or_default();
        r.links.push(Version {
            source: slug.into(),
            id,
            label: name.into(),
            uri: crate::discover::playable_uri(&url),
            url,
            page: None,
            ..Default::default()
        });
    }
    r
}

/// Add Pinakes' "also on" for the item's MusicBrainz URI to `links`, a service once; never
/// waits long for it.
pub(crate) async fn with_pinakes(s: &NodeState, uri: &str, links: &mut Vec<Version>) {
    let Some(d) = s.discovery() else {
        return;
    };
    let card = tokio::time::timeout(Duration::from_millis(1500), d.pinakes().card_for_uri(uri)).await;
    let Ok(Ok(Some(card))) = card else {
        return;
    };
    for v in crate::discover::also_on_rows(&card.also_on) {
        let slug = service_of(&v.url).map(|(slug, _)| slug.to_string());
        let source = slug.clone().unwrap_or_else(|| v.source.clone());
        if links.iter().any(|l| l.source == source || l.url == v.url) {
            continue;
        }
        links.push(Version { source, ..v });
    }
}

/// A Wikidata item.
pub(crate) async fn entity(s: &NodeState, q: &str) -> Option<Value> {
    let base = s.info_bases.read().expect("info bases").wikidata.clone();
    let v = get_json(
        s,
        &format!("{}/wiki/Special:EntityData/{q}.json", base.trim_end_matches('/')),
    )
    .await?;
    Some(v["entities"][q].clone())
}

/// The articles to try, best first: the reader's language, then English; in each, MusicBrainz's
/// direct link, then the item's sitelink. The next is tried when one has no summary.
pub(crate) fn articles(lang: &str, rels: &Relations, ent: Option<&Value>) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for want in [lang, "en"] {
        let direct = rels.wikipedia.iter().find(|(l, _)| l == want).cloned();
        let site = ent
            .and_then(|e| e["sitelinks"][format!("{want}wiki")]["title"].as_str())
            .map(|t| (want.to_string(), t.replace(' ', "_")));
        for a in direct.into_iter().chain(site) {
            if !out.contains(&a) {
                out.push(a);
            }
        }
    }
    out
}

/// The first of `candidates` (see [`articles`]) Wikipedia has a summary of.
pub(crate) async fn first_summary(
    s: &NodeState,
    candidates: &[(String, String)],
) -> Option<(AboutText, Option<String>)> {
    for (lang, title) in candidates {
        if let Some(found) = summary(s, lang, title).await {
            return Some(found);
        }
    }
    None
}

/// Wikipedia's summary of an article: its first paragraph, with the credit it needs, and the
/// article's picture.
pub(crate) async fn summary(s: &NodeState, lang: &str, title: &str) -> Option<(AboutText, Option<String>)> {
    let base = s.info_bases.read().expect("info bases").wikipedia_for(lang);
    let v = get_json(
        s,
        &format!(
            "{}/api/rest_v1/page/summary/{}",
            base.trim_end_matches('/'),
            urlencode(title)
        ),
    )
    .await?;
    let text = v["extract"].as_str().map(str::trim).filter(|e| !e.is_empty())?;
    let picture = v["originalimage"]["source"]
        .as_str()
        .or(v["thumbnail"]["source"].as_str())
        .map(str::to_string);
    let text = AboutText {
        text: text.to_string(),
        source: "Wikipedia".into(),
        title: v["title"].as_str().map(str::to_string),
        url: v["content_urls"]["desktop"]["page"]
            .as_str()
            .map(str::to_string)
            .or_else(|| Some(format!("https://{lang}.wikipedia.org/wiki/{title}"))),
        lang: Some(lang.to_string()),
        licence: Some(WIKIPEDIA_LICENCE.into()),
        licence_url: Some(WIKIPEDIA_LICENCE_URL.into()),
    };
    Some((text, picture))
}

/// The ids of a property's values (`Q…`), in order.
fn items(ent: &Value, prop: &str) -> Vec<String> {
    ent["claims"][prop]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|c| c["rank"].as_str() != Some("deprecated"))
        .filter_map(|c| {
            c["mainsnak"]["datavalue"]["value"]["id"]
                .as_str()
                .map(str::to_string)
        })
        .collect()
}

/// The year of a property's first time value.
fn year(ent: &Value, prop: &str) -> Option<i32> {
    let t = ent["claims"][prop][0]["mainsnak"]["datavalue"]["value"]["time"].as_str()?;
    let (bc, rest) = match t.strip_prefix('-') {
        Some(r) => (true, r),
        None => (false, t.strip_prefix('+').unwrap_or(t)),
    };
    let y: i32 = rest.split('-').next()?.parse().ok()?;
    Some(if bc { -y } else { y })
}

/// Labels for items in `lang` (English where it has none), one request for up to 50.
async fn labels(s: &NodeState, ids: &[String], lang: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    if ids.is_empty() {
        return out;
    }
    let base = s.info_bases.read().expect("info bases").wikidata.clone();
    let ids: Vec<&str> = ids.iter().take(50).map(String::as_str).collect();
    let url = format!(
        "{}/w/api.php?action=wbgetentities&ids={}&props=labels&languages={lang}%7Cen&format=json",
        base.trim_end_matches('/'),
        ids.join("%7C")
    );
    let Some(v) = get_json(s, &url).await else {
        return out;
    };
    for id in ids {
        let l = &v["entities"][id]["labels"];
        if let Some(name) = l[lang]["value"].as_str().or(l["en"]["value"].as_str()) {
            out.insert(id.to_string(), name.to_string());
        }
    }
    out
}

/// An artist's facts from its Wikidata item: origin (where a group formed, where a person was
/// born, else the country), active years, up to three genres, up to eight members.
pub(crate) async fn artist_facts(s: &NodeState, ent: &Value, lang: &str) -> Vec<Fact> {
    let person = items(ent, "P31").iter().any(|q| q == "Q5");
    let origin: Vec<String> = ["P740", "P19", "P495"]
        .iter()
        .map(|p| items(ent, p))
        .find(|v| !v.is_empty())
        .map(|v| v.into_iter().take(1).collect())
        .unwrap_or_default();
    let genres: Vec<String> = items(ent, "P136").into_iter().take(3).collect();
    let members: Vec<String> = if person {
        Vec::new()
    } else {
        items(ent, "P527").into_iter().take(8).collect()
    };
    let all: Vec<String> = origin.iter().chain(&genres).chain(&members).cloned().collect();
    let names = labels(s, &all, lang).await;
    let named = |ids: &[String]| -> Option<String> {
        let v: Vec<&str> = ids
            .iter()
            .filter_map(|q| names.get(q).map(String::as_str))
            .collect();
        (!v.is_empty()).then(|| v.join(", "))
    };
    let mut facts = Vec::new();
    if let Some(o) = named(&origin) {
        facts.push(fact("Origin", o));
    }
    if let Some(a) = active_years(ent, person) {
        facts.push(fact("Active", a));
    }
    if let Some(g) = named(&genres) {
        facts.push(fact("Genres", g));
    }
    if let Some(m) = named(&members) {
        facts.push(fact("Members", m));
    }
    facts
}

/// The years an artist was active, from Wikidata: P2031–P2032 (a band: P571–P576 too). A person
/// who died (P570) ended then when P2032 is missing. Nothing without a start, and nothing when the
/// start isn't before the end: Calvin Russell's item has P2031 = 2011, the year he died, and
/// "since 2011" would be wrong.
fn active_years(ent: &Value, person: bool) -> Option<String> {
    let start = year(ent, "P2031").or_else(|| (!person).then(|| year(ent, "P571")).flatten())?;
    let end = year(ent, "P2032")
        .or_else(|| (!person).then(|| year(ent, "P576")).flatten())
        .or_else(|| person.then(|| year(ent, "P570")).flatten());
    match end {
        Some(b) if start < b => Some(format!("{start}–{b}")),
        Some(_) => None,
        None => Some(format!("since {start}")),
    }
}

fn fact(label: &str, value: String) -> Fact {
    Fact {
        label: label.into(),
        value,
        kind: FactKind::Fact,
        href: None,
    }
}

/// A Commons file's picture (a thumbnail URL) and its credit: author, licence, file page.
pub(crate) async fn commons_file(s: &NodeState, file: &str) -> Option<(String, ImageCredit)> {
    let base = s.info_bases.read().expect("info bases").commons.clone();
    let title = format!("File:{}", file.replace(' ', "_"));
    let v = get_json(
        s,
        &format!(
            "{}/w/api.php?action=query&titles={}&prop=imageinfo&iiprop=url%7Cextmetadata&iiurlwidth=800&format=json",
            base.trim_end_matches('/'),
            urlencode(&title)
        ),
    )
    .await?;
    let page = v["query"]["pages"].as_object()?.values().next()?.clone();
    let info = &page["imageinfo"][0];
    let url = info["thumburl"].as_str().or(info["url"].as_str())?.to_string();
    let meta = &info["extmetadata"];
    let text = |k: &str| {
        meta[k]["value"]
            .as_str()
            .map(strip_html)
            .filter(|t| !t.is_empty())
    };
    Some((
        url,
        ImageCredit {
            author: text("Artist").or_else(|| text("Credit")),
            licence: text("LicenseShortName"),
            licence_url: meta["LicenseUrl"]["value"]
                .as_str()
                .and_then(crate::web::web_link),
            file_page: info["descriptionurl"].as_str().and_then(crate::web::web_link),
            source: "Wikimedia Commons".into(),
        },
    ))
}

/// Text of an HTML snippet (Commons' author field is HTML).
fn strip_html(s: &str) -> String {
    let mut out = String::new();
    let mut tag = false;
    for c in s.chars() {
        match c {
            '<' => tag = true,
            '>' => tag = false,
            _ if !tag => out.push(c),
            _ => {}
        }
    }
    out.replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// What open sources say about an album or a song.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub(crate) struct About {
    #[serde(default)]
    pub text: Option<AboutText>,
    #[serde(default)]
    pub facts: Vec<Fact>,
    #[serde(default)]
    pub links: Vec<Version>,
    #[serde(default)]
    pub wikidata: Option<String>,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Cached {
    at: i64,
    about: About,
}

/// What a page shows now: the cached About (an expired one while it is fetched again) and
/// whether a fetch is running, which the page then asks again for.
pub(crate) type Now = (Option<About>, bool);

/// An item's About from cache; when there is none, or it expired, `fetch` runs in the
/// background and is cached. Never waits on it.
fn cached<F>(s: &std::sync::Arc<NodeState>, key: String, fetch: F) -> Now
where
    F: std::future::Future<Output = About> + Send + 'static,
{
    let old = s
        .library
        .lock()
        .expect("library poisoned")
        .get_setting(&key)
        .ok()
        .flatten()
        .and_then(|j| serde_json::from_str::<Cached>(&j).ok());
    if let Some(c) = &old {
        let found = c.about.text.is_some() || !c.about.facts.is_empty() || !c.about.links.is_empty();
        let ttl = if found { HIT_TTL_SECS } else { MISS_TTL_SECS };
        if pm_library::db::now_unix() - c.at < ttl {
            return (Some(c.about.clone()), false);
        }
    }
    let old = old.map(|c| c.about);
    if !in_flight().lock().expect("in-flight").insert(key.clone()) {
        return (old, true);
    }
    let st = s.clone();
    tokio::spawn(async move {
        // Out of the in-flight set however the fetch ends, a panic too: else the item would say
        // "coming" until the node restarts
        let _done = InFlight(key.clone());
        let about = fetch.await;
        let c = Cached {
            at: pm_library::db::now_unix(),
            about: about.clone(),
        };
        let _ = st
            .library
            .lock()
            .expect("library poisoned")
            .set_setting(&key, &serde_json::to_string(&c).expect("about serializes"));
    });
    (old, true)
}

/// Takes a key out of the in-flight set when dropped.
struct InFlight(String);

impl Drop for InFlight {
    fn drop(&mut self) {
        in_flight()
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&self.0);
    }
}

fn in_flight() -> &'static std::sync::Mutex<std::collections::HashSet<String>> {
    static SET: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> =
        std::sync::OnceLock::new();
    SET.get_or_init(Default::default)
}

/// The text from an entity's Wikidata item and MusicBrainz links.
async fn text_for(s: &NodeState, rels: &Relations, lang: &str) -> (Option<AboutText>, Option<Value>) {
    let ent = match &rels.wikidata {
        Some(q) => entity(s, q).await,
        None => None,
    };
    let text = first_summary(s, &articles(lang, rels, ent.as_ref()))
        .await
        .map(|(text, _)| text);
    (text, ent)
}

/// An album's About by its release group (and a tagged release, which carries the label and
/// most streaming links): the Wikipedia article if the group has one, label and release date.
pub(crate) fn album(
    s: &std::sync::Arc<NodeState>,
    group: pm_model::Mbid,
    release: Option<pm_model::Mbid>,
    lang: &str,
) -> Now {
    let st = s.clone();
    let lang_owned = lang.to_string();
    let key = format!(
        "album.about.{group}.{}.{lang}",
        release.map(|r| r.to_string()).unwrap_or_default()
    );
    cached(s, key, async move {
        let s = &st;
        let lang = lang_owned.as_str();
        let mb = s.info_bases.read().expect("info bases").musicbrainz.clone();
        let mb = mb.trim_end_matches('/').to_string();
        let mut about = About::default();
        let Some(g) = get_json(
            s,
            &format!("{mb}/ws/2/release-group/{group}?inc=url-rels+releases&fmt=json"),
        )
        .await
        else {
            return about;
        };
        let mut rels = relations(&g);
        // The tagged release, else the group's first official one
        let release = release.map(|r| r.to_string()).or_else(|| {
            g["releases"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|r| r["status"].as_str().is_none_or(|st| st == "Official"))
                .filter_map(|r| {
                    Some((
                        r["date"].as_str().unwrap_or("9999").to_string(),
                        r["id"].as_str()?.to_string(),
                    ))
                })
                .min()
                .map(|(_, id)| id)
        });
        let mut labels: Vec<String> = Vec::new();
        if let Some(r) = release {
            if let Some(rv) =
                get_json(s, &format!("{mb}/ws/2/release/{r}?inc=labels+url-rels&fmt=json")).await
            {
                for l in rv["label-info"].as_array().into_iter().flatten() {
                    if let Some(n) = l["label"]["name"].as_str() {
                        if !labels.iter().any(|x| x == n) && labels.len() < 2 {
                            labels.push(n.to_string());
                        }
                    }
                }
                let more = relations(&rv);
                for l in more.links {
                    if !rels.links.iter().any(|x| x.source == l.source) {
                        rels.links.push(l);
                    }
                }
            }
        }
        if let Some(d) = g["first-release-date"].as_str().filter(|d| !d.is_empty()) {
            about.facts.push(fact("Released", d.to_string()));
        }
        if !labels.is_empty() {
            about.facts.push(fact("Label", labels.join(", ")));
        }
        let (text, _) = text_for(s, &rels, lang).await;
        about.text = text;
        about.wikidata = rels
            .wikidata
            .clone()
            .map(|q| format!("https://www.wikidata.org/wiki/{q}"));
        about.links = rels.links;
        with_pinakes(
            s,
            &format!("https://musicbrainz.org/release-group/{group}"),
            &mut about.links,
        )
        .await;
        about
    })
}

/// A song's About by its recording: the work it records, and that work's Wikipedia article.
pub(crate) fn song(s: &std::sync::Arc<NodeState>, recording: pm_model::Mbid, lang: &str) -> Now {
    let st = s.clone();
    let lang_owned = lang.to_string();
    cached(s, format!("song.about.{recording}.{lang}"), async move {
        let s = &st;
        let lang = lang_owned.as_str();
        let mb = s.info_bases.read().expect("info bases").musicbrainz.clone();
        let mb = mb.trim_end_matches('/').to_string();
        let mut about = About::default();
        let Some(r) = get_json(
            s,
            &format!("{mb}/ws/2/recording/{recording}?inc=work-rels+url-rels&fmt=json"),
        )
        .await
        else {
            return about;
        };
        let mut rels = relations(&r);
        let work = r["relations"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|x| x["target-type"].as_str() == Some("work"))
            .map(|x| x["work"].clone());
        if let Some(w) = work.as_ref() {
            if let (Some(id), Some(title)) = (w["id"].as_str(), w["title"].as_str()) {
                about.facts.push(Fact {
                    label: "Work".into(),
                    value: title.to_string(),
                    kind: FactKind::Ref,
                    href: Some(format!("https://musicbrainz.org/work/{id}")),
                });
                if let Some(wv) = get_json(s, &format!("{mb}/ws/2/work/{id}?inc=url-rels&fmt=json")).await {
                    let wr = relations(&wv);
                    rels.wikidata = rels.wikidata.or(wr.wikidata);
                    rels.wikipedia.extend(wr.wikipedia);
                }
            }
        }
        let (text, _) = text_for(s, &rels, lang).await;
        about.text = text;
        about.wikidata = rels
            .wikidata
            .clone()
            .map(|q| format!("https://www.wikidata.org/wiki/{q}"));
        about.links = rels.links;
        about
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// A fetch that panics leaves the in-flight set all the same: the item doesn't say "coming"
    /// until the node restarts (review of #180).
    #[test]
    fn a_panicking_fetch_leaves_the_in_flight_set() {
        let key = "album.about.test-panic.en".to_string();
        in_flight().lock().unwrap().insert(key.clone());
        let k = key.clone();
        let r = std::panic::catch_unwind(move || {
            let _done = InFlight(k);
            panic!("a fetch that panics");
        });
        assert!(r.is_err());
        assert!(!in_flight().lock().unwrap().contains(&key));
    }

    #[test]
    fn the_language_comes_from_the_query_then_the_header() {
        let mut h = axum::http::HeaderMap::new();
        assert_eq!(language(None, &h), "en");
        h.insert(
            axum::http::header::ACCEPT_LANGUAGE,
            "de-CH,de;q=0.9,en;q=0.8".parse().unwrap(),
        );
        assert_eq!(language(None, &h), "de");
        assert_eq!(language(Some("fr-FR"), &h), "fr");
        // Never a host name or anything that isn't a language code
        assert_eq!(language(Some("evil.example/"), &h), "de");
        assert_eq!(language(Some("x"), &axum::http::HeaderMap::new()), "en");
        // Only Wikipedias it knows: a made-up code reads English (or the header's)
        assert_eq!(language(Some("qqq"), &h), "de");
        assert_eq!(language(Some("zz"), &axum::http::HeaderMap::new()), "en");
        assert_eq!(language(Some("nb-NO"), &h), "no");
    }

    #[test]
    fn relations_give_one_link_per_service_and_the_wiki_ids() {
        let rel = |kind: &str, url: &str| json!({"type": kind, "url": {"resource": url}});
        let v = json!({"relations": [
            rel("wikidata", "https://www.wikidata.org/wiki/Q123"),
            rel("wikipedia", "https://de.wikipedia.org/wiki/7_Dollar_Taxi"),
            rel("official homepage", "https://7dollartaxi.ch/"),
            rel("free streaming", "https://open.spotify.com/artist/abc123"),
            rel("free streaming", "https://open.spotify.com/artist/second"),
            rel("streaming", "https://tidal.com/browse/artist/42"),
            rel("purchase for download", "https://7dollartaxi.bandcamp.com/"),
            rel("discogs", "https://www.discogs.com/artist/1-Taxi"),
            rel("youtube", "https://www.youtube.com/channel/x"),
            rel("social network", "https://twitter.com/x"),
            rel("official homepage", "javascript:alert(1)"),
            rel("wikidata", "https://www.wikidata.org/wiki/not-an-item"),
        ]});
        let r = relations(&v);
        assert_eq!(
            r.wikidata.as_deref(),
            Some("Q123"),
            "not the link that isn't an item"
        );
        assert_eq!(r.wikipedia, vec![("de".to_string(), "7_Dollar_Taxi".to_string())]);
        assert_eq!(r.homepage.as_deref(), Some("https://7dollartaxi.ch/"));
        let sources: Vec<&str> = r.links.iter().map(|l| l.source.as_str()).collect();
        assert_eq!(
            sources,
            ["homepage", "spotify", "tidal", "bandcamp", "discogs", "youtube"]
        );
        let tidal = r.links.iter().find(|l| l.source == "tidal").unwrap();
        assert_eq!((tidal.label.as_str(), tidal.id.as_str()), ("TIDAL", "artist:42"));
        assert_eq!(r.links[1].url, "https://open.spotify.com/artist/abc123");
    }

    #[test]
    fn the_article_is_in_the_readers_language_else_english() {
        let ent = json!({"sitelinks": {"enwiki": {"title": "Seven Dollar Taxi"}, "frwiki": {"title": "Taxi à sept"}}});
        let none = Relations::default();
        let pair = |l: &str, t: &str| (l.to_string(), t.to_string());
        assert_eq!(
            articles("fr", &none, Some(&ent)),
            [pair("fr", "Taxi_à_sept"), pair("en", "Seven_Dollar_Taxi")]
        );
        assert_eq!(
            articles("de", &none, Some(&ent)),
            [pair("en", "Seven_Dollar_Taxi")]
        );
        // MusicBrainz's direct link first, then the sitelinks: each is a fallback for the one before
        let direct = Relations {
            wikipedia: vec![pair("de", "Die_Ärzte")],
            ..Relations::default()
        };
        assert_eq!(
            articles("de", &direct, Some(&ent)),
            [pair("de", "Die_Ärzte"), pair("en", "Seven_Dollar_Taxi")]
        );
        assert!(articles("de", &none, None).is_empty());
    }

    #[test]
    fn wikipedia_links_from_musicbrainz_are_decoded_once() {
        let v = json!({"relations": [{"type": "wikipedia", "url": {"resource": "https://de.wikipedia.org/wiki/Die_%C3%84rzte"}}]});
        assert_eq!(
            relations(&v).wikipedia,
            [("de".to_string(), "Die_Ärzte".to_string())]
        );
        // Asked encoded once
        assert_eq!(urlencode("Die_Ärzte"), "Die_%C3%84rzte");
    }

    #[test]
    fn years_never_panic() {
        let at = |t: &str| json!({"claims": {"P571": [{"mainsnak": {"datavalue": {"value": {"time": t}}}}]}});
        assert_eq!(year(&at("+1994-00-00T00:00:00Z"), "P571"), Some(1994));
        assert_eq!(year(&at("-0500-00-00T00:00:00Z"), "P571"), Some(-500));
        assert_eq!(year(&at(""), "P571"), None);
        assert_eq!(year(&at("é"), "P571"), None);
    }

    #[test]
    fn commons_authors_are_plain_text() {
        assert_eq!(
            strip_html("<a href=\"//commons.wikimedia.org/wiki/User:X\">Jane &amp; John</a>\n Doe"),
            "Jane & John Doe"
        );
    }

    #[test]
    fn active_years_use_the_death_year_and_never_run_backwards() {
        let t = |y: &str| serde_json::json!({"mainsnak": {"datavalue": {"value": {"time": format!("+{y}-00-00T00:00:00Z")}}}});
        // Calvin Russell (Q490290): P2031 2011, P569 1948, P570 2011 (died in April 2011; played
        // from the 1970s): no "Active" at all rather than "since 2011"
        let calvin =
            serde_json::json!({"claims": {"P2031": [t("2011")], "P569": [t("1948")], "P570": [t("2011")]}});
        assert_eq!(active_years(&calvin, true), None);
        // A person with a start and a death year, no end: the death year ends it
        let died = serde_json::json!({"claims": {"P2031": [t("1962")], "P570": [t("2016")]}});
        assert_eq!(active_years(&died, true).as_deref(), Some("1962–2016"));
        // A living person: since
        let alive = serde_json::json!({"claims": {"P2031": [t("1998")]}});
        assert_eq!(active_years(&alive, true).as_deref(), Some("since 1998"));
        // No start: nothing, even with a death year
        let no_start = serde_json::json!({"claims": {"P570": [t("2016")]}});
        assert_eq!(active_years(&no_start, true), None);
        // A band: inception and dissolution
        let band = serde_json::json!({"claims": {"P571": [t("1985")], "P576": [t("1996")]}});
        assert_eq!(active_years(&band, false).as_deref(), Some("1985–1996"));
    }

    async fn check_get_json_oversized(stated: bool) {
        let base = crate::capped::test_http::serve(move |_| crate::capped::test_http::MockReply::Oversized {
            status: "200 OK",
            content_type: "application/json",
            stated_len: stated,
            prefix: br#"{"ok":true"#,
            suffix: b"}",
            total_len: crate::capped::SERVICE_JSON_MAX + 1,
        });
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        assert_eq!(get_json(&s, &format!("{base}/x")).await, None);
    }

    #[tokio::test]
    async fn get_json_stated_oversized_is_ignored() {
        check_get_json_oversized(true).await;
    }

    #[tokio::test]
    async fn get_json_unstated_oversized_is_ignored() {
        check_get_json_oversized(false).await;
    }

    #[tokio::test]
    async fn normal_and_status_errors_stay_the_same() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let mode = std::sync::Arc::new(AtomicUsize::new(0));
        let m = mode.clone();
        let base = crate::capped::test_http::serve(move |_| match m.load(Ordering::SeqCst) {
            0 => crate::capped::test_http::MockReply::Small("401 Unauthorized", "text/plain", Vec::new()),
            1 => crate::capped::test_http::MockReply::Small("404 Not Found", "text/plain", Vec::new()),
            2 => {
                crate::capped::test_http::MockReply::Small("429 Too Many Requests", "text/plain", Vec::new())
            }
            3 => crate::capped::test_http::MockReply::Small(
                "503 Service Unavailable",
                "text/plain",
                Vec::new(),
            ),
            _ => crate::capped::test_http::MockReply::Small(
                "200 OK",
                "application/json",
                br#"{"ok":true}"#.to_vec(),
            ),
        });
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        for step in [0, 1, 2, 3] {
            mode.store(step, Ordering::SeqCst);
            assert_eq!(
                get_json(&s, &format!("{base}/x")).await,
                None,
                "status step {step}"
            );
        }
        mode.store(4, Ordering::SeqCst);
        assert_eq!(
            get_json(&s, &format!("{base}/x")).await,
            Some(serde_json::json!({"ok": true}))
        );
    }
}
