//! `GET /v1/search?q=&in=`: the node's search answer from the phone's sources, one NDJSON line per
//! source as it answers (`pm_sources::search::SourceAnswer`), with `x-pm-sources` naming the ones
//! that will.

use super::{qobuz, tidal, Phone};
use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::header;
use axum::response::{IntoResponse, Response};
use pm_sources::search::{hit_of, SearchHit, SourceAnswer};
use pm_sources::types::SourceHit;
use serde::Deserialize;
use std::collections::HashSet;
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
        } else if let Some(r) = w.strip_prefix("tag:") {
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
pub(crate) fn sources_for(p: &Phone, scope: &str) -> Vec<&'static str> {
    let songs = !p.songs.list().is_empty();
    [
        ("library", songs),
        ("tidal", tidal::streams(p)),
        ("qobuz", qobuz::streams(p)),
    ]
    .into_iter()
    .filter(|(id, on)| *on && (scope == "everywhere" || scope == *id))
    .map(|(id, _)| id)
    .collect()
}

async fn one(p: &Arc<Phone>, source: &str, q: &str, limit: u32) -> Result<Vec<SourceHit>, String> {
    match source {
        "tidal" => {
            let sess = tidal::session(p).await.map_err(|e| e.message)?;
            pm_sources::tidal::catalog::search(&p.http, &p.tidal.v1_base, &sess, q, limit)
                .await
                .map_err(|e| e.message)
        }
        "qobuz" => {
            let (app, sess) = qobuz::ready(p).map_err(|e| e.message)?;
            pm_sources::qobuz::search(&p.http, &app, &sess.token, q, limit)
                .await
                .map_err(|e| qobuz::failed(p, e).message)
        }
        _ => Err("not on this phone".into()),
    }
}

/// One source's line.
/// The phone's own songs as library hits (they play from the phone: `track_id`).
fn library_tagged(p: &Phone, labels: &[String], limit: u32, include_suggested: bool) -> Vec<SearchHit> {
    let Ok(l) = super::data::load(p) else {
        return Vec::new();
    };
    let shown = labels
        .iter()
        .map(|lb| format!("#{lb}"))
        .collect::<Vec<_>>()
        .join(" ");
    let mut by_uri: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
    for t in l.tags.values().filter(|t| labels.contains(&t.label)) {
        by_uri.entry(t.uri.clone()).or_default().push(t.label.clone());
    }
    let songs = p.songs.list();
    let mut out = Vec::new();
    let mut seen_uris = std::collections::HashSet::new();
    for (uri, got) in by_uri {
        if !labels.iter().all(|lb| got.contains(lb)) {
            continue;
        }
        seen_uris.insert(uri.clone());
        if let Some(s) = songs
            .iter()
            .find(|s| s.canonical.as_deref() == Some(uri.as_str()))
        {
            out.push(SearchHit {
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
                duration_ms: s.duration_ms,
                year: s.year,
                tagged: Some(shown.clone()),
                ..Default::default()
            });
        } else {
            out.push(SearchHit {
                kind: "song".into(),
                title: uri.clone(),
                id: pm_sources::pages::page_id(&uri),
                page: Some(uri),
                tagged: Some(shown.clone()),
                ..Default::default()
            });
        }
        if out.len() >= limit as usize {
            return out;
        }
    }

    if include_suggested && super::suggested::enabled(&l) {
        let mut seen_keys: HashSet<String> = HashSet::new();
        for hit in &out {
            seen_keys.extend(hit.keys.iter().cloned());
        }
        for u in &seen_uris {
            seen_keys.extend(super::suggested::song_keys(&l, u));
        }
        // Match local phone songs FIRST so untagged local tracks keep their playable `lib-` hit
        // ahead of cached service/ISRC URIs that share the same MBID, ISRC, or address.
        for s in &songs {
            if out.len() >= limit as usize {
                break;
            }
            let Some(u) = s.canonical.as_deref() else {
                continue;
            };
            if seen_uris.contains(u) {
                continue;
            }
            let song_k = super::suggested::song_keys(&l, u);
            if song_k.iter().any(|k| seen_keys.contains(k)) {
                continue;
            }
            let artist_refs: Vec<&str> = s.artists.iter().map(String::as_str).collect();
            let stags = super::suggested::tags_for_sources_excluding(&l, &[("song", u)], &artist_refs);
            if !labels.iter().all(|lb| stags.iter().any(|t| t.label == *lb)) {
                continue;
            }
            seen_uris.insert(u.to_string());
            let keys: Vec<String> = song_k
                .iter()
                .filter(|k| k.starts_with("mb:") || k.starts_with("isrc:"))
                .cloned()
                .collect();
            seen_keys.extend(song_k);
            out.push(SearchHit {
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
                duration_ms: s.duration_ms,
                year: s.year,
                keys,
                suggested: Some(shown.clone()),
                ..Default::default()
            });
        }

        let mut entries: Vec<(&String, &super::data::StoredSuggested)> = l
            .suggested_cache
            .iter()
            .filter(|(_, row)| row.status == "ok" && row.kind == "track")
            .collect();
        entries.sort_by(|a, b| a.0.cmp(b.0));

        for (uri, row) in entries {
            if out.len() >= limit as usize {
                break;
            }
            if !seen_uris.insert(uri.clone()) {
                continue;
            }
            let song_k = super::suggested::song_keys(&l, uri);
            if song_k.iter().any(|k| seen_keys.contains(k)) {
                continue;
            }
            let artist_refs: Vec<&str> = row.artist_names.iter().map(String::as_str).collect();
            let stags =
                super::suggested::tags_for_sources_excluding(&l, &[("song", uri.as_str())], &artist_refs);
            if !labels.iter().all(|lb| stags.iter().any(|t| t.label == *lb)) {
                continue;
            }
            let keys: Vec<String> = song_k
                .iter()
                .filter(|k| k.starts_with("mb:") || k.starts_with("isrc:"))
                .cloned()
                .collect();
            seen_keys.extend(song_k);
            out.push(SearchHit {
                kind: "song".into(),
                title: uri.clone(),
                id: pm_sources::pages::page_id(uri),
                page: Some(uri.clone()),
                keys,
                suggested: Some(shown.clone()),
                ..Default::default()
            });
        }
    }
    out
}

fn library(p: &Phone, q: &str, limit: u32) -> Vec<SearchHit> {
    p.songs
        .find(q, limit as usize)
        .into_iter()
        .map(|s| SearchHit {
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
            ..Default::default()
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
        Ok(Ok(hits)) => (
            "ok",
            None,
            hits.iter()
                .filter_map(|h| hit_of(h, pm_sources::pages::page_id))
                .collect(),
        ),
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
