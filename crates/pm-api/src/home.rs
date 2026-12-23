//! Home: one page for everything Pinakes knows about music (owner,
//! 2026-10-21; STEWARD-UX-HOME.md). Each section is one Pinakes call, cached
//! sixty seconds, answering items, or a one-line reason it is empty, or its
//! own error; the UI renders each as it arrives.

use crate::discover::{card_item, kind_of_card, service_access};
use crate::profiles::PersonCard;
use crate::state::NodeState;
use crate::types::*;
use crate::{ApiError, ApiResult};
use axum::extract::{Extension, Path, Query, State};
use axum::Json;
use pm_pubky::pinakes::SearchQuery;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const TTL: Duration = Duration::from_secs(60);
const LOCATION_KEY: &str = "home.location";
/// Concerts within this distance of the owner's city.
pub(crate) const CONCERT_RADIUS_M: u32 = 50_000;

/// A shared collection surfaced on Home or Discover.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct HomeCollection {
    pub user: String,
    pub id: String,
    pub link: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub items: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub covers: Vec<String>,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<PersonCard>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// A person with similar taste on Home or Discover, with why they match.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TastePerson {
    #[serde(flatten)]
    pub card: PersonCard,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    pub reason: String,
}

/// One Home section.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct HomeSection {
    pub section: String,
    #[serde(default)]
    pub items: Vec<DiscoverItem>,
    /// Shared collections in this section (`following`, `new-collections`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub collections: Vec<HomeCollection>,
    /// People in this section (`similar-people`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub people: Vec<TastePerson>,
    /// Tag labels with counts (the tags section, and co-tags on a tag page).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<(String, i64)>,
    /// Why it is empty, in one line.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    /// What it needs first: `pubky` (a sign-in) or `location` (a city).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needs: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// `GET /v1/discover/explore`: tags, shared collections, following activity, and people with
/// similar taste for Discover (Search before typing).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct DiscoverExplore {
    pub following: HomeSection,
    pub collections: HomeSection,
    pub tags: HomeSection,
    pub people: HomeSection,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct HomeQuery {
    /// `24h`, `7d`, `30d` for trending sections.
    #[serde(default)]
    pub window: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    /// Tag page: comma-separated labels, all must match.
    #[serde(default)]
    pub labels: Option<String>,
}

/// The owner's city for concerts.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct HomeLocation {
    pub label: String,
    pub lat: f64,
    pub lon: f64,
}

fn cache() -> &'static Mutex<HashMap<String, (Instant, HomeSection)>> {
    static C: OnceLock<Mutex<HashMap<String, (Instant, HomeSection)>>> = OnceLock::new();
    C.get_or_init(Default::default)
}

/// The Home sections, in page order (people and discovery right after your own music).
pub const SECTIONS: [&str; 11] = [
    "following",
    "new-collections",
    "tags",
    "similar-people",
    "trending-songs",
    "trending-albums",
    "trending-artists",
    "concerts",
    "podcasts",
    "yours",
    "new",
];

fn is_music(kind: &str) -> bool {
    matches!(kind, "track" | "album" | "artist" | "playlist")
}

/// The owner's key as Pinakes takes it for `author`/`viewer`: bare z-base-32,
/// without the `pubky` prefix the node's identity carries.
pub(crate) fn owner(s: &NodeState) -> Option<String> {
    s.sync
        .lock()
        .expect("sync lock")
        .as_ref()
        .map(|x| crate::sync::raw_key(x.z32()).to_string())
}

/// Which Home rows show, in which order (UX review #10). Kept on the node and copied to the
/// homeserver with the owner's other settings, so a new node gets the same Home.
pub const LAYOUT_KEY: &str = "home.layout";

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct HomeLayout {
    /// Row ids in page order; rows not listed come after, in their default order.
    #[serde(default)]
    pub order: Vec<String>,
    /// Row ids that don't show.
    #[serde(default)]
    pub hidden: Vec<String>,
}

/// `GET /v1/home/layout`: the node's layout, the default for everyone ("This node"). The layout
/// that applies to a person, theirs where they set one, is `home_layout` in `GET /v1/me/prefs`.
pub(crate) async fn get_layout(State(s): State<Arc<NodeState>>) -> ApiResult<HomeLayout> {
    Ok(Json(
        s.library
            .lock()
            .expect("library poisoned")
            .get_setting(LAYOUT_KEY)
            .ok()
            .flatten()
            .and_then(|v| serde_json::from_str(&v).ok())
            .unwrap_or_default(),
    ))
}

/// A Home layout is at most 40 row ids, each up to 40 of `a-z` and `-`.
pub(crate) fn check_layout(l: &HomeLayout) -> Result<(), ApiError> {
    let ok = |v: &Vec<String>| {
        v.len() <= 40
            && v.iter()
                .all(|x| x.len() <= 40 && x.bytes().all(|b| b.is_ascii_lowercase() || b == b'-'))
    };
    if !ok(&l.order) || !ok(&l.hidden) {
        return Err(ApiError::bad_request("a Home layout is a list of row ids"));
    }
    Ok(())
}

/// `PUT /v1/home/layout {order, hidden}`: the node's layout ("This node": the default for everyone
/// who hasn't set their own in `/v1/me/prefs`).
pub(crate) async fn set_layout(
    State(s): State<Arc<NodeState>>,
    Json(l): Json<HomeLayout>,
) -> ApiResult<HomeLayout> {
    check_layout(&l)?;
    s.library
        .lock()
        .expect("library poisoned")
        .set_setting(LAYOUT_KEY, &serde_json::to_string(&l).expect("layout serializes"))?;
    Ok(Json(l))
}

pub(crate) fn location(s: &NodeState) -> Option<HomeLocation> {
    s.library
        .lock()
        .expect("library poisoned")
        .get_setting(LOCATION_KEY)
        .ok()
        .flatten()
        .and_then(|j| serde_json::from_str(&j).ok())
}

/// Where a section is cached: per person asking, since what plays in full on its cards depends on
/// their own sign-ins.
pub(crate) fn section_key(name: &str, q: &HomeQuery) -> String {
    let who = crate::accounts::asking();
    format!("{name}|{:?}|{:?}|{:?}|{}", q.window, q.limit, q.labels, who.tag())
}

/// `GET /v1/home/tag` (shared with listeners so clicking any tag chip opens `/tag/<label>`).
pub(crate) async fn tag_section(
    State(s): State<Arc<NodeState>>,
    Query(q): Query<HomeQuery>,
) -> ApiResult<HomeSection> {
    section(State(s), Path("tag".into()), Query(q)).await
}

/// `GET /v1/home/{section}`.
pub(crate) async fn section(
    State(s): State<Arc<NodeState>>,
    Path(name): Path<String>,
    Query(q): Query<HomeQuery>,
) -> ApiResult<HomeSection> {
    if !SECTIONS.contains(&name.as_str()) && name != "tag" {
        return Err(ApiError::not_found(format!("no Home section {name}")));
    }
    let key = section_key(&name, &q);
    if let Some((at, c)) = cache().lock().expect("home cache").get(&key) {
        if at.elapsed() < TTL {
            return Ok(Json(c.clone()));
        }
    }
    let mut out = build(&s, &name, &q).await;
    out.section = name;
    // "Needs a contact / sign-in" is not kept: it changes the moment the owner acts
    if out.error.is_none() && out.needs.is_none() {
        cache()
            .lock()
            .expect("home cache")
            .insert(key, (Instant::now(), out.clone()));
    }
    Ok(Json(out))
}

fn note(n: &str) -> HomeSection {
    HomeSection {
        note: Some(n.into()),
        ..Default::default()
    }
}

async fn build(s: &Arc<NodeState>, name: &str, q: &HomeQuery) -> HomeSection {
    let Some(d) = s.discovery() else {
        return HomeSection {
            needs: Some("contact".into()),
            note: Some("Set the upstream contact in Settings to see what Pubky knows.".into()),
            ..Default::default()
        };
    };
    let limit = q.limit.unwrap_or(12).clamp(1, 60);
    let me = owner(s);
    if name == "following" {
        let posts = {
            let lib = s.library.lock().expect("library poisoned");
            crate::bookmarks::collect(&lib)
                .map(|b| b.posts)
                .unwrap_or_default()
        };
        return build_following(s, &d, me, posts, limit).await;
    }
    if name == "new-collections" {
        let posts = {
            let lib = s.library.lock().expect("library poisoned");
            crate::bookmarks::collect(&lib)
                .map(|b| b.posts)
                .unwrap_or_default()
        };
        return build_new_collections(s, &d, me, posts, limit).await;
    }
    if name == "similar-people" {
        let tags = {
            let lib = s.library.lock().expect("library poisoned");
            owner_taste_seeds(&lib)
        };
        return build_similar_people(s, &d, me, tags, limit).await;
    }
    let window = q.window.clone().unwrap_or_else(|| "7d".into());
    let trending = |t: &str| SearchQuery {
        limit: Some(limit),
        ..SearchQuery::trending(t, &window)
    };
    let (query, empty_line, music_only) = match name {
        "trending-songs" => (
            trending("MusicRecording"),
            "No songs were tagged in this window.",
            false,
        ),
        "trending-albums" => (
            trending("MusicAlbum"),
            "No albums were tagged in this window.",
            false,
        ),
        "trending-artists" => (
            trending("MusicGroup"),
            "No artists were tagged in this window.",
            false,
        ),
        "podcasts" => (
            trending("PodcastSeries"),
            "No podcasts were tagged in this window.",
            false,
        ),
        "tags" => (
            SearchQuery {
                type_: Some("MusicRecording".into()),
                facet: Some("tags".into()),
                limit: Some(1),
                ..Default::default()
            },
            "Nobody on Pubky has tagged music yet. Tag something to start exploring.",
            false,
        ),
        "yours" => {
            let Some(me) = me.clone() else {
                return HomeSection {
                    needs: Some("pubky".into()),
                    note: Some("Sign in with Pubky Ring to see what you tagged.".into()),
                    ..Default::default()
                };
            };
            (
                SearchQuery {
                    author: Some(me),
                    sort: Some("recent".into()),
                    limit: Some(limit * 3),
                    ..Default::default()
                },
                "You have not tagged music on Pubky yet.",
                true,
            )
        }
        "new" => (
            SearchQuery {
                sort: Some("recent".into()),
                limit: Some(limit * 3),
                ..Default::default()
            },
            "Nothing new on Pubky yet.",
            true,
        ),
        "concerts" => {
            let Some(loc) = location(s) else {
                return HomeSection {
                    needs: Some("location".into()),
                    note: Some("Set your city to see concerts near you.".into()),
                    ..Default::default()
                };
            };
            (
                SearchQuery {
                    type_: Some("MusicEvent".into()),
                    near: Some(format!("{:.4},{:.4}", loc.lat, loc.lon)),
                    radius: Some(CONCERT_RADIUS_M.to_string()),
                    from: Some("now".into()),
                    to: Some("now+30d".into()),
                    sort: Some("start".into()),
                    limit: Some(limit),
                    ..Default::default()
                },
                "No concerts near you in the next 30 days.",
                false,
            )
        }
        _ => {
            // A tag page: all labels must match; co-tags from the filtered set.
            let labels = q.labels.clone().unwrap_or_default();
            if labels.trim().is_empty() {
                return note("No tag given.");
            }
            (
                SearchQuery {
                    tags: Some(labels),
                    match_: Some("all".into()),
                    facet: Some("tags".into()),
                    collapse: Some("group".into()),
                    limit: Some(limit),
                    ..Default::default()
                },
                "Nothing carries all of these tags yet.",
                false,
            )
        }
    };
    let page = match d.pinakes().search(&query).await {
        Ok(p) => p,
        Err(e) => {
            return HomeSection {
                error: Some(e.to_string()),
                ..Default::default()
            }
        }
    };
    let tags: Vec<(String, i64)> = page
        .facets
        .as_ref()
        .map(|f| f.tags.iter().map(|t| (t.label.clone(), t.count)).collect())
        .unwrap_or_default();
    if name == "tags" {
        return HomeSection {
            note: tags.is_empty().then(|| empty_line.to_string()),
            tags: tags.into_iter().take(40).collect(),
            ..Default::default()
        };
    }
    let acc = service_access(s);
    let listed: Vec<(Option<String>, DiscoverItem)> = {
        let lib = s.library.lock().expect("library poisoned");
        page.items
            .iter()
            .filter(|c| c.is_ok())
            .filter(|c| !music_only || is_music(&kind_of_card(c)))
            .take(limit)
            .map(|c| {
                let id = c
                    .mbid
                    .clone()
                    .or_else(|| c.isrc.as_ref().map(|i| i.to_ascii_uppercase()));
                (id, card_item(&acc, &lib, c))
            })
            .collect()
    };
    let mut items = merge_same(listed);
    name_placeholders(s, &mut items).await;
    HomeSection {
        note: items.is_empty().then(|| empty_line.to_string()),
        items,
        tags: if name == "tag" { tags } else { Vec::new() },
        ..Default::default()
    }
}

/// `GET /v1/home/location`.
pub(crate) async fn get_location(State(s): State<Arc<NodeState>>) -> ApiResult<Option<HomeLocation>> {
    Ok(Json(location(&s)))
}

#[derive(Debug, Clone, Deserialize)]
pub struct SetLocation {
    /// A city, looked up once on OpenStreetMap (Nominatim).
    #[serde(default)]
    pub city: Option<String>,
    /// Or exact coordinates.
    #[serde(default)]
    pub lat: Option<f64>,
    #[serde(default)]
    pub lon: Option<f64>,
}

/// `PUT /v1/home/location {city}` (or `{lat, lon}`); `{}` clears it.
pub(crate) async fn set_location(
    State(s): State<Arc<NodeState>>,
    Json(body): Json<SetLocation>,
) -> ApiResult<Option<HomeLocation>> {
    let loc = match (
        body.lat,
        body.lon,
        body.city.as_deref().map(str::trim).filter(|c| !c.is_empty()),
    ) {
        (Some(lat), Some(lon), city) => Some(HomeLocation {
            label: city.unwrap_or("").to_string(),
            lat,
            lon,
        }),
        (_, _, Some(city)) => Some(geocode(&s, city).await?),
        _ => None,
    };
    {
        let lib = s.library.lock().expect("library poisoned");
        match &loc {
            Some(l) => lib.set_setting(LOCATION_KEY, &serde_json::to_string(l).expect("serializes"))?,
            None => {
                lib.delete_setting(LOCATION_KEY)?;
            }
        }
    }
    cache()
        .lock()
        .expect("home cache")
        .retain(|k, _| !k.starts_with("concerts|"));
    Ok(Json(loc))
}

/// A city to coordinates, once, through OpenStreetMap's Nominatim (its usage
/// policy: an identifying User-Agent, one request at a time).
async fn geocode(s: &NodeState, city: &str) -> Result<HomeLocation, ApiError> {
    let base = s.nominatim_base.read().expect("nominatim lock").clone();
    let resp = s
        .http_client()
        .get(format!("{base}/search"))
        .query(&[("q", city), ("format", "jsonv2"), ("limit", "1")])
        .header(reqwest::header::USER_AGENT, s.user_agent())
        .send()
        .await
        .map_err(|e| ApiError::new(axum::http::StatusCode::BAD_GATEWAY, format!("OpenStreetMap: {e}")))?;
    let v: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| ApiError::new(axum::http::StatusCode::BAD_GATEWAY, format!("OpenStreetMap: {e}")))?;
    let first = v
        .as_array()
        .and_then(|a| a.first())
        .ok_or_else(|| ApiError::bad_request(format!("OpenStreetMap does not know “{city}”")))?;
    let num = |k: &str| first[k].as_str().and_then(|x| x.parse::<f64>().ok());
    Ok(HomeLocation {
        label: first["name"].as_str().unwrap_or(city).to_string(),
        lat: num("lat").ok_or_else(|| ApiError::bad_request("no coordinates"))?,
        lon: num("lon").ok_or_else(|| ApiError::bad_request("no coordinates"))?,
    })
}

/// What Pinakes ships beyond search (related items): the names of its `/v1/info` limits,
/// kept on the node ten minutes. The "In collections" row needs no flag: every card counts
/// its collections.
async fn pinakes_limits(s: &NodeState) -> Vec<String> {
    if let Some((at, v)) = s.pinakes_caps.lock().expect("caps lock").as_ref() {
        if at.elapsed() < Duration::from_secs(600) {
            return v.clone();
        }
    }
    let Some(d) = s.discovery() else { return Vec::new() };
    let v = match d.pinakes().info_raw().await {
        Ok(info) => info
            .get("limits")
            .and_then(|l| l.as_object().map(|o| o.keys().cloned().collect()))
            .unwrap_or_default(),
        Err(_) => Vec::new(),
    };
    *s.pinakes_caps.lock().expect("caps lock") = Some((Instant::now(), v.clone()));
    v
}

/// Pinakes ships related items (`related*` among its limits).
pub(crate) async fn pinakes_has_related(s: &NodeState) -> bool {
    pinakes_limits(s).await.iter().any(|k| k.starts_with("related"))
}

/// A title as people compare songs: no "(Remastered 2011)", "- Live", "| Music Video".
pub(crate) fn clean_title(t: &str) -> String {
    let mut t = t.to_lowercase();
    if let Some((a, _)) = t.split_once(" | ") {
        t = a.to_string();
    }
    // Bracketed asides
    let mut out = String::new();
    let mut depth = 0;
    for ch in t.chars() {
        match ch {
            '(' | '[' => depth += 1,
            ')' | ']' if depth > 0 => depth -= 1,
            _ if depth == 0 => out.push(ch),
            _ => {}
        }
    }
    let words = [
        "remaster", "live", "version", "edit", "mix", "mono", "stereo", "video", "official", "single",
        "radio", "demo",
    ];
    if let Some((a, b)) = out.split_once(" - ") {
        if words.iter().any(|w| b.contains(w)) {
            out = a.to_string();
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The same song listed more than once (in two Pinakes groups, as a remaster, with and without
/// its artist) shows once, with the others counted in `versions` (owner's Discover finding).
/// Same MusicBrainz id or ISRC, else the same cleaned title and artist; a listing without an
/// artist joins the one with the same title that has one.
pub(crate) fn merge_same(listed: Vec<(Option<String>, DiscoverItem)>) -> Vec<DiscoverItem> {
    let mut out: Vec<(Option<String>, String, Option<String>, DiscoverItem)> = Vec::new();
    for (id, it) in listed {
        let title = it.title.as_deref().map(clean_title).unwrap_or_default();
        let artist = it
            .artist
            .as_deref()
            .map(|a| a.to_lowercase().trim().to_string())
            .filter(|a| !a.is_empty());
        let same = out.iter().position(|(oid, ot, oa, _)| {
            (id.is_some() && *oid == id)
                || (!title.is_empty()
                    && *ot == title
                    && match (&artist, oa) {
                        (Some(a), Some(b)) => a == b,
                        _ => true,
                    })
        });
        match same {
            Some(k) => {
                let kept = &mut out[k];
                kept.3.versions += 1 + it.versions;
                // Show the plain title ("Bohemian Rhapsody", not "… - Remastered 2011")
                let plain = |t: &Option<String>| {
                    t.as_deref().is_some_and(|t| {
                        t.to_lowercase().split_whitespace().collect::<Vec<_>>().join(" ") == clean_title(t)
                    })
                };
                if !plain(&kept.3.title) && plain(&it.title) {
                    kept.3.title = it.title.clone();
                }
                if kept.2.is_none() && artist.is_some() {
                    kept.2 = artist;
                    kept.3.artist = it.artist.clone();
                }
                if kept.3.image.is_none() {
                    kept.3.image = it.image.clone();
                }
                if kept.0.is_none() {
                    kept.0 = id;
                }
            }
            None => out.push((id, title, artist, it)),
        }
    }
    out.into_iter().map(|(_, _, _, it)| it).collect()
}

/// Listings Pinakes names only by a placeholder ("ISRC NLS161600475", or nothing): MusicBrainz
/// names them (a few per section; the answers are cached).
async fn name_placeholders(s: &Arc<NodeState>, items: &mut [DiscoverItem]) {
    let mut asked = 0;
    for it in items.iter_mut() {
        let placeholder = it
            .title
            .as_deref()
            .is_none_or(|t| t.starts_with("ISRC ") && t.len() == 17);
        if !placeholder || asked >= 5 {
            continue;
        }
        let page = it.page.clone().unwrap_or_else(|| it.uri.clone());
        let recording = match page.strip_prefix("https://musicbrainz.org/isrc/") {
            Some(isrc) => {
                asked += 1;
                crate::discover::mb_recording_for_isrc(s, isrc.trim_end_matches('/')).await
            }
            None if page.starts_with("https://musicbrainz.org/recording/") => {
                asked += 1;
                crate::discover::mb_recording(s, &page).await
            }
            // Another link of the same song that plays here can name it (a TIDAL track)
            None => {
                if let Some(url) = it.plays_from.as_ref().and_then(|p| p.url.clone()) {
                    asked += 1;
                    if let Some(named) = crate::discover::describe_from_provider(s, &url).await {
                        it.title = named.title;
                        it.artist = it.artist.take().or(named.artist);
                        it.image = it.image.take().or(named.image);
                    }
                }
                continue;
            }
        };
        if let Some(m) = recording {
            it.title = Some(m.title);
            if it.artist.is_none() {
                it.artist = Some(m.artist).filter(|a| !a.is_empty());
            }
            continue;
        }
        // MusicBrainz does not know the ISRC: Deezer's public catalogue may, and its track names itself
        if let Some(isrc) = page.strip_prefix("https://musicbrainz.org/isrc/") {
            let link = crate::deezer::isrc_versions(s, isrc.trim_end_matches('/'))
                .await
                .ok()
                .and_then(|v| v.into_iter().next());
            if let Some(named) = match link {
                Some(v) => crate::discover::describe_from_provider(s, &v.url).await,
                None => None,
            } {
                it.title = named.title;
                it.artist = it.artist.take().or(named.artist);
                it.image = it.image.take().or(named.image);
                continue;
            }
        }
        if it.title.as_deref().is_some_and(|t| t.starts_with("ISRC ")) {
            it.title = None;
        }
    }
}

#[derive(Debug, Default, Clone)]
struct TasteSeeds {
    tags: Vec<String>,
    /// `(uri, readable_label)`
    uris: Vec<(String, String)>,
}

fn owner_taste_seeds(lib: &pm_library::Library) -> Vec<(String, String)> {
    lib.list_tags(None)
        .unwrap_or_default()
        .into_iter()
        .map(|r| (r.uri, r.label))
        .collect()
}

fn build_seeds_from_pairs(s: &NodeState, entries: &[(String, String)]) -> TasteSeeds {
    let mut tag_counts: HashMap<String, usize> = HashMap::new();
    let mut uris: Vec<(String, String)> = Vec::new();
    let mut seen_uris: HashSet<String> = HashSet::new();
    let lib = s.library.lock().expect("library poisoned");
    for (uri, label) in entries {
        *tag_counts.entry(label.clone()).or_insert(0) += 1;
        if seen_uris.insert(uri.clone()) {
            let name = pm_model::MusicUri::parse(uri)
                .ok()
                .and_then(|m| {
                    lib.tracks_by_canonical(&m)
                        .ok()
                        .and_then(|v| v.into_iter().next())
                })
                .map(|t| t.title)
                .unwrap_or_else(|| uri.clone());
            uris.push((uri.clone(), name));
        }
    }
    let mut tags: Vec<(String, usize)> = tag_counts.into_iter().collect();
    tags.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    TasteSeeds {
        tags: tags.into_iter().take(6).map(|(l, _)| l).collect(),
        uris: uris.into_iter().take(8).collect(),
    }
}

async fn nexus_views_for_uris(
    d: &pm_pubky::Discovery,
    uris: &[String],
) -> HashMap<String, pm_pubky::nexus::ResourceView> {
    use futures_util::StreamExt;
    let nexus = d.nexus().clone();
    let results: Vec<(String, Option<pm_pubky::nexus::ResourceView>)> =
        futures_util::stream::iter(uris.iter().cloned().map(|uri| {
            let nexus = nexus.clone();
            async move {
                let v = tokio::time::timeout(Duration::from_millis(1500), nexus.resource_by_uri(&uri))
                    .await
                    .ok()
                    .and_then(Result::ok);
                (uri, v)
            }
        }))
        .buffer_unordered(4)
        .collect()
        .await;
    results
        .into_iter()
        .filter_map(|(u, v)| v.map(|rv| (u, rv)))
        .collect()
}

async fn hydrate_following_reasons(
    s: &NodeState,
    d: &pm_pubky::Discovery,
    viewer: &str,
    items: &mut [DiscoverItem],
) {
    let target_uris: Vec<String> = items
        .iter()
        .take(12)
        .map(|it| it.page.clone().unwrap_or_else(|| it.uri.clone()))
        .collect();
    if target_uris.is_empty() {
        return;
    }
    let views = nexus_views_for_uris(d, &target_uris).await;
    let mut candidate_ids: Vec<String> = Vec::new();
    let mut seen_ids: HashSet<String> = HashSet::new();
    for rv in views.values() {
        for tag in &rv.tags {
            for who in &tag.taggers {
                if who != viewer && crate::profiles::valid_id(who) && seen_ids.insert(who.clone()) {
                    candidate_ids.push(who.clone());
                }
            }
        }
    }
    candidate_ids.truncate(100);
    if candidate_ids.is_empty() {
        return;
    }
    let cards = crate::profiles::cards_for_viewer(s, &candidate_ids, Some(viewer)).await;
    let followed: HashSet<String> = cards
        .iter()
        .filter(|(_, c)| c.following)
        .map(|(id, _)| id.clone())
        .collect();
    if followed.is_empty() {
        return;
    }
    for it in items.iter_mut().take(12) {
        let key = it.page.as_deref().unwrap_or(&it.uri);
        let Some(rv) = views.get(key) else {
            continue;
        };
        let mut chosen: Option<(String, PersonCard)> = None;
        for tag in &rv.tags {
            if let Some(who) = tag.taggers.iter().find(|k| followed.contains(*k)) {
                let card = cards.get(who).cloned().unwrap_or_else(|| PersonCard {
                    id: who.clone(),
                    name: crate::profiles::short(who),
                    avatar: None,
                    you: false,
                    following: true,
                    known: false,
                });
                chosen = Some((tag.label.clone(), card));
                break;
            }
        }
        if let Some((label, card)) = chosen {
            it.reason = Some(format!("tagged #{label} by {}", card.name));
            it.actor = Some(card);
        }
    }
}

async fn to_home_collections(
    s: &Arc<NodeState>,
    pairs: Vec<(String, String)>,
    limit: usize,
    viewer: Option<&str>,
) -> Vec<HomeCollection> {
    if pairs.is_empty() {
        return Vec::new();
    }
    let cols = crate::shared::fetch_post_collections(s, pairs).await;
    let live: Vec<_> = cols.into_iter().filter(|c| !c.gone && c.note.is_none()).collect();
    if live.is_empty() {
        return Vec::new();
    }
    let owners: Vec<String> = live.iter().map(|c| c.user.clone()).collect();
    let cards = crate::profiles::cards_for_viewer(s, &owners, viewer).await;
    let mut out: Vec<HomeCollection> = live
        .into_iter()
        .map(|c| {
            let owner = cards.get(&c.user).cloned();
            let by = owner
                .as_ref()
                .map(|o| o.name.clone())
                .unwrap_or_else(|| crate::profiles::short(&c.user));
            HomeCollection {
                user: c.user,
                id: c.id,
                link: c.link,
                name: c.name,
                description: c.description,
                items: c.items,
                covers: c.covers,
                updated_at: c.updated_at,
                owner,
                reason: Some(format!("shared by {by}")),
            }
        })
        .collect();
    out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| a.name.cmp(&b.name)));
    out.truncate(limit);
    out
}

async fn playlist_pairs_from_pinakes(d: &pm_pubky::Discovery, query: &SearchQuery) -> Vec<(String, String)> {
    let Ok(page) = d.pinakes().search(query).await else {
        return Vec::new();
    };
    page.items
        .into_iter()
        .filter(|c| c.is_ok())
        .filter_map(|c| crate::shared::parse_social_post(&c.uri))
        .collect()
}

async fn build_following(
    s: &Arc<NodeState>,
    d: &Arc<pm_pubky::Discovery>,
    me: Option<String>,
    posts: Vec<String>,
    limit: usize,
) -> HomeSection {
    let Some(me) = me else {
        return HomeSection {
            section: "following".into(),
            needs: Some("pubky".into()),
            note: Some("Sign in with Pubky Ring to see what people you follow tag and share.".into()),
            ..Default::default()
        };
    };
    let q_items = SearchQuery {
        reach: Some("following".into()),
        viewer: Some(me.clone()),
        sort: Some("recent".into()),
        limit: Some(limit * 3),
        ..Default::default()
    };
    let q_cols = SearchQuery {
        type_: Some("MusicPlaylist".into()),
        reach: Some("following".into()),
        viewer: Some(me.clone()),
        sort: Some("recent".into()),
        limit: Some(limit * 2),
        ..Default::default()
    };
    let (res_items, pin_cols) = tokio::join!(
        d.pinakes().search(&q_items),
        playlist_pairs_from_pinakes(d, &q_cols)
    );
    let page = match res_items {
        Ok(p) => p,
        Err(e) => {
            return HomeSection {
                section: "following".into(),
                error: Some(e.to_string()),
                ..Default::default()
            };
        }
    };
    let acc = service_access(s);
    let listed: Vec<(Option<String>, DiscoverItem)> = {
        let lib = s.library.lock().expect("library poisoned");
        page.items
            .iter()
            .filter(|c| c.is_ok())
            .filter(|c| {
                let kind = kind_of_card(c);
                is_music(&kind) && kind != "playlist"
            })
            .take(limit)
            .map(|c| {
                let id = c
                    .mbid
                    .clone()
                    .or_else(|| c.isrc.as_ref().map(|i| i.to_ascii_uppercase()));
                (id, card_item(&acc, &lib, c))
            })
            .collect()
    };
    let mut items = merge_same(listed);
    name_placeholders(s, &mut items).await;
    hydrate_following_reasons(s, d, &me, &mut items).await;

    let mut pairs: Vec<(String, String)> = pin_cols;
    for raw in posts {
        if let Some(p) = crate::shared::parse_social_post(&raw) {
            if p.0 != me && !pairs.contains(&p) {
                pairs.push(p);
            }
        }
    }
    let collections = to_home_collections(s, pairs, limit, Some(&me)).await;
    HomeSection {
        section: "following".into(),
        note: (items.is_empty() && collections.is_empty()).then(|| {
            "Follow people on Pubky or tag something so their picks and collections appear here.".to_string()
        }),
        items,
        collections,
        ..Default::default()
    }
}

async fn build_new_collections(
    s: &Arc<NodeState>,
    d: &Arc<pm_pubky::Discovery>,
    me: Option<String>,
    posts: Vec<String>,
    limit: usize,
) -> HomeSection {
    let q = SearchQuery {
        type_: Some("MusicPlaylist".into()),
        sort: Some("recent".into()),
        limit: Some(limit * 3),
        ..Default::default()
    };
    let mut pairs = playlist_pairs_from_pinakes(d, &q).await;
    for raw in posts {
        if let Some(p) = crate::shared::parse_social_post(&raw) {
            if me.as_deref() != Some(p.0.as_str()) && !pairs.contains(&p) {
                pairs.push(p);
            }
        }
    }
    let collections = to_home_collections(s, pairs, limit, me.as_deref()).await;
    HomeSection {
        section: "new-collections".into(),
        note: collections.is_empty().then(|| {
            "No public collections on Pubky yet. Share a collection or follow people on Pubky.".to_string()
        }),
        collections,
        ..Default::default()
    }
}

async fn build_similar_people(
    s: &Arc<NodeState>,
    d: &Arc<pm_pubky::Discovery>,
    me: Option<String>,
    tag_pairs: Vec<(String, String)>,
    limit: usize,
) -> HomeSection {
    let seeds = build_seeds_from_pairs(s, &tag_pairs);
    if me.is_none() && seeds.tags.is_empty() {
        return HomeSection {
            section: "similar-people".into(),
            needs: Some("pubky".into()),
            note: Some(
                "Sign in with Pubky Ring and tag a few songs to find people with similar taste.".into(),
            ),
            ..Default::default()
        };
    }
    if seeds.tags.is_empty() && seeds.uris.is_empty() {
        return HomeSection {
            section: "similar-people".into(),
            note: Some(
                "Tag a few songs or follow people on Pubky so people with similar taste appear here.".into(),
            ),
            ..Default::default()
        };
    }

    let seed_tag_set: HashSet<String> = seeds.tags.iter().cloned().collect();
    let seed_uris: Vec<String> = seeds.uris.iter().map(|(u, _)| u.clone()).collect();
    let mut uri_names: HashMap<String, String> = seeds.uris.into_iter().collect();

    let tag_query = SearchQuery {
        tags: Some(seeds.tags.iter().take(3).cloned().collect::<Vec<_>>().join(",")),
        sort: Some("recent".into()),
        limit: Some(10),
        ..Default::default()
    };
    let (direct_views, pin_res) = tokio::join!(
        nexus_views_for_uris(d, &seed_uris),
        d.pinakes().search(&tag_query)
    );
    let mut extra_uris: Vec<String> = Vec::new();
    if let Ok(page) = pin_res {
        for c in page.items.into_iter().filter(|c| c.is_ok()).take(6) {
            if !direct_views.contains_key(&c.uri) {
                if let Some(n) = c.name {
                    uri_names.entry(c.uri.clone()).or_insert(n);
                }
                extra_uris.push(c.uri);
            }
        }
    }
    let extra_views = nexus_views_for_uris(d, &extra_uris).await;

    #[derive(Default)]
    struct Overlap {
        tags: Vec<String>,
        items: Vec<String>,
    }
    let mut by_person: HashMap<String, Overlap> = HashMap::new();
    let seed_uri_set: HashSet<&str> = seed_uris.iter().map(String::as_str).collect();
    for (uri, rv) in direct_views.into_iter().chain(extra_views) {
        let same_item = seed_uri_set.contains(uri.as_str());
        let item_label = uri_names.get(&uri).cloned().unwrap_or(uri);
        for tag in rv.tags {
            let shared_tag = seed_tag_set.contains(&tag.label);
            if !same_item && !shared_tag {
                continue;
            }
            for who in tag.taggers {
                if me.as_deref() == Some(who.as_str()) || !crate::profiles::valid_id(&who) {
                    continue;
                }
                let ent = by_person.entry(who).or_default();
                if shared_tag && !ent.tags.contains(&tag.label) {
                    ent.tags.push(tag.label.clone());
                }
                if same_item && !ent.items.contains(&item_label) {
                    ent.items.push(item_label.clone());
                }
            }
        }
    }

    let mut ranked: Vec<(String, Overlap, usize)> = by_person
        .into_iter()
        .map(|(k, o)| {
            let score = o.tags.len() * 3 + o.items.len();
            (k, o, score)
        })
        .collect();
    ranked.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| a.0.cmp(&b.0)));
    ranked.truncate(limit);

    let ids: Vec<String> = ranked.iter().map(|(id, _, _)| id.clone()).collect();
    let cards = crate::profiles::cards_for_viewer(s, &ids, me.as_deref()).await;
    let people: Vec<TastePerson> = ranked
        .into_iter()
        .map(|(id, o, _)| {
            let card = cards.get(&id).cloned().unwrap_or_else(|| PersonCard {
                id: id.clone(),
                name: crate::profiles::short(&id),
                avatar: None,
                you: false,
                following: false,
                known: false,
            });
            let reason = if !o.tags.is_empty() {
                let list: Vec<String> = o.tags.iter().take(2).map(|t| format!("#{t}")).collect();
                format!("Tagged {} too", list.join(" and "))
            } else if let Some(title) = o.items.first() {
                format!("Also tagged {title}")
            } else {
                "Similar taste on Pubky".into()
            };
            TastePerson {
                card,
                tags: o.tags,
                reason,
            }
        })
        .collect();

    HomeSection {
        section: "similar-people".into(),
        note: people.is_empty().then(|| {
            "Nobody else on Pubky shares your tags yet. Tag a few more songs or follow people.".to_string()
        }),
        people,
        ..Default::default()
    }
}

/// `GET /v1/discover/explore`: tags, new collections, activity from people you follow, and people
/// with similar taste for Discover / empty Search (accessible to listeners with their own data).
pub(crate) async fn explore(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<crate::accounts::Caller>,
) -> ApiResult<DiscoverExplore> {
    let Some(d) = s.discovery() else {
        let sec = |name: &str| HomeSection {
            section: name.into(),
            needs: Some("contact".into()),
            note: Some("Set the upstream contact in Settings to see what Pubky knows.".into()),
            ..Default::default()
        };
        return Ok(Json(DiscoverExplore {
            following: sec("following"),
            collections: sec("new-collections"),
            tags: sec("tags"),
            people: sec("similar-people"),
        }));
    };

    let (me, tag_pairs, posts) = if caller.role == crate::accounts::Role::Listener {
        let k = caller.key.clone();
        let tag_pairs = k
            .as_deref()
            .map(|k| {
                crate::personal_tags::cached_entries(&s, k)
                    .into_iter()
                    .map(|t| (t.uri, t.label))
                    .collect()
            })
            .unwrap_or_default();
        let posts = match k.as_deref() {
            Some(k) => crate::personal::bookmark_uris(&s, k)
                .await
                .map(|(u, _)| u)
                .unwrap_or_default(),
            None => Vec::new(),
        };
        (k, tag_pairs, posts)
    } else {
        let lib = s.library.lock().expect("library poisoned");
        let tag_pairs = owner_taste_seeds(&lib);
        let posts = crate::bookmarks::collect(&lib)
            .map(|b| b.posts)
            .unwrap_or_default();
        drop(lib);
        (owner(&s), tag_pairs, posts)
    };

    let q_tags = HomeQuery {
        limit: Some(24),
        ..Default::default()
    };
    let (mut following, mut collections, mut tags, mut people) = tokio::join!(
        build_following(&s, &d, me.clone(), posts.clone(), 8),
        build_new_collections(&s, &d, me.clone(), posts, 8),
        build(&s, "tags", &q_tags),
        build_similar_people(&s, &d, me, tag_pairs, 8),
    );
    following.section = "following".into();
    collections.section = "new-collections".into();
    tags.section = "tags".into();
    people.section = "similar-people".into();
    Ok(Json(DiscoverExplore {
        following,
        collections,
        tags,
        people,
    }))
}

#[cfg(test)]
mod merge_tests {
    use super::*;

    fn item(title: Option<&str>, artist: Option<&str>) -> DiscoverItem {
        DiscoverItem {
            uri: format!("https://x/{}", title.unwrap_or("")),
            title: title.map(Into::into),
            artist: artist.map(Into::into),
            description: None,
            image: None,
            taggers: None,
            in_library: None,
            kind: "track".into(),
            site: None,
            pinakes_id: None,
            group_size: None,
            group_id: None,
            playable: None,
            also_on: Vec::new(),
            page: None,
            plays_from: None,
            connect: Vec::new(),
            versions: 0,
            reason: None,
            actor: None,
        }
    }

    #[test]
    fn the_same_song_shows_once() {
        assert_eq!(
            clean_title("Bohemian Rhapsody - Remastered 2011"),
            "bohemian rhapsody"
        );
        assert_eq!(
            clean_title("Cut To The Feeling - Carly Rae Jepsen | Music Video"),
            "cut to the feeling - carly rae jepsen"
        );
        assert_eq!(clean_title("Get Lucky (feat. Pharrell Williams)"), "get lucky");
        assert_eq!(
            clean_title("Love - Hate"),
            "love - hate",
            "a dash that is part of the title stays"
        );
        let merged = merge_same(vec![
            (None, item(Some("Bohemian Rhapsody - Remastered 2011"), None)),
            (
                Some("b1a9".into()),
                item(Some("Bohemian Rhapsody"), Some("Queen")),
            ),
            (None, item(Some("Bohemian Rhapsody"), Some("Queen"))),
            (
                Some("b1a9".into()),
                item(Some("Bohemian Rhapsody (Live Aid)"), Some("Queen")),
            ),
            (None, item(Some("Bohemian Rhapsody"), Some("Panic! At The Disco"))),
            (None, item(Some("Das Boot"), Some("Sefa"))),
            (None, item(Some("Das Boot"), Some("Sefa"))),
        ]);
        let shown: Vec<(Option<&str>, Option<&str>, u32)> = merged
            .iter()
            .map(|i| (i.title.as_deref(), i.artist.as_deref(), i.versions))
            .collect();
        assert_eq!(
            shown,
            vec![
                (Some("Bohemian Rhapsody"), Some("Queen"), 3),
                (Some("Bohemian Rhapsody"), Some("Panic! At The Disco"), 0),
                (Some("Das Boot"), Some("Sefa"), 1),
            ]
        );
    }
}

#[cfg(test)]
mod social_tests {
    use super::*;
    use axum::routing::{get, post};
    use axum::Router;

    #[tokio::test]
    async fn following_and_similar_people_attribute_reasons_and_skip_file_genres() {
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const ANA: &str = "bgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const BEN: &str = "ngjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const SONG_URI: &str = "https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69";

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mock = Router::new()
            .route(
                "/v1/search",
                get(|Query(q): Query<HashMap<String, String>>| async move {
                    if q.get("type").map(String::as_str) == Some("MusicPlaylist") {
                        return Json(serde_json::json!({"items":[]}));
                    }
                    if q.get("reach").map(String::as_str) == Some("following")
                        || q.get("tags").map(String::as_str) == Some("dub")
                    {
                        return Json(serde_json::json!({
                            "items": [{
                                "id": "c1",
                                "uri": SONG_URI,
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "King Tubby Meets Rockers Uptown",
                                "artist": "Augustus Pablo"
                            }]
                        }));
                    }
                    Json(serde_json::json!({"items":[]}))
                }),
            )
            .route(
                "/nexus/v0/resource/by-uri",
                get(|| async {
                    Json(serde_json::json!({
                        "resource": {"id": "r1", "uri": SONG_URI},
                        "tags": [{"label": "dub", "taggers": [ME, ANA, BEN], "taggers_count": 3}]
                    }))
                }),
            )
            .route(
                "/nexus/v0/stream/users/by_ids",
                post(|Json(b): Json<serde_json::Value>| async move {
                    let ids: Vec<String> = serde_json::from_value(b["user_ids"].clone()).unwrap();
                    let list: Vec<_> = ids
                        .into_iter()
                        .filter_map(|id| match id.as_str() {
                            ANA => Some(serde_json::json!({
                                "details": {"id": ANA, "name": "Ana", "links": []},
                                "relationship": {"following": true, "followed_by": false}
                            })),
                            BEN => Some(serde_json::json!({
                                "details": {"id": BEN, "name": "Ben", "links": []},
                                "relationship": {"following": false, "followed_by": false}
                            })),
                            _ => None,
                        })
                        .collect();
                    Json(list)
                }),
            );
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let pubky = pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s = crate::tests::state_with(dir.path(), None, pubky).await;
        s.set_contact("test@example.org").unwrap();
        {
            let lib = s.library.lock().unwrap();
            let tr = pm_model::Track {
                id: None,
                title: "Genre Track".into(),
                artists: vec![],
                album: None,
                track_no: None,
                disc_no: None,
                duration_ms: None,
                file: pm_model::AudioFile {
                    path: dir.path().join("genre.flac"),
                    size_bytes: 1,
                    mtime_unix: 0,
                    container: "flac".into(),
                    format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                    duration_ms: None,
                },
                recording_mbid: None,
                isrc: None,
                acoustid: None,
                canonical: None,
                replaygain_track_gain_db: None,
                replaygain_album_gain_db: None,
                genres: vec!["Krautrock".into()],
            };
            lib.upsert_track(&tr).unwrap();
            assert!(
                owner_taste_seeds(&lib).is_empty(),
                "file genres must never become taste seeds (D3)"
            );
            lib.add_tag("0035WKVKQDHSM", SONG_URI, "dub", 1).unwrap();
        }

        let d = s.discovery().unwrap();
        let fol = build_following(&s, &d, Some(ME.into()), Vec::new(), 12).await;
        assert_eq!(fol.items.len(), 1);
        assert_eq!(fol.items[0].reason.as_deref(), Some("tagged #dub by Ana"));
        assert_eq!(fol.items[0].actor.as_ref().map(|a| a.name.as_str()), Some("Ana"));

        let seeds = {
            let lib = s.library.lock().unwrap();
            owner_taste_seeds(&lib)
        };
        let sim = build_similar_people(&s, &d, Some(ME.into()), seeds, 12).await;
        assert!(!sim.people.is_empty(), "{sim:?}");
        assert!(sim
            .people
            .iter()
            .any(|p| p.card.name == "Ben" && p.reason == "Tagged #dub too"));
        assert!(
            !sim.people.iter().any(|p| p.card.id == ME),
            "never recommends self"
        );

        // Thin data (D3): empty following gives a one-line follow/tag prompt
        let empty = build_following(&s, &d, None, Vec::new(), 12).await;
        assert_eq!(empty.needs.as_deref(), Some("pubky"));
        assert!(empty.note.as_deref().is_some_and(|n| !n.is_empty()));
    }
}
