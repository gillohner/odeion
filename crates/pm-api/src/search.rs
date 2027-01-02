//! One search, scoped, that never feels stuck (owner, 2026-10-21;
//! STEWARD-UX-HOME.md "Search").
//!
//! `GET /v1/search?q=&in=` asks every source of the scope in parallel and
//! streams one NDJSON line per source as soon as it answers: the library
//! first (local, instant), then Pubky (Pinakes) and each connected service.
//! A source that fails or passes its time limit sends a line saying so; the
//! others are not held back. Every hit has the same shape, so the UI renders
//! them with one row and one tile, and the same song from several sources is
//! one row (Pinakes group, ISRC or UPC). Answers are cached five minutes per
//! query and source.

use crate::state::NodeState;
use crate::streaming::{services, StreamingService};
use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::header;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

// The wire shapes are shared with the phone (pm-sources)
pub use pm_sources::search::{SearchHit, SourceAnswer};

/// How long one source may take before it is reported as not answering.
pub const SOURCE_TIMEOUT: Duration = Duration::from_secs(8);
const CACHE_TTL: Duration = Duration::from_secs(300);

#[derive(Debug, Clone, Deserialize)]
pub struct SearchParams {
    #[serde(default)]
    pub q: String,
    /// `everywhere` (default), `library`, `pubky`, or a service id.
    #[serde(default, rename = "in")]
    pub scope: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
    /// Tag labels, comma-separated: the same as `#label` words in `q` (several: all of them).
    #[serde(default)]
    pub tags: Option<String>,
    /// Include Pinakes suggested tags (`true` by default; `false` leaves them out).
    #[serde(default)]
    pub suggested: Option<bool>,
}

/// `q` with the `tags` parameter folded in as `#label` words, so one grammar serves both.
pub(crate) fn query_with_tags(p: &SearchParams) -> String {
    let mut q = p.q.trim().to_string();
    for label in p.tags.iter().flat_map(|t| t.split(',')).flat_map(tag_labels) {
        q.push_str(" #");
        q.push_str(&label);
    }
    q.trim().to_string()
}

/// The sources a scope asks.
pub fn sources_for(s: &NodeState, scope: &str) -> Vec<String> {
    let svcs: Vec<String> = services()
        .iter()
        .filter(|x| s.source_enabled(x.id()) && x.unified(s))
        .map(|x| x.id().to_string())
        .collect();
    // People and posts come from Nexus, which the node reaches through its discovery setup
    let social: Vec<String> = if s.discovery().is_some() {
        vec!["people".to_string(), "posts".to_string()]
    } else {
        Vec::new()
    };
    match scope {
        "" | "everywhere" => {
            let mut v = vec!["library".to_string(), "pubky".to_string()];
            v.extend(social);
            v.extend(svcs);
            v
        }
        "pubky" => {
            let mut v = vec!["pubky".to_string()];
            v.extend(social);
            v
        }
        "library" => vec![scope.to_string()],
        other if services().iter().any(|x| x.id() == other) && s.source_enabled(other) => {
            vec![other.to_string()]
        }
        _ => vec!["library".to_string()],
    }
}

/// Answers by (query, source), with when they were fetched.
/// Each node's answers, by query and source (on `NodeState`: one node's change never empties
/// another's, as two nodes in one process, or tests running side by side, would otherwise).
pub(crate) type AnswerCache = Mutex<HashMap<(String, String), (Instant, SourceAnswer)>>;

/// Drop this node's cached answers (a source was switched on or off).
pub(crate) fn forget_answers(s: &NodeState) {
    s.search_answers.lock().expect("search cache").clear();
}

/// Drop this node's cached library answers (the owner's and each listener's): a playlist was
/// written or imported, a song edited, taken out or matched, or a scan ended
/// (`NodeState::notify_library`, `end_scan`), so a library hit's count ("3 songs · your
/// playlist") or title may be old, or new songs missing. Other sources keep theirs. A library
/// answer being made right now isn't kept either (the epoch, bumped under the cache's lock, see
/// [`keep_answer`]).
pub(crate) fn forget_library_answers(s: &NodeState) {
    let mut cache = s.search_answers.lock().expect("search cache");
    s.search_library_epoch.fetch_add(1, Ordering::SeqCst);
    cache.retain(|(_, src), _| !is_library(src));
}

/// The library source's answers: the owner's ("library") and a listener's ("library|<who>").
fn is_library(src: &str) -> bool {
    src == "library" || src.starts_with("library|")
}

/// Keep a fresh answer for [`CACHE_TTL`], unless it is the library's and its cached answers were
/// dropped since `epoch` (read before the answer was made): a playlist written meanwhile could
/// make it old for 5 minutes.
fn keep_answer(s: &NodeState, key: (String, String), a: SourceAnswer, epoch: u64) {
    let mut cache = s.search_answers.lock().expect("search cache");
    if is_library(&key.1) && s.search_library_epoch.load(Ordering::SeqCst) != epoch {
        return;
    }
    make_room(&mut cache, CACHE_MAX, CACHE_TTL);
    cache.insert(key, (Instant::now(), a));
}

/// How many answers are kept at most. Search as you type asks once per keystroke and source and
/// an answer holds up to 50 hits; answers past [`CACHE_TTL`] were passed over when read but never
/// dropped, so the cache grew for as long as the node ran.
const CACHE_MAX: usize = 512;

/// The longest search text taken (a pasted link with its parameters fits).
const QUERY_MAX: usize = 2000;

/// What filtering an answer for someone other than the owner needs: the library's folders, the
/// node's own addresses, and the node (for the sign-ins it knows).
pub(crate) type Hide = (Vec<String>, Vec<String>, Arc<NodeState>);

/// One answer as one NDJSON line; with `hide`, filtered as a person's JSON answers are
/// (`accounts::hide_for_listener`).
pub(crate) fn ndjson_line(a: &SourceAnswer, hide: Option<&Hide>) -> Vec<u8> {
    let mut line = match hide {
        Some((roots, origins, s)) => {
            let mut v = serde_json::to_value(a).unwrap_or_default();
            let known = crate::accounts::KnownTokens::lazy(s);
            crate::accounts::hide_for_listener(&mut v, roots, origins, &|t| known.has(t));
            serde_json::to_vec(&v).unwrap_or_default()
        }
        None => serde_json::to_vec(a).unwrap_or_default(),
    };
    line.push(b'\n');
    line
}

/// Before an answer is added to a full cache: the ones past `ttl` go, and when it is still full
/// of fresh ones, the older half.
fn make_room<K: Eq + std::hash::Hash, V>(cache: &mut HashMap<K, (Instant, V)>, max: usize, ttl: Duration) {
    if cache.len() < max {
        return;
    }
    cache.retain(|_, (at, _)| at.elapsed() < ttl);
    if cache.len() < max {
        return;
    }
    let mut ages: Vec<Instant> = cache.values().map(|(at, _)| *at).collect();
    ages.sort_unstable();
    let cut = ages[ages.len() / 2];
    cache.retain(|_, (at, _)| *at > cut);
}

/// Drops one person's cached answers (`Who::tag`): they were removed.
pub(crate) fn forget_answers_of(s: &NodeState, tag: &str) {
    let suffix = format!("|{tag}");
    s.search_answers
        .lock()
        .expect("search cache")
        .retain(|(_, src), _| !src.ends_with(&suffix));
}

/// `GET /v1/search?q=&in=`: NDJSON, one line per source as it answers.
pub(crate) async fn search(
    State(s): State<Arc<NodeState>>,
    axum::Extension(c): axum::Extension<crate::accounts::Caller>,
    Query(p): Query<SearchParams>,
) -> Response {
    // (an app password searches as the people you add do: the library, not the owner's own)
    let owner = c.role == crate::accounts::Role::Owner;
    // Anyone but the owner reads each answer as their JSON answers are filtered (`auth` leaves
    // this stream alone, as it is not JSON): file names, not folders, no node sign-in in a link
    let hide = (!owner).then(|| (crate::accounts::library_roots(&s), s.node_origins(), s.clone()));
    let q = query_with_tags(&p);
    if q.chars().count() > QUERY_MAX {
        return crate::ApiError::bad_request("the search text is too long").into_response();
    }
    let scope = p.scope.clone().unwrap_or_default();
    let limit = p.limit.unwrap_or(20).clamp(1, 50);
    let include_suggested = p.suggested.unwrap_or(true);
    let sources = if q.is_empty() {
        Vec::new()
    } else if !hash_tags(&q).is_empty() {
        // `#tag`: tags only, yours and everyone's (posts carrying the tag too, unless the scope is
        // the library)
        let mut v = vec!["library".to_string(), "pubky".to_string()];
        if s.discovery().is_some() && matches!(scope.as_str(), "" | "everywhere" | "pubky") {
            v.push("posts".to_string());
        }
        v
    } else {
        sources_for(&s, &scope)
    };
    let announced = sources.join(",");
    let (tx, rx) = tokio::sync::mpsc::channel::<SourceAnswer>(sources.len().max(1));
    for src in sources {
        let (s, q, tx) = (s.clone(), q.clone(), tx.clone());
        crate::accounts::spawn_asking(async move {
            // Each person's answers apart: their own sign-ins (and, for a listener, no owner's
            // playlists) make them differ
            let who = crate::accounts::asking();
            // One answer per term whatever its case; a pasted link keeps its case (ids in paths
            // differ by it)
            let base_src = if !include_suggested && src == "library" {
                format!("{src}|nosug")
            } else {
                src.clone()
            };
            let key = (
                if matches!(identifier(&q), Some(Ident::Link(_))) {
                    q.clone()
                } else {
                    q.to_lowercase()
                },
                if owner {
                    base_src
                } else {
                    format!("{base_src}|{}", who.tag())
                },
            );
            let epoch = s.search_library_epoch.load(Ordering::SeqCst);
            let hit = s
                .search_answers
                .lock()
                .expect("search cache")
                .get(&key)
                .filter(|(at, _)| at.elapsed() < CACHE_TTL)
                .map(|(_, a)| a.clone());
            let answer = match hit {
                Some(mut a) => {
                    a.cached = true;
                    a
                }
                None => {
                    let started = Instant::now();
                    let res = tokio::time::timeout(
                        SOURCE_TIMEOUT,
                        one_source(&s, &src, &q, limit, owner, include_suggested),
                    )
                    .await;
                    let ms = started.elapsed().as_millis() as u64;
                    let a = match res {
                        Ok(Ok((hits, counts))) => SourceAnswer {
                            source: src.clone(),
                            status: "ok".into(),
                            ms,
                            hits,
                            counts,
                            ..Default::default()
                        },
                        Ok(Err(e)) => SourceAnswer {
                            source: src.clone(),
                            status: "error".into(),
                            ms,
                            error: Some(e),
                            ..Default::default()
                        },
                        Err(_) => SourceAnswer {
                            source: src.clone(),
                            status: "timeout".into(),
                            ms,
                            error: Some(format!("no answer within {} s", SOURCE_TIMEOUT.as_secs())),
                            ..Default::default()
                        },
                    };
                    if a.status == "ok" {
                        keep_answer(&s, key, a.clone(), epoch);
                    }
                    a
                }
            };
            let _ = tx.send(answer).await;
        });
    }
    drop(tx);
    let stream = futures_util::stream::unfold((rx, hide), |(mut rx, hide)| async move {
        let a = rx.recv().await?;
        let line = ndjson_line(&a, hide.as_ref());
        Some((Ok::<_, std::io::Error>(bytes::Bytes::from(line)), (rx, hide)))
    });
    (
        [
            (header::CONTENT_TYPE, "application/x-ndjson".to_string()),
            (header::CACHE_CONTROL, "no-cache".to_string()),
            // Which sources will answer, so the UI can show them pending at once.
            (header::HeaderName::from_static("x-pm-sources"), announced),
        ],
        Body::from_stream(stream),
    )
        .into_response()
}

type Found = (Vec<SearchHit>, Vec<(String, i64)>);

async fn one_source(
    s: &Arc<NodeState>,
    src: &str,
    q: &str,
    limit: u32,
    owner: bool,
    include_suggested: bool,
) -> Result<Found, String> {
    match src {
        "library" => {
            let st = s.clone();
            let q = q.to_string();
            let personal_tags = if !hash_tags(&q).is_empty() {
                match crate::accounts::asking() {
                    crate::accounts::Who::Listener(k) | crate::accounts::Who::ListenerOnNode(k) => {
                        let tags = crate::personal_tags::all_tags(&st, &k)
                            .await
                            .map_err(|e| e.message)?;
                        Some(tags.into_iter().map(|t| (t.uri, t.label, t.created_at)).collect())
                    }
                    crate::accounts::Who::Nobody => Some(Vec::new()),
                    crate::accounts::Who::Owner => None,
                }
            } else {
                None
            };
            let hits = tokio::task::spawn_blocking(move || {
                let mut hits = library(&st, &q, limit, owner, include_suggested, personal_tags)?;
                crate::song_identity::add_song_keys(&st.library.lock().expect("library poisoned"), &mut hits);
                Ok::<_, pm_library::LibraryError>(hits)
            })
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
            Ok((hits, Vec::new()))
        }
        "pubky" => pubky(s, q, limit, owner).await,
        "people" => people(s, q, limit).await,
        "posts" => posts(s, q, limit).await,
        other => {
            let svc = services()
                .into_iter()
                .find(|x| x.id() == other)
                .ok_or_else(|| format!("no source {other}"))?;
            service(s, svc.as_ref(), q, limit).await
        }
    }
}

/// A library song as a search row.
pub(crate) fn song_hit(t: &pm_model::Track) -> Option<SearchHit> {
    let tid = t.id?;
    let mut keys = Vec::new();
    if let Some(i) = &t.isrc {
        keys.push(format!("isrc:{i}"));
    }
    if let Some(m) = t.recording() {
        keys.push(format!("mb:{m}"));
    }
    Some(SearchHit {
        kind: "song".into(),
        title: t.title.clone(),
        subtitle: Some(
            t.artists
                .iter()
                .map(|a| a.name.as_str())
                .collect::<Vec<_>>()
                .join(", "),
        )
        .filter(|x| !x.is_empty()),
        image: t
            .album
            .as_ref()
            .and_then(|a| a.id)
            .map(|i| format!("/v1/library/albums/{i}/cover")),
        id: crate::item::track_page_id(t),
        track_id: Some(tid.0),
        artist_id: t.artists.first().and_then(|a| a.id).map(|i| format!("lib-{i}")),
        album: t.album.as_ref().map(|a| a.title.clone()),
        album_id: t.album.as_ref().and_then(|a| a.id).map(|i| format!("lib-{i}")),
        duration_ms: t.duration_ms,
        keys,
        format: Some(file_format(&t.file)),
        quality: Some(file_quality(&t.file).into()),
        ..Default::default()
    })
}

/// A library artist as a result.
pub(crate) fn artist_hit(a: &pm_library::ArtistSummary) -> SearchHit {
    SearchHit {
        kind: "artist".into(),
        title: a.name.clone(),
        subtitle: Some(format!("{} · your library", crate::plural(a.albums, "album"))),
        id: format!("lib-{}", a.id),
        keys: a.mbid.map(|m| vec![format!("mb:{m}")]).unwrap_or_default(),
        ..Default::default()
    }
}

/// A library album as a result.
pub(crate) fn album_hit(a: &pm_model::Album) -> Option<SearchHit> {
    let id = a.id?;
    Some(SearchHit {
        kind: "album".into(),
        title: a.title.clone(),
        subtitle: a.album_artist.clone(),
        image: Some(format!("/v1/library/albums/{id}/cover")),
        id: format!("lib-{id}"),
        year: a.year,
        keys: a
            .upc
            .as_ref()
            .map(|u| vec![format!("upc:{u}")])
            .unwrap_or_default(),
        ..Default::default()
    })
}

/// A file's format in words: `FLAC 16/44.1`, `MP3 320 kbps` (no bitrate known: `MP3`), `DSD64`.
pub(crate) fn file_format(f: &pm_model::AudioFile) -> String {
    let fm = &f.format;
    if matches!(fm.kind, pm_model::SampleKind::Dsd) {
        return format!("DSD{}", (fm.rate_hz / 44_100).max(1));
    }
    let codec = f.container.to_uppercase();
    if file_quality(f) == "lossy" {
        return codec;
    }
    let k = fm.rate_hz as f64 / 1000.0;
    let rate = format!("{:.1}", k).trim_end_matches(".0").to_string();
    format!("{codec} {}/{rate}", fm.bits)
}

/// `hi_res`, `lossless` or `lossy`, from the container and the sample format.
pub(crate) fn file_quality(f: &pm_model::AudioFile) -> &'static str {
    let fm = &f.format;
    let lossy = pm_library::tags::is_lossy_container(&f.container.to_lowercase());
    if lossy {
        "lossy"
    } else if matches!(fm.kind, pm_model::SampleKind::Dsd) || fm.bits > 16 || fm.rate_hz > 48_000 {
        "hi_res"
    } else {
        "lossless"
    }
}

/// `#chill #90s` in the library: what you tagged with all of them (your tags table, offline),
/// followed by songs carrying matching Pinakes suggested tags (when `include_suggested` is true).
fn library_tagged(
    lib: &pm_library::Library,
    labels: &[String],
    limit: u32,
    owner: bool,
    include_suggested: bool,
    personal_tags: Option<Vec<(String, String, i64)>>,
) -> pm_library::Result<Vec<SearchHit>> {
    struct TrackCand {
        at: i64,
        got: Vec<String>,
        track: pm_model::Track,
        hit: SearchHit,
        extra_pages: Vec<String>,
    }
    enum TaggedCand {
        Track(Box<TrackCand>),
        Album(Box<SearchHit>),
    }

    let mut by_uri: HashMap<String, (Vec<String>, i64)> = HashMap::new();
    // (the owner's tags on songs not matched yet wait on the node; a listener has none)
    let owners_tags = personal_tags.is_none();
    let tag_rows = match personal_tags {
        Some(rows) => rows,
        None => lib
            .list_tags(None)?
            .into_iter()
            .map(|t| (t.uri, t.label, t.created_at))
            .collect(),
    };
    for (uri, label, created_at) in tag_rows {
        let lbl = label.trim().to_lowercase();
        if !labels.contains(&lbl) {
            continue;
        }
        let e = by_uri.entry(uri).or_default();
        if !e.0.contains(&lbl) {
            e.0.push(lbl);
        }
        e.1 = e.1.max(created_at);
    }
    let shown = labels
        .iter()
        .map(|l| format!("#{l}"))
        .collect::<Vec<_>>()
        .join(" ");
    let mut album_cands: HashMap<i64, (i64, SearchHit)> = HashMap::new();
    let mut track_cands: HashMap<i64, TrackCand> = HashMap::new();
    for (uri, (got, at)) in by_uri {
        let Ok(m) = pm_model::MusicUri::parse(&uri) else {
            continue;
        };
        if let pm_model::MusicUri::Release { mbid } = &m {
            if !labels.iter().all(|l| got.contains(l)) {
                continue;
            }
            if let Some(a) = lib.album_by_release_mbid(*mbid)? {
                if let Some(id) = a.id {
                    let entry = album_cands.entry(id).or_insert_with(|| {
                        (
                            at,
                            SearchHit {
                                kind: "album".into(),
                                title: a.title.clone(),
                                subtitle: a.album_artist.clone(),
                                image: Some(format!("/v1/library/albums/{id}/cover")),
                                id: format!("lib-{id}"),
                                tagged: Some(shown.clone()),
                                ..Default::default()
                            },
                        )
                    });
                    entry.0 = entry.0.max(at);
                }
            }
            continue;
        }
        let page_url = m.to_url();
        for t in lib.tracks_by_canonical(&m)?.into_iter().take(1) {
            let Some(mut h) = song_hit(&t) else {
                continue;
            };
            let Some(tid) = h.track_id else {
                continue;
            };
            h.tagged = Some(shown.clone());
            let entry = track_cands.entry(tid).or_insert_with(|| TrackCand {
                at,
                got: Vec::new(),
                track: t,
                hit: h,
                extra_pages: Vec::new(),
            });
            for l in &got {
                if !entry.got.contains(l) {
                    entry.got.push(l.clone());
                }
            }
            entry.at = entry.at.max(at);
            if !entry.extra_pages.contains(&page_url) {
                entry.extra_pages.push(page_url.clone());
            }
            if !entry.extra_pages.contains(&uri) {
                entry.extra_pages.push(uri.clone());
            }
        }
    }

    if owners_tags {
        for (tid, list) in crate::tags::all_pending(lib) {
            let mut got = Vec::new();
            let mut at = 0_i64;
            for (l, created_at) in list {
                let lbl = l.trim().to_lowercase();
                if !labels.contains(&lbl) {
                    continue;
                }
                if !got.contains(&lbl) {
                    got.push(lbl);
                }
                at = at.max(created_at);
            }
            if got.is_empty() {
                continue;
            }
            if let Some(existing) = track_cands.get_mut(&tid) {
                for l in got {
                    if !existing.got.contains(&l) {
                        existing.got.push(l);
                    }
                }
                existing.at = existing.at.max(at);
                continue;
            }
            if !labels.iter().all(|l| got.contains(l)) {
                continue;
            }
            let Some(t) = lib.get_track(pm_model::TrackId(tid))? else {
                continue;
            };
            let Some(mut h) = song_hit(&t) else {
                continue;
            };
            h.tagged = Some(shown.clone());
            track_cands.insert(
                tid,
                TrackCand {
                    at,
                    got,
                    track: t,
                    hit: h,
                    extra_pages: Vec::new(),
                },
            );
        }
    }

    let mut ranked: Vec<(i64, u8, i64, TaggedCand)> =
        Vec::with_capacity(track_cands.len() + album_cands.len());
    for (tid, cand) in track_cands {
        if !labels.iter().all(|l| cand.got.contains(l)) {
            continue;
        }
        ranked.push((cand.at, 0, tid, TaggedCand::Track(Box::new(cand))));
    }
    for (aid, (at, hit)) in album_cands {
        ranked.push((at, 1, aid, TaggedCand::Album(Box::new(hit))));
    }
    ranked.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)).then(a.2.cmp(&b.2)));

    let mut out = Vec::new();
    let mut seen_tracks: std::collections::HashSet<i64> = std::collections::HashSet::new();
    let mut seen_recs: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut seen_isrcs: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut seen_pages: std::collections::HashSet<String> = std::collections::HashSet::new();
    for (_, _, _, item) in ranked.into_iter().take(limit as usize) {
        match item {
            TaggedCand::Track(cand) => {
                if let Some(mbid) = cand.track.recording() {
                    let s = mbid.to_string();
                    seen_recs.insert(s.clone());
                    seen_pages.insert(crate::suggested_tags::recording_uri(&s));
                }
                if let Some(i) = cand.track.isrc.as_ref() {
                    let up = i.as_str().to_ascii_uppercase();
                    seen_isrcs.insert(up.clone());
                    if let Some(code) = pm_library::suggested_tags::isrc_uri(&up) {
                        seen_pages.insert(code);
                    }
                }
                for p in cand.extra_pages {
                    seen_pages.insert(p);
                }
                if let Some(tid) = cand.hit.track_id {
                    seen_tracks.insert(tid);
                }
                out.push(cand.hit);
            }
            TaggedCand::Album(hit) => out.push(*hit),
        }
    }

    if include_suggested && crate::suggested_tags::enabled(lib) && out.len() < limit as usize {
        for (tid, _) in
            lib.search_tracks_by_suggested_tags(labels, true, limit as usize + seen_tracks.len())?
        {
            if !seen_tracks.insert(tid) {
                continue;
            }
            if let Some(t) = lib.get_track(pm_model::TrackId(tid))? {
                if let Some(mbid) = t.recording() {
                    let s = mbid.to_string();
                    seen_recs.insert(s.clone());
                    seen_pages.insert(crate::suggested_tags::recording_uri(&s));
                }
                if let Some(i) = t.isrc.as_ref() {
                    let up = i.as_str().to_ascii_uppercase();
                    seen_isrcs.insert(up.clone());
                    if let Some(code) = pm_library::suggested_tags::isrc_uri(&up) {
                        seen_pages.insert(code);
                    }
                }
                if let Some(mut h) = song_hit(&t) {
                    h.suggested = Some(shown.clone());
                    out.push(h);
                    if out.len() >= limit as usize {
                        return Ok(out);
                    }
                }
            }
        }
        for wm in lib.search_wanted_uris_by_suggested_tags(labels, true, owner, owner)? {
            let Some(known) = crate::discover::kept_name(lib, &wm) else {
                continue;
            };
            let canon = pm_model::MusicUri::parse(&wm.uri)
                .map(|m| m.to_url())
                .unwrap_or_else(|_| wm.uri.clone());
            if wm.recording_mbid.as_ref().is_some_and(|m| seen_recs.contains(m))
                || wm
                    .isrc
                    .as_ref()
                    .is_some_and(|i| seen_isrcs.contains(&i.to_ascii_uppercase()))
                || !seen_pages.insert(canon.clone())
            {
                continue;
            }
            if let Some(m) = wm.recording_mbid.as_ref() {
                seen_recs.insert(m.clone());
            }
            if let Some(i) = wm.isrc.as_ref() {
                seen_isrcs.insert(i.to_ascii_uppercase());
            }
            let mut keys = Vec::new();
            if let Some(m) = &wm.recording_mbid {
                keys.push(format!("mb:{m}"));
            }
            if let Some(i) = &wm.isrc {
                keys.push(format!("isrc:{}", i.to_ascii_uppercase()));
            }
            let link = crate::discover::service_link(&wm.uri, true);
            out.push(SearchHit {
                kind: "song".into(),
                title: known.title.unwrap_or_default(),
                subtitle: known.artist,
                image: known.image,
                id: crate::discover::page_id(&wm.uri),
                page: Some(wm.uri.clone()),
                uri: crate::discover::playable_uri(&wm.uri),
                keys,
                site: link.map(|l| l.service.to_string()),
                suggested: Some(shown.clone()),
                ..Default::default()
            });
            if out.len() >= limit as usize {
                break;
            }
        }
    }
    Ok(out)
}

/// One of the node's own playlists as a hit: "N songs" only when every item is a song, else
/// "N items" (one that also holds links, albums, artists or posts), as the Playlists page says.
fn own_playlist_hit(pl: &crate::types::PlaylistSummary) -> SearchHit {
    let unit = if pl.tracks_only { "song" } else { "item" };
    SearchHit {
        kind: "playlist".into(),
        title: pl.name.clone(),
        subtitle: Some(format!(
            "{} · your playlist",
            crate::plural(pl.items as u64, unit)
        )),
        image: pl.image.clone(),
        id: pl.id.clone(),
        ..Default::default()
    }
}

/// `owner`: the node's own playlists are the owner's; a listener's search leaves them out.
fn library(
    s: &NodeState,
    q: &str,
    limit: u32,
    owner: bool,
    include_suggested: bool,
    personal_tags: Option<Vec<(String, String, i64)>>,
) -> pm_library::Result<Vec<SearchHit>> {
    let lib = s.library.lock().expect("library poisoned");
    let hashed = hash_tags(q);
    if !hashed.is_empty() {
        return library_tagged(&lib, &hashed, limit, owner, include_suggested, personal_tags);
    }
    let needle = q.to_lowercase();
    let mut out = Vec::new();
    for a in lib
        .list_artists()?
        .into_iter()
        .filter(|a| a.name.to_lowercase().contains(&needle))
        .take(8)
    {
        out.push(artist_hit(&a));
    }
    let own_playlists = if owner {
        crate::playlists::summaries_named(&lib, &needle, 6).unwrap_or_default()
    } else {
        Vec::new()
    };
    for pl in &own_playlists {
        out.push(own_playlist_hit(pl));
    }
    for a in lib.search_albums(q, 12)? {
        out.extend(album_hit(&a));
    }
    for t in lib.search_tracks(q, limit)? {
        out.extend(song_hit(&t));
    }
    Ok(out)
}

fn kind_of_type(t: Option<&str>) -> Option<&'static str> {
    Some(match t? {
        "MusicRecording" | "MusicComposition" => "song",
        "MusicAlbum" | "MusicRelease" => "album",
        "MusicGroup" | "Person" => "artist",
        "MusicPlaylist" => "playlist",
        "PodcastSeries" | "PodcastEpisode" => "podcast",
        "MusicEvent" => "concert",
        _ => return None,
    })
}

/// A search term as pubky.app tag labels: lowercase, no spaces or commas, 1–20 characters; a
/// multi-word term also hyphenated ("bohemian rhapsody" → `bohemian-rhapsody`).
pub(crate) fn tag_labels(term: &str) -> Vec<String> {
    let clean = |x: &str| -> String {
        x.trim()
            .trim_start_matches('#')
            .to_lowercase()
            .chars()
            .filter(|c| !c.is_whitespace() && *c != ',')
            .collect()
    };
    let words: Vec<&str> = term.split_whitespace().collect();
    let mut out = Vec::new();
    for l in [clean(term), clean(&words.join("-"))] {
        if !l.is_empty() && l.chars().count() <= 20 && !out.contains(&l) {
            out.push(l);
        }
    }
    out
}

fn strip_tag_prefix(w: &str) -> Option<&str> {
    w.get(..4)
        .filter(|head| head.eq_ignore_ascii_case("tag:"))
        .map(|_| &w[4..])
}

/// `#chill #90s` (or `tag:chill tag:90s`, case-insensitive `tag:`) → `["chill", "90s"]`; none when
/// the term has no tag word.
pub(crate) fn hash_tags(q: &str) -> Vec<String> {
    q.split_whitespace()
        .filter_map(|w| {
            if w.starts_with('#') && w.len() > 1 {
                Some(w)
            } else {
                strip_tag_prefix(w).filter(|r| !r.is_empty())
            }
        })
        .flat_map(tag_labels)
        .collect()
}

/// The words of `q` that are not tags (`#x` or `tag:x`): what text search gets.
pub(crate) fn text_words(q: &str) -> String {
    q.split_whitespace()
        .filter(|w| !(w.starts_with('#') && w.len() > 1) && strip_tag_prefix(w).is_none())
        .collect::<Vec<_>>()
        .join(" ")
}

pub(crate) fn card_hit(c: &pm_pubky::pinakes::Card) -> Option<SearchHit> {
    card_hit_with(c, true)
}

pub(crate) fn card_hit_with(c: &pm_pubky::pinakes::Card, podcasts_on: bool) -> Option<SearchHit> {
    if !c.is_ok() {
        return None;
    }
    let kind = kind_of_type(c.type_.as_deref())?;
    let mut keys = Vec::new();
    if let Some(g) = &c.group {
        keys.push(format!("g:{}", g.id));
    }
    let subtitle = if kind == "concert" {
        c.start.clone().map(|st| st.get(..10).unwrap_or(&st).to_string())
    } else {
        c.artist_hint().or_else(|| c.site.clone())
    };
    let feed_url = if kind == "podcast" && podcasts_on {
        let also: Vec<(&str, bool)> = c
            .also_on
            .iter()
            .map(|a| (a.uri.as_str(), a.derived.unwrap_or(false)))
            .collect();
        pm_sources::podcasts::feed_url_from_card(&c.uri, &also)
    } else {
        None
    };
    let id = match &feed_url {
        Some(f) => {
            let sid = pm_sources::podcasts::show_id(f);
            keys.push(format!("pod:{sid}"));
            sid
        }
        None => crate::discover::page_id(&c.uri),
    };
    Some(SearchHit {
        kind: kind.into(),
        title: c
            .name
            .clone()
            .unwrap_or_else(|| format!("Untitled on {}", c.site.clone().unwrap_or_default())),
        subtitle,
        image: c.image.clone(),
        id,
        uri: crate::discover::playable_uri(&c.uri),
        page: Some(c.uri.clone()),
        keys,
        site: c.site.clone(),
        feed_url,
        ..Default::default()
    })
}

/// People on Pubky whose name starts with the term (Nexus).
/// Until when Nexus asked the node to wait (a 429): people and posts aren't asked meanwhile, so a
/// search per keystroke doesn't keep it busy.
fn nexus_wait() -> &'static Mutex<Option<Instant>> {
    static WAIT: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
    WAIT.get_or_init(|| Mutex::new(None))
}

const NEXUS_BUSY: &str = "Pubky search is busy: try again in a few seconds";

fn nexus_ready() -> Result<(), String> {
    match *nexus_wait().lock().expect("nexus wait") {
        Some(until) if Instant::now() < until => Err(NEXUS_BUSY.into()),
        _ => Ok(()),
    }
}

fn nexus_error(e: pm_pubky::nexus::NexusError) -> String {
    if let pm_pubky::nexus::NexusError::RateLimited(after) = e {
        let wait = after
            .unwrap_or(Duration::from_secs(10))
            .min(Duration::from_secs(120));
        *nexus_wait().lock().expect("nexus wait") = Some(Instant::now() + wait);
        return NEXUS_BUSY.into();
    }
    e.to_string()
}

async fn people(s: &Arc<NodeState>, q: &str, limit: u32) -> Result<Found, String> {
    nexus_ready()?;
    let d = s
        .discovery()
        .ok_or_else(|| "People on Pubky need the upstream contact (Settings)".to_string())?;
    let term = text_words(q);
    if term.is_empty() {
        return Ok((Vec::new(), Vec::new()));
    }
    if term.chars().count() < 2 {
        return Ok((Vec::new(), Vec::new()));
    }
    let users = match d.nexus().users_by_name(&term, limit.min(10)).await {
        Ok(u) => u,
        Err(pm_pubky::nexus::NexusError::NotFound) => Vec::new(),
        Err(e) => return Err(nexus_error(e)),
    };
    let hits = users
        .into_iter()
        .map(|u| {
            let id = u.details.id.clone();
            let bio = u.details.bio.clone().unwrap_or_default();
            let bio = bio.trim();
            SearchHit {
                kind: "person".into(),
                title: u.details.name.clone(),
                subtitle: Some(if bio.is_empty() {
                    "on Pubky".to_string()
                } else {
                    bio.chars().take(80).collect()
                }),
                image: u
                    .details
                    .image
                    .as_ref()
                    .map(|_| format!("/v1/profiles/{id}/avatar")),
                id: id.clone(),
                page: Some(format!("https://pubky.app/profile/{id}")),
                uri: Some(format!("pubky://{id}")),
                ..Default::default()
            }
        })
        .collect();
    Ok((hits, Vec::new()))
}

/// How many posts are read, in one request, to find those about music.
const POSTS_READ: u32 = 50;

/// The links in a text, each from its scheme to the next space, quote or bracket.
fn links_in(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| c.is_whitespace() || "<>\"'`()[]{}|\\".contains(c))
        .filter_map(|w| {
            ["https://", "http://", "pubky"]
                .iter()
                .filter_map(|p| w.find(p))
                .min()
                .map(|at| &w[at..])
        })
}

/// Whether a link names music: a page of a music service or of MusicBrainz, or a music item on Pubky
/// (`/pub/music/`). A service's front page, a podcast and a plain YouTube video don't.
fn is_music_link(link: &str) -> bool {
    if let Some(rest) = link.strip_prefix("pubky") {
        let rest = rest.strip_prefix("://").unwrap_or(rest);
        return rest
            .split_once('/')
            .is_some_and(|(key, path)| key.len() == 52 && path.starts_with("pub/music/"));
    }
    let Ok(u) = url::Url::parse(link) else {
        return false;
    };
    let Some(host) = u.host_str().filter(|_| matches!(u.scheme(), "http" | "https")) else {
        return false;
    };
    let h = host.trim_start_matches("www.");
    let service = music_link_host(h)
        || matches!(
            h,
            "qobuz.com"
                | "open.qobuz.com"
                | "play.qobuz.com"
                | "soundcloud.com"
                | "m.soundcloud.com"
                | "on.soundcloud.com"
                | "audius.co"
                | "jamendo.com"
        );
    service
        && u.path().len() > 1
        && !u
            .path_segments()
            .is_some_and(|mut s| s.any(|x| matches!(x, "episode" | "show" | "podcast")))
}

/// The longest article read for its title and text.
const ARTICLE_BYTES: usize = 512 * 1024;

/// A post's words: an article's are JSON, `{title, body}`, its title and its text.
struct PostText {
    title: String,
    text: String,
}

fn post_text(kind: &str, content: &str) -> PostText {
    let raw = content.trim();
    let line = |t: &str| {
        t.lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or("")
            .to_string()
    };
    let article = (kind == "long" || kind.is_empty()) && raw.starts_with('{');
    if !article {
        let title = line(raw);
        return PostText {
            title: if title.is_empty() {
                "Untitled post".into()
            } else {
                title
            },
            text: raw.to_string(),
        };
    }
    // (only its title and text are read, and one far beyond any article isn't read at all)
    #[derive(Default, serde::Deserialize)]
    struct Article {
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        body: Option<String>,
    }
    let article: Article = if raw.len() <= ARTICLE_BYTES {
        serde_json::from_str(raw).unwrap_or_default()
    } else {
        Article::default()
    };
    let title = line(article.title.as_deref().unwrap_or_default());
    PostText {
        title: if title.is_empty() {
            "Untitled article".into()
        } else {
            title
        },
        // (one that can't be read still says what it links to)
        text: article.body.unwrap_or_else(|| raw.to_string()),
    }
}

/// Posts on Pubky whose text matches the term, or that carry the `#tag` (Nexus). Only those that
/// link to music, in their text, as what they embed or attached: Search is about music, and the
/// word alone ("album", "play") is in all kinds of posts.
async fn posts(s: &Arc<NodeState>, q: &str, limit: u32) -> Result<Found, String> {
    nexus_ready()?;
    let d = s
        .discovery()
        .ok_or_else(|| "Posts on Pubky need the upstream contact (Settings)".to_string())?;
    let nexus = d.nexus();
    let tags = hash_tags(q);
    let found = match tags.first() {
        // One tag: Nexus' own list. Several: posts carrying all of them (each tag's list, kept
        // where they meet, in the first tag's order)
        Some(label) if tags.len() == 1 => nexus.posts_by_tag(label, POSTS_READ).await,
        Some(_) => {
            let lists =
                futures_util::future::join_all(tags.iter().take(5).map(|l| nexus.posts_by_tag(l, 100))).await;
            let mut lists = lists.into_iter();
            match lists.next() {
                Some(Ok(first)) => {
                    let mut rest = Vec::new();
                    let mut failed = None;
                    for l in lists {
                        match l {
                            Ok(k) => rest.push(k.into_iter().collect::<std::collections::HashSet<_>>()),
                            Err(e) => {
                                failed = Some(e);
                                break;
                            }
                        }
                    }
                    match failed {
                        Some(e) => Err(e),
                        None => Ok(first
                            .into_iter()
                            .filter(|k| rest.iter().all(|r| r.contains(k)))
                            .take(POSTS_READ as usize)
                            .collect()),
                    }
                }
                Some(Err(e)) => Err(e),
                None => Ok(Vec::new()),
            }
        }
        None => {
            // Nexus searches 2 to 30 characters and at most 4 words
            let term: String = text_words(q)
                .split_whitespace()
                .take(4)
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(30)
                .collect();
            if term.trim().chars().count() < 2 {
                return Ok((Vec::new(), Vec::new()));
            }
            nexus.posts_by_content(term.trim(), POSTS_READ).await
        }
    };
    let keys = match found {
        Ok(k) => k,
        Err(pm_pubky::nexus::NexusError::NotFound) => Vec::new(),
        Err(e) => return Err(nexus_error(e)),
    };
    let mut views = nexus.posts_by_ids(&keys).await.map_err(|e| e.to_string())?;
    views.retain(|p| {
        let d = &p.details;
        let near = d.attachments.iter().flatten().chain(&p.relationships.reposted);
        links_in(&post_text(&d.kind, &d.content).text)
            .chain(near.map(String::as_str))
            .any(is_music_link)
    });
    views.truncate(limit.min(10) as usize);
    let authors: Vec<String> = {
        let mut a: Vec<String> = views.iter().map(|p| p.details.author.clone()).collect();
        a.sort();
        a.dedup();
        a
    };
    let names: HashMap<String, String> = nexus
        .users_by_ids(&authors, None)
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|u| (u.details.id.clone(), u.details.name.clone()))
        .collect();
    let hits = views
        .into_iter()
        .map(|p| {
            let d = p.details;
            let mut title = post_text(&d.kind, &d.content).title;
            if title.chars().count() > 120 {
                title = format!("{}…", title.chars().take(119).collect::<String>());
            }
            let by = names.get(&d.author).cloned().unwrap_or_else(|| "someone".into());
            SearchHit {
                kind: "post".into(),
                title,
                // The kind when it says more than "a post" (Nexus' social kind is "" when unknown)
                subtitle: Some(match d.kind.as_str() {
                    "" | "short" | "long" => by,
                    k => format!("{by} · {k}"),
                }),
                id: format!("post-{}:{}", d.author, d.id),
                page: Some(format!("https://pubky.app/post/{}/{}", d.author, d.id)),
                uri: Some(d.uri.clone()).filter(|u| !u.is_empty()),
                ..Default::default()
            }
        })
        .collect();
    Ok((hits, Vec::new()))
}

/// A search term that is an exact identifier, not words.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Ident {
    /// A Pinakes `key`: `isrc:<ISRC>`, `upc:<barcode>` or `mbid:<uuid>`.
    Key(String),
    /// A pasted page of a music service or MusicBrainz.
    Link(String),
}

/// An ISRC, bare or hyphenated: two letters, three letters or digits, seven digits.
fn isrc_of(t: &str) -> Option<String> {
    let s: String = t
        .chars()
        .filter(|c| *c != '-')
        .collect::<String>()
        .to_ascii_uppercase();
    let b = s.as_bytes();
    let ok = b.len() == 12
        && b[..2].iter().all(|c| c.is_ascii_uppercase())
        && b[2..5]
            .iter()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
        && b[5..].iter().all(|c| c.is_ascii_digit());
    ok.then_some(s)
}

/// A barcode's last digit is its GS1 check digit (UPC-A, EAN-13).
fn gs1_ok(digits: &str) -> bool {
    if digits.len() < 2 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let v: Vec<u32> = digits.bytes().map(|b| u32::from(b - b'0')).collect();
    let (body, check) = v.split_at(v.len() - 1);
    let sum: u32 = body
        .iter()
        .rev()
        .enumerate()
        .map(|(i, x)| x * if i % 2 == 0 { 3 } else { 1 })
        .sum();
    (10 - sum % 10) % 10 == check[0]
}

/// The music services whose pasted pages are looked up as links.
fn music_link_host(host: &str) -> bool {
    let h = host.trim_start_matches("www.");
    matches!(
        h,
        "open.spotify.com"
            | "deezer.com"
            | "tidal.com"
            | "listen.tidal.com"
            | "music.apple.com"
            | "music.youtube.com"
            | "musicbrainz.org"
            | "bandcamp.com"
    ) || h.ends_with(".bandcamp.com")
}

/// What `q` is when it is one exact identifier: an ISRC, a UPC/EAN with a valid check digit, an
/// MBID (each bare or prefixed `isrc:`, `upc:`/`ean:`, `mbid:`), or a pasted page of Spotify,
/// Deezer, TIDAL, Apple Music, Bandcamp, YouTube Music or MusicBrainz. Anything else is text.
pub(crate) fn identifier(q: &str) -> Option<Ident> {
    let t = q.trim();
    if t.is_empty() || t.chars().any(char::is_whitespace) {
        return None;
    }
    let lower = t.to_ascii_lowercase();
    if lower.starts_with("https://") || lower.starts_with("http://") {
        let u = url::Url::parse(t).ok()?;
        let host = u.host_str()?.to_ascii_lowercase();
        // A service's front page is not a thing to look up
        return (music_link_host(&host) && u.path().len() > 1).then(|| Ident::Link(t.to_string()));
    }
    if let Some(rest) = lower.strip_prefix("isrc:") {
        return isrc_of(rest).map(|i| Ident::Key(format!("isrc:{i}")));
    }
    if let Some(rest) = lower.strip_prefix("upc:").or_else(|| lower.strip_prefix("ean:")) {
        // (Pinakes refuses a barcode whose check digit is wrong: that one is words)
        let ok = (8..=14).contains(&rest.len()) && gs1_ok(rest);
        return ok.then(|| Ident::Key(format!("upc:{rest}")));
    }
    if let Some(rest) = lower.strip_prefix("mbid:") {
        let ok = rest.len() == 36 && pm_model::Mbid::parse(rest).is_ok();
        return ok.then(|| Ident::Key(format!("mbid:{rest}")));
    }
    if lower.len() == 36 && pm_model::Mbid::parse(&lower).is_ok() {
        return Some(Ident::Key(format!("mbid:{lower}")));
    }
    if (t.len() == 12 || t.len() == 13) && gs1_ok(t) {
        return Some(Ident::Key(format!("upc:{t}")));
    }
    // A hyphenated ISRC is written CC-XXX-YY-NNNNN; other hyphenated words are text
    let hyphens = t.matches('-').count();
    if (hyphens == 0 && t.len() == 12) || (hyphens == 3 && t.len() == 15) {
        return isrc_of(t).map(|i| Ident::Key(format!("isrc:{i}")));
    }
    None
}

/// Pinakes' `facet=type` counts as Odeion's kinds: types of one kind add up (albums are
/// `MusicAlbum` and `MusicRelease`), other types are left out.
pub(crate) fn kind_counts(types: &[pm_pubky::pinakes::TypeFacet]) -> Vec<(String, i64)> {
    let mut out: Vec<(String, i64)> = Vec::new();
    for t in types {
        let Some(kind) = kind_of_type(Some(&t.type_)) else {
            continue;
        };
        match out.iter_mut().find(|(k, _)| k == kind) {
            Some(c) => c.1 += t.count,
            None => out.push((kind.to_string(), t.count)),
        }
    }
    out
}

/// Pinakes instances that refused `boost=wot_2` (their Nexus serves no reach set), by base URL,
/// with when: not asked again for an hour.
fn no_boost() -> &'static Mutex<HashMap<String, Instant>> {
    static NO_BOOST: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    NO_BOOST.get_or_init(Default::default)
}
const NO_BOOST_TTL: Duration = Duration::from_secs(3600);

/// Whether an error is the instance refusing the boost itself: a 501, or a 400 that names it. Any
/// other 400 (a term Pinakes won't take) is the search's own error and says nothing about boosts.
pub(crate) fn boost_refused(e: &pm_pubky::pinakes::PinakesError) -> bool {
    match e {
        pm_pubky::pinakes::PinakesError::Status { status: 501, .. } => true,
        pm_pubky::pinakes::PinakesError::BadRequest(m) => m.contains("boost") || m.contains("wot_2"),
        _ => false,
    }
}

/// The text query over music cards, one row per group, with counts by type. With a `viewer`
/// what their network referenced ranks higher (`boost=wot_2`) where the instance serves it; one
/// that refuses is remembered and the query repeated once without, so nothing is lost.
pub(crate) async fn text_search(
    p: &pm_pubky::pinakes::PinakesClient,
    q: &str,
    limit: u32,
    viewer: Option<String>,
) -> Result<pm_pubky::pinakes::SearchResponse, pm_pubky::pinakes::PinakesError> {
    let query = |viewer: Option<String>| pm_pubky::pinakes::SearchQuery {
        q: Some(q.to_string()),
        type_: Some(pm_pubky::pinakes::music_types()),
        collapse: Some("group".into()),
        facet: Some("type".into()),
        limit: Some(limit as usize),
        boost: viewer.as_ref().map(|_| "wot_2".to_string()),
        viewer,
        ..Default::default()
    };
    let refused = no_boost()
        .lock()
        .expect("boost memo")
        .get(p.base())
        .is_some_and(|at| at.elapsed() < NO_BOOST_TTL);
    let Some(viewer) = viewer.filter(|_| !refused) else {
        return p.search(&query(None)).await;
    };
    match p.search(&query(Some(viewer))).await {
        Err(e) if boost_refused(&e) => {
            no_boost()
                .lock()
                .expect("boost memo")
                .insert(p.base().to_string(), Instant::now());
            p.search(&query(None)).await
        }
        r => r,
    }
}

/// The sites of an "Also on" list, each once, without `own`.
fn also_sites(also: &[pm_pubky::pinakes::AlsoOn], own: Option<&str>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for a in also {
        let Some(site) = a.site.as_deref().filter(|x| !x.is_empty()) else {
            continue;
        };
        if Some(site) != own && !out.iter().any(|o| o == site) {
            out.push(site.to_string());
        }
    }
    out
}

/// Pubky, music cards only: the text query and, in parallel, the term as tags
/// (STEWARD-FIX-search-tags.md) and concerts near the node's saved place; a `#tag` term searches
/// tags only (several: all of them). A term that is an identifier or a pasted service page
/// (`identifier`) is looked up exactly instead, in one request, and comes first.
async fn pubky(s: &Arc<NodeState>, q: &str, limit: u32, owner: bool) -> Result<Found, String> {
    let d = s
        .discovery()
        .ok_or_else(|| "Pubky search needs the upstream contact (Settings)".to_string())?;
    let hashed = hash_tags(q);
    let tags_only = !hashed.is_empty();
    let ident = if tags_only { None } else { identifier(q) };
    let words = !tags_only && ident.is_none();
    let labels = if tags_only {
        hashed
    } else if words {
        tag_labels(q)
    } else {
        Vec::new()
    };
    let types = pm_pubky::pinakes::music_types();
    // The owner's own network; a listener's search is not boosted
    let viewer = if owner { crate::home::owner(s) } else { None };
    let exact = async {
        let found: Vec<(pm_pubky::pinakes::Card, Vec<String>)> = match &ident {
            Some(Ident::Key(key)) => d
                .pinakes()
                .search(&pm_pubky::pinakes::SearchQuery {
                    type_: Some(types.clone()),
                    collapse: Some("group".into()),
                    limit: Some(limit as usize),
                    ..pm_pubky::pinakes::SearchQuery::key(key)
                })
                .await?
                .items
                .into_iter()
                .map(|c| {
                    let also = also_sites(&c.also_on, c.site.as_deref());
                    (c, also)
                })
                .collect(),
            // Read only: a search never makes Pinakes fetch a page
            Some(Ident::Link(uri)) => d
                .pinakes()
                .card_with_also_on(uri)
                .await?
                .map(|(card, also)| {
                    let also = also_sites(&also, card.site.as_deref());
                    (card, also)
                })
                .into_iter()
                .collect(),
            None => Vec::new(),
        };
        Ok::<_, pm_pubky::pinakes::PinakesError>(found)
    };
    let text = async {
        if !words {
            return Ok(None);
        }
        text_search(d.pinakes(), q, limit, viewer).await.map(Some)
    };
    let by_tag = async {
        if labels.is_empty() {
            return Ok(None);
        }
        d.pinakes()
            .search(&pm_pubky::pinakes::SearchQuery {
                tags: Some(labels.join(",")),
                match_: (tags_only && labels.len() > 1).then(|| "all".to_string()),
                type_: Some(types.clone()),
                collapse: Some("group".into()),
                facet: tags_only.then(|| "type".to_string()),
                limit: Some(limit as usize),
                ..Default::default()
            })
            .await
            .map(Some)
    };
    // Concerts matching the words, from now on, near the node's saved place (Home's Concerts row)
    let near = async {
        let loc = crate::home::location(s).filter(|_| words)?;
        d.pinakes()
            .search(&pm_pubky::pinakes::SearchQuery {
                q: Some(q.to_string()),
                type_: Some("MusicEvent".into()),
                near: Some(format!("{:.4},{:.4}", loc.lat, loc.lon)),
                radius: Some(crate::home::CONCERT_RADIUS_M.to_string()),
                from: Some("now".into()),
                collapse: Some("group".into()),
                limit: Some(limit.min(10) as usize),
                ..Default::default()
            })
            .await
            .ok()
    };
    let (exact, text, by_tag, near) = tokio::join!(exact, text, by_tag, near);
    // The exact lookup or the text query decides failure; a tag query that fails only loses the
    // tag hits, a concerts query that fails only the concerts near
    let exact = exact.map_err(|e| e.to_string())?;
    let text = text.map_err(|e| e.to_string())?;
    let by_tag = match by_tag {
        Ok(p) => p,
        Err(e) if tags_only => return Err(e.to_string()),
        Err(_) => None,
    };
    let facet_page = text.as_ref().or(by_tag.as_ref());
    let counts = facet_page
        .and_then(|p| p.facets.as_ref())
        .map(|f| kind_counts(&f.types))
        .unwrap_or_default();
    let podcasts_on = s.source_enabled(crate::podcasts::SOURCE_ID);
    let mut hits: Vec<SearchHit> = exact
        .iter()
        .filter_map(|(card, also)| {
            let mut h = card_hit_with(card, podcasts_on)?;
            h.exact = true;
            h.also = also.clone();
            Some(h)
        })
        .collect();
    // Concerts near come before concerts anywhere; the same page is one row
    let later = near
        .iter()
        .chain(text.iter())
        .flat_map(|p| p.items.iter().filter_map(|c| card_hit_with(c, podcasts_on)));
    for h in later {
        if !hits.iter().any(|x| x.page == h.page) {
            hits.push(h);
        }
    }
    let shown = if tags_only {
        labels
            .iter()
            .map(|l| format!("#{l}"))
            .collect::<Vec<_>>()
            .join(" ")
    } else {
        format!("#{}", labels.first().cloned().unwrap_or_default())
    };
    for mut h in by_tag
        .as_ref()
        .map(|p| {
            p.items
                .iter()
                .filter_map(|c| card_hit_with(c, podcasts_on))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default()
    {
        // One row per group: a text hit that is also tagged says so
        if let Some(prev) = hits
            .iter_mut()
            .find(|x| x.page == h.page || (!h.keys.is_empty() && x.keys.iter().any(|k| h.keys.contains(k))))
        {
            prev.tagged.get_or_insert(shown.clone());
            continue;
        }
        h.tagged = Some(shown.clone());
        hits.push(h);
    }
    Ok((hits, counts))
}

/// `GET /v1/search/tags?prefix=`: tag labels as you type: yours first (with how many items you
/// tagged), then everyone's on Pubky (Nexus).
pub(crate) async fn tag_suggestions(
    State(s): State<Arc<NodeState>>,
    axum::Extension(c): axum::Extension<crate::accounts::Caller>,
    Query(p): Query<std::collections::HashMap<String, String>>,
) -> axum::Json<serde_json::Value> {
    let prefix: String = p
        .get("prefix")
        .map(|x| x.trim().trim_start_matches('#').to_lowercase())
        .unwrap_or_default();
    if prefix.is_empty() {
        return axum::Json(serde_json::json!({"mine": [], "others": []}));
    }
    let mut mine: Vec<(String, usize)> = Vec::new();
    let labels: Vec<String> = match crate::accounts::Who::of(&c) {
        crate::accounts::Who::Owner => s
            .library
            .lock()
            .expect("library poisoned")
            .list_tags(None)
            .unwrap_or_default()
            .into_iter()
            .map(|t| t.label)
            .collect(),
        crate::accounts::Who::Listener(key) | crate::accounts::Who::ListenerOnNode(key) => {
            crate::personal_tags::all_tags(&s, &key)
                .await
                .unwrap_or_default()
                .into_iter()
                .map(|t| t.label)
                .collect()
        }
        crate::accounts::Who::Nobody => Vec::new(),
    };
    for label in labels.into_iter().filter(|l| l.starts_with(&prefix)) {
        match mine.iter_mut().find(|(l, _)| *l == label) {
            Some(m) => m.1 += 1,
            None => mine.push((label, 1)),
        }
    }
    mine.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    let others: Vec<String> = match s.discovery() {
        Some(d) => tokio::time::timeout(
            std::time::Duration::from_secs(2),
            d.nexus().tags_by_prefix(&prefix, 8),
        )
        .await
        .ok()
        .and_then(|r| r.ok())
        .unwrap_or_default()
        .into_iter()
        .filter(|l| !mine.iter().any(|(m, _)| m == l))
        .collect(),
        None => Vec::new(),
    };
    axum::Json(serde_json::json!({
        "mine": mine.into_iter().take(8).map(|(label, count)| serde_json::json!({"label": label, "count": count})).collect::<Vec<_>>(),
        "others": others,
    }))
}

async fn service(
    s: &Arc<NodeState>,
    svc: &dyn StreamingService,
    q: &str,
    limit: u32,
) -> Result<Found, String> {
    let hits = svc.search(s, q, limit).await.map_err(|e| e.message)?;
    let mut out = Vec::new();
    {
        let lib = s.library.lock().expect("library poisoned");
        for mut h in hits {
            crate::streaming::mark_library(&lib, &mut h);
            out.extend(pm_sources::search::hit_of(&h, crate::discover::page_id));
        }
        crate::song_identity::add_song_keys(&lib, &mut out);
    }
    crate::song_identity::learn_isrcs_of(s, &out);
    Ok((out, Vec::new()))
}

#[cfg(test)]
mod ident_tests {
    use super::*;

    fn key(k: &str) -> Option<Ident> {
        Some(Ident::Key(k.to_string()))
    }

    #[test]
    fn identifiers_are_recognised_and_near_misses_stay_text() {
        // ISRC: bare, hyphenated, lower case, prefixed
        assert_eq!(identifier("USQX91300108"), key("isrc:USQX91300108"));
        assert_eq!(identifier(" usqx91300108 "), key("isrc:USQX91300108"));
        assert_eq!(identifier("US-QX9-13-00108"), key("isrc:USQX91300108"));
        assert_eq!(identifier("isrc:GBUM71029604"), key("isrc:GBUM71029604"));
        assert_eq!(identifier("ISRC:gb-um7-10-29604"), key("isrc:GBUM71029604"));
        // Near misses: a 12-letter word, 11 or 13 characters, letters where digits belong,
        // other hyphenations
        assert_eq!(identifier("unbelievable"), None);
        assert_eq!(identifier("USQX9130010"), None);
        assert_eq!(identifier("USQX913001088"), None);
        assert_eq!(identifier("USQX9130010X"), None);
        assert_eq!(identifier("1SQX91300108"), None);
        assert_eq!(identifier("rock-n-roll-1"), None);
        assert_eq!(identifier("US-QX91300108"), None);
        assert_eq!(identifier("isrc:nope"), None);
        // UPC-A and EAN-13 with a valid check digit; a wrong one, or another length, is text
        assert_eq!(identifier("036000291452"), key("upc:036000291452"));
        assert_eq!(identifier("4006381333931"), key("upc:4006381333931"));
        assert_eq!(identifier("036000291453"), None);
        assert_eq!(identifier("4006381333930"), None);
        assert_eq!(identifier("03600029145"), None);
        assert_eq!(identifier("1999"), None);
        assert_eq!(identifier("upc:724384960650"), key("upc:724384960650"));
        assert_eq!(identifier("ean:0724384960650"), key("upc:0724384960650"));
        assert_eq!(identifier("upc:12ab"), None);
        assert_eq!(identifier("upc:12345678"), None);
        assert_eq!(identifier("upc:724384960651"), None);
        assert_eq!(identifier("mbid:b1a9c0e9d9874042ae9178d6a3267d69"), None);
        // MBID
        let mbid = "b1a9c0e9-d987-4042-ae91-78d6a3267d69";
        assert_eq!(identifier(mbid), key(&format!("mbid:{mbid}")));
        assert_eq!(identifier(&mbid.to_uppercase()), key(&format!("mbid:{mbid}")));
        assert_eq!(identifier(&format!("mbid:{mbid}")), key(&format!("mbid:{mbid}")));
        assert_eq!(identifier("b1a9c0e9-d987-4042-ae91-78d6a3267d6"), None);
        assert_eq!(identifier("mbid:not-a-uuid"), None);
        // Pasted pages of music services; other sites, front pages and words are text
        for link in [
            "https://open.spotify.com/track/2Foc5Q5nqNiosCNqttzHof",
            "https://www.deezer.com/en/track/66609426",
            "https://tidal.com/browse/album/20115564",
            "https://listen.tidal.com/album/20115564",
            "https://music.apple.com/us/album/random-access-memories/617154241",
            "https://daftpunk.bandcamp.com/album/homework",
            "https://music.youtube.com/watch?v=5NV6Rdv1a3I",
            "https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69",
        ] {
            assert_eq!(identifier(link), Some(Ident::Link(link.to_string())), "{link}");
        }
        assert_eq!(identifier("https://example.com/track/1"), None);
        assert_eq!(identifier("https://open.spotify.com/"), None);
        assert_eq!(identifier("https://notbandcamp.com/album/x"), None);
        assert_eq!(identifier("https://evil.example/open.spotify.com/track/1"), None);
        assert_eq!(identifier("daft punk"), None);
        assert_eq!(identifier("get lucky USQX91300108"), None);
        assert_eq!(identifier("#USQX91300108"), None);
        assert_eq!(identifier(""), None);
    }

    #[test]
    fn type_counts_add_up_per_kind_and_leave_other_types_out() {
        let f = |t: &str, count: i64| pm_pubky::pinakes::TypeFacet {
            type_: t.to_string(),
            count,
        };
        let counts = kind_counts(&[
            f("MusicGroup", 9),
            f("MusicAlbum", 3),
            f("WebPage", 40),
            f("MusicRelease", 2),
            f("MusicRecording", 3),
            f("Person", 1),
            f("MusicEvent", 4),
            f("PodcastEpisode", 5),
            f("VideoObject", 1),
        ]);
        assert_eq!(
            counts,
            vec![
                ("artist".to_string(), 10),
                ("album".to_string(), 5),
                ("song".to_string(), 3),
                ("concert".to_string(), 4),
                ("podcast".to_string(), 5),
            ]
        );
    }

    #[test]
    fn only_a_refusal_of_the_boost_turns_it_off() {
        use pm_pubky::pinakes::PinakesError as E;
        let status = |status: u16| E::Status {
            status,
            body: "wot_2 is not supported".into(),
        };
        assert!(boost_refused(&status(501)));
        assert!(boost_refused(&E::BadRequest("boost needs a viewer".into())));
        assert!(boost_refused(&E::BadRequest(
            "wot_2 is not supported: the Nexus this instance reads serves no reach set".into()
        )));
        // The term's own 400, a failing instance and a missing route say nothing about boosts
        assert!(!boost_refused(&E::BadRequest(
            "q is at most 200 characters".into()
        )));
        assert!(!boost_refused(&status(500)));
        assert!(!boost_refused(&E::NotFound));
    }

    #[test]
    fn the_music_types_fit_one_query_and_are_all_shown() {
        assert!(pm_pubky::pinakes::MUSIC_TYPES.len() <= 10);
        for t in pm_pubky::pinakes::MUSIC_TYPES {
            assert!(kind_of_type(Some(t)).is_some(), "{t} has no kind");
        }
        assert_eq!(pm_pubky::pinakes::music_types().split(',').count(), 8);
    }

    #[test]
    fn own_playlist_hit_says_songs_only_when_it_holds_only_songs() {
        let pl = |items: usize, tracks_only: bool| crate::types::PlaylistSummary {
            id: "p1".into(),
            name: "Mix".into(),
            description: None,
            image: None,
            items,
            created_at: 1,
            updated_at: 1,
            visibility: "private".into(),
            synced: false,
            public_kept: false,
            covers: Vec::new(),
            layout: "list".into(),
            tracks_only,
            already_has: false,
        };
        let sub = |items, tracks_only| own_playlist_hit(&pl(items, tracks_only)).subtitle;
        assert_eq!(sub(3, true).as_deref(), Some("3 songs · your playlist"));
        assert_eq!(sub(1, true).as_deref(), Some("1 song · your playlist"));
        assert_eq!(sub(0, true).as_deref(), Some("0 songs · your playlist"));
        assert_eq!(sub(2, false).as_deref(), Some("2 items · your playlist"));
        assert_eq!(sub(1, false).as_deref(), Some("1 item · your playlist"));
        assert_eq!(sub(0, false).as_deref(), Some("0 items · your playlist"));
        let h = own_playlist_hit(&pl(2, false));
        assert_eq!(
            (h.kind.as_str(), h.title.as_str(), h.id.as_str()),
            ("playlist", "Mix", "p1")
        );
    }

    /// A playlist written while a library answer was being made: that answer isn't kept (it may
    /// already be old), and the next search asks the library again. Other sources keep theirs.
    #[test]
    fn a_library_answer_made_across_a_playlist_write_is_not_kept() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("lib.sqlite");
        let s = NodeState::new(
            crate::NodeSettings {
                name: "t".into(),
                version: "0".into(),
                db_path: db.clone(),
                scan_folders: vec![],
                art_dir: dir.path().join("art"),
                mirror_dir: dir.path().join("homeserver"),
                pipeline: pm_audio::PipelineConfig::default(),
                token: None,
                subsonic_user: "pubky".into(),
                pubky: Default::default(),
                public_url: "http://127.0.0.1:7788".into(),
                upnp: false,
                cast: false,
                slimproto_port: 0,
                session_secret_path: None,
                tidal: Default::default(),
                spotify: Default::default(),
                acoustid_key: String::new(),
                jamendo: Default::default(),
            },
            pm_library::Library::open(&db).unwrap(),
            pm_zones::OutputRegistry::new(),
        );
        let key = |src: &str| ("mix".to_string(), src.to_string());
        let kept = |src: &str| s.search_answers.lock().unwrap().contains_key(&key(src));
        // Unchanged meanwhile: kept
        let epoch = s.search_library_epoch.load(Ordering::SeqCst);
        keep_answer(&s, key("library"), SourceAnswer::default(), epoch);
        assert!(kept("library"));
        // Asked before a playlist write, answered after it: neither the old answer nor this one stays
        let epoch = s.search_library_epoch.load(Ordering::SeqCst);
        s.notify_library();
        assert!(!kept("library"));
        keep_answer(&s, key("library"), SourceAnswer::default(), epoch);
        keep_answer(&s, key("library|listener"), SourceAnswer::default(), epoch);
        keep_answer(&s, key("pubky"), SourceAnswer::default(), epoch);
        assert!(!kept("library") && !kept("library|listener"));
        assert!(kept("pubky"));
        // Asked after it: kept again
        let epoch = s.search_library_epoch.load(Ordering::SeqCst);
        keep_answer(&s, key("library"), SourceAnswer::default(), epoch);
        assert!(kept("library"));
    }

    /// The answer cache has a size: answers past their time go when it is full, and when it is
    /// full of fresh ones the older half goes, so the newest are always kept.
    #[test]
    fn the_answer_cache_does_not_grow_without_end() {
        // An answer made at `made` is past this time when it is looked at; one dated later is not
        let ttl = Duration::from_nanos(1);
        let made = Instant::now();
        let fresh = |n: u32| made + Duration::from_secs(3600 + u64::from(n));
        let mut cache: HashMap<u32, (Instant, ())> = HashMap::new();
        // Below the limit nothing goes, however old
        for n in 0..9 {
            cache.insert(n, (made, ()));
        }
        make_room(&mut cache, 10, ttl);
        assert_eq!(cache.len(), 9);
        // At the limit: the ones past their time
        cache.insert(9, (fresh(9), ()));
        make_room(&mut cache, 10, ttl);
        assert_eq!(cache.keys().copied().collect::<Vec<_>>(), [9]);
        // Full of fresh ones: the older half
        for n in 0..10 {
            cache.insert(n, (fresh(n), ()));
        }
        make_room(&mut cache, 10, ttl);
        let mut left: Vec<u32> = cache.keys().copied().collect();
        left.sort_unstable();
        assert_eq!(left, [6, 7, 8, 9]);
        // As searches come in, one per key: never more than the limit, the newest always there
        let mut cache: HashMap<u32, (Instant, ())> = HashMap::new();
        for n in 0..5000 {
            make_room(&mut cache, CACHE_MAX, ttl);
            cache.insert(n, (fresh(n), ()));
            assert!(cache.len() <= CACHE_MAX);
        }
        assert!(cache.contains_key(&4999));
    }

    #[test]
    fn tag_prefix_is_case_insensitive() {
        assert_eq!(hash_tags("Tag:chill TAG:90s"), vec!["chill", "90s"]);
        assert_eq!(text_words("rock Tag:Chill TAG:90s"), "rock");
        assert!(hash_tags("Tag:").is_empty());
        assert_eq!(text_words("rock Tag:"), "rock");
    }
}

#[cfg(test)]
mod post_tests {
    use super::*;

    #[test]
    fn only_links_to_music_make_a_post_one_about_music() {
        let key = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
        let music = [
            "https://open.spotify.com/track/4DVu7YgHVJaeN0C7HNpy2q?si=1".to_string(),
            "https://tidal.com/browse/track/446802957?u".into(),
            "https://play.qobuz.com/album/0060253780968".into(),
            "https://music.youtube.com/watch?v=85cqCA1DFmI".into(),
            "https://someone.bandcamp.com/album/x".into(),
            "https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69".into(),
            format!("pubky://{key}/pub/music/v1/posts/0033SCZXVEPNG"),
            format!("pubky{key}/pub/music/v1/posts/0033SCZXVEPNG"),
        ];
        for link in &music {
            assert!(is_music_link(link), "{link}");
        }
        let other = [
            "https://www.youtube.com/watch?v=uuDJYV7D_X8".to_string(),
            "https://open.spotify.com/episode/0pXQ1MwyTOXp7cu5XcG4hn".into(),
            "https://open.spotify.com/show/2y6oTLWiId7JmUp6pTjPOS".into(),
            "https://tidal.com/".into(),
            "https://nottidal.com/track/1".into(),
            "https://example.com/?u=https://tidal.com".into(),
            format!("pubky://{key}/pub/pubky.app/files/0033M8ZE4"),
            "pubky is about music/pub/music/".into(),
            "https://".into(),
        ];
        for link in &other {
            assert!(!is_music_link(link), "{link}");
        }
        let found = |t: &str| links_in(t).any(is_music_link);
        assert!(found("Listen: [this](https://tidal.com/track/1), now"));
        assert!(found("two\\nhttps://tidal.com/track/1\\n#music"));
        assert!(!found("my pubky, my music, spotify.com and more"));
    }

    #[test]
    fn an_article_is_named_by_its_title() {
        let a = post_text(
            "long",
            r#"{"title":"AI maps the sea","body":"First line\nhttps://tidal.com/track/1"}"#,
        );
        assert_eq!(a.title, "AI maps the sea");
        assert!(links_in(&a.text).any(is_music_link));
        let title = |kind: &str, t: &str| post_text(kind, t).title;
        assert_eq!(title("long", r#"{"title":"  ","body":"x"}"#), "Untitled article");
        assert_eq!(title("long", r#"{"title":"cut o"#), "Untitled article");
        assert_eq!(
            title("long", "An older article\nin plain words"),
            "An older article"
        );
        assert_eq!(title("short", "\n  Great music\nhttps://x"), "Great music");
        assert_eq!(title("short", r#"{"a":1} is JSON"#), r#"{"a":1} is JSON"#);
        assert_eq!(title("short", " "), "Untitled post");
    }
}
