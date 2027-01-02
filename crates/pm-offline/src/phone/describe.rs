//! Naming bookmarks from other services in phone mode (`POST /v1/discover/describe`):
//!
//! - Reads and persists a local cache (`phone/<pubky>/bookmark-names.json`), separate from
//!   `data.json` so losing or corrupting the cache never loses a bookmark or touches `data.json`'s
//!   safety rules.
//! - Only asks the service each link belongs to (TIDAL or Qobuz) with the person's own sign-in;
//!   never sends the bookmark list to Pinakes, MusicBrainz, or another service.
//! - Fetches uncached entries at most a few at a time per service (`CONCURRENCY = 4`) and stops
//!   for that service on HTTP 429 or ended session.
//! - Never turns a failed lookup or 404 into "Untitled": sets `error` (and `gone` on 404) so the
//!   UI says plainly what happened and retries on reopen or when back online.

use super::item::{label as service_label, playable_uri, read_item, service_item_with_youtube};
use super::{qobuz, tidal, ActiveSources, Phone};
use axum::extract::State;
use axum::http::StatusCode;
use axum::Json;
use futures_util::future::join_all;
use pm_sources::pages::site_of;
use pm_sources::types::{DescribeMeta, DescribeRequest, DiscoverItem, PlaysFrom};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const CACHE_FILE: &str = "bookmark-names.json";
const MAX_URIS_PER_CALL: usize = 500;
const MAX_CACHE_ENTRIES: usize = 10_000;
const CONCURRENCY: usize = 4;
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct CachedName {
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub site: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub playable: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isrc: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub at: i64,
}

/// Separate on-disk name cache for bookmarks in phone mode (`bookmark-names.json`).
#[derive(Clone)]
pub(crate) struct NameCache {
    inner: Arc<NameCacheInner>,
}

struct NameCacheInner {
    path: PathBuf,
    entries: Mutex<BTreeMap<String, CachedName>>,
    write_lock: Mutex<()>,
    youtube_available: AtomicBool,
}

fn cap_str(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

fn valid_image_url(raw: &str) -> Option<String> {
    let t = raw.trim();
    if t.is_empty() || t.chars().count() > 2048 {
        return None;
    }
    let ok = t.starts_with("https://")
        || t.starts_with("http://")
        || t.starts_with("/v1/")
        || t.starts_with("data:image/");
    ok.then(|| t.to_string())
}

impl NameCache {
    pub fn open(dir: &std::path::Path) -> Self {
        let path = dir.join(CACHE_FILE);
        let entries = match std::fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<BTreeMap<String, CachedName>>(&bytes) {
                Ok(map) => map,
                Err(e) => {
                    tracing::warn!(
                        "phone mode: {} couldn't be read ({e}); starting with empty name cache",
                        path.display()
                    );
                    BTreeMap::new()
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(e) => {
                tracing::warn!(
                    "phone mode: {} couldn't be read ({e}); starting with empty name cache",
                    path.display()
                );
                BTreeMap::new()
            }
        };
        Self {
            inner: Arc::new(NameCacheInner {
                path,
                entries: Mutex::new(entries),
                write_lock: Mutex::new(()),
                youtube_available: AtomicBool::new(false),
            }),
        }
    }

    pub(crate) fn set_youtube_available(&self, available: bool) {
        self.inner.youtube_available.store(available, Ordering::Relaxed);
    }

    fn youtube_available(&self) -> bool {
        self.inner.youtube_available.load(Ordering::Relaxed)
    }

    pub fn get(&self, key: &str) -> Option<CachedName> {
        self.inner
            .entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(key)
            .cloned()
    }

    pub async fn put_many(&self, items: Vec<(String, CachedName)>) {
        if items.is_empty() {
            return;
        }
        let inner = self.inner.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let _w = inner.write_lock.lock().unwrap_or_else(|e| e.into_inner());
            let snapshot = {
                let mut map = inner.entries.lock().unwrap_or_else(|e| e.into_inner());
                for (k, v) in items {
                    map.insert(k, v);
                }
                if map.len() > MAX_CACHE_ENTRIES {
                    let mut by_age: Vec<(i64, String)> = map.iter().map(|(k, v)| (v.at, k.clone())).collect();
                    by_age.sort_by_key(|(at, _)| *at);
                    let drop_n = map.len() - MAX_CACHE_ENTRIES;
                    for (_, k) in by_age.into_iter().take(drop_n) {
                        map.remove(&k);
                    }
                }
                map.clone()
            };
            if let Err(e) = save_cache(&inner.path, &snapshot) {
                tracing::warn!("phone mode: {} couldn't be saved ({e})", inner.path.display());
            }
        })
        .await;
    }

    /// Saves the title/artist/cover an item was shown with when bookmarked in the app.
    pub async fn remember_hint(
        &self,
        uri: &str,
        title: Option<&str>,
        artist: Option<String>,
        image: Option<String>,
        site: Option<String>,
    ) {
        let Some(title) = title.map(str::trim).filter(|t| !t.is_empty()) else {
            return;
        };
        let key = cache_key(uri);
        let yt_ok = self.youtube_available();
        let svc_info =
            service_item_with_youtube(&key, yt_ok).or_else(|| service_item_with_youtube(uri, yt_ok));
        // The link says what it is. One this phone can't read (Spotify's, YouTube in `.aab`, a
        // shared collection's) stays "other", as without a name: the page opens it outside.
        let resolved_kind = svc_info.as_ref().map_or("other", |(_, k, _)| *k).to_string();
        let resolved_site = clean_site(site)
            .or_else(|| site_of(&key))
            .or_else(|| site_of(uri));
        let playable = svc_info.and_then(|(svc, k, id)| playable_uri(svc, k, &id));
        self.put_many(vec![(
            key,
            CachedName {
                title: cap_str(title, 512),
                artist: artist.map(|a| cap_str(a.trim(), 512)).filter(|a| !a.is_empty()),
                image: image.as_deref().and_then(valid_image_url),
                kind: resolved_kind,
                site: resolved_site,
                playable,
                album: None,
                album_id: None,
                isrc: None,
                duration_ms: None,
                at: pm_sources::now_unix(),
            },
        )])
        .await;
    }
}

fn save_cache(path: &std::path::Path, map: &BTreeMap<String, CachedName>) -> std::io::Result<()> {
    use std::io::Write;
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_vec(map).map_err(std::io::Error::other)?;
    let write = || -> std::io::Result<()> {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(&body)?;
        f.sync_all()?;
        std::fs::rename(&tmp, path)
    };
    write().inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

fn clean_site(site: Option<String>) -> Option<String> {
    site.map(|s| s.trim().to_string())
        .filter(|s| {
            !s.is_empty()
                && !s.eq_ignore_ascii_case("this phone")
                && !s.eq_ignore_ascii_case("library")
                && !s.eq_ignore_ascii_case("your library")
        })
        .map(|s| {
            if s.eq_ignore_ascii_case("musicbrainz") {
                "MusicBrainz".to_string()
            } else {
                cap_str(&s, 64)
            }
        })
}

fn page_url(uri: &str, key: &str) -> String {
    if super::item::song_page(uri).is_some() {
        key.to_string()
    } else {
        uri.to_string()
    }
}

pub(crate) fn cache_key(raw: &str) -> String {
    let trimmed = raw.trim();
    let page = super::item::song_page(trimmed);
    let cand = page.as_deref().unwrap_or(trimmed);
    pm_model::MusicUri::parse(cand)
        .map(|u| u.to_url())
        .unwrap_or_else(|_| cand.to_string())
}

fn access_fields(
    svc: &str,
    kind: &str,
    id: &str,
    page: &str,
    active: ActiveSources,
) -> (Option<PlaysFrom>, Vec<String>) {
    if active.has(svc) {
        (
            Some(PlaysFrom {
                service: svc.to_string(),
                kind: kind.to_string(),
                id: format!("{kind}:{id}"),
                label: service_label(svc).to_string(),
                url: Some(page.to_string()),
                mode: "full".into(),
            }),
            Vec::new(),
        )
    } else if matches!(svc, "tidal" | "qobuz") {
        (None, vec![svc.to_string()])
    } else {
        (None, Vec::new())
    }
}

fn base_item(uri: &str, active: ActiveSources, youtube_ok: bool) -> DiscoverItem {
    let key = cache_key(uri);
    let page = page_url(uri, &key);
    let svc_info =
        service_item_with_youtube(&key, youtube_ok).or_else(|| service_item_with_youtube(uri, youtube_ok));
    let (kind, playable, plays_from, connect) = match &svc_info {
        Some((svc, k, id)) => {
            let (pf, conn) = access_fields(svc, k, id, &page, active);
            ((*k).to_string(), playable_uri(svc, k, id), pf, conn)
        }
        None => ("other".to_string(), None, None, Vec::new()),
    };
    DiscoverItem {
        uri: uri.to_string(),
        kind,
        site: site_of(&key).or_else(|| site_of(uri)),
        playable,
        page: Some(page),
        plays_from,
        connect,
        ..Default::default()
    }
}

fn local_song_item(p: &Phone, uri: &str, s: &super::songs::Song) -> DiscoverItem {
    let artist = (!s.artists.is_empty()).then(|| s.artists.join(", "));
    let image = s
        .album_id()
        .filter(|a| p.songs.cover(*a).is_some())
        .map(|a| format!("/v1/library/albums/{a}/cover"));
    let page = s.canonical.clone().unwrap_or_else(|| format!("track:{}", s.id));
    DiscoverItem {
        uri: uri.to_string(),
        title: Some(s.title.clone()),
        artist,
        album: s.album.clone(),
        album_id: s.album_id().map(|a| a.to_string()),
        image,
        in_library: Some(s.to_model_track()),
        kind: "track".into(),
        playable: Some(format!("track:{}", s.id)),
        page: Some(page),
        plays_from: Some(PlaysFrom {
            service: "library".into(),
            kind: "track".into(),
            id: format!("track:{}", s.id),
            label: "This phone".into(),
            url: None,
            mode: "full".into(),
        }),
        ..Default::default()
    }
}

fn uri_can_match_local_song(uri: &str, key: &str, yt_ok: bool) -> bool {
    if pm_pubky::schemas::post_uri(key).is_some() || pm_pubky::schemas::post_uri(uri).is_some() {
        return false;
    }
    if let Some((_, kind, _)) =
        service_item_with_youtube(key, yt_ok).or_else(|| service_item_with_youtube(uri, yt_ok))
    {
        return kind == "track";
    }
    !matches!(
        pm_model::MusicUri::parse(key.trim()),
        Ok(pm_model::MusicUri::Release { .. }
            | pm_model::MusicUri::ReleaseGroup { .. }
            | pm_model::MusicUri::Artist { .. })
    )
}

fn match_local_song<'a>(
    p: &Phone,
    local: super::song_ids::LocalSnapshot<'_>,
    song_entries: &'a [(super::songs::Song, pm_pubky::song_identity::SongKeys)],
    exact_by_canonical: &HashMap<String, Option<usize>>,
    uri: &str,
    key: &str,
    yt_ok: bool,
) -> Option<&'a super::songs::Song> {
    if super::song_ids::is_ambiguous_isrc_uri(p, local, key)
        || super::song_ids::is_ambiguous_isrc_uri(p, local, uri)
    {
        return None;
    }
    if let Some(slot) = exact_by_canonical.get(key) {
        return slot.map(|idx| &song_entries[idx].0);
    }
    if song_entries.is_empty() || !uri_can_match_local_song(uri, key, yt_ok) {
        return None;
    }
    let uri_keys = super::song_ids::keys_for_uri(p, local, key, None);
    let mut matched: Option<&super::songs::Song> = None;
    for (s, sk) in song_entries {
        if super::song_ids::song_keys_match_uri_keys(p, local, s, sk, key, &uri_keys) {
            if matched.is_some() {
                return None;
            }
            matched = Some(s);
        }
    }
    matched
}

fn mb_or_isrc_item(
    uri: &str,
    key: &str,
    resolved: &super::song_ids::ResolvedSong,
    active: ActiveSources,
    yt_ok: bool,
    with_reason: bool,
) -> DiscoverItem {
    let win = resolved.winner().cloned();
    let mut item = base_item(uri, active, yt_ok);
    item.kind = "track".into();
    item.title = resolved.meta.title.clone();
    item.artist = resolved.meta.artist.clone();
    item.album = resolved.meta.album.clone();
    item.album_id = resolved.meta.album_id.clone();
    item.image = resolved.meta.image.clone();
    item.site = site_of(key).or_else(|| site_of(uri));
    item.playable = win.as_ref().and_then(|w| w.stream_uri.clone());
    item.plays_from = win.as_ref().map(|w| PlaysFrom {
        service: w.service.clone(),
        kind: "track".into(),
        id: w
            .stream_uri
            .clone()
            .unwrap_or_else(|| w.url.clone().unwrap_or_default()),
        label: w.label.clone(),
        url: w.url.clone(),
        mode: w.mode.clone(),
    });
    if win.is_none() {
        for s in &resolved.sources {
            if !s.available
                && matches!(s.service.as_str(), "tidal" | "qobuz")
                && !item.connect.contains(&s.service)
            {
                item.connect.push(s.service.clone());
            }
        }
        if with_reason || !item.connect.is_empty() {
            item.reason = resolved.unavailable_reason(&active);
        }
    }
    item.sources = resolved.sources.clone();
    item
}

struct SavedMediaCache<'a> {
    phone: &'a Phone,
    stations: Option<Vec<pm_sources::radio::Station>>,
    feeds: Option<Vec<pm_sources::podcasts::Feed>>,
}

impl<'a> SavedMediaCache<'a> {
    fn new(phone: &'a Phone) -> Self {
        Self {
            phone,
            stations: None,
            feeds: None,
        }
    }

    fn resolve(&mut self, uri: &str, key: &str, active: ActiveSources) -> Option<DiscoverItem> {
        let stations = self
            .stations
            .get_or_insert_with(|| super::radio_podcasts::saved_stations(self.phone));
        for st in stations.iter() {
            if st.url == uri
                || st.url == key
                || st.homepage.as_deref() == Some(uri)
                || st.homepage.as_deref() == Some(key)
            {
                let plays_from = active.radio.then(|| PlaysFrom {
                    service: "radio".into(),
                    kind: "track".into(),
                    id: format!("track:{}", st.id),
                    label: "Internet radio".into(),
                    url: st.homepage.clone().or_else(|| Some(st.url.clone())),
                    mode: "full".into(),
                });
                let playable = active.radio.then(|| pm_sources::radio::track_uri(&st.url));
                return Some(DiscoverItem {
                    uri: uri.to_string(),
                    title: Some(st.name.clone()),
                    artist: st.country.clone(),
                    image: st.favicon.as_deref().and_then(valid_image_url),
                    kind: "track".into(),
                    site: Some("Internet radio".into()),
                    playable,
                    page: Some(key.to_string()),
                    plays_from,
                    ..Default::default()
                });
            }
        }
        let feeds = self
            .feeds
            .get_or_insert_with(|| super::radio_podcasts::feeds(self.phone));
        for f in feeds.iter() {
            if f.url == uri
                || f.url == key
                || f.link.as_deref() == Some(uri)
                || f.link.as_deref() == Some(key)
            {
                let plays_from = active.podcasts.then(|| PlaysFrom {
                    service: "podcasts".into(),
                    kind: "album".into(),
                    id: format!("album:{}", f.id),
                    label: "Podcasts".into(),
                    url: f.link.clone().or_else(|| Some(f.url.clone())),
                    mode: "full".into(),
                });
                return Some(DiscoverItem {
                    uri: uri.to_string(),
                    title: Some(f.title.clone()),
                    artist: f.author.clone(),
                    image: f.image.as_deref().and_then(valid_image_url),
                    kind: "album".into(),
                    site: Some("Podcasts".into()),
                    page: Some(key.to_string()),
                    plays_from,
                    ..Default::default()
                });
            }
            if let Some(ep) = f.episodes.iter().find(|e| e.url == uri || e.url == key) {
                let playable = active
                    .podcasts
                    .then(|| super::radio_podcasts::episode_track_uri(feeds, &ep.id, &ep.url));
                let plays_from = active.podcasts.then(|| PlaysFrom {
                    service: "podcasts".into(),
                    kind: "track".into(),
                    id: format!("track:{}", ep.id),
                    label: "Podcasts".into(),
                    url: Some(ep.url.clone()),
                    mode: "full".into(),
                });
                return Some(DiscoverItem {
                    uri: uri.to_string(),
                    title: Some(ep.title.clone()),
                    artist: f.author.clone().or_else(|| Some(f.title.clone())),
                    image: ep
                        .image
                        .as_deref()
                        .or(f.image.as_deref())
                        .and_then(valid_image_url),
                    kind: "track".into(),
                    site: Some("Podcasts".into()),
                    playable,
                    page: Some(key.to_string()),
                    plays_from,
                    ..Default::default()
                });
            }
        }
        None
    }
}

fn cached_item(
    uri: &str,
    c: &CachedName,
    active: ActiveSources,
    saved_media: &mut SavedMediaCache<'_>,
    youtube_ok: bool,
) -> DiscoverItem {
    let key = cache_key(uri);
    let page = page_url(uri, &key);
    let svc_info =
        service_item_with_youtube(&key, youtube_ok).or_else(|| service_item_with_youtube(uri, youtube_ok));
    if svc_info.is_none() {
        if let Some(mut resolved) = saved_media.resolve(uri, &key, active) {
            if resolved.title.is_none() {
                resolved.title = Some(c.title.clone());
            }
            if resolved.artist.is_none() {
                resolved.artist = c.artist.clone();
            }
            if resolved.image.is_none() {
                resolved.image = c.image.clone();
            }
            return resolved;
        }
    }
    let (plays_from, connect) = match &svc_info {
        Some((svc, k, id)) => access_fields(svc, k, id, &page, active),
        None => (None, Vec::new()),
    };
    let stale_yt_cache = !youtube_ok && c.playable.as_deref().is_some_and(|p| p.starts_with("youtube:"));
    let kind = match &svc_info {
        Some((_, k, _)) => (*k).to_string(),
        None if stale_yt_cache => "other".to_string(),
        None => c.kind.clone(),
    };
    let playable = svc_info
        .as_ref()
        .and_then(|(svc, k, id)| playable_uri(svc, k, id))
        .or_else(|| {
            c.playable
                .clone()
                .filter(|p| youtube_ok || !p.starts_with("youtube:"))
        });
    DiscoverItem {
        uri: uri.to_string(),
        title: Some(c.title.clone()),
        artist: c.artist.clone(),
        album: c.album.clone(),
        album_id: c.album_id.clone(),
        image: c.image.clone(),
        kind,
        site: clean_site(c.site.clone())
            .or_else(|| site_of(&key))
            .or_else(|| site_of(uri)),
        playable,
        page: Some(page),
        plays_from,
        connect,
        ..Default::default()
    }
}

#[derive(Clone)]
struct FetchedMeta {
    meta: DescribeMeta,
    album: Option<String>,
    album_id: Option<String>,
    isrc: Option<String>,
    duration_ms: Option<u64>,
}

fn named_item(
    uri: &str,
    svc: &str,
    kind: &str,
    id: &str,
    fetched: FetchedMeta,
    active: ActiveSources,
) -> (DiscoverItem, Option<(String, CachedName)>) {
    let key = cache_key(uri);
    let page = page_url(uri, &key);
    let (plays_from, connect) = access_fields(svc, kind, id, &page, active);
    let site = service_label(svc).to_string();
    let playable = playable_uri(svc, kind, id);
    let meta = fetched.meta;
    let title = (!meta.title.trim().is_empty()).then_some(meta.title);
    let error = title.is_none().then(|| format!("{site} gave no title"));
    let isrc = fetched
        .isrc
        .as_deref()
        .and_then(pm_pubky::song_identity::validated_isrc);
    let cached = title.as_ref().map(|t| {
        (
            key,
            CachedName {
                title: t.clone(),
                artist: meta.artist.clone(),
                image: meta.image.clone(),
                kind: kind.to_string(),
                site: Some(site.clone()),
                playable: playable.clone(),
                album: fetched.album.clone(),
                album_id: fetched.album_id.clone(),
                isrc,
                duration_ms: fetched.duration_ms,
                at: pm_sources::now_unix(),
            },
        )
    });
    let item = DiscoverItem {
        uri: uri.to_string(),
        title,
        artist: meta.artist,
        album: fetched.album,
        album_id: fetched.album_id,
        image: meta.image,
        kind: kind.to_string(),
        site: Some(site),
        playable,
        page: Some(page),
        plays_from,
        connect,
        error,
        ..Default::default()
    };
    (item, cached)
}

type ServiceFetchResult = (Vec<(usize, DiscoverItem)>, Vec<(String, CachedName)>);

struct Failure {
    msg: String,
    gone: bool,
    rate_limited: bool,
}

fn failed_item(j: &Job, svc: &str, active: ActiveSources, err: Failure) -> DiscoverItem {
    let key = cache_key(&j.uri);
    let page = page_url(&j.uri, &key);
    let (plays_from, connect) = access_fields(svc, j.kind, &j.id, &page, active);
    DiscoverItem {
        uri: j.uri.clone(),
        kind: j.kind.to_string(),
        site: Some(service_label(svc).to_string()),
        playable: playable_uri(svc, j.kind, &j.id),
        page: Some(page),
        plays_from,
        connect,
        error: Some(err.msg),
        gone: err.gone,
        rate_limited: err.rate_limited,
        ..Default::default()
    }
}

struct Job {
    idx: usize,
    uri: String,
    kind: &'static str,
    id: String,
}

enum FetchErr {
    Stop(String, bool),
    Gone(String),
    Other(String),
}

async fn fetch_service<F, Fut>(
    jobs: Vec<Job>,
    svc: &'static str,
    active: ActiveSources,
    call: F,
) -> ServiceFetchResult
where
    F: Fn(&'static str, &str) -> Fut,
    Fut: std::future::Future<Output = Result<FetchedMeta, FetchErr>>,
{
    let mut out = Vec::with_capacity(jobs.len());
    let mut to_cache = Vec::new();
    let mut unique: Vec<(&'static str, String)> = Vec::new();
    let mut by_key: HashMap<(&'static str, String), Vec<Job>> = HashMap::new();
    for j in jobs {
        let key = (j.kind, j.id.clone());
        if !by_key.contains_key(&key) {
            unique.push(key.clone());
        }
        by_key.entry(key).or_default().push(j);
    }

    let mut stop_msg: Option<(String, bool)> = None;
    for chunk in unique.chunks(CONCURRENCY) {
        if let Some((msg, rl)) = &stop_msg {
            for key in chunk {
                if let Some(group) = by_key.remove(key) {
                    for j in group {
                        out.push((
                            j.idx,
                            failed_item(
                                &j,
                                svc,
                                active,
                                Failure {
                                    msg: msg.clone(),
                                    gone: false,
                                    rate_limited: *rl,
                                },
                            ),
                        ));
                    }
                }
            }
            continue;
        }
        let results = join_all(chunk.iter().map(|(kind, id)| call(kind, id))).await;
        for (key, res) in chunk.iter().zip(results) {
            let group = by_key.remove(key).unwrap_or_default();
            match res {
                Ok(meta) => {
                    for j in group {
                        let (item, cached) = named_item(&j.uri, svc, j.kind, &j.id, meta.clone(), active);
                        if let Some(c) = cached {
                            to_cache.push(c);
                        }
                        out.push((j.idx, item));
                    }
                }
                Err(err) => {
                    let (msg, gone, rl) = match err {
                        FetchErr::Stop(m, rl) => {
                            stop_msg = Some((m.clone(), rl));
                            (m, false, rl)
                        }
                        FetchErr::Gone(m) => (m, true, false),
                        FetchErr::Other(m) => (m, false, false),
                    };
                    for j in group {
                        out.push((
                            j.idx,
                            failed_item(
                                &j,
                                svc,
                                active,
                                Failure {
                                    msg: msg.clone(),
                                    gone,
                                    rate_limited: rl,
                                },
                            ),
                        ));
                    }
                }
            }
        }
    }
    (out, to_cache)
}

fn fail_all(
    jobs: Vec<Job>,
    svc: &str,
    msg: &str,
    rate_limited: bool,
    active: ActiveSources,
) -> ServiceFetchResult {
    let out = jobs
        .into_iter()
        .map(|j| {
            (
                j.idx,
                failed_item(
                    &j,
                    svc,
                    active,
                    Failure {
                        msg: msg.to_string(),
                        gone: false,
                        rate_limited,
                    },
                ),
            )
        })
        .collect();
    (out, Vec::new())
}

async fn fetch_tidal(p: &Arc<Phone>, jobs: Vec<Job>, active: ActiveSources) -> ServiceFetchResult {
    if jobs.is_empty() {
        return (Vec::new(), Vec::new());
    }
    let sess = match tidal::session(p).await {
        Ok(s) => s,
        Err(e) => {
            return fail_all(
                jobs,
                "tidal",
                &e.message,
                e.status == StatusCode::TOO_MANY_REQUESTS,
                active,
            );
        }
    };
    fetch_service(jobs, "tidal", active, |kind, id| {
        let http = p.http.clone();
        let base = p.tidal.v1_base.clone();
        let sess = sess.clone();
        let id = id.to_string();
        async move {
            let fut = async {
                if kind == "track" {
                    let (it, isrc) =
                        pm_sources::tidal::catalog::track_detail(&http, &base, &sess, &id).await?;
                    let first = it.tracks.first();
                    Ok::<_, pm_sources::SourceError>(FetchedMeta {
                        meta: DescribeMeta {
                            title: it.title,
                            artist: first.and_then(|t| t.artist.clone()).or(it.creator),
                            image: first.and_then(|t| t.image.clone()).or(it.image),
                        },
                        album: first.and_then(|t| t.album.clone()),
                        album_id: first
                            .and_then(|t| t.album_url.as_deref())
                            .map(super::item::page_id_of_url),
                        isrc,
                        duration_ms: first.and_then(|t| t.duration_ms),
                    })
                } else {
                    let meta =
                        pm_sources::tidal::catalog::describe_item(&http, &base, &sess, kind, &id).await?;
                    Ok::<_, pm_sources::SourceError>(FetchedMeta {
                        meta,
                        album: None,
                        album_id: None,
                        isrc: None,
                        duration_ms: None,
                    })
                }
            };
            match tokio::time::timeout(LOOKUP_TIMEOUT, fut).await {
                Ok(Ok(meta)) => Ok(meta),
                Ok(Err(e)) if e.status == StatusCode::NOT_FOUND => {
                    Err(FetchErr::Gone("No longer on TIDAL".into()))
                }
                Ok(Err(e)) if e.status == StatusCode::TOO_MANY_REQUESTS => Err(FetchErr::Stop(
                    "TIDAL is busy; try again in a moment".into(),
                    true,
                )),
                Ok(Err(e)) if e.status == StatusCode::FORBIDDEN => {
                    Err(FetchErr::Other("Unavailable on TIDAL".into()))
                }
                Ok(Err(e))
                    if e.status == StatusCode::BAD_GATEWAY && e.message.starts_with("TIDAL answered ") =>
                {
                    Err(FetchErr::Other("TIDAL isn't answering right now".into()))
                }
                Ok(Err(e))
                    if e.status == StatusCode::PRECONDITION_FAILED || e.status == StatusCode::BAD_GATEWAY =>
                {
                    Err(FetchErr::Stop(e.message, false))
                }
                Ok(Err(e)) => Err(FetchErr::Other(e.message)),
                Err(_) => Err(FetchErr::Stop("TIDAL took too long to answer".into(), false)),
            }
        }
    })
    .await
}

async fn fetch_qobuz(p: &Arc<Phone>, jobs: Vec<Job>, active: ActiveSources) -> ServiceFetchResult {
    if jobs.is_empty() {
        return (Vec::new(), Vec::new());
    }
    let (app, sess) = match qobuz::ready(p) {
        Ok(pair) => pair,
        Err(e) => {
            return fail_all(
                jobs,
                "qobuz",
                &e.message,
                e.status == StatusCode::TOO_MANY_REQUESTS,
                active,
            );
        }
    };
    fetch_service(jobs, "qobuz", active, |kind, id| {
        let http = p.http.clone();
        let app = app.clone();
        let token = sess.token.clone();
        let id = id.to_string();
        async move {
            let fut = async {
                if kind == "track" {
                    let (it, isrc) = pm_sources::qobuz::track_detail(&http, &app, &token, &id).await?;
                    let first = it.tracks.first();
                    Ok(FetchedMeta {
                        meta: DescribeMeta {
                            title: it.title,
                            artist: first.and_then(|t| t.artist.clone()).or(it.creator),
                            image: first.and_then(|t| t.image.clone()).or(it.image),
                        },
                        album: first.and_then(|t| t.album.clone()),
                        album_id: first
                            .and_then(|t| t.album_url.as_deref())
                            .map(super::item::page_id_of_url),
                        isrc,
                        duration_ms: first.and_then(|t| t.duration_ms),
                    })
                } else {
                    let meta = pm_sources::qobuz::describe_item(&http, &app, &token, kind, &id).await?;
                    Ok(FetchedMeta {
                        meta,
                        album: None,
                        album_id: None,
                        isrc: None,
                        duration_ms: None,
                    })
                }
            };
            match tokio::time::timeout(LOOKUP_TIMEOUT, fut).await {
                Ok(Ok(meta)) => Ok(meta),
                Ok(Err(call_err)) => {
                    // (a name is never worth a sign-in, as on the node: the page asks for names by
                    // itself, and a search or a play still notices an ended session)
                    let e = match call_err {
                        pm_sources::qobuz::CallError::Ended(e) => {
                            pm_sources::SourceError::new(StatusCode::BAD_GATEWAY, e.to_string())
                        }
                        pm_sources::qobuz::CallError::Other(e) => e,
                    };
                    if e.status == StatusCode::NOT_FOUND {
                        Err(FetchErr::Gone("No longer on Qobuz".into()))
                    } else if e.status == StatusCode::TOO_MANY_REQUESTS {
                        Err(FetchErr::Stop(
                            "Qobuz is busy; try again in a moment".into(),
                            true,
                        ))
                    } else if e.status == StatusCode::PRECONDITION_FAILED
                        || e.status == StatusCode::BAD_GATEWAY
                    {
                        Err(FetchErr::Stop(e.message, false))
                    } else {
                        Err(FetchErr::Other(e.message))
                    }
                }
                Err(_) => Err(FetchErr::Stop("Qobuz took too long to answer".into(), false)),
            }
        }
    })
    .await
}

async fn fetch_free(
    p: &Arc<Phone>,
    svc: &'static str,
    jobs: Vec<Job>,
    active: ActiveSources,
) -> ServiceFetchResult {
    if jobs.is_empty() {
        return (Vec::new(), Vec::new());
    }
    fetch_service(jobs, svc, active, |kind, id| {
        let p = p.clone();
        let item_id = format!("{kind}:{id}");
        async move {
            match tokio::time::timeout(LOOKUP_TIMEOUT, read_item(&p, svc, &item_id)).await {
                Ok(Ok(it)) => {
                    let first = it.tracks.first();
                    let artist = it
                        .creator
                        .clone()
                        .or_else(|| first.and_then(|t| t.artist.clone()));
                    let album = first.and_then(|t| t.album.clone());
                    let album_id = first
                        .and_then(|t| t.album_url.as_deref())
                        .map(super::item::page_id_of_url);
                    let duration_ms = first.and_then(|t| t.duration_ms);
                    let title = if kind == "track" && it.tracks.len() == 1 {
                        it.tracks[0].title.clone()
                    } else {
                        it.title
                    };
                    Ok(FetchedMeta {
                        meta: DescribeMeta {
                            title,
                            artist,
                            image: it.image,
                        },
                        album,
                        album_id,
                        isrc: None,
                        duration_ms,
                    })
                }
                Ok(Err(e)) if !p.is_source_active(svc) => Err(FetchErr::Stop(e.message, false)),
                Ok(Err(e)) if e.status == StatusCode::NOT_FOUND => {
                    Err(FetchErr::Gone(format!("No longer on {}", service_label(svc))))
                }
                Ok(Err(e)) => Err(FetchErr::Other(e.message)),
                Err(_) => Err(FetchErr::Stop(
                    format!("{} took too long to answer", service_label(svc)),
                    false,
                )),
            }
        }
    })
    .await
}

/// `POST /v1/discover/describe {uris, cached_only?}`: names bookmarked service links in phone mode
/// from the local cache or each enabled service directly.
pub(crate) async fn describe(
    State(p): State<Arc<Phone>>,
    Json(req): Json<DescribeRequest>,
) -> Json<Vec<DiscoverItem>> {
    let uris: Vec<String> = req
        .uris
        .into_iter()
        .take(MAX_URIS_PER_CALL)
        .map(|u| u.trim().to_string())
        .collect();
    let active = p.active_sources();
    let yt_ok = p.youtube_available();
    let keys: Vec<String> = uris
        .iter()
        .map(|u| if u.is_empty() { String::new() } else { cache_key(u) })
        .collect();

    let all_songs = p.songs.list();
    let local_res = super::data::load(&p);
    let local_snap = super::song_ids::LocalSnapshot::from_result(&local_res);
    let mut exact_by_canonical: HashMap<String, Option<usize>> = HashMap::new();
    let song_entries: Arc<Vec<(super::songs::Song, pm_pubky::song_identity::SongKeys)>> = Arc::new(
        all_songs
            .into_iter()
            .enumerate()
            .map(|(idx, s)| {
                if let Some(raw) = s.canonical.as_deref() {
                    exact_by_canonical
                        .entry(cache_key(raw))
                        .and_modify(|slot| *slot = None)
                        .or_insert(Some(idx));
                }
                let sk = super::song_ids::keys_for_song(&p, &s);
                (s, sk)
            })
            .collect(),
    );
    let exact_by_canonical = Arc::new(exact_by_canonical);

    let mut out: Vec<Option<DiscoverItem>> = vec![None; uris.len()];
    let mut saved_media = SavedMediaCache::new(&p);
    let mut tidal_jobs = Vec::new();
    let mut qobuz_jobs = Vec::new();
    let mut jamendo_jobs = Vec::new();
    let mut audius_jobs = Vec::new();
    let mut archive_jobs = Vec::new();
    let mut youtube_jobs = Vec::new();
    let mut mb_isrc_jobs: Vec<(usize, String, String)> = Vec::new();

    for (idx, (u, key)) in uris.iter().zip(&keys).enumerate() {
        if u.is_empty() {
            out[idx] = Some(base_item("", active, yt_ok));
            continue;
        }
        if let Some(s) = match_local_song(&p, local_snap, &song_entries, &exact_by_canonical, u, key, yt_ok) {
            out[idx] = Some(local_song_item(&p, u, s));
            continue;
        }
        if key.starts_with("https://musicbrainz.org/recording/")
            || key.starts_with("https://musicbrainz.org/isrc/")
        {
            if !req.cached_only {
                mb_isrc_jobs.push((idx, u.clone(), key.clone()));
            } else {
                let stored = super::visible_play_order(&p, super::stored_play_order(p.store.as_ref()));
                let resolved = super::song_ids::resolve_song_cached(
                    &p,
                    local_snap,
                    &super::song_ids::SongIdentity::from_uri(key),
                    &stored,
                    active,
                );
                out[idx] = Some(mb_or_isrc_item(u, key, &resolved, active, yt_ok, false));
            }
            continue;
        }
        if let Some(c) = p.names.get(key) {
            out[idx] = Some(cached_item(u, &c, active, &mut saved_media, yt_ok));
            continue;
        }
        if let Some(item) = saved_media.resolve(u, key, active) {
            out[idx] = Some(item);
            continue;
        }
        if req.cached_only {
            out[idx] = Some(base_item(u, active, yt_ok));
            continue;
        }
        match service_item_with_youtube(key, yt_ok).or_else(|| service_item_with_youtube(u, yt_ok)) {
            Some(("tidal", kind, id)) if p.ensure_source_on("tidal").is_ok() => tidal_jobs.push(Job {
                idx,
                uri: u.clone(),
                kind,
                id,
            }),
            Some(("qobuz", kind, id)) if p.ensure_source_on("qobuz").is_ok() => qobuz_jobs.push(Job {
                idx,
                uri: u.clone(),
                kind,
                id,
            }),
            Some(("jamendo", kind @ ("track" | "album"), id)) if active.jamendo => jamendo_jobs.push(Job {
                idx,
                uri: u.clone(),
                kind,
                id,
            }),
            Some(("audius", kind, id)) if active.audius => audius_jobs.push(Job {
                idx,
                uri: u.clone(),
                kind,
                id,
            }),
            Some(("archive", kind, id)) if active.archive => archive_jobs.push(Job {
                idx,
                uri: u.clone(),
                kind,
                id,
            }),
            Some(("youtube", kind, id)) if active.youtube => youtube_jobs.push(Job {
                idx,
                uri: u.clone(),
                kind,
                id,
            }),
            _ => {
                out[idx] = Some(base_item(u, active, yt_ok));
            }
        }
    }

    if !tidal_jobs.is_empty()
        || !qobuz_jobs.is_empty()
        || !jamendo_jobs.is_empty()
        || !audius_jobs.is_empty()
        || !archive_jobs.is_empty()
        || !youtube_jobs.is_empty()
    {
        let (
            (t_rows, t_cache),
            (q_rows, q_cache),
            (j_rows, j_cache),
            (a_rows, a_cache),
            (r_rows, r_cache),
            (y_rows, y_cache),
        ) = tokio::join!(
            fetch_tidal(&p, tidal_jobs, active),
            fetch_qobuz(&p, qobuz_jobs, active),
            fetch_free(&p, "jamendo", jamendo_jobs, active),
            fetch_free(&p, "audius", audius_jobs, active),
            fetch_free(&p, "archive", archive_jobs, active),
            fetch_free(&p, "youtube", youtube_jobs, active),
        );
        let mut fetched_track_indices: Vec<usize> = Vec::new();
        for (idx, item) in t_rows
            .into_iter()
            .chain(q_rows)
            .chain(j_rows)
            .chain(a_rows)
            .chain(r_rows)
            .chain(y_rows)
        {
            if item.kind == "track" && item.error.is_none() {
                fetched_track_indices.push(idx);
            }
            out[idx] = Some(item);
        }
        let mut combined_cache = t_cache;
        combined_cache.extend(q_cache);
        combined_cache.extend(j_cache);
        combined_cache.extend(a_cache);
        combined_cache.extend(r_cache);
        combined_cache.extend(y_cache);
        for (k, c) in &combined_cache {
            if c.kind == "track" {
                p.isrc_cache.save_link(
                    k,
                    c.isrc.as_deref(),
                    None,
                    Some(&super::song_ids::CachedLinkMeta {
                        title: Some(c.title.clone()),
                        artist: c.artist.clone(),
                        album: c.album.clone(),
                        album_id: c.album_id.clone(),
                        image: c.image.clone(),
                        duration_ms: c.duration_ms,
                    }),
                );
            }
        }
        p.names.put_many(combined_cache).await;
        if !song_entries.is_empty() && !fetched_track_indices.is_empty() {
            let fresh_local = super::data::load(&p);
            let fresh_snap = super::song_ids::LocalSnapshot::from_result(&fresh_local);
            for idx in fetched_track_indices {
                if let Some(s) = match_local_song(
                    &p,
                    fresh_snap,
                    &song_entries,
                    &exact_by_canonical,
                    &uris[idx],
                    &keys[idx],
                    yt_ok,
                ) {
                    out[idx] = Some(local_song_item(&p, &uris[idx], s));
                }
            }
        }
    }

    if !mb_isrc_jobs.is_empty() {
        use futures_util::StreamExt;
        let stored = super::visible_play_order(&p, super::stored_play_order(p.store.as_ref()));
        let batch_deadline = tokio::time::Instant::now() + Duration::from_secs(6);
        let results: Vec<(usize, DiscoverItem)> = futures_util::stream::iter(mb_isrc_jobs)
            .map(|(idx, u, key)| {
                let p_ref = p.clone();
                let stored_ref = stored.clone();
                let songs_ref = song_entries.clone();
                let exact_ref = exact_by_canonical.clone();
                async move {
                    let item = describe_mb_or_isrc(
                        &p_ref,
                        &u,
                        &key,
                        &stored_ref,
                        &songs_ref,
                        &exact_ref,
                        yt_ok,
                        batch_deadline,
                    )
                    .await;
                    (idx, item)
                }
            })
            .buffer_unordered(CONCURRENCY)
            .collect()
            .await;
        for (idx, item) in results {
            out[idx] = Some(item);
        }
    }

    let items = out
        .into_iter()
        .enumerate()
        .map(|(i, it)| it.unwrap_or_else(|| base_item(&uris[i], active, yt_ok)))
        .collect();
    Json(items)
}

#[allow(clippy::too_many_arguments)]
async fn describe_mb_or_isrc(
    p: &Arc<Phone>,
    uri: &str,
    key: &str,
    stored: &[String],
    song_entries: &[(super::songs::Song, pm_pubky::song_identity::SongKeys)],
    exact_by_canonical: &HashMap<String, Option<usize>>,
    yt_ok: bool,
    batch_deadline: tokio::time::Instant,
) -> DiscoverItem {
    let deadline = (tokio::time::Instant::now() + Duration::from_secs(3)).min(batch_deadline);
    let Some(resolved) =
        super::song_ids::resolve_global_song_sources_until(p, key, stored, false, deadline).await
    else {
        return base_item(uri, p.active_sources(), yt_ok);
    };
    let fresh_local = super::data::load(p);
    let fresh_snap = super::song_ids::LocalSnapshot::from_result(&fresh_local);
    if let Some(s) = match_local_song(p, fresh_snap, song_entries, exact_by_canonical, uri, key, yt_ok) {
        return local_song_item(p, uri, s);
    }
    mb_or_isrc_item(uri, key, &resolved, p.active_sources(), yt_ok, true)
}
