//! Item pages in phone mode (`GET /v1/item/{kind}/{id}`): a TIDAL or Qobuz album, song or artist,
//! read from the service with the person's own sign-in, in the node's page shape. Page ids are the
//! node's (`tidal-<id>`, `u-<link>`; `pm_sources::pages`), so search, links and Back are the same.

use super::{err, qobuz, source_err, tidal, Phone};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use pm_sources::pages::{page_id, url_of_page};
use pm_sources::types::{ItemAlbum, SourceArtist, SourceItem};
use pm_sources::SourceError;
use serde_json::{json, Value};
use std::sync::Arc;

/// Which service item a page id names: `(service, kind, id)` with kind `track`, `album` or
/// `artist`.
pub(crate) fn service_item(kind: &str, id: &str) -> Option<(&'static str, &'static str, String)> {
    service_item_of_url(&url_of_page(kind, id)?)
}

/// Which service item a service page link names (`(service, kind, id)`).
pub(crate) fn service_item_of_url(url: &str) -> Option<(&'static str, &'static str, String)> {
    pm_sources::pages::service_link(url)
        .filter(|(svc, _, _)| matches!(*svc, "tidal" | "qobuz" | "jamendo" | "audius" | "archive"))
}

/// Streaming service link recognized by `p`: [`service_item_of_url`], plus YouTube watch links
/// when `youtube_ok` is true (Option B APK builds), while keeping [`service_item_of_url`] strict
/// for home and smart-collection matching.
pub(crate) fn service_item_with_youtube(
    url: &str,
    youtube_ok: bool,
) -> Option<(&'static str, &'static str, String)> {
    service_item_of_url(url).or_else(|| {
        youtube_ok
            .then(|| pm_sources::pages::service_item(url).filter(|(svc, _, _)| *svc == "youtube"))
            .flatten()
    })
}

/// Service item recognized for `p` from a page link, including YouTube watch links when Option B
/// is built in (`youtube_available()`).
pub(crate) fn service_item_for_phone_url(
    p: &Phone,
    url: &str,
) -> Option<(&'static str, &'static str, String)> {
    service_item_with_youtube(url, p.youtube_available())
}

fn radio_pages() -> &'static std::sync::Mutex<std::collections::HashMap<String, (String, String)>> {
    static MAP: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, (String, String)>>> =
        std::sync::OnceLock::new();
    MAP.get_or_init(Default::default)
}

fn podcast_pages() -> &'static std::sync::Mutex<std::collections::HashMap<String, String>> {
    static MAP: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, String>>> =
        std::sync::OnceLock::new();
    MAP.get_or_init(Default::default)
}

pub(crate) fn remember_radio_page(page: &str, id: &str, stream_url: &str) {
    let mut m = radio_pages().lock().unwrap_or_else(|e| e.into_inner());
    if m.len() > 2000 {
        m.clear();
    }
    m.insert(page.to_string(), (id.to_string(), stream_url.to_string()));
}

pub(crate) fn remember_podcast_show(page: &str, show_id: &str) {
    let mut m = podcast_pages().lock().unwrap_or_else(|e| e.into_inner());
    if m.len() > 2000 {
        m.clear();
    }
    m.insert(page.to_string(), show_id.to_string());
}

fn service_item_for_phone(p: &Phone, kind: &str, id: &str) -> Option<(&'static str, &'static str, String)> {
    if let Some(hit) = service_item(kind, id) {
        return Some(hit);
    }
    let url = url_of_page(kind, id)?;
    if let Some((sid, _)) = radio_pages()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&url)
        .cloned()
    {
        return Some(("radio", "track", sid));
    }
    if let Some(sh_id) = podcast_pages()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&url)
        .cloned()
    {
        return Some(("podcasts", "album", sh_id));
    }
    if let Some(sh_id) = super::radio_podcasts::resolved_show_id_for_url(p, &url) {
        return Some(("podcasts", "album", sh_id));
    }
    if let Some(st) = super::radio_podcasts::saved_stations(p)
        .into_iter()
        .find(|s| s.url == url || s.homepage.as_deref() == Some(url.as_str()))
    {
        return Some(("radio", "track", st.id));
    }
    if p.youtube_available() {
        if let Some(("youtube", k, vid)) = pm_sources::pages::service_item(&url) {
            return Some(("youtube", k, vid));
        }
    }
    None
}

/// Builds a self-describing queue URI for an Audius track (encoding its permalink when known so
/// restored queues across restarts retain listens and collection saves).
pub(crate) fn audius_queue_uri(id_or_path: &str, page: Option<&str>) -> String {
    if let Some(path) = page
        .and_then(|u| u.strip_prefix("https://audius.co/"))
        .filter(|p| !p.is_empty())
    {
        return pm_sources::audius::track_uri(&pm_sources::audius::permalink_track_token(path));
    }
    if id_or_path.contains('/') {
        return pm_sources::audius::track_uri(&pm_sources::audius::permalink_track_token(id_or_path));
    }
    pm_sources::audius::track_uri(id_or_path)
}

/// Queue stream URI for a service track (`audius` permalinks encode as `audius:track:u-<b64url>`).
pub(crate) fn playable_uri(svc: &str, kind: &str, id: &str) -> Option<String> {
    if kind != "track" {
        return None;
    }
    match svc {
        "audius" => Some(audius_queue_uri(id, None)),
        "tidal" | "qobuz" | "jamendo" | "archive" | "subsonic" | "jellyfin" | "plex" => {
            Some(format!("{svc}:track:{id}"))
        }
        "youtube" => pm_sources::youtube::valid_video(id)
            .ok()
            .map(pm_sources::youtube::video_uri),
        _ => None,
    }
}

/// Parses a phone-local service stream URI such as `subsonic:track:<id>` or `jellyfin:track:<id>`.
pub(crate) fn parse_server_track_uri(uri: &str) -> Option<(&'static str, &'static str, String)> {
    let (svc, rest) = uri.split_once(":track:")?;
    let svc = match svc {
        "subsonic" => "subsonic",
        "jellyfin" => "jellyfin",
        "plex" => "plex",
        _ => return None,
    };
    (!rest.is_empty()).then(|| (svc, "track", rest.to_string()))
}

/// The service page of a queue URI (`qobuz:track:1` → `https://open.qobuz.com/track/1`).
pub(crate) fn song_page(uri: &str) -> Option<String> {
    let (svc, rest) = uri.split_once(':')?;
    let (kind, id) = rest.split_once(':')?;
    match svc {
        "tidal" => Some(pm_sources::tidal::catalog::page_url(kind, id)),
        "qobuz" => Some(pm_sources::qobuz::page_url(kind, id)),
        "jamendo" => Some(pm_sources::jamendo::page_url(kind, id)),
        "audius" | "archive" => pm_sources::pages::page_of_queue_uri(uri),
        "youtube" if kind == "video" => pm_sources::youtube::valid_video(id)
            .ok()
            .map(pm_sources::youtube::watch_url),
        _ => None,
    }
}

pub(crate) fn label(svc: &str) -> &'static str {
    match svc {
        "tidal" => "TIDAL",
        "qobuz" => "Qobuz",
        "jamendo" => "Jamendo",
        "audius" => "Audius",
        "archive" => "Internet Archive",
        "subsonic" => "Your server",
        "jellyfin" => "Jellyfin",
        "plex" => "Plex",
        "podcasts" => "Podcasts",
        "radio" => "Internet radio",
        "youtube" => "YouTube",
        "library" => "This phone",
        _ => "Another service",
    }
}

pub(crate) fn unplayable_reason(p: &Phone, svc: &str) -> String {
    let label = label(svc);
    if !p.source_enabled(svc) {
        format!("Turn on {label} in Settings › Music services to play")
    } else if svc == "jamendo" && !p.jamendo_configured() {
        "Not set up in this build".to_string()
    } else if super::media_servers::is_untrusted_server(p, svc) {
        format!("Confirm this network in Settings › Music services to use {label}")
    } else {
        format!("Connect {label} in Sources to play")
    }
}

pub(crate) async fn read_item_with_gen(
    p: &Arc<Phone>,
    svc: &str,
    id: &str,
    yt_gen: Option<u64>,
) -> Result<SourceItem, SourceError> {
    p.ensure_source_on(svc)?;
    match svc {
        "tidal" => {
            let sess = tidal::session(p).await?;
            pm_sources::tidal::catalog::item(&p.http, &p.tidal.v1_base, &sess, id).await
        }
        "qobuz" => {
            let (app, sess) = qobuz::ready(p)?;
            pm_sources::qobuz::item(&p.http, &app, &sess.token, id)
                .await
                .map_err(|e| qobuz::failed(p, e))
        }
        "jamendo" => {
            let e = p.jamendo.read().unwrap().clone();
            pm_sources::jamendo::item(&p.guarded_http, &e, id).await
        }
        "audius" => {
            let raw = id.strip_prefix("track:").unwrap_or(id);
            let target_id = if raw.contains('/') {
                format!("{}{raw}", pm_sources::audius::PERMALINK)
            } else if let Some(enc) = raw.strip_prefix("u-") {
                let Ok(pm_sources::audius::ItemTarget::Permalink(url)) =
                    pm_sources::audius::parse_stream_id(&format!("u-{enc}"))
                else {
                    return Err(SourceError::bad_request("bad Audius track link"));
                };
                let path = url.strip_prefix("https://audius.co/").unwrap_or("");
                format!("{}{path}", pm_sources::audius::PERMALINK)
            } else {
                raw.to_string()
            };
            let base = p.audius_base.read().unwrap().clone();
            let mut it = pm_sources::audius::item(&p.guarded_http, &base, &target_id).await?;
            let q_uri = audius_queue_uri(&it.id, Some(&it.url));
            for t in &mut it.tracks {
                t.url = q_uri.clone();
            }
            Ok(it)
        }
        "archive" => {
            let base = p.archive_base.read().unwrap().clone();
            if let Some(tok) = id.strip_prefix("track:") {
                let (item_id, file) = pm_sources::archive::parse_track_token(tok)
                    .ok_or_else(|| SourceError::bad_request("bad Archive track link"))?;
                let (mut it, files) =
                    pm_sources::archive::item_with_files(&p.guarded_http, &base, &item_id).await?;
                let idx = files
                    .iter()
                    .position(|f| f == &file)
                    .ok_or_else(|| SourceError::not_found(format!("no track {file} in {item_id}")))?;
                let mut tr = it.tracks.swap_remove(idx);
                tr.url = pm_sources::archive::track_uri(&item_id, &file);
                it.title = tr.title.clone();
                it.tracks = vec![tr];
                it.url = pm_sources::archive::stream_url(pm_sources::archive::DEFAULT_BASE, &item_id, &file);
                Ok(it)
            } else {
                let item_id = id.strip_prefix("album:").unwrap_or(id);
                let (mut it, files) =
                    pm_sources::archive::item_with_files(&p.guarded_http, &base, item_id).await?;
                for (t, file) in it.tracks.iter_mut().zip(files.iter()) {
                    t.url = pm_sources::archive::track_uri(item_id, file);
                }
                Ok(it)
            }
        }
        "radio" => {
            let sid = id
                .strip_prefix("track:")
                .or_else(|| id.strip_prefix("album:"))
                .unwrap_or(id);
            let dir_base = p.radio_dir_base.read().unwrap().clone();
            let somafm_url = p.somafm_url.read().unwrap().clone();
            let saved = super::radio_podcasts::saved_stations(p);
            let st = pm_sources::radio::station_by_id(&p.http, &dir_base, &somafm_url, &saved, sid).await?;
            let mut it = pm_sources::radio::item_from_station(&st);
            remember_radio_page(&it.url, &st.id, &st.url);
            if let Some(t) = it.tracks.first_mut() {
                t.url = pm_sources::radio::track_uri(&st.url);
            }
            Ok(it)
        }
        "youtube" => super::youtube::item(p, id.strip_prefix("track:").unwrap_or(id), yt_gen).await,
        "podcasts" => {
            let feeds = super::radio_podcasts::feeds(p);
            let sid = id
                .strip_prefix("album:")
                .or_else(|| id.strip_prefix("show:"))
                .unwrap_or(id);
            let in_saved = feeds
                .iter()
                .any(|f| f.id == sid || pm_sources::podcasts::show_id(&f.url) == sid);
            if !in_saved {
                if let Some(u) = pm_sources::podcasts::feed_from_show_id(sid) {
                    pm_sources::guarded::parse_public_http_url(&u, &p.test_origins)?;
                }
            }
            let f = pm_sources::podcasts::resolve_feed(&p.guarded_http, &feeds, sid).await?;
            let mut it = pm_sources::podcasts::item_from_feed(&f);
            for (t, ep) in it.tracks.iter_mut().zip(f.episodes.iter()) {
                t.url = super::radio_podcasts::episode_track_uri(&feeds, &ep.id, &ep.url);
            }
            Ok(it)
        }
        "subsonic" => {
            let srv = super::media_servers::require_subsonic(p)?;
            let http =
                super::media_servers::async_http_client(p, pm_sources::opensubsonic::SOURCE_ID, &srv.url)?;
            pm_sources::opensubsonic::item(&http, &srv, id).await
        }
        "jellyfin" => {
            let srv = super::media_servers::require_jellyfin(p)?;
            let http = super::media_servers::async_http_client(p, pm_sources::jellyfin::SOURCE_ID, &srv.url)?;
            pm_sources::jellyfin::item(&http, &srv, id).await
        }
        "plex" => {
            let srv = super::media_servers::require_plex(p)?;
            let cid = super::media_servers::plex_client_id(p);
            let http = super::media_servers::plex_async_client(p, &srv)?;
            pm_sources::plex::item(&http, &cid, &srv, id).await
        }
        _ => Err(SourceError::not_found("not on this phone")),
    }
}

#[derive(Clone, Debug)]
pub(crate) struct SvcTrackMeta {
    pub title: String,
    pub artist: Option<String>,
    pub image: Option<String>,
    pub duration_ms: Option<u64>,
    pub album: Option<String>,
    pub album_id: Option<String>,
}

enum CachedTrack {
    Ok(std::time::Instant, SvcTrackMeta),
    Err(std::time::Instant),
}

fn track_cache() -> &'static std::sync::Mutex<std::collections::HashMap<String, CachedTrack>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, CachedTrack>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(Default::default)
}

pub(crate) fn invalidate_service_cache(svc: &str) {
    let prefix = format!("{svc}:");
    track_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|k, _| !k.starts_with(&prefix));
}

fn service_cache_key(p: Option<&Phone>, svc: &str, sid: &str) -> Option<String> {
    if super::media_servers::is_media_server(svc) {
        let lin = p.map(|phone| super::media_servers::account_lineage(phone, svc))?;
        Some(format!("{svc}:{lin}:{sid}"))
    } else {
        Some(format!("{svc}:{sid}"))
    }
}

/// Synchronous cache-only lookup for a TIDAL or Qobuz track (no network call).
pub(crate) fn cached_service_track_now(svc: &str, sid: &str) -> Option<SvcTrackMeta> {
    cached_service_track_now_for_opt(None, svc, sid)
}

/// Synchronous cache-only lookup scoped to `p` (isolating personal media server lineages).
pub(crate) fn cached_service_track_now_for(p: &Phone, svc: &str, sid: &str) -> Option<SvcTrackMeta> {
    cached_service_track_now_for_opt(Some(p), svc, sid)
}

fn cached_service_track_now_for_opt(p: Option<&Phone>, svc: &str, sid: &str) -> Option<SvcTrackMeta> {
    const TTL: std::time::Duration = std::time::Duration::from_secs(86_400);
    let key = service_cache_key(p, svc, sid)?;
    match track_cache().lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
        Some(CachedTrack::Ok(at, meta)) if at.elapsed() < TTL => Some(meta.clone()),
        _ => None,
    }
}

/// Keeps a name as if its service had just told it.
#[cfg(test)]
pub(crate) fn keep_service_track(svc: &str, sid: &str, meta: SvcTrackMeta) {
    track_cache().lock().unwrap_or_else(|e| e.into_inner()).insert(
        format!("{svc}:{sid}"),
        CachedTrack::Ok(std::time::Instant::now(), meta),
    );
}

/// Whether this track's lookup failed within the last minute (negative cache).
pub(crate) fn recently_failed_service_track(svc: &str, sid: &str) -> bool {
    recently_failed_service_track_opt(None, svc, sid)
}

/// Lineage-scoped negative cache lookup for service tracks.
pub(crate) fn recently_failed_service_track_for(p: &Phone, svc: &str, sid: &str) -> bool {
    recently_failed_service_track_opt(Some(p), svc, sid)
}

fn recently_failed_service_track_opt(p: Option<&Phone>, svc: &str, sid: &str) -> bool {
    const FAIL_TTL: std::time::Duration = std::time::Duration::from_secs(60);
    let Some(key) = service_cache_key(p, svc, sid) else {
        return false;
    };
    matches!(
        track_cache().lock().unwrap_or_else(|e| e.into_inner()).get(&key),
        Some(CachedTrack::Err(at)) if at.elapsed() < FAIL_TTL
    )
}

/// Cached lookup for a single streaming track's `(title, artist, image, duration_ms)` so
/// collection views and smart collection previews show real names and art (`REVIEW-phase5-c.md` 1).
/// Running lookups for the same track are shared, and failed lookups are remembered for a minute.
/// Uses `yt_gen` captured at the originating handler or background-job entry so pre-close YouTube
/// lookups never run or poison negative cache entries after `Phone::close()` / reopen.
pub(crate) async fn cached_service_track_with_gen(
    p: &Arc<Phone>,
    svc: &str,
    sid: &str,
    yt_gen: Option<u64>,
) -> Option<SvcTrackMeta> {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};

    const TTL: Duration = Duration::from_secs(86_400);
    const FAIL_TTL: Duration = Duration::from_secs(60);
    type Inflight = Mutex<HashMap<String, tokio::sync::watch::Sender<Option<Option<SvcTrackMeta>>>>>;
    static INFLIGHT: OnceLock<Inflight> = OnceLock::new();

    if !p.is_source_active(svc) || (svc == "youtube" && !p.is_youtube_open_gen(yt_gen)) {
        return None;
    }
    let start_lin =
        super::media_servers::is_media_server(svc).then(|| super::media_servers::account_lineage(p, svc));
    let key = match &start_lin {
        Some(lin) => format!("{svc}:{lin}:{sid}"),
        None => format!("{svc}:{sid}"),
    };
    {
        let guard = track_cache().lock().unwrap_or_else(|e| e.into_inner());
        match guard.get(&key) {
            Some(CachedTrack::Ok(at, meta)) if at.elapsed() < TTL => return Some(meta.clone()),
            Some(CachedTrack::Err(at)) if at.elapsed() < FAIL_TTL => return None,
            _ => {}
        }
    }

    enum Role {
        Leader(tokio::sync::watch::Sender<Option<Option<SvcTrackMeta>>>),
        Follower(tokio::sync::watch::Receiver<Option<Option<SvcTrackMeta>>>),
    }

    // Separate YouTube inflight slots per open generation so a reopened phone never waits on a
    // cancelling pre-close lookup.
    let inflight_key = if svc == "youtube" {
        format!("{key}@ytgen:{}", yt_gen.unwrap_or(0))
    } else {
        key.clone()
    };

    let role = {
        let mut inflight = INFLIGHT
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(tx) = inflight.get(&inflight_key) {
            Role::Follower(tx.subscribe())
        } else {
            let (tx, _) = tokio::sync::watch::channel(None);
            inflight.insert(inflight_key.clone(), tx.clone());
            Role::Leader(tx)
        }
    };

    let tx = match role {
        Role::Follower(mut rx) => {
            let _ = rx.wait_for(|v| v.is_some()).await;
            if svc == "youtube" && !p.is_youtube_open_gen(yt_gen) {
                return None;
            }
            if let Some(res) = rx.borrow().clone() {
                return res;
            }
            return cached_service_track_now_for(p, svc, sid);
        }
        Role::Leader(tx) => tx,
    };

    struct FinishGuard {
        key: String,
        inflight: &'static Inflight,
        tx: tokio::sync::watch::Sender<Option<Option<SvcTrackMeta>>>,
        result: Option<Option<SvcTrackMeta>>,
    }

    impl Drop for FinishGuard {
        fn drop(&mut self) {
            self.inflight
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&self.key);
            let _ = self.tx.send(Some(self.result.take().flatten()));
        }
    }

    let mut guard = FinishGuard {
        key: inflight_key,
        inflight: INFLIGHT.get_or_init(Default::default),
        tx,
        result: None,
    };

    let fetched = tokio::time::timeout(
        Duration::from_secs(3),
        read_item_with_gen(p, svc, &format!("track:{sid}"), yt_gen),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .map(|it| {
        let first = it.tracks.first();
        let title = if it.tracks.len() == 1 {
            first.map(|t| t.title.clone()).unwrap_or(it.title)
        } else {
            it.title
        };
        let duration_ms = first.and_then(|t| t.duration_ms).filter(|&d| d > 0);
        let artist = first.and_then(|t| t.artist.clone()).or(it.creator);
        let image = first.and_then(|t| t.image.clone()).or(it.image);
        let album = first.and_then(|t| t.album.clone());
        let album_id = first.and_then(|t| t.album_url.as_deref()).map(page_id);
        SvcTrackMeta {
            title,
            artist,
            image,
            duration_ms,
            album,
            album_id,
        }
    });

    let same_lineage = start_lin
        .as_ref()
        .is_none_or(|lin| super::media_servers::account_lineage(p, svc) == *lin);
    if !same_lineage || !p.is_source_active(svc) || (svc == "youtube" && !p.is_youtube_open_gen(yt_gen)) {
        return None;
    }

    {
        let mut cache = track_cache().lock().unwrap_or_else(|e| e.into_inner());
        if cache.len() > 500 {
            cache.retain(|_, v| match v {
                CachedTrack::Ok(at, _) => at.elapsed() < TTL,
                CachedTrack::Err(at) => at.elapsed() < FAIL_TTL,
            });
        }
        match &fetched {
            Some(meta) => {
                cache.insert(key, CachedTrack::Ok(Instant::now(), meta.clone()));
            }
            None => {
                cache.insert(key, CachedTrack::Err(Instant::now()));
            }
        }
    }
    guard.result = Some(fetched.clone());
    fetched
}

pub(crate) async fn read_artist(p: &Arc<Phone>, svc: &str, id: &str) -> Result<SourceArtist, SourceError> {
    p.ensure_source_on(svc)?;
    match svc {
        "tidal" => {
            let sess = tidal::session(p).await?;
            pm_sources::tidal::catalog::artist(&p.http, &p.tidal.v1_base, &sess, id).await
        }
        "qobuz" => {
            let (app, sess) = qobuz::ready(p)?;
            pm_sources::qobuz::artist(&p.http, &app, &sess.token, id)
                .await
                .map_err(|e| qobuz::failed(p, e))
        }
        _ => Err(SourceError::not_found("artist pages are on TIDAL and Qobuz")),
    }
}

/// An album or song page from the service's item.
pub(crate) fn item_page(kind: &str, id: &str, svc: &str, skind: &str, sid: &str, it: &SourceItem) -> Value {
    let is_album = skind == "album";
    let songs: Vec<Value> = it
        .tracks
        .iter()
        .map(|t| {
            let page = song_page(&t.url);
            let album = t.album.clone().or_else(|| is_album.then(|| it.title.clone()));
            let album_id = t
                .album_url
                .as_deref()
                .map(page_id)
                .or_else(|| is_album.then(|| id.to_string()));
            json!({
                "no": is_album.then_some(t.track_no).flatten(),
                "title": t.title,
                "artist": t.artist.clone().or_else(|| it.creator.clone()),
                "duration_ms": t.duration_ms,
                "uri": t.url,
                "page": page,
                "image": t.image.clone().or_else(|| it.image.clone()),
                "id": page.as_deref().map(page_id),
                "album": album,
                "album_id": album_id,
            })
        })
        .collect();
    let total: u64 = it.tracks.iter().filter_map(|t| t.duration_ms).sum();
    json!({
        "kind": kind,
        "id": id,
        "uri": canonical_link(&it.url),
        "target": { "uri": canonical_link(&it.url) },
        "title": it.title,
        "artist": it.creator.as_ref().map(|name| json!({ "name": name })),
        "year": it.year,
        "image": it.image,
        "source": label(svc),
        "source_id": svc,
        "plays_from": (!songs.is_empty()).then(|| json!({
            "service": svc, "kind": skind, "id": sid, "label": label(svc), "url": it.url, "mode": "full",
        })),
        "songs": songs,
        "total_ms": total,
        "albums": [],
        "versions": [],
        "also_on": [],
        "open_on": [{ "source": svc, "id": format!("{skind}:{sid}"), "label": label(svc), "url": it.url }],
        "link": it.url,
        "about": [],
        "blurb": it.description,
        "licence": it.licence,
        "truncated": it.truncated,
        "total_tracks": it.total_tracks,
        "unavailable": it.tracks.is_empty().then(|| format!("{} lists nothing playable here", label(svc))),
        "section": "home",
        "suggested_tags": [],
    })
}

/// An artist page from the service's artist; its songs are [`super::artist::page`]'s.
pub(crate) fn artist_page(id: &str, svc: &str, a: &SourceArtist) -> Value {
    let albums: Vec<ItemAlbum> = a
        .albums
        .iter()
        .map(|r| ItemAlbum {
            id: page_id(&r.hit.url),
            title: r.hit.title.clone(),
            year: r.hit.year,
            image: r.hit.image.clone(),
            page: r.hit.url.clone(),
            release: r.release.clone(),
        })
        .collect();
    json!({
        "kind": "artist",
        "id": id,
        "uri": canonical_link(&a.url),
        "target": { "uri": canonical_link(&a.url) },
        "title": a.name,
        "image": a.image,
        "source": label(svc),
        "source_id": svc,
        "songs": [],
        "total_ms": 0,
        "albums": albums,
        "catalogue": a.catalogue,
        "versions": [],
        "also_on": [],
        "open_on": [{ "source": svc, "id": a.id, "label": label(svc), "url": a.url }],
        "link": a.url,
        "about": [],
        "section": "home",
        "suggested_tags": [],
    })
}

fn attach_suggested(p: &Arc<Phone>, mut v: Value, kind: &str) -> Value {
    let uri = v["uri"].as_str().map(str::to_string);
    if let Some(ref u) = uri {
        let want_kind = match kind {
            "artist" => "artist",
            "album" => "album",
            _ => "track",
        };
        let mut artist_names: Vec<String> = Vec::new();
        if let Some(name) = v["artist"]["name"]
            .as_str()
            .or_else(|| v["artist"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            artist_names.push(name.to_string());
        }
        if let Some(arr) = v["artists"].as_array() {
            for a in arr {
                if let Some(name) = a["name"]
                    .as_str()
                    .or_else(|| a.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if !artist_names.iter().any(|x| x == name) {
                        artist_names.push(name.to_string());
                    }
                }
            }
        }
        if kind == "artist" {
            if let Some(title) = v["title"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                if !artist_names.iter().any(|x| x == title) {
                    artist_names.push(title.to_string());
                }
            }
        }
        super::suggested::mark_wanted(p, u, want_kind);
        if let Ok(l) = super::data::load(p) {
            let st_kind = match kind {
                "artist" => "artist",
                "album" => "album",
                _ => "song",
            };
            let artist_refs: Vec<&str> = artist_names.iter().map(String::as_str).collect();
            let tags =
                super::suggested::tags_for_sources_excluding(&l, &[(st_kind, u.as_str())], &artist_refs);
            v["suggested_tags"] = serde_json::to_value(tags).unwrap_or_else(|_| json!([]));
        }
    }
    v
}

#[derive(Debug, serde::Deserialize, Default)]
pub(crate) struct ItemQuery {
    /// `1`: an artist with songs to play, also when the service gives no top songs.
    play: Option<String>,
    /// `1`: read again (the page's Try again).
    refresh: Option<String>,
}

/// `GET /v1/item/{kind}/{id}`.
pub(crate) async fn item(
    State(p): State<Arc<Phone>>,
    Path((kind, id)): Path<(String, String)>,
    Query(q): Query<ItemQuery>,
) -> Response {
    let yt_gen = p.youtube_open_gen();
    if !matches!(kind.as_str(), "song" | "album" | "artist") {
        return err(StatusCode::BAD_REQUEST, "kind is song, album or artist");
    }
    if let Some(page) = own_page(&p, &kind, &id) {
        return Json(attach_suggested(&p, page, &kind)).into_response();
    }
    let Some((svc, skind, sid)) = service_item_for_phone(&p, &kind, &id) else {
        return err(
            StatusCode::NOT_FOUND,
            "On a phone without a node, pages come from TIDAL, Qobuz, Jamendo, Audius, Internet Archive, Podcasts and Internet radio",
        );
    };
    if svc == "jamendo" && !p.jamendo_configured() {
        return err(StatusCode::NOT_FOUND, "this build has no built-in Jamendo app");
    }
    if !p.source_enabled(svc) {
        let url = url_of_page(&kind, &id).unwrap_or_default();
        let canonical = canonical_link(&url);
        let page = json!({
            "kind": kind,
            "id": id,
            "uri": canonical,
            "target": { "uri": canonical },
            "title": label(svc),
            "image": null,
            "source": label(svc),
            "source_id": svc,
            "plays_from": null,
            "songs": [],
            "total_ms": 0,
            "albums": [],
            "versions": [],
            "also_on": [],
            "open_on": [],
            "link": url,
            "about": [],
            "unavailable": format!("{} is turned off in Settings › Music services", label(svc)),
            "section": "home",
            "suggested_tags": [],
        });
        return Json(attach_suggested(&p, page, &kind)).into_response();
    }
    let page = if skind == "artist" {
        super::artist::page(&p, &id, svc, &sid, q.play.is_some(), q.refresh.is_some()).await
    } else {
        match read_item_with_gen(&p, svc, &format!("{skind}:{sid}"), yt_gen).await {
            Ok(it) => {
                let mut page_val = item_page(&kind, &id, svc, skind, &sid, &it);
                if svc == "podcasts" {
                    let feeds = super::radio_podcasts::feeds(&p);
                    let sub = feeds
                        .iter()
                        .find(|f| f.id == sid || pm_sources::podcasts::show_id(&f.url) == sid);
                    let feed_url = sub
                        .map(|f| f.url.clone())
                        .or_else(|| pm_sources::podcasts::feed_from_show_id(&sid));
                    if let Some(obj) = page_val.as_object_mut() {
                        obj.insert("subscribed".into(), json!(sub.is_some()));
                        if let Some(f) = sub {
                            obj.insert("feed_id".into(), json!(f.id));
                        }
                        if let Some(u) = feed_url {
                            obj.insert("feed_url".into(), json!(u));
                        }
                    }
                }
                Ok(page_val)
            }
            Err(e) if e.status == StatusCode::FORBIDDEN => {
                let url = url_of_page(&kind, &id).unwrap_or_default();
                let canonical = canonical_link(&url);
                Ok(json!({
                    "kind": kind,
                    "id": id,
                    "uri": canonical,
                    "target": { "uri": canonical },
                    "title": sid,
                    "image": null,
                    "source": label(svc),
                    "source_id": svc,
                    "plays_from": null,
                    "songs": [],
                    "total_ms": 0,
                    "albums": [],
                    "versions": [],
                    "also_on": [],
                    "open_on": [{ "source": svc, "id": format!("{skind}:{sid}"), "label": label(svc), "url": url }],
                    "link": url,
                    "about": [],
                    "unavailable": e.message,
                    "section": "home",
                    "suggested_tags": [],
                }))
            }
            Err(e) => Err(e),
        }
    };
    match page {
        Ok(v) => Json(attach_suggested(&p, v, &kind)).into_response(),
        Err(e) => source_err(e),
    }
}

/// A page of the phone's own songs: `song/lib-<n>` (or the song's canonical id, `mb-…` /
/// `isrc-…`, which the page links when it has one) and `album/lib-<album>`. Its songs play from
/// the phone (`track_id`).
fn own_page(p: &Phone, kind: &str, id: &str) -> Option<Value> {
    let all = p.songs.list();
    let (title, artist, year, album, mut songs) = match kind {
        "song" => {
            let s = all.into_iter().find(|s| {
                id == format!("lib-{}", s.id) || s.canonical.as_deref().map(page_id).as_deref() == Some(id)
            })?;
            (
                s.title.clone(),
                s.artists.first().cloned(),
                s.year,
                s.album_id(),
                vec![s],
            )
        }
        "album" => {
            let aid: i64 = id.strip_prefix("lib-")?.parse().ok()?;
            let songs: Vec<_> = all.into_iter().filter(|s| s.album_id() == Some(aid)).collect();
            let first = songs.first()?;
            (
                first.album.clone()?,
                first
                    .album_artist
                    .clone()
                    .or_else(|| first.artists.first().cloned()),
                first.year,
                Some(aid),
                songs,
            )
        }
        _ => return None,
    };
    songs.sort_by_key(|s| (s.disc_no.unwrap_or(1), s.track_no.unwrap_or(0), s.id));
    let image = album
        .filter(|a| p.songs.cover(*a).is_some())
        .map(|a| format!("/v1/library/albums/{a}/cover"));
    let total: u64 = songs.iter().filter_map(|s| s.duration_ms).sum();
    let rows: Vec<Value> = songs
        .iter()
        .map(|s| {
            json!({
                "no": s.track_no,
                "title": s.title,
                "artist": s.artists.first(),
                "duration_ms": s.duration_ms.filter(|&d| d > 0),
                "track_id": s.id,
                "id": format!("lib-{}", s.id),
                "image": image,
                "album": s.album,
                // What its heart bookmarks (and how the page knows it is bookmarked)
                "page": s.canonical,
            })
        })
        .collect();
    let uri = (kind == "song").then(|| songs[0].canonical.clone()).flatten();
    Some(json!({
        "kind": kind,
        "id": id,
        "uri": uri,
        "target": { "uri": uri },
        "title": title,
        "artist": artist.map(|name| json!({ "name": name })),
        "year": year,
        "image": image,
        "source": "This phone",
        "songs": rows,
        "total_ms": total,
        "albums": [],
        "versions": [],
        "also_on": [],
        "open_on": [],
        "about": [],
        "section": "home",
        "suggested_tags": [],
    }))
}

/// `GET /v1/item/{kind}/{id}/extras`: nothing more on a phone (no library, no Pinakes).
pub(crate) async fn extras() -> Json<Value> {
    Json(json!({ "related": [], "concerts": [], "similar": [] }))
}

fn own_source(source: &str) -> Result<&'static str, SourceError> {
    match source {
        "tidal" => Ok("tidal"),
        "qobuz" => Ok("qobuz"),
        "jamendo" => Ok("jamendo"),
        "audius" => Ok("audius"),
        "archive" => Ok("archive"),
        "subsonic" => Ok("subsonic"),
        "jellyfin" => Ok("jellyfin"),
        "plex" => Ok("plex"),
        "podcasts" => Ok("podcasts"),
        "radio" => Ok("radio"),
        "youtube" => Ok("youtube"),
        _ => Err(SourceError::not_found(
            "phone mode has TIDAL, Qobuz, Jamendo, Audius, Internet Archive, your own servers, Podcasts, Internet radio and YouTube",
        )),
    }
}

/// `GET /v1/sources/{source}/items/{id}`: the service's own item, as on the node.
pub(crate) async fn source_item(
    State(p): State<Arc<Phone>>,
    Path((source, id)): Path<(String, String)>,
) -> Response {
    let yt_gen = p.youtube_open_gen();
    let svc = match own_source(&source) {
        Ok(s) => s,
        Err(e) => return source_err(e),
    };
    if let Err(e) = p.ensure_source_on(svc) {
        return source_err(e);
    }
    if svc == "podcasts" {
        let feeds = super::radio_podcasts::feeds(&p);
        let sid = id
            .strip_prefix("album:")
            .or_else(|| id.strip_prefix("show:"))
            .unwrap_or(&id);
        let in_saved = feeds
            .iter()
            .any(|f| f.id == sid || pm_sources::podcasts::show_id(&f.url) == sid);
        if !in_saved {
            if let Some(u) = pm_sources::podcasts::feed_from_show_id(sid) {
                if let Err(e) = pm_sources::guarded::parse_public_http_url(&u, &p.test_origins) {
                    return source_err(e);
                }
            }
        }
        let f = match pm_sources::podcasts::resolve_feed(&p.guarded_http, &feeds, sid).await {
            Ok(f) => f,
            Err(e) => return source_err(e),
        };
        let prog = super::radio_podcasts::progress_map(&p);
        let val = pm_sources::podcasts::item_json(&f, &feeds, &prog, |ep| {
            super::radio_podcasts::episode_track_uri(&feeds, &ep.id, &ep.url)
        });
        return Json(val).into_response();
    }
    match read_item_with_gen(&p, svc, &id, yt_gen).await {
        Ok(it) => Json(it).into_response(),
        Err(e) => source_err(e),
    }
}

/// `GET /v1/sources/{source}/artists/{id}`.
pub(crate) async fn source_artist(
    State(p): State<Arc<Phone>>,
    Path((source, id)): Path<(String, String)>,
) -> Response {
    let svc = match own_source(&source) {
        Ok(s) => s,
        Err(e) => return source_err(e),
    };
    match read_artist(&p, svc, &id).await {
        Ok(a) => Json(a).into_response(),
        Err(e) => source_err(e),
    }
}

/// A service page's link as a Bookmark keeps it (the canonical form, `https://tidal.com/album/1`
/// for `https://tidal.com/browse/album/1`), so the page knows when it is bookmarked.
fn canonical_link(url: &str) -> String {
    pm_model::MusicUri::parse(url)
        .map(|u| u.to_url())
        .unwrap_or_else(|_| url.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_ids_name_tidal_and_qobuz_items_and_nothing_else() {
        assert_eq!(
            service_item("album", "tidal-123"),
            Some(("tidal", "album", "123".into()))
        );
        assert_eq!(
            service_item("song", "tidal-9"),
            Some(("tidal", "track", "9".into()))
        );
        let q = page_id("https://open.qobuz.com/album/0060253780968");
        assert_eq!(
            service_item("album", &q),
            Some(("qobuz", "album", "0060253780968".into()))
        );
        assert_eq!(
            service_item("album", &page_id("https://example.org/album/1")),
            None
        );
        assert_eq!(service_item("album", "lib-3"), None);
        assert_eq!(
            service_item("song", &page_id("https://open.qobuz.com/track/1%2F..%2Fx")),
            None
        );
        assert_eq!(
            service_item(
                "artist",
                &page_id("https://www.qobuz.com/gb-en/interpreter/daft-punk/12345")
            ),
            Some(("qobuz", "artist", "12345".into()))
        );
        assert_eq!(
            service_item(
                "artist",
                &page_id("https://www.qobuz.com/gb-en/interpreter/daft-punk/download-streaming-albums")
            ),
            None
        );
        assert_eq!(
            service_item(
                "album",
                &page_id("https://www.qobuz.com/album/discovery-daft-punk/0724384960650")
            ),
            Some(("qobuz", "album", "0724384960650".into()))
        );
        // The same table as the web UI's and the node's: TIDAL's and Qobuz's items, no other service's
        let rows: Vec<Value> =
            serde_json::from_str(include_str!("../../../../tools/service-links.json")).unwrap();
        for r in rows {
            let url = r["url"].as_str().unwrap();
            let want = match r["service"].as_str() {
                Some(svc @ ("tidal" | "qobuz")) => Some((
                    svc.to_string(),
                    r["kind"].as_str().unwrap().to_string(),
                    r["id"].as_str().unwrap().to_string(),
                )),
                _ => None,
            };
            let got = |x: Option<(&'static str, &'static str, String)>| {
                x.map(|(s, k, n)| (s.to_string(), k.to_string(), n))
            };
            assert_eq!(got(service_item_of_url(url)), want, "{url}");
            let kind = r["kind"]
                .as_str()
                .map_or("song", |k| if k == "track" { "song" } else { k });
            assert_eq!(got(service_item(kind, &page_id(url))), want, "{url}: its page");
        }
    }

    #[test]
    fn an_album_page_plays_its_songs_from_the_service() {
        let it = SourceItem {
            source: "qobuz".into(),
            id: "album:a1".into(),
            title: "Album".into(),
            creator: Some("Band".into()),
            year: Some(2020),
            description: None,
            licence: None,
            image: Some("https://img/x.jpg".into()),
            url: "https://open.qobuz.com/album/a1".into(),
            tracks: vec![pm_sources::types::SourceTrack {
                title: "One".into(),
                track_no: Some(1),
                disc_no: None,
                duration_ms: Some(1000),
                format: "FLAC (Qobuz)".into(),
                url: "qobuz:track:55".into(),
                artist: None,
                ..Default::default()
            }],
            library_album_id: None,
            ..Default::default()
        };
        let id = page_id(&it.url);
        let pg = item_page("album", &id, "qobuz", "album", "a1", &it);
        assert_eq!(pg["songs"][0]["uri"], "qobuz:track:55");
        assert_eq!(pg["songs"][0]["artist"], "Band");
        assert_eq!(pg["songs"][0]["id"], page_id("https://open.qobuz.com/track/55"));
        assert_eq!(pg["plays_from"]["service"], "qobuz");
        assert_eq!(pg["total_ms"], 1000);
        assert!(pg["unavailable"].is_null());
    }

    #[test]
    fn playlist_item_page_omits_track_numbers_and_keeps_list_image_fallback_without_playlist_as_album() {
        let it = SourceItem {
            source: "tidal".into(),
            id: "playlist:pl-1".into(),
            title: "Audiophile Rock".into(),
            creator: Some("TIDAL".into()),
            year: None,
            description: None,
            licence: None,
            image: Some("https://img/mix.jpg".into()),
            url: "https://tidal.com/browse/playlist/pl-1".into(),
            tracks: vec![pm_sources::types::SourceTrack {
                title: "Owner of a Lonely Heart".into(),
                track_no: Some(12),
                disc_no: Some(1),
                duration_ms: Some(267_000),
                format: "FLAC".into(),
                url: "tidal:track:101".into(),
                artist: Some("Yes".into()),
                ..Default::default()
            }],
            library_album_id: None,
            ..Default::default()
        };
        let id = page_id(&it.url);
        let pg = item_page("playlist", &id, "tidal", "playlist", "pl-1", &it);
        assert!(
            pg["songs"][0]["no"].is_null(),
            "playlist row must not carry album track_no: {pg}"
        );
        assert_ne!(
            pg["songs"][0]["album"].as_str(),
            Some("Audiophile Rock"),
            "playlist title must never be song album: {pg}"
        );
        assert_eq!(pg["songs"][0]["image"], "https://img/mix.jpg");
    }

    #[test]
    fn two_disc_album_item_page_keeps_per_disc_track_numbers() {
        let track = |title: &str, no: u32, disc: u32, tid: u32| pm_sources::types::SourceTrack {
            title: title.into(),
            track_no: Some(no),
            disc_no: Some(disc),
            duration_ms: Some(180_000),
            format: "FLAC".into(),
            url: format!("qobuz:track:{tid}"),
            artist: Some("Band".into()),
            ..Default::default()
        };
        let it = SourceItem {
            source: "qobuz".into(),
            id: "album:a2".into(),
            title: "Double Album".into(),
            creator: Some("Band".into()),
            year: Some(2020),
            description: None,
            licence: None,
            image: Some("https://img/double.jpg".into()),
            url: "https://open.qobuz.com/album/a2".into(),
            tracks: vec![
                track("Intro", 1, 1, 11),
                track("Part One", 2, 1, 12),
                track("Disc Two Start", 1, 2, 21),
                track("Finale", 2, 2, 22),
            ],
            library_album_id: None,
            ..Default::default()
        };
        let id = page_id(&it.url);
        let pg = item_page("album", &id, "qobuz", "album", "a2", &it);
        let nos: Vec<Option<u64>> = pg["songs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["no"].as_u64())
            .collect();
        assert_eq!(nos, vec![Some(1), Some(2), Some(1), Some(2)]);
        assert_eq!(pg["songs"][2]["album"], "Double Album");
    }

    #[tokio::test]
    async fn cached_service_track_with_gen_isolates_generations_and_avoids_negative_cache_poisoning() {
        struct CountBackend(std::sync::atomic::AtomicUsize);
        impl pm_sources::youtube::Backend for CountBackend {
            fn search(
                &self,
                _q: &str,
                _limit: u32,
                _bases: &pm_sources::youtube::SearchBases,
                _cancel: &pm_sources::youtube::Cancel,
            ) -> Result<Vec<pm_sources::youtube::SearchEntry>, String> {
                Ok(vec![])
            }
            fn resolve(
                &self,
                video_id: &str,
                _bases: &pm_sources::youtube::SearchBases,
                _cancel: &pm_sources::youtube::Cancel,
            ) -> Result<pm_sources::youtube::ResolvedTrack, String> {
                self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Ok(pm_sources::youtube::ResolvedTrack {
                    id: video_id.into(),
                    title: format!("Track {video_id}"),
                    artist: Some("YT Artist".into()),
                    duration_ms: Some(12_000),
                    thumbnail: None,
                    stream_url: "https://example.com/audio.m4a".into(),
                    mime: Some("audio/mp4".into()),
                    ext: Some("m4a".into()),
                    user_agent: None,
                })
            }
            fn version(&self) -> Option<String> {
                Some("2026.12.12".into())
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let backend = Arc::new(CountBackend(std::sync::atomic::AtomicUsize::new(0)));
        let p = Phone::open(super::super::Config {
            dir: dir.path().join("data"),
            cache: dir.path().join("cache"),
            version: "0.2.4-test".into(),
            pubky: None,
            tidal: super::super::TidalConf::default(),
        })
        .unwrap();
        p.set_youtube_backend(Some(backend.clone()));
        p.set_source_enabled("youtube", true).unwrap();

        // 1. Cancelled pre-close leader must not run backend or poison negative cache on reopen.
        let hook1 = super::super::YoutubePreRegisterHook::new();
        p.set_youtube_pre_register_hook(Some(hook1.clone()));
        let pre_gen = p.youtube_open_gen();
        let p_stale = p.clone();
        let stale_fut = tokio::spawn(async move {
            cached_service_track_with_gen(&p_stale, "youtube", "ytUnitGen01", pre_gen).await
        });
        tokio::time::timeout(std::time::Duration::from_secs(2), hook1.wait_entered(1))
            .await
            .unwrap();

        p.close();
        let (_addr, srv) = super::super::serve(p.clone()).await.unwrap();
        let post_gen = p.youtube_open_gen();
        p.set_youtube_pre_register_hook(None);
        hook1.release();

        let stale_res = tokio::time::timeout(std::time::Duration::from_secs(2), stale_fut)
            .await
            .unwrap()
            .unwrap();
        assert!(stale_res.is_none());
        assert_eq!(backend.0.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert!(
            !recently_failed_service_track_for(&p, "youtube", "ytUnitGen01"),
            "cancelled pre-close lookup must not poison negative track cache"
        );

        let fresh_after = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            cached_service_track_with_gen(&p, "youtube", "ytUnitGen01", post_gen),
        )
        .await
        .unwrap()
        .expect("fresh lookup after reopen must succeed");
        assert_eq!(fresh_after.title, "Track ytUnitGen01");
        assert_eq!(backend.0.load(std::sync::atomic::Ordering::SeqCst), 1);

        // 2. While a pre-close leader is still paused, a fresh post-reopen lookup uses its own
        //    inflight slot and does not wait on the pre-close generation.
        let hook2 = super::super::YoutubePreRegisterHook::new();
        p.set_youtube_pre_register_hook(Some(hook2.clone()));
        let gen2 = p.youtube_open_gen();
        let p_stale2 = p.clone();
        let stale_fut2 = tokio::spawn(async move {
            cached_service_track_with_gen(&p_stale2, "youtube", "ytUnitGen02", gen2).await
        });
        tokio::time::timeout(std::time::Duration::from_secs(2), hook2.wait_entered(1))
            .await
            .unwrap();

        srv.abort();
        p.close();
        let (_addr2, srv2) = super::super::serve(p.clone()).await.unwrap();
        let gen3 = p.youtube_open_gen();
        p.set_youtube_pre_register_hook(None);

        let fresh_concurrent = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            cached_service_track_with_gen(&p, "youtube", "ytUnitGen02", gen3),
        )
        .await
        .expect("post-reopen lookup blocked on pre-close inflight leader")
        .expect("fresh concurrent lookup must succeed");
        assert_eq!(fresh_concurrent.title, "Track ytUnitGen02");
        assert_eq!(backend.0.load(std::sync::atomic::Ordering::SeqCst), 2);

        hook2.release();
        let stale_res2 = tokio::time::timeout(std::time::Duration::from_secs(2), stale_fut2)
            .await
            .unwrap()
            .unwrap();
        assert!(stale_res2.is_none());
        assert_eq!(backend.0.load(std::sync::atomic::Ordering::SeqCst), 2);

        srv2.abort();
        p.close();
    }
}
