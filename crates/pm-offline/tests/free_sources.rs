//! Integration tests for PR 1: Internet Archive, Audius, and Jamendo on phone mode.
//! All network calls hit local stand-in servers; nothing contacts real external services.

use axum::{
    extract::{Path, Query},
    http::{header, StatusCode},
    routing::get,
    Json, Router,
};
use pm_offline::phone::{Config, Phone, TidalConf};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex,
};

struct MockCounts {
    archive_search: AtomicUsize,
    archive_item: AtomicUsize,
    archive_stream: AtomicUsize,
    audius_search: AtomicUsize,
    audius_item: AtomicUsize,
    audius_stream: AtomicUsize,
    jamendo_search: AtomicUsize,
    jamendo_item: AtomicUsize,
    jamendo_stream: AtomicUsize,
}

impl Default for MockCounts {
    fn default() -> Self {
        Self {
            archive_search: AtomicUsize::new(0),
            archive_item: AtomicUsize::new(0),
            archive_stream: AtomicUsize::new(0),
            audius_search: AtomicUsize::new(0),
            audius_item: AtomicUsize::new(0),
            audius_stream: AtomicUsize::new(0),
            jamendo_search: AtomicUsize::new(0),
            jamendo_item: AtomicUsize::new(0),
            jamendo_stream: AtomicUsize::new(0),
        }
    }
}

struct Harness {
    phone: Arc<Phone>,
    base: String,
    http: reqwest::Client,
    counts: Arc<MockCounts>,
    seen_queries: Arc<Mutex<Vec<String>>>,
    stall_non_unified: Arc<std::sync::atomic::AtomicBool>,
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
        let seen_queries = Arc::new(Mutex::new(Vec::new()));
        let stall_non_unified = Arc::new(std::sync::atomic::AtomicBool::new(false));

        let c1 = counts.clone();
        let sq = seen_queries.clone();
        let stall1 = stall_non_unified.clone();
        let c2 = counts.clone();
        let c3 = counts.clone();
        let flac_arc = flac.clone();
        let c4 = counts.clone();
        let stall2 = stall_non_unified.clone();
        let c5 = counts.clone();
        let c6 = counts.clone();
        let c7 = counts.clone();
        let flac_aud = flac.clone();
        let c8 = counts.clone();
        let c9 = counts.clone();
        let c10 = counts.clone();
        let c11 = counts.clone();
        let flac_jam = flac.clone();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_port = listener.local_addr().unwrap().port();
        let mock_base = format!("http://127.0.0.1:{mock_port}");
        let mb_for_jam = mock_base.clone();
        let mb_for_pinakes = mock_base.clone();

        let audius_track = json!({
            "id": "W0NJ0",
            "title": "Ambient Piano Interlude",
            "user": { "name": "Techwipe", "handle": "techwipe" },
            "duration": 90,
            "permalink": "/techwipe/ambient-piano-interlude-353852",
            "artwork": { "480x480": "https://img.example/audius-480.jpg" },
            "license": "CC-BY",
            "play_count": 42
        });
        let at1 = audius_track.clone();
        let at2 = audius_track.clone();
        let at3 = audius_track.clone();

        let mock = Router::new()
            // ---- Internet Archive ----
            .route(
                "/advancedsearch.php",
                get(move |Query(q): Query<HashMap<String, String>>| {
                    let c1 = c1.clone();
                    let sq = sq.clone();
                    let stall = stall1.clone();
                    async move {
                        c1.archive_search.fetch_add(1, Ordering::SeqCst);
                        sq.lock()
                            .unwrap()
                            .push(q.get("q").cloned().unwrap_or_default());
                        if stall.load(Ordering::SeqCst) {
                            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                        }
                        Json(json!({"response": {"docs": [
                            {"identifier": "fixture-set", "title": "Fixture Set", "creator": "Tester", "year": "2020", "downloads": 7}
                        ]}}))
                    }
                }),
            )
            .route(
                "/metadata/{id}",
                get(move |Path(id): Path<String>| {
                    let c2 = c2.clone();
                    async move {
                        c2.archive_item.fetch_add(1, Ordering::SeqCst);
                        if id == "locked-set" {
                            Json(json!({
                                "metadata": {"title": "Locked Set", "access-restricted-item": "true"},
                                "files": [{"name": "x.mp3", "format": "VBR MP3", "source": "original", "private": "true"}]
                            }))
                        } else if id == "ogg-set" {
                            Json(json!({
                                "metadata": {"title": "Ogg Set", "creator": "Vorbis"},
                                "files": [
                                    {"name": "vorbis.ogg", "format": "Ogg Vorbis", "source": "original", "title": "Ogg Tune", "track": "1", "length": "4.00"}
                                ]
                            }))
                        } else {
                            Json(json!({
                                "metadata": {"title": "Fixture Set", "creator": "Tester", "year": "2020", "licenseurl": "https://creativecommons.org/licenses/by/4.0/"},
                                "files": [
                                    {"name": "one.flac", "format": "Flac", "source": "original", "title": "One", "track": "1", "length": "5.15"},
                                    {"name": "two.flac", "format": "Flac", "source": "original", "title": "Two", "track": "2", "private": "true"}
                                ]
                            }))
                        }
                    }
                }),
            )
            .route(
                "/download/{id}/{file}",
                get(move |Path((_, file)): Path<(String, String)>| {
                    let c3 = c3.clone();
                    let flac = flac_arc.clone();
                    async move {
                        c3.archive_stream.fetch_add(1, Ordering::SeqCst);
                        let ct = if file.ends_with(".ogg") {
                            "audio/ogg"
                        } else {
                            "audio/flac"
                        };
                        ([(header::CONTENT_TYPE, ct)], flac)
                    }
                }),
            )
            // ---- Audius ----
            .route(
                "/v1/tracks/search",
                get(move || {
                    let c4 = c4.clone();
                    let stall = stall2.clone();
                    let t = at1.clone();
                    async move {
                        c4.audius_search.fetch_add(1, Ordering::SeqCst);
                        if stall.load(Ordering::SeqCst) {
                            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                        }
                        Json(json!({ "data": [t] }))
                    }
                }),
            )
            .route(
                "/v1/resolve",
                get(move |Query(q): Query<HashMap<String, String>>| {
                    let c5 = c5.clone();
                    let t = at2.clone();
                    async move {
                        c5.audius_item.fetch_add(1, Ordering::SeqCst);
                        assert_eq!(
                            q.get("url").map(String::as_str),
                            Some("https://audius.co/techwipe/ambient-piano-interlude-353852")
                        );
                        Json(json!({ "data": t }))
                    }
                }),
            )
            .route(
                "/v1/tracks/{id}",
                get(move || {
                    let c6 = c6.clone();
                    let t = at3.clone();
                    async move {
                        c6.audius_item.fetch_add(1, Ordering::SeqCst);
                        Json(json!({ "data": t }))
                    }
                }),
            )
            .route(
                "/v1/tracks/{id}/stream",
                get(move || {
                    let c7 = c7.clone();
                    let flac = flac_aud.clone();
                    async move {
                        c7.audius_stream.fetch_add(1, Ordering::SeqCst);
                        ([(header::CONTENT_TYPE, "audio/flac")], flac)
                    }
                }),
            )
            // ---- Jamendo ----
            .route(
                "/albums/",
                get(move |Query(q): Query<HashMap<String, String>>| {
                    let c8 = c8.clone();
                    async move {
                        c8.jamendo_search.fetch_add(1, Ordering::SeqCst);
                        assert_eq!(q.get("client_id").map(String::as_str), Some("test-jamendo-key"));
                        Json(json!({
                            "headers": {"status": "success"},
                            "results": [{
                                "id": "164070",
                                "name": "Trifles",
                                "artist_name": "Vladimir",
                                "releasedate": "2016-08-20",
                                "image": "https://img.example/jam-album.jpg"
                            }]
                        }))
                    }
                }),
            )
            .route(
                "/tracks/",
                get(move |Query(q): Query<HashMap<String, String>>| {
                    let c9 = c9.clone();
                    let c10 = c10.clone();
                    let base = mb_for_jam.clone();
                    async move {
                        assert_eq!(q.get("client_id").map(String::as_str), Some("test-jamendo-key"));
                        if q.contains_key("search") {
                            c9.jamendo_search.fetch_add(1, Ordering::SeqCst);
                        } else {
                            c10.jamendo_item.fetch_add(1, Ordering::SeqCst);
                        }
                        let audio = match q.get("audioformat").map(String::as_str) {
                            Some("flac") => format!("{base}/jamendo-audio/1369762.flac"),
                            Some("mp32") => format!("{base}/jamendo-audio/1369762.mp3"),
                            _ => format!("{base}/jamendo-audio/1369762.flac"),
                        };
                        Json(json!({
                            "headers": {"status": "success"},
                            "results": [{
                                "id": "1369762",
                                "name": "Trifle No 9",
                                "duration": 56,
                                "artist_name": "Vladimir",
                                "album_name": "Trifles",
                                "album_id": "164070",
                                "releasedate": "2016-08-20",
                                "position": 1,
                                "image": "https://img.example/jam-track.jpg",
                                "audio": audio,
                                "license_ccurl": "https://creativecommons.org/licenses/by-nc-nd/3.0/",
                                "shareurl": "https://www.jamendo.com/track/1369762"
                            }]
                        }))
                    }
                }),
            )
            .route(
                "/jamendo-audio/{file}",
                get(move || {
                    let c11 = c11.clone();
                    let flac = flac_jam.clone();
                    async move {
                        c11.jamendo_stream.fetch_add(1, Ordering::SeqCst);
                        ([(header::CONTENT_TYPE, "audio/flac")], flac)
                    }
                }),
            )
            // ---- Pinakes Trending fixture for Home ----
            .route(
                "/v1/search",
                get(move |Query(q): Query<HashMap<String, String>>| {
                    let _ = &mb_for_pinakes;
                    async move {
                        let all = vec![
                            json!({
                                "id": "p-arc",
                                "uri": "https://archive.org/details/fixture-set",
                                "status": "ok",
                                "type": "MusicAlbum",
                                "name": "Fixture Set",
                                "by": "Tester",
                                "also_on": []
                            }),
                            json!({
                                "id": "p-aud",
                                "uri": "https://audius.co/techwipe/ambient-piano-interlude-353852",
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Ambient Piano Interlude",
                                "by": "Techwipe",
                                "also_on": []
                            }),
                            json!({
                                "id": "p-jam",
                                "uri": "https://www.jamendo.com/track/1369762",
                                "status": "ok",
                                "type": "MusicRecording",
                                "name": "Trifle No 9",
                                "by": "Vladimir",
                                "also_on": []
                            }),
                        ];
                        let want = q.get("type").map(String::as_str).unwrap_or("");
                        let items: Vec<Value> = all
                            .into_iter()
                            .filter(|c| want.is_empty() || want.split(',').any(|t| c["type"] == t))
                            .collect();
                        let total = items.len();
                        Json(json!({
                            "items": items,
                            "total": total,
                            "has_more": false
                        }))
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
        phone.set_archive_base(&mock_base);
        phone.set_audius_base(&mock_base);
        phone.set_jamendo(&mock_base, "test-jamendo-key");
        phone.set_pinakes_base(&mock_base);

        let (addr, _) = pm_offline::phone::serve(phone.clone()).await.unwrap();
        Self {
            phone,
            base: format!("http://{addr}"),
            http: reqwest::Client::new(),
            counts,
            seen_queries,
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
        let v = r.json().await.unwrap();
        (st, v)
    }

    async fn put_enabled(&self, source: &str, enabled: bool) -> (StatusCode, Value) {
        let r = self
            .http
            .put(format!("{}/v1/sources/{source}/enabled", self.base))
            .bearer_auth(self.phone.key())
            .json(&json!({ "enabled": enabled }))
            .send()
            .await
            .unwrap();
        let st = r.status();
        let v = r.json().await.unwrap();
        (st, v)
    }
}

#[tokio::test]
async fn sources_list_and_enable_switch_work_and_block_requests_when_off() {
    let h = Harness::new().await;
    let (st, rows) = h.json("/v1/sources").await;
    assert_eq!(st, StatusCode::OK);
    let list = rows.as_array().unwrap();
    for id in ["tidal", "qobuz", "jamendo", "audius", "archive"] {
        assert!(list.iter().any(|x| x["id"] == id), "missing {id}: {rows}");
    }
    let archive = list.iter().find(|x| x["id"] == "archive").unwrap();
    assert_eq!(archive["enabled"], true);
    assert_eq!(archive["status"], "ready");
    assert_eq!(archive["downloadable"], true);
    let jamendo = list.iter().find(|x| x["id"] == "jamendo").unwrap();
    assert_eq!(jamendo["downloadable"], false);
    let audius = list.iter().find(|x| x["id"] == "audius").unwrap();
    assert_eq!(audius["downloadable"], false);

    // Turning archive off switches it off in /v1/sources and blocks any upstream contact.
    let (st, updated) = h.put_enabled("archive", false).await;
    assert_eq!(st, StatusCode::OK, "{updated}");
    assert_eq!(updated["enabled"], false);

    let r = h.get("/v1/search?q=fixture&in=archive").send().await.unwrap();
    assert_eq!(r.headers()["x-pm-sources"], "");
    assert_eq!(h.counts.archive_search.load(Ordering::SeqCst), 0);

    let aid = pm_sources::pages::page_id("https://archive.org/details/fixture-set");
    let (st, pg) = h.json(&format!("/v1/item/album/{aid}")).await;
    assert_eq!(st, StatusCode::OK, "{pg}");
    assert!(pg["songs"].as_array().unwrap().is_empty(), "{pg}");
    assert!(pg["plays_from"].is_null(), "{pg}");
    assert_eq!(h.counts.archive_item.load(Ordering::SeqCst), 0);

    let (st, err) = h.json("/v1/sources/archive/items/fixture-set").await;
    assert_eq!(st, StatusCode::NOT_FOUND, "{err}");
    assert_eq!(h.counts.archive_item.load(Ordering::SeqCst), 0);

    let (st, err) = h.json("/v1/sources/archive/search?q=fixture").await;
    assert_eq!(st, StatusCode::NOT_FOUND, "{err}");
    assert_eq!(h.counts.archive_search.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn everyday_search_never_waits_for_archive_or_audius_while_scoped_search_works() {
    let h = Harness::new().await;
    // Even if Archive & Audius stall for 30s, everyday `in=everywhere` never calls them and
    // finishes immediately with Jamendo results.
    h.stall_non_unified.store(true, Ordering::SeqCst);
    let r = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        h.get("/v1/search?q=fixture&in=everywhere").send(),
    )
    .await
    .expect("everywhere search must not stall on archive/audius")
    .unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    let srcs = r.headers()["x-pm-sources"].to_str().unwrap().to_string();
    assert!(srcs.contains("jamendo"), "{srcs}");
    assert!(!srcs.contains("archive") && !srcs.contains("audius"), "{srcs}");
    let body = r.text().await.unwrap();
    assert!(body.contains("Trifle No 9"), "{body}");
    assert_eq!(h.counts.archive_search.load(Ordering::SeqCst), 0);
    assert_eq!(h.counts.audius_search.load(Ordering::SeqCst), 0);

    // Scoped search hits Archive & Audius directly once unstalled.
    h.stall_non_unified.store(false, Ordering::SeqCst);
    let r = h.get("/v1/search?q=fixture&in=archive").send().await.unwrap();
    assert_eq!(r.headers()["x-pm-sources"], "archive");
    let body = r.text().await.unwrap();
    assert!(body.contains("Fixture Set"), "{body}");
    assert!(h
        .seen_queries
        .lock()
        .unwrap()
        .last()
        .unwrap()
        .ends_with("AND mediatype:(audio) AND NOT access-restricted-item:(true)"));

    let r = h.get("/v1/search?q=ambient&in=audius").send().await.unwrap();
    assert_eq!(r.headers()["x-pm-sources"], "audius");
    let body = r.text().await.unwrap();
    let expected_aud_tok =
        pm_sources::audius::permalink_track_token("techwipe/ambient-piano-interlude-353852");
    let expected_aud_uri = pm_sources::audius::track_uri(&expected_aud_tok);
    assert!(body.contains(&expected_aud_uri), "{body}");
    assert!(body.contains("Ambient Piano Interlude"), "{body}");
}

#[tokio::test]
async fn item_pages_streams_with_range_home_collections_and_downloads_work() {
    let h = Harness::new().await;

    // ---- Archive item page, restricted handling, local-origin stream & Range ----
    let aid = pm_sources::pages::page_id("https://archive.org/details/fixture-set");
    let (st, pg) = h.json(&format!("/v1/item/album/{aid}")).await;
    assert_eq!(st, StatusCode::OK, "{pg}");
    assert_eq!(pg["title"], "Fixture Set");
    assert_eq!(pg["plays_from"]["service"], "archive");
    let songs = pg["songs"].as_array().unwrap();
    assert_eq!(songs.len(), 1, "private file omitted: {pg}");
    let arc_uri = songs[0]["uri"].as_str().unwrap();
    let arc_tok = arc_uri.strip_prefix("archive:track:").unwrap();
    assert_eq!(songs[0]["title"], "One");

    // Streams via /v1/sources/archive/stream/{token} with Range support after caching.
    let stream = h
        .get(&format!("/v1/sources/archive/stream/{arc_tok}"))
        .send()
        .await
        .unwrap();
    assert_eq!(stream.status(), StatusCode::OK);
    let bytes = stream.bytes().await.unwrap();
    assert!(!bytes.is_empty());
    let partial = h
        .get(&format!("/v1/sources/archive/stream/{arc_tok}"))
        .header(header::RANGE, "bytes=0-15")
        .send()
        .await
        .unwrap();
    assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(partial.bytes().await.unwrap().len(), 16);

    // Restricted archive item reports FORBIDDEN on source API and unavailable on item page.
    let (st, err) = h.json("/v1/sources/archive/items/locked-set").await;
    assert_eq!(st, StatusCode::FORBIDDEN, "{err}");
    let lid = pm_sources::pages::page_id("https://archive.org/details/locked-set");
    let (st, lpg) = h.json(&format!("/v1/item/album/{lid}")).await;
    assert_eq!(st, StatusCode::OK, "{lpg}");
    assert!(
        lpg["unavailable"]
            .as_str()
            .unwrap_or("")
            .starts_with("Restricted on the Internet Archive"),
        "{lpg}"
    );
    assert!(lpg["songs"].as_array().unwrap().is_empty());

    // ---- Audius item page & stream (both direct track id and permalink token) ----
    let aud_id = pm_sources::pages::page_id("https://audius.co/techwipe/ambient-piano-interlude-353852");
    let (st, apg) = h.json(&format!("/v1/item/song/{aud_id}")).await;
    assert_eq!(st, StatusCode::OK, "{apg}");
    assert_eq!(apg["plays_from"]["service"], "audius");
    let tok = pm_sources::audius::permalink_track_token("techwipe/ambient-piano-interlude-353852");
    assert_eq!(apg["songs"][0]["uri"], pm_sources::audius::track_uri(&tok));
    let a_stream = h.get("/v1/sources/audius/stream/W0NJ0").send().await.unwrap();
    assert_eq!(a_stream.status(), StatusCode::OK);
    let a_perm = h
        .get(&format!("/v1/sources/audius/stream/{tok}"))
        .send()
        .await
        .unwrap();
    assert_eq!(a_perm.status(), StatusCode::OK);

    // ---- Jamendo item page & stream (client_id never in item JSON) ----
    let jam_id = pm_sources::pages::page_id("https://www.jamendo.com/track/1369762");
    let (st, jpg) = h.json(&format!("/v1/item/song/{jam_id}")).await;
    assert_eq!(st, StatusCode::OK, "{jpg}");
    assert_eq!(jpg["plays_from"]["service"], "jamendo");
    assert_eq!(jpg["songs"][0]["uri"], "jamendo:track:1369762");
    assert!(!jpg.to_string().contains("test-jamendo-key"));
    let j_stream = h.get("/v1/sources/jamendo/stream/1369762").send().await.unwrap();
    assert_eq!(j_stream.status(), StatusCode::OK);

    // ---- Bookmarks describe & Collections play-from ----
    let dr = h
        .http
        .post(format!("{}/v1/discover/describe", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({
            "uris": [
                "https://archive.org/details/fixture-set",
                "https://audius.co/techwipe/ambient-piano-interlude-353852",
                "https://www.jamendo.com/track/1369762"
            ]
        }))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let arr = dr.as_array().unwrap();
    assert_eq!(arr[0]["title"], "Fixture Set");
    assert_eq!(arr[0]["plays_from"]["service"], "archive");
    assert_eq!(arr[1]["title"], "Ambient Piano Interlude");
    assert_eq!(arr[1]["plays_from"]["service"], "audius");
    assert!(arr[1]["playable"].as_str().unwrap().starts_with("audius:track:"));
    assert_eq!(arr[2]["title"], "Trifle No 9");
    assert_eq!(arr[2]["plays_from"]["service"], "jamendo");
    assert_eq!(arr[2]["playable"], "jamendo:track:1369762");

    // Home sections return Audius & Jamendo songs and Archive albums when enabled.
    let (st, home_songs) = h.json("/v1/home/trending-songs").await;
    assert_eq!(st, StatusCode::OK, "{home_songs}");
    assert_eq!(home_songs["items"].as_array().unwrap().len(), 2, "{home_songs}");
    let (st, home_albums) = h.json("/v1/home/trending-albums").await;
    assert_eq!(st, StatusCode::OK, "{home_albums}");
    assert_eq!(home_albums["items"].as_array().unwrap().len(), 1, "{home_albums}");

    // Archive `.ogg` streams cache under `.ogg` so Range requests hit cache (no second upstream fetch).
    let ogg_tok = pm_sources::archive::track_token("ogg-set", "vorbis.ogg");
    let before_ogg = h.counts.archive_stream.load(Ordering::SeqCst);
    let ogg1 = h
        .get(&format!("/v1/sources/archive/stream/{ogg_tok}"))
        .send()
        .await
        .unwrap();
    assert_eq!(ogg1.status(), StatusCode::OK);
    let _ = ogg1.bytes().await.unwrap();
    let ogg2 = h
        .get(&format!("/v1/sources/archive/stream/{ogg_tok}"))
        .header(header::RANGE, "bytes=0-15")
        .send()
        .await
        .unwrap();
    assert_eq!(ogg2.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(h.counts.archive_stream.load(Ordering::SeqCst), before_ogg + 1);

    // Non-artist sources refuse artist pages cleanly.
    let (st, _) = h.json("/v1/sources/archive/artists/1").await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // Bookmarks/Home with an Archive download URL resolves to its single track page.
    let dl_page_id = pm_sources::pages::page_id("https://archive.org/download/fixture-set/one.flac");
    let (st, dl_pg) = h.json(&format!("/v1/item/song/{dl_page_id}")).await;
    assert_eq!(st, StatusCode::OK, "{dl_pg}");
    assert_eq!(dl_pg["title"], "One");
    assert_eq!(dl_pg["songs"][0]["uri"], format!("archive:track:{arc_tok}"));

    // Collections: create a playlist with Audius, Jamendo, and Archive queue URI, then check /play-from.
    let pl = h
        .http
        .post(format!("{}/v1/playlists", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({
            "name": "Free mix",
            "uris": [
                "https://audius.co/techwipe/ambient-piano-interlude-353852",
                "https://www.jamendo.com/track/1369762",
                format!("archive:track:{arc_tok}")
            ]
        }))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let pl_id = pl["summary"]["id"].as_str().unwrap();
    let (st, pf) = h.json(&format!("/v1/playlists/{pl_id}/play-from")).await;
    assert_eq!(st, StatusCode::OK, "{pf}");
    let pf_items = pf["items"].as_array().unwrap();
    assert_eq!(pf_items[0]["plays_from"]["service"], "audius", "{pf}");
    assert_eq!(pf_items[0]["title"], "Ambient Piano Interlude", "{pf}");
    assert_eq!(pf_items[0]["artist"], "Techwipe", "{pf}");
    assert!(pf_items[0]["stream_uri"]
        .as_str()
        .unwrap()
        .starts_with("audius:track:"));
    assert_eq!(pf_items[1]["plays_from"]["service"], "jamendo", "{pf}");
    assert_eq!(pf_items[1]["title"], "Trifle No 9", "{pf}");
    assert_eq!(pf_items[1]["artist"], "Vladimir", "{pf}");
    assert_eq!(pf_items[1]["stream_uri"], "jamendo:track:1369762");
    assert_eq!(pf_items[2]["plays_from"]["service"], "archive", "{pf}");
    assert_eq!(pf_items[2]["title"], "One", "{pf}");
    assert_eq!(pf_items[2]["stream_uri"], format!("archive:track:{arc_tok}"));

    // Turning Archive off makes describe() leave Archive bookmarks unresolved with no upstream hit.
    let before_off = h.counts.archive_item.load(Ordering::SeqCst);
    h.http
        .put(format!("{}/v1/sources/archive/enabled", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({ "enabled": false }))
        .send()
        .await
        .unwrap();
    let off_dr = h
        .http
        .post(format!("{}/v1/discover/describe", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({ "uris": ["https://archive.org/details/uncached-other"] }))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert!(off_dr[0]["plays_from"].is_null(), "{off_dr}");
    assert_eq!(h.counts.archive_item.load(Ordering::SeqCst), before_off);
    h.http
        .put(format!("{}/v1/sources/archive/enabled", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({ "enabled": true }))
        .send()
        .await
        .unwrap();

    // Downloads: allowed for Archive, refused for Jamendo & Audius.
    for denied in ["jamendo", "audius"] {
        let r = h
            .http
            .post(format!("{}/v1/sources/{denied}/downloads", h.base))
            .bearer_auth(h.phone.key())
            .json(&json!({ "id": "track:1" }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            r.status(),
            StatusCode::NOT_FOUND,
            "{denied} must refuse downloads"
        );
    }
    let dl = h
        .http
        .post(format!("{}/v1/sources/archive/downloads", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({ "id": "fixture-set" }))
        .send()
        .await
        .unwrap();
    assert_eq!(dl.status(), StatusCode::ACCEPTED);
    for _ in 0..200 {
        let (_, jobs) = h.json("/v1/sources/downloads").await;
        if let Some(j) = jobs.as_array().and_then(|a| a.first()) {
            assert_ne!(j["state"], "failed", "download failed: {j}");
        }
        let (_, list) = h.json("/v1/offline").await;
        if let Some(tracks) = list["tracks"].as_array() {
            if !tracks.is_empty() {
                assert_eq!(tracks[0]["title"], "One");
                return;
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("Archive download did not store track into phone songs");
}

#[tokio::test]
async fn jamendo_is_omitted_everywhere_without_key_and_shown_with_key() {
    let dir = tempfile::tempdir().unwrap();
    let phone = Phone::open(Config {
        dir: dir.path().join("phone"),
        cache: dir.path().join("cache"),
        version: "0.0-test".into(),
        pubky: None,
        tidal: TidalConf::default(),
    })
    .unwrap();
    let (addr, _) = pm_offline::phone::serve(phone.clone()).await.unwrap();
    let client = reqwest::Client::new();
    let base = format!("http://{addr}");

    let sources: Value = client
        .get(format!("{base}/v1/sources"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let po: Value = client
        .get(format!("{base}/v1/play-order"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    if pm_sources::jamendo::built_in_client_id().is_none() {
        assert!(
            !sources.as_array().unwrap().iter().any(|s| s["id"] == "jamendo"),
            "Jamendo must be omitted from /v1/sources without key: {sources}"
        );
        assert!(
            !po["order"].as_array().unwrap().iter().any(|s| s == "jamendo"),
            "Jamendo must be omitted from /v1/play-order without key: {po}"
        );
        let toggle = client
            .put(format!("{base}/v1/sources/jamendo/enabled"))
            .bearer_auth(phone.key())
            .json(&json!({ "enabled": false }))
            .send()
            .await
            .unwrap();
        assert_eq!(toggle.status(), StatusCode::NOT_FOUND);
        let col: Value = client
            .post(format!("{base}/v1/collections"))
            .bearer_auth(phone.key())
            .json(&json!({ "name": "No Jamendo" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let pf: Value = client
            .get(format!(
                "{base}/v1/collections/{}/play-from",
                col["summary"]["id"].as_str().unwrap()
            ))
            .bearer_auth(phone.key())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(
            !pf["order"]["order"]
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s == "jamendo"),
            "Jamendo must be omitted from collection play-from order without key: {pf}"
        );
        let srch = client
            .get(format!("{base}/v1/search?q=jazz&in=everywhere"))
            .bearer_auth(phone.key())
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(
            !srch.contains("\"source\":\"jamendo\""),
            "Jamendo must not appear in everywhere search without key: {srch}"
        );
    }

    // With a key set, Jamendo appears cleanly in both /v1/sources and /v1/play-order.
    phone.set_jamendo("http://127.0.0.1:9", "runtime-test-key");
    let sources_with: Value = client
        .get(format!("{base}/v1/sources"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let po_with: Value = client
        .get(format!("{base}/v1/play-order"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(sources_with
        .as_array()
        .unwrap()
        .iter()
        .any(|s| s["id"] == "jamendo" && s["status"] == "ready"));
    assert!(po_with["order"]
        .as_array()
        .unwrap()
        .iter()
        .any(|s| s == "jamendo"));
    phone.close();
}

#[tokio::test]
async fn free_source_bookmarks_artist_and_smart_collections_respect_encoding_and_toggles() {
    let h = Harness::new().await;

    // 1. Free-source artist pages return 404 directly rather than hitting Qobuz.
    let jam_artist_id = pm_sources::pages::page_id("https://www.jamendo.com/artist/12345");
    let r = h
        .http
        .get(format!("{}/v1/item/artist/{jam_artist_id}", h.base))
        .bearer_auth(h.phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::NOT_FOUND);

    // 2. Bookmark hint for an Audius permalink stores an encoded audius:track:u-... playable URI.
    let aud_url = "https://audius.co/techwipe/ambient-piano-interlude-353852";
    let put_bm = h
        .http
        .put(format!("{}/v1/bookmarks", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({
            "uri": aud_url,
            "title": "Ambient Piano Interlude"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(put_bm.status(), StatusCode::OK);
    let desc: Value = h
        .http
        .post(format!("{}/v1/discover/describe", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({
            "uris": [aud_url],
            "cached_only": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let expected_aud_uri = pm_sources::audius::track_uri(&pm_sources::audius::permalink_track_token(
        "techwipe/ambient-piano-interlude-353852",
    ));
    assert_eq!(desc[0]["playable"], expected_aud_uri);

    // 3. Smart collections resolve playable stream URIs for free sources and stop when switched off.
    let jam_url = "https://www.jamendo.com/track/1369762";
    for uri in [aud_url, jam_url] {
        let put_tag = h
            .http
            .put(format!("{}/v1/tags", h.base))
            .bearer_auth(h.phone.key())
            .json(&json!({
                "uri": uri,
                "label": "ambient"
            }))
            .send()
            .await
            .unwrap();
        assert!(
            put_tag.status().is_success(),
            "tag failed for {uri}: {}",
            put_tag.status()
        );
    }

    let preview: Value = h
        .http
        .post(format!("{}/v1/smart/preview", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({
            "tags": ["ambient"],
            "reach": "me"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let items = preview["items"].as_array().unwrap();
    let aud_row = items.iter().find(|x| x["uri"] == aud_url).unwrap();
    let jam_row = items.iter().find(|x| x["uri"] == jam_url).unwrap();
    assert_eq!(aud_row["stream_uri"], expected_aud_uri, "{aud_row}");
    assert_eq!(aud_row["plays_from"]["label"], "Audius", "{aud_row}");
    assert_eq!(jam_row["stream_uri"], "jamendo:track:1369762", "{jam_row}");
    assert_eq!(jam_row["plays_from"]["label"], "Jamendo", "{jam_row}");

    let toggle = h
        .http
        .put(format!("{}/v1/sources/jamendo/enabled", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({ "enabled": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(toggle.status(), StatusCode::OK);

    let preview_off: Value = h
        .http
        .post(format!("{}/v1/smart/preview", h.base))
        .bearer_auth(h.phone.key())
        .json(&json!({
            "tags": ["ambient"],
            "reach": "me"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let jam_off = preview_off["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["uri"] == jam_url)
        .unwrap();
    assert!(jam_off["stream_uri"].is_null(), "{jam_off}");
    assert!(jam_off["plays_from"].is_null(), "{jam_off}");
    assert_eq!(
        jam_off["reason"], "Turn on Jamendo in Settings › Music services to play",
        "{jam_off}"
    );
}

#[tokio::test]
async fn kimi_ssrf_redirects_and_audius_restored_queue_tests() {
    // 1. Evil loopback/LAN target NOT registered in Phone's test_origins: providers must NEVER reach it.
    let evil_hits = Arc::new(AtomicUsize::new(0));
    let eh = evil_hits.clone();
    let evil_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let evil_port = evil_l.local_addr().unwrap().port();
    let evil_url_jam = format!("http://127.0.0.1:{evil_port}/jam.flac");
    let evil_url_aud = format!("http://127.0.0.1:{evil_port}/aud.mp3");
    let evil_url_arc = format!("http://127.0.0.1:{evil_port}/arc.flac");
    let evil_app = Router::new().fallback(get(move || {
        let eh = eh.clone();
        async move {
            eh.fetch_add(1, Ordering::SeqCst);
            StatusCode::OK
        }
    }));
    tokio::spawn(async move { axum::serve(evil_l, evil_app).await.unwrap() });

    let redir_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let redir_port = redir_l.local_addr().unwrap().port();
    let redir_base = format!("http://127.0.0.1:{redir_port}");
    let jam_target = evil_url_jam.clone();
    let aud_target = evil_url_aud.clone();
    let arc_target = evil_url_arc.clone();
    let redir_app = Router::new()
        .route(
            "/tracks/",
            get(move || {
                let u = jam_target.clone();
                async move {
                    Json(json!({"headers": {"status": "success"}, "results": [{"id": "999", "audio": u}]}))
                }
            }),
        )
        .route(
            "/v1/tracks/W0NJ0/stream",
            get(move || {
                let u = aud_target.clone();
                async move { (StatusCode::FOUND, [(header::LOCATION, u)]) }
            }),
        )
        .route(
            "/download/red-set/one.flac",
            get(move || {
                let u = arc_target.clone();
                async move { (StatusCode::FOUND, [(header::LOCATION, u)]) }
            }),
        )
        .route(
            "/metadata/red-set",
            get(|| async {
                Json(json!({
                    "metadata": {"title": "Red Set", "creator": "Red", "year": "2024"},
                    "files": [{"name": "one.flac", "format": "Flac", "source": "original", "title": "Red Track", "track": "1", "length": "5"}]
                }))
            }),
        );
    tokio::spawn(async move { axum::serve(redir_l, redir_app).await.unwrap() });

    let dir1 = tempfile::tempdir().unwrap();
    let p_sec = Phone::open(Config {
        dir: dir1.path().join("phone"),
        cache: dir1.path().join("cache"),
        version: "0.0-test".into(),
        pubky: None,
        tidal: TidalConf::default(),
    })
    .unwrap();
    p_sec.set_archive_base(&redir_base);
    p_sec.set_audius_base(&redir_base);
    p_sec.set_jamendo(&redir_base, "red-key");
    let (addr_sec, _) = pm_offline::phone::serve(p_sec.clone()).await.unwrap();
    let base_sec = format!("http://{addr_sec}");
    let client = reqwest::Client::new();

    // Jamendo returning direct private IP URL
    let j_res = client
        .get(format!("{base_sec}/v1/sources/jamendo/stream/999"))
        .bearer_auth(p_sec.key())
        .send()
        .await
        .unwrap();
    assert!(
        !j_res.status().is_success(),
        "Jamendo direct internal URL must fail"
    );
    // Audius redirecting to private IP
    let a_res = client
        .get(format!("{base_sec}/v1/sources/audius/stream/W0NJ0"))
        .bearer_auth(p_sec.key())
        .send()
        .await
        .unwrap();
    assert!(
        !a_res.status().is_success(),
        "Audius redirect to internal IP must fail"
    );
    // Archive stream + download redirecting to private IP
    let arc_tok = pm_sources::archive::track_token("red-set", "one.flac");
    let ar_res = client
        .get(format!("{base_sec}/v1/sources/archive/stream/{arc_tok}"))
        .bearer_auth(p_sec.key())
        .send()
        .await
        .unwrap();
    assert!(
        !ar_res.status().is_success(),
        "Archive redirect to internal IP must fail"
    );
    let dl_res = client
        .post(format!("{base_sec}/v1/sources/archive/downloads"))
        .bearer_auth(p_sec.key())
        .json(&json!({"id": "album:red-set"}))
        .send()
        .await
        .unwrap();
    assert_eq!(dl_res.status(), StatusCode::ACCEPTED);
    for _ in 0..40 {
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        let jobs: Value = client
            .get(format!("{base_sec}/v1/sources/downloads"))
            .bearer_auth(p_sec.key())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if jobs
            .as_array()
            .and_then(|a| a.first())
            .is_some_and(|j| matches!(j["state"].as_str(), Some("done" | "failed")))
        {
            assert_eq!(jobs[0]["state"], "failed", "redirect download must fail: {jobs}");
            break;
        }
    }
    // Cover fetch refuses private/non-https URLs cleanly
    assert!(tokio::task::spawn_blocking(move || {
        pm_sources::download::fetch_cover_blocking(&format!("http://127.0.0.1:{evil_port}/c.png"))
    })
    .await
    .unwrap()
    .is_none());
    assert_eq!(
        evil_hits.load(Ordering::SeqCst),
        0,
        "evil private server must NEVER be contacted by any free-source fetch"
    );
    p_sec.close();

    // 2. Restored Audius queue item: search & item yield self-describing URIs that work on a fresh
    //    Phone (empty in-memory state) for both listens (/v1/library/history) and collections.
    let h = Harness::new().await;
    let aud_id = pm_sources::pages::page_id("https://audius.co/techwipe/ambient-piano-interlude-353852");
    let (st, apg) = h.json(&format!("/v1/item/song/{aud_id}")).await;
    assert_eq!(st, StatusCode::OK);
    let returned_uri = apg["songs"][0]["uri"].as_str().unwrap().to_string();
    assert!(
        pm_sources::pages::page_of_queue_uri(&returned_uri).is_some(),
        "Audius queue URI must be self-describing across restarts, got: {returned_uri}"
    );

    let dir2 = tempfile::tempdir().unwrap();
    let fresh = Phone::open(Config {
        dir: dir2.path().join("phone"),
        cache: dir2.path().join("cache"),
        version: "0.0-test".into(),
        pubky: None,
        tidal: TidalConf::default(),
    })
    .unwrap();
    let (addr2, _) = pm_offline::phone::serve(fresh.clone()).await.unwrap();
    let base2 = format!("http://{addr2}");
    let hist = client
        .post(format!("{base2}/v1/library/history"))
        .bearer_auth(fresh.key())
        .json(&json!({"uri": returned_uri, "duration_ms": 90000, "zone": "browser"}))
        .send()
        .await
        .unwrap();
    assert!(
        hist.status().is_success(),
        "restored Audius listen failed: {}",
        hist.status()
    );
    let from_q = client
        .post(format!("{base2}/v1/playlists/from-queue"))
        .bearer_auth(fresh.key())
        .json(&json!({"uris": [returned_uri], "name": "Restored Audius"}))
        .send()
        .await
        .unwrap();
    assert_eq!(
        from_q.status(),
        StatusCode::OK,
        "restored Audius collection save failed"
    );
    fresh.close();
}
