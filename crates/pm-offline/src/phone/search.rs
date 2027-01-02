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

fn hit_of_merged_song(
    p: &Phone,
    l: &super::data::Local,
    m: super::suggested::MergedPhoneSong,
    shown: &str,
    user_matched: bool,
    play_order: &[String],
    active: super::ActiveSources,
) -> Option<SearchHit> {
    let resolved = m.song.is_none().then(|| {
        super::song_ids::resolve_song_cached(
            p,
            super::song_ids::LocalSnapshot::Ready(l),
            &m.identity(),
            play_order,
            active,
        )
    });
    // Its address is no title: a song that only a suggested tag brings waits until its name is
    // known, one the person tagged stays and says so.
    if m.song.is_none() && resolved.as_ref().is_none_or(|r| r.meta.title.is_none()) && !user_matched {
        return None;
    }
    let keys: Vec<String> = m
        .keys
        .into_iter()
        .filter(|k| k.starts_with("mb:") || k.starts_with("isrc:"))
        .collect();
    let (tagged, suggested) = if user_matched {
        (Some(shown.to_string()), None)
    } else {
        (None, Some(shown.to_string()))
    };
    Some(if let Some(s) = m.song {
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
        let res = resolved.expect("checked m.song.is_none()");
        let win = res.winner();
        let uri = win.and_then(|w| w.stream_uri.clone());
        let page_uri = win.and_then(|w| w.url.clone()).unwrap_or(m.primary_uri);
        let site = win.map(|w| w.label.clone()).or(res.fallback_site);
        let title = res
            .meta
            .title
            .unwrap_or_else(|| match pm_sources::pages::site_of(&page_uri) {
                Some(site) => format!("Untitled on {site}"),
                None => "Untitled".into(),
            });
        SearchHit {
            kind: "song".into(),
            title,
            subtitle: res.meta.artist,
            image: res.meta.image,
            id: pm_sources::pages::page_id(&page_uri),
            uri,
            page: Some(page_uri),
            album: res.meta.album,
            duration_ms: res.meta.duration_ms,
            keys,
            site,
            tagged,
            suggested,
            ..Default::default()
        }
    })
}

/// One source's line.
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
    let active = p.active_sources();
    let cap = limit as usize;

    let mut tag_times: std::collections::HashMap<(String, String), i64> = std::collections::HashMap::new();
    for t in l.tags.values() {
        let lbl = pm_pubky::smart_rules::norm_tag(&t.label);
        if !want.contains(&lbl) {
            continue;
        }
        let key_uri = pm_model::ids::parse_pinakes_uri(&t.uri).unwrap_or_else(|| t.uri.trim().to_string());
        tag_times
            .entry((key_uri, lbl))
            .and_modify(|at| *at = (*at).max(t.created_at))
            .or_insert(t.created_at);
    }

    let mut user_cands = Vec::new();
    let mut sugg_cands = Vec::new();
    // `merged_songs` puts local files first, then deduplicated external links, preserving duplicate
    // local files as distinct playable `lib-` hits while joining matching URI/MBID/ISRC copies.
    // Keep people's tags ahead of suggested-only matches and order user-tagged songs by latest
    // matching tag timestamp so newly tagged local or streaming songs are never cut off at `limit`.
    for (orig_idx, m) in super::suggested::merged_songs(p, &l).into_iter().enumerate() {
        if want.iter().all(|w| m.user_tags.contains(w)) {
            let song_track_uri = m.song.as_ref().map(|s| format!("track:{}", s.id));
            let tagged_at = want
                .iter()
                .filter_map(|w| {
                    std::iter::once(m.primary_uri.as_str())
                        .chain(m.entry_uris.iter().map(String::as_str))
                        .chain(song_track_uri.as_deref())
                        .filter_map(|u| tag_times.get(&(u.to_string(), w.clone())).copied())
                        .max()
                })
                .max()
                .unwrap_or(0);
            user_cands.push((tagged_at, orig_idx, m));
        } else if sugg_on
            && want
                .iter()
                .all(|w| m.user_tags.contains(w) || m.suggested_tags.iter().any(|st| st == w))
        {
            sugg_cands.push(m);
        }
    }

    user_cands.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    user_cands.truncate(cap);

    let mut hits: Vec<SearchHit> = user_cands
        .into_iter()
        .filter_map(|(_, _, m)| hit_of_merged_song(p, &l, m, &shown, true, &play_order, active))
        .collect();
    if hits.len() < cap {
        for m in sugg_cands {
            if hits.len() >= cap {
                break;
            }
            if let Some(hit) = hit_of_merged_song(p, &l, m, &shown, false, &play_order, active) {
                hits.push(hit);
            }
        }
    }
    hits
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
            let local_res = (!hits.is_empty()).then(|| super::data::load(&p));
            let local_snap = local_res
                .as_ref()
                .map(super::song_ids::LocalSnapshot::from_result)
                .unwrap_or(super::song_ids::LocalSnapshot::Unreadable);
            (
                "ok",
                None,
                hits.iter()
                    .filter_map(|h| {
                        let mut sh = hit_of(h, pm_sources::pages::page_id)?;
                        if let Some(page) = sh.page.as_deref() {
                            let keys = super::song_ids::keys_for_uri(&p, local_snap, page, None);
                            for k in keys
                                .to_strings()
                                .into_iter()
                                .filter(|k| k.starts_with("isrc:") || k.starts_with("mb:"))
                            {
                                if !sh.keys.contains(&k) {
                                    sh.keys.push(k);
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
    use crate::phone::{data, songs, Config, Phone, TidalConf};
    use pm_pubky::tags_util::make_tag_url;

    fn test_phone(dir: &std::path::Path) -> std::sync::Arc<Phone> {
        Phone::new(Config {
            dir: dir.join("data"),
            cache: dir.join("cache"),
            version: "0".into(),
            pubky: None,
            tidal: TidalConf {
                auth_base: "http://127.0.0.1:9".into(),
                login_base: "http://127.0.0.1:9".into(),
                v1_base: "http://127.0.0.1:9".into(),
                browser: None,
                device: None,
            },
        })
        .unwrap()
    }

    #[test]
    fn tag_words_count_in_any_case() {
        assert_eq!(
            tag_labels("日本語 é Tag:Chill TAG:90s #dub", None),
            ["chill", "90s", "dub"]
        );
        assert!(tag_labels("Tag: tags:x", None).is_empty());
    }

    #[test]
    fn phone_library_tag_search_sorts_by_tagged_time_and_includes_newer_hits() {
        let dir = tempfile::tempdir().unwrap();
        let music_dir = dir.path().join("data/music");
        std::fs::create_dir_all(&music_dir).unwrap();
        let mut local_songs = Vec::new();
        let mut uris = Vec::new();
        for i in 1..=22_u32 {
            let mbid = format!("00000000-0000-4000-8000-{i:012}");
            let canon = format!("https://musicbrainz.org/recording/{mbid}");
            uris.push(canon.clone());
            local_songs.push(songs::Song {
                id: i as i64,
                file: format!("{i:04}.flac"),
                title: format!("Local Track {i:02}"),
                artists: vec!["Act".into()],
                album: Some("LP".into()),
                album_artist: None,
                year: Some(2024),
                track_no: Some(i),
                disc_no: Some(1),
                duration_ms: Some(180_000),
                container: "flac".into(),
                format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                bytes: 1000,
                cover: None,
                canonical: Some(canon),
            });
        }
        std::fs::write(
            music_dir.join("songs.json"),
            serde_json::to_vec(&local_songs).unwrap(),
        )
        .unwrap();
        let p = test_phone(dir.path());

        let tidal_url = "https://tidal.com/track/999";
        p.isrc_cache.save_link(
            tidal_url,
            None,
            None,
            Some(&crate::phone::song_ids::CachedLinkMeta {
                title: Some("Newest Stream Song".into()),
                artist: Some("Stream Act".into()),
                album: None,
                album_id: None,
                image: None,
                duration_ms: Some(200_000),
            }),
        );

        data::change(&p, |l| {
            for (idx, u) in uris.iter().enumerate() {
                let (tag, id) = make_tag_url(u, "chill").unwrap();
                let created_at = (idx as i64 + 1) * 100;
                l.tags.insert(
                    id,
                    data::StoredTag {
                        uri: tag.uri,
                        label: tag.label,
                        created_at,
                        synced: false,
                        path: None,
                    },
                );
            }
            let (tag, id) = make_tag_url(tidal_url, "chill").unwrap();
            l.tags.insert(
                id,
                data::StoredTag {
                    uri: tag.uri,
                    label: tag.label,
                    created_at: 99_999,
                    synced: false,
                    path: None,
                },
            );
        })
        .unwrap();

        let hits = library_tagged(&p, &["chill".into()], 20, true);
        assert_eq!(hits.len(), 20);
        assert_eq!(
            hits[0].title, "Newest Stream Song",
            "newest tagged streaming song must sort first instead of being dropped past cap: {hits:#?}"
        );
        assert_eq!(
            hits[1].title, "Local Track 22",
            "newest tagged local song (#22) must appear second, ahead of older #01..#20"
        );
        assert!(
            hits.iter()
                .all(|h| h.title != "Local Track 01" && h.title != "Local Track 02"),
            "oldest two tagged songs should fall outside limit 20"
        );
    }
}
