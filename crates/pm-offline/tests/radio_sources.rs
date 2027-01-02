//! Integration tests for PR 2: Internet radio and podcasts on phone mode.
//! All network calls hit local stand-in servers; nothing contacts real external services.

use axum::{
    extract::{Path, Query},
    http::{header, HeaderMap, StatusCode},
    routing::get,
    Json, Router,
};
use pm_offline::phone::{Config, Phone, TidalConf};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc,
};

struct MockCounts {
    radio_dir: AtomicUsize,
    somafm: AtomicUsize,
    radio_stream: AtomicUsize,
    itunes_search: AtomicUsize,
    podcast_feed: AtomicUsize,
    podcast_ep: AtomicUsize,
}

impl Default for MockCounts {
    fn default() -> Self {
        Self {
            radio_dir: AtomicUsize::new(0),
            somafm: AtomicUsize::new(0),
            radio_stream: AtomicUsize::new(0),
            itunes_search: AtomicUsize::new(0),
            podcast_feed: AtomicUsize::new(0),
            podcast_ep: AtomicUsize::new(0),
        }
    }
}

struct Harness {
    phone: Arc<Phone>,
    base: String,
    mock_base: String,
    http: reqwest::Client,
    counts: Arc<MockCounts>,
    stall_non_unified: Arc<AtomicBool>,
    _dir: tempfile::TempDir,
}

impl Harness {
    async fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let flac = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../pm-audio/tests/fixtures/60_mono_audio.flac"
        ))
        .unwrap();
        let counts = Arc::new(MockCounts::default());
        let stall_non_unified = Arc::new(AtomicBool::new(false));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_port = listener.local_addr().unwrap().port();
        let mock_base = format!("http://127.0.0.1:{mock_port}");

        let c1 = counts.clone();
        let s1 = stall_non_unified.clone();
        let m1 = mock_base.clone();
        let c2 = counts.clone();
        let c3 = counts.clone();
        let m2 = mock_base.clone();
        let flac_radio = flac.clone();
        let c4 = counts.clone();
        let m3 = mock_base.clone();
        let c5 = counts.clone();
        let s2 = stall_non_unified.clone();
        let m4 = mock_base.clone();
        let c6 = counts.clone();
        let m5 = mock_base.clone();
        let c7 = counts.clone();
        let flac_ep = flac.clone();

        let mock = Router::new()
            // ---- Radio-browser stand-in ----
            .route(
                "/json/stations/search",
                get(move |Query(q): Query<HashMap<String, String>>| {
                    let c1 = c1.clone();
                    let s1 = s1.clone();
                    let base = m1.clone();
                    async move {
                        if s1.load(Ordering::SeqCst) {
                            tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                        }
                        c1.radio_dir.fetch_add(1, Ordering::SeqCst);
                        let term = q.get("name").cloned().unwrap_or_default();
                        if term.to_lowercase().contains("jazz") {
                            Json(json!([{
                                "stationuuid": "rb-uuid-1",
                                "name": "Stand-In Jazz FM",
                                "url_resolved": format!("{base}/radio/stream.flac"),
                                "url": format!("{base}/radio/stream.flac"),
                                "homepage": "https://jazz.example/",
                                "favicon": "https://img.example/jazz.png",
                                "tags": "jazz,live",
                                "countrycode": "FR",
                                "codec": "FLAC",
                                "bitrate": 1411,
                                "votes": 99
                            }]))
                        } else {
                            Json(json!([]))
                        }
                    }
                }),
            )
            .route(
                "/json/countries",
                get(move || {
                    let c = c2.clone();
                    async move {
                        c.radio_dir.fetch_add(1, Ordering::SeqCst);
                        Json(json!([{ "name": "France", "iso_3166_1": "FR", "stationcount": 42 }]))
                    }
                }),
            )
            .route(
                "/somafm/channels.json",
                get(move || {
                    let c = c3.clone();
                    let base = m2.clone();
                    async move {
                        c.somafm.fetch_add(1, Ordering::SeqCst);
                        Json(json!({
                            "channels": [{
                                "id": "groovesalad",
                                "title": "Groove Salad",
                                "description": "Ambient chill",
                                "genre": "ambient",
                                "image": "https://img.example/soma.png",
                                "playlists": [{
                                    "url": format!("{base}/somafm/groovesalad.pls"),
                                    "format": "mp3",
                                    "quality": "highest"
                                }]
                            }]
                        }))
                    }
                }),
            )
            .route(
                "/somafm/groovesalad.pls",
                get(move || {
                    let base = m3.clone();
                    async move {
                        (
                            [(header::CONTENT_TYPE, "audio/x-scpls")],
                            format!("[playlist]\nFile1={base}/radio/stream.flac\nNumberOfEntries=1\n"),
                        )
                    }
                }),
            )
            .route(
                "/radio/stream.flac",
                get(move || {
                    let c = c4.clone();
                    let data = flac_radio.clone();
                    async move {
                        c.radio_stream.fetch_add(1, Ordering::SeqCst);
                        ([(header::CONTENT_TYPE, "audio/flac")], data)
                    }
                }),
            )
            .route(
                "/radio/html-trap",
                get(|| async {
                    (
                        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
                        "<script>alert(1)</script>",
                    )
                }),
            )
            .route(
                "/radio/redirect",
                get(|Query(q): Query<HashMap<String, String>>| async move {
                    let to = q.get("to").cloned().unwrap_or_default();
                    ([(header::LOCATION, to)], StatusCode::FOUND)
                }),
            )
            .route(
                "/radio/evil.pls",
                get(|Query(q): Query<HashMap<String, String>>| async move {
                    let to = q.get("to").cloned().unwrap_or_default();
                    (
                        [(header::CONTENT_TYPE, "audio/x-scpls")],
                        format!("[playlist]\nFile1={to}\nNumberOfEntries=1\n"),
                    )
                }),
            )
            // ---- Podcasts: iTunes Search + RSS + Episode audio with Range ----
            .route(
                "/search",
                get(move |Query(q): Query<HashMap<String, String>>| {
                    let c = c5.clone();
                    let s = s2.clone();
                    let base = m4.clone();
                    async move {
                        if s.load(Ordering::SeqCst) {
                            tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                        }
                        c.itunes_search.fetch_add(1, Ordering::SeqCst);
                        let term = q.get("term").cloned().unwrap_or_default();
                        if term.to_lowercase().contains("synth") {
                            Json(json!({
                                "results": [{
                                    "collectionId": 4242,
                                    "collectionName": "Synth Stories",
                                    "artistName": "Ada Pod",
                                    "feedUrl": format!("{base}/podcasts/synth.xml"),
                                    "artworkUrl600": "https://img.example/synth.jpg"
                                }]
                            }))
                        } else {
                            Json(json!({ "results": [] }))
                        }
                    }
                }),
            )
            .route(
                "/podcasts/{slug}",
                get(move |Path(_slug): Path<String>| {
                    let c = c6.clone();
                    let base = m5.clone();
                    async move {
                        c.podcast_feed.fetch_add(1, Ordering::SeqCst);
                        let rss = format!(
                            r#"<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>Synth Stories</title>
    <link>{base}/shows/synth</link>
    <description>Analogue hardware talks</description>
    <itunes:author>Ada Pod</itunes:author>
    <itunes:image href="https://img.example/synth.jpg"/>
    <item>
      <guid>ep-latest</guid>
      <title>Episode 2: Filter Sweeps</title>
      <pubDate>Tue, 20 Oct 2026 10:00:00 GMT</pubDate>
      <enclosure url="{base}/media/ep2.flac" length="123456" type="audio/flac"/>
      <itunes:duration>12:30</itunes:duration>
    </item>
    <item>
      <guid>ep-older</guid>
      <title>Episode 1: Oscillators</title>
      <pubDate>Mon, 19 Oct 2026 10:00:00 GMT</pubDate>
      <enclosure url="{base}/media/ep1.flac" length="123456" type="audio/flac"/>
      <itunes:duration>08:00</itunes:duration>
    </item>
  </channel>
</rss>"#
                        );
                        ([(header::CONTENT_TYPE, "application/rss+xml")], rss)
                    }
                }),
            )
            .route(
                "/media/{ep}",
                get(move |headers: HeaderMap| {
                    let c = c7.clone();
                    let full = flac_ep.clone();
                    async move {
                        c.podcast_ep.fetch_add(1, Ordering::SeqCst);
                        if let Some(r) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
                            if let Some(spec) = r.strip_prefix("bytes=") {
                                let (a, b) = spec.split_once('-').unwrap_or(("0", ""));
                                let start: usize = a.parse().unwrap_or(0).min(full.len());
                                let end: usize = if b.is_empty() {
                                    full.len().saturating_sub(1)
                                } else {
                                    b.parse::<usize>()
                                        .unwrap_or(full.len().saturating_sub(1))
                                        .min(full.len().saturating_sub(1))
                                };
                                let slice = full[start..=end].to_vec();
                                let cr = format!("bytes {start}-{end}/{}", full.len());
                                return (
                                    StatusCode::PARTIAL_CONTENT,
                                    [
                                        (header::CONTENT_TYPE, "audio/flac".to_string()),
                                        (header::CONTENT_RANGE, cr),
                                        (header::ACCEPT_RANGES, "bytes".to_string()),
                                    ],
                                    slice,
                                );
                            }
                        }
                        (
                            StatusCode::OK,
                            [
                                (header::CONTENT_TYPE, "audio/flac".to_string()),
                                (
                                    header::CONTENT_RANGE,
                                    format!("bytes 0-{}/{}", full.len() - 1, full.len()),
                                ),
                                (header::ACCEPT_RANGES, "bytes".to_string()),
                            ],
                            full,
                        )
                    }
                }),
            );
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

        let phone = Phone::open(Config {
            dir: dir.path().join("phone"),
            cache: dir.path().join("cache"),
            version: "0.0-test".into(),
            pubky: None,
            tidal: TidalConf::default(),
        })
        .unwrap();
        phone.set_radio_bases(
            &format!("{mock_base}/json"),
            &format!("{mock_base}/somafm/channels.json"),
        );
        phone.set_itunes_base(&format!("{mock_base}/search"));
        phone.set_pinakes_base("");
        phone.set_archive_base(&mock_base);
        phone.set_audius_base(&mock_base);
        phone.set_jamendo(&mock_base, "test-jam");

        let (addr, _) = pm_offline::phone::serve(phone.clone()).await.unwrap();
        Self {
            phone,
            base: format!("http://{addr}"),
            mock_base,
            http: reqwest::Client::new(),
            counts,
            stall_non_unified,
            _dir: dir,
        }
    }

    fn get(&self, path: &str) -> reqwest::RequestBuilder {
        self.http
            .get(format!("{}{path}", self.base))
            .bearer_auth(self.phone.key())
    }

    async fn json(&self, path: &str) -> (StatusCode, Value) {
        let r = self.get(path).send().await.unwrap();
        let st = r.status();
        let body = r.json().await.unwrap_or(Value::Null);
        (st, body)
    }

    async fn read_ndjson(&self, path: &str) -> Vec<Value> {
        let mut resp = self.get(path).send().await.unwrap().error_for_status().unwrap();
        let mut raw = String::new();
        while let Some(chunk) = resp.chunk().await.unwrap() {
            raw.push_str(&String::from_utf8_lossy(&chunk));
        }
        raw.lines()
            .filter_map(|line| serde_json::from_str::<Value>(line.trim()).ok())
            .collect()
    }
}

#[tokio::test]
async fn radio_and_podcasts_lifecycle_isolation_and_resume() {
    let h = Harness::new().await;

    // 1. Capabilities and /v1/sources: both default on, podcasts downloadable, radio not downloadable, zero requests at startup.
    let (st, info) = h.json("/v1/info").await;
    assert_eq!(st, StatusCode::OK);
    let caps = info["capabilities"].as_array().unwrap();
    assert!(caps.iter().any(|c| c == "radio"), "{info}");
    assert!(caps.iter().any(|c| c == "podcasts"), "{info}");

    let (st, sources) = h.json("/v1/sources").await;
    assert_eq!(st, StatusCode::OK);
    let arr = sources.as_array().unwrap();
    let rad = arr.iter().find(|s| s["id"] == "radio").expect("radio row");
    let pod = arr.iter().find(|s| s["id"] == "podcasts").expect("podcasts row");
    assert_eq!(rad["enabled"], true);
    assert_eq!(rad["downloadable"], false);
    assert_eq!(pod["enabled"], true);
    assert_eq!(pod["downloadable"], true);
    assert_eq!(h.counts.radio_dir.load(Ordering::SeqCst), 0);
    assert_eq!(h.counts.somafm.load(Ordering::SeqCst), 0);
    assert_eq!(h.counts.itunes_search.load(Ordering::SeqCst), 0);
    assert_eq!(h.counts.podcast_feed.load(Ordering::SeqCst), 0);

    // 2. Everyday Everywhere search NEVER queries radio or podcasts, even if those upstream servers stall 10s.
    h.stall_non_unified.store(true, Ordering::SeqCst);
    let started = std::time::Instant::now();
    let evs = h.read_ndjson("/v1/search?q=jazz").await;
    assert!(started.elapsed().as_secs() < 3, "Everywhere search stalled!");
    let srcs: Vec<&str> = evs.iter().filter_map(|v| v["source"].as_str()).collect();
    assert!(!srcs.contains(&"radio"));
    assert!(!srcs.contains(&"podcasts"));
    assert_eq!(h.counts.radio_dir.load(Ordering::SeqCst), 0);
    assert_eq!(h.counts.itunes_search.load(Ordering::SeqCst), 0);
    h.stall_non_unified.store(false, Ordering::SeqCst);

    // 3. Turning Radio and Podcasts off hides them from routes and refuses with zero upstream calls.
    for id in ["radio", "podcasts"] {
        let r = h
            .http
            .put(format!("{}/v1/sources/{id}/enabled", h.base))
            .bearer_auth(h.phone.key())
            .json(&json!({ "enabled": false }))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK);
    }
    let (st_r, _) = h.json("/v1/radio/search?q=jazz").await;
    let (st_p, _) = h.json("/v1/podcasts/search?q=synth").await;
    assert_eq!(st_r, StatusCode::NOT_FOUND);
    assert_eq!(st_p, StatusCode::NOT_FOUND);
    assert_eq!(h.counts.radio_dir.load(Ordering::SeqCst), 0);
    assert_eq!(h.counts.itunes_search.load(Ordering::SeqCst), 0);
    for id in ["radio", "podcasts"] {
        h.http
            .put(format!("{}/v1/sources/{id}/enabled", h.base))
            .bearer_auth(h.phone.key())
            .json(&json!({ "enabled": true }))
            .send()
            .await
            .unwrap();
    }

    // 4. Scoped Radio search, save/delete station, SomaFM curated (.pls resolution), and streaming on origin.
    let rad_evs = h.read_ndjson("/v1/search?q=jazz&in=radio").await;
    assert!(
        rad_evs
            .iter()
            .any(|v| v["source"] == "radio" && v["hits"][0]["title"] == "Stand-In Jazz FM"),
        "{rad_evs:?}"
    );

    let (st, curated) = h.json("/v1/radio/curated").await;
    assert_eq!(st, StatusCode::OK, "{curated}");
    let soma = curated["stations"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == "somafm:groovesalad")
        .expect("SomaFM curated");
    let soma_tok = pm_sources::radio::stream_token(soma["url"].as_str().unwrap());
    let resp = h
        .get(&format!("/v1/sources/radio/stream/{soma_tok}"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let bytes = resp.bytes().await.unwrap();
    assert!(bytes.starts_with(b"fLaC"));

    let save_r = h
        .http
        .put(format!("{}/v1/radio/stations", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({
            "id": "rb-uuid-1",
            "name": "Stand-In Jazz FM",
            "url": format!("{}/radio/stream.flac", h.mock_base),
            "country": "FR",
            "codec": "FLAC",
            "bitrate": 1411,
            "tags": ["jazz"]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(save_r.status(), StatusCode::OK);
    let (_, saved_list) = h.json("/v1/radio/stations").await;
    assert_eq!(saved_list["stations"][0]["id"], "rb-uuid-1");

    // 5. Podcast search, subscribe via RSS, newest episodes, resume progress + >=95% played, Range stream.
    let pod_evs = h.read_ndjson("/v1/search?q=synth&in=podcasts").await;
    let pod_hit = pod_evs
        .iter()
        .find(|v| v["source"] == "podcasts")
        .and_then(|v| v["hits"].as_array())
        .and_then(|a| a.first())
        .expect("podcast hit");
    assert_eq!(pod_hit["kind"], "podcast");
    assert!(pod_hit["id"].as_str().unwrap().starts_with("feed:"), "{pod_hit}");
    assert_eq!(pod_hit["title"], "Synth Stories");

    let feed_url = format!("{}/podcasts/synth.xml", h.mock_base);
    let sub = h
        .http
        .post(format!("{}/v1/podcasts/subscriptions", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({ "feed": feed_url }))
        .send()
        .await
        .unwrap();
    assert_eq!(sub.status(), StatusCode::OK);
    let sub_j: Value = sub.json().await.unwrap();
    let feed_id = sub_j["id"].as_str().unwrap().to_string();
    assert_eq!(sub_j["episodes"], 2);

    let (st, newest) = h.json("/v1/podcasts/new?limit=10").await;
    assert_eq!(st, StatusCode::OK);
    let eps = newest["episodes"].as_array().unwrap();
    assert_eq!(eps.len(), 2);
    let ep2_id = eps[0]["id"].as_str().unwrap().to_string();
    assert_eq!(eps[0]["title"], "Episode 2: Filter Sweeps");

    // Home & Discover list podcasts section with newest unplayed episodes once subscribed.
    for path in ["/v1/home/podcasts", "/v1/discover/explore/podcasts"] {
        let (st, pod_sec) = h.json(path).await;
        assert_eq!(st, StatusCode::OK, "{path}: {pod_sec}");
        assert_eq!(pod_sec["items"][0]["title"], "Episode 2: Filter Sweeps");
        assert_eq!(pod_sec["items"][0]["ep_id"], ep2_id);
    }

    // Update position & resume check
    let prog = h
        .http
        .put(format!("{}/v1/podcasts/progress/{ep2_id}", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({ "position_ms": 120000 }))
        .send()
        .await
        .unwrap();
    assert_eq!(prog.status(), StatusCode::OK);
    let prog_v: Value = prog.json().await.unwrap();
    assert_eq!(prog_v["position_ms"], 120000);
    assert_eq!(prog_v["played"], false);

    // Stream episode with HTTP Range seeking header
    let rng = h
        .get(&format!("/v1/sources/podcasts/stream/{ep2_id}"))
        .header(header::RANGE, "bytes=0-15")
        .send()
        .await
        .unwrap();
    assert_eq!(rng.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(rng.bytes().await.unwrap().len(), 16);
    assert!(h.counts.podcast_ep.load(Ordering::SeqCst) >= 1);

    // Mark >= 95% (or explicit played: true) hides from newest-unplayed / marks played
    let mark = h
        .http
        .put(format!("{}/v1/podcasts/progress/{ep2_id}", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({ "position_ms": 720000 })) // 12m out of 12m30s (96%)
        .send()
        .await
        .unwrap();
    let mark_v: Value = mark.json().await.unwrap();
    assert_eq!(mark_v["played"], true);
    let (_, show_view) = h.json(&format!("/v1/sources/podcasts/items/{feed_id}")).await;
    assert_eq!(show_view["subscribed"], true);
    assert_eq!(show_view["tracks"][0]["played"], true);
    let (show_st, canonical_show) = h.json(&format!("/v1/podcasts/shows/{feed_id}")).await;
    assert_eq!(show_st, StatusCode::OK, "{canonical_show}");
    assert_eq!(canonical_show["subscribed"], true);
    assert_eq!(canonical_show["feed_url"], feed_url);
    assert_eq!(canonical_show["tracks"][0]["played"], true);

    // Unsubscribed / deep-linked episodes keep listening position too, while invalid IDs are rejected.
    let unsub_id = pm_sources::podcasts::episode_id("https://podcast.example/synth.xml", "unsub-ep-1");
    let unsub_prog = h
        .http
        .put(format!("{}/v1/podcasts/progress/{unsub_id}", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({ "position_ms": 42000 }))
        .send()
        .await
        .unwrap();
    assert_eq!(unsub_prog.status(), StatusCode::OK);
    let unsub_j: Value = unsub_prog.json().await.unwrap();
    assert_eq!(unsub_j["position_ms"], 42000);
    let bad_prog = h
        .http
        .put(format!("{}/v1/podcasts/progress/bad%20id!", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({ "position_ms": 1000 }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_prog.status(), StatusCode::NOT_FOUND);

    // 6. Downloads: refused for Radio (404), allowed for Podcasts episode (into offline songs).
    let rad_dl = h
        .http
        .post(format!("{}/v1/sources/radio/downloads", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({ "id": "track:x" }))
        .send()
        .await
        .unwrap();
    assert_eq!(rad_dl.status(), StatusCode::NOT_FOUND);

    let pod_dl = h
        .http
        .post(format!("{}/v1/sources/podcasts/downloads", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({ "id": format!("track:{ep2_id}") }))
        .send()
        .await
        .unwrap();
    assert_eq!(pod_dl.status(), StatusCode::ACCEPTED);
    for _ in 0..200 {
        let (_, jobs) = h.json("/v1/sources/downloads").await;
        if let Some(j) = jobs.as_array().and_then(|a| a.first()) {
            assert_ne!(j["state"], "failed", "download failed: {j}");
        }
        let (_, off) = h.json("/v1/offline").await;
        if let Some(tracks) = off["tracks"].as_array() {
            if !tracks.is_empty() {
                assert_eq!(tracks[0]["title"], "Episode 2: Filter Sweeps");
                return;
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("Podcast episode download did not store into phone songs");
}

#[tokio::test]
async fn ssrf_redirects_mime_reflection_and_restart_bookmarks_are_guarded() {
    use base64::Engine as _;

    let h = Harness::new().await;

    // Spin up a separate unregistered local server (not added to allow_test_origin) to prove
    // direct fetches, HTTP redirects, and .pls playlist hops are rejected without connecting.
    let evil_hits = Arc::new(AtomicUsize::new(0));
    let eh = evil_hits.clone();
    let evil_app = Router::new().fallback(get(move || {
        let eh = eh.clone();
        async move {
            eh.fetch_add(1, Ordering::SeqCst);
            ([(header::CONTENT_TYPE, "audio/mpeg")], "secret-lan")
        }
    }));
    let evil_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let evil_port = evil_listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(evil_listener, evil_app).await.unwrap() });
    let evil_url = format!("http://127.0.0.1:{evil_port}/secret");

    let tok = |u: &str| {
        format!(
            "u-{}",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(u.as_bytes())
        )
    };

    // 1. Metadata & unregistered loopback IPs blocked on direct radio, redirect, .pls, podcast stream, and feed subscribe.
    let r_meta = h
        .get(&format!(
            "/v1/sources/radio/stream/{}",
            tok("http://169.254.169.254/latest/meta-data/")
        ))
        .send()
        .await
        .unwrap();
    assert!(
        r_meta.status().is_client_error() || r_meta.status().is_server_error(),
        "{}",
        r_meta.status()
    );

    let r_evil = h
        .get(&format!("/v1/sources/radio/stream/{}", tok(&evil_url)))
        .send()
        .await
        .unwrap();
    assert!(
        r_evil.status().is_client_error() || r_evil.status().is_server_error(),
        "{}",
        r_evil.status()
    );

    let redir_target = format!("{}/radio/redirect?to={evil_url}", h.mock_base);
    let r_redir = h
        .get(&format!("/v1/sources/radio/stream/{}", tok(&redir_target)))
        .send()
        .await
        .unwrap();
    assert_eq!(r_redir.status(), StatusCode::BAD_GATEWAY);

    let pls_target = format!("{}/radio/evil.pls?to={evil_url}", h.mock_base);
    let r_pls = h
        .get(&format!("/v1/sources/radio/stream/{}", tok(&pls_target)))
        .send()
        .await
        .unwrap();
    assert_eq!(r_pls.status(), StatusCode::BAD_GATEWAY);

    let pod_evil = h
        .get(&format!("/v1/sources/podcasts/stream/{}", tok(&evil_url)))
        .send()
        .await
        .unwrap();
    assert!(
        pod_evil.status().is_client_error() || pod_evil.status().is_server_error(),
        "{}",
        pod_evil.status()
    );

    let sub_evil = h
        .http
        .post(format!("{}/v1/podcasts/subscriptions", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({ "feed": evil_url }))
        .send()
        .await
        .unwrap();
    assert!(
        sub_evil.status().is_client_error() || sub_evil.status().is_server_error(),
        "{}",
        sub_evil.status()
    );

    assert_eq!(
        evil_hits.load(Ordering::SeqCst),
        0,
        "unapproved local/private target must never be hit"
    );

    // 2. Non-audio HTML response on radio stream is rejected (not reflected verbatim); audio sets nosniff.
    let r_html = h
        .get(&format!(
            "/v1/sources/radio/stream/{}",
            tok(&format!("{}/radio/html-trap", h.mock_base))
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(r_html.status(), StatusCode::BAD_GATEWAY);

    let r_ok = h
        .get(&format!(
            "/v1/sources/radio/stream/{}",
            tok(&format!("{}/radio/stream.flac", h.mock_base))
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(r_ok.status(), StatusCode::OK);
    assert_eq!(
        r_ok.headers()
            .get("x-content-type-options")
            .and_then(|v| v.to_str().ok()),
        Some("nosniff")
    );
    assert!(r_ok
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .starts_with("audio/"));

    // 3. Subscribed podcast (via f.link) and saved radio station survive reopen & resolve in describe().
    let feed_url = format!("{}/podcasts/synth.xml", h.mock_base);
    let show_link = format!("{}/shows/synth", h.mock_base);
    let station_stream = format!("{}/radio/stream.flac", h.mock_base);
    assert_eq!(
        h.http
            .post(format!("{}/v1/podcasts/subscriptions", h.base))
            .bearer_auth(h.phone.key())
            .json(&json!({ "feed": feed_url }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        h.http
            .put(format!("{}/v1/radio/stations", h.base))
            .bearer_auth(h.phone.key())
            .json(&json!({
                "id": "rb-uuid-1",
                "name": "Stand-In Jazz FM",
                "url": station_stream,
                "homepage": "https://jazz.example/station"
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    let restart_dir = tempfile::tempdir().unwrap();
    for entry in std::fs::read_dir(h.phone.dir()).unwrap().flatten() {
        let p = entry.path();
        if p.is_file() {
            std::fs::copy(&p, restart_dir.path().join(entry.file_name())).unwrap();
        }
    }
    let restarted = Phone::open(Config {
        dir: restart_dir.path().to_path_buf(),
        cache: restart_dir.path().join("streams"),
        version: "0.0-test".into(),
        pubky: None,
        tidal: TidalConf {
            v1_base: "http://127.0.0.1:9/v1".into(),
            ..Default::default()
        },
    })
    .unwrap();
    restarted.set_itunes_base(&format!("{}/search", h.mock_base));
    let app = pm_offline::phone::router(restarted.clone());
    let l2 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base2 = format!("http://{}", l2.local_addr().unwrap());
    let srv2 = tokio::spawn(async move { axum::serve(l2, app).await.unwrap() });

    let pod_page_id = pm_sources::pages::page_id(&show_link);
    let item_r = h
        .http
        .get(format!("{base2}/v1/item/album/{pod_page_id}"))
        .bearer_auth(restarted.key())
        .send()
        .await
        .unwrap();
    assert_eq!(
        item_r.status(),
        StatusCode::OK,
        "podcast link page must resolve after restart"
    );
    let item_j: Value = item_r.json().await.unwrap();
    assert_eq!(item_j["subscribed"], true, "{item_j}");

    let feeds_before = h.counts.podcast_feed.load(Ordering::SeqCst);
    let desc: Value = h
        .http
        .post(format!("{base2}/v1/discover/describe"))
        .bearer_auth(restarted.key())
        .json(&json!({
            "uris": [show_link, station_stream, "https://jazz.example/station"]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        h.counts.podcast_feed.load(Ordering::SeqCst),
        feeds_before,
        "describe must stay local"
    );
    assert_eq!(desc[0]["title"], "Synth Stories", "{desc}");
    assert_eq!(desc[0]["plays_from"]["service"], "podcasts", "{desc}");
    assert_eq!(desc[1]["title"], "Stand-In Jazz FM", "{desc}");
    assert_eq!(desc[1]["plays_from"]["service"], "radio", "{desc}");
    assert_eq!(desc[2]["title"], "Stand-In Jazz FM", "{desc}");
    assert_eq!(desc[2]["plays_from"]["service"], "radio", "{desc}");

    let desc_cached: Value = h
        .http
        .post(format!("{base2}/v1/discover/describe"))
        .bearer_auth(restarted.key())
        .json(&json!({
            "uris": [show_link, station_stream],
            "cached_only": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        desc_cached[0]["title"], "Synth Stories",
        "cached_only must still resolve local saved podcasts: {desc_cached}"
    );
    assert_eq!(
        desc_cached[1]["title"], "Stand-In Jazz FM",
        "cached_only must still resolve local saved radio stations: {desc_cached}"
    );
    // Stream a podcast episode so guarded_blocking_http is initialized, then drop the last Arc<Phone>
    // inside the Tokio async runtime (as phone_leave does when aborting axum::serve).
    let newest2: Value = h
        .http
        .get(format!("{base2}/v1/podcasts/new?limit=5"))
        .bearer_auth(restarted.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ep2 = newest2["episodes"][0]["id"].as_str().unwrap().to_string();
    let st = h
        .http
        .get(format!("{base2}/v1/sources/podcasts/stream/{ep2}"))
        .bearer_auth(restarted.key())
        .send()
        .await
        .unwrap();
    assert!(st.status().is_success(), "stream failed: {}", st.status());
    let _body = st.bytes().await.unwrap();
    restarted.close();
    srv2.abort();
    let _ = srv2.await;
    for _ in 0..100 {
        if Arc::strong_count(&restarted) == 1 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(
        Arc::strong_count(&restarted),
        1,
        "test must own the final Arc<Phone> to verify Drop inside Tokio async context"
    );
    tokio::spawn(async move {
        drop(restarted);
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn phone_podcast_refresh_keeps_non_canonical_feed_id_in_place() {
    let h = Harness::new().await;
    let non_canon_url = format!("{}/./podcasts/synth.xml", h.mock_base);
    let old_feed = pm_sources::podcasts::Feed {
        id: pm_sources::podcasts::feed_id(&non_canon_url),
        url: non_canon_url.clone(),
        title: "Synth Stories".into(),
        description: None,
        image: None,
        author: None,
        link: None,
        refreshed: 100,
        episodes: vec![],
    };
    let expected_id = old_feed.id.clone();

    let sub = h
        .http
        .post(format!("{}/v1/podcasts/subscriptions", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({ "feed": non_canon_url }))
        .send()
        .await
        .unwrap();
    assert_eq!(sub.status(), StatusCode::OK);
    let sub_j: Value = sub.json().await.unwrap();
    assert_eq!(sub_j["id"], expected_id);

    // Also re-seed stale episodes under that same non-canonical feed URL to prove /v1/podcasts/refresh updates in place.
    h.phone
        .store()
        .put(
            "podcasts.feeds",
            Some(&serde_json::to_string(&vec![old_feed]).unwrap()),
        )
        .unwrap();

    let ref_r = h
        .http
        .post(format!("{}/v1/podcasts/refresh", h.base))
        .bearer_auth(h.phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(ref_r.status(), StatusCode::OK);
    let ref_j: Value = ref_r.json().await.unwrap();
    assert_eq!(ref_j["subscriptions"][0]["id"], expected_id);
    assert_eq!(ref_j["subscriptions"][0]["url"], non_canon_url);
    assert_eq!(
        ref_j["subscriptions"][0]["episodes"], 2,
        "refresh must keep the stored non-canonical id and update its episodes: {ref_j}"
    );
}

#[tokio::test]
async fn phone_podcast_progress_enforces_unsubscribed_cap_and_sequence_order() {
    let h = Harness::new().await;
    let feed_url = format!("{}/podcasts/synth.xml", h.mock_base);
    let sub = h
        .http
        .post(format!("{}/v1/podcasts/subscriptions", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({ "feed": feed_url }))
        .send()
        .await
        .unwrap();
    assert_eq!(sub.status(), StatusCode::OK);
    let sub_v: Value = sub.json().await.unwrap();
    let feed_id = sub_v["id"].as_str().unwrap().to_string();
    let (_, show_view) = h.json(&format!("/v1/podcasts/shows/{feed_id}")).await;
    let sub_ep = show_view["tracks"][0]["ep_id"].as_str().unwrap().to_string();

    // Seed subscribed episode progress + MAX_UNSUBSCRIBED_PROGRESS unsubscribed entries cleanly,
    // then verify PUT for a 2001st unsubscribed episode evicts the oldest unsubscribed entry
    // while keeping subscribed progress intact.
    {
        let mut prog = std::collections::HashMap::new();
        prog.insert(
            sub_ep.clone(),
            pm_sources::podcasts::Progress {
                position_ms: 55_000,
                played: false,
                updated: 1,
                ..Default::default()
            },
        );
        for i in 0..pm_sources::podcasts::MAX_UNSUBSCRIBED_PROGRESS {
            prog.insert(
                format!("unsub-ep-{i:04}"),
                pm_sources::podcasts::Progress {
                    position_ms: 10_000 + i as u64,
                    played: false,
                    updated: (100 + i) as i64,
                    ..Default::default()
                },
            );
        }
        h.phone
            .store()
            .put(
                pm_sources::podcasts::PROGRESS_SETTING,
                Some(&serde_json::to_string(&prog).unwrap()),
            )
            .unwrap();
    }

    let overflow_ep = "unsub-ep-overflow";
    let put_overflow = h
        .http
        .put(format!("{}/v1/podcasts/progress/{overflow_ep}", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({ "position_ms": 77_000 }))
        .send()
        .await
        .unwrap();
    assert_eq!(put_overflow.status(), StatusCode::OK);

    let saved: std::collections::HashMap<String, pm_sources::podcasts::Progress> = serde_json::from_str(
        &pm_sources::SessionStore::get(h.phone.store().as_ref(), pm_sources::podcasts::PROGRESS_SETTING)
            .unwrap(),
    )
    .unwrap();
    assert!(
        saved.contains_key(&sub_ep),
        "subscribed progress must never be evicted"
    );
    assert!(saved.contains_key(overflow_ep), "new entry saved");
    assert!(
        !saved.contains_key("unsub-ep-0000"),
        "oldest unsubscribed entry must be evicted"
    );
    assert_eq!(saved.len(), pm_sources::podcasts::MAX_UNSUBSCRIBED_PROGRESS + 1);

    // Writer sequence rejects out-of-order stale progress writes.
    let newer = h
        .http
        .put(format!("{}/v1/podcasts/progress/{sub_ep}", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({ "position_ms": 88_000, "writer": "tab-a", "seq": 2 }))
        .send()
        .await
        .unwrap();
    assert_eq!(newer.status(), StatusCode::OK);
    let stale = h
        .http
        .put(format!("{}/v1/podcasts/progress/{sub_ep}", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({ "position_ms": 12_000, "writer": "tab-a", "seq": 1 }))
        .send()
        .await
        .unwrap();
    assert_eq!(stale.status(), StatusCode::OK);
    let stale_v: Value = stale.json().await.unwrap();
    assert_eq!(stale_v["position_ms"], 88_000);
}
