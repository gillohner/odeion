//! Home: one page for everything Pinakes knows about music (owner,
//! 2026-10-21; STEWARD-UX-HOME.md), and the collections with music that Nexus
//! lists. Each section is cached sixty seconds and answers items, or a one-line
//! reason it is empty, or its own error; the UI renders each as it arrives.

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
    /// True when one sub-lookup failed on an otherwise non-empty section (never cached for 60 s).
    #[serde(default, skip_serializing_if = "is_false")]
    pub partial: bool,
    /// `true` while link ISRCs or MusicBrainz recordings are still being resolved asynchronously.
    #[serde(default, skip_serializing_if = "is_false")]
    pub identity_pending: bool,
}

fn is_false(b: &bool) -> bool {
    !*b
}

/// `GET /v1/discover/explore`: tags, shared collections, following activity, and people with
/// similar taste for Discover before typing.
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
    /// Include Pinakes suggested tags (`true` by default).
    #[serde(default)]
    pub suggested: Option<bool>,
}

/// The owner's city for concerts.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct HomeLocation {
    pub label: String,
    pub lat: f64,
    pub lon: f64,
}

#[derive(Default)]
struct CacheState {
    gen_no: u64,
    buckets: HashMap<(String, String), u64>,
    sections: HashMap<String, (Instant, HomeSection)>,
}

fn cache() -> &'static Mutex<CacheState> {
    static C: OnceLock<Mutex<CacheState>> = OnceLock::new();
    C.get_or_init(Default::default)
}

fn caller_bucket_id(s: &NodeState, caller: &crate::accounts::Caller) -> String {
    match caller.role {
        crate::accounts::Role::Listener => caller
            .key
            .as_deref()
            .map(|k| format!("l:{}", crate::sync::raw_key(k)))
            .unwrap_or_else(|| "l:".into()),
        crate::accounts::Role::Owner => format!("o:{}", owner(s).unwrap_or_default()),
        crate::accounts::Role::App => "app".into(),
        crate::accounts::Role::Guest => "guest".into(),
    }
}

fn caller_key_tag(s: &NodeState, caller: &crate::accounts::Caller, who: &crate::accounts::Who) -> String {
    match (caller.role, caller.key.as_deref(), who) {
        (crate::accounts::Role::Owner, _, _) => format!("o:{}", owner(s).unwrap_or_default()),
        (crate::accounts::Role::Listener, Some(k), crate::accounts::Who::ListenerOnNode(_)) => {
            format!("ln:{}", crate::sync::raw_key(k))
        }
        (crate::accounts::Role::Listener, Some(k), _) => format!("l:{}", crate::sync::raw_key(k)),
        _ => who.tag(),
    }
}

pub(crate) fn caller_tag_for(
    s: &NodeState,
    caller: &crate::accounts::Caller,
    who: &crate::accounts::Who,
) -> String {
    caller_key_tag(s, caller, who)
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
        .or_else(|| s.test_owner_z32())
}

/// Which Home/Discover rows show, in which order (UX review #10). Kept on the node and copied to
/// the homeserver with the owner's other settings, so a new node gets the same layout.
pub const LAYOUT_KEY: &str = "home.layout";
pub const DISCOVER_LAYOUT_KEY: &str = "discover.layout";

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct HomeLayout {
    /// Row ids in page order; rows not listed come after, in their default order.
    #[serde(default)]
    pub order: Vec<String>,
    /// Row ids that don't show.
    #[serde(default)]
    pub hidden: Vec<String>,
}

pub(crate) fn read_layout(s: &NodeState, key: &str) -> HomeLayout {
    s.library
        .lock()
        .expect("library poisoned")
        .get_setting(key)
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_str(&v).ok())
        .unwrap_or_default()
}

fn write_layout(s: &NodeState, key: &str, l: HomeLayout) -> ApiResult<HomeLayout> {
    check_layout(&l)?;
    s.library
        .lock()
        .expect("library poisoned")
        .set_setting(key, &serde_json::to_string(&l).expect("layout serializes"))?;
    Ok(Json(l))
}

/// `GET /v1/home/layout`: the node's Home layout, the default for everyone ("This node"). The
/// layout that applies to a person, theirs where they set one, is `home_layout` in `GET /v1/me/prefs`.
pub(crate) async fn get_layout(State(s): State<Arc<NodeState>>) -> ApiResult<HomeLayout> {
    Ok(Json(read_layout(&s, LAYOUT_KEY)))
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

/// `PUT /v1/home/layout {order, hidden}`: the node's Home layout ("This node": the default for
/// everyone who hasn't set their own in `/v1/me/prefs`).
pub(crate) async fn set_layout(
    State(s): State<Arc<NodeState>>,
    Json(l): Json<HomeLayout>,
) -> ApiResult<HomeLayout> {
    write_layout(&s, LAYOUT_KEY, l)
}

/// `GET /v1/discover/layout`: the node's Discover layout, the default for everyone ("This node").
pub(crate) async fn get_discover_layout(State(s): State<Arc<NodeState>>) -> ApiResult<HomeLayout> {
    Ok(Json(read_layout(&s, DISCOVER_LAYOUT_KEY)))
}

/// `PUT /v1/discover/layout {order, hidden}`: the node's Discover layout ("This node").
pub(crate) async fn set_discover_layout(
    State(s): State<Arc<NodeState>>,
    Json(l): Json<HomeLayout>,
) -> ApiResult<HomeLayout> {
    write_layout(&s, DISCOVER_LAYOUT_KEY, l)
}

fn location_key(caller: &crate::accounts::Caller) -> String {
    match (caller.role, caller.key.as_deref()) {
        (crate::accounts::Role::Listener, Some(k)) => {
            format!(
                "{}{}.home.location",
                crate::accounts::PERSON_PREFIX,
                crate::sync::raw_key(k)
            )
        }
        _ => LOCATION_KEY.to_string(),
    }
}

pub(crate) fn location_for(s: &NodeState, caller: &crate::accounts::Caller) -> Option<HomeLocation> {
    s.library
        .lock()
        .expect("library poisoned")
        .get_setting(&location_key(caller))
        .ok()
        .flatten()
        .and_then(|j| serde_json::from_str(&j).ok())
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

/// How many sections are kept, and how long the list of tags one is asked for may be.
const MAX_KEPT: usize = 500;
const MAX_LABELS: usize = 1000;

/// Drop cached Home/Explore sections whose key starts with any of `prefixes` and matches the
/// caller's bucket (`None` = owner, `Some(k)` = listener `k`).
pub(crate) fn invalidate_caller(s: &NodeState, listener_key: Option<&str>, sections: &[&str]) {
    let bucket_id = match listener_key {
        Some(k) => format!("l:{}", crate::sync::raw_key(k)),
        None => format!("o:{}", owner(s).unwrap_or_default()),
    };
    invalidate_bucket(&bucket_id, listener_key.map(crate::sync::raw_key), sections);
}

/// Drop cached Home/Explore sections for owner `owner_z32` across `sections` (usable without `NodeState`).
pub(crate) fn invalidate_owner_sections(owner_z32: &str, sections: &[&str]) {
    let bucket_id = format!("o:{}", crate::sync::raw_key(owner_z32));
    invalidate_bucket(&bucket_id, None, sections);
}

fn invalidate_bucket(bucket_id: &str, listener_raw: Option<&str>, sections: &[&str]) {
    let mut state = cache().lock().expect("home cache");
    for &sec in sections {
        let ent = state
            .buckets
            .entry((sec.to_string(), bucket_id.to_string()))
            .or_insert(0);
        *ent = ent.wrapping_add(1);
    }
    state.sections.retain(|k, _| {
        let Some((sec_name, _)) = k.split_once('|') else {
            return true;
        };
        if !sections.contains(&sec_name) {
            return true;
        }
        let Some((_, tag)) = k.rsplit_once('|') else {
            return true;
        };
        let drop = match listener_raw {
            Some(raw) => tag == format!("l:{raw}") || tag == format!("ln:{raw}"),
            None => tag == bucket_id || tag == "o:",
        };
        !drop
    });
}

/// Clear all cached Home/Explore sections (called when the signed-in identity changes).
pub(crate) fn invalidate_all() {
    let mut state = cache().lock().expect("home cache");
    state.gen_no = state.gen_no.wrapping_add(1);
    state.buckets.clear();
    state.sections.clear();
}

/// Where a section is cached: one canonical key builder shared by production and tests.
pub(crate) fn section_key_with_tag(name: &str, q: &HomeQuery, who_tag: &str) -> String {
    format!(
        "{name}|{:?}|{:?}|{:?}|{:?}|{}",
        q.window, q.limit, q.labels, q.suggested, who_tag
    )
}

#[cfg(test)]
pub(crate) fn section_key(s: &NodeState, name: &str, q: &HomeQuery) -> String {
    let who = crate::accounts::asking();
    let caller = caller_from_who(&who);
    section_key_with_tag(name, q, &caller_tag_for(s, &caller, &who))
}

fn caller_from_who(who: &crate::accounts::Who) -> crate::accounts::Caller {
    match who {
        crate::accounts::Who::Owner => crate::accounts::Caller {
            role: crate::accounts::Role::Owner,
            key: None,
        },
        crate::accounts::Who::Listener(k) | crate::accounts::Who::ListenerOnNode(k) => {
            crate::accounts::Caller {
                role: crate::accounts::Role::Listener,
                key: Some(k.clone()),
            }
        }
        crate::accounts::Who::Nobody => crate::accounts::Caller {
            role: crate::accounts::Role::Guest,
            key: None,
        },
    }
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
    if q.labels.as_ref().is_some_and(|l| l.len() > MAX_LABELS) {
        return Err(ApiError::bad_request("too many tags at once"));
    }
    let who = crate::accounts::asking();
    let caller = caller_from_who(&who);
    Ok(Json(cached_section_for(&s, &caller, &name, &q).await))
}

async fn cached_section_for(
    s: &Arc<NodeState>,
    caller: &crate::accounts::Caller,
    name: &str,
    q: &HomeQuery,
) -> HomeSection {
    let who = crate::accounts::asking();
    let tag = caller_tag_for(s, caller, &who);
    let bucket_id = caller_bucket_id(s, caller);
    let key = section_key_with_tag(name, q, &tag);
    let (start_epoch, start_bucket) = {
        let state = cache().lock().expect("home cache");
        if let Some((at, c)) = state.sections.get(&key) {
            if at.elapsed() < TTL {
                return c.clone();
            }
        }
        (
            state.gen_no,
            *state
                .buckets
                .get(&(name.to_string(), bucket_id.clone()))
                .unwrap_or(&0),
        )
    };
    let mut out = build_for(s, caller, name, q).await;
    out.section = name.to_string();
    // "Needs a contact / sign-in", errors, and incomplete partial rows are not cached, and we
    // check both epoch and bucket generation under the cache lock so concurrent writes cannot
    // race into storing stale data.
    if out.error.is_none() && out.needs.is_none() && !out.partial && !out.identity_pending {
        let mut state = cache().lock().expect("home cache");
        let cur_bucket = *state.buckets.get(&(name.to_string(), bucket_id)).unwrap_or(&0);
        if start_epoch == state.gen_no && start_bucket == cur_bucket {
            if state.sections.len() >= MAX_KEPT {
                state.sections.retain(|_, (at, _)| at.elapsed() < TTL);
                if state.sections.len() >= MAX_KEPT {
                    state.sections.clear();
                }
            }
            state.sections.insert(key, (Instant::now(), out.clone()));
        }
    }
    out
}

fn note(n: &str) -> HomeSection {
    HomeSection {
        note: Some(n.into()),
        ..Default::default()
    }
}

fn caller_key(s: &NodeState, caller: &crate::accounts::Caller) -> Option<String> {
    match caller.role {
        crate::accounts::Role::Listener => caller.key.as_deref().map(|k| crate::sync::raw_key(k).to_string()),
        _ => owner(s),
    }
}

async fn bookmarked_posts_for(
    s: &Arc<NodeState>,
    caller: &crate::accounts::Caller,
) -> (Vec<String>, Option<String>, bool) {
    if caller.role == crate::accounts::Role::Listener {
        let Some(key) = caller.key.as_deref() else {
            return (Vec::new(), None, false);
        };
        return match crate::personal::bookmark_uris(s, key).await {
            Ok((uris, st)) => {
                if uris.is_empty() && (st.stale || st.lost) {
                    (Vec::new(), Some("Pubky did not answer.".into()), false)
                } else {
                    let partial = st.stale || st.lost;
                    (uris, None, partial)
                }
            }
            Err(e) => (Vec::new(), Some(e.message), false),
        };
    }
    let lib = s.library.lock().expect("library poisoned");
    match crate::bookmarks::collect(&lib) {
        Ok(b) => (b.posts, None, false),
        Err(e) => (Vec::new(), Some(e.message), false),
    }
}

async fn seeds_for(
    s: &Arc<NodeState>,
    caller: &crate::accounts::Caller,
) -> (Vec<(String, String)>, Option<String>, bool) {
    if caller.role == crate::accounts::Role::Listener {
        let Some(key) = caller.key.as_deref() else {
            return (Vec::new(), None, false);
        };
        return match crate::personal_tags::cached_state(s, key) {
            Ok((entries, false)) => (
                entries
                    .into_iter()
                    .filter(|t| t.synced)
                    .map(|t| (t.uri, t.label))
                    .collect(),
                None,
                false,
            ),
            Ok((entries, true)) => {
                let fallback: Vec<(String, String)> = entries
                    .into_iter()
                    .filter(|t| t.synced)
                    .map(|t| (t.uri, t.label))
                    .collect();
                match crate::personal_tags::wait_all_tags_checked(s, key, Duration::from_secs(4)).await {
                    Ok((fresh, partial)) => (
                        fresh
                            .into_iter()
                            .filter(|t| t.synced)
                            .map(|t| (t.uri, t.label))
                            .collect(),
                        None,
                        partial,
                    ),
                    Err(_) if !fallback.is_empty() => (fallback, None, true),
                    Err(e) => (Vec::new(), Some(e), false),
                }
            }
            Err(e) => (Vec::new(), Some(e), false),
        };
    }
    match owner_taste_seeds_checked(s).await {
        Ok(v) => (v, None, false),
        Err(e) => (Vec::new(), Some(e), false),
    }
}

fn owner_bookmarked_uris(s: &NodeState) -> HashSet<String> {
    let Ok(rows) = s.library.lock().expect("library poisoned").list_bookmarks() else {
        return HashSet::new();
    };
    let mut out = HashSet::new();
    for r in rows {
        out.insert(r.uri.to_ascii_lowercase());
        if let Ok(u) = pm_model::MusicUri::parse(&r.uri) {
            out.insert(u.to_url().to_ascii_lowercase());
        }
    }
    out
}

fn is_item_bookmarked(it: &DiscoverItem, bookmarked: &HashSet<String>) -> bool {
    if bookmarked.is_empty() {
        return false;
    }
    let has = |u: &str| {
        let low = u.to_ascii_lowercase();
        bookmarked.contains(&low)
            || pm_model::MusicUri::parse(u)
                .ok()
                .is_some_and(|p| bookmarked.contains(&p.to_url().to_ascii_lowercase()))
    };
    has(&it.uri)
        || it.page.as_deref().is_some_and(has)
        || it.playable.as_deref().is_some_and(has)
        || it.also_on.iter().any(|a| a.uri.as_deref().is_some_and(has))
}

/// Remove songs already in the caller's known library or bookmarks (synchronously, without extra
/// requests) from new-music/discovery rows.
pub(crate) fn filter_owned_or_bookmarked_songs(
    s: &NodeState,
    caller: &crate::accounts::Caller,
    items: &mut Vec<DiscoverItem>,
) {
    let bookmarked = if caller.role == crate::accounts::Role::Listener {
        HashSet::new()
    } else {
        owner_bookmarked_uris(s)
    };
    items.retain(|it| {
        if it.kind != "track" {
            return true;
        }
        it.in_library.is_none() && !is_item_bookmarked(it, &bookmarked)
    });
}

fn tag_page_empty_note(labels: &[String]) -> String {
    match labels {
        [one] => format!("Nothing is tagged #{one} yet."),
        _ => "Nothing carries all of these tags yet.".into(),
    }
}

fn norm_tag_match_url(uri: &str) -> String {
    let trimmed = uri.trim();
    if let Ok(mu) = pm_model::MusicUri::parse(trimmed) {
        return mu.to_url();
    }
    pm_pubky::smart_rules::norm_url(trimmed)
}

fn item_match_urls(lib: &pm_library::Library, it: &DiscoverItem) -> HashSet<String> {
    let mut urls = HashSet::new();
    let mut push = |raw: &str| {
        let norm = norm_tag_match_url(raw);
        if !norm.is_empty() {
            urls.insert(norm);
        }
    };
    push(&it.uri);
    if let Some(p) = &it.page {
        push(p);
    }
    for u in &it.entry_uris {
        push(u);
    }
    for v in &it.also_on {
        push(&v.url);
    }
    let cached = crate::song_identity::cached_link_identity(lib, &it.uri);
    if let Some(mbid) = cached.mbid {
        push(&format!("https://musicbrainz.org/recording/{mbid}"));
    }
    if let Some(isrc) = cached.isrc {
        push(&format!("https://musicbrainz.org/isrc/{isrc}"));
    }
    urls
}

#[derive(Default)]
struct OwnTagGroup {
    tags: Vec<(String, i64)>,
    extra_uris: Vec<String>,
}

impl OwnTagGroup {
    fn record(&mut self, label: &str, created_at: i64) {
        let lbl = label.trim().to_lowercase();
        if lbl.is_empty() {
            return;
        }
        if let Some(prev) = self.tags.iter_mut().find(|(l, _)| l == &lbl) {
            prev.1 = prev.1.max(created_at);
        } else {
            self.tags.push((lbl, created_at));
        }
    }

    fn sort_and_match(&self, labels: &[String]) -> Option<(i64, Vec<String>)> {
        if !labels.iter().all(|w| self.tags.iter().any(|(l, _)| l == w)) {
            return None;
        }
        let last_at = self
            .tags
            .iter()
            .filter(|(l, _)| labels.contains(l))
            .map(|(_, at)| *at)
            .max()
            .unwrap_or(0);
        let mut sorted = self.tags.clone();
        sorted.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        Some((last_at, sorted.into_iter().map(|(l, _)| l).collect()))
    }
}

fn classify_non_library_tag_uri(raw: &str) -> Option<(&'static str, Option<String>, String)> {
    let trimmed = raw.trim();
    if let Ok(mu) = pm_model::MusicUri::parse(trimmed) {
        let url = mu.to_url();
        return match mu {
            pm_model::MusicUri::Recording { .. } | pm_model::MusicUri::Isrc { .. } => {
                Some(("track", None, url))
            }
            pm_model::MusicUri::Release { .. } | pm_model::MusicUri::ReleaseGroup { .. } => {
                Some(("album", None, url))
            }
            pm_model::MusicUri::Artist { .. } => Some(("artist", None, url)),
            pm_model::MusicUri::Service(link) => {
                let kind = match link.kind {
                    pm_model::ServiceLinkKind::Track => "track",
                    pm_model::ServiceLinkKind::Album => "album",
                    pm_model::ServiceLinkKind::Artist => "artist",
                    pm_model::ServiceLinkKind::Unknown => return None,
                };
                let site = crate::discover::service_title(&link.service.label().to_ascii_lowercase());
                Some((kind, Some(site), url))
            }
        };
    }
    let (svc, kind, _) = pm_sources::pages::service_link(trimmed)?;
    if !matches!(kind, "track" | "album" | "artist") {
        return None;
    }
    Some((
        kind,
        Some(crate::discover::service_title(svc)),
        pm_pubky::smart_rules::norm_url(trimmed),
    ))
}

struct OwnTagCtx<'a> {
    lib: &'a pm_library::Library,
    acc: &'a crate::discover::ServiceAccess,
    order: &'a [String],
    who: &'a crate::accounts::Who,
    now: i64,
}

struct RestTagItem {
    ids: HashSet<i64>,
    urls: HashSet<String>,
    item: DiscoverItem,
}

fn apply_resolved_play_sources(
    it: &mut DiscoverItem,
    acc: &crate::discover::ServiceAccess,
    order: &[String],
) {
    let res = crate::discover::resolve_with_order(acc, order, it, None);
    if let Some(pf) = res.plays_from {
        if pf.service != "library" {
            it.playable = pf
                .url
                .as_deref()
                .and_then(crate::discover::playable_uri)
                .or_else(|| it.playable.clone());
        }
        it.plays_from = Some(pf);
    }
    it.connect = res.connect;
    it.sources = crate::discover::build_sources_from_item(acc, order, it);
    if let Some(pf) = &it.plays_from {
        if pf.service != "library" {
            if let Some(u) = &it.playable {
                for s in &mut it.sources {
                    if s.service == pf.service && s.url == pf.url && s.stream_uri.is_none() {
                        s.stream_uri = Some(u.clone());
                    }
                }
            }
        }
    }
}

fn own_library_song_item(
    ctx: &OwnTagCtx<'_>,
    tid: i64,
    t: pm_model::Track,
    extra_uris: Vec<String>,
    tags: Vec<String>,
) -> DiscoverItem {
    let mut it = DiscoverItem {
        entry_uris: extra_uris,
        tags,
        ..crate::discover::library_song_item(tid, t)
    };
    if !it.entry_uris.is_empty() {
        apply_resolved_play_sources(&mut it, ctx.acc, ctx.order);
    }
    it
}

fn merge_own_into_pinakes(
    dst: &mut DiscoverItem,
    src: DiscoverItem,
    acc: &crate::discover::ServiceAccess,
    order: &[String],
) {
    for lbl in &src.tags {
        if !dst.tags.contains(lbl) {
            dst.tags.push(lbl.clone());
        }
    }
    let mut added_uri = false;
    for u in src.entry_uris {
        if !u.is_empty() && !dst.entry_uris.contains(&u) {
            dst.entry_uris.push(u);
            added_uri = true;
        }
    }
    if dst.title.is_none() {
        dst.title = src.title;
    }
    if dst.artist.is_none() {
        dst.artist = src.artist;
    }
    if dst.album.is_none() {
        dst.album = src.album;
    }
    if dst.album_id.is_none() {
        dst.album_id = src.album_id;
    }
    if dst.image.is_none() {
        dst.image = src.image;
    }
    if dst.site.is_none() {
        dst.site = src.site;
    }
    if added_uri || dst.plays_from.is_none() {
        apply_resolved_play_sources(dst, acc, order);
    }
    for s in &src.sources {
        if let Some(ms) = s.duration_ms {
            for ds in &mut dst.sources {
                if ds.service == s.service && ds.url == s.url && ds.duration_ms.is_none() {
                    ds.duration_ms = Some(ms);
                }
            }
        }
    }
}

fn non_library_identity_key(lib: &pm_library::Library, norm_url: &str) -> String {
    let cached = crate::song_identity::cached_link_identity(lib, norm_url);
    let parsed = pm_model::MusicUri::parse(norm_url).ok();
    if let Some(mbid) = norm_url
        .strip_prefix("https://musicbrainz.org/recording/")
        .map(|s| s.trim_end_matches('/').to_ascii_lowercase())
        .filter(|s| pm_model::Mbid::parse(s).is_ok())
        .or_else(|| {
            parsed
                .as_ref()
                .and_then(|m| m.mbid().map(|id| id.to_string().to_lowercase()))
        })
        .or_else(|| (!cached.ambiguous).then_some(cached.mbid).flatten())
    {
        return format!("mbid:{mbid}");
    }
    if let Some(isrc) = norm_url
        .strip_prefix("https://musicbrainz.org/isrc/")
        .and_then(|i| pm_pubky::song_identity::validated_isrc(i.trim_end_matches('/')))
        .or_else(|| match parsed {
            Some(pm_model::MusicUri::Isrc { isrc }) => Some(isrc.to_string()),
            _ => None,
        })
        .or(cached.isrc)
    {
        if !crate::song_identity::is_multi_recording_isrc(lib, &isrc) {
            return format!("isrc:{isrc}");
        }
    }
    format!("url:{norm_url}")
}

fn own_non_library_item(
    ctx: &OwnTagCtx<'_>,
    norm_url: String,
    extra_uris: Vec<String>,
    kind: &'static str,
    site: Option<String>,
    tags: Vec<String>,
) -> DiscoverItem {
    let mut entry_uris = vec![norm_url.clone()];
    for u in extra_uris
        .into_iter()
        .chain(crate::song_identity::cached_service_urls_for(ctx.lib, &norm_url))
    {
        if !u.is_empty() && !entry_uris.contains(&u) {
            entry_uris.push(u);
        }
    }
    let lookup_meta = |u: &str| {
        let cached = crate::song_identity::cached_link_identity(ctx.lib, u);
        if let Some(m) = cached.meta {
            return Some((m.title, m.artist, m.album, m.album_id, m.image, m.duration_ms));
        }
        crate::discover::local_cached_describe_for(ctx.lib, ctx.who, u, ctx.now, false)
            .map(|d| (d.title, d.artist, d.album, d.album_id, d.image, None))
    };
    let mut title = None;
    let mut artist = None;
    let mut album = None;
    let mut album_id = None;
    let mut image = None;
    let mut duration_ms = None;
    for candidate in &entry_uris {
        if let Some((t, ar, al, aid, im, dur)) = lookup_meta(candidate) {
            if title.is_none() {
                title = t.filter(|s| !s.trim().is_empty());
            }
            artist = artist.or_else(|| ar.filter(|s| !s.trim().is_empty()));
            album = album.or_else(|| al.filter(|s| !s.trim().is_empty()));
            album_id = album_id.or(aid);
            image = image.or(im);
            duration_ms = duration_ms.or(dur);
        }
    }
    let playable = (kind == "track")
        .then(|| crate::discover::playable_uri(&norm_url))
        .flatten();
    let mut it = DiscoverItem {
        uri: norm_url.clone(),
        title,
        artist,
        album,
        album_id,
        image,
        kind: kind.into(),
        site,
        playable,
        page: Some(norm_url),
        entry_uris,
        tags,
        ..Default::default()
    };
    apply_resolved_play_sources(&mut it, ctx.acc, ctx.order);
    if let Some(ms) = duration_ms {
        for s in &mut it.sources {
            if s.duration_ms.is_none() {
                s.duration_ms = Some(ms);
            }
        }
    }
    it
}

async fn tag_page_local_fallback(
    s: &Arc<NodeState>,
    caller: &crate::accounts::Caller,
    tag_labels: &[String],
    limit: usize,
    suggested: Option<bool>,
) -> Vec<DiscoverItem> {
    let own = own_tagged(s, caller, tag_labels, limit, Vec::new()).await;
    let mut items = if suggested == Some(false) {
        own
    } else {
        crate::discover::append_suggested_discover_items(s, own, tag_labels.to_vec(), limit).await
    };
    name_placeholders(s, &mut items).await;
    items
}

/// A tag page's `items` with the caller's own tagged items (library songs, streaming songs/items,
/// and pending unmatched songs for the owner) carrying all `labels` put first, the last tagged
/// first, at most `limit` in all. Where Pinakes lists one of them too, its row (with the item's
/// other sources and merged own `tags`) takes that place.
async fn own_tagged(
    s: &Arc<NodeState>,
    caller: &crate::accounts::Caller,
    labels: &[String],
    limit: usize,
    items: Vec<DiscoverItem>,
) -> Vec<DiscoverItem> {
    own_tagged_with(s, caller, labels, limit, items, None).await
}

async fn own_tagged_with(
    s: &Arc<NodeState>,
    caller: &crate::accounts::Caller,
    labels: &[String],
    limit: usize,
    items: Vec<DiscoverItem>,
    prefetched_listener: Option<Vec<crate::TagEntry>>,
) -> Vec<DiscoverItem> {
    if labels.is_empty() || limit == 0 || caller.role == crate::accounts::Role::Guest {
        return items;
    }
    let is_owner = caller.role == crate::accounts::Role::Owner;
    let listener_rows = if is_owner {
        Vec::new()
    } else {
        let Some(key) = caller.key.as_deref() else {
            return items;
        };
        let entries = match prefetched_listener {
            Some(entries) => entries,
            None => match crate::personal_tags::all_tags(s, key).await {
                Ok(entries) => entries,
                Err(_) => crate::personal_tags::cached_state(s, key)
                    .map(|(entries, _)| entries)
                    .unwrap_or_default(),
            },
        };
        if entries.is_empty() {
            return items;
        }
        entries
            .into_iter()
            .map(|e| (e.uri, e.label, e.created_at))
            .collect()
    };
    let acc = service_access(s);
    let who = crate::accounts::asking();
    let order = {
        let lib = s.library.lock().expect("library poisoned");
        crate::play_from::global_order(&lib)
    };
    let now = pm_library::db::now_unix();
    let st = s.clone();
    let labels = labels.to_vec();
    tokio::task::spawn_blocking(move || {
        let lib = st.library.lock().expect("library poisoned");
        let ctx = OwnTagCtx {
            lib: &lib,
            acc: &acc,
            order: &order,
            who: &who,
            now,
        };
        let raw_rows: Vec<(String, String, i64)> = if is_owner {
            lib.list_tags(None)
                .unwrap_or_default()
                .into_iter()
                .map(|r| (r.uri, r.label, r.created_at))
                .collect()
        } else {
            listener_rows
        };

        let mut by_track: HashMap<i64, OwnTagGroup> = HashMap::new();
        let mut by_uri: HashMap<String, (&'static str, Option<String>, OwnTagGroup)> = HashMap::new();

        for (raw_uri, label, created_at) in raw_rows {
            let trimmed = raw_uri.trim();
            let tid = pm_model::MusicUri::parse(trimmed)
                .ok()
                .and_then(|m| {
                    lib.tracks_by_canonical(&m)
                        .ok()
                        .and_then(|ts| ts.into_iter().next())
                        .and_then(|t| t.id.map(|i| i.0))
                })
                .or_else(|| {
                    crate::song_identity::matching_library_tracks(&lib, trimmed, None)
                        .into_iter()
                        .next()
                        .and_then(|t| t.id.map(|i| i.0))
                });
            if let Some(tid) = tid {
                let grp = by_track.entry(tid).or_default();
                grp.record(&label, created_at);
                if trimmed.starts_with("http") {
                    let norm = norm_tag_match_url(trimmed);
                    if !grp.extra_uris.contains(&norm) {
                        grp.extra_uris.push(norm);
                    }
                }
            } else if let Some((kind, site, norm_url)) = classify_non_library_tag_uri(trimmed) {
                let ent = by_uri
                    .entry(norm_url)
                    .or_insert_with(|| (kind, site, OwnTagGroup::default()));
                ent.2.record(&label, created_at);
            }
        }
        if is_owner {
            for (tid, list) in crate::tags::all_pending(&lib) {
                let grp = by_track.entry(tid).or_default();
                for (label, created_at) in list {
                    grp.record(&label, created_at);
                }
            }
        }

        let mut by_identity: HashMap<String, (String, &'static str, Option<String>, OwnTagGroup)> =
            HashMap::new();
        for (norm_url, (kind, site, grp)) in by_uri {
            let id_key = non_library_identity_key(&lib, &norm_url);
            match by_identity.entry(id_key) {
                std::collections::hash_map::Entry::Vacant(v) => {
                    v.insert((norm_url, kind, site, grp));
                }
                std::collections::hash_map::Entry::Occupied(mut o) => {
                    let cur = o.get_mut();
                    let new_max = grp.tags.iter().map(|(_, at)| *at).max().unwrap_or(0);
                    let old_max = cur.3.tags.iter().map(|(_, at)| *at).max().unwrap_or(0);
                    if new_max > old_max {
                        let prev_url = std::mem::replace(&mut cur.0, norm_url);
                        cur.1 = kind;
                        if site.is_some() {
                            cur.2 = site;
                        }
                        if !cur.3.extra_uris.contains(&prev_url) {
                            cur.3.extra_uris.push(prev_url);
                        }
                    } else if !cur.3.extra_uris.contains(&norm_url) {
                        cur.3.extra_uris.push(norm_url);
                    }
                    for (lbl, at) in grp.tags {
                        cur.3.record(&lbl, at);
                    }
                    for u in grp.extra_uris {
                        if !cur.3.extra_uris.contains(&u) {
                            cur.3.extra_uris.push(u);
                        }
                    }
                }
            }
        }

        let mut ranked: Vec<(i64, String, DiscoverItem)> = Vec::new();
        for (tid, grp) in by_track {
            let Some((last_at, tags)) = grp.sort_and_match(&labels) else {
                continue;
            };
            let Ok(Some(t)) = lib.get_track(pm_model::TrackId(tid)) else {
                continue;
            };
            let it = own_library_song_item(&ctx, tid, t, grp.extra_uris, tags);
            ranked.push((last_at, format!("0:{tid:020}"), it));
        }
        for (_, (norm_url, kind, site, grp)) in by_identity {
            let Some((last_at, tags)) = grp.sort_and_match(&labels) else {
                continue;
            };
            let it = own_non_library_item(&ctx, norm_url.clone(), grp.extra_uris, kind, site, tags);
            ranked.push((last_at, format!("1:{norm_url}"), it));
        }
        if ranked.is_empty() {
            return items;
        }
        ranked.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));

        let mut rest: Vec<Option<RestTagItem>> = items
            .into_iter()
            .map(|item| {
                let ids = crate::discover::existing_track_ids_for_items(&lib, std::slice::from_ref(&item));
                let urls = item_match_urls(&lib, &item);
                Some(RestTagItem { ids, urls, item })
            })
            .collect();
        let mut out: Vec<RestTagItem> = Vec::new();
        for (_, _, mine) in ranked {
            if out.len() >= limit {
                break;
            }
            let tid = mine.in_library.as_ref().and_then(|t| t.id).map(|i| i.0);
            let mine_urls = item_match_urls(&lib, &mine);
            let matches_item = |it: &RestTagItem| {
                tid.is_some_and(|t| it.ids.contains(&t)) || mine_urls.iter().any(|u| it.urls.contains(u))
            };
            if let Some(existing) = out.iter_mut().find(|it| matches_item(it)) {
                merge_own_into_pinakes(&mut existing.item, mine, &acc, &order);
                continue;
            }
            let listed = rest
                .iter_mut()
                .find(|r| r.as_ref().is_some_and(matches_item))
                .and_then(Option::take);
            let mut chosen = if let Some(mut matched) = listed {
                merge_own_into_pinakes(&mut matched.item, mine, &acc, &order);
                matched
            } else {
                RestTagItem {
                    ids: tid.into_iter().collect(),
                    urls: mine_urls,
                    item: mine,
                }
            };
            if let Some(t) = tid {
                chosen.ids.insert(t);
            }
            out.push(chosen);
        }
        let mut final_items: Vec<DiscoverItem> = out.into_iter().map(|r| r.item).collect();
        final_items.extend(rest.into_iter().flatten().map(|r| r.item));
        final_items.truncate(limit);
        final_items
    })
    .await
    .unwrap_or_default()
}

fn contact_needed_section(caller: &crate::accounts::Caller) -> HomeSection {
    let is_listener = caller.role == crate::accounts::Role::Listener
        || matches!(
            crate::accounts::asking(),
            crate::accounts::Who::Listener(_) | crate::accounts::Who::ListenerOnNode(_)
        );
    HomeSection {
        needs: Some("contact".into()),
        note: Some(if is_listener {
            crate::profiles::OWNER_MUST_SET_CONTACT.into()
        } else {
            "Set the upstream contact in Settings to see what Pubky knows.".into()
        }),
        ..Default::default()
    }
}

async fn build_for(
    s: &Arc<NodeState>,
    caller: &crate::accounts::Caller,
    name: &str,
    q: &HomeQuery,
) -> HomeSection {
    let limit = q.limit.unwrap_or(12).clamp(1, 60);
    let tag_labels: Vec<String> = q
        .labels
        .as_deref()
        .unwrap_or("")
        .split(',')
        .map(|l| l.trim().trim_start_matches('#').to_lowercase())
        .filter(|l| !l.is_empty())
        .collect();
    if name == "tag" && s.discovery().is_none() {
        let lib_lock = s.library.clone();
        let suggested_on = tokio::task::spawn_blocking(move || {
            let lib = lib_lock.lock().expect("library poisoned");
            crate::suggested_tags::enabled(&lib)
        })
        .await
        .unwrap_or(false);
        let mut own = own_tagged(s, caller, &tag_labels, limit, Vec::new()).await;
        if q.suggested == Some(false) || !suggested_on {
            if !own.is_empty() {
                name_placeholders(s, &mut own).await;
                return HomeSection {
                    items: own,
                    ..Default::default()
                };
            }
            return contact_needed_section(caller);
        }
        let mut items =
            crate::discover::append_suggested_discover_items(s, own, tag_labels.clone(), limit).await;
        name_placeholders(s, &mut items).await;
        return HomeSection {
            note: items.is_empty().then(|| tag_page_empty_note(&tag_labels)),
            items,
            ..Default::default()
        };
    }
    let Some(d) = s.discovery() else {
        return contact_needed_section(caller);
    };
    let me = caller_key(s, caller);
    if name == "following" {
        let (posts, posts_err, posts_partial) = bookmarked_posts_for(s, caller).await;
        let mut sec = build_following_with_err(s, &d, me, posts, posts_err, limit).await;
        filter_owned_or_bookmarked_songs(s, caller, &mut sec.items);
        sec.items.truncate(limit);
        sec.partial |= posts_partial;
        return sec;
    }
    if name == "new-collections" {
        return build_new_collections_only(s, &d, me, limit).await;
    }
    if name == "similar-people" {
        let (tags, seed_err, seed_partial) = seeds_for(s, caller).await;
        let mut sec = build_similar_people_with_err(s, &d, me, tags, seed_err, limit).await;
        sec.partial |= seed_partial;
        return sec;
    }
    let window = q.window.clone().unwrap_or_else(|| "7d".into());
    let fetch_limit = if name == "new" { (limit * 3).min(60) } else { limit };
    let trending = |t: &str, l: usize| SearchQuery {
        limit: Some(l),
        ..SearchQuery::trending(t, &window)
    };
    let (query, empty_line, music_only) = match name {
        "trending-songs" => (
            trending("MusicRecording", fetch_limit),
            "No songs were tagged in this window.",
            false,
        ),
        "trending-albums" => (
            trending("MusicAlbum", limit),
            "No albums were tagged in this window.",
            false,
        ),
        "trending-artists" => (
            trending("MusicGroup", limit),
            "No artists were tagged in this window.",
            false,
        ),
        "podcasts" => (
            trending("PodcastSeries", limit),
            "No podcasts were tagged in this window.",
            false,
        ),
        "tags" => (
            SearchQuery {
                type_: Some("MusicRecording".into()),
                facet: Some("tags".into()),
                limit: Some(1),
                // The tags people gave, not the genres of an imported catalogue
                referenced: true,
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
                // (newer versions of Pinakes list catalogue cards here too, after the others)
                referenced: true,
                ..Default::default()
            },
            "Nothing new on Pubky yet.",
            true,
        ),
        "concerts" => {
            let Some(loc) = location_for(s, caller) else {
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
    let empty_line = if name == "tag" {
        tag_page_empty_note(&tag_labels)
    } else {
        empty_line.to_string()
    };
    let page = match d.pinakes().search(&query).await {
        Ok(p) => p,
        Err(e) => {
            if name == "tag" {
                let items = tag_page_local_fallback(s, caller, &tag_labels, limit, q.suggested).await;
                if !items.is_empty() {
                    return HomeSection {
                        items,
                        partial: true,
                        ..Default::default()
                    };
                }
            }
            return HomeSection {
                error: Some(clean_pinakes_err("pinakes home search", &e)),
                ..Default::default()
            };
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
    let order = {
        let lib = s.library.lock().expect("library poisoned");
        crate::play_from::global_order(&lib)
    };
    let mut cards_by_uri: HashMap<String, &pm_pubky::pinakes::Card> = HashMap::new();
    let listed: Vec<(Option<String>, DiscoverItem)> = {
        let lib = s.library.lock().expect("library poisoned");
        page.items
            .iter()
            .filter(|c| c.is_ok())
            .filter(|c| !music_only || is_music(&kind_of_card(c)))
            .take(if matches!(name, "trending-songs" | "new" | "tag") {
                fetch_limit.max(limit * 2)
            } else {
                limit
            })
            .map(|c| {
                if !c.uri.is_empty() {
                    cards_by_uri.insert(pm_pubky::smart_rules::norm_url(&c.uri), c);
                }
                crate::song_identity::save_card_identity(
                    &lib,
                    &c.uri,
                    c,
                    Some(&crate::song_identity::CachedLinkMeta {
                        title: c.name.clone(),
                        artist: c.artist_hint(),
                        album: c.album.clone(),
                        album_id: None,
                        image: c.image.clone(),
                        duration_ms: pm_pubky::song_identity::card_duration_ms(c),
                    }),
                );
                let id = c
                    .mbid
                    .clone()
                    .or_else(|| c.isrc.as_ref().map(|i| i.to_ascii_uppercase()));
                (id, crate::discover::card_item_with_order(&acc, &order, &lib, c))
            })
            .collect()
    };
    let mut items = {
        let lib = s.library.lock().expect("library poisoned");
        merge_same_with(Some(&lib), Some(&acc), &order, &cards_by_uri, listed)
    };
    if name != "tag" {
        name_placeholders(s, &mut items).await;
    }
    if matches!(name, "trending-songs" | "new") {
        filter_owned_or_bookmarked_songs(s, caller, &mut items);
        items.truncate(limit);
    }
    let mut listener_entries: Option<Vec<crate::TagEntry>> = None;
    if name == "tag" {
        items.truncate(limit);
        if caller.role == crate::accounts::Role::Listener {
            if let Some(key) = caller.key.as_deref() {
                match crate::personal_tags::all_tags(s, key).await {
                    Ok(entries) => {
                        let mut by_uri: HashMap<String, Vec<String>> = HashMap::new();
                        for e in &entries {
                            let nu = pm_pubky::smart_rules::norm_url(&e.uri);
                            let lbl = e.label.trim().to_lowercase();
                            if !lbl.is_empty() {
                                by_uri.entry(nu).or_default().push(lbl);
                            }
                        }
                        for it in &mut items {
                            let mut tags_here = Vec::new();
                            let mut seen_u = HashSet::new();
                            for u in std::iter::once(it.uri.as_str())
                                .chain(it.entry_uris.iter().map(String::as_str))
                            {
                                let nu = pm_pubky::smart_rules::norm_url(u);
                                if seen_u.insert(nu.clone()) {
                                    if let Some(lbls) = by_uri.get(&nu) {
                                        for lbl in lbls {
                                            if !tags_here.contains(lbl) {
                                                tags_here.push(lbl.clone());
                                            }
                                        }
                                    }
                                }
                            }
                            it.tags = tags_here;
                        }
                        listener_entries = Some(entries);
                    }
                    Err(_) => {
                        listener_entries = Some(
                            crate::personal_tags::cached_state(s, key)
                                .map(|(entries, _)| entries)
                                .unwrap_or_default(),
                        );
                    }
                }
            }
        } else if caller.role == crate::accounts::Role::Owner {
            let lib = s.library.lock().expect("library poisoned");
            for it in &mut items {
                let mut tags_here = Vec::new();
                let mut seen_u = HashSet::new();
                for u in std::iter::once(it.uri.as_str()).chain(it.entry_uris.iter().map(String::as_str)) {
                    let nu = pm_pubky::smart_rules::norm_url(u);
                    if seen_u.insert(nu) {
                        if let Ok(rows) = lib.list_tags(Some(u)) {
                            for row in rows {
                                let lbl = row.label.trim().to_lowercase();
                                if !lbl.is_empty() && !tags_here.contains(&lbl) {
                                    tags_here.push(lbl);
                                }
                            }
                        }
                    }
                }
                it.tags = tags_here;
            }
        }
    }
    let author_lookup_failed = crate::discover::resolve_playlist_authors(
        s,
        items.iter_mut().map(|it| (None, it)).collect(),
        Some(std::time::Duration::from_secs(4)),
    )
    .await;
    let partial = author_lookup_failed
        && items.iter().any(|it| {
            it.artist.is_none()
                && it.kind == "playlist"
                && crate::discover::post_author_of(None, it).is_some()
        });
    if name == "tag" {
        items = own_tagged_with(s, caller, &tag_labels, limit, items, listener_entries).await;
        name_placeholders(s, &mut items).await;
    }
    let identity_pending = if name == "tag" {
        let sched_uris: Vec<String> = items
            .iter()
            .flat_map(|it| std::iter::once(it.uri.clone()).chain(it.entry_uris.iter().cloned()))
            .filter(|u| u.starts_with("http"))
            .collect();
        crate::song_identity::schedule_missing(s, sched_uris, false)
    } else {
        false
    };
    if name == "tag" && q.suggested != Some(false) {
        items = crate::discover::append_suggested_discover_items(s, items, tag_labels, limit).await;
    }
    HomeSection {
        note: items.is_empty().then_some(empty_line),
        items,
        tags: if name == "tag" { tags } else { Vec::new() },
        identity_pending,
        partial,
        ..Default::default()
    }
}

/// `GET /v1/home/location`.
pub(crate) async fn get_location(
    State(s): State<Arc<NodeState>>,
    axum::Extension(c): axum::Extension<crate::accounts::Caller>,
) -> ApiResult<Option<HomeLocation>> {
    Ok(Json(location_for(&s, &c)))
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
    axum::Extension(c): axum::Extension<crate::accounts::Caller>,
    Json(body): Json<SetLocation>,
) -> ApiResult<Option<HomeLocation>> {
    let listener_key = matches!(c.role, crate::accounts::Role::Listener)
        .then(|| c.key.as_deref())
        .flatten()
        .map(str::to_string);
    let started = listener_key
        .as_ref()
        .map(|_| crate::personal::request_started(&s));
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
    let setting = location_key(&c);
    if let (Some(key), Some(st)) = (listener_key.as_deref(), started) {
        let roster = s.roster.lock().await;
        crate::personal::require_access(&s, key, st)?;
        let lib = s.library.lock().expect("library poisoned");
        match &loc {
            Some(l) => lib.set_setting(&setting, &serde_json::to_string(l).expect("serializes"))?,
            None => {
                lib.delete_setting(&setting)?;
            }
        }
        drop(lib);
        drop(roster);
    } else {
        let lib = s.library.lock().expect("library poisoned");
        match &loc {
            Some(l) => lib.set_setting(&setting, &serde_json::to_string(l).expect("serializes"))?,
            None => {
                lib.delete_setting(&setting)?;
            }
        }
    }
    invalidate_caller(&s, listener_key.as_deref(), &["concerts"]);
    Ok(Json(loc))
}

/// Clear cached `home/tag` sections when suggested-tags settings or Pinakes server change.
pub(crate) fn forget_tag_cache() {
    let mut st = cache().lock().expect("home cache");
    st.gen_no = st.gen_no.wrapping_add(1);
    st.sections.retain(|k, _| !k.starts_with("tag|"));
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
    let v: serde_json::Value = crate::capped::json(resp, crate::capped::SMALL_JSON_MAX)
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

/// The same song listed more than once merges ONLY by exact non-chaining song identity
/// (unambiguous MusicBrainz recording MBID, valid ISRC, exact canonical/service URI, or card id),
/// never by title and artist.
pub(crate) fn merge_same(listed: Vec<(Option<String>, DiscoverItem)>) -> Vec<DiscoverItem> {
    merge_same_with(None, None, &[], &HashMap::new(), listed)
}

pub(crate) fn merge_same_with(
    lib: Option<&pm_library::Library>,
    acc: Option<&crate::discover::ServiceAccess>,
    order: &[String],
    cards: &HashMap<String, &pm_pubky::pinakes::Card>,
    listed: Vec<(Option<String>, DiscoverItem)>,
) -> Vec<DiscoverItem> {
    use pm_pubky::song_identity::{
        card_keys, is_multi_recording, norm_mbid, validated_isrc, IdentityGrouper,
    };

    let mut grouper: IdentityGrouper<DiscoverItem> = IdentityGrouper::new();
    for (id, mut it) in listed {
        if !it.uri.is_empty() && !it.entry_uris.contains(&it.uri) {
            it.entry_uris.push(it.uri.clone());
        }
        if let Some(p) = &it.page {
            if !p.is_empty() && !it.entry_uris.contains(p) {
                it.entry_uris.push(p.clone());
            }
        }
        // Build source_metas for this entry if not populated yet.
        if it.sources.is_empty() {
            if let (Some(a), false) = (acc, it.uri.is_empty()) {
                it.sources = crate::discover::build_sources_from_item(a, order, &it);
            }
        }

        let card = cards
            .get(&pm_pubky::smart_rules::norm_url(&it.uri))
            .copied()
            .or_else(|| {
                it.page
                    .as_deref()
                    .and_then(|p| cards.get(&pm_pubky::smart_rules::norm_url(p)).copied())
            });

        let mut extra_isrcs: Vec<String> = Vec::new();
        let mut cached_mbid: Option<String> = None;
        if let Some(l) = lib {
            for u in std::iter::once(it.uri.as_str()).chain(it.entry_uris.iter().map(String::as_str)) {
                let ident = crate::song_identity::cached_link_identity(l, u);
                if let Some(i) = ident.isrc {
                    if !extra_isrcs.contains(&i) {
                        extra_isrcs.push(i);
                    }
                }
                if cached_mbid.is_none() {
                    cached_mbid = ident.mbid;
                }
            }
        }
        if let Some(raw_id) = &id {
            if let Some(i) = validated_isrc(raw_id) {
                if !extra_isrcs.contains(&i) {
                    extra_isrcs.push(i);
                }
            }
        }
        let recs_fn = |isrc: &str| -> Vec<String> {
            lib.map(|l| crate::song_identity::cached_isrc_recordings(l, isrc))
                .unwrap_or_default()
        };
        let (mut keys, multi) = card_keys(&it.uri, card, &extra_isrcs, recs_fn);
        if let Some(p) = &it.page {
            keys.add_url(p);
        }
        for u in &it.entry_uris {
            keys.add_url(u);
        }
        if !multi {
            for v in &it.also_on {
                keys.add_url(&v.url);
            }
            if let Some(m) = cached_mbid.as_deref().and_then(norm_mbid) {
                if keys.recording.is_none() {
                    keys.recording = Some(m);
                }
            }
        }
        if let Some(raw_id) = &id {
            if validated_isrc(raw_id).is_none() {
                if let Some(m) = norm_mbid(raw_id) {
                    if !multi && keys.recording.is_none() {
                        keys.recording = Some(m);
                    }
                } else if !raw_id.trim().is_empty() {
                    // Preserve synthetic non-UUID test IDs (`"b1a9"`) when explicit.
                    let tag_key = format!("card-id:{}", raw_id.trim().to_ascii_lowercase());
                    if !keys.urls.contains(&tag_key) {
                        keys.urls.push(tag_key);
                    }
                }
            }
        }
        if extra_isrcs.iter().any(|i| is_multi_recording(&recs_fn(i))) {
            // Keep explicit `musicbrainz.org/recording/` URI only, never inferred `mb:` from an ISRC.
        }
        grouper.insert_with(&keys, it, |kept, incoming| {
            kept.versions += 1 + incoming.versions;
            if kept.in_library.is_none() {
                kept.in_library = incoming.in_library;
            }
            if kept.title.is_none() {
                kept.title = incoming.title;
            }
            if kept.artist.is_none() {
                kept.artist = incoming.artist;
            }
            if kept.album.is_none() {
                kept.album = incoming.album;
            }
            if kept.album_id.is_none() {
                kept.album_id = incoming.album_id;
            }
            if kept.image.is_none() {
                kept.image = incoming.image;
            }
            if kept.playable.is_none() {
                kept.playable = incoming.playable;
            }
            if kept.page.is_none() {
                kept.page = incoming.page;
            }
            if kept.site.is_none() {
                kept.site = incoming.site;
            }
            for u in incoming.entry_uris {
                if !kept.entry_uris.contains(&u) {
                    kept.entry_uris.push(u);
                }
            }
            for s in incoming.sources {
                if !kept
                    .sources
                    .iter()
                    .any(|x| x.service == s.service && x.url == s.url && x.track_id == s.track_id)
                {
                    kept.sources.push(s);
                }
            }
            for v in incoming.also_on {
                if !kept
                    .also_on
                    .iter()
                    .any(|x| x.source == v.source && x.url == v.url)
                {
                    kept.also_on.push(v);
                }
            }
        });
    }

    let mut out = grouper.finish();
    if let Some(a) = acc {
        for it in &mut out {
            let res = crate::discover::resolve_with_order(a, order, it, None);
            it.plays_from = res.plays_from.clone();
            it.connect = res.connect;
            it.sources = crate::discover::build_sources_from_item(a, order, it);
            if let Some(pf) = &res.plays_from {
                let win = it
                    .sources
                    .iter()
                    .find(|s| s.service == pf.service && (pf.url.is_none() || s.url == pf.url))
                    .or_else(|| it.sources.iter().find(|s| s.service == pf.service));
                if let Some(w) = win {
                    if w.service == "library" {
                        it.playable = None;
                    } else {
                        it.playable = w
                            .stream_uri
                            .clone()
                            .or_else(|| w.url.as_deref().and_then(crate::discover::playable_uri));
                    }
                    if let Some(u) = &w.url {
                        it.uri = u.clone();
                        it.page = Some(u.clone());
                    }
                    if w.title.is_some() {
                        it.title = w.title.clone();
                    }
                    if w.artist.is_some() {
                        it.artist = w.artist.clone();
                    }
                    if w.album.is_some() {
                        it.album = w.album.clone();
                    }
                    if w.album_id.is_some() {
                        it.album_id = w.album_id.clone();
                    }
                    if w.image.is_some() {
                        it.image = w.image.clone();
                    }
                    if !w.name.is_empty() {
                        it.site = Some(w.name.clone());
                    }
                }
            }
        }
    }
    out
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
            // Another link of the same song that plays here (or its page link) can name it
            None => {
                if let Some(url) = it
                    .plays_from
                    .as_ref()
                    .and_then(|p| p.url.clone())
                    .or_else(|| it.page.clone())
                {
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

const TASTE_GENRE_LOOKUPS_MAX: usize = 200;

/// Walk published tags in order and test only candidates whose label matches a library genre name
/// (capped at [`TASTE_GENRE_LOOKUPS_MAX`]), keeping non-genre tags without song lookups (`f M2`).
async fn owner_taste_seeds_with_lookups(s: &NodeState) -> Result<(Vec<(String, String)>, usize), String> {
    let (published, library_genres) = {
        let lib = s.library.lock().expect("library poisoned");
        let published: Vec<_> = lib
            .list_tags(None)
            .map_err(|e| e.to_string())?
            .into_iter()
            .filter(|r| r.synced_at.is_some())
            .collect();
        if published.is_empty() {
            return Ok((Vec::new(), 0));
        }
        let library_genres: HashSet<String> = lib
            .list_genres()
            .map_err(|e| e.to_string())?
            .into_iter()
            .filter_map(|g| crate::tags::normal_label(&g.name).ok())
            .collect();
        (published, library_genres)
    };
    let mut genres_by_uri: HashMap<String, HashSet<String>> = HashMap::new();
    let mut kept = Vec::new();
    let mut kept_uris: HashSet<String> = HashSet::new();
    let mut kept_labels: HashSet<String> = HashSet::new();
    let mut lookups = 0usize;

    for chunk in published.chunks(8) {
        if kept_uris.len() >= 8 && kept_labels.len() >= 6 {
            break;
        }
        let need_uris: Vec<String> = {
            let mut batch = Vec::new();
            let mut seen_batch = HashSet::new();
            let mut u_count = kept_uris.len();
            let mut l_seen = kept_labels.clone();
            for row in chunk {
                if u_count >= 8 && l_seen.len() >= 6 {
                    break;
                }
                if !library_genres.contains(&row.label) {
                    if !(u_count >= 8 && l_seen.contains(&row.label)) {
                        u_count += 1;
                        l_seen.insert(row.label.clone());
                    }
                    continue;
                }
                if lookups + batch.len() >= TASTE_GENRE_LOOKUPS_MAX {
                    continue;
                }
                if genres_by_uri.contains_key(&row.uri) || !seen_batch.insert(row.uri.clone()) {
                    continue;
                }
                if kept_uris.len() >= 8 && kept_labels.contains(&row.label) {
                    continue;
                }
                batch.push(row.uri.clone());
            }
            batch
        };
        if !need_uris.is_empty() {
            {
                let lib = s.library.lock().expect("library poisoned");
                for uri in need_uris {
                    if lookups >= TASTE_GENRE_LOOKUPS_MAX {
                        break;
                    }
                    lookups += 1;
                    let mut labels = HashSet::new();
                    if let Ok(m) = pm_model::MusicUri::parse(&uri) {
                        if let Ok(tracks) = lib.tracks_by_canonical(&m) {
                            for t in tracks {
                                for g in &t.genres {
                                    if let Ok(norm) = crate::tags::normal_label(g) {
                                        labels.insert(norm);
                                    }
                                }
                            }
                        }
                    }
                    genres_by_uri.insert(uri, labels);
                }
            }
            tokio::task::yield_now().await;
        }
        for row in chunk {
            if kept_uris.len() >= 8 && kept_labels.len() >= 6 {
                break;
            }
            if kept_uris.len() >= 8 && kept_labels.contains(&row.label) {
                continue;
            }
            if library_genres.contains(&row.label) {
                let Some(gs) = genres_by_uri.get(&row.uri) else {
                    continue;
                };
                if gs.contains(&row.label) {
                    continue;
                }
            }
            kept_uris.insert(row.uri.clone());
            kept_labels.insert(row.label.clone());
            kept.push((row.uri.clone(), row.label.clone()));
        }
    }
    Ok((kept, lookups))
}

async fn owner_taste_seeds_checked(s: &NodeState) -> Result<Vec<(String, String)>, String> {
    owner_taste_seeds_with_lookups(s).await.map(|(v, _)| v)
}

#[cfg(test)]
async fn owner_taste_seeds(s: &NodeState) -> Vec<(String, String)> {
    owner_taste_seeds_checked(s).await.unwrap_or_default()
}

fn build_seeds_from_pairs(s: &NodeState, entries: &[(String, String)]) -> TasteSeeds {
    let mut tag_counts: HashMap<String, usize> = HashMap::new();
    let mut uris: Vec<(String, String)> = Vec::new();
    let mut seen_uris: HashSet<String> = HashSet::new();
    let lib = s.library.lock().expect("library poisoned");
    for (uri, label) in entries {
        *tag_counts.entry(label.clone()).or_insert(0) += 1;
        if seen_uris.insert(uri.clone()) {
            let name = if uris.len() < 8 {
                pm_model::MusicUri::parse(uri)
                    .ok()
                    .and_then(|m| {
                        lib.tracks_by_canonical(&m)
                            .ok()
                            .and_then(|v| v.into_iter().next())
                    })
                    .map(|t| t.title)
                    .unwrap_or_else(|| uri.clone())
            } else {
                uri.clone()
            };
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
) -> (HashMap<String, pm_pubky::nexus::ResourceView>, Option<String>) {
    use futures_util::StreamExt;
    let nexus = d.nexus().clone();
    let results: Vec<(String, Result<Option<pm_pubky::nexus::ResourceView>, String>)> =
        futures_util::stream::iter(uris.iter().cloned().map(|uri| {
            let nexus = nexus.clone();
            async move {
                let res = match tokio::time::timeout(Duration::from_millis(1500), nexus.resource_by_uri(&uri))
                    .await
                {
                    Ok(Ok(v)) => Ok(Some(v)),
                    Ok(Err(pm_pubky::nexus::NexusError::NotFound)) => Ok(None),
                    Ok(Err(e)) => Err(clean_nexus_err("nexus resource", &e)),
                    Err(_) => Err("Pubky did not answer in time.".into()),
                };
                (uri, res)
            }
        }))
        .buffer_unordered(4)
        .collect()
        .await;
    let mut out = HashMap::new();
    let mut first_err = None;
    for (uri, res) in results {
        match res {
            Ok(Some(v)) => {
                out.insert(uri, v);
            }
            Ok(None) => {}
            Err(e) => {
                if first_err.is_none() {
                    first_err = Some(e);
                }
            }
        }
    }
    (out, first_err)
}

async fn hydrate_reasons_inner(
    s: &NodeState,
    d: &pm_pubky::Discovery,
    viewer: &str,
    items: &mut [DiscoverItem],
    reach_set: Option<&HashSet<String>>,
) -> Option<String> {
    let take_n = items.len().min(12);
    let target_uris: Vec<String> = items
        .iter()
        .take(take_n)
        .map(|it| it.page.clone().unwrap_or_else(|| it.uri.clone()))
        .collect();
    if target_uris.is_empty() {
        return None;
    }
    let (views, mut err) = nexus_views_for_uris(d, &target_uris).await;
    let mut candidate_ids: Vec<String> = Vec::new();
    let mut seen_ids: HashSet<String> = HashSet::new();
    for rv in views.values() {
        for tag in &rv.tags {
            for who in &tag.taggers {
                if who != viewer
                    && reach_set.is_none_or(|rs| rs.contains(who))
                    && crate::profiles::valid_id(who)
                    && seen_ids.insert(who.clone())
                {
                    candidate_ids.push(who.clone());
                }
            }
        }
    }
    candidate_ids.truncate(100);
    if candidate_ids.is_empty() {
        return err;
    }
    let lookup = crate::profiles::cards_for_viewer_checked(s, &candidate_ids, Some(viewer)).await;
    if err.is_none() {
        err = lookup.error;
    }
    let cards = lookup.cards;
    let allowed: HashSet<String> = match reach_set {
        Some(rs) => cards
            .iter()
            .filter(|(id, c)| rs.contains(*id) && c.known && c.name != crate::profiles::short(&c.id))
            .map(|(id, _)| id.clone())
            .collect(),
        None => cards
            .iter()
            .filter(|(_, c)| c.following)
            .map(|(id, _)| id.clone())
            .collect(),
    };
    if allowed.is_empty() {
        return err;
    }
    for it in items.iter_mut().take(take_n) {
        let key = it.page.as_deref().unwrap_or(&it.uri);
        let Some(rv) = views.get(key) else {
            continue;
        };
        let mut chosen: Option<(String, PersonCard)> = None;
        for tag in &rv.tags {
            if let Some(who) = tag.taggers.iter().find(|k| allowed.contains(*k)) {
                let card = cards.get(who).cloned().unwrap_or_else(|| PersonCard {
                    id: who.clone(),
                    name: crate::profiles::short(who),
                    avatar: None,
                    you: false,
                    following: reach_set.is_none(),
                    known: false,
                    follow_known: true,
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
    err
}

async fn hydrate_following_reasons(
    s: &NodeState,
    d: &pm_pubky::Discovery,
    viewer: &str,
    items: &mut [DiscoverItem],
) -> Option<String> {
    hydrate_reasons_inner(s, d, viewer, items, None).await
}

async fn hydrate_network_reasons(
    s: &NodeState,
    d: &pm_pubky::Discovery,
    viewer: &str,
    items: &mut [DiscoverItem],
) {
    if items.is_empty() {
        return;
    }
    let Ok(Ok(rs)) =
        tokio::time::timeout(Duration::from_secs(3), d.nexus().cached_reach_set(viewer, 2)).await
    else {
        return;
    };
    let set: HashSet<String> = rs.authors.into_iter().collect();
    if set.is_empty() {
        return;
    }
    let _ = hydrate_reasons_inner(s, d, viewer, items, Some(&set)).await;
}

pub(crate) fn clean_pinakes_err(ctx: &str, err: &pm_pubky::pinakes::PinakesError) -> String {
    tracing::warn!("{ctx}: {err}");
    if matches!(err, pm_pubky::pinakes::PinakesError::RateLimited { .. }) {
        "Pubky is busy (429). Wait a minute.".into()
    } else if matches!(
        err,
        pm_pubky::pinakes::PinakesError::Transport(e) if e.is_timeout()
    ) {
        "Pubky did not answer in time.".into()
    } else {
        "Pubky did not answer.".into()
    }
}

pub(crate) fn clean_nexus_err(ctx: &str, err: &pm_pubky::nexus::NexusError) -> String {
    pm_pubky::discovery::clean_nexus_error(ctx, err)
}

const DEAD_HS_TTL: Duration = Duration::from_secs(60);

async fn to_home_collections_with_cards(
    s: &Arc<NodeState>,
    pairs: Vec<(String, String)>,
    limit: usize,
    viewer: Option<&str>,
    pre_cards: Option<&HashMap<String, PersonCard>>,
) -> Result<(Vec<HomeCollection>, Option<String>), String> {
    if pairs.is_empty() {
        return Ok((Vec::new(), None));
    }
    let (live_pairs, mut skipped_pairs) = {
        let mut dead = s.dead_hs_cache.lock().expect("dead_hs_cache");
        dead.retain(|_, at| at.elapsed() < DEAD_HS_TTL);
        let (live, skipped): (Vec<_>, Vec<_>) =
            pairs.iter().cloned().partition(|(u, _)| !dead.contains_key(u));
        if live.is_empty() {
            (pairs, Vec::new())
        } else {
            (live, skipped)
        }
    };
    let mut answered_authors: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut failed_authors: Vec<String> = Vec::new();
    let mut any_failed = false;
    let mut unchecked_any = false;
    let mut live = Vec::new();
    let mut tally_batch = |batch: Vec<crate::shared::FollowedCollection>,
                           live: &mut Vec<crate::shared::FollowedCollection>| {
        for c in &batch {
            if !c.unchecked && (c.gone || c.note.as_deref().is_none_or(|n| n.contains("newer version"))) {
                answered_authors.insert(c.user.clone());
            }
        }
        for c in &batch {
            if !c.gone && !c.unchecked && c.note.as_deref().is_some_and(|n| !n.contains("newer version")) {
                any_failed = true;
                if !answered_authors.contains(&c.user) && !failed_authors.contains(&c.user) {
                    failed_authors.push(c.user.clone());
                }
            }
            if c.unchecked {
                unchecked_any = true;
            }
        }
        failed_authors.retain(|u| !answered_authors.contains(u));
        if !answered_authors.is_empty() || !failed_authors.is_empty() {
            let mut dead = s.dead_hs_cache.lock().expect("dead_hs_cache");
            for u in &answered_authors {
                dead.remove(u);
            }
            if !answered_authors.is_empty() && !failed_authors.is_empty() {
                if dead.len() > 500 {
                    dead.retain(|_, at| at.elapsed() < DEAD_HS_TTL);
                    if dead.len() > 500 {
                        dead.clear();
                    }
                }
                let now = Instant::now();
                for u in &failed_authors {
                    dead.insert(u.clone(), now);
                }
            }
        }
        live.extend(
            batch
                .into_iter()
                .filter(|c| !c.gone && !c.unchecked && c.note.is_none()),
        );
    };
    let cols =
        crate::shared::fetch_post_collections_limited(s, live_pairs, limit.saturating_mul(2).clamp(8, 24), 2)
            .await;
    tally_batch(cols, &mut live);
    if live.is_empty() && !skipped_pairs.is_empty() {
        let extra = crate::shared::fetch_post_collections_limited(
            s,
            std::mem::take(&mut skipped_pairs),
            limit.saturating_mul(2).clamp(8, 24),
            2,
        )
        .await;
        tally_batch(extra, &mut live);
    }
    let skipped_any = !skipped_pairs.is_empty();
    let had_failure = any_failed || unchecked_any || skipped_any;
    if live.is_empty() {
        if had_failure {
            return Err("Pubky did not answer.".into());
        }
        return Ok((Vec::new(), None));
    }
    let partial_err = had_failure.then(|| "Some of this could not be loaded.".to_string());
    let missing_owners: Vec<String> = live
        .iter()
        .map(|c| c.user.clone())
        .filter(|u| pre_cards.is_none_or(|m| !m.contains_key(u)))
        .collect();
    let extra_lookup = if missing_owners.is_empty() {
        crate::profiles::CardsLookup {
            cards: HashMap::new(),
            error: None,
        }
    } else {
        crate::profiles::cards_for_viewer_checked(s, &missing_owners, viewer).await
    };
    let merged_err = partial_err.or(extra_lookup.error);
    let mut out: Vec<HomeCollection> = live
        .into_iter()
        .map(|c| {
            let owner = pre_cards
                .and_then(|m| m.get(&c.user).cloned())
                .or_else(|| extra_lookup.cards.get(&c.user).cloned());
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
    Ok((out, merged_err))
}

#[cfg(test)]
async fn to_home_collections(
    s: &Arc<NodeState>,
    pairs: Vec<(String, String)>,
    limit: usize,
    viewer: Option<&str>,
) -> Result<Vec<HomeCollection>, String> {
    to_home_collections_with_cards(s, pairs, limit, viewer, None)
        .await
        .map(|(v, _)| v)
}

/// How many pages of collections one row reads at most ([`pm_pubky::nexus::STREAM_PAGE`] each):
/// music is rare among them, so the newest page alone may hold none.
const COLLECTION_PAGES: u32 = 6;

/// Public collections with music in them, newest first, as `(author, id)`: everyone's, or those
/// of the people `follower` follows, without `skip_author`'s. Nexus lists collections of
/// everything, so what counts is what is in them. `Err` when Nexus gave nothing at all, the
/// message beside the list when it failed later.
async fn music_collections(
    d: &pm_pubky::Discovery,
    follower: Option<&str>,
    skip_author: Option<&str>,
    want: usize,
) -> Result<(Vec<(String, String)>, Option<String>), String> {
    let mut pairs = Vec::new();
    let mut seen = HashSet::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
    for page in 0..COLLECTION_PAGES {
        let ask = d
            .nexus()
            .collections(follower, page * pm_pubky::nexus::STREAM_PAGE);
        let posts = match tokio::time::timeout_at(deadline, ask).await {
            Ok(Ok(posts)) => posts,
            failed => {
                let err = match failed {
                    Ok(Err(e)) => clean_nexus_err("nexus collections", &e),
                    _ => "Pubky did not answer in time.".to_string(),
                };
                return if pairs.is_empty() {
                    Err(err)
                } else {
                    Ok((pairs, Some(err)))
                };
            }
        };
        if posts.is_empty() {
            break;
        }
        for post in posts {
            if !pm_pubky::v1::holds_music(&post.details.content) {
                continue;
            }
            if let Some(pair) = crate::shared::parse_social_post(&post.details.uri) {
                if skip_author.is_none_or(|m| m != pair.0) && seen.insert(pair.clone()) {
                    pairs.push(pair);
                }
            }
        }
        if pairs.len() >= want {
            break;
        }
    }
    Ok((pairs, None))
}

use pm_pubky::discovery::ViewerFollowState;

async fn viewer_follow_state(
    s: &NodeState,
    d: &pm_pubky::Discovery,
    me: &str,
) -> Result<ViewerFollowState, String> {
    pm_pubky::discovery::viewer_follow_state(
        d.nexus(),
        me,
        crate::profiles::has_fresh_local_follow(s, me),
        Duration::from_secs(3),
    )
    .await
}

#[cfg(test)]
async fn build_following(
    s: &Arc<NodeState>,
    d: &Arc<pm_pubky::Discovery>,
    me: Option<String>,
    posts: Vec<String>,
    limit: usize,
) -> HomeSection {
    build_following_with_err(s, d, me, posts, None, limit).await
}

async fn build_following_with_err(
    s: &Arc<NodeState>,
    d: &Arc<pm_pubky::Discovery>,
    me: Option<String>,
    posts: Vec<String>,
    posts_err: Option<String>,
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
    let (res_items, res_cols) = tokio::join!(
        d.pinakes().search(&q_items),
        music_collections(d, Some(&me), Some(&me), limit)
    );
    let mut first_err: Option<String> = posts_err;
    let items_ok = res_items.is_ok();
    let listed: Vec<(Option<String>, DiscoverItem)> = match res_items {
        Ok(page) => {
            let acc = service_access(s);
            let lib = s.library.lock().expect("library poisoned");
            page.items
                .iter()
                .filter(|c| c.is_ok())
                .filter(|c| {
                    let kind = kind_of_card(c);
                    is_music(&kind) && crate::shared::parse_social_post(&c.uri).is_none()
                })
                .take((limit * 3).min(60))
                .map(|c| {
                    let id = c
                        .mbid
                        .clone()
                        .or_else(|| c.isrc.as_ref().map(|i| i.to_ascii_uppercase()));
                    (id, card_item(&acc, &lib, c))
                })
                .collect()
        }
        Err(e) => {
            if first_err.is_none() {
                first_err = Some(clean_pinakes_err("pinakes following items", &e));
            }
            Vec::new()
        }
    };
    let mut items = merge_same(listed);
    name_placeholders(s, &mut items).await;
    if let Some(err) = hydrate_following_reasons(s, d, &me, &mut items).await {
        if first_err.is_none() {
            first_err = Some(err);
        }
    }

    // When people you follow are short, go on with your 2-hop Web of Trust (`wot_2`), naming
    // taggers only when verified in `/v1/user/{me}/reach-set?depth=2` and with a profile name.
    let mut wot_refused = false;
    let mut wot_err: Option<String> = None;
    if items.len() < limit && items_ok {
        if pm_pubky::pinakes::is_wot_reach_refused(d.pinakes().base()) {
            wot_refused = true;
        } else {
            let q_wot = SearchQuery {
                reach: Some("wot_2".into()),
                viewer: Some(me.clone()),
                sort: Some("recent".into()),
                limit: Some(limit * 3),
                ..Default::default()
            };
            match d.pinakes().search(&q_wot).await {
                Ok(page) => {
                    let existing_uris: HashSet<String> = items
                        .iter()
                        .flat_map(|it| {
                            [
                                it.uri.to_lowercase(),
                                it.page.clone().unwrap_or_default().to_lowercase(),
                            ]
                        })
                        .collect();
                    let existing_ids: HashSet<String> =
                        items.iter().filter_map(|it| it.pinakes_id.clone()).collect();
                    let existing_titles: HashSet<(String, Option<String>)> = items
                        .iter()
                        .filter_map(|it| {
                            let t = it.title.as_deref().map(clean_title).filter(|t| !t.is_empty())?;
                            let a = it
                                .artist
                                .as_deref()
                                .map(|a| a.to_lowercase().trim().to_string())
                                .filter(|a| !a.is_empty());
                            Some((t, a))
                        })
                        .collect();
                    let net_listed: Vec<(Option<String>, DiscoverItem)> = {
                        let acc = service_access(s);
                        let lib = s.library.lock().expect("library poisoned");
                        page.items
                            .iter()
                            .filter(|c| c.is_ok())
                            .filter(|c| {
                                let kind = kind_of_card(c);
                                is_music(&kind) && crate::shared::parse_social_post(&c.uri).is_none()
                            })
                            .map(|c| {
                                let id = c
                                    .mbid
                                    .clone()
                                    .or_else(|| c.isrc.as_ref().map(|i| i.to_ascii_uppercase()));
                                (id, card_item(&acc, &lib, c))
                            })
                            .collect()
                    };
                    let mut net_items: Vec<DiscoverItem> = merge_same(net_listed)
                        .into_iter()
                        .filter(|it| {
                            let u_lo = it.uri.to_lowercase();
                            let p_lo = it.page.as_deref().unwrap_or("").to_lowercase();
                            if existing_uris.contains(&u_lo)
                                || (!p_lo.is_empty() && existing_uris.contains(&p_lo))
                                || it
                                    .pinakes_id
                                    .as_deref()
                                    .is_some_and(|pid| existing_ids.contains(pid))
                            {
                                return false;
                            }
                            if let Some(t) = it.title.as_deref().map(clean_title).filter(|t| !t.is_empty()) {
                                let a = it
                                    .artist
                                    .as_deref()
                                    .map(|a| a.to_lowercase().trim().to_string())
                                    .filter(|a| !a.is_empty());
                                if existing_titles.iter().any(|(et, ea)| {
                                    et == &t
                                        && match (&a, ea) {
                                            (Some(x), Some(y)) => x == y,
                                            _ => true,
                                        }
                                }) {
                                    return false;
                                }
                            }
                            true
                        })
                        .take(limit - items.len())
                        .collect();
                    name_placeholders(s, &mut net_items).await;
                    hydrate_network_reasons(s, d, &me, &mut net_items).await;
                    items.extend(net_items);
                }
                Err(e) if pm_pubky::pinakes::wot_reach_refused(&e) => {
                    pm_pubky::pinakes::remember_wot_reach_refused(d.pinakes().base());
                    wot_refused = true;
                }
                Err(e) => {
                    wot_err = Some(clean_pinakes_err("pinakes network items", &e));
                }
            }
        }
    }

    let mut seen_pairs: HashSet<(String, String)> = HashSet::new();
    let mut candidates: Vec<(String, String)> = Vec::new();
    match res_cols {
        Ok((list, partial_err)) => {
            if first_err.is_none() {
                first_err = partial_err;
            }
            for p in list {
                if p.0 != me && seen_pairs.insert(p.clone()) {
                    candidates.push(p);
                }
            }
        }
        Err(e) => {
            if first_err.is_none() {
                first_err = Some(e);
            }
        }
    }
    for raw in posts {
        if let Some(p) = crate::shared::parse_social_post(&raw) {
            if p.0 != me && seen_pairs.insert(p.clone()) {
                candidates.push(p);
            }
        }
    }
    // Bookmarks can be anyone's, and Nexus can be behind an unfollow made here: only collections
    // of people followed now are fetched or counted.
    let (collections, followed_any) = if candidates.is_empty() {
        (Vec::new(), false)
    } else {
        let authors: Vec<String> = candidates
            .iter()
            .map(|(u, _)| u.clone())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        let lookup = crate::profiles::cards_for_viewer_checked(s, &authors, Some(&me)).await;
        if first_err.is_none() {
            first_err = lookup.error;
        }
        let cards = lookup.cards;
        let filtered: Vec<(String, String)> = candidates
            .into_iter()
            .filter(|(author, _)| cards.get(author).is_some_and(|c| c.following))
            .collect();
        let any_followed = !filtered.is_empty();
        match to_home_collections_with_cards(s, filtered, limit, Some(&me), Some(&cards)).await {
            Ok((cols, partial_err)) => {
                if first_err.is_none() {
                    first_err = partial_err;
                }
                (cols, any_followed)
            }
            Err(e) => {
                if first_err.is_none() {
                    first_err = Some(e);
                }
                (Vec::new(), any_followed)
            }
        }
    };
    if items.is_empty() && collections.is_empty() {
        if let Some(err) = first_err {
            return HomeSection {
                section: "following".into(),
                error: Some(err),
                ..Default::default()
            };
        }
        let follow_state = if followed_any {
            ViewerFollowState::FollowsSomeone
        } else {
            match viewer_follow_state(s, d, &me).await {
                Ok(st) => st,
                Err(err) => {
                    return HomeSection {
                        section: "following".into(),
                        error: Some(err),
                        ..Default::default()
                    };
                }
            }
        };
        return match follow_state {
            ViewerFollowState::UserNotFound => HomeSection {
                section: "following".into(),
                note: Some("This account isn\u{2019}t on pubky.app yet (Nexus: user not found).".into()),
                ..Default::default()
            },
            ViewerFollowState::FollowsNobody => HomeSection {
                section: "following".into(),
                note: Some("This account follows nobody on Pubky yet.".into()),
                ..Default::default()
            },
            ViewerFollowState::FollowsSomeone => {
                if let Some(err) = wot_err {
                    return HomeSection {
                        section: "following".into(),
                        error: Some(err),
                        ..Default::default()
                    };
                }
                HomeSection {
                    section: "following".into(),
                    note: Some(if wot_refused {
                        "Nobody you follow has tagged music lately (this Pinakes server doesn\u{2019}t support My network yet).".into()
                    } else {
                        "Nobody you follow or in your network has tagged music lately.".into()
                    }),
                    ..Default::default()
                }
            }
        };
    }
    HomeSection {
        section: "following".into(),
        note: None,
        items,
        collections,
        partial: first_err.is_some(),
        ..Default::default()
    }
}

async fn build_new_collections_only(
    s: &Arc<NodeState>,
    d: &Arc<pm_pubky::Discovery>,
    me: Option<String>,
    limit: usize,
) -> HomeSection {
    let (pairs, mut first_err) = match music_collections(d, None, me.as_deref(), limit).await {
        Ok(res) => res,
        Err(e) => {
            return HomeSection {
                section: "new-collections".into(),
                error: Some(e),
                ..Default::default()
            };
        }
    };
    let collections = match to_home_collections_with_cards(s, pairs, limit, me.as_deref(), None).await {
        Ok((c, partial_err)) => {
            if first_err.is_none() {
                first_err = partial_err;
            }
            c
        }
        Err(e) => {
            return HomeSection {
                section: "new-collections".into(),
                error: Some(e),
                ..Default::default()
            };
        }
    };
    if collections.is_empty() {
        if let Some(err) = first_err {
            return HomeSection {
                section: "new-collections".into(),
                error: Some(err),
                ..Default::default()
            };
        }
    }
    HomeSection {
        section: "new-collections".into(),
        note: collections.is_empty().then(|| {
            "No public collections on Pubky yet. Share a collection or follow people on Pubky.".to_string()
        }),
        collections,
        partial: first_err.is_some(),
        ..Default::default()
    }
}

#[cfg(test)]
async fn build_similar_people(
    s: &Arc<NodeState>,
    d: &Arc<pm_pubky::Discovery>,
    me: Option<String>,
    tag_pairs: Vec<(String, String)>,
    limit: usize,
) -> HomeSection {
    build_similar_people_with_err(s, d, me, tag_pairs, None, limit).await
}

fn readable_item_reason(uri: &str, name: &str) -> String {
    if !name.is_empty() && !name.starts_with("http") && !name.starts_with("pubky://") && name != uri {
        format!("Also tagged {name}")
    } else {
        "Also tagged something you tagged".to_string()
    }
}

async fn build_similar_people_with_err(
    s: &Arc<NodeState>,
    d: &Arc<pm_pubky::Discovery>,
    me: Option<String>,
    tag_pairs: Vec<(String, String)>,
    seed_err: Option<String>,
    limit: usize,
) -> HomeSection {
    let Some(me_key) = me else {
        return HomeSection {
            section: "similar-people".into(),
            needs: Some("pubky".into()),
            note: Some(
                "Sign in with Pubky Ring and tag a few songs to find people with similar taste.".into(),
            ),
            ..Default::default()
        };
    };
    if tag_pairs.is_empty() {
        if let Some(err) = seed_err {
            return HomeSection {
                section: "similar-people".into(),
                error: Some(err),
                ..Default::default()
            };
        }
        return HomeSection {
            section: "similar-people".into(),
            note: Some(
                "Tag a few songs or follow people on Pubky so people with similar taste appear here.".into(),
            ),
            ..Default::default()
        };
    }
    let seeds = build_seeds_from_pairs(s, &tag_pairs);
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
    let ((direct_views, direct_err), pin_res) = tokio::join!(
        nexus_views_for_uris(d, &seed_uris),
        d.pinakes().search(&tag_query)
    );
    let mut first_err = direct_err;
    let mut extra_uris: Vec<String> = Vec::new();
    match pin_res {
        Ok(page) => {
            for c in page.items.into_iter().filter(|c| c.is_ok()).take(6) {
                if !direct_views.contains_key(&c.uri) {
                    if let Some(n) = c.name {
                        uri_names.entry(c.uri.clone()).or_insert(n);
                    }
                    extra_uris.push(c.uri);
                }
            }
        }
        Err(e) => {
            if first_err.is_none() {
                first_err = Some(clean_pinakes_err("pinakes similar tags", &e));
            }
        }
    }
    let (extra_views, extra_err) = if extra_uris.is_empty() {
        (HashMap::new(), None)
    } else {
        nexus_views_for_uris(d, &extra_uris).await
    };
    if first_err.is_none() {
        first_err = extra_err;
    }

    #[derive(Default)]
    struct Overlap {
        tags: Vec<String>,
        items: Vec<String>,
    }
    let mut by_person: HashMap<String, Overlap> = HashMap::new();
    let seed_uri_set: HashSet<&str> = seed_uris.iter().map(String::as_str).collect();
    for (uri, rv) in direct_views.into_iter().chain(extra_views) {
        let same_item = seed_uri_set.contains(uri.as_str());
        let item_label = uri_names
            .get(&uri)
            .map(|n| readable_item_reason(&uri, n))
            .unwrap_or_else(|| "Also tagged something you tagged".to_string());
        for tag in rv.tags {
            let shared_tag = seed_tag_set.contains(&tag.label);
            if !same_item && !shared_tag {
                continue;
            }
            for who in tag.taggers {
                if me_key == who || !crate::profiles::valid_id(&who) {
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
    if by_person.is_empty() {
        if let Some(err) = first_err {
            return HomeSection {
                section: "similar-people".into(),
                error: Some(err),
                ..Default::default()
            };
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
    let lookup = crate::profiles::cards_for_viewer_checked(s, &ids, Some(&me_key)).await;
    if first_err.is_none() {
        first_err = lookup.error;
    }
    let people: Vec<TastePerson> = ranked
        .into_iter()
        .map(|(id, o, _)| {
            let card = lookup.cards.get(&id).cloned().unwrap_or_else(|| PersonCard {
                id: id.clone(),
                name: crate::profiles::short(&id),
                avatar: None,
                you: false,
                following: false,
                known: false,
                follow_known: false,
            });
            let reason = if !o.tags.is_empty() {
                let list: Vec<String> = o.tags.iter().take(2).map(|t| format!("#{t}")).collect();
                format!("Tagged {} too", list.join(" and "))
            } else if let Some(line) = o.items.first() {
                line.clone()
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
        partial: first_err.is_some(),
        ..Default::default()
    }
}

/// `GET /v1/discover/explore/{section}`: one Explore/Discover section (`tags`,
/// `new-collections`, `following`, `similar-people`, `trending-songs`, `trending-albums`,
/// `trending-artists`, `concerts`, `podcasts`, `new`), cached per caller.
pub(crate) async fn explore_section(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<crate::accounts::Caller>,
    Path(section): Path<String>,
    Query(q): Query<HomeQuery>,
) -> Result<Json<HomeSection>, ApiError> {
    if !matches!(
        section.as_str(),
        "tags"
            | "new-collections"
            | "following"
            | "similar-people"
            | "trending-songs"
            | "trending-albums"
            | "trending-artists"
            | "concerts"
            | "podcasts"
            | "new"
    ) {
        return Err(ApiError::not_found(format!("no Explore section {section}")));
    }
    let default_limit = if section == "tags" { 24 } else { 8 };
    let limit = q.limit.unwrap_or(default_limit).clamp(1, 60);
    let q = HomeQuery {
        limit: Some(limit),
        window: q.window.filter(|w| !w.is_empty()),
        ..HomeQuery::default()
    };
    Ok(Json(cached_section_for(&s, &caller, &section, &q).await))
}

/// `GET /v1/discover/explore`: tags, new collections, activity from people you follow, and people
/// with similar taste for Discover / empty Search (accessible to listeners with their own data),
/// backed by the same per-caller 60 s section cache.
pub(crate) async fn explore(
    State(s): State<Arc<NodeState>>,
    Extension(caller): Extension<crate::accounts::Caller>,
) -> ApiResult<DiscoverExplore> {
    let q_tags = HomeQuery {
        limit: Some(24),
        ..Default::default()
    };
    let q_row = HomeQuery {
        limit: Some(8),
        ..Default::default()
    };
    let (following, collections, tags, people) = tokio::join!(
        cached_section_for(&s, &caller, "following", &q_row),
        cached_section_for(&s, &caller, "new-collections", &q_row),
        cached_section_for(&s, &caller, "tags", &q_tags),
        cached_section_for(&s, &caller, "similar-people", &q_row),
    );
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

    fn item_at(uri: &str, title: Option<&str>, artist: Option<&str>) -> DiscoverItem {
        DiscoverItem {
            uri: uri.into(),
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
            ..Default::default()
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
            (
                None,
                item_at("https://x/1", Some("Bohemian Rhapsody - Remastered 2011"), None),
            ),
            (
                Some("b1a9".into()),
                item_at("https://x/2", Some("Bohemian Rhapsody"), Some("Queen")),
            ),
            (
                None,
                item_at("https://x/3", Some("Bohemian Rhapsody"), Some("Queen")),
            ),
            (
                Some("b1a9".into()),
                item_at("https://x/4", Some("Bohemian Rhapsody (Live Aid)"), Some("Queen")),
            ),
            (
                None,
                item_at(
                    "https://x/5",
                    Some("Bohemian Rhapsody"),
                    Some("Panic! At The Disco"),
                ),
            ),
            (None, item_at("https://x/6", Some("Das Boot"), Some("Sefa"))),
            (None, item_at("https://x/7", Some("Das Boot"), Some("Sefa"))),
        ]);
        let shown: Vec<(Option<&str>, Option<&str>, u32)> = merged
            .iter()
            .map(|i| (i.title.as_deref(), i.artist.as_deref(), i.versions))
            .collect();
        assert_eq!(
            shown,
            vec![
                (Some("Bohemian Rhapsody - Remastered 2011"), None, 0),
                (Some("Bohemian Rhapsody"), Some("Queen"), 1),
                (Some("Bohemian Rhapsody"), Some("Queen"), 0),
                (Some("Bohemian Rhapsody"), Some("Panic! At The Disco"), 0),
                (Some("Das Boot"), Some("Sefa"), 0),
                (Some("Das Boot"), Some("Sefa"), 0),
            ]
        );
    }
}

#[cfg(test)]
mod social_tests {
    use super::*;
    use axum::response::IntoResponse;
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
        let asked: Arc<std::sync::Mutex<Vec<String>>> = Default::default();
        let noted = asked.clone();
        let mock = Router::new()
            .route(
                "/v1/search",
                get(
                    |uri: axum::http::Uri, Query(q): Query<HashMap<String, String>>| async move {
                        noted.lock().unwrap().push(uri.query().unwrap_or_default().into());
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
                    },
                ),
            )
            .route(
                "/nexus/v0/stream/posts",
                get(|| async { Json(serde_json::json!([])) }),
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
            )
            .layer(axum::middleware::from_fn(crate::tests::pinakes_search_parameters));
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
        }
        assert!(
            owner_taste_seeds(&s).await.is_empty(),
            "file genres must never become taste seeds (D3)"
        );
        {
            let lib = s.library.lock().unwrap();
            lib.add_tag("0035WKVKQDHSM", SONG_URI, "dub", 1).unwrap();
            lib.mark_tag_synced("0035WKVKQDHSM", 10).unwrap();
        }

        let d = s.discovery().unwrap();
        let fol = build_following(&s, &d, Some(ME.into()), Vec::new(), 12).await;
        assert_eq!(fol.items.len(), 1);
        assert_eq!(fol.items[0].reason.as_deref(), Some("tagged #dub by Ana"));
        assert_eq!(fol.items[0].actor.as_ref().map(|a| a.name.as_str()), Some("Ana"));

        let seeds = owner_taste_seeds(&s).await;
        let sim = build_similar_people(&s, &d, Some(ME.into()), seeds, 12).await;
        assert!(!sim.people.is_empty(), "{sim:?}");
        let by_tag = "tags=dub&sort=recent&referenced=true&limit=10".to_string();
        assert!(asked.lock().unwrap().contains(&by_tag), "{asked:?}");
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

    /// Nexus lists collections of everything, most without music: those with some fill the rows,
    /// also when they come after a page of others. With none the rows say so in their own words,
    /// and only an unanswered request is an error.
    #[tokio::test]
    async fn collections_rows_show_the_collections_with_music_nexus_lists() {
        use std::sync::atomic::{AtomicU32, Ordering};
        let _home_lock = crate::tests::HOME_TEST_LOCK.lock().await;
        const ME: &str = "wgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const ANA: &str = "bgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const BEN: &str = "ngjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        let id = |n: i64| pm_pubky::ids::timestamp_id(1_792_552_000_000_000 + n * 1_000_000);
        let a_post = format!("pubky://{BEN}/pub/social/v1/posts/{}", id(0));
        let listed: Arc<std::sync::Mutex<Vec<serde_json::Value>>> = Arc::default();
        // Pages from this place on answer 503
        let fails_from = Arc::new(AtomicU32::new(u32::MAX));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mock = Router::new()
            .route(
                "/v1/search",
                get(|| async { Json(serde_json::json!({"items": []})) }),
            )
            .route(
                "/nexus/v0/stream/posts",
                get({
                    let (listed, fails_from) = (listed.clone(), fails_from.clone());
                    move |Query(q): Query<HashMap<String, String>>| async move {
                        let skip: u32 = q.get("skip").and_then(|s| s.parse().ok()).unwrap_or(0);
                        if skip >= fails_from.load(Ordering::SeqCst) {
                            return axum::http::StatusCode::SERVICE_UNAVAILABLE.into_response();
                        }
                        let posts = listed.lock().unwrap().clone();
                        crate::tests::nexus_posts(&q, &posts, ME, &[ANA])
                    }
                }),
            )
            .route(
                "/nexus/v0/user/{id}",
                get(|| async {
                    Json(
                        serde_json::json!({"details": {"id": ME, "name": "Me", "links": []},
                        "counts": {"followers": 0, "following": 1}}),
                    )
                }),
            )
            .route(
                "/nexus/v0/stream/users/by_ids",
                post(|| async {
                    Json(serde_json::json!([
                        {"details": {"id": ANA, "name": "Ana", "links": []},
                            "relationship": {"following": true, "followed_by": false}},
                        {"details": {"id": BEN, "name": "Ben", "links": []},
                            "relationship": {"following": false, "followed_by": false}}
                    ]))
                }),
            )
            .layer(axum::middleware::from_fn(crate::tests::pinakes_search_parameters));
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let pubky = pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s = crate::tests::state_with(dir.path(), Some("owner-tok"), pubky).await;
        s.set_contact("test@example.org").unwrap();
        s.set_test_owner(Some(ME));
        let app = crate::router(s.clone());
        // Every collection can be read: what a row shows is what it picked from Nexus's list
        let reader = Arc::new(
            |key: &str, id: &str| -> Result<pm_pubky::schemas::Playlist, ApiError> {
                Ok(pm_pubky::schemas::Playlist::new(
                    format!("{key} {id}"),
                    None,
                    None,
                    Vec::new(),
                ))
            },
        );
        let read = |uri: &'static str| {
            let app = app.clone();
            invalidate_all();
            crate::shared::MOCK_READ_ONE.scope(reader.clone(), async move {
                let ask = axum::http::Request::builder()
                    .uri(uri)
                    .header("authorization", "Bearer owner-tok")
                    .body(axum::body::Body::empty())
                    .unwrap();
                let resp = tower::ServiceExt::oneshot(app, ask).await.unwrap();
                let body = http_body_util::BodyExt::collect(resp.into_body()).await.unwrap();
                serde_json::from_slice::<serde_json::Value>(&body.to_bytes()).unwrap()
            })
        };
        let names = |row: &serde_json::Value| {
            let mut v: Vec<String> = row["collections"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|c| c["name"].as_str().unwrap().to_string())
                .collect();
            v.sort();
            v
        };

        // Posts only, more than one page of them, and an empty one: no music
        let mut without: Vec<serde_json::Value> = (1..=60)
            .map(|n| crate::tests::nexus_collection(ANA, &id(n), &[&a_post]))
            .collect();
        without.push(crate::tests::nexus_collection(ANA, &id(61), &[]));
        *listed.lock().unwrap() = without.clone();
        let explore = read("/v1/discover/explore").await;
        for (row, note) in [
            (
                read("/v1/home/following").await,
                "Nobody you follow or in your network has tagged music lately.",
            ),
            (
                explore["following"].clone(),
                "Nobody you follow or in your network has tagged music lately.",
            ),
            (
                read("/v1/home/new-collections").await,
                "No public collections on Pubky yet. Share a collection or follow people on Pubky.",
            ),
            (
                explore["collections"].clone(),
                "No public collections on Pubky yet. Share a collection or follow people on Pubky.",
            ),
        ] {
            assert!(row["error"].is_null() && row["partial"].is_null(), "{row}");
            assert_eq!(row["note"].as_str(), Some(note), "{row}");
            assert!(names(&row).is_empty(), "{row}");
        }

        // Three with music behind them all: Ana's, whom I follow, Ben's and my own
        let (ana, ben, mine) = (id(71), id(72), id(73));
        let mut all = without;
        all.extend([
            crate::tests::nexus_collection(
                ANA,
                &ana,
                &[&a_post, "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC"],
            ),
            crate::tests::nexus_collection(BEN, &ben, &["https://tidal.com/browse/track/50850120"]),
            crate::tests::nexus_collection(
                ME,
                &mine,
                &["https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69"],
            ),
        ]);
        *listed.lock().unwrap() = all.clone();
        let (ana, ben) = (format!("{ANA} {ana}"), format!("{BEN} {ben}"));
        let explore = read("/v1/discover/explore").await;
        for (row, want) in [
            (read("/v1/home/following").await, vec![ana.clone()]),
            (explore["following"].clone(), vec![ana.clone()]),
            (
                read("/v1/home/new-collections").await,
                vec![ana.clone(), ben.clone()],
            ),
            (explore["collections"].clone(), vec![ana.clone(), ben.clone()]),
        ] {
            assert_eq!(names(&row), want, "{row}");
            assert!(row["error"].is_null() && row["partial"].is_null(), "{row}");
        }

        // Hers behind more of Ben's than a row reads: the people I follow are asked for by
        // themselves, and "New collections" stops looking
        let mut behind: Vec<serde_json::Value> = (101..=400)
            .map(|n| crate::tests::nexus_collection(BEN, &id(n), &[&a_post]))
            .collect();
        behind.extend(all.iter().rev().nth(2).cloned());
        *listed.lock().unwrap() = behind;
        let row = read("/v1/home/following").await;
        assert_eq!(names(&row), vec![ana.clone()], "{row}");
        let row = read("/v1/home/new-collections").await;
        assert!(row["note"].is_string() && row["error"].is_null(), "{row}");

        // The second page fails: what the first one had stays, marked as incomplete
        all.rotate_right(3);
        *listed.lock().unwrap() = all;
        fails_from.store(50, Ordering::SeqCst);
        for (uri, want) in [
            ("/v1/home/following", vec![ana.clone()]),
            ("/v1/home/new-collections", vec![ana, ben]),
        ] {
            let row = read(uri).await;
            assert_eq!(names(&row), want, "{uri}: {row}");
            assert!(row["error"].is_null() && row["partial"] == true, "{uri}: {row}");
        }

        // Nexus doesn't answer at all: the error, not "none yet"
        fails_from.store(0, Ordering::SeqCst);
        for uri in ["/v1/home/following", "/v1/home/new-collections"] {
            let row = read(uri).await;
            assert_eq!(row["error"], "Pubky did not answer.", "{uri}: {row}");
            assert!(row["note"].is_null(), "{uri}: {row}");
        }
        invalidate_all();
    }

    #[tokio::test]
    async fn social_errors_follow_checks_and_no_raw_uri_reasons() {
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const STRANGER: &str = "agjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const UNINDEXED_URI: &str = "https://tidal.com/browse/track/424242";

        // Upstream failing: Pinakes 503 and Nexus 503 must set `error`, not empty "nothing there" notes
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mock = Router::new()
            .route(
                "/v1/search",
                get(|Query(q): Query<HashMap<String, String>>| async move {
                    if q.get("reach").map(String::as_str) == Some("following") {
                        return Json(serde_json::json!({
                            "items": [{
                                "id": "pl1",
                                "uri": "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M",
                                "status": "ok",
                                "type": "MusicPlaylist",
                                "name": "Followed External Playlist"
                            }]
                        }))
                        .into_response();
                    }
                    (axum::http::StatusCode::BAD_GATEWAY, "pinakes down").into_response()
                }),
            )
            .route(
                "/nexus/v0/stream/posts",
                get(|| async { (axum::http::StatusCode::SERVICE_UNAVAILABLE, "nexus down") }),
            )
            .route(
                "/nexus/v0/resource/by-uri",
                get(|| async {
                    Json(serde_json::json!({
                        "resource": {"id": "r1", "uri": UNINDEXED_URI},
                        "tags": [{"label": "ambient", "taggers": [STRANGER], "taggers_count": 1}]
                    }))
                }),
            )
            .route(
                "/nexus/v0/stream/users/by_ids",
                post(|Json(b): Json<serde_json::Value>| async move {
                    let ids: Vec<String> = serde_json::from_value(b["user_ids"].clone()).unwrap();
                    let list: Vec<_> = ids
                        .into_iter()
                        .map(|id| {
                            serde_json::json!({
                                "details": {"id": id, "name": "Stranger", "links": []},
                                "relationship": {"following": false, "followed_by": false}
                            })
                        })
                        .collect();
                    Json(list)
                }),
            )
            .layer(axum::middleware::from_fn(crate::tests::pinakes_search_parameters));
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
        let d = s.discovery().unwrap();

        // Non-post_uri playlist tagged by a followed person stays in following.items
        let fol = build_following(
            &s,
            &d,
            Some(ME.into()),
            vec![format!("pubky://{STRANGER}/pub/social/v1/posts/0000000000001")],
            12,
        )
        .await;
        assert_eq!(fol.items.len(), 1);
        assert_eq!(fol.items[0].kind, "playlist");
        assert!(fol.collections.is_empty());

        // New collections returns error when Nexus fails (not empty "No public collections yet")
        let nc = build_new_collections_only(&s, &d, Some(ME.into()), 12).await;
        assert!(nc.error.is_some(), "{nc:?}");
        assert!(nc.note.is_none(), "{nc:?}");

        // Unsigned-in with tags returns needs=pubky (never recommends self)
        let signed_out =
            build_similar_people(&s, &d, None, vec![(UNINDEXED_URI.into(), "other".into())], 12).await;
        assert_eq!(signed_out.needs.as_deref(), Some("pubky"));

        // Reason never exposes raw https:// link when URI isn't a local track
        let sim = build_similar_people(
            &s,
            &d,
            Some(ME.into()),
            vec![(UNINDEXED_URI.into(), "other".into())],
            12,
        )
        .await;
        assert_eq!(sim.people.len(), 1, "{sim:?}");
        assert!(!sim.people[0].reason.contains("https://"), "{sim:?}");
        let reason = sim.people[0].reason.clone();
        assert!(!reason.contains("https://"), "{sim:?}");
        assert_eq!(reason, "Also tagged something you tagged");

        // Owner profile cache isolates signed-out None from signed-in Some(ME) + honors viewer-scoped local_follow
        s.set_test_owner(None);
        let c_out = crate::profiles::cards_for_viewer(&s, &[STRANGER.into()], None).await;
        assert!(!c_out[STRANGER].following);
        // Legacy unscoped `profiles.follow.<target>` is ignored (Rule 1 / f M4)
        s.library
            .lock()
            .unwrap()
            .set_setting(
                &format!("profiles.follow.{STRANGER}"),
                &format!("1:{}", pm_library::db::now_unix()),
            )
            .unwrap();
        s.set_test_owner(Some(ME));
        let c_legacy = crate::profiles::cards_for_viewer(&s, &[STRANGER.into()], Some(ME)).await;
        assert!(
            !c_legacy[STRANGER].following,
            "legacy unscoped follow must be ignored"
        );

        // Viewer-scoped `profiles.follow.<viewer>.<target>` applies ONLY to that viewer (<1h TTL)
        s.library
            .lock()
            .unwrap()
            .set_setting(
                &format!("profiles.follow.{ME}.{STRANGER}"),
                &format!("1:{}", pm_library::db::now_unix()),
            )
            .unwrap();
        let c_in = crate::profiles::cards_for_viewer(&s, &[STRANGER.into()], Some(ME)).await;
        assert!(c_in[STRANGER].following);
        assert!(c_in[STRANGER].follow_known);

        // Unread/unopened listener home tags trigger live sync rather than empty cache
        let (stale_entries, unread) = crate::personal_tags::cached_state(&s, ME).unwrap();
        assert!(stale_entries.is_empty());
        assert!(unread, "unopened listener copy must trigger live tag sync");

        // Mixed 404 (gone) + homeserver read failure returns Err (never cached as empty)
        let valid_post_id = pm_pubky::ids::timestamp_id(1_734_900_000_000_000);
        let missed = to_home_collections(
            &s,
            vec![
                (STRANGER.into(), "0000000000001".into()),
                (STRANGER.into(), valid_post_id),
            ],
            8,
            Some(ME),
        )
        .await;
        assert!(missed.is_err(), "{missed:?}");
    }

    #[tokio::test]
    async fn following_filters_pinakes_and_bookmarks_nexus_unknown_and_genre_seeds() {
        use axum::{
            routing::{get, post},
            Json, Router,
        };
        use std::sync::atomic::{AtomicBool, Ordering};

        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const ANA: &str = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
        const STRANGER: &str = "agjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const SONG_URI: &str = "https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69";

        let ana_pin_id = pm_pubky::ids::timestamp_id(1_792_540_810_000_000);
        let stranger_pin_id = pm_pubky::ids::timestamp_id(1_792_540_811_000_000);
        let ana_bm_id = pm_pubky::ids::timestamp_id(1_792_540_812_000_000);
        let stranger_bm_id = pm_pubky::ids::timestamp_id(1_792_540_813_000_000);

        let nexus_down = Arc::new(AtomicBool::new(false));
        let users_down = Arc::new(AtomicBool::new(false));
        let pinakes_down = Arc::new(AtomicBool::new(false));
        let resource_down = Arc::new(AtomicBool::new(false));
        let two_pages = Arc::new(AtomicBool::new(false));
        let nexus_down_c = nexus_down.clone();
        let users_down_c = users_down.clone();
        let pinakes_down_c = pinakes_down.clone();
        let resource_down_c = resource_down.clone();
        let two_pages_c = two_pages.clone();
        let ana_bm_u = format!("pubky://{ANA}/pub/social/v1/posts/{ana_bm_id}");
        let stranger_bm_u = format!("pubky://{STRANGER}/pub/social/v1/posts/{stranger_bm_id}");

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mock = Router::new()
            .route(
                "/v1/search",
                get({
                    let pd = pinakes_down_c.clone();
                    move || {
                        let pd = pd.clone();
                        async move {
                            if pd.load(Ordering::SeqCst) {
                                return (axum::http::StatusCode::BAD_GATEWAY, "pinakes down").into_response();
                            }
                            Json(serde_json::json!({"items": []})).into_response()
                        }
                    }
                }),
            )
            .route(
                "/nexus/v0/resource/by-uri",
                get({
                    let rd = resource_down_c.clone();
                    move || {
                        let rd = rd.clone();
                        async move {
                            if rd.load(Ordering::SeqCst) {
                                return (axum::http::StatusCode::BAD_GATEWAY, "nexus resource down").into_response();
                            }
                            Json(serde_json::json!({
                                "resource": {"id": "r1", "uri": SONG_URI},
                                "tags": [{"label": "dub", "taggers": [ANA], "taggers_count": 1}]
                            }))
                            .into_response()
                        }
                    }
                }),
            )
            .route(
                "/nexus/v0/stream/posts",
                get(move |Query(q): Query<HashMap<String, String>>| async move {
                    let ana = crate::tests::nexus_collection(ANA, &ana_pin_id, &[SONG_URI]);
                    // Nexus is behind an unfollow: it still counts the stranger as followed
                    let stranger = crate::tests::nexus_collection(STRANGER, &stranger_pin_id, &[SONG_URI]);
                    let posts = if two_pages_c.load(Ordering::SeqCst) {
                        // A first page without music: the row must go on to the second (`t 9`)
                        let empty = crate::tests::nexus_collection(ANA, "0035WKVKQDHSM", &[]);
                        let mut v = vec![empty; 50];
                        v.push(ana);
                        v
                    } else {
                        vec![ana, stranger]
                    };
                    crate::tests::nexus_posts(&q, &posts, ME, &[ANA, STRANGER])
                }),
            )
            .route(
                "/nexus/v0/stream/users/by_ids",
                post({
                    let nd = nexus_down_c.clone();
                    let ud = users_down_c.clone();
                    move |Json(b): Json<serde_json::Value>| {
                        let nd = nd.clone();
                        let ud = ud.clone();
                        async move {
                            if nd.load(Ordering::SeqCst) || ud.load(Ordering::SeqCst) {
                                return (axum::http::StatusCode::BAD_GATEWAY, "nexus down").into_response();
                            }
                            let ids: Vec<String> = serde_json::from_value(b["user_ids"].clone()).unwrap();
                            let list: Vec<_> = ids
                                .into_iter()
                                .map(|id| {
                                    let fol = id == ANA;
                                    let name = if fol { "Ana" } else { "Carl" };
                                    serde_json::json!({
                                        "details": {"id": id, "name": name, "links": []},
                                        "relationship": {"following": fol, "followed_by": false}
                                    })
                                })
                                .collect();
                            Json(list).into_response()
                        }
                    }
                }),
            )
            .route(
                "/nexus/v0/user/{id}",
                get({
                    let nd = nexus_down_c.clone();
                    move || {
                        let nd = nd.clone();
                        async move {
                            if nd.load(Ordering::SeqCst) {
                                return (axum::http::StatusCode::BAD_GATEWAY, "nexus down").into_response();
                            }
                            Json(serde_json::json!({"details": {"id": ME, "name": "Me", "links": []}, "counts": {"followers": 0, "following": 0}})).into_response()
                        }
                    }
                }),
            )
            .layer(axum::middleware::from_fn(
                crate::tests::pinakes_search_parameters,
            ));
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
        let d = s.discovery().unwrap();

        let fetched_authors = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let reader = Arc::new({
            let fetched_authors = fetched_authors.clone();
            move |key: &str, id: &str| -> Result<pm_pubky::schemas::Playlist, ApiError> {
                fetched_authors.lock().unwrap().push(format!("{key}:{id}"));
                let mut p = pm_pubky::schemas::Playlist::new(format!("Mix {id}"), None, None, Vec::new());
                p.updated_at = 100;
                Ok(p)
            }
        });

        let fol = crate::shared::MOCK_READ_ONE
            .scope(reader.clone(), async {
                build_following(
                    &s,
                    &d,
                    Some(ME.into()),
                    vec![ana_bm_u.clone(), stranger_bm_u.clone()],
                    12,
                )
                .await
            })
            .await;
        assert_eq!(
            fol.collections.len(),
            2,
            "only Ana's Nexus & bookmark collections allowed: {fol:?}"
        );
        assert!(fol
            .collections
            .iter()
            .all(|c| c.user == ANA && c.reason.as_deref() == Some("shared by Ana")));
        assert!(
            !fetched_authors
                .lock()
                .unwrap()
                .iter()
                .any(|k| k.starts_with(STRANGER)),
            "unfollowed author must never even be fetched: {:?}",
            *fetched_authors.lock().unwrap()
        );

        // Separate per-route failure tests (`t 4`, `t 7`):
        // (1) ONLY users/by_ids down -> `following` returns error (and no note), recovers when back up
        let caller = crate::accounts::Caller {
            role: crate::accounts::Role::Owner,
            key: None,
        };
        s.set_test_owner(Some(ME));
        users_down.store(true, Ordering::SeqCst);
        let fol_users_down = crate::accounts::ASKING
            .scope(crate::accounts::Who::Owner, async {
                cached_section_for(&s, &caller, "following", &HomeQuery::default()).await
            })
            .await;
        assert!(
            fol_users_down.error.is_some() && fol_users_down.note.is_none(),
            "{fol_users_down:?}"
        );
        users_down.store(false, Ordering::SeqCst);

        // The row reads Nexus's second page when the first has no music (`t 9`)
        two_pages.store(true, Ordering::SeqCst);
        let fol_p2 = crate::shared::MOCK_READ_ONE
            .scope(reader.clone(), async {
                build_following(&s, &d, Some(ME.into()), Vec::new(), 1).await
            })
            .await;
        two_pages.store(false, Ordering::SeqCst);
        assert!(
            fol_p2.collections.iter().any(|c| c.user == ANA),
            "must read page 2 when page 1 has no music (`t 9`): {fol_p2:?}"
        );

        // (2) resource/by-uri + pinakes down -> `similar-people` returns error (no note), error text checked directly (`t 7`)
        s.library
            .lock()
            .unwrap()
            .add_tag("0035WKVKQDHSN", SONG_URI, "dub", 1)
            .unwrap();
        s.library
            .lock()
            .unwrap()
            .mark_tag_synced("0035WKVKQDHSN", 10)
            .unwrap();
        pinakes_down.store(true, Ordering::SeqCst);
        resource_down.store(true, Ordering::SeqCst);
        let sim_all_down = crate::accounts::ASKING
            .scope(crate::accounts::Who::Owner, async {
                cached_section_for(&s, &caller, "similar-people", &HomeQuery::default()).await
            })
            .await;
        let sim_err = sim_all_down
            .error
            .as_deref()
            .expect("similar-people must have error when everything is down");
        assert!(sim_all_down.note.is_none(), "{sim_all_down:?}");
        assert_eq!(
            sim_err, "Pubky did not answer.",
            "Nexus error text is normalized (`t 7`): {sim_err}"
        );
        pinakes_down.store(false, Ordering::SeqCst);
        resource_down.store(false, Ordering::SeqCst);

        // (3) users/by_ids down while resource works -> follow_known = false with partial, recovers on next request
        s.profile_cache.lock().unwrap().clear();
        users_down.store(true, Ordering::SeqCst);
        let sim_down = crate::accounts::ASKING
            .scope(crate::accounts::Who::Owner, async {
                cached_section_for(&s, &caller, "similar-people", &HomeQuery::default()).await
            })
            .await;
        assert!(sim_down.partial, "{sim_down:?}");
        assert!(
            sim_down.people.iter().all(|p| !p.card.follow_known),
            "unknown Follow when Nexus fails: {sim_down:?}"
        );
        users_down.store(false, Ordering::SeqCst);
        let sim_ok = crate::accounts::ASKING
            .scope(crate::accounts::Who::Owner, async {
                cached_section_for(&s, &caller, "similar-people", &HomeQuery::default()).await
            })
            .await;
        assert!(!sim_ok.partial && sim_ok.error.is_none(), "{sim_ok:?}");
        assert!(
            sim_ok.people.iter().any(|p| p.card.follow_known),
            "recovered follow_known: {sim_ok:?}"
        );

        // Follow note viewer scoping & 2-hour expiry (`t 12`): another viewer or 2h-old note is ignored
        {
            const OTHER_VIEWER: &str = "ogjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
            s.set_test_owner(Some(OTHER_VIEWER));
            s.library
                .lock()
                .unwrap()
                .set_setting(
                    &format!("profiles.follow.{OTHER_VIEWER}.{ANA}"),
                    &format!("0:{}", pm_library::db::now_unix()),
                )
                .unwrap();
            s.set_test_owner(Some(ME));
            // Note for ANA by ME expired 2 hours ago -> ignored, so Nexus still reports ANA as followed
            s.library
                .lock()
                .unwrap()
                .set_setting(
                    &format!("profiles.follow.{ME}.{ANA}"),
                    &format!("0:{}", pm_library::db::now_unix() - 7200),
                )
                .unwrap();
        }
        let cards_note = crate::profiles::cards_for_viewer_checked(&s, &[ANA.into()], Some(ME)).await;
        assert!(
            cards_note.cards.get(ANA).is_some_and(|c| c.following),
            "other viewer's note and 2h-old expired note must not override Nexus: {cards_note:?}"
        );

        // Unpublished tags & published file-genre tags never enter owner_taste_seeds_checked (f M5, M6, t 10).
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
                canonical: Some((
                    pm_model::MusicUri::parse(SONG_URI).unwrap(),
                    pm_model::Confidence::ConfirmedByUser,
                )),
                replaygain_track_gain_db: None,
                replaygain_album_gain_db: None,
                genres: vec!["Krautrock".into()],
            };
            lib.upsert_track(&tr).unwrap();
            // Unsynced tag: excluded even though non-genre
            lib.add_tag("0035WKVKQDHZ1", SONG_URI, "unsynced-tag", 1).unwrap();
            // Turn genre_tags ON, publish genres, mark them synced + mark a real non-genre tag synced
            lib.set_setting(crate::tags::GENRE_TAGS_KEY, "1").unwrap();
            crate::tags::publish_genres(&lib).unwrap();
            let g_row = lib
                .list_tags(Some(SONG_URI))
                .unwrap()
                .into_iter()
                .find(|t| t.label == "krautrock")
                .unwrap();
            lib.mark_tag_synced(&g_row.id, 10).unwrap();
            lib.add_tag("0035WKVKQDHZ2", SONG_URI, "dub", 2).unwrap();
            lib.mark_tag_synced("0035WKVKQDHZ2", 10).unwrap();
        }

        let seeds = owner_taste_seeds_checked(&s).await.unwrap();
        assert_eq!(
            seeds,
            vec![(SONG_URI.to_string(), "dub".to_string())],
            "only published non-genre tags become taste seeds"
        );
    }

    #[tokio::test]
    async fn r3_genre_2000_songs_listener_dedup_waiting_tags_and_dead_hs_cache() {
        use axum::{routing::get, Json, Router};
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        let _home_lock = crate::tests::HOME_TEST_LOCK.lock().await;

        // 1. 2,000 tagged songs whose NEWEST tags are their own file genres ("rock") and 3 OLDER own
        // labels: own labels become seeds, file genres excluded, at most 200 lookups (`f M2`, Tests #2).
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state_with(dir.path(), None, pm_pubky::config::PmPubkyConfig::default()).await;
        {
            let lib = s.library.lock().unwrap();
            let own_labels = ["ownone", "owntwo", "ownthree"];
            for (j, lbl) in own_labels.iter().enumerate() {
                let mbid = format!("11111111-0000-4000-8000-{j:012}");
                let uri = format!("https://musicbrainz.org/recording/{mbid}");
                let tr = pm_model::Track {
                    id: None,
                    title: format!("Own {j}"),
                    artists: vec![],
                    album: None,
                    track_no: None,
                    disc_no: None,
                    duration_ms: None,
                    file: pm_model::AudioFile {
                        path: dir.path().join(format!("o{j}.flac")),
                        size_bytes: 1,
                        mtime_unix: 0,
                        container: "flac".into(),
                        format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                        duration_ms: None,
                    },
                    recording_mbid: None,
                    isrc: None,
                    acoustid: None,
                    canonical: Some((
                        pm_model::MusicUri::parse(&uri).unwrap(),
                        pm_model::Confidence::ConfirmedByUser,
                    )),
                    replaygain_track_gain_db: None,
                    replaygain_album_gain_db: None,
                    genres: vec!["Rock".into()],
                };
                lib.upsert_track(&tr).unwrap();
                let tid = pm_pubky::ids::timestamp_id(1_700_000_000_000_000 + j as i64 * 10);
                lib.add_tag(&tid, &uri, lbl, j as i64 + 1).unwrap();
                lib.mark_tag_synced(&tid, 10).unwrap();
            }
            for i in 0..2000usize {
                let mbid = format!("00000000-0000-4000-8000-{i:012}");
                let uri = format!("https://musicbrainz.org/recording/{mbid}");
                let tr = pm_model::Track {
                    id: None,
                    title: format!("Song {i}"),
                    artists: vec![],
                    album: None,
                    track_no: None,
                    disc_no: None,
                    duration_ms: None,
                    file: pm_model::AudioFile {
                        path: dir.path().join(format!("t{i}.flac")),
                        size_bytes: 1,
                        mtime_unix: 0,
                        container: "flac".into(),
                        format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                        duration_ms: None,
                    },
                    recording_mbid: None,
                    isrc: None,
                    acoustid: None,
                    canonical: Some((
                        pm_model::MusicUri::parse(&uri).unwrap(),
                        pm_model::Confidence::ConfirmedByUser,
                    )),
                    replaygain_track_gain_db: None,
                    replaygain_album_gain_db: None,
                    genres: vec!["Rock".into()],
                };
                lib.upsert_track(&tr).unwrap();
                // Newest timestamps belong to the genre tags!
                let gtid = pm_pubky::ids::timestamp_id(1_800_000_000_000_000 + i as i64 * 10);
                lib.add_tag(&gtid, &uri, "rock", 10_000 + i as i64).unwrap();
                lib.mark_tag_synced(&gtid, 10).unwrap();
            }
            lib.set_setting(crate::tags::GENRE_TAGS_KEY, "1").unwrap();
        }
        for setting in ["1", "0"] {
            s.library
                .lock()
                .unwrap()
                .set_setting(crate::tags::GENRE_TAGS_KEY, setting)
                .unwrap();
            let (seeds, lookups) = owner_taste_seeds_with_lookups(&s).await.unwrap();
            assert!(
                lookups <= 200,
                "must cap genre lookups at 200 (lookups={lookups}, setting={setting})"
            );
            assert!(
                own_labels_present(&seeds, &["ownone", "owntwo", "ownthree"]),
                "all 3 older own labels found with setting={setting}: {seeds:?}"
            );
            assert!(
                seeds.iter().all(|(_, l)| l != "rock"),
                "genre excluded with setting={setting}: {seeds:?}"
            );
        }

        // 2. Listener waiting tags never sent out (both `read_at: 0` and fresh `read_at = now` path);
        // connected listener copy unchanged keeps row across read_at refresh & another listener's change (`f L3`, Tests #8, #10).
        let pinakes_hits = Arc::new(AtomicUsize::new(0));
        let queries_seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let ph_c = pinakes_hits.clone();
        let qs_c = queries_seen.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mock = Router::new()
            .route(
                "/v1/search",
                get({
                    let ph = ph_c.clone();
                    let qs = qs_c.clone();
                    move |Query(q): Query<HashMap<String, String>>| {
                        let ph = ph.clone();
                        let qs = qs.clone();
                        async move {
                            ph.fetch_add(1, Ordering::SeqCst);
                            if let Some(t) = q.get("tags") {
                                qs.lock().unwrap().push(t.clone());
                            }
                            Json(serde_json::json!({
                                "items": [],
                                "facets": {"tags": [{"label": "dub", "count": 1}], "years": []}
                            }))
                        }
                    }
                }),
            )
            .route(
                "/nexus/v0/resource/by-uri",
                get({
                    let qs = qs_c.clone();
                    move |Query(q): Query<HashMap<String, String>>| {
                        let qs = qs.clone();
                        async move {
                            if let Some(u) = q.get("uri") {
                                qs.lock().unwrap().push(u.clone());
                            }
                            Json(serde_json::json!({"resource": {"id": "r1", "uri": ""}, "tags": []}))
                        }
                    }
                }),
            )
            .route(
                "/nexus/v0/stream/users/by_ids",
                axum::routing::post(|Json(b): Json<serde_json::Value>| async move {
                    let ids: Vec<String> = serde_json::from_value(b["user_ids"].clone()).unwrap_or_default();
                    let list: Vec<_> = ids
                        .into_iter()
                        .map(|id| {
                            serde_json::json!({
                                "details": {"id": id, "name": "Live", "links": []},
                                "relationship": {"following": false, "followed_by": false}
                            })
                        })
                        .collect();
                    Json(list)
                }),
            )
            .layer(axum::middleware::from_fn(crate::tests::pinakes_search_parameters));
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
        let pubky = pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let l_dir = tempfile::tempdir().unwrap();
        let ls = crate::tests::state_with(l_dir.path(), None, pubky).await;
        ls.set_contact("test@example.org").unwrap();
        const L_KEY: &str = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
        const L_OTHER: &str = "ogjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        let l_caller = crate::accounts::Caller {
            role: crate::accounts::Role::Listener,
            key: Some(L_KEY.into()),
        };
        ls.library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people": [
                    {"key": L_KEY, "access": "music", "music_enabled": true, "added_at": 1},
                    {"key": L_OTHER, "access": "music", "music_enabled": true, "added_at": 1}
                ]})
                .to_string(),
            )
            .unwrap();
        let synced_uri = "https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111";
        let wait_uri = "https://musicbrainz.org/recording/99999999-9999-4999-8999-999999999999";
        let (stag_s, stid_s) = crate::tags::make_tag_url(synced_uri, "syncedlbl").unwrap();
        let spath_s = format!("{}{stid_s}.json", pm_pubky::v1::tags_dir());
        let sbytes_s = serde_json::to_vec(&stag_s).unwrap();

        struct StaticTagHs {
            path: String,
            bytes: Vec<u8>,
        }
        #[async_trait::async_trait]
        impl crate::personal::PersonalHomeserver for StaticTagHs {
            fn connected(&self, _k: &str) -> bool {
                true
            }
            async fn disconnect(&self, _k: &str) -> Result<(), String> {
                Ok(())
            }
            async fn bookmarks(
                &self,
                _k: &str,
                _known: &[(String, i64)],
            ) -> Result<Vec<(String, i64)>, crate::personal::PersonalError> {
                Ok(Vec::new())
            }
            async fn put_bookmark(
                &self,
                _k: &str,
                _u: &str,
                _a: i64,
            ) -> Result<(), crate::personal::PersonalError> {
                Ok(())
            }
            async fn delete_bookmark(
                &self,
                _k: &str,
                _u: &str,
            ) -> Result<(), crate::personal::PersonalError> {
                Ok(())
            }
            async fn list(
                &self,
                _k: &str,
                dir: &str,
                _expected: bool,
            ) -> Result<Vec<String>, crate::personal::PersonalError> {
                if dir.contains("/tags/") {
                    return Ok(vec![self.path.clone()]);
                }
                Ok(Vec::new())
            }
            async fn read(
                &self,
                _k: &str,
                path: &str,
            ) -> Result<Option<Vec<u8>>, crate::personal::PersonalError> {
                Ok((path == self.path).then(|| self.bytes.clone()))
            }
            async fn write(
                &self,
                _k: &str,
                _p: &str,
                _b: &serde_json::Value,
            ) -> Result<(), crate::personal::PersonalError> {
                Ok(())
            }
            async fn remove(&self, _k: &str, _p: &str) -> Result<(), crate::personal::PersonalError> {
                Ok(())
            }
        }
        ls.set_personal_homeserver(Arc::new(StaticTagHs {
            path: spath_s.clone(),
            bytes: sbytes_s.clone(),
        }));

        // First: `read_at: 0` (forces wait_all_tags_checked path at home.rs:477)
        let tag_copy_json = serde_json::json!({
            "items": [
                {"id": stid_s, "uri": synced_uri, "label": "syncedlbl", "created_at": stag_s.created_at, "pending": false},
                {"id": "t2", "uri": wait_uri, "label": "waitonlylbl", "created_at": 2, "pending": true}
            ],
            "pending_deletes": [],
            "not_music": [],
            "skipped_posts": {},
            "rechecked_collections": true,
            "rechecked_skipped": true,
            "read_at": 0,
            "unread": false
        });
        ls.library
            .lock()
            .unwrap()
            .set_setting(&format!("person.{L_KEY}.tags"), &tag_copy_json.to_string())
            .unwrap();

        let q_def = HomeQuery::default();
        let _ = crate::accounts::ASKING
            .scope(crate::accounts::Who::Listener(L_KEY.into()), async {
                tokio::join!(
                    cached_section_for(&ls, &l_caller, "tags", &q_def),
                    cached_section_for(&ls, &l_caller, "similar-people", &q_def),
                )
            })
            .await;
        let seen_first = pinakes_hits.load(Ordering::SeqCst);
        let q_log = queries_seen.lock().unwrap().clone();
        assert!(
            !q_log
                .iter()
                .any(|s| s.contains("waitonlylbl") || s.contains("99999999")),
            "waiting tags excluded on first read: {q_log:?}"
        );
        assert!(
            q_log
                .iter()
                .any(|s| s.contains("syncedlbl") || s.contains("11111111")),
            "synced tag queried: {q_log:?}"
        );

        // Connected listener whose copy was ALREADY read (`read_at = now`): hits home.rs:465 filter too (`t 6`)
        invalidate_all();
        queries_seen.lock().unwrap().clear();
        let mut tag_copy_read = tag_copy_json.clone();
        tag_copy_read["read_at"] = serde_json::json!(pm_library::db::now_unix());
        ls.library
            .lock()
            .unwrap()
            .set_setting(&format!("person.{L_KEY}.tags"), &tag_copy_read.to_string())
            .unwrap();
        let _ = crate::accounts::ASKING
            .scope(crate::accounts::Who::Listener(L_KEY.into()), async {
                cached_section_for(&ls, &l_caller, "similar-people", &q_def).await
            })
            .await;
        let seen_second = pinakes_hits.load(Ordering::SeqCst);
        assert!(seen_second > seen_first);
        let q_log_read = queries_seen.lock().unwrap().clone();
        assert!(
            !q_log_read
                .iter()
                .any(|s| s.contains("waitonlylbl") || s.contains("99999999")),
            "waiting tags excluded when copy already read (home.rs:465): {q_log_read:?}"
        );
        assert!(
            q_log_read.iter().any(|s| s.contains("11111111")),
            "synced tag queried when copy already read: {q_log_read:?}"
        );

        // Re-read that updates only `read_at` + another person's tag change keeps L_KEY's cached row (`f N5`, `f L3`)
        invalidate_all();
        let synced_only_json = serde_json::json!({
            "items": [
                {"id": stid_s, "uri": synced_uri, "label": "syncedlbl", "created_at": stag_s.created_at, "pending": false}
            ],
            "pending_deletes": [],
            "not_music": [],
            "skipped_posts": {},
            "rechecked_collections": true,
            "rechecked_skipped": true,
            "read_at": pm_library::db::now_unix(),
            "unread": false
        });
        ls.library
            .lock()
            .unwrap()
            .set_setting(&format!("person.{L_KEY}.tags"), &synced_only_json.to_string())
            .unwrap();
        let _ = crate::accounts::ASKING
            .scope(crate::accounts::Who::Listener(L_KEY.into()), async {
                cached_section_for(&ls, &l_caller, "similar-people", &q_def).await
            })
            .await;
        let seen_third = pinakes_hits.load(Ordering::SeqCst);
        let mut stale_read_only = synced_only_json.clone();
        stale_read_only["read_at"] = serde_json::json!(pm_library::db::now_unix() - 60);
        ls.library
            .lock()
            .unwrap()
            .set_setting(&format!("person.{L_KEY}.tags"), &stale_read_only.to_string())
            .unwrap();
        let _ = crate::accounts::ASKING
            .scope(crate::accounts::Who::Listener(L_KEY.into()), async {
                let _ = crate::personal_tags::list(&ls, L_KEY, None).await;
            })
            .await;
        crate::accounts::ASKING
            .scope(crate::accounts::Who::Listener(L_OTHER.into()), async {
                let _ = crate::personal_tags::list(&ls, L_OTHER, None).await;
            })
            .await;
        invalidate_caller(&ls, Some(L_OTHER), &["similar-people", "yours"]);
        let _ = crate::accounts::ASKING
            .scope(crate::accounts::Who::Listener(L_KEY.into()), async {
                cached_section_for(&ls, &l_caller, "similar-people", &q_def).await
            })
            .await;
        assert_eq!(
            pinakes_hits.load(Ordering::SeqCst),
            seen_third,
            "unchanged copy refresh & another person's change must keep L_KEY's cached row (`f L3`)"
        );

        // Dead homeserver cache (5m): 1 live + 1 dead answers partial and remembers dead author,
        // 2nd skips dead author while STILL returning partial; all-fail remembers nobody (`f M1`)
        const LIVE_B: &str = "bgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const DEAD_A: &str = "ogjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        let live_pid = pm_pubky::ids::timestamp_id(1_792_551_000_000_000);
        let dead_pid = pm_pubky::ids::timestamp_id(1_792_551_100_000_000);
        let dead_tries = Arc::new(AtomicUsize::new(0));
        let all_fail = Arc::new(AtomicBool::new(false));
        let dt_c = dead_tries.clone();
        let af_c = all_fail.clone();
        let reader = Arc::new(move |k: &str, _id: &str| {
            if k == DEAD_A {
                dt_c.fetch_add(1, Ordering::SeqCst);
                return Err(ApiError::new(axum::http::StatusCode::BAD_GATEWAY, "offline"));
            }
            if af_c.load(Ordering::SeqCst) {
                return Err(ApiError::new(axum::http::StatusCode::BAD_GATEWAY, "offline"));
            }
            Ok(pm_pubky::schemas::Playlist::new(
                "Live Mix",
                None,
                None,
                Vec::new(),
            ))
        });
        let (r_part1, err1) = crate::shared::MOCK_READ_ONE
            .scope(
                reader.clone(),
                to_home_collections_with_cards(
                    &ls,
                    vec![
                        (LIVE_B.into(), live_pid.clone()),
                        (DEAD_A.into(), dead_pid.clone()),
                    ],
                    8,
                    None,
                    None,
                ),
            )
            .await
            .expect("partial result returned when LIVE_B answers");
        assert_eq!(r_part1.len(), 1);
        assert!(err1.is_some(), "missing DEAD_A reported as partial");
        assert_eq!(dead_tries.load(Ordering::SeqCst), 1);

        let (r_part2, err2) = crate::shared::MOCK_READ_ONE
            .scope(
                reader.clone(),
                to_home_collections_with_cards(
                    &ls,
                    vec![
                        (LIVE_B.into(), live_pid.clone()),
                        (DEAD_A.into(), dead_pid.clone()),
                    ],
                    8,
                    None,
                    None,
                ),
            )
            .await
            .expect("2nd call still returns partial while DEAD_A skipped");
        assert_eq!(r_part2.len(), 1);
        assert!(err2.is_some(), "skipped dead author keeps row partial (`f M1`)");
        assert_eq!(dead_tries.load(Ordering::SeqCst), 1, "DEAD_A skipped on 2nd call");

        // All fail when only LIVE_B is asked (even if we simulate nobody answering): remembers nobody
        ls.dead_hs_cache.lock().unwrap().clear();
        all_fail.store(true, Ordering::SeqCst);
        let err_all = crate::shared::MOCK_READ_ONE
            .scope(
                reader.clone(),
                to_home_collections_with_cards(&ls, vec![(LIVE_B.into(), live_pid.clone())], 8, None, None),
            )
            .await
            .unwrap_err();
        assert_eq!(err_all, "Pubky did not answer.");
        assert!(
            ls.dead_hs_cache.lock().unwrap().is_empty(),
            "when nobody answers, remember nobody"
        );
        all_fail.store(false, Ordering::SeqCst);
        let (r_rec, err_rec) = crate::shared::MOCK_READ_ONE
            .scope(
                reader,
                to_home_collections_with_cards(&ls, vec![(LIVE_B.into(), live_pid)], 8, None, None),
            )
            .await
            .unwrap();
        assert_eq!(r_rec.len(), 1);
        assert!(err_rec.is_none());

        // Listener tag read deduplication (`f N2`, `t 3`) + deterministic Notify gate (`t 16`):
        {
            let entered = Arc::new(tokio::sync::Notify::new());
            let release = Arc::new(tokio::sync::Notify::new());
            let finished = Arc::new(tokio::sync::Notify::new());

            struct GateTagHs {
                tag_path: String,
                tag_bytes: Vec<u8>,
                entered: Arc<tokio::sync::Notify>,
                release: Arc<tokio::sync::Notify>,
                finished: Arc<tokio::sync::Notify>,
            }
            #[async_trait::async_trait]
            impl crate::personal::PersonalHomeserver for GateTagHs {
                fn connected(&self, _k: &str) -> bool {
                    true
                }
                async fn disconnect(&self, _k: &str) -> Result<(), String> {
                    Ok(())
                }
                async fn bookmarks(
                    &self,
                    _k: &str,
                    _known: &[(String, i64)],
                ) -> Result<Vec<(String, i64)>, crate::personal::PersonalError> {
                    Ok(Vec::new())
                }
                async fn put_bookmark(
                    &self,
                    _k: &str,
                    _u: &str,
                    _a: i64,
                ) -> Result<(), crate::personal::PersonalError> {
                    Ok(())
                }
                async fn delete_bookmark(
                    &self,
                    _k: &str,
                    _u: &str,
                ) -> Result<(), crate::personal::PersonalError> {
                    Ok(())
                }
                async fn list(
                    &self,
                    _k: &str,
                    dir: &str,
                    _expected: bool,
                ) -> Result<Vec<String>, crate::personal::PersonalError> {
                    if dir.contains("/tags/") {
                        self.entered.notify_one();
                        self.release.notified().await;
                        return Ok(vec![self.tag_path.clone()]);
                    }
                    Ok(Vec::new())
                }
                async fn read(
                    &self,
                    _k: &str,
                    path: &str,
                ) -> Result<Option<Vec<u8>>, crate::personal::PersonalError> {
                    let out = (path == self.tag_path).then(|| self.tag_bytes.clone());
                    self.finished.notify_waiters();
                    Ok(out)
                }
                async fn write(
                    &self,
                    _k: &str,
                    _p: &str,
                    _b: &serde_json::Value,
                ) -> Result<(), crate::personal::PersonalError> {
                    Ok(())
                }
                async fn remove(&self, _k: &str, _p: &str) -> Result<(), crate::personal::PersonalError> {
                    Ok(())
                }
            }

            let slow_uri = "https://musicbrainz.org/recording/33333333-3333-4333-8333-333333333333";
            let (stag, stid) = crate::tags::make_tag_url(slow_uri, "slowtag").unwrap();
            let spath = format!("{}{stid}.json", pm_pubky::v1::tags_dir());
            ls.set_personal_homeserver(Arc::new(GateTagHs {
                tag_path: spath,
                tag_bytes: serde_json::to_vec(&stag).unwrap(),
                entered: entered.clone(),
                release: release.clone(),
                finished: finished.clone(),
            }));
            ls.library
                .lock()
                .unwrap()
                .delete_setting(&format!("person.{L_KEY}.tags"))
                .unwrap();
            ls.started_tag_fetches.store(0, Ordering::SeqCst);

            let ls1 = ls.clone();
            let f1 = tokio::spawn(async move {
                crate::personal_tags::wait_all_tags_checked(&ls1, L_KEY, Duration::from_millis(20)).await
            });
            entered.notified().await;
            let (r1, r2) = tokio::join!(
                f1,
                crate::personal_tags::wait_all_tags_checked(&ls, L_KEY, Duration::from_millis(20)),
            );
            assert!(r1.unwrap().is_err() && r2.is_err(), "both short waits time out");
            assert_eq!(
                ls.started_tag_fetches.load(Ordering::SeqCst),
                1,
                "only 1 background task started (`t 3`)"
            );
            release.notify_waiters();
            finished.notified().await;
            // Wait for background task to save and join via `wait_all_tags_checked`
            let (fresh, _) = crate::personal_tags::wait_all_tags_checked(&ls, L_KEY, Duration::from_secs(2))
                .await
                .unwrap();
            assert!(
                fresh.iter().any(|t| t.label == "slowtag"),
                "background task finished after deadline (`t 5`): {fresh:?}"
            );
        }
    }

    fn own_labels_present(seeds: &[(String, String)], want: &[&str]) -> bool {
        want.iter().all(|w| seeds.iter().any(|(_, l)| l == w))
    }

    #[tokio::test]
    async fn r4_point1_dead_hs_unchecked_partial_json_and_node_failure_states() {
        use axum::{routing::get, Json, Router};
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        let _home_lock = crate::tests::HOME_TEST_LOCK.lock().await;

        const A: &str = "agjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const B: &str = "bgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const C: &str = "cgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const L_KEY: &str = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";

        let user_down = Arc::new(AtomicBool::new(false));
        let ud_c = user_down.clone();
        let pid_a = pm_pubky::ids::timestamp_id(1_792_552_000_000_000);
        let pid_b = pm_pubky::ids::timestamp_id(1_792_552_100_000_000);
        let pid_c = pm_pubky::ids::timestamp_id(1_792_552_200_000_000);
        let (pa, pb, pc) = (pid_a.clone(), pid_b.clone(), pid_c.clone());

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mock = Router::new()
            .route(
                "/v1/search",
                get(|| async { Json(serde_json::json!({"items": [], "facets": {"tags": [], "years": []}})) }),
            )
            .route(
                "/nexus/v0/stream/posts",
                get(move |Query(q): Query<HashMap<String, String>>| async move {
                    let song = "https://tidal.com/browse/track/50850120";
                    let posts =
                        [(A, &pa), (B, &pb), (C, &pc)].map(|(k, id)| crate::tests::nexus_collection(k, id, &[song]));
                    crate::tests::nexus_posts(&q, &posts, L_KEY, &[])
                }),
            )
            .route(
                "/nexus/v0/user/{id}",
                get(move || {
                    let ud = ud_c.clone();
                    async move {
                        if ud.load(Ordering::SeqCst) {
                            return (axum::http::StatusCode::BAD_GATEWAY, "down").into_response();
                        }
                        Json(serde_json::json!({"details": {"id": L_KEY, "name": "L", "links": []}, "counts": {"followers": 0, "following": 0}})).into_response()
                    }
                }),
            )
            .route(
                "/nexus/v0/resource/by-uri",
                get(|| async { Json(serde_json::json!({"resource": {"id": "r1", "uri": ""}, "tags": []})) }),
            )
            .route(
                "/nexus/v0/stream/users/by_ids",
                axum::routing::post(|| async {
                    Json(serde_json::json!([
                        {"details": {"id": A, "name": "Alice", "links": []}, "relationship": {"following": false, "followed_by": false}},
                        {"details": {"id": B, "name": "Bob", "links": []}, "relationship": {"following": false, "followed_by": false}},
                        {"details": {"id": C, "name": "Carl", "links": []}, "relationship": {"following": false, "followed_by": false}}
                    ]))
                }),
            )
            .layer(axum::middleware::from_fn(
                crate::tests::pinakes_search_parameters,
            ));
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let pubky = pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s = crate::tests::state_with(dir.path(), Some("owner-tok"), pubky).await;
        s.set_contact("test@example.org").unwrap();
        s.set_test_owner(Some("ugjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo"));

        let app = crate::router(s.clone());
        let get_new_cols = || {
            let app = app.clone();
            async move {
                let resp = tower::ServiceExt::oneshot(
                    app,
                    axum::http::Request::builder()
                        .method("GET")
                        .uri("/v1/home/new-collections")
                        .header("authorization", "Bearer owner-tok")
                        .body(axum::body::Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
                let st = resp.status();
                let bytes = http_body_util::BodyExt::collect(resp.into_body())
                    .await
                    .unwrap()
                    .to_bytes();
                (st, serde_json::from_slice::<serde_json::Value>(&bytes).unwrap())
            }
        };

        // 1. All 3 fail -> error, ask again with servers back -> real row (no dead_hs_cache poison)
        let fail_c = Arc::new(AtomicBool::new(true));
        let fail_ab = Arc::new(AtomicBool::new(true));
        let c_reads = Arc::new(AtomicUsize::new(0));
        let ab_reads = Arc::new(AtomicUsize::new(0));
        let fc = fail_c.clone();
        let fab = fail_ab.clone();
        let cr = c_reads.clone();
        let abr = ab_reads.clone();
        let mock_reader = Arc::new(move |k: &str, _id: &str| {
            if k == C {
                cr.fetch_add(1, Ordering::SeqCst);
                if fc.load(Ordering::SeqCst) {
                    return Err(ApiError::new(axum::http::StatusCode::BAD_GATEWAY, "c down"));
                }
            } else {
                abr.fetch_add(1, Ordering::SeqCst);
                if fab.load(Ordering::SeqCst) {
                    return Err(ApiError::new(axum::http::StatusCode::BAD_GATEWAY, "ab down"));
                }
            }
            Ok(pm_pubky::schemas::Playlist::new(
                format!("Col {k}"),
                None,
                None,
                Vec::new(),
            ))
        });
        let (st, j_all_fail) = crate::shared::MOCK_READ_ONE
            .scope(mock_reader.clone(), get_new_cols())
            .await;
        assert_eq!(st, axum::http::StatusCode::OK);
        assert!(j_all_fail["error"].is_string(), "{j_all_fail}");
        assert!(s.dead_hs_cache.lock().unwrap().is_empty());

        // Servers back: recovers immediately with all 3
        fail_ab.store(false, Ordering::SeqCst);
        fail_c.store(false, Ordering::SeqCst);
        let (_, j_rec) = crate::shared::MOCK_READ_ONE
            .scope(mock_reader.clone(), get_new_cols())
            .await;
        assert_eq!(j_rec["collections"].as_array().unwrap().len(), 3, "{j_rec}");
        assert!(j_rec["error"].is_null() && j_rec["partial"].is_null(), "{j_rec}");

        // 2. 1 of 3 fails -> partial == true in JSON (`t 13`), next answer without C still partial & not cached
        invalidate_all();
        fail_c.store(true, Ordering::SeqCst);
        c_reads.store(0, Ordering::SeqCst);
        ab_reads.store(0, Ordering::SeqCst);
        let (_, j_part1) = crate::shared::MOCK_READ_ONE
            .scope(mock_reader.clone(), get_new_cols())
            .await;
        assert_eq!(
            j_part1["partial"], true,
            "partial must be true in route JSON: {j_part1}"
        );
        assert_eq!(j_part1["collections"].as_array().unwrap().len(), 2);
        assert_eq!(c_reads.load(Ordering::SeqCst), 1);

        // Next ask: C skipped (reads == 1), AB queried again (reads == 4) proving not kept in Home cache, STILL partial: true!
        fail_c.store(false, Ordering::SeqCst);
        let (_, j_part2) = crate::shared::MOCK_READ_ONE
            .scope(mock_reader.clone(), get_new_cols())
            .await;
        assert_eq!(
            j_part2["partial"], true,
            "skipped author keeps partial=true: {j_part2}"
        );
        assert_eq!(j_part2["collections"].as_array().unwrap().len(), 2);
        assert_eq!(c_reads.load(Ordering::SeqCst), 1, "C skipped via dead_hs_cache");
        assert_eq!(
            ab_reads.load(Ordering::SeqCst),
            4,
            "partial row was not kept in Home cache"
        );

        // When skipping would leave nobody to ask, skip nobody -> asks all
        {
            let mut dhs = s.dead_hs_cache.lock().unwrap();
            dhs.insert(A.into(), Instant::now());
            dhs.insert(B.into(), Instant::now());
            dhs.insert(C.into(), Instant::now());
        }
        let (_, j_unskip) = crate::shared::MOCK_READ_ONE
            .scope(mock_reader.clone(), get_new_cols())
            .await;
        assert_eq!(j_unskip["collections"].as_array().unwrap().len(), 3, "{j_unskip}");

        // Unchecked ("Not checked yet") author is NOT added to dead_hs_cache & is asked next time
        s.dead_hs_cache.lock().unwrap().clear();
        invalidate_all();
        let unchk_notify = Arc::new(tokio::sync::Notify::new());
        let (res_unchk, unchk_err) = crate::shared::TEST_FETCH_DEADLINE
            .scope(
                Duration::from_millis(25),
                crate::shared::MOCK_READ_ONE_WAIT.scope(
                    (C.into(), unchk_notify.clone()),
                    crate::shared::MOCK_READ_ONE.scope(
                        mock_reader.clone(),
                        to_home_collections_with_cards(
                            &s,
                            vec![(A.into(), pid_a.clone()), (C.into(), pid_c.clone())],
                            8,
                            None,
                            None,
                        ),
                    ),
                ),
            )
            .await
            .unwrap();
        assert_eq!(res_unchk.len(), 1);
        assert!(unchk_err.is_some(), "unchecked keeps row partial");
        assert!(
            !s.dead_hs_cache.lock().unwrap().contains_key(C),
            "unchecked author must NEVER be added to dead_hs_cache"
        );
        unchk_notify.notify_waiters();
        let c_before = c_reads.load(Ordering::SeqCst);
        let (res_next, next_err) = crate::shared::MOCK_READ_ONE
            .scope(
                mock_reader,
                to_home_collections_with_cards(&s, vec![(A.into(), pid_a), (C.into(), pid_c)], 8, None, None),
            )
            .await
            .unwrap();
        assert_eq!(res_next.len(), 2);
        assert!(next_err.is_none());
        assert_eq!(c_reads.load(Ordering::SeqCst), c_before + 1);

        // 3. /user/{id} ONLY down -> `error` (no note), real row at next ask; unread bookmarks & unread tags -> error; partial tags -> partial (`t 10`, `f L4`)
        s.library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people": [{"key": L_KEY, "access": "music", "music_enabled": true, "added_at": 1}]}).to_string(),
            )
            .unwrap();
        struct ErrBmTagsHs {
            fail_bm: AtomicBool,
            fail_tags: AtomicBool,
            tag_path: String,
            tag_bytes: Vec<u8>,
        }
        #[async_trait::async_trait]
        impl crate::personal::PersonalHomeserver for ErrBmTagsHs {
            fn connected(&self, _k: &str) -> bool {
                true
            }
            async fn disconnect(&self, _k: &str) -> Result<(), String> {
                Ok(())
            }
            async fn bookmarks(
                &self,
                _k: &str,
                _known: &[(String, i64)],
            ) -> Result<Vec<(String, i64)>, crate::personal::PersonalError> {
                if self.fail_bm.load(Ordering::SeqCst) {
                    return Err(crate::personal::PersonalError::Unreachable("bm down".into()));
                }
                Ok(Vec::new())
            }
            async fn put_bookmark(
                &self,
                _k: &str,
                _u: &str,
                _a: i64,
            ) -> Result<(), crate::personal::PersonalError> {
                Ok(())
            }
            async fn delete_bookmark(
                &self,
                _k: &str,
                _u: &str,
            ) -> Result<(), crate::personal::PersonalError> {
                Ok(())
            }
            async fn list(
                &self,
                _k: &str,
                dir: &str,
                _expected: bool,
            ) -> Result<Vec<String>, crate::personal::PersonalError> {
                if dir.contains("/tags/") {
                    if self.fail_tags.load(Ordering::SeqCst) {
                        return Err(crate::personal::PersonalError::Unreachable("tags down".into()));
                    }
                    return Ok(vec![self.tag_path.clone()]);
                }
                Ok(Vec::new())
            }
            async fn read(
                &self,
                _k: &str,
                path: &str,
            ) -> Result<Option<Vec<u8>>, crate::personal::PersonalError> {
                Ok((path == self.tag_path).then(|| self.tag_bytes.clone()))
            }
            async fn write(
                &self,
                _k: &str,
                _p: &str,
                _b: &serde_json::Value,
            ) -> Result<(), crate::personal::PersonalError> {
                Ok(())
            }
            async fn remove(&self, _k: &str, _p: &str) -> Result<(), crate::personal::PersonalError> {
                Ok(())
            }
        }
        let u_uri = "https://musicbrainz.org/recording/44444444-4444-4444-8444-444444444444";
        let (utag, utid) = crate::tags::make_tag_url(u_uri, "utag").unwrap();
        let upath = format!("{}{utid}.json", pm_pubky::v1::tags_dir());
        let hs = Arc::new(ErrBmTagsHs {
            fail_bm: AtomicBool::new(false),
            fail_tags: AtomicBool::new(false),
            tag_path: upath,
            tag_bytes: serde_json::to_vec(&utag).unwrap(),
        });
        s.set_personal_homeserver(hs.clone());
        let l_caller = crate::accounts::Caller {
            role: crate::accounts::Role::Listener,
            key: Some(L_KEY.into()),
        };

        // 3a: ONLY /nexus/v0/user/{id} down -> following returns error (no note), next ask returns note
        user_down.store(true, Ordering::SeqCst);
        let fol_u_down = crate::accounts::ASKING
            .scope(crate::accounts::Who::Listener(L_KEY.into()), async {
                cached_section_for(&s, &l_caller, "following", &HomeQuery::default()).await
            })
            .await;
        assert!(
            fol_u_down.error.is_some() && fol_u_down.note.is_none(),
            "{fol_u_down:?}"
        );
        user_down.store(false, Ordering::SeqCst);
        let fol_u_up = crate::accounts::ASKING
            .scope(crate::accounts::Who::Listener(L_KEY.into()), async {
                cached_section_for(&s, &l_caller, "following", &HomeQuery::default()).await
            })
            .await;
        assert!(
            fol_u_up.error.is_none() && fol_u_up.note.is_some(),
            "{fol_u_up:?}"
        );

        // 3b: Unread bookmarks -> error (no note) -> recovers
        invalidate_all();
        hs.fail_bm.store(true, Ordering::SeqCst);
        let fol_bm_err = crate::accounts::ASKING
            .scope(crate::accounts::Who::Listener(L_KEY.into()), async {
                cached_section_for(&s, &l_caller, "following", &HomeQuery::default()).await
            })
            .await;
        assert!(
            fol_bm_err.error.is_some() && fol_bm_err.note.is_none(),
            "{fol_bm_err:?}"
        );
        hs.fail_bm.store(false, Ordering::SeqCst);
        let fol_bm_ok = crate::accounts::ASKING
            .scope(crate::accounts::Who::Listener(L_KEY.into()), async {
                cached_section_for(&s, &l_caller, "following", &HomeQuery::default()).await
            })
            .await;
        assert!(
            fol_bm_ok.error.is_none() && fol_bm_ok.note.is_some(),
            "{fol_bm_ok:?}"
        );

        // 3c: Unread tag list (0 tags + failing HS) -> error (no note) -> recovers
        hs.fail_tags.store(true, Ordering::SeqCst);
        let sim_tags_err = crate::accounts::ASKING
            .scope(crate::accounts::Who::Listener(L_KEY.into()), async {
                cached_section_for(&s, &l_caller, "similar-people", &HomeQuery::default()).await
            })
            .await;
        assert!(
            sim_tags_err.error.is_some() && sim_tags_err.note.is_none(),
            "{sim_tags_err:?}"
        );
        hs.fail_tags.store(false, Ordering::SeqCst);
        let sim_tags_ok = crate::accounts::ASKING
            .scope(crate::accounts::Who::Listener(L_KEY.into()), async {
                cached_section_for(&s, &l_caller, "similar-people", &HomeQuery::default()).await
            })
            .await;
        assert!(
            sim_tags_ok.error.is_none() && !sim_tags_ok.partial,
            "{sim_tags_ok:?}"
        );

        // 3d: Listener already has a cached synced tag + quick HS stale error -> `partial: true`, NOT cached (`f L4`, `t 12`)
        hs.fail_tags.store(true, Ordering::SeqCst);
        let mut stale_copy: serde_json::Value = serde_json::from_str(
            &s.library
                .lock()
                .unwrap()
                .get_setting(&format!("person.{L_KEY}.tags"))
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        stale_copy["read_at"] = serde_json::json!(0);
        s.library
            .lock()
            .unwrap()
            .set_setting(&format!("person.{L_KEY}.tags"), &stale_copy.to_string())
            .unwrap();
        invalidate_all();
        let sim_partial = crate::accounts::ASKING
            .scope(crate::accounts::Who::Listener(L_KEY.into()), async {
                cached_section_for(&s, &l_caller, "similar-people", &HomeQuery::default()).await
            })
            .await;
        assert!(
            sim_partial.partial && sim_partial.error.is_none(),
            "{sim_partial:?}"
        );
        hs.fail_tags.store(false, Ordering::SeqCst);
        let sim_full = crate::accounts::ASKING
            .scope(crate::accounts::Who::Listener(L_KEY.into()), async {
                cached_section_for(&s, &l_caller, "similar-people", &HomeQuery::default()).await
            })
            .await;
        assert!(!sim_full.partial && sim_full.error.is_none(), "{sim_full:?}");

        // 4. Listener without upstream contact gets owner-contact sentence (`g L5`)
        let s_nc_dir = tempfile::tempdir().unwrap();
        let s_nc =
            crate::tests::state_with(s_nc_dir.path(), None, pm_pubky::config::PmPubkyConfig::default()).await;
        let nc_sec = build_for(&s_nc, &l_caller, "tags", &HomeQuery::default()).await;
        assert_eq!(nc_sec.needs.as_deref(), Some("contact"));
        assert_eq!(
            nc_sec.note.as_deref(),
            Some(crate::profiles::OWNER_MUST_SET_CONTACT)
        );
    }

    async fn mock_home_collection_state() -> (tempfile::TempDir, Arc<NodeState>) {
        use axum::{routing::post, Json, Router};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mock = Router::new().route(
            "/nexus/v0/stream/users/by_ids",
            post(|| async {
                Json(serde_json::json!([
                    {"details": {"id": "agjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo", "name": "Alice", "links": []}, "relationship": {"following": false, "followed_by": false}},
                    {"details": {"id": "bgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo", "name": "Bob", "links": []}, "relationship": {"following": false, "followed_by": false}}
                ]))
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
        let s = crate::tests::state_with(dir.path(), Some("owner-tok"), pubky).await;
        s.set_contact("test@example.org").unwrap();
        s.set_test_owner(Some("ugjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo"));
        (dir, s)
    }

    #[tokio::test]
    async fn an_author_who_answered_once_is_not_remembered() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        let _home_lock = crate::tests::HOME_TEST_LOCK.lock().await;
        const A: &str = "agjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const B: &str = "bgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        let (_dir, s) = mock_home_collection_state().await;
        let pid_good_a = pm_pubky::v1::id_of(1_700_000_000_000_001);
        let pid_bad_a = pm_pubky::v1::id_of(1_700_000_000_000_002);
        let pid_b = pm_pubky::v1::id_of(1_700_000_000_000_003);

        let fail_a2 = Arc::new(AtomicBool::new(true));
        let a1_reads = Arc::new(AtomicUsize::new(0));
        let fa2 = fail_a2.clone();
        let a1r = a1_reads.clone();
        let bad_a = pid_bad_a.clone();
        let good_a = pid_good_a.clone();
        let mock_reader = Arc::new(move |k: &str, id: &str| {
            if k == A && id == good_a {
                a1r.fetch_add(1, Ordering::SeqCst);
                return Ok(pm_pubky::schemas::Playlist::new("A Good", None, None, Vec::new()));
            }
            if k == A && id == bad_a && fa2.load(Ordering::SeqCst) {
                return Err(ApiError::new(axum::http::StatusCode::BAD_GATEWAY, "a2 down"));
            }
            Ok(pm_pubky::schemas::Playlist::new("B Good", None, None, Vec::new()))
        });

        let pairs = vec![
            (A.into(), pid_good_a.clone()),
            (A.into(), pid_bad_a.clone()),
            (B.into(), pid_b.clone()),
        ];
        let (first, _) = crate::shared::MOCK_READ_ONE
            .scope(
                mock_reader.clone(),
                to_home_collections_with_cards(&s, pairs.clone(), 8, None, None),
            )
            .await
            .unwrap();
        assert_eq!(first.len(), 2, "{first:?}");
        assert!(
            !s.dead_hs_cache.lock().unwrap().contains_key(A),
            "author A who answered once must not be in dead_hs_cache"
        );

        let before = a1_reads.load(Ordering::SeqCst);
        let (next, _) = crate::shared::MOCK_READ_ONE
            .scope(
                mock_reader,
                to_home_collections_with_cards(
                    &s,
                    vec![(A.into(), pid_good_a), (B.into(), pid_b)],
                    8,
                    None,
                    None,
                ),
            )
            .await
            .unwrap();
        assert_eq!(a1_reads.load(Ordering::SeqCst), before + 1);
        assert!(
            next.iter().any(|c| c.user == A && c.name == "A Good"),
            "next ask must still show A's good collection: {next:?}"
        );
    }

    #[tokio::test]
    async fn a_row_with_nothing_asks_the_skipped_ones_in_the_same_call() {
        let _home_lock = crate::tests::HOME_TEST_LOCK.lock().await;
        const A: &str = "agjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const B: &str = "bgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        let (_dir, s) = mock_home_collection_state().await;
        let pid_a = pm_pubky::v1::id_of(1_700_000_000_000_011);
        let pid_b = pm_pubky::v1::id_of(1_700_000_000_000_012);
        s.dead_hs_cache.lock().unwrap().insert(B.into(), Instant::now());

        let mock_reader = Arc::new(move |k: &str, _id: &str| {
            if k == A {
                return Err(ApiError::not_found("gone"));
            }
            Ok(pm_pubky::schemas::Playlist::new("B Back", None, None, Vec::new()))
        });
        let (cols, err) = crate::shared::MOCK_READ_ONE
            .scope(
                mock_reader,
                to_home_collections_with_cards(&s, vec![(A.into(), pid_a), (B.into(), pid_b)], 8, None, None),
            )
            .await
            .unwrap();
        assert!(err.is_none(), "{err:?}");
        assert_eq!(
            cols.len(),
            1,
            "skipped B must be asked in the same call: {cols:?}"
        );
        assert_eq!(cols[0].user, B);
        assert_eq!(cols[0].name, "B Back");
        assert!(
            !s.dead_hs_cache.lock().unwrap().contains_key(B),
            "answered B must be removed from dead_hs_cache"
        );
    }

    #[tokio::test]
    async fn waiting_tag_on_a_closed_collection_is_in_no_request_at_first_read() {
        use axum::{extract::Query, routing::get, Json, Router};
        let _home_lock = crate::tests::HOME_TEST_LOCK.lock().await;
        const L_KEY: &str = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
        let queries_seen: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
        let qs_c = queries_seen.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mock = Router::new()
            .route(
                "/v1/search",
                get(move |Query(q): Query<HashMap<String, String>>| {
                    let qs = qs_c.clone();
                    async move {
                        if let Some(t) = q.get("tags").or_else(|| q.get("q")) {
                            qs.lock().unwrap().push(t.clone());
                        }
                        if let Some(u) = q.get("uri") {
                            qs.lock().unwrap().push(u.clone());
                        }
                        Json(serde_json::json!({"items": [], "facets": {"tags": [], "years": []}}))
                    }
                }),
            )
            .layer(axum::middleware::from_fn(crate::tests::pinakes_search_parameters));
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let pubky = pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let ls = crate::tests::state_with(dir.path(), None, pubky).await;
        ls.set_contact("test@example.org").unwrap();
        let l_caller = crate::accounts::Caller {
            role: crate::accounts::Role::Listener,
            key: Some(L_KEY.into()),
        };
        ls.library
            .lock()
            .unwrap()
            .set_setting(
                "people",
                &serde_json::json!({"people": [{"key": L_KEY, "access": "music", "music_enabled": true, "added_at": 1}]}).to_string(),
            )
            .unwrap();

        let synced_uri = "https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111";
        let closed_id = pm_pubky::v1::id_of(1_700_000_000_000_123);
        let wait_uri = crate::playlists::closed_post_uri(L_KEY, &closed_id);
        let (stag, stid) = crate::tags::make_tag_url(synced_uri, "syncedlbl").unwrap();
        let (wtag, wtid) = crate::tags::make_tag_url(&wait_uri, "waitonlylbl").unwrap();
        let spath = format!("{}{stid}.json", pm_pubky::v1::tags_dir());
        let sbytes = serde_json::to_vec(&stag).unwrap();

        struct OneSyncedHs {
            path: String,
            bytes: Vec<u8>,
        }
        #[async_trait::async_trait]
        impl crate::personal::PersonalHomeserver for OneSyncedHs {
            fn connected(&self, _k: &str) -> bool {
                true
            }
            async fn disconnect(&self, _k: &str) -> Result<(), String> {
                Ok(())
            }
            async fn bookmarks(
                &self,
                _k: &str,
                _known: &[(String, i64)],
            ) -> Result<Vec<(String, i64)>, crate::personal::PersonalError> {
                Ok(Vec::new())
            }
            async fn put_bookmark(
                &self,
                _k: &str,
                _u: &str,
                _a: i64,
            ) -> Result<(), crate::personal::PersonalError> {
                Ok(())
            }
            async fn delete_bookmark(
                &self,
                _k: &str,
                _u: &str,
            ) -> Result<(), crate::personal::PersonalError> {
                Ok(())
            }
            async fn list(
                &self,
                _k: &str,
                dir: &str,
                _expected: bool,
            ) -> Result<Vec<String>, crate::personal::PersonalError> {
                if dir.contains("/tags/") {
                    return Ok(vec![self.path.clone()]);
                }
                Ok(Vec::new())
            }
            async fn read(
                &self,
                _k: &str,
                path: &str,
            ) -> Result<Option<Vec<u8>>, crate::personal::PersonalError> {
                Ok((path == self.path).then(|| self.bytes.clone()))
            }
            async fn write(
                &self,
                _k: &str,
                _p: &str,
                _b: &serde_json::Value,
            ) -> Result<(), crate::personal::PersonalError> {
                Ok(())
            }
            async fn remove(&self, _k: &str, _p: &str) -> Result<(), crate::personal::PersonalError> {
                Ok(())
            }
        }
        ls.set_personal_homeserver(Arc::new(OneSyncedHs {
            path: spath,
            bytes: sbytes,
        }));

        let tag_copy_json = serde_json::json!({
            "items": [
                {"id": stid, "uri": synced_uri, "label": "syncedlbl", "created_at": stag.created_at, "pending": false},
                {"id": wtid, "uri": wait_uri, "label": "waitonlylbl", "created_at": wtag.created_at, "pending": true}
            ],
            "pending_deletes": [],
            "not_music": [],
            "skipped_posts": {},
            "rechecked_collections": true,
            "rechecked_skipped": true,
            "read_at": 0,
            "unread": false
        });
        ls.library
            .lock()
            .unwrap()
            .set_setting(&format!("person.{L_KEY}.tags"), &tag_copy_json.to_string())
            .unwrap();

        let _ = crate::accounts::ASKING
            .scope(crate::accounts::Who::Listener(L_KEY.into()), async {
                cached_section_for(&ls, &l_caller, "similar-people", &HomeQuery::default()).await
            })
            .await;
        let q_log = queries_seen.lock().unwrap().clone();
        assert!(
            !q_log
                .iter()
                .any(|q| q.contains("waitonlylbl") || q.contains(&closed_id)),
            "waiting tag on closed collection leaked into request: {q_log:?}"
        );
        assert!(
            q_log.iter().any(|q| q.contains("syncedlbl")),
            "synced tag was queried: {q_log:?}"
        );
        let after: serde_json::Value = serde_json::from_str(
            &ls.library
                .lock()
                .unwrap()
                .get_setting(&format!("person.{L_KEY}.tags"))
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        let still_waiting = after["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|it| it["id"] == wtid && it["pending"] == true);
        assert!(
            still_waiting,
            "push deferred waiting tag so it is still pending afterwards: {after}"
        );
    }
}

#[cfg(test)]
mod my_network_tests {
    use super::*;
    use axum::{
        body::Body,
        extract::Query,
        http::{Request, StatusCode},
        response::IntoResponse,
        routing::{get, post},
        Json, Router,
    };
    use http_body_util::BodyExt;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use tower::ServiceExt;

    #[tokio::test]
    async fn home_and_discover_extend_following_with_wot2_and_honest_empty_reasons() {
        let _home_lock = crate::tests::HOME_TEST_LOCK.lock().await;
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const ANA: &str = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
        const STRANGER: &str = "agjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const STUB: &str = "bgjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const FOL_URI: &str = "https://tidal.com/track/1001";
        const NET_URI: &str = "https://tidal.com/track/1002";
        const STUB_URI: &str = "https://tidal.com/track/1003";

        let mode = Arc::new(std::sync::Mutex::new(String::from("mixed")));
        let reach_404 = Arc::new(AtomicBool::new(false));
        let refuse_wot = Arc::new(AtomicBool::new(false));
        let wot_hits = Arc::new(AtomicUsize::new(0));

        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let mock = Router::new()
            .route(
                "/v1/search",
                get({
                    let mode = mode.clone();
                    let refuse_wot = refuse_wot.clone();
                    let wot_hits = wot_hits.clone();
                    move |Query(q): Query<HashMap<String, String>>| {
                        let mode = mode.clone();
                        let refuse_wot = refuse_wot.clone();
                        let wot_hits = wot_hits.clone();
                        async move {
                            if q.get("type").map(String::as_str) == Some("MusicPlaylist") {
                                return Json(serde_json::json!({"items": []})).into_response();
                            }
                            let reach = q.get("reach").map(String::as_str);
                            if reach == Some("wot_2") {
                                wot_hits.fetch_add(1, Ordering::SeqCst);
                                if refuse_wot.load(Ordering::SeqCst) {
                                    return (
                                        StatusCode::BAD_REQUEST,
                                        Json(serde_json::json!({"error": "wot_2 is not supported"})),
                                    )
                                        .into_response();
                                }
                            }
                            let m = mode.lock().unwrap().clone();
                            if m == "empty" {
                                return Json(serde_json::json!({"items": []})).into_response();
                            }
                            if reach == Some("following") {
                                return Json(serde_json::json!({
                                    "items": [{
                                        "id": "f1",
                                        "uri": FOL_URI,
                                        "status": "ok",
                                        "type": "MusicRecording",
                                        "name": "Direct Follow",
                                        "artist": "Fol"
                                    }]
                                }))
                                .into_response();
                            }
                            if reach == Some("wot_2") {
                                return Json(serde_json::json!({
                                    "items": [
                                        {
                                            "id": "f1",
                                            "uri": FOL_URI,
                                            "status": "ok",
                                            "type": "MusicRecording",
                                            "name": "Direct Follow",
                                            "artist": "Fol"
                                        },
                                        {
                                            "id": "n1",
                                            "uri": NET_URI,
                                            "status": "ok",
                                            "type": "MusicRecording",
                                            "name": "Two Hop",
                                            "artist": "Net"
                                        },
                                        {
                                            "id": "n2",
                                            "uri": STUB_URI,
                                            "status": "ok",
                                            "type": "MusicRecording",
                                            "name": "Stub Track",
                                            "artist": "Sub"
                                        }
                                    ]
                                }))
                                .into_response();
                            }
                            Json(serde_json::json!({"items": []})).into_response()
                        }
                    }
                }),
            )
            .route(
                "/nexus/v0/stream/posts",
                get(|| async { Json(serde_json::json!([])) }),
            )
            .route(
                "/nexus/v0/resource/by-uri",
                get(|Query(q): Query<HashMap<String, String>>| async move {
                    let u = q.get("uri").cloned().unwrap_or_default();
                    let tags = if u == FOL_URI {
                        serde_json::json!([{"label": "dub", "taggers": [ANA], "taggers_count": 1}])
                    } else if u == STUB_URI {
                        serde_json::json!([{"label": "idm", "taggers": [STUB], "taggers_count": 1}])
                    } else {
                        serde_json::json!([{"label": "dub", "taggers": [STRANGER, ANA], "taggers_count": 2}])
                    };
                    Json(serde_json::json!({"resource": {"id": "r", "uri": u}, "tags": tags}))
                }),
            )
            .route(
                "/nexus/v1/user/{id}/reach-set",
                get({
                    let reach_404 = reach_404.clone();
                    move || {
                        let reach_404 = reach_404.clone();
                        async move {
                            if reach_404.load(Ordering::SeqCst) {
                                return (StatusCode::NOT_FOUND, "not found").into_response();
                            }
                            Json(serde_json::json!({"authors": [ANA, STUB], "truncated": false}))
                                .into_response()
                        }
                    }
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
                                "relationship": {"following": false, "followed_by": false}
                            })),
                            STRANGER => Some(serde_json::json!({
                                "details": {"id": STRANGER, "name": "Stranger", "links": []},
                                "relationship": {"following": false, "followed_by": false}
                            })),
                            STUB => Some(serde_json::json!({
                                "details": {"id": STUB, "name": "", "links": []},
                                "relationship": {"following": false, "followed_by": false}
                            })),
                            _ => None,
                        })
                        .collect();
                    Json(list)
                }),
            )
            .route(
                "/nexus/v0/user/{id}",
                get({
                    let mode = mode.clone();
                    move || {
                        let mode = mode.clone();
                        async move {
                            let m = mode.lock().unwrap().clone();
                            if m == "not_found" {
                                return (
                                    StatusCode::NOT_FOUND,
                                    Json(serde_json::json!({"error": "user not found"})),
                                )
                                    .into_response();
                            }
                            if m == "nobody" {
                                return Json(serde_json::json!({
                                    "details": {"id": ME, "name": "Me", "links": []},
                                    "counts": {"followers": 0, "following": 0}
                                }))
                                .into_response();
                            }
                            Json(serde_json::json!({
                                "details": {"id": ME, "name": "Me", "links": []},
                                "counts": {"followers": 0, "following": 2}
                            }))
                            .into_response()
                        }
                    }
                }),
            );
        tokio::spawn(async move { axum::serve(l, mock).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let cfg = pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s = crate::tests::state_with(dir.path(), None, cfg).await;
        s.set_contact("test@example.org").unwrap();
        s.set_test_owner(Some(ME));
        let d = s.discovery().unwrap();

        // 1. Short `following` extends with `wot_2`, deduplicated, naming `Ana` (in reach-set + real name),
        // skipping `Stranger` (not in reach-set) and nameless `STUB` (`reason: None`).
        let sec = build_following(&s, &d, Some(ME.into()), Vec::new(), 12).await;
        assert_eq!(sec.items.len(), 3, "{sec:?}");
        let two_hop = sec.items.iter().find(|it| it.uri == NET_URI).unwrap();
        assert_eq!(two_hop.reason.as_deref(), Some("tagged #dub by Ana"));
        let stub_it = sec.items.iter().find(|it| it.uri == STUB_URI).unwrap();
        assert!(
            stub_it.reason.is_none(),
            "nameless stub must never render tagged by key: {:?}",
            stub_it.reason
        );

        // 2. Same via Discover (`/v1/discover/explore/following`) with uncached viewer `ANA` when reach-set 404s: songs still come, no fake names
        invalidate_all();
        reach_404.store(true, Ordering::SeqCst);
        s.set_test_owner(Some(ANA));
        let app = crate::router(s.clone());
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/discover/explore/following")
                    .header("authorization", "Bearer s3cret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        s.set_test_owner(Some(ME));
        assert_eq!(resp.status(), StatusCode::OK);
        let ex: HomeSection =
            serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(ex.items.len(), 3);
        let net_404 = ex.items.iter().find(|it| it.uri == NET_URI).unwrap();
        assert!(
            net_404.reason.is_none(),
            "404 reach-set must keep song and name nobody wrongly: {:?}",
            net_404.reason
        );

        // 2b. Refused `wot_2` (400) is remembered per Pinakes base without issuing another `wot_2` search
        *mode.lock().unwrap() = "empty".into();
        refuse_wot.store(true, Ordering::SeqCst);
        let hits_before_refuse = wot_hits.load(Ordering::SeqCst);
        let refused_1 = build_following(&s, &d, Some(ME.into()), Vec::new(), 12).await;
        assert_eq!(
            wot_hits.load(Ordering::SeqCst),
            hits_before_refuse + 1,
            "first refused wot_2 hits Pinakes once: {refused_1:?}"
        );
        assert!(
            refused_1
                .note
                .as_deref()
                .unwrap_or("")
                .contains("doesn\u{2019}t support My network yet"),
            "refused wot_2 must explain Pinakes refusal: {refused_1:?}"
        );
        let refused_2 = build_following(&s, &d, Some(ANA.into()), Vec::new(), 12).await;
        assert_eq!(
            wot_hits.load(Ordering::SeqCst),
            hits_before_refuse + 1,
            "remembered wot_2 refusal avoids repeat Pinakes call: {refused_2:?}"
        );
        assert!(
            refused_2
                .note
                .as_deref()
                .unwrap_or("")
                .contains("doesn\u{2019}t support My network yet"),
            "remembered refusal keeps explanation: {refused_2:?}"
        );
        refuse_wot.store(false, Ordering::SeqCst);
        *mode.lock().unwrap() = "mixed".into();

        // 3. Nothing there: honest single-line messages for UserNotFound, FollowsNobody, FollowsSomeone
        *mode.lock().unwrap() = "not_found".into();
        let l2 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let p2 = l2.local_addr().unwrap().port();
        let empty_mock = Router::new()
            .route(
                "/v1/search",
                get(|| async { Json(serde_json::json!({"items": []})) }),
            )
            .route(
                "/nexus/v0/stream/posts",
                get(|| async { Json(serde_json::json!([])) }),
            )
            .route(
                "/nexus/v0/user/{id}",
                get({
                    let mode = mode.clone();
                    move || {
                        let mode = mode.clone();
                        async move {
                            match mode.lock().unwrap().as_str() {
                                "not_found" => (
                                    StatusCode::NOT_FOUND,
                                    Json(serde_json::json!({"error": "user not found"})),
                                )
                                    .into_response(),
                                "nobody" => Json(serde_json::json!({
                                    "details": {"id": ME, "name": "Me", "links": []},
                                    "counts": {"followers": 0, "following": 0}
                                }))
                                .into_response(),
                                _ => Json(serde_json::json!({
                                    "details": {"id": ME, "name": "Me", "links": []},
                                    "counts": {"followers": 0, "following": 3}
                                }))
                                .into_response(),
                            }
                        }
                    }
                }),
            );
        tokio::spawn(async move { axum::serve(l2, empty_mock).await.unwrap() });
        let dir2 = tempfile::tempdir().unwrap();
        let s2 = crate::tests::state_with(
            dir2.path(),
            None,
            pm_pubky::config::PmPubkyConfig {
                pinakes_base: format!("http://127.0.0.1:{p2}"),
                nexus_base: format!("http://127.0.0.1:{p2}/nexus"),
                user_agent_contact: "test@example.org".into(),
                ..Default::default()
            },
        )
        .await;
        s2.set_contact("test@example.org").unwrap();
        let d2 = s2.discovery().unwrap();
        let nf = build_following(&s2, &d2, Some(ME.into()), Vec::new(), 12).await;
        assert!(
            nf.note.as_deref().unwrap_or("").contains("user not found"),
            "UserNotFound note: {nf:?}"
        );
        *mode.lock().unwrap() = "nobody".into();
        let nb = build_following(&s2, &d2, Some(ME.into()), Vec::new(), 12).await;
        assert!(
            nb.note.as_deref().unwrap_or("").contains("follows nobody"),
            "FollowsNobody note: {nb:?}"
        );
        *mode.lock().unwrap() = "empty".into();
        let no_tags = build_following(&s2, &d2, Some(ME.into()), Vec::new(), 12).await;
        assert!(
            no_tags.note.as_deref().unwrap_or("").contains("network"),
            "FollowsSomeone empty note: {no_tags:?}"
        );

        // 4. Node `/v1/tags/suggestions` returns `mine`, `following`, and `network` in strict order, dropping `network` on 404
        reach_404.store(false, Ordering::SeqCst);
        let dir3 = tempfile::tempdir().unwrap();
        let l3 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let p3 = l3.local_addr().unwrap().port();
        let r404 = Arc::new(AtomicBool::new(false));
        let picker_mock = Router::new()
            .route(
                "/nexus/v0/stream/resources/by_ids",
                post(|| async {
                    Json(serde_json::json!([{
                        "resource": {"id": "r1", "uri": NET_URI},
                        "tags": [
                            {"label": "dub", "taggers": [ANA], "taggers_count": 1},
                            {"label": "idm", "taggers": [STUB], "taggers_count": 1},
                            {"label": "pop", "taggers": [STRANGER], "taggers_count": 1}
                        ]
                    }]))
                }),
            )
            .route(
                "/nexus/v0/stream/users/by_ids",
                post(|Json(_): Json<serde_json::Value>| async {
                    Json(serde_json::json!([
                        {"details": {"id": ANA, "name": "Ana", "links": []}, "relationship": {"following": true, "followed_by": false}},
                        {"details": {"id": STUB, "name": "Ben", "links": []}, "relationship": {"following": false, "followed_by": false}},
                        {"details": {"id": STRANGER, "name": "Str", "links": []}, "relationship": {"following": false, "followed_by": false}}
                    ]))
                }),
            )
            .route(
                "/nexus/v1/user/{id}/reach-set",
                get({
                    let r404 = r404.clone();
                    move || {
                        let r404 = r404.clone();
                        async move {
                            if r404.load(Ordering::SeqCst) {
                                return (StatusCode::NOT_FOUND, "not found").into_response();
                            }
                            Json(serde_json::json!({"authors": [ANA, STUB], "truncated": false}))
                                .into_response()
                        }
                    }
                }),
            );
        tokio::spawn(async move { axum::serve(l3, picker_mock).await.unwrap() });
        let s3 = crate::tests::state_with(
            dir3.path(),
            None,
            pm_pubky::config::PmPubkyConfig {
                pinakes_base: format!("http://127.0.0.1:{p3}"),
                nexus_base: format!("http://127.0.0.1:{p3}/nexus"),
                user_agent_contact: "test@example.org".into(),
                ..Default::default()
            },
        )
        .await;
        s3.set_contact("test@example.org").unwrap();
        s3.set_test_owner(Some(ME));
        let app3 = crate::router(s3);
        let sug_resp = app3
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!(
                        "/v1/tags/suggestions?uri={}",
                        NET_URI.replace(':', "%3A").replace('/', "%2F")
                    ))
                    .header("authorization", "Bearer s3cret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let sug: serde_json::Value =
            serde_json::from_slice(&sug_resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(sug["following"][0]["label"], "dub", "{sug}");
        assert_eq!(
            sug["network"][0]["label"], "idm",
            "only reach-set 2-hop tag in network: {sug}"
        );
        assert_eq!(
            sug["network"].as_array().unwrap().len(),
            1,
            "stranger outside reach-set excluded: {sug}"
        );

        // With 404 reach-set (`OTHER` uncached viewer), `following` stays and `network` is empty
        r404.store(true, Ordering::SeqCst);
        let dir4 = tempfile::tempdir().unwrap();
        let s4 = crate::tests::state_with(
            dir4.path(),
            None,
            pm_pubky::config::PmPubkyConfig {
                pinakes_base: format!("http://127.0.0.1:{p3}"),
                nexus_base: format!("http://127.0.0.1:{p3}/nexus"),
                user_agent_contact: "test@example.org".into(),
                ..Default::default()
            },
        )
        .await;
        s4.set_contact("test@example.org").unwrap();
        s4.set_test_owner(Some(ANA));
        let app4 = crate::router(s4);
        let sug_404_resp = app4
            .oneshot(
                Request::builder()
                    .uri(format!(
                        "/v1/tags/suggestions?uri={}",
                        NET_URI.replace(':', "%3A").replace('/', "%2F")
                    ))
                    .header("authorization", "Bearer s3cret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let sug_404: serde_json::Value =
            serde_json::from_slice(&sug_404_resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(sug_404["following"][0]["label"], "dub", "{sug_404}");
        assert!(sug_404["network"].as_array().unwrap().is_empty(), "{sug_404}");
    }

    #[tokio::test]
    async fn tag_page_resolves_shared_collection_creator_via_nexus() {
        let _home_lock = crate::tests::HOME_TEST_LOCK.lock().await;
        const ME: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        const ANA: &str = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
        const UNKNOWN: &str = "agjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";
        let known_id = pm_pubky::v1::id_of(1_700_000_000_000_123);
        let unknown_id = pm_pubky::v1::id_of(1_700_000_000_000_456);
        let known_uri = format!("pubky://{ANA}/pub/social/v1/posts/{known_id}");
        let unknown_uri = format!("pubky://{UNKNOWN}/pub/social/v1/posts/{unknown_id}");

        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let known_u = known_uri.clone();
        let unknown_u = unknown_uri.clone();
        let fail = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let fail_n = fail.clone();
        let mock = Router::new()
            .route(
                "/v1/search",
                get(move || {
                    let known_u = known_u.clone();
                    let unknown_u = unknown_u.clone();
                    async move {
                        Json(serde_json::json!({
                            "items": [
                                {
                                    "id": "col-known",
                                    "uri": known_u,
                                    "status": "ok",
                                    "type": "MusicPlaylist",
                                    "type_path": ["Thing", "CreativeWork", "MusicPlaylist"],
                                    "name": "Late Night Dub",
                                    "artist": null,
                                    "site": "Pubky",
                                    "also_on": [],
                                    "collections": 0
                                },
                                {
                                    "id": "col-unknown",
                                    "uri": unknown_u,
                                    "status": "ok",
                                    "type": "MusicPlaylist",
                                    "type_path": ["Thing", "CreativeWork", "MusicPlaylist"],
                                    "name": "Mystery Set",
                                    "artist": null,
                                    "site": "Pubky",
                                    "also_on": [],
                                    "collections": 0
                                }
                            ],
                            "facets": {"tags": []}
                        }))
                    }
                }),
            )
            .route(
                "/nexus/v0/stream/users/by_ids",
                post(move |Json(b): Json<serde_json::Value>| {
                    let fail_now = fail_n.load(std::sync::atomic::Ordering::SeqCst);
                    async move {
                        if fail_now {
                            return (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!([])));
                        }
                        let ids: Vec<String> = serde_json::from_value(b["user_ids"].clone()).unwrap();
                        let list: Vec<_> = ids
                            .into_iter()
                            .filter(|id| id == ANA)
                            .map(|_| {
                                serde_json::json!({
                                    "details": {"id": ANA, "name": "Ana", "links": []},
                                    "relationship": {"following": false, "followed_by": false}
                                })
                            })
                            .collect();
                        (StatusCode::OK, Json(serde_json::json!(list)))
                    }
                }),
            );
        tokio::spawn(async move { axum::serve(l, mock).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let cfg = pm_pubky::config::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{port}"),
            nexus_base: format!("http://127.0.0.1:{port}/nexus"),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        };
        let s = crate::tests::state_with(dir.path(), None, cfg).await;
        s.set_contact("test@example.org").unwrap();
        s.set_test_owner(Some(ME));
        let caller = crate::accounts::Caller {
            role: crate::accounts::Role::Owner,
            key: None,
        };
        let q = HomeQuery {
            labels: Some("dub-creator".into()),
            suggested: Some(false),
            ..Default::default()
        };

        // Nexus failing marks the section partial without caching blank creators or showing short keys.
        let sec_down = cached_section_for(&s, &caller, "tag", &q).await;
        assert!(sec_down.partial, "{sec_down:?}");
        assert_eq!(sec_down.items.len(), 2, "{sec_down:?}");
        assert!(
            sec_down.items.iter().all(|it| it.artist.is_none()),
            "Nexus error must not fall back to short key: {sec_down:?}"
        );

        // Once Nexus answers, retry resolves known names and falls back to short key when unnamed.
        fail.store(false, std::sync::atomic::Ordering::SeqCst);
        let sec = cached_section_for(&s, &caller, "tag", &q).await;
        assert!(!sec.partial, "{sec:?}");
        assert_eq!(sec.items.len(), 2, "{sec:?}");
        let known = sec.items.iter().find(|it| it.uri == known_uri).unwrap();
        assert_eq!(known.artist.as_deref(), Some("Ana"), "{known:?}");
        let unknown = sec.items.iter().find(|it| it.uri == unknown_uri).unwrap();
        assert_eq!(
            unknown.artist.as_deref(),
            Some(crate::profiles::short(UNKNOWN).as_str()),
            "{unknown:?}"
        );
    }

    #[tokio::test]
    async fn oversized_geocode_is_refused() {
        let base = crate::capped::test_http::serve(|_| crate::capped::test_http::MockReply::Oversized {
            status: "200 OK",
            content_type: "application/json",
            stated_len: true,
            prefix: br#"[{"name":"Berlin","lat":"52.5","lon":"13.4"}"#,
            suffix: b"]",
            total_len: crate::capped::SMALL_JSON_MAX + 1,
        });
        let dir = tempfile::tempdir().unwrap();
        let s = crate::tests::state(dir.path(), None).await;
        *s.nominatim_base.write().unwrap() = base;
        let err = super::geocode(&s, "Berlin").await.unwrap_err();
        let needle = format!("longer than {} KiB", crate::capped::SMALL_JSON_MAX >> 10);
        assert!(err.message.contains(&needle), "{}", err.message);
    }
}
