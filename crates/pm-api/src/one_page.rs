//! One page per artist and one per album, whichever source it was opened from: the `lib-`,
//! `tidal-`, `mb-` and `u-` (Qobuz) ids of the same artist answer the same page. The library's page
//! when it has the artist, else the first connected service in the person's play order.
//!
//! Joined by ids only, never by name: an artist by the MusicBrainz id and the services' links that
//! Pinakes and MusicBrainz keep for it, an album by its barcode (UPC) or its MusicBrainz release
//! group. A name only says which library artists or albums are worth checking. Unsure stays apart,
//! and an edition ("Deluxe", "2011 Remaster") is a release of its own.
//!
//! What needs a request runs beside the page: a page waits a moment for it, then answers without
//! it and says so (`about_pending`), and the page asks again. Every answer is kept in the library.

use crate::discover::{access, page_id, service_access, url_of_page, Access, External};
use crate::state::NodeState;
use crate::types::*;
use pm_library::matching::{plain_name, plain_title};
use pm_library::Library;
use pm_model::{Mbid, MusicUri};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

/// The services whose lists are read into a page (when they play here).
const LISTED: [&str; 2] = ["tidal", "qobuz"];
/// An artist's links are asked again after a day; none, or no answer, sooner.
const LINKS_FOR: i64 = 24 * 3600;
const NO_LINKS_FOR: i64 = 3600;
/// A barcode or an album's facts don't change; one without an answer is asked again after a while.
const FACTS_FOR: i64 = 365 * 24 * 3600;
const NO_ANSWER_FOR: i64 = 600;
/// How long a service's page waits for what isn't kept yet: it may turn out to be the library's.
const WAIT: Duration = Duration::from_millis(1500);
/// The library's own page is there at once.
const WAIT_LIBRARY: Duration = Duration::from_millis(300);
/// Library artists or albums of one name that are checked by id.
const NAMESAKES: usize = 3;
/// Services' releases whose release group is asked at MusicBrainz for one artist page.
const GROUPS_ASKED: usize = 40;
const TOP_SONGS: usize = 10;

/// An artist or album at a service.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Ref {
    service: &'static str,
    id: String,
    url: String,
}

impl Ref {
    /// The `kind` (`artist`, `album`) a link names, on a service with item pages.
    fn of(url: &str, kind: &str) -> Option<Self> {
        let (service, k, id) = pm_sources::pages::service_item(url).filter(|(_, k, _)| *k == kind)?;
        let url = url_of_page(k, &page_id(url))?;
        Some(Self { service, id, url })
    }

    fn page(&self) -> String {
        page_id(&self.url)
    }

    fn version(&self, kind: &str, label: String) -> Version {
        Version {
            source: self.service.into(),
            id: format!("{kind}:{}", self.id),
            label,
            url: self.url.clone(),
            uri: None,
            page: Some(self.page()),
            ..Default::default()
        }
    }
}

fn add(refs: &mut Vec<Ref>, r: Ref) {
    if !refs.contains(&r) {
        refs.push(r);
    }
}

// ---- what is kept, and what runs beside a page ---------------------------------------------------

fn kept<T: DeserializeOwned>(s: &NodeState, key: &str, found_for: i64, none_for: i64) -> Option<Option<T>> {
    let j = s
        .library
        .lock()
        .expect("library poisoned")
        .get_setting(key)
        .ok()
        .flatten()?;
    let (at, v): (i64, Option<T>) = serde_json::from_str(&j).ok()?;
    let ttl = if v.is_some() { found_for } else { none_for };
    (pm_library::db::now_unix() - at < ttl).then_some(v)
}

fn keep<T: Serialize>(s: &NodeState, key: &str, v: &Option<T>) {
    let j = serde_json::to_string(&(pm_library::db::now_unix(), v)).expect("serializes");
    let _ = s.library.lock().expect("library poisoned").set_setting(key, &j);
}

fn under_way() -> &'static Mutex<HashSet<String>> {
    static F: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    F.get_or_init(Default::default)
}

/// Taken out of [`under_way`] however the work ends (a panic too).
struct UnderWay(String);

impl Drop for UnderWay {
    fn drop(&mut self) {
        under_way()
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&self.0);
    }
}

/// `work`'s answer when it is there within `wait`. It runs on without the page, and once at a time
/// per `key` (and node): `None` while it is under way.
async fn soon<T, F>(s: &Arc<NodeState>, key: String, wait: Duration, work: F) -> Option<T>
where
    T: Send + 'static,
    F: Future<Output = T> + Send + 'static,
{
    let key = format!("{:p}|{key}", Arc::as_ptr(s));
    if !under_way()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(key.clone())
    {
        return None;
    }
    let task = crate::accounts::spawn_asking(async move {
        let _done = UnderWay(key);
        work.await
    });
    tokio::time::timeout(wait, task).await.ok()?.ok()
}

// ---- artists -------------------------------------------------------------------------------------

/// Whether Pinakes is not sure that a link is the same thing.
fn maybe(a: &pm_pubky::pinakes::AlsoOn) -> bool {
    a.extra.get("maybe").and_then(serde_json::Value::as_bool) == Some(true)
        || a.extra.get("kind").and_then(serde_json::Value::as_str) == Some("maybe")
}

const FAIL_COOLDOWN: Duration = Duration::from_secs(60);

fn cooldowns() -> &'static Mutex<HashMap<String, std::time::Instant>> {
    static C: OnceLock<Mutex<HashMap<String, std::time::Instant>>> = OnceLock::new();
    C.get_or_init(Default::default)
}

fn cool_key(s: &NodeState, key: &str) -> String {
    format!("{:#x}|{key}", s as *const NodeState as usize)
}

fn mb_cooling(s: &NodeState, key: &str) -> bool {
    let now = std::time::Instant::now();
    let k = cool_key(s, key);
    let mut map = cooldowns().lock().unwrap_or_else(|p| p.into_inner());
    map.retain(|_, until| *until > now);
    map.contains_key(&k)
}

fn mb_cool(s: &NodeState, key: &str) {
    let now = std::time::Instant::now();
    let k = cool_key(s, key);
    let mut map = cooldowns().lock().unwrap_or_else(|p| p.into_inner());
    map.retain(|_, until| *until > now);
    map.insert(k, now + FAIL_COOLDOWN);
}

/// The links Pinakes is sure are the same thing as `uri`, and whether Pinakes answered cleanly
/// (so a missing discovery client or transient network/5xx error is never cached as empty).
async fn pinakes_links(s: &NodeState, uri: &str) -> (Vec<String>, bool) {
    let Some(d) = s.discovery() else {
        return (Vec::new(), false);
    };
    let card = d.pinakes().card_with_also_on(uri);
    match tokio::time::timeout(Duration::from_secs(5), card).await {
        Ok(Ok(Some((_, also)))) => (
            also.iter().filter(|a| !maybe(a)).map(|a| a.uri.clone()).collect(),
            true,
        ),
        Ok(Ok(None)) => (Vec::new(), true),
        _ => (Vec::new(), false),
    }
}

/// The services' pages Pinakes groups with an artist's page, for one whose MusicBrainz id isn't
/// known.
async fn grouped_with(s: &NodeState, r: &Ref, refresh: bool) -> Vec<Ref> {
    let key = format!("artist.group.{}.{}", r.service, r.id);
    let urls = match (!refresh)
        .then(|| kept::<Vec<String>>(s, &key, LINKS_FOR, NO_LINKS_FOR))
        .flatten()
    {
        Some(urls) => urls.unwrap_or_default(),
        None => {
            let (mut urls, ok) = pinakes_links(s, &r.url).await;
            urls.retain(|u| Ref::of(u, "artist").is_some());
            if ok {
                keep(s, &key, &(!urls.is_empty()).then(|| urls.clone()));
            }
            urls
        }
    };
    urls.iter().filter_map(|u| Ref::of(u, "artist")).collect()
}

/// An artist's pages at the services, by MusicBrainz id: from Pinakes' card of that id, merged
/// with MusicBrainz whenever any listed service (`tidal`, `qobuz`) is still missing.
async fn links_of(s: &Arc<NodeState>, mbid: Mbid, refresh: bool) -> Vec<Ref> {
    let key = format!("artist.links.{mbid}");
    let refs = |urls: &[String]| {
        let mut out = Vec::new();
        for r in urls.iter().filter_map(|u| Ref::of(u, "artist")) {
            add(&mut out, r);
        }
        out
    };
    if !refresh {
        if let Some(urls) = kept::<Vec<String>>(s, &key, LINKS_FOR, NO_LINKS_FOR) {
            return refs(&urls.unwrap_or_default());
        }
    }
    let uri = format!("https://musicbrainz.org/artist/{mbid}");
    let (mut urls, pinakes_ok) = pinakes_links(s, &uri).await;
    let missing_listed = LISTED
        .iter()
        .any(|svc| !refs(&urls).iter().any(|r| r.service == *svc));
    let mut mb_ok = !missing_listed;
    if missing_listed && !s.contact().trim().is_empty() {
        let base = s.info_bases.read().expect("info bases").musicbrainz.clone();
        let url = format!(
            "{}/ws/2/artist/{mbid}?inc=url-rels&fmt=json",
            base.trim_end_matches('/')
        );
        if refresh || !mb_cooling(s, &url) {
            match crate::about::get_json_status(s, &url).await {
                crate::about::MbResponse::Json(v) => {
                    urls.extend(
                        v["relations"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter(|r| r["ended"].as_bool() != Some(true))
                            .filter_map(|r| r["url"]["resource"].as_str().map(str::to_string)),
                    );
                    mb_ok = true;
                }
                crate::about::MbResponse::Missing => mb_ok = true,
                crate::about::MbResponse::Unavailable => {
                    mb_cool(s, &url);
                    mb_ok = false;
                }
            }
        }
    }
    urls.retain(|u| Ref::of(u, "artist").is_some());
    let found = refs(&urls);
    if pinakes_ok && mb_ok {
        keep(s, &key, &(!urls.is_empty()).then_some(urls));
    }
    found
}

/// The library's artists called `name`, with their MusicBrainz ids: candidates, not answers.
fn artists_called(lib: &Library, name: &str) -> Vec<(i64, Mbid)> {
    let name = plain_name(name);
    if name.is_empty() {
        return Vec::new();
    }
    lib.list_artists()
        .unwrap_or_default()
        .into_iter()
        .filter(|a| plain_name(&a.name) == name)
        .filter_map(|a| Some((a.id, lib.artist_match(a.id).ok()??.mbid)))
        .take(NAMESAKES)
        .collect()
}

/// One artist: the library's own, the MusicBrainz id, and the pages at the services.
#[derive(Debug, Clone, Default)]
struct Artist {
    lib: Option<i64>,
    mbid: Option<Mbid>,
    refs: Vec<Ref>,
}

/// Who an artist page is about, from what the page itself says.
#[derive(Debug, Clone, Default)]
struct Asked {
    lib: Option<i64>,
    mbid: Option<Mbid>,
    refs: Vec<Ref>,
    name: String,
}

fn artist_mbid(uri: Option<&str>) -> Option<Mbid> {
    match MusicUri::parse(uri?).ok()? {
        MusicUri::Artist { mbid } => Some(mbid),
        _ => None,
    }
}

async fn find_artist(s: Arc<NodeState>, a: Asked, refresh: bool) -> Artist {
    let mut out = Artist {
        lib: a.lib,
        mbid: a.mbid,
        refs: a.refs.clone(),
    };
    if out.mbid.is_none() && out.lib.is_none() {
        // The service's page says no id: the library's artists of that name, each proven by its own
        // links naming this very page
        let called = artists_called(&s.library.lock().expect("library poisoned"), &a.name);
        for (n, mbid) in called {
            if links_of(&s, mbid, refresh)
                .await
                .iter()
                .any(|l| a.refs.contains(l))
            {
                out.lib = Some(n);
                out.mbid = Some(mbid);
                break;
            }
        }
    }
    let Some(mbid) = out.mbid else {
        for r in a.refs {
            for other in grouped_with(&s, &r, refresh).await {
                add(&mut out.refs, other);
            }
        }
        out.refs = in_play_order(&s, out.refs, |r| r.service);
        return out;
    };
    if out.lib.is_none() {
        let lib = s.library.lock().expect("library poisoned");
        out.lib = lib.artist_by_mbid(mbid).ok().flatten().map(|a| a.id).or_else(|| {
            artists_called(&lib, &a.name)
                .into_iter()
                .find(|(_, m)| *m == mbid)
                .map(|(n, _)| n)
        });
    }
    // The links of the id first: they are the same whichever page was opened
    let mut refs = links_of(&s, mbid, refresh).await;
    for r in a.refs {
        add(&mut refs, r);
    }
    out.refs = in_play_order(&s, refs, |r| r.service);
    out
}

/// Sorted by the person's play order; a service that isn't in it comes last.
fn in_play_order<T>(s: &NodeState, mut v: Vec<T>, service: impl Fn(&T) -> &'static str) -> Vec<T> {
    let order = crate::play_from::global_order(&s.library.lock().expect("library poisoned"));
    v.sort_by_key(|x| order.iter().position(|o| o == service(x)).unwrap_or(usize::MAX));
    v
}

/// The refs that play here, in the person's play order.
fn playing(s: &NodeState, refs: &[Ref]) -> Vec<Ref> {
    let acc = service_access(s);
    let out: Vec<Ref> = refs
        .iter()
        .filter(|r| LISTED.contains(&r.service) && access(&acc, r.service) == Access::Full)
        .cloned()
        .collect();
    in_play_order(s, out, |r| r.service)
}

/// What each service lists, in the order of `refs`; `None` for one still on its way.
async fn read(
    s: &Arc<NodeState>,
    refs: &[Ref],
    refresh: impl Fn(&Ref) -> bool,
    wait: Duration,
) -> Vec<Option<External>> {
    let asks = refs.iter().map(|r| {
        let (st, url, rf) = (s.clone(), r.url.clone(), refresh(r));
        let task =
            crate::accounts::spawn_asking(
                async move { crate::discover::load_external_with(&st, &url, rf).await },
            );
        async move {
            let ext = tokio::time::timeout(wait, task).await.ok()?.ok()?;
            (!ext.pending).then_some(ext)
        }
    });
    futures_util::future::join_all(asks).await
}

/// Barcodes are the same number with and without leading zeros.
fn barcode(upc: &str) -> Option<String> {
    let n = pm_model::Upc::parse(upc).ok()?;
    let n = n.as_str().trim_start_matches('0').to_string();
    (!n.is_empty()).then_some(n)
}

/// A release on an artist's page, with what tells it apart.
#[derive(Debug, Clone)]
struct Release {
    album: ItemAlbum,
    /// The library's own.
    mine: bool,
    /// Long enough to be an album and not a single of the same name.
    long: bool,
    group: Option<Mbid>,
}

impl Release {
    fn title(&self) -> String {
        plain_name(&self.album.title)
    }
}

fn release_year(x: &ItemAlbum) -> Option<i32> {
    x.year
        .or_else(|| x.release.released.as_deref()?.get(..4)?.parse().ok())
}

fn compatible_year(a: &ItemAlbum, b: &ItemAlbum) -> bool {
    !matches!((release_year(a), release_year(b)), (Some(x), Some(y)) if x != y)
}

/// Whether two services' releases of one title are the same: typed the same (compilation and
/// secondary types too), and out the same year.
fn alike(a: &ItemAlbum, b: &ItemAlbum) -> bool {
    a.release.release_type == b.release.release_type
        && a.release.compilation == b.release.compilation
        && a.release.secondary_types == b.release.secondary_types
        && release_year(a).is_some()
        && release_year(a) == release_year(b)
}

/// The library's releases, then those the services have beyond them, each once. The same release:
/// the same barcode or release group. In this list alone, where the artist is known by id, also the
/// same whole title (its edition words included), when it is the only one of that title on both
/// sides and nothing (barcode, release group, year) conflicts: that hides a tile, it joins no page.
fn releases(
    mine: Vec<Release>,
    services: Vec<Vec<ItemAlbum>>,
    groups: &HashMap<String, Mbid>,
) -> Vec<ItemAlbum> {
    let mut out = mine;
    for list in services {
        let here = out.len();
        for a in &list {
            let title = plain_name(&a.title);
            let code = a.upc.as_deref().and_then(barcode);
            let group = code.as_ref().and_then(|c| groups.get(c)).copied();
            let same_title = |x: &ItemAlbum| plain_name(&x.title) == title;
            let known = out[..here].iter().position(|r| {
                let r_code = r.album.upc.as_deref().and_then(barcode);
                if let (Some(c1), Some(c2)) = (code.as_deref(), r_code.as_deref()) {
                    return c1 == c2;
                }
                if title.is_empty() || r.title() != title {
                    return false;
                }
                if !compatible_year(&r.album, a) {
                    return false;
                }
                // Release-group equality only settles cases without conflicting year/type/kind
                let fits_pool = |x: &ItemAlbum| match r.mine {
                    true => !r.long || x.release.release_type.as_deref() == Some("album"),
                    false => alike(&r.album, x),
                };
                if !fits_pool(a) {
                    return false;
                }
                if let (Some(g1), Some(g2)) = (group, r.group) {
                    return g1 == g2;
                }
                // The only one of its title that fits, among theirs (without hiding eponymous albums
                // from another year as unambiguous) and among those listed already
                let listed =
                    |x: &Release| x.mine == r.mine && x.title() == title && (x.mine || alike(&x.album, a));
                list.iter().filter(|x| same_title(x) && fits_pool(x)).count() == 1
                    && out[..here].iter().filter(|x| listed(x)).count() == 1
            });
            if let Some(k) = known {
                let had = &mut out[k].album;
                had.upc = had.upc.take().or_else(|| a.upc.clone());
                had.year = had.year.or(a.year);
                if out[k].group.is_none() {
                    out[k].group = group;
                }
                continue;
            }
            out.push(Release {
                album: a.clone(),
                mine: false,
                long: false,
                group,
            });
        }
    }
    let (own, more): (Vec<_>, Vec<_>) = out.into_iter().partition(|r| r.mine);
    let sorted = |v: Vec<Release>| {
        let mut v: Vec<ItemAlbum> = v.into_iter().map(|r| r.album).collect();
        crate::releases::sort_albums(&mut v);
        v
    };
    let mut all = sorted(own);
    all.extend(sorted(more));
    all
}

/// The MusicBrainz release group a barcode names, when it names one only.
async fn group_of(s: &NodeState, upc: &str, refresh: bool) -> Option<Mbid> {
    let code = barcode(upc)?;
    let key = format!("mb.group.{code}");
    if !refresh {
        if let Some(v) = kept::<String>(s, &key, FACTS_FOR, LINKS_FOR) {
            return Mbid::parse(&v?).ok();
        }
    }
    let cool = format!("group:{code}");
    if s.contact().trim().is_empty() || (!refresh && mb_cooling(s, &cool)) {
        return None;
    }
    let base = s.info_bases.read().expect("info bases").musicbrainz.clone();
    // As printed on the sleeve: 12 digits, or 13 with a zero before them
    let query = format!("barcode:{code} OR barcode:{code:0>12} OR barcode:{code:0>13}");
    let url = format!(
        "{}/ws/2/release?query={}&fmt=json&limit=25",
        base.trim_end_matches('/'),
        crate::about::urlencode(&query)
    );
    // Transient upstream failure is cooled down in memory only; confirmed absence / empty hit is kept
    let v = match crate::about::get_json_status(s, &url).await {
        crate::about::MbResponse::Json(v) => v,
        crate::about::MbResponse::Missing => {
            keep(s, &key, &None::<String>);
            return None;
        }
        crate::about::MbResponse::Unavailable => {
            mb_cool(s, &cool);
            return None;
        }
    };
    let Some(releases) = v["releases"].as_array() else {
        mb_cool(s, &cool);
        return None;
    };
    let groups: HashSet<&str> = releases
        .iter()
        .filter(|r| r["barcode"].as_str().and_then(barcode).as_deref() == Some(code.as_str()))
        .filter_map(|r| r["release-group"]["id"].as_str())
        .collect();
    let one = (groups.len() == 1)
        .then(|| groups.into_iter().next().map(str::to_string))
        .flatten();
    keep(s, &key, &one);
    Mbid::parse(&one?).ok()
}

/// The release groups kept for these barcodes, and the barcodes not asked yet.
fn groups_kept(s: &NodeState, codes: Vec<String>, refresh: bool) -> (HashMap<String, Mbid>, Vec<String>) {
    let mut known = HashMap::new();
    let mut left = Vec::new();
    let has_contact = !s.contact().trim().is_empty();
    for c in codes {
        if refresh {
            if has_contact {
                left.push(c);
            }
            continue;
        }
        match kept::<String>(s, &format!("mb.group.{c}"), FACTS_FOR, LINKS_FOR) {
            Some(Some(m)) => {
                if let Ok(m) = Mbid::parse(&m) {
                    known.insert(c, m);
                }
            }
            Some(None) => {}
            None => {
                if has_contact && !mb_cooling(s, &format!("group:{c}")) {
                    left.push(c);
                }
            }
        }
    }
    (known, left)
}

fn library_releases(lib: &Library, albums: &[ItemAlbum]) -> Vec<Release> {
    albums
        .iter()
        .map(|a| {
            let n = a.id.strip_prefix("lib-").and_then(|n| n.parse::<i64>().ok());
            let upc = n
                .and_then(|n| lib.get_album(n).ok()?)
                .and_then(|x| x.upc.map(|u| u.to_string()));
            Release {
                album: ItemAlbum { upc, ..a.clone() },
                mine: true,
                long: n
                    .and_then(|n| lib.album_track_ids(n).ok())
                    .is_some_and(|t| t.len() >= 7),
                group: n.and_then(|n| lib.album_match(n).ok()?).map(|m| m.mbid),
            }
        })
        .collect()
}

fn song_key(t: &ItemTrack) -> (String, Vec<String>) {
    let base = plain_title(&t.title);
    let base = if base.is_empty() {
        t.title.trim().to_lowercase()
    } else {
        base
    };
    (base, pm_library::album_fit::qualifiers(&t.title))
}

/// The top songs, from the sources in the play order, a song once (a service's "2011 Remaster" of
/// one already listed is left out, while distinct live/remix/acoustic versions stay).
fn top_songs(sources: Vec<Vec<ItemTrack>>) -> Vec<ItemTrack> {
    let mut seen = HashSet::new();
    let mut out: Vec<ItemTrack> = Vec::new();
    for (k, list) in sources.into_iter().enumerate() {
        let had = seen.clone();
        for t in list {
            if out.len() >= TOP_SONGS {
                return out;
            }
            let title = song_key(&t);
            if k > 0 && had.contains(&title) {
                continue;
            }
            seen.insert(title);
            out.push(t);
        }
    }
    out
}

// ---- albums --------------------------------------------------------------------------------------

/// Outcome of reading album metadata from a streaming service.
pub(crate) enum FactsAnswer {
    Found(AlbumFacts),
    /// Confirmed absent (HTTP 404).
    Missing,
    /// Disabled source, unsigned-in caller, or transient failure: never cached globally.
    Unavailable,
}

/// What a service says of an album, kept: it doesn't change.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct AlbumFacts {
    pub title: String,
    #[serde(default)]
    pub upc: Option<String>,
    /// `FLAC 24/96`, when the service says it.
    #[serde(default)]
    pub quality: Option<String>,
    /// The artist's name and link there.
    #[serde(default)]
    pub artist: Option<(String, String)>,
}

async fn facts_of(s: &NodeState, r: &Ref, refresh: bool) -> Option<AlbumFacts> {
    if !s.source_enabled(r.service) {
        return None;
    }
    let key = format!("album.facts.{}.{}", r.service, r.id);
    if !refresh {
        if let Some(v) = kept(s, &key, FACTS_FOR, NO_ANSWER_FOR) {
            return v;
        }
    }
    let ans = match r.service {
        "tidal" => crate::tidal::album_facts(s, &r.id).await,
        "qobuz" => crate::qobuz::facts_of_album(s, &r.id).await,
        _ => return None,
    };
    match ans {
        FactsAnswer::Found(f) => {
            keep(s, &key, &Some(f.clone()));
            Some(f)
        }
        FactsAnswer::Missing => {
            keep(s, &key, &None::<AlbumFacts>);
            None
        }
        FactsAnswer::Unavailable => None,
    }
}

/// An album as it is compared with another one.
#[derive(Debug, Clone, Default)]
struct Known {
    title: String,
    upc: Option<String>,
    group: Option<Mbid>,
}

/// The same release: the same barcode (two different barcodes never match), or the same release
/// group under the same whole title (a deluxe edition is in its album's group too). The release
/// group of a barcode is asked only when that decides it.
async fn same_album(s: &NodeState, a: &Known, b: &Known, refresh: bool) -> bool {
    let code = |k: &Known| k.upc.as_deref().and_then(barcode);
    let (ca, cb) = (code(a), code(b));
    if let (Some(ca), Some(cb)) = (ca, cb) {
        return ca == cb;
    }
    let (ta, tb) = (plain_name(&a.title), plain_name(&b.title));
    // (a MusicBrainz id whose title didn't come: the release group both name is enough,
    // unlike two different punctuation-only titles whose plain_name stripped everything)
    if ta.is_empty() || tb.is_empty() {
        let missing_raw = a.title.trim().is_empty() || b.title.trim().is_empty();
        return missing_raw && a.group.is_some() && a.group == b.group;
    }
    if ta != tb {
        return false;
    }
    let ga = match (a.group, &a.upc) {
        (Some(g), _) => Some(g),
        (None, Some(u)) => group_of(s, u, refresh).await,
        _ => None,
    };
    let Some(ga) = ga else { return false };
    let gb = match (b.group, &b.upc) {
        (Some(g), _) => Some(g),
        (None, Some(u)) => group_of(s, u, refresh).await,
        _ => None,
    };
    gb == Some(ga)
}

#[derive(Debug, Clone, Default)]
struct Album {
    lib: Option<i64>,
    /// Each with its quality.
    refs: Vec<(Ref, Option<String>)>,
    /// The artist's page, for a service's album that names only the name.
    artist: Option<PageLink>,
    /// True while a service's artist discography fetch is still in flight.
    pending: bool,
}

#[derive(Debug, Clone, Default)]
struct AskedAlbum {
    lib: Option<i64>,
    own: Option<Ref>,
    known: Known,
    /// Links the page already has for it: candidates.
    links: Vec<Ref>,
    /// The library's artist of it.
    artist: Option<i64>,
}

/// The artist of a library album: its first song's.
fn artist_of(lib: &Library, album: i64) -> Option<i64> {
    let first = lib.album_songs(album).ok()?.into_iter().next()?;
    first.track.artists.first()?.id
}

async fn find_album(s: Arc<NodeState>, a: AskedAlbum, refresh: bool) -> Album {
    let mut out = Album {
        lib: a.lib,
        ..Album::default()
    };
    let mut known = a.known.clone();
    let mut artist = Asked::default();
    if let Some(own) = &a.own {
        if let Some(f) = facts_of(&s, own, refresh).await {
            known.upc = known.upc.or(f.upc);
            if !f.title.is_empty() {
                known.title = f.title;
            }
            if let Some((name, url)) = f.artist {
                artist.refs.extend(Ref::of(&url, "artist"));
                artist.name = name.clone();
                out.artist = Some(PageLink {
                    name,
                    id: Some(page_id(&url)),
                });
            }
            out.refs.push((own.clone(), f.quality));
        } else {
            out.refs.push((own.clone(), None));
        }
    }
    // The library's album: by the barcode, else one of the same whole title, proven by its group
    if out.lib.is_none() {
        let candidates: Vec<(i64, Known)> = {
            let lib = s.library.lock().expect("library poisoned");
            let mut found: Vec<pm_model::Album> = lib
                .search_albums(&known.title, 50)
                .unwrap_or_default()
                .into_iter()
                .filter(|x| plain_name(&x.title) == plain_name(&known.title))
                .take(NAMESAKES)
                .collect();
            if let Some(code) = known.upc.as_deref().and_then(barcode) {
                for form in [format!("{code:0>12}"), format!("{code:0>13}"), code] {
                    let by = pm_model::Upc::parse(&form)
                        .ok()
                        .and_then(|u| lib.album_by_upc(&u).ok().flatten());
                    found.extend(by);
                }
            }
            if let Some(g) = known.group {
                found.extend(lib.album_by_release_group_mbid(g).ok().flatten());
            }
            found
                .into_iter()
                .filter_map(|x| {
                    let n = x.id?;
                    let k = Known {
                        title: x.title,
                        upc: x.upc.map(|u| u.to_string()),
                        group: lib.album_match(n).ok().flatten().map(|m| m.mbid),
                    };
                    Some((n, k))
                })
                .collect()
        };
        for (n, k) in candidates {
            if same_album(&s, &known, &k, refresh).await {
                out.lib = Some(n);
                if known.title.is_empty() {
                    known.title = k.title;
                }
                known.group = known.group.or(k.group);
                known.upc = known.upc.or(k.upc);
                break;
            }
        }
    }
    // The other services: the links at hand, and the releases of that title by the same artist
    let mut candidates = a.links.clone();
    let theirs = a
        .artist
        .or_else(|| artist_of(&s.library.lock().expect("library poisoned"), out.lib?));
    if let Some(n) = theirs {
        let lib = s.library.lock().expect("library poisoned");
        artist.lib = Some(n);
        artist.mbid = lib.artist_match(n).ok().flatten().map(|m| m.mbid);
    }
    if artist.mbid.is_some() || !artist.refs.is_empty() {
        let found = find_artist(s.clone(), artist, refresh).await;
        let refs = playing(&s, &found.refs);
        let lists = read(&s, &refs, |_| refresh, crate::discover::CONTENTS_BUDGET * 4).await;
        out.pending = lists.iter().any(Option::is_none);
        for ext in lists.into_iter().flatten() {
            for x in ext.contents.albums {
                if plain_name(&x.title) == plain_name(&known.title) {
                    candidates.extend(Ref::of(&x.page, "album"));
                }
            }
        }
    }
    for r in playing(&s, &candidates) {
        if out.refs.iter().any(|(had, _)| had.service == r.service) {
            continue;
        }
        let Some(f) = facts_of(&s, &r, refresh).await else {
            continue;
        };
        let theirs = Known {
            title: f.title,
            upc: f.upc,
            group: None,
        };
        if same_album(&s, &known, &theirs, refresh).await {
            out.refs.push((r, f.quality));
        }
    }
    out.refs = in_play_order(&s, out.refs, |(r, _)| r.service);
    out
}

// ---- the page ------------------------------------------------------------------------------------

/// Puts the sources of an artist or album page together (`pg` is the page of the id that was
/// opened). `from`: the source its songs come from instead of the first in the play order. True when
/// the page is one of several sources now ([`leave_out_joined`] then).
pub(crate) async fn join(
    s: &Arc<NodeState>,
    pg: &mut ItemPage,
    lang: &str,
    refresh: bool,
    from: Option<&str>,
) -> Result<bool, crate::ApiError> {
    let opened = pg.id.clone();
    let joined = match pg.kind.as_str() {
        "artist" => join_artist(s, pg, lang, refresh).await?,
        "album" => join_album(s, pg, lang, refresh, from).await?,
        _ => false,
    };
    if pg.id != opened {
        pg.opened_as = Some(opened);
    }
    Ok(joined)
}

fn own_ref(pg: &ItemPage) -> Option<Ref> {
    Ref::of(&url_of_page(&pg.kind, &pg.id)?, &pg.kind)
}

fn first_wait(pg: &ItemPage) -> Duration {
    match library_id(pg) {
        Some(_) => WAIT_LIBRARY,
        None => WAIT,
    }
}

fn library_id(pg: &ItemPage) -> Option<i64> {
    pg.id.strip_prefix("lib-")?.parse().ok()
}

/// The library's place in the play order comes first unless the person put a service before it.
fn library_first(s: &NodeState, service: &str) -> bool {
    let order = crate::play_from::global_order(&s.library.lock().expect("library poisoned"));
    let at = |x: &str| order.iter().position(|o| o == x).unwrap_or(usize::MAX);
    at("library") <= at(service)
}

async fn join_artist(
    s: &Arc<NodeState>,
    pg: &mut ItemPage,
    lang: &str,
    refresh: bool,
) -> Result<bool, crate::ApiError> {
    if library_id(pg) == Some(pm_library::UNKNOWN_ARTIST_ID) {
        return Ok(false);
    }
    let own = own_ref(pg);
    let asked = Asked {
        lib: library_id(pg),
        mbid: pg
            .mb_match
            .map(|m| m.mbid)
            .or_else(|| artist_mbid(pg.uri.as_deref()))
            .or_else(|| artist_mbid(pg.song_uri.as_deref())),
        // (only its own: the page's other links don't say which of them Pinakes is unsure of)
        refs: own.iter().cloned().collect(),
        name: pg.title.clone().unwrap_or_default(),
    };
    let mut refreshed = HashSet::new();
    if refresh {
        refreshed.insert(pg.id.clone());
    }
    let key = format!("artist|{}|{}", crate::accounts::asking().tag(), pg.id);
    let wait = first_wait(pg);
    let Some(a) = soon(s, key, wait, find_artist(s.clone(), asked, refresh)).await else {
        pg.about_pending = true;
        return Ok(false);
    };
    let play = playing(s, &a.refs);
    // Nothing to join without at least two playing sources (or a library artist alongside one)
    if a.refs.is_empty() || (a.lib.is_none() && play.len() < 2) {
        return Ok(false);
    }
    let opened_mb = pg.id.starts_with("mb-");
    let first = a
        .lib
        .map(|n| format!("lib-{n}"))
        .or_else(|| play.first().map(Ref::page));
    let Some(first) = first else {
        return Ok(false);
    };
    if first != pg.id {
        let target = opened_mb.then(|| pg.target.clone());
        // (that page gone meanwhile: this one stays as it was opened)
        let Ok(page) = crate::item::raw_page(s, "artist", &first, lang, refresh).await else {
            return Ok(false);
        };
        if refresh {
            refreshed.insert(first.clone());
        }
        let old = std::mem::replace(pg, page);
        pg.image = pg.image.take().or(old.image);
        pg.title = pg.title.take().or(old.title);
        pg.versions.extend(old.versions);
        if let (Some(t), None) = (target, a.lib) {
            pg.target = t;
        }
    }
    if let (Some(m), None, None) = (a.mbid, a.lib, &pg.song_uri) {
        pg.song_uri = Some(format!("https://musicbrainz.org/artist/{m}"));
    }
    // The library's page waits a moment only: its own part is there at once
    let wait = if a.lib.is_some() {
        wait
    } else {
        crate::discover::CONTENTS_BUDGET
    };
    let lists = read(s, &play, |r| refresh && !refreshed.contains(&r.page()), wait).await;
    let late = lists.iter().any(Option::is_none);
    let mut songs: Vec<Vec<ItemTrack>> = Vec::new();
    let mut albums: Vec<Vec<ItemAlbum>> = Vec::new();
    let mut trouble: Option<Catalogue> = None;
    let mut mine = Vec::new();
    if a.lib.is_some() {
        songs.push(std::mem::take(&mut pg.songs));
        mine = library_releases(&s.library.lock().expect("library poisoned"), &pg.albums);
    }
    let mut before_lib = 0usize;
    let mut pre_plays = None;
    let mut plays = pg.plays_from.take();
    for (r, ext) in play.iter().zip(&lists) {
        let Some(ext) = ext else { continue };
        let c = &ext.contents;
        // (a list another service stood in for isn't this one's)
        let theirs = |p: &str| pm_sources::pages::service_item(p).is_some_and(|(svc, _, _)| svc == r.service);
        albums.push(c.albums.iter().filter(|x| theirs(&x.page)).cloned().collect());
        let top: Vec<ItemTrack> = c
            .tracks
            .iter()
            .filter(|t| t.page.as_deref().is_some_and(theirs))
            .cloned()
            .collect();
        if !top.is_empty() {
            if a.lib.is_some() && !library_first(s, r.service) {
                songs.insert(before_lib, top);
                before_lib += 1;
                if pre_plays.is_none() {
                    pre_plays = c.plays_from.clone();
                }
            } else {
                songs.push(top);
            }
        }
        let cat = c.catalogue.clone().filter(|k| k.source == r.service);
        if let Some(k) = cat.filter(|k| k.error.is_some() || k.truncated) {
            if trouble.as_ref().is_none_or(|t| t.error.is_none()) {
                trouble = Some(k);
            }
        }
    }
    plays = pre_plays.or(plays);
    // Which of the services' releases are his under another barcode: asked beside the page
    let titles: HashSet<String> = mine
        .iter()
        .filter(|r| r.group.is_some())
        .map(Release::title)
        .collect();
    let codes: HashSet<String> = albums
        .iter()
        .flatten()
        .filter(|x| titles.contains(&plain_name(&x.title)))
        .filter_map(|x| barcode(x.upc.as_deref()?))
        .collect();
    let (groups, left) = groups_kept(s, codes.into_iter().collect(), refresh);
    let asking = !left.is_empty();
    if asking {
        let st = s.clone();
        let ask = async move {
            for code in left.into_iter().take(GROUPS_ASKED) {
                if group_of(&st, &format!("{code:0>12}"), refresh).await.is_none()
                    && mb_cooling(&st, &format!("group:{code}"))
                {
                    // MusicBrainz doesn't answer: the rest another time
                    break;
                }
            }
        };
        let _ = soon(s, format!("groups|{first}"), Duration::ZERO, ask).await;
    }
    if a.lib.is_some() || !late {
        let had = a.lib.is_none() && albums.iter().all(Vec::is_empty);
        if !had {
            pg.albums = releases(mine, albums, &groups);
        }
        let list = top_songs(songs);
        if !list.is_empty() {
            pg.total_ms = list.iter().filter_map(|t| t.duration_ms).sum();
            pg.songs = list;
        }
    }
    pg.plays_from = plays;
    pg.catalogue = trouble.or_else(|| {
        pg.catalogue
            .take()
            .filter(|_| a.lib.is_none() && a.refs.len() < 2)
    });
    // (a service's page that waits says so itself)
    pg.about_pending |= late || asking;
    pg.pending = a.lib.is_none() && late && pg.albums.is_empty();
    pg.joined = a
        .lib
        .map(|n| library_version(n, "artist", "Your library".into()))
        .into_iter()
        .chain(
            play.iter()
                .map(|r| r.version("artist", crate::discover::service_title(r.service))),
        )
        .collect();
    only_when_several(pg);
    Ok(true)
}

/// A page of one source is that source's page: the services that don't play here stay links on it.
fn only_when_several(pg: &mut ItemPage) {
    if pg.joined.len() < 2 {
        pg.joined.clear();
    }
}

fn library_version(n: i64, kind: &str, label: String) -> Version {
    Version {
        source: "library".into(),
        id: format!("{kind}:{n}"),
        label,
        url: String::new(),
        uri: None,
        page: Some(format!("lib-{n}")),
        ..Default::default()
    }
}

async fn join_album(
    s: &Arc<NodeState>,
    pg: &mut ItemPage,
    lang: &str,
    refresh: bool,
    from: Option<&str>,
) -> Result<bool, crate::ApiError> {
    if let Some(req) = from {
        if !matches!(req, "library" | "tidal" | "qobuz") {
            return Err(crate::ApiError::bad_request(format!(
                "cannot read album from {req}"
            )));
        }
    }
    let own = own_ref(pg);
    let lib = library_id(pg);
    let group = pg
        .mb_match
        .map(|m| m.mbid)
        .or_else(|| match MusicUri::parse(pg.uri.as_deref()?).ok()? {
            MusicUri::ReleaseGroup { mbid } => Some(mbid),
            _ => None,
        });
    if own.is_none() && lib.is_none() && group.is_none() {
        return match from {
            Some("library") => Err(crate::ApiError::not_found("this album is not in your library")),
            Some(req) => Err(crate::ApiError::not_found(format!(
                "this album is not on {}",
                crate::discover::service_title(req)
            ))),
            None => Ok(false),
        };
    }
    let asked = AskedAlbum {
        lib,
        own: own.clone(),
        known: Known {
            title: pg.title.clone().unwrap_or_default(),
            upc: lib.and_then(|n| {
                let lib = s.library.lock().expect("library poisoned");
                Some(lib.get_album(n).ok()??.upc?.to_string())
            }),
            group,
        },
        links: pg
            .versions
            .iter()
            .filter_map(|v| Ref::of(&v.url, "album"))
            .collect(),
        artist: lib.and_then(|_| {
            pg.artist
                .as_ref()?
                .id
                .as_deref()?
                .strip_prefix("lib-")?
                .parse()
                .ok()
        }),
    };
    let key = format!("album|{}|{}", crate::accounts::asking().tag(), pg.id);
    let wait = if from.is_some() { WAIT } else { first_wait(pg) };
    let Some(a) = soon(s, key, wait, find_album(s.clone(), asked, refresh)).await else {
        if let Some(req) = from {
            return Err(crate::ApiError::new(
                axum::http::StatusCode::GATEWAY_TIMEOUT,
                format!(
                    "still looking up album on {}",
                    if req == "library" {
                        "your library".to_string()
                    } else {
                        crate::discover::service_title(req)
                    }
                ),
            ));
        }
        pg.about_pending = true;
        return Ok(false);
    };
    if let (Some(link), Some(by)) = (&a.artist, &mut pg.artist) {
        by.id = by.id.take().or_else(|| link.id.clone());
    } else if pg.artist.is_none() {
        pg.artist = a.artist.clone();
    }
    if a.pending {
        pg.about_pending = true;
    }
    let play = playing(s, &a.refs.iter().map(|(r, _)| r.clone()).collect::<Vec<_>>());
    if from.is_none() && ((a.lib.is_none() && a.refs.len() < 2) || a.refs.is_empty()) {
        return Ok(false);
    }
    let opened_mb = pg.id.starts_with("mb-");
    let first = a
        .lib
        .map(|n| format!("lib-{n}"))
        .or_else(|| play.first().map(Ref::page))
        .unwrap_or_else(|| pg.id.clone());
    if first != pg.id {
        let target = opened_mb.then(|| pg.target.clone());
        // (that page gone meanwhile: this one stays as it was opened)
        let Ok(page) = crate::item::raw_page(s, "album", &first, lang, refresh).await else {
            return Ok(false);
        };
        let old = std::mem::replace(pg, page);
        pg.image = pg.image.take().or(old.image);
        pg.title = pg.title.take().or(old.title);
        pg.versions.extend(old.versions);
        pg.about_pending |= old.about_pending;
        if a.lib.is_none() {
            pg.artist = old.artist.or(pg.artist.take());
            if let Some(t) = target {
                pg.target = t;
            }
        }
    }
    if let (None, None) = (a.lib, &pg.song_uri) {
        if let Some(g) = group {
            pg.song_uri = Some(format!("https://musicbrainz.org/release-group/{g}"));
        }
    }
    // The songs: the explicit source when asked (never falling back silently), else the first in
    // the play order
    if let Some(req) = from {
        if req == "library" {
            if a.lib.is_none() {
                return Err(crate::ApiError::not_found("this album is not in your library"));
            }
            pg.pending = false;
        } else if let Some(r) = play.iter().find(|r| r.service == req) {
            let loaded_same = pg.id == r.page()
                && pg.plays_from.as_ref().is_some_and(|p| p.service == req)
                && !pg.songs.is_empty()
                && !refresh;
            if loaded_same {
                pg.pending = false;
            } else {
                let (tracks, pf) =
                    crate::discover::load_album_from(s, r.service, &r.id, &r.url, Duration::from_secs(10))
                        .await?;
                pg.total_ms = tracks.iter().filter_map(|t| t.duration_ms).sum();
                pg.songs = tracks;
                pg.plays_from = Some(pf);
                pg.pending = false;
            }
        } else if a.refs.iter().any(|(x, _)| x.service == req)
            || own.as_ref().is_some_and(|x| x.service == req)
        {
            return Err(crate::ApiError::new(
                axum::http::StatusCode::PRECONDITION_FAILED,
                format!("{} is off or not signed in", crate::discover::service_title(req)),
            ));
        } else {
            return Err(crate::ApiError::not_found(format!(
                "this album is not on {}",
                crate::discover::service_title(req)
            )));
        }
    } else if let Some(r) = play
        .first()
        .filter(|r| (a.lib.is_none() || !library_first(s, r.service)) && r.page() != pg.id)
    {
        if let Ok((tracks, pf)) =
            crate::discover::load_album_from(s, r.service, &r.id, &r.url, crate::discover::CONTENTS_BUDGET)
                .await
        {
            pg.total_ms = tracks.iter().filter_map(|t| t.duration_ms).sum();
            pg.songs = tracks;
            pg.plays_from = Some(pf);
            pg.pending = false;
        }
    }
    let format = pg
        .versions
        .iter()
        .find(|v| v.source == "library")
        .map(|v| v.label.clone());
    pg.joined = a
        .lib
        .map(|n| library_version(n, "album", format.unwrap_or_else(|| "Your library".into())))
        .into_iter()
        .chain(
            a.refs
                .iter()
                .filter(|(r, _)| play.contains(r))
                .map(|(r, quality)| {
                    let name = crate::discover::service_title(r.service);
                    r.version(
                        "album",
                        match quality {
                            Some(q) => format!("{name} · {q}"),
                            None => name,
                        },
                    )
                }),
        )
        .collect();
    only_when_several(pg);
    Ok(true)
}

/// A joined page doesn't list its own sources as elsewhere ("Also on"); their sites stay in
/// "Open in".
pub(crate) fn leave_out_joined(pg: &mut ItemPage) {
    let joined: HashSet<&str> = pg.joined.iter().map(|v| v.source.as_str()).collect();
    let mut open: Vec<Version> = pg
        .joined
        .iter()
        .filter(|v| v.url.starts_with("http"))
        .cloned()
        .collect();
    pg.open_on.retain(|v| !joined.contains(v.source.as_str()));
    open.append(&mut pg.open_on);
    pg.open_on = open;
    pg.also_on.retain(|v| !joined.contains(v.source.as_str()));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rel(id: &str, title: &str, kind: Option<&str>, year: i32, upc: Option<&str>) -> ItemAlbum {
        ItemAlbum {
            id: id.into(),
            title: title.into(),
            year: Some(year),
            image: None,
            page: String::new(),
            upc: upc.map(str::to_string),
            release: ReleaseKind {
                release_type: kind.map(str::to_string),
                ..Default::default()
            },
        }
    }

    fn mine(id: &str, title: &str, year: i32, long: bool, group: Option<Mbid>) -> Release {
        Release {
            album: rel(id, title, None, year, None),
            mine: true,
            long,
            group,
        }
    }

    fn ids(v: &[ItemAlbum]) -> Vec<&str> {
        v.iter().map(|a| a.id.as_str()).collect()
    }

    /// His albums first, then what the services have beyond them, each once.
    #[test]
    fn a_release_two_services_have_is_listed_once_after_the_librarys() {
        let out = releases(
            vec![mine("lib-1", "Innuendo", 1991, true, None)],
            vec![
                vec![
                    rel("tidal-1", "Innuendo", Some("album"), 1991, Some("0602527717494")),
                    rel("tidal-2", "Innuendo", Some("single"), 1991, None),
                    rel("tidal-3", "Jazz", Some("album"), 1978, Some("602527717500")),
                    rel("tidal-4", "Hot Space", Some("album"), 1982, None),
                ],
                vec![
                    rel(
                        "u-3",
                        "Jazz (Remastered)",
                        Some("album"),
                        2011,
                        Some("0602527717500"),
                    ),
                    rel("u-4", "Hot Space", Some("album"), 1982, None),
                    rel("u-5", "The Miracle", Some("album"), 1989, None),
                    rel("u-6", "Innuendo", Some("album"), 1991, None),
                ],
            ],
            &HashMap::new(),
        );
        assert_eq!(ids(&out), ["lib-1", "tidal-2", "u-5", "tidal-4", "tidal-3"]);
    }

    /// An edition is a release of its own, and so are two of one title that nothing tells apart.
    #[test]
    fn editions_and_unsure_titles_stay_apart() {
        let out = releases(
            vec![mine("lib-1", "Weezer", 1994, true, None)],
            vec![vec![
                rel("tidal-1", "Weezer", Some("album"), 1994, None),
                rel("tidal-2", "Weezer", Some("album"), 2001, None),
                rel("tidal-3", "Weezer (Deluxe Edition)", Some("album"), 2004, None),
            ]],
            &HashMap::new(),
        );
        assert_eq!(ids(&out), ["lib-1", "tidal-3", "tidal-2", "tidal-1"]);
    }

    /// Of two with the same title, the barcode's release group says which one is his.
    #[test]
    fn the_release_group_of_a_barcode_tells_which_one_is_his() {
        let blue = Mbid::parse("0383dadf-2a4e-4d10-a46a-e9e041da8eb3").unwrap();
        let out = releases(
            vec![mine("lib-1", "Weezer", 1994, true, Some(blue))],
            vec![vec![
                rel("tidal-1", "Weezer", Some("album"), 1994, Some("0720642462928")),
                rel("tidal-2", "Weezer", Some("album"), 2001, Some("0606949304522")),
            ]],
            &HashMap::from([("720642462928".to_string(), blue)]),
        );
        assert_eq!(ids(&out), ["lib-1", "tidal-2"]);
    }

    #[test]
    fn top_songs_come_once_in_the_order_of_the_sources() {
        let t = |title: &str, uri: Option<&str>| ItemTrack {
            title: title.into(),
            uri: uri.map(str::to_string),
            ..Default::default()
        };
        let out = top_songs(vec![
            vec![t("Bohemian Rhapsody", None), t("Bohemian Rhapsody (Live)", None)],
            vec![
                t("Bohemian Rhapsody - Remastered 2011", Some("tidal:track:1")),
                t("Under Pressure", Some("tidal:track:2")),
            ],
            vec![t("Under Pressure", Some("qobuz:track:3"))],
        ]);
        let got: Vec<&str> = out.iter().map(|t| t.title.as_str()).collect();
        assert_eq!(
            got,
            ["Bohemian Rhapsody", "Bohemian Rhapsody (Live)", "Under Pressure"]
        );
        assert_eq!(out[2].uri.as_deref(), Some("tidal:track:2"));
    }

    #[test]
    fn top_songs_keep_live_and_remix_from_later_sources() {
        let t = |title: &str, uri: Option<&str>| ItemTrack {
            title: title.into(),
            uri: uri.map(str::to_string),
            ..Default::default()
        };
        let out = top_songs(vec![
            vec![t("Bohemian Rhapsody", Some("lib:1"))],
            vec![
                t("Bohemian Rhapsody - Remastered 2011", Some("tidal:track:1")),
                t("Bohemian Rhapsody (Live)", Some("tidal:track:2")),
                t("Bohemian Rhapsody - Remix", Some("tidal:track:3")),
            ],
        ]);
        let got: Vec<&str> = out.iter().map(|t| t.title.as_str()).collect();
        assert_eq!(
            got,
            [
                "Bohemian Rhapsody",
                "Bohemian Rhapsody (Live)",
                "Bohemian Rhapsody - Remix"
            ]
        );
    }

    #[test]
    fn releases_keep_conflicting_barcodes_groups_years_compilations_and_empty_names_apart() {
        let g1 = Mbid::parse("0383dadf-2a4e-4d10-a46a-e9e041da8eb3").unwrap();
        let g2 = Mbid::parse("b1a9c0e9-d987-4042-ae91-78d6a3267d69").unwrap();
        let typed = |id: &str, title: &str, compilation: bool, sec: &[&str], upc: Option<&str>| ItemAlbum {
            release: ReleaseKind {
                release_type: Some("album".into()),
                compilation,
                secondary_types: sec.iter().map(|s| (*s).to_string()).collect(),
                ..Default::default()
            },
            ..rel(id, title, Some("album"), 2000, upc)
        };
        let out = releases(
            vec![
                mine("lib-1", "Blue Album", 1994, true, Some(g1)),
                Release {
                    album: rel("lib-2", "Same Title", None, 1995, Some("0602527717005")),
                    mine: true,
                    long: true,
                    group: Some(g1),
                },
            ],
            vec![
                vec![
                    rel("tidal-yr", "Blue Album", Some("album"), 2001, None),
                    rel(
                        "tidal-grp-yr",
                        "Blue Album",
                        Some("album"),
                        2001,
                        Some("0720642462111"),
                    ),
                    rel(
                        "tidal-grp-single",
                        "Blue Album",
                        Some("single"),
                        1994,
                        Some("0720642462222"),
                    ),
                    rel(
                        "tidal-upc",
                        "Same Title",
                        Some("album"),
                        1995,
                        Some("0602527717006"),
                    ),
                    rel("tidal-punct", "!!!", Some("album"), 2005, None),
                    typed("tidal-comp", "Hits", true, &[], None),
                    typed("tidal-live", "Wembley", false, &["Live"], Some("0720642462333")),
                ],
                vec![
                    rel("u-grp", "Blue Album", Some("album"), 1994, Some("0720642462999")),
                    rel("u-punct", "???", Some("album"), 2005, None),
                    typed("u-comp", "Hits", false, &[], None),
                    typed("u-live", "Wembley", false, &[], Some("0720642462444")),
                ],
            ],
            &HashMap::from([
                ("720642462999".to_string(), g2),
                ("720642462111".to_string(), g1),
                ("720642462222".to_string(), g1),
                ("720642462333".to_string(), g1),
                ("720642462444".to_string(), g1),
            ]),
        );
        let got = ids(&out);
        for kept_id in [
            "lib-1",
            "lib-2",
            "tidal-yr",
            "tidal-grp-yr",
            "tidal-grp-single",
            "tidal-upc",
            "tidal-punct",
            "u-grp",
            "u-punct",
            "tidal-comp",
            "u-comp",
            "tidal-live",
            "u-live",
        ] {
            assert!(got.contains(&kept_id), "{kept_id} was wrongly merged: {got:?}");
        }
    }
}
