//! `GET /v1/search?q=&in=`: the node's search answer from the phone's sources, one NDJSON line per
//! source as it answers (`pm_sources::search::SourceAnswer`), with `x-pm-sources` naming the ones
//! that will.

use super::{err, qobuz, source_err, tidal, Phone};
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::header;
use axum::response::{IntoResponse, Response};
use pm_sources::search::{hit_of, SearchHit, SourceAnswer};
use pm_sources::types::SourceHit;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// How long one source may take before it is reported as not answering (as on the node).
const SOURCE_TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Deserialize)]
pub(crate) struct Params {
    #[serde(default)]
    q: String,
    #[serde(default, rename = "in")]
    scope: Option<String>,
    #[serde(default)]
    limit: Option<u32>,
    #[serde(default)]
    tags: Option<String>,
    #[serde(default)]
    suggested: Option<bool>,
}

fn tag_labels(q: &str, tags_param: Option<&str>) -> Vec<String> {
    let mut out = Vec::new();
    for w in q.split_whitespace() {
        let raw = if let Some(r) = w.strip_prefix('#') {
            r
        } else if let Some(r) = w
            .get(..4)
            .filter(|head| head.eq_ignore_ascii_case("tag:"))
            .map(|_| &w[4..])
        {
            r
        } else {
            continue;
        };
        if let Ok(lbl) = pm_pubky::tags_util::normal_label(raw) {
            if !out.contains(&lbl) {
                out.push(lbl);
            }
        }
    }
    for raw in tags_param.iter().flat_map(|t| t.split(',')) {
        if let Ok(lbl) = pm_pubky::tags_util::normal_label(raw) {
            if !out.contains(&lbl) {
                out.push(lbl);
            }
        }
    }
    out
}

/// The phone's sources that answer a search in `scope` now.
/// Internet Archive and Audius are non-unified (searched only when chosen in `in=…`), matching the
/// node so slow free services never hold up everyday `everywhere` search.
pub(crate) fn sources_for(p: &Phone, scope: &str) -> Vec<&'static str> {
    let songs = !p.songs.list().is_empty();
    let active = p.active_sources();
    [
        ("library", songs, true),
        ("tidal", active.tidal, true),
        ("qobuz", active.qobuz, true),
        ("jamendo", active.jamendo, true),
        ("audius", active.audius, false),
        ("archive", active.archive, false),
        ("subsonic", active.subsonic, true),
        ("jellyfin", active.jellyfin, true),
        ("plex", active.plex, true),
        ("podcasts", active.podcasts, false),
        ("radio", active.radio, false),
        ("youtube", active.youtube, false),
    ]
    .into_iter()
    .filter(|(id, on, unified)| *on && (scope == *id || (scope == "everywhere" && *unified)))
    .map(|(id, _, _)| id)
    .collect()
}

fn phone_audius_hit(mut h: SourceHit) -> SourceHit {
    h.uri = Some(super::item::audius_queue_uri(&h.id, Some(&h.url)));
    h
}

async fn one_source(
    p: &Arc<Phone>,
    source: &str,
    q: &str,
    limit: u32,
) -> Result<Vec<SourceHit>, pm_sources::SourceError> {
    p.ensure_source_on(source)?;
    match source {
        "tidal" => {
            let sess = tidal::session(p).await?;
            pm_sources::tidal::catalog::search(&p.http, &p.tidal.v1_base, &sess, q, limit).await
        }
        "qobuz" => {
            let (app, sess) = qobuz::ready(p)?;
            pm_sources::qobuz::search(&p.http, &app, &sess.token, q, limit)
                .await
                .map_err(|e| qobuz::failed(p, e))
        }
        "jamendo" => {
            let e = p.jamendo.read().unwrap().clone();
            pm_sources::jamendo::search(&p.guarded_http, &e, q, limit).await
        }
        "audius" => {
            let base = p.audius_base.read().unwrap().clone();
            let hits = pm_sources::audius::search(&p.guarded_http, &base, q, limit).await?;
            Ok(hits.into_iter().map(phone_audius_hit).collect())
        }
        "archive" => {
            let base = p.archive_base.read().unwrap().clone();
            pm_sources::archive::search(&p.guarded_http, &base, q, limit).await
        }
        "subsonic" => {
            let srv = super::media_servers::require_subsonic(p)?;
            let http =
                super::media_servers::async_http_client(p, pm_sources::opensubsonic::SOURCE_ID, &srv.url)?;
            pm_sources::opensubsonic::search(&http, &srv, q, limit).await
        }
        "jellyfin" => {
            let srv = super::media_servers::require_jellyfin(p)?;
            let http = super::media_servers::async_http_client(p, pm_sources::jellyfin::SOURCE_ID, &srv.url)?;
            pm_sources::jellyfin::search(&http, &srv, q, limit).await
        }
        "plex" => {
            let srv = super::media_servers::require_plex(p)?;
            let cid = super::media_servers::plex_client_id(p);
            let http = super::media_servers::plex_async_client(p, &srv)?;
            pm_sources::plex::search(&http, &cid, &srv, q, limit).await
        }
        "radio" => {
            let dir_base = p.radio_dir_base.read().unwrap().clone();
            let somafm_url = p.somafm_url.read().unwrap().clone();
            let hits = pm_sources::radio::search_source(&p.http, &dir_base, &somafm_url, q, limit).await?;
            Ok(hits
                .into_iter()
                .map(|mut h| {
                    if let Some(ref stream_url) = h.uri {
                        super::item::remember_radio_page(&h.url, &h.id, stream_url);
                        h.uri = Some(pm_sources::radio::track_uri(stream_url));
                    }
                    h
                })
                .collect())
        }
        "podcasts" => {
            let (_, pinakes_base) = p.pinakes_snapshot();
            let itunes_base = p.itunes_base.read().unwrap().clone();
            let subscribed: Vec<String> = super::radio_podcasts::feeds(p)
                .into_iter()
                .map(|f| f.url)
                .collect();
            let shows = pm_sources::podcasts::search_shows(
                &p.http,
                &pinakes_base,
                &itunes_base,
                q,
                limit,
                &subscribed,
            )
            .await?;
            Ok(shows
                .into_iter()
                .map(|sh| {
                    let h = pm_sources::podcasts::hit_from_show(sh.clone());
                    super::item::remember_podcast_show(&h.url, &sh.id);
                    super::item::remember_podcast_show(&sh.feed, &sh.id);
                    h
                })
                .collect())
        }
        "youtube" => super::youtube::search(p, q, limit).await,
        _ => Err(pm_sources::SourceError::not_found("not on this phone")),
    }
}

async fn one(p: &Arc<Phone>, source: &str, q: &str, limit: u32) -> Result<Vec<SourceHit>, String> {
    one_source(p, source, q, limit).await.map_err(|e| e.message)
}

#[derive(Deserialize)]
pub(crate) struct SourceSearchParams {
    #[serde(default)]
    q: String,
    #[serde(default)]
    limit: Option<u32>,
}

#[derive(Serialize)]
struct SourceSearchResults {
    source: String,
    items: Vec<SourceHit>,
}

const QUERY_MAX: usize = 2000;

/// `GET /v1/sources/{source}/search?q=&limit=`.
pub(crate) async fn source_search(
    State(p): State<Arc<Phone>>,
    Path(source): Path<String>,
    Query(q): Query<SourceSearchParams>,
) -> Response {
    if let Err(e) = p.ensure_source_on(&source) {
        return source_err(e);
    }
    let term = q.q.trim();
    if term.is_empty() {
        return err(axum::http::StatusCode::BAD_REQUEST, "q is required");
    }
    if term.len() > QUERY_MAX {
        return err(axum::http::StatusCode::BAD_REQUEST, "q is too long");
    }
    let limit = q.limit.unwrap_or(30).clamp(1, 100);
    match one_source(&p, &source, term, limit).await {
        Ok(items) => axum::Json(SourceSearchResults { source, items }).into_response(),
        Err(e) => source_err(e),
    }
}

/// One source's line.
fn cached_isrc_service_link(
    p: &Phone,
    keys: &[String],
    play_order: &[String],
    require_active: bool,
) -> Option<(String, String)> {
    keys.iter()
        .filter_map(|k| k.strip_prefix("isrc:"))
        .find_map(|isrc| {
            play_order.iter().find_map(|svc| {
                if require_active && !p.is_source_active(svc) {
                    return None;
                }
                let (url, sid, _) = p.isrc_cache.cached_service_hit_by_isrc(isrc, svc)?;
                let stream = super::item::playable_uri(svc, "track", &sid)?;
                Some((url, stream))
            })
        })
}

/// The phone's own songs as library hits (they play from the phone: `track_id`).
fn library_tagged(p: &Phone, labels: &[String], limit: u32, include_suggested: bool) -> Vec<SearchHit> {
    let Ok(l) = super::data::load(p) else {
        return Vec::new();
    };
    let want: Vec<String> = labels
        .iter()
        .map(|lb| pm_pubky::smart_rules::norm_tag(lb))
        .collect();
    let shown = labels
        .iter()
        .map(|lb| format!("#{lb}"))
        .collect::<Vec<_>>()
        .join(" ");
    let sugg_on = include_suggested && super::suggested::enabled(&l);
    let play_order = super::visible_play_order(p, super::stored_play_order(p.store.as_ref()));
    let cap = limit as usize;
    let mut user_hits = Vec::new();
    let mut sugg_hits = Vec::new();
    // `merged_songs` puts local files first, then deduplicated external links, preserving duplicate
    // local files as distinct playable `lib-` hits while joining matching URI/MBID/ISRC copies.
    // Keep people's tags ahead of suggested-only matches so suggested local files cannot push
    // a user-tagged link past `limit`.
    for m in super::suggested::merged_songs(p, &l) {
        if user_hits.len() >= cap {
            break;
        }
        let user_matched = want.iter().all(|w| m.user_tags.contains(w));
        let sugg_matched = sugg_on
            && !user_matched
            && sugg_hits.len() < cap
            && want
                .iter()
                .all(|w| m.user_tags.contains(w) || m.suggested_tags.iter().any(|st| st == w));
        if !user_matched && !sugg_matched {
            continue;
        }
        let meta = if m.song.is_none() { m.kept_meta(p) } else { None };
        // Its address is no title: a song that only a suggested tag brings waits until its name is
        // known, one the person tagged stays and says so
        if m.song.is_none() && meta.is_none() && !user_matched {
            continue;
        }
        let keys: Vec<String> = m
            .keys
            .into_iter()
            .filter(|k| k.starts_with("mb:") || k.starts_with("isrc:"))
            .collect();
        let (tagged, suggested) = if user_matched {
            (Some(shown.clone()), None)
        } else {
            (None, Some(shown.clone()))
        };
        let hit = if let Some(s) = m.song {
            SearchHit {
                kind: "song".into(),
                title: s.title.clone(),
                subtitle: (!s.artists.is_empty()).then(|| s.artists.join(", ")),
                image: s
                    .album_id()
                    .filter(|_| s.cover.is_some())
                    .map(|a| format!("/v1/library/albums/{a}/cover")),
                id: format!("lib-{}", s.id),
                track_id: Some(s.id),
                album: s.album.clone(),
                duration_ms: s.duration_ms.filter(|&d| d > 0),
                year: s.year,
                keys,
                tagged,
                suggested,
                ..Default::default()
            }
        } else {
            let (title, subtitle, album, image, duration_ms) = match meta {
                Some(x) => (
                    x.title,
                    x.artist
                        .or_else(|| (!m.artist_names.is_empty()).then(|| m.artist_names.join(", "))),
                    x.album,
                    x.image,
                    x.duration_ms,
                ),
                None => {
                    let untitled = match pm_sources::pages::site_of(&m.primary_uri) {
                        Some(site) => format!("Untitled on {site}"),
                        None => "Untitled".into(),
                    };
                    (
                        untitled,
                        (!m.artist_names.is_empty()).then(|| m.artist_names.join(", ")),
                        None,
                        None,
                        None,
                    )
                }
            };
            let active_hit = std::iter::once(m.primary_uri.as_str())
                .chain(m.entry_uris.iter().map(String::as_str))
                .find_map(|u| {
                    let (svc, kind, id) = super::item::service_item_for_phone_url(p, u)?;
                    (kind == "track" && p.is_source_active(svc))
                        .then(|| {
                            super::item::playable_uri(svc, "track", &id).map(|stream| (u.to_string(), stream))
                        })
                        .flatten()
                })
                .or_else(|| cached_isrc_service_link(p, &keys, &play_order, true));
            let (page_uri, uri) = match active_hit {
                Some((u, stream)) => (u, Some(stream)),
                None => (m.primary_uri, None),
            };
            let site = pm_sources::pages::site_of(&page_uri)
                .filter(|s| s != "MusicBrainz")
                .or_else(|| {
                    m.entry_uris
                        .iter()
                        .find_map(|u| pm_sources::pages::site_of(u).filter(|s| s != "MusicBrainz"))
                })
                .or_else(|| {
                    cached_isrc_service_link(p, &keys, &play_order, false)
                        .and_then(|(u, _)| pm_sources::pages::site_of(&u).filter(|s| s != "MusicBrainz"))
                });
            SearchHit {
                kind: "song".into(),
                title,
                subtitle,
                image,
                id: pm_sources::pages::page_id(&page_uri),
                uri,
                page: Some(page_uri),
                album,
                duration_ms,
                keys,
                site,
                tagged,
                suggested,
                ..Default::default()
            }
        };
        if user_matched {
            user_hits.push(hit);
        } else {
            sugg_hits.push(hit);
        }
    }
    user_hits.extend(sugg_hits.into_iter().take(cap.saturating_sub(user_hits.len())));
    user_hits
}

fn library(p: &Phone, q: &str, limit: u32) -> Vec<SearchHit> {
    p.songs
        .find(q, limit as usize)
        .into_iter()
        .map(|s| {
            let mut keys: Vec<String> = super::song_ids::keys_for_song(p, &s)
                .to_strings()
                .into_iter()
                .filter(|k| k.starts_with("mb:") || k.starts_with("isrc:"))
                .collect();
            keys.sort();
            keys.dedup();
            SearchHit {
                kind: "song".into(),
                title: s.title.clone(),
                subtitle: (!s.artists.is_empty()).then(|| s.artists.join(", ")),
                image: s
                    .album_id()
                    .filter(|_| s.cover.is_some())
                    .map(|a| format!("/v1/library/albums/{a}/cover")),
                id: format!("lib-{}", s.id),
                track_id: Some(s.id),
                album: s.album.clone(),
                duration_ms: s.duration_ms.filter(|&d| d > 0),
                year: s.year,
                keys,
                ..Default::default()
            }
        })
        .collect()
}

async fn answer(
    p: Arc<Phone>,
    source: &'static str,
    q: String,
    labels: Vec<String>,
    include_suggested: bool,
    limit: u32,
) -> SourceAnswer {
    let started = Instant::now();
    if source == "library" {
        super::song_ids::schedule_song_probes(&p, p.songs.list());
        let hits = if !labels.is_empty() {
            library_tagged(&p, &labels, limit, include_suggested)
        } else {
            library(&p, &q, limit)
        };
        return SourceAnswer {
            source: source.into(),
            status: "ok".into(),
            ms: 0,
            error: None,
            hits,
            counts: Vec::new(),
            cached: false,
        };
    }
    let r = tokio::time::timeout(SOURCE_TIMEOUT, one(&p, source, &q, limit)).await;
    let ms = started.elapsed().as_millis() as u64;
    let (status, error, hits) = match r {
        Ok(Ok(hits)) => {
            for h in &hits {
                if h.kind == "track" {
                    let isrc = h
                        .isrc
                        .as_deref()
                        .and_then(pm_pubky::song_identity::validated_isrc);
                    if !h.url.is_empty() && (isrc.is_some() || !h.title.is_empty()) {
                        p.isrc_cache.save_link(
                            &h.url,
                            isrc.as_deref(),
                            None,
                            Some(&super::song_ids::CachedLinkMeta {
                                title: (!h.title.is_empty()).then(|| h.title.clone()),
                                artist: h.creator.clone(),
                                album: None,
                                album_id: None,
                                image: h.image.clone(),
                                duration_ms: h.duration_ms,
                            }),
                        );
                    }
                }
            }
            (
                "ok",
                None,
                hits.iter()
                    .filter_map(|h| {
                        let mut sh = hit_of(h, pm_sources::pages::page_id)?;
                        if let Some(page) = sh.page.as_deref() {
                            if let Some(cached) = p.isrc_cache.entry(page) {
                                if let Some(i) = cached.isrc {
                                    let k = format!("isrc:{i}");
                                    if !sh.keys.contains(&k) {
                                        sh.keys.push(k);
                                    }
                                }
                                if let Some(m) = cached.mbid {
                                    let isrc_opt = sh.keys.iter().find_map(|k| k.strip_prefix("isrc:"));
                                    if !isrc_opt.is_some_and(|i| p.isrc_cache.is_multi_recording(i)) {
                                        let k = format!("mb:{m}");
                                        if !sh.keys.contains(&k) {
                                            sh.keys.push(k);
                                        }
                                    }
                                }
                            }
                        }
                        Some(sh)
                    })
                    .collect(),
            )
        }
        Ok(Err(e)) => ("error", Some(e), Vec::new()),
        Err(_) => ("timeout", Some(format!("{source} took too long")), Vec::new()),
    };
    SourceAnswer {
        source: source.into(),
        status: status.into(),
        ms,
        error,
        hits,
        counts: Vec::new(),
        cached: false,
    }
}

pub(crate) async fn search(State(p): State<Arc<Phone>>, Query(q): Query<Params>) -> Response {
    let scope = q.scope.unwrap_or_else(|| "everywhere".into());
    let term = q.q.trim().to_string();
    if term.len() > QUERY_MAX {
        return err(axum::http::StatusCode::BAD_REQUEST, "q is too long");
    }
    let labels = tag_labels(&term, q.tags.as_deref());
    let include_suggested = q.suggested.unwrap_or(true);
    let sources = if !labels.is_empty() {
        vec!["library"]
    } else if term.is_empty() {
        Vec::new()
    } else {
        sources_for(&p, &scope)
    };
    let limit = q.limit.unwrap_or(20).clamp(1, 50);
    let announced = sources.join(",");
    let (tx, rx) = tokio::sync::mpsc::channel::<String>(4);
    for source in sources {
        let (p, tx, term, labels) = (p.clone(), tx.clone(), term.clone(), labels.clone());
        tokio::spawn(async move {
            let a = answer(p, source, term, labels, include_suggested, limit).await;
            let mut line = serde_json::to_string(&a).unwrap_or_default();
            line.push('\n');
            let _ = tx.send(line).await;
        });
    }
    drop(tx);
    let lines = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv()
            .await
            .map(|l| (Ok::<_, std::convert::Infallible>(l), rx))
    });
    (
        [
            (header::CONTENT_TYPE, "application/x-ndjson".to_string()),
            (header::CACHE_CONTROL, "no-cache".to_string()),
            (header::HeaderName::from_static("x-pm-sources"), announced),
        ],
        Body::from_stream(lines),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::{library_tagged, tag_labels};
    use crate::phone::{data, song_ids, Config, Phone, TidalConf};

    #[test]
    fn tag_words_count_in_any_case() {
        assert_eq!(
            tag_labels("日本語 é Tag:Chill TAG:90s #dub", None),
            ["chill", "90s", "dub"]
        );
        assert!(tag_labels("Tag: tags:x", None).is_empty());
    }

    #[tokio::test]
    async fn library_tagged_keeps_suggested_songs_with_isrc_cache_and_fills_missing_meta() {
        let dir = tempfile::tempdir().unwrap();
        let phone = Phone::open(Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "0.0.0-test".into(),
            pubky: None,
            tidal: TidalConf {
                auth_base: "http://127.0.0.1:9".into(),
                login_base: "http://127.0.0.1:9".into(),
                v1_base: "http://127.0.0.1:9".into(),
                browser: None,
                device: None,
            },
        })
        .unwrap();
        phone
            .store()
            .put(
                pm_sources::tidal::full::STATE_KEY,
                Some(
                    &serde_json::json!({
                        "enabled": true,
                        "session": {
                            "access_token": "tok",
                            "expires_at": pm_sources::now_unix() + 3600,
                            "country": "CH"
                        }
                    })
                    .to_string(),
                ),
            )
            .unwrap();

        // Hint in `NameCache` (no album/duration) + `isrc_cache` (has album + duration)
        let u1 = "https://tidal.com/track/101";
        phone
            .names
            .remember_hint(u1, Some("Hint Title"), Some("Hint Artist".into()), None, None)
            .await;
        phone.isrc_cache.save_link(
            u1,
            Some("GBSIN0000001"),
            None,
            Some(&song_ids::CachedLinkMeta {
                title: Some("Hint Title".into()),
                artist: Some("Hint Artist".into()),
                album: Some("Hint Album".into()),
                album_id: None,
                image: Some("https://example.com/101.jpg".into()),
                duration_ms: Some(185_000),
            }),
        );

        // Suggested-tag-only track with metadata only in `isrc_cache` (no `p.names`, no `track_cache`)
        let u2 = "https://tidal.com/track/102";
        phone.isrc_cache.save_link(
            u2,
            Some("GBREM0000002"),
            None,
            Some(&song_ids::CachedLinkMeta {
                title: Some("Suggested Track".into()),
                artist: Some("Suggested Artist".into()),
                album: Some("Club Remixes".into()),
                album_id: None,
                image: Some("https://example.com/102.jpg".into()),
                duration_ms: Some(210_000),
            }),
        );

        // ISRC key in `p.names` (`https://musicbrainz.org/isrc/...`) matched via `isrc_cache` ISRC on a
        // disconnected-service / Qobuz-backed link
        let u_isrc_named = "https://open.qobuz.com/track/777";
        let isrc_only = "GBISR0000777";
        phone
            .names
            .remember_hint(
                &format!("https://musicbrainz.org/isrc/{isrc_only}"),
                Some("ISRC Named"),
                Some("ISRC Artist".into()),
                None,
                None,
            )
            .await;

        // Canonical MB recording key in `p.names` matched via `isrc_cache` MBID on a YouTube Music track
        let yt = "https://music.youtube.com/watch?v=dQw4w9WgXcQ";
        let mb_rec = "11111111-1111-4111-8111-111111111199";
        phone.names.set_youtube_available(true);
        phone
            .names
            .remember_hint(
                &format!("https://musicbrainz.org/recording/{mb_rec}"),
                Some("MB Named"),
                Some("MB Artist".into()),
                None,
                None,
            )
            .await;

        data::change(&phone, |l| {
            l.tags.insert(
                format!("{u1}\0chill"),
                data::StoredTag {
                    uri: u1.into(),
                    label: "chill".into(),
                    created_at: 1,
                    synced: false,
                    path: None,
                },
            );
            l.suggested_cache.insert(
                u2.into(),
                data::StoredSuggested {
                    uri: u2.into(),
                    kind: "track".into(),
                    mbid: None,
                    isrcs: vec!["GBREM0000002".into()],
                    artist_names: vec!["Suggested Artist".into()],
                    labels: vec!["chill".into()],
                    genres: Vec::new(),
                    credits: Vec::new(),
                    status: "ok".into(),
                    fetched_at: pm_sources::now_unix(),
                    next_retry_at: 0,
                },
            );
            l.tags.insert(
                format!("{yt}\0chill"),
                data::StoredTag {
                    uri: yt.into(),
                    label: "chill".into(),
                    created_at: 2,
                    synced: false,
                    path: None,
                },
            );
            l.tags.insert(
                format!("{u_isrc_named}\0chill"),
                data::StoredTag {
                    uri: u_isrc_named.into(),
                    label: "chill".into(),
                    created_at: 3,
                    synced: false,
                    path: None,
                },
            );
        })
        .unwrap();
        phone.isrc_cache.save_link(yt, None, Some(mb_rec), None);
        phone
            .isrc_cache
            .save_link(u_isrc_named, Some(isrc_only), None, None);

        let hits = library_tagged(&phone, &["chill".into()], 20, true);
        let h_isrc = hits
            .iter()
            .find(|h| h.page.as_deref() == Some(u_isrc_named))
            .expect("ISRC-named hit");
        assert_eq!(h_isrc.title, "ISRC Named");
        assert_eq!(h_isrc.subtitle.as_deref(), Some("ISRC Artist"));
        assert_eq!(h_isrc.site.as_deref(), Some("Qobuz"));
        let h1 = hits
            .iter()
            .find(|h| h.id == "tidal-101")
            .expect("user-tagged 101");
        assert_eq!(h1.title, "Hint Title");
        assert_eq!(h1.subtitle.as_deref(), Some("Hint Artist"));
        assert_eq!(h1.album.as_deref(), Some("Hint Album"));
        assert_eq!(h1.image.as_deref(), Some("https://example.com/101.jpg"));
        assert_eq!(h1.duration_ms, Some(185_000));
        assert_eq!(h1.uri.as_deref(), Some("tidal:track:101"));
        assert_eq!(h1.site.as_deref(), Some("TIDAL"));
        assert_eq!(h1.tagged.as_deref(), Some("#chill"));

        let h2 = hits
            .iter()
            .find(|h| h.id == "tidal-102")
            .expect("suggested-only 102");
        assert_eq!(h2.title, "Suggested Track");
        assert_eq!(h2.subtitle.as_deref(), Some("Suggested Artist"));
        assert_eq!(h2.album.as_deref(), Some("Club Remixes"));
        assert_eq!(h2.duration_ms, Some(210_000));
        assert_eq!(h2.uri.as_deref(), Some("tidal:track:102"));
        assert_eq!(h2.site.as_deref(), Some("TIDAL"));
        assert_eq!(h2.suggested.as_deref(), Some("#chill"));

        let h_yt = hits
            .iter()
            .find(|h| h.page.as_deref() == Some(yt))
            .expect("youtube hit");
        assert_eq!(h_yt.title, "MB Named");
        assert_eq!(h_yt.subtitle.as_deref(), Some("MB Artist"));
        assert_eq!(h_yt.site.as_deref(), Some("YouTube"));
        assert!(
            h_yt.uri.is_none(),
            "YouTube disabled without backend keeps uri None"
        );

        phone.close();
    }
}
