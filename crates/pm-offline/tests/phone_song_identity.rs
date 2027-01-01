//! PR 1 red tests for song identity merging, play-order metadata, multi-recording ISRC / non-chaining,
//! permanent per-link ISRC caching, hand-made collection duplicate checks, and phone search/shared collections.
//! Uses stand-in TIDAL/Qobuz/Pinakes/MusicBrainz servers only.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use pm_offline::phone::{self, Config, Phone, TidalConf};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const SECRET: &str = "phone-test-token";
const OWNER: &str = "ygjx6qd8ksydh1makdphd3bxu351d9b8waqka8hfg6q7hnqkxexo";

const ISRC_SHARED: &str = "GBSIN0000001";
const ISRC_REMIX: &str = "GBREM0000002";
const ISRC_AMB_A: &str = "GBA000000001";
const ISRC_AMB_B: &str = "GBA000000002";
const ISRC_AMB_C: &str = "GBA000000003";

const REC_1: &str = "11111111-1111-4111-8111-111111111101";
const REC_2: &str = "11111111-1111-4111-8111-111111111102";
const REC_3: &str = "11111111-1111-4111-8111-111111111103";
const REC_4: &str = "11111111-1111-4111-8111-111111111104";
const REC_MB_STALL: &str = "11111111-1111-4111-8111-111111111105";
const REC_MB_EMPTY_ISRC: &str = "11111111-1111-4111-8111-111111111106";
const REC_MISS: &str = "11111111-1111-4111-8111-111111111199";
const ISRC_MISS: &str = "GBNON9999999";

#[derive(Default)]
struct StandIn {
    down: AtomicBool,
    stall_isrc: AtomicBool,
    stall_105_ms: AtomicUsize,
    stall_qobuz_search_once: AtomicBool,
    stall_qobuz_search_always: AtomicBool,
    stall_tidal_search_once: AtomicBool,
    pause_tidal_search: AtomicBool,
    tidal_search_started: tokio::sync::Notify,
    tidal_search_release: tokio::sync::Notify,
    pause_qobuz_search: AtomicBool,
    qobuz_search_started: tokio::sync::Notify,
    qobuz_search_release: tokio::sync::Notify,
    pause_mb_recording: AtomicBool,
    mb_recording_started: tokio::sync::Notify,
    mb_recording_release: tokio::sync::Notify,
    fail_mb_isrc: AtomicBool,
    mb_recording_calls: AtomicUsize,
    tidal_isrc_calls: AtomicUsize,
    tidal_103_calls: AtomicUsize,
    tidal_search_calls: AtomicUsize,
    qobuz_isrc_calls: AtomicUsize,
    qobuz_search_calls: AtomicUsize,
    pinakes_calls: AtomicUsize,
    lookup_uris: Mutex<Vec<String>>,
    lookup_cards: Mutex<Vec<Value>>,
    tag_cards: Mutex<Vec<Value>>,
}

async fn tidal(
    State(s): State<Arc<StandIn>>,
    Path(rest): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    if s.down.load(Ordering::SeqCst) {
        return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"error": "down"}))).into_response();
    }
    if let Some(id) = rest.strip_prefix("tracks/") {
        if s.stall_isrc.load(Ordering::SeqCst) && matches!(id, "101" | "102" | "103") {
            tokio::time::sleep(Duration::from_secs(15)).await;
        }
        if id == "105" || id.starts_with('9') {
            let ms = s.stall_105_ms.load(Ordering::SeqCst);
            if ms > 0 {
                tokio::time::sleep(Duration::from_millis(ms as u64)).await;
            }
        }
        s.tidal_isrc_calls.fetch_add(1, Ordering::SeqCst);
        if id == "103" {
            s.tidal_103_calls.fetch_add(1, Ordering::SeqCst);
        }
        let (title, album, cover, isrc) = match id {
            "101" => ("Dawn Song", "Dawn Single", "1111-1111", Some(ISRC_SHARED)),
            "102" => ("Dawn Song", "Club Remixes", "1111-2222", Some(ISRC_REMIX)),
            "103" => ("Dawn Song", "No ISRC Release", "1111-3333", None),
            "105" => ("Slow Song", "Slow Single", "1111-5555", Some(ISRC_SHARED)),
            "200" => ("Song B", "Album B", "2000-2000", Some("GBEXM0000066")),
            "201" => ("Song A", "Album A", "2001-2001", Some("GBEXM0000066")),
            "202" => ("Song Other", "Album Other", "2002-2002", Some("GBEXM0000067")),
            "301" => ("Chain A", "Album A", "3333-1111", Some(ISRC_AMB_A)),
            "302" => ("Chain B", "Album B", "3333-2222", Some(ISRC_AMB_B)),
            "303" => ("Chain C", "Album C", "3333-3333", Some(ISRC_AMB_C)),
            "11" => (
                "Shared Song",
                "TIDAL Shared Album",
                "1111-0011",
                Some(ISRC_SHARED),
            ),
            _ => ("Other", "Other Album", "9999-9999", None),
        };
        return Json(json!({
            "id": id.parse::<u64>().unwrap_or(1),
            "title": title,
            "duration": 200,
            "isrc": isrc,
            "streamReady": true,
            "audioQuality": "LOSSLESS",
            "album": { "id": 5000 + id.parse::<u64>().unwrap_or(1), "title": album, "cover": cover },
            "artists": [{ "id": 9, "name": "Same Artist" }]
        }))
        .into_response();
    }
    if rest == "search" {
        let nth = s.tidal_search_calls.fetch_add(1, Ordering::SeqCst);
        if s.stall_tidal_search_once.load(Ordering::SeqCst) && nth == 0 {
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
        if s.pause_tidal_search.load(Ordering::SeqCst) {
            s.tidal_search_started.notify_one();
            s.tidal_search_release.notified().await;
        }
        let term = q.get("query").map(String::as_str).unwrap_or("");
        if term == "GBUNF0000098" {
            tokio::time::sleep(Duration::from_secs(6)).await;
        }
        let items = if term == ISRC_SHARED || term.contains("Dawn") {
            vec![json!({
                "id": 101,
                "title": "Dawn Song",
                "duration": 200,
                "isrc": ISRC_SHARED,
                "streamReady": true,
                "audioQuality": "LOSSLESS",
                "album": { "id": 5101, "title": "Dawn Single", "cover": "1111-1111" },
                "artists": [{ "id": 9, "name": "Same Artist" }]
            })]
        } else if term.contains("Remix") {
            vec![json!({
                "id": 102,
                "title": "Dawn Song",
                "duration": 200,
                "isrc": ISRC_REMIX,
                "streamReady": true,
                "audioQuality": "LOSSLESS",
                "album": { "id": 5102, "title": "Club Remixes", "cover": "1111-2222" },
                "artists": [{ "id": 9, "name": "Same Artist" }]
            })]
        } else if matches!(
            term,
            "GBA000000001"
                | "GBAMB0000055"
                | "GBDTA0000077"
                | "GBEXM0000066"
                | "GBEXM0000067"
                | "GBSTL0000099"
                | "GBSGL0000071"
                | "GBSGL0000072"
                | "GBUNR0000088"
                | "GBUNR0000089"
                | "GBMBE0000091"
        ) {
            vec![json!({
                "id": 499,
                "title": "Wrong Network Match",
                "duration": 250,
                "isrc": term,
                "streamReady": true,
                "audioQuality": "LOSSLESS",
                "album": { "id": 5499, "title": "Wrong Network Album", "cover": "4999-4999" },
                "artists": [{ "id": 99, "name": "Wrong Artist" }]
            })]
        } else {
            Vec::new()
        };
        return Json(json!({
            "artists": { "items": [] },
            "albums": { "items": [] },
            "tracks": { "items": items }
        }))
        .into_response();
    }
    (StatusCode::NOT_FOUND, Json(json!({}))).into_response()
}

async fn qobuz(
    State(s): State<Arc<StandIn>>,
    Path(rest): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    if s.down.load(Ordering::SeqCst) {
        return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"error": "down"}))).into_response();
    }
    if rest == "track/get" {
        s.qobuz_isrc_calls.fetch_add(1, Ordering::SeqCst);
        let id = q.get("track_id").map(String::as_str).unwrap_or("");
        let (title, album, img, isrc) = match id {
            "201" => (
                "Dawn Song",
                "Complete Album",
                "https://static.qobuz.com/images/covers/20/20/2020_600.jpg",
                Some(ISRC_SHARED),
            ),
            "203" => (
                "Dawn Song",
                "Another Unmatched Album",
                "https://static.qobuz.com/images/covers/20/23/2023_600.jpg",
                None,
            ),
            "401" => (
                "Chain A Qobuz",
                "Album A Qobuz",
                "https://static.qobuz.com/images/covers/40/01/4001_600.jpg",
                Some(ISRC_AMB_A),
            ),
            "551" => (
                "Shared Song",
                "Qobuz Shared Album",
                "https://static.qobuz.com/images/covers/55/51/5551_600.jpg",
                Some(ISRC_SHARED),
            ),
            _ => (
                "Other Q",
                "Other Q Album",
                "https://static.qobuz.com/images/covers/00/00/0000_600.jpg",
                None,
            ),
        };
        return Json(json!({
            "id": id.parse::<u64>().unwrap_or(1),
            "title": title,
            "duration": 200,
            "isrc": isrc,
            "streamable": true,
            "performer": { "id": 7, "name": "Same Artist" },
            "album": {
                "id": format!("qa-{id}"),
                "title": album,
                "image": { "large": img }
            }
        }))
        .into_response();
    }
    if rest == "track/search" {
        let nth = s.qobuz_search_calls.fetch_add(1, Ordering::SeqCst);
        if s.stall_qobuz_search_always.load(Ordering::SeqCst)
            || (s.stall_qobuz_search_once.load(Ordering::SeqCst) && nth == 0)
        {
            tokio::time::sleep(Duration::from_secs(10)).await;
        }
        if s.pause_qobuz_search.load(Ordering::SeqCst) {
            s.qobuz_search_started.notify_one();
            s.qobuz_search_release.notified().await;
        }
        let query = q.get("query").map(String::as_str).unwrap_or("");
        let items = if query == ISRC_SHARED || query.contains("Dawn") {
            vec![json!({
                "id": 551,
                "title": if query == ISRC_SHARED { "Shared Song" } else { "Dawn Song" },
                "duration": 200,
                "isrc": ISRC_SHARED,
                "streamable": true,
                "performer": { "id": 7, "name": "Same Artist" },
                "album": {
                    "id": "qa-551",
                    "title": "Qobuz Shared Album",
                    "image": { "large": "https://static.qobuz.com/images/covers/55/51/5551_600.jpg" }
                }
            })]
        } else if matches!(
            query,
            "GBA000000001"
                | "GBAMB0000055"
                | "GBDTA0000077"
                | "GBEXM0000066"
                | "GBEXM0000067"
                | "GBSTL0000099"
                | "GBSGL0000071"
                | "GBSGL0000072"
                | "GBUNR0000088"
                | "GBUNR0000089"
                | "GBMBE0000091"
        ) {
            vec![json!({
                "id": 599,
                "title": "Wrong Qobuz Match",
                "duration": 250,
                "isrc": query,
                "streamable": true,
                "performer": { "id": 99, "name": "Wrong Artist" },
                "album": {
                    "id": "qa-599",
                    "title": "Wrong Qobuz Album",
                    "image": { "large": "https://static.qobuz.com/images/covers/59/99/5999_600.jpg" }
                }
            })]
        } else {
            Vec::new()
        };
        return Json(json!({ "tracks": { "items": items } })).into_response();
    }
    (StatusCode::NOT_FOUND, Json(json!({}))).into_response()
}

async fn mb(State(s): State<Arc<StandIn>>, Path(rest): Path<String>) -> Response {
    if let Some(mbid) = rest.strip_prefix("recording/") {
        s.mb_recording_calls.fetch_add(1, Ordering::SeqCst);
        if s.pause_mb_recording.load(Ordering::SeqCst) {
            s.mb_recording_started.notify_one();
            s.mb_recording_release.notified().await;
        }
        let (title, isrcs): (&str, Vec<&str>) = match mbid {
            REC_1 => ("Dawn Song", vec![ISRC_SHARED]),
            REC_2 => ("Dawn Song (Remix)", vec![ISRC_REMIX]),
            REC_MB_STALL => ("Stalled MB Song", vec!["GBMBS0000073"]),
            REC_MB_EMPTY_ISRC => ("Unverified MB Song", vec!["GBMBE0000091"]),
            REC_MISS => ("Missing Track", vec![ISRC_MISS]),
            _ => return (StatusCode::NOT_FOUND, Json(json!({}))).into_response(),
        };
        return Json(json!({
            "id": mbid,
            "title": title,
            "length": 200_000,
            "isrcs": isrcs,
            "artist-credit": [{ "artist": { "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "name": "Same Artist" } }],
            "releases": [{ "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "title": "Complete Album" }]
        }))
        .into_response();
    }
    if rest == "isrc/GBMBE0000091" && s.fail_mb_isrc.load(Ordering::SeqCst) {
        return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({}))).into_response();
    }
    let recs: Vec<&str> = match rest.as_str() {
        "isrc/GBSIN0000001" => vec![REC_1],
        "isrc/GBREM0000002" => vec![REC_2],
        "isrc/GBA000000001" | "isrc/GBEXM0000066" => vec![REC_1, REC_2],
        "isrc/GBA000000002" => vec![REC_2, REC_3],
        "isrc/GBA000000003" => vec![REC_3, REC_4],
        _ => vec![],
    };
    let body: Vec<Value> = recs
        .into_iter()
        .map(|id| {
            json!({
                "id": id,
                "title": "MB Title",
                "artist-credit": [{ "artist": { "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "name": "Same Artist" } }]
            })
        })
        .collect();
    Json(json!({ "recordings": body })).into_response()
}

async fn pinakes_search(State(s): State<Arc<StandIn>>) -> Response {
    s.pinakes_calls.fetch_add(1, Ordering::SeqCst);
    let items = s.tag_cards.lock().unwrap().clone();
    Json(json!({
        "items": items,
        "facets": { "tags": [] }
    }))
    .into_response()
}

async fn pinakes_lookup(State(s): State<Arc<StandIn>>, Json(body): Json<Value>) -> Response {
    s.pinakes_calls.fetch_add(1, Ordering::SeqCst);
    if let Some(arr) = body["uris"].as_array() {
        let mut g = s.lookup_uris.lock().unwrap();
        for u in arr.iter().filter_map(|v| v.as_str()) {
            g.push(u.to_string());
        }
    }
    let cards = s.lookup_cards.lock().unwrap().clone();
    Json(Value::Array(cards)).into_response()
}

async fn pinakes_by_uri(State(s): State<Arc<StandIn>>, Query(q): Query<HashMap<String, String>>) -> Response {
    s.pinakes_calls.fetch_add(1, Ordering::SeqCst);
    if let Some(u) = q.get("uri") {
        s.lookup_uris.lock().unwrap().push(u.clone());
    }
    (StatusCode::NOT_FOUND, Json(json!({}))).into_response()
}

struct Fx {
    _dir: tempfile::TempDir,
    _qobuz: tokio::sync::MutexGuard<'static, ()>,
    phone: Arc<Phone>,
    base: String,
    mock_base: String,
    stand: Arc<StandIn>,
}

impl Fx {
    async fn new(dir: tempfile::TempDir) -> Self {
        let lock = pm_sources::qobuz::API_TEST_LOCK.lock().await;
        let stand = Arc::new(StandIn::default());
        let app = Router::new()
            .route("/tidal/{*path}", get(tidal))
            .route("/qobuz/{*path}", get(qobuz))
            .route("/ws/2/{*path}", get(mb))
            .route("/v1/search", get(pinakes_search))
            .route("/v1/resources/lookup", axum::routing::post(pinakes_lookup))
            .route("/v1/resources/by-uri", get(pinakes_by_uri))
            .route(
                "/v1/info",
                get(|| async { Json(json!({"version": "0.2.0", "catalogue": false})) }),
            )
            .with_state(stand.clone());
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let there = format!("http://{}", l.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        pm_sources::qobuz::set_api_base(&format!("{there}/qobuz"));

        let phone = Phone::open(Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "0.0.0-test".into(),
            pubky: Some(OWNER.into()),
            tidal: TidalConf {
                auth_base: there.clone(),
                login_base: there.clone(),
                v1_base: format!("{there}/tidal"),
                browser: None,
                device: None,
            },
        })
        .unwrap();
        phone.set_pinakes_base(&there);
        phone.set_musicbrainz_base(&format!("{there}/ws/2"));

        let keep = |key: &str, v: Value| phone.store().put(key, Some(&v.to_string())).unwrap();
        keep(
            pm_sources::tidal::full::STATE_KEY,
            serde_json::to_value(pm_sources::tidal::full::ModeState {
                enabled: true,
                session: Some(pm_sources::tidal::full::Session {
                    access_token: SECRET.into(),
                    expires_at: pm_sources::now_unix() + 3600,
                    country: "CH".into(),
                    user_id: Some("42".into()),
                    ..Default::default()
                }),
                ..Default::default()
            })
            .unwrap(),
        );
        keep(
            pm_sources::qobuz::APP_KEY,
            json!({"id": "app1", "secret": "sec1", "from": "test"}),
        );
        keep(
            pm_sources::qobuz::STATE_KEY,
            json!({"enabled": true, "quality": "cd", "session": {"token": SECRET, "user_id": "99"}}),
        );
        let (addr, _task) = phone::serve(phone.clone()).await.unwrap();
        Self {
            _dir: dir,
            _qobuz: lock,
            phone,
            base: format!("http://127.0.0.1:{}", addr.port()),
            mock_base: there,
            stand,
        }
    }

    async fn req(&self, method: &str, path: &str, body: Option<Value>) -> (u16, Value) {
        let client = reqwest::Client::new();
        let url = format!("{}{path}", self.base);
        let mut rb = match method {
            "GET" => client.get(&url),
            "POST" => client.post(&url),
            "PUT" => client.put(&url),
            "DELETE" => client.delete(&url),
            _ => panic!("method {method}"),
        }
        .bearer_auth(self.phone.key())
        .timeout(Duration::from_secs(10));
        if let Some(b) = body {
            rb = rb.json(&b);
        }
        let r = rb.send().await.unwrap();
        let st = r.status().as_u16();
        let text = r.text().await.unwrap();
        (st, serde_json::from_str(&text).unwrap_or(Value::Null))
    }

    async fn search_hits(&self, q: &str, scope: &str) -> Vec<Value> {
        let client = reqwest::Client::new();
        let r = client
            .get(format!("{}/v1/search", self.base))
            .query(&[("q", q), ("in", scope)])
            .bearer_auth(self.phone.key())
            .timeout(Duration::from_secs(10))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().as_u16(), 200);
        let text = r.text().await.unwrap();
        let mut hits = Vec::new();
        for line in text.lines().filter(|l| !l.trim().is_empty()) {
            let v: Value = serde_json::from_str(line).unwrap();
            if v["status"] == "ok" {
                if let Some(arr) = v["hits"].as_array() {
                    hits.extend(arr.iter().cloned());
                }
            }
        }
        hits
    }
}

#[tokio::test]
async fn phone_smart_tag_page_bookmarks_search_and_collections_follow_song_identity() {
    let dir = tempfile::tempdir().unwrap();
    let fx = Fx::new(dir).await;
    let (st, _) = fx
        .req(
            "PUT",
            "/v1/tags/suggested/settings",
            Some(json!({ "enabled": false })),
        )
        .await;
    assert_eq!(st, 200);

    // Seed Bookmarks & Tags directly (suggested tags OFF on catalogue — ISRC resolution must still work!).
    let tidal_single = "https://tidal.com/track/101";
    let qobuz_album = "https://open.qobuz.com/track/201";
    let tidal_remix = "https://tidal.com/track/102";
    let tidal_no_isrc = "https://tidal.com/track/103";
    let qobuz_no_isrc = "https://open.qobuz.com/track/203";

    for (uri, label) in [
        (tidal_single, "night"),
        (qobuz_album, "night"),
        (qobuz_album, "qobuzonly"),
        (tidal_remix, "night"),
        (tidal_no_isrc, "night"),
        (qobuz_no_isrc, "night"),
    ] {
        let (st, b) = fx
            .req("PUT", "/v1/tags", Some(json!({ "uri": uri, "label": label })))
            .await;
        assert_eq!(st, 200, "put tag: {b}");
    }
    for uri in [tidal_single, qobuz_album] {
        let (st, b) = fx.req("PUT", "/v1/favourites", Some(json!({ "uri": uri }))).await;
        assert_eq!(st, 200, "put fav: {b}");
    }

    // Qobuz first in play order.
    let (st, po) = fx
        .req(
            "PUT",
            "/v1/play-order",
            Some(json!({ "order": ["qobuz", "tidal"] })),
        )
        .await;
    assert_eq!(st, 200, "{po}");

    // Warm link ISRCs via Bookmarks /describe (also must persist for good even with suggested disabled!).
    let (st, desc) = fx
        .req(
            "POST",
            "/v1/discover/describe",
            Some(json!({ "uris": [tidal_single, qobuz_album, tidal_remix, tidal_no_isrc, qobuz_no_isrc] })),
        )
        .await;
    assert_eq!(st, 200, "{desc}");

    // Create smart collection on "me" reach for tag "night" — NEVER queries Pinakes & settles without retry storms!
    fx.stand.pinakes_calls.store(0, Ordering::SeqCst);
    let (st, created) = fx
        .req(
            "POST",
            "/v1/smart",
            Some(json!({ "name": "Night", "reach": "me", "tags": ["night"] })),
        )
        .await;
    assert!(st == 200 || st == 201, "{created}");
    let sid = created["id"].as_str().unwrap().to_string();

    // Wait briefly if background ISRC resolve is still running.
    let mut tracks_resp = Value::Null;
    for _ in 0..30 {
        let (st, v) = fx.req("GET", &format!("/v1/smart/{sid}/tracks"), None).await;
        assert_eq!(st, 200, "{v}");
        tracks_resp = v;
        if tracks_resp["items"].as_array().is_some_and(|a| a.len() == 4)
            && !tracks_resp["identity_pending"].as_bool().unwrap_or(false)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(
        fx.stand.pinakes_calls.load(Ordering::SeqCst),
        0,
        "reach=me smart collection must never call Pinakes: {:?}",
        *fx.stand.lookup_uris.lock().unwrap()
    );
    let calls_103 = fx.stand.tidal_103_calls.load(Ordering::SeqCst);
    for _ in 0..3 {
        let (_, _) = fx.req("GET", &format!("/v1/smart/{sid}/tracks"), None).await;
        tokio::time::sleep(Duration::from_millis(60)).await;
    }
    assert_eq!(
        fx.stand.tidal_103_calls.load(Ordering::SeqCst),
        calls_103,
        "no-ISRC track 103 must not trigger retry storm"
    );
    let items = tracks_resp["items"].as_array().unwrap();
    // Expect 4 rows: (101 + 201 joined!), (102 remix separate!), (103 no-ISRC separate!), (203 no-ISRC separate!).
    // Title+artist ("Dawn Song" by "Same Artist") must NEVER join 102/103/203!
    assert_eq!(
        items.len(),
        4,
        "single+album join; remix & no-ISRC stay separate: {tracks_resp}"
    );
    let merged = items
        .iter()
        .find(|it| {
            it["tags"]
                .as_array()
                .is_some_and(|t| t.iter().any(|x| x == "qobuzonly"))
        })
        .expect("merged item carries joined tag #qobuzonly");
    assert_eq!(merged["plays_from"]["service"], "qobuz", "{merged}");
    assert_eq!(merged["album"], "Complete Album", "{merged}");
    assert_eq!(
        merged["image"], "https://static.qobuz.com/images/covers/20/20/2020_600.jpg",
        "{merged}"
    );
    let src_names: Vec<&str> = merged["sources"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v["service"].as_str())
        .collect();
    assert!(
        src_names.contains(&"qobuz") && src_names.contains(&"tidal"),
        "{merged}"
    );
    let mut tag_list: Vec<String> = merged["tags"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|x| x.as_str().map(str::to_string))
        .collect();
    tag_list.sort();
    assert_eq!(tag_list, vec!["night", "qobuzonly"]);

    // Flip play order to TIDAL first -> cover and album must flip to TIDAL's ("Dawn Single", TIDAL image).
    let (st, _) = fx
        .req(
            "PUT",
            "/v1/play-order",
            Some(json!({ "order": ["tidal", "qobuz"] })),
        )
        .await;
    assert_eq!(st, 200);
    // Shut down TIDAL/Qobuz mock servers: cached ISRCs must keep merging offline!
    fx.stand.down.store(true, Ordering::SeqCst);
    let (st, tracks_after) = fx.req("GET", &format!("/v1/smart/{sid}/tracks"), None).await;
    assert_eq!(st, 200, "{tracks_after}");
    let merged2 = tracks_after["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|it| {
            it["tags"]
                .as_array()
                .is_some_and(|t| t.iter().any(|x| x == "qobuzonly"))
        })
        .unwrap();
    assert_eq!(merged2["plays_from"]["service"], "tidal", "{merged2}");
    assert_eq!(merged2["album"], "Dawn Single", "{merged2}");
    assert!(
        merged2["image"].as_str().is_some_and(|u| u.contains("1111/1111")),
        "cover follows winner TIDAL: {merged2}"
    );
    fx.stand.down.store(false, Ordering::SeqCst);

    // Bookmarks (/v1/favourites): newly saved single & album join to one ADR 0001 bookmark on save,
    // and legacy raw bookmarks still stay unmerged by default, coalesce with ?merge=1, and NEVER query Pinakes!
    fx.stand.pinakes_calls.store(0, Ordering::SeqCst);
    let (st, favs_saved) = fx.req("GET", "/v1/favourites", None).await;
    assert_eq!(st, 200, "{favs_saved}");
    assert_eq!(
        favs_saved["uris"],
        json!([format!("https://musicbrainz.org/recording/{REC_1}")]),
        "ADR 0001 joined both new bookmarks on save: {favs_saved}"
    );
    let (st, _) = fx
        .req(
            "DELETE",
            &format!("/v1/favourites?uri=https%3A%2F%2Fmusicbrainz.org%2Frecording%2F{REC_1}"),
            None,
        )
        .await;
    assert_eq!(st, 200);
    // Simulate legacy unmerged bookmarks stored while streaming lookups were down:
    fx.stand.down.store(true, Ordering::SeqCst);
    let legacy_t = "https://tidal.com/track/11";
    let (st, _) = fx
        .req("PUT", "/v1/favourites", Some(json!({ "uri": legacy_t })))
        .await;
    assert_eq!(st, 200);
    fx.stand.down.store(false, Ordering::SeqCst);
    let legacy_q = "https://open.qobuz.com/track/551";
    fx.stand.down.store(true, Ordering::SeqCst);
    let (st, _) = fx
        .req("PUT", "/v1/favourites", Some(json!({ "uri": legacy_q })))
        .await;
    assert_eq!(st, 200);
    fx.stand.down.store(false, Ordering::SeqCst);
    let (st, _) = fx
        .req(
            "POST",
            "/v1/discover/describe",
            Some(json!({ "uris": [legacy_t, legacy_q] })),
        )
        .await;
    assert_eq!(st, 200);
    let (st, favs_legacy) = fx.req("GET", "/v1/favourites", None).await;
    assert_eq!(st, 200, "{favs_legacy}");
    assert_eq!(
        favs_legacy["other"].as_array().unwrap().len(),
        2,
        "unmerged default keeps both legacy entries: {favs_legacy}"
    );
    assert!(favs_legacy["groups"].is_null(), "{favs_legacy}");
    let (st, favs) = fx.req("GET", "/v1/favourites?merge=1", None).await;
    assert_eq!(st, 200, "{favs}");
    assert_eq!(
        favs["other"].as_array().unwrap().len(),
        1,
        "merged in other: {favs}"
    );
    assert_eq!(
        favs["uris"].as_array().unwrap().len(),
        2,
        "both URIs kept for heart check: {favs}"
    );
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(
        fx.stand.pinakes_calls.load(Ordering::SeqCst),
        0,
        "favourites must never query Pinakes"
    );

    // Tag page (/v1/home/tag?labels=dub): two Pinakes cards sharing ISRC merge & follow play order (Qobuz first).
    let (st, _) = fx
        .req(
            "PUT",
            "/v1/play-order",
            Some(json!({ "order": ["qobuz", "tidal"] })),
        )
        .await;
    assert_eq!(st, 200);
    *fx.stand.tag_cards.lock().unwrap() = vec![
        json!({
            "id": "pk-1",
            "uri": tidal_single,
            "status": "ok",
            "type": "MusicRecording",
            "name": "Dawn Song",
            "artist": "Same Artist",
            "album": "Dawn Single",
            "image": "https://resources.tidal.com/images/1111/1111/640x640.jpg",
            "isrc": ISRC_SHARED,
            "site": "TIDAL",
            "also_on": []
        }),
        json!({
            "id": "pk-2",
            "uri": qobuz_album,
            "status": "ok",
            "type": "MusicRecording",
            "name": "Dawn Song",
            "artist": "Same Artist",
            "album": "Complete Album",
            "image": "https://static.qobuz.com/images/covers/20/20/2020_600.jpg",
            "isrc": ISRC_SHARED,
            "site": "Qobuz",
            "also_on": []
        }),
        json!({
            "id": "pk-3",
            "uri": tidal_remix,
            "status": "ok",
            "type": "MusicRecording",
            "name": "Dawn Song",
            "artist": "Same Artist",
            "isrc": ISRC_REMIX,
            "site": "TIDAL",
            "also_on": []
        }),
    ];
    let (st, tag_pg) = fx.req("GET", "/v1/home/tag?labels=dub", None).await;
    assert_eq!(st, 200, "{tag_pg}");
    let tag_items = tag_pg["items"].as_array().unwrap();
    assert_eq!(
        tag_items.len(),
        2,
        "ISRC cards merge, remix stays separate: {tag_pg}"
    );
    assert_eq!(tag_items[0]["plays_from"]["service"], "qobuz", "{tag_pg}");
    assert_eq!(tag_items[0]["album"], "Complete Album", "{tag_pg}");

    // Hand-made collection (on `fx`, no local phone file overriding streaming services):
    // two entries stay two; Add reports already_in and GET ?has_ reports already_has,
    // and play-from resolves TIDAL link -> Qobuz when Qobuz is first in order!
    let (st, pl) = fx
        .req(
            "POST",
            "/v1/playlists",
            Some(json!({
                "name": "Hand",
                "uris": [tidal_single],
                "sources": [{ "service": "auto" }]
            })),
        )
        .await;
    assert_eq!(st, 200, "{pl}");
    let pid = pl["summary"]["id"].as_str().unwrap().to_string();
    fx.req(
        "POST",
        "/v1/discover/describe",
        Some(json!({ "uris": [tidal_single, qobuz_album] })),
    )
    .await;
    let (st, plist) = fx
        .req(
            "GET",
            "/v1/playlists?has_uri=https%3A%2F%2Fopen.qobuz.com%2Ftrack%2F201",
            None,
        )
        .await;
    assert_eq!(st, 200, "{plist}");
    assert_eq!(plist[0]["already_has"], true, "{plist}");
    let (st, added) = fx
        .req(
            "POST",
            &format!("/v1/playlists/{pid}/items"),
            Some(json!({ "uris": [qobuz_album] })),
        )
        .await;
    assert_eq!(st, 200, "{added}");
    assert_eq!(
        added["playlist"]["items"].as_array().unwrap().len(),
        2,
        "two entries stay two: {added}"
    );
    assert_eq!(
        added["already_in"], 1,
        "Add says it was already in the collection: {added}"
    );

    // Play-from on a private collection must NEVER query Pinakes and plays from Qobuz in play order!
    fx.stand.pinakes_calls.store(0, Ordering::SeqCst);
    let (st, pf) = fx
        .req("GET", &format!("/v1/playlists/{pid}/play-from"), None)
        .await;
    assert_eq!(st, 200, "{pf}");
    assert_eq!(pf["items"][0]["plays_from"]["service"], "qobuz", "{pf}");
    assert_eq!(pf["items"][0]["stream_uri"], "qobuz:track:201", "{pf}");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        fx.stand.pinakes_calls.load(Ordering::SeqCst),
        0,
        "private play-from must never query Pinakes: {:?}",
        *fx.stand.lookup_uris.lock().unwrap()
    );

    // Release API_TEST_LOCK held by `fx` before opening a second test instance.
    fx.phone.close();
    drop(fx);

    // Seed a local phone song (`music/songs.json`) with recording MBID REC_1; phone search must emit keys!
    let song_dir = tempfile::tempdir().unwrap();
    let p_dir = song_dir.path().to_path_buf();
    std::fs::create_dir_all(p_dir.join("music")).unwrap();
    std::fs::write(
        p_dir.join("music/songs.json"),
        serde_json::to_vec(&vec![pm_offline::phone::songs::Song {
            id: 1,
            file: "1-dawn.flac".into(),
            title: "Dawn Song".into(),
            artists: vec!["Same Artist".into()],
            album: Some("Phone Album".into()),
            album_artist: Some("Same Artist".into()),
            year: Some(2025),
            track_no: Some(1),
            disc_no: None,
            duration_ms: Some(200_000),
            container: "flac".into(),
            format: pm_model::AudioFormat::pcm(44_100, 16, 2),
            bytes: 100,
            cover: None,
            canonical: Some(format!("https://musicbrainz.org/recording/{REC_1}")),
        }])
        .unwrap(),
    )
    .unwrap();
    let fx_search = Fx::new(song_dir).await;
    fx_search
        .req(
            "PUT",
            "/v1/play-order",
            Some(json!({ "order": ["qobuz", "tidal"] })),
        )
        .await;

    let mut lib_keys: Vec<String> = Vec::new();
    let client = reqwest::Client::new();
    let body = client
        .get(format!("{}/v1/search?q=Dawn", fx_search.base))
        .bearer_auth(fx_search.phone.key())
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    for line in body.lines().filter(|l| !l.trim().is_empty()) {
        let v: Value = serde_json::from_str(line).unwrap();
        if v["source"] == "library" {
            if let Some(hit) = v["hits"].as_array().and_then(|h| h.first()) {
                lib_keys = hit["keys"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|x| x.as_str().map(str::to_string))
                    .collect();
            }
        }
    }
    assert!(
        lib_keys.iter().any(|k| k == &format!("mb:{REC_1}")),
        "phone search library hit must emit exact mb key: {lib_keys:?}"
    );
    fx_search.phone.close();
}

#[tokio::test]
async fn phone_multi_recording_isrc_and_chaining_stay_separate_and_slow_isrc_does_not_block() {
    let dir = tempfile::tempdir().unwrap();
    let fx = Fx::new(dir).await;

    // Stall TIDAL 101 to verify opening smart collection never holds up the page!
    fx.stand.stall_isrc.store(true, Ordering::SeqCst);
    fx.req(
        "PUT",
        "/v1/tags",
        Some(json!({ "uri": "https://tidal.com/track/101", "label": "slow" })),
    )
    .await;
    let (st, sc) = fx
        .req(
            "POST",
            "/v1/smart",
            Some(json!({ "name": "Slow", "reach": "me", "tags": ["slow"] })),
        )
        .await;
    assert!(st == 200 || st == 201, "{sc}");
    let t0 = Instant::now();
    let (st, body) = fx
        .req(
            "GET",
            &format!("/v1/smart/{}/tracks", sc["id"].as_str().unwrap()),
            None,
        )
        .await;
    assert_eq!(st, 200, "{body}");
    assert!(
        t0.elapsed() < Duration::from_secs(2),
        "page must return immediately without waiting for slow ISRC: {:?}",
        t0.elapsed()
    );
    fx.stand.stall_isrc.store(false, Ordering::SeqCst);

    // Chaining test: A -> [R1, R2], B -> [R2, R3], C -> [R3, R4] plus Qobuz 401 -> A (same ambiguous ISRC!).
    let u_a = "https://tidal.com/track/301";
    let u_b = "https://tidal.com/track/302";
    let u_c = "https://tidal.com/track/303";
    let u_a2 = "https://open.qobuz.com/track/401";
    let u_r1 = format!("https://musicbrainz.org/recording/{REC_1}");
    for (u, l) in [
        (u_a, "chain"),
        (u_a, "onlya"),
        (u_a2, "chain"),
        (u_b, "chain"),
        (u_c, "chain"),
        (&u_r1, "chain"),
    ] {
        fx.req("PUT", "/v1/tags", Some(json!({ "uri": u, "label": l })))
            .await;
    }
    fx.req(
        "POST",
        "/v1/discover/describe",
        Some(json!({ "uris": [u_a, u_b, u_c, u_a2] })),
    )
    .await;
    let (st, sc2) = fx
        .req(
            "POST",
            "/v1/smart",
            Some(json!({ "name": "Chain", "reach": "me", "tags": ["chain"] })),
        )
        .await;
    assert!(st == 200 || st == 201, "{sc2}");
    let sid2 = sc2["id"].as_str().unwrap().to_string();
    let mut res = Value::Null;
    for _ in 0..30 {
        let (_, v) = fx.req("GET", &format!("/v1/smart/{sid2}/tracks"), None).await;
        res = v;
        if res["items"].as_array().is_some_and(|a| a.len() == 4)
            && !res["identity_pending"].as_bool().unwrap_or(false)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(120)).await;
    }
    assert!(
        !res["identity_pending"].as_bool().unwrap_or(false),
        "background identity lookup must finish before asserting non-chaining: {res}"
    );
    let items = res["items"].as_array().unwrap();
    // u_a + u_a2 join via shared ISRC_AMB_A (=1); u_b (=1); u_c (=1); u_r1 (=1) => 4 songs total!
    // Tag "onlya" appears ONLY on the A row, NEVER on B, C, or R1!
    assert_eq!(
        items.len(),
        4,
        "chaining / multi-recording ISRC must not merge B, C, or R1: {res}"
    );
    let with_onlya: Vec<_> = items
        .iter()
        .filter(|it| {
            it["tags"]
                .as_array()
                .is_some_and(|t| t.iter().any(|x| x == "onlya"))
        })
        .collect();
    assert_eq!(with_onlya.len(), 1, "only A carries #onlya: {res}");

    // Bounded play-from timeout test: hanging streaming items must fall back on save and report `identity_pending`.
    fx.stand.stall_isrc.store(true, Ordering::SeqCst);
    let (st, slow_pl) = fx
        .req(
            "POST",
            "/v1/playlists",
            Some(json!({
                "name": "SlowPF",
                "uris": [
                    "https://tidal.com/track/101",
                    "https://tidal.com/track/102",
                    "https://tidal.com/track/103"
                ]
            })),
        )
        .await;
    assert_eq!(st, 200, "{slow_pl}");
    let slow_pid = slow_pl["summary"]["id"].as_str().unwrap().to_string();
    let pf_t0 = Instant::now();
    let (st, slow_pf) = fx
        .req("GET", &format!("/v1/playlists/{slow_pid}/play-from"), None)
        .await;
    assert_eq!(st, 200, "{slow_pf}");
    assert!(
        pf_t0.elapsed() < Duration::from_secs(6),
        "play-from must enforce bounded overall deadline ({:?})",
        pf_t0.elapsed()
    );
    assert_eq!(
        slow_pf["identity_pending"], true,
        "timed-out play-from resolution reports identity_pending: {slow_pf}"
    );
    fx.stand.stall_isrc.store(false, Ordering::SeqCst);

    // Flush & reopen `isrc-cache.json` across restarts with streaming/MB down:
    // phone smart collection STILL merges u_a+u_a2 and keeps B, C, R1 separate!
    fx.phone.close();
    let saved_path = fx.phone.dir().to_path_buf();
    assert!(
        saved_path.join("isrc-cache.json").exists(),
        "isrc-cache.json persisted on close"
    );
    let persist_dir = tempfile::tempdir().unwrap();
    let copy_opt = |name: &str| {
        let p = saved_path.join(name);
        if p.exists() {
            std::fs::copy(&p, persist_dir.path().join(name)).unwrap();
        }
    };
    copy_opt("data.json");
    copy_opt("isrc-cache.json");
    drop(fx);
    let fx_reopen = Fx::new(persist_dir).await;
    fx_reopen.stand.down.store(true, Ordering::SeqCst);
    let (st, persisted_res) = fx_reopen
        .req("GET", &format!("/v1/smart/{sid2}/tracks"), None)
        .await;
    assert_eq!(st, 200, "{persisted_res}");
    assert_eq!(
        persisted_res["items"].as_array().unwrap().len(),
        4,
        "reopened cache keeps exact 4-row grouping offline: {persisted_res}"
    );
    fx_reopen.phone.close();
}

#[tokio::test]
async fn phone_smart_reach_privacy_cached_isrc_stall_ambig_cache_and_probe_retry() {
    let dir = tempfile::tempdir().unwrap();
    let fx = Fx::new(dir).await;

    // 1. Personal bookmarks, selected tags, and private pins (including non-service MBID URLs)
    // on reach="me", reach="all", AND reach="suggested" must NEVER send personal URIs to Pinakes.
    let priv_bm = "https://tidal.com/track/887766";
    let priv_pin = "https://tidal.com/track/998877";
    let priv_non_svc_pin = "https://musicbrainz.org/recording/51111111-1111-4111-8111-111111111101";
    let (st, _) = fx
        .req("PUT", "/v1/favourites", Some(json!({ "uri": priv_bm })))
        .await;
    assert_eq!(st, 200);
    for lbl in ["ambient", "privtag"] {
        let (st, _) = fx
            .req("PUT", "/v1/tags", Some(json!({ "uri": priv_bm, "label": lbl })))
            .await;
        assert_eq!(st, 200);
    }
    fx.stand.pinakes_calls.store(0, Ordering::SeqCst);
    fx.stand.lookup_uris.lock().unwrap().clear();
    let (st, sc_me_pin) = fx
        .req(
            "POST",
            "/v1/smart",
            Some(json!({
                "name": "MePrivPins",
                "reach": "me",
                "tags": ["privtag"],
                "pinned": [priv_pin, priv_non_svc_pin]
            })),
        )
        .await;
    assert!(st == 200 || st == 201, "{sc_me_pin}");
    let (st, _) = fx
        .req(
            "GET",
            &format!("/v1/smart/{}/tracks", sc_me_pin["id"].as_str().unwrap()),
            None,
        )
        .await;
    assert_eq!(st, 200);
    let (st, sc_all) = fx
        .req(
            "POST",
            "/v1/smart",
            Some(json!({
                "name": "AllPrivBm",
                "reach": "all",
                "tags": ["privtag"],
                "rules": [{"field": "bookmark", "op": "is", "value": true}],
                "pinned": [priv_pin, priv_non_svc_pin]
            })),
        )
        .await;
    assert!(st == 200 || st == 201, "{sc_all}");
    let all_id = sc_all["id"].as_str().unwrap().to_string();
    let (st, _) = fx.req("GET", &format!("/v1/smart/{all_id}/tracks"), None).await;
    assert_eq!(st, 200);
    let (st, sc_sug) = fx
        .req(
            "POST",
            "/v1/smart",
            Some(json!({
                "name": "SugPriv",
                "reach": "suggested",
                "tags": ["ambient"]
            })),
        )
        .await;
    assert!(st == 200 || st == 201, "{sc_sug}");
    let sug_id = sc_sug["id"].as_str().unwrap().to_string();
    let (st, _) = fx.req("GET", &format!("/v1/smart/{sug_id}/tracks"), None).await;
    assert_eq!(st, 200);
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(
        fx.stand.pinakes_calls.load(Ordering::SeqCst),
        0,
        "personal bookmark/selected-tag/pin URIs must never call Pinakes: {:?}",
        *fx.stand.lookup_uris.lock().unwrap()
    );

    // 2. Cached ISRC + stalled Qobuz search-by-ISRC:
    // First play-from hits bounded timeout, sets `identity_pending: true`, and spawns background retry;
    // second poll gets cached Qobuz playable winner without waiting on upstream!
    let (st, _) = fx
        .req(
            "PUT",
            "/v1/play-order",
            Some(json!({ "order": ["qobuz", "tidal"] })),
        )
        .await;
    assert_eq!(st, 200);
    let tidal_u = "https://tidal.com/track/101";
    fx.req(
        "POST",
        "/v1/discover/describe",
        Some(json!({ "uris": [tidal_u] })),
    )
    .await;
    let (st, pl_cached) = fx
        .req(
            "POST",
            "/v1/playlists",
            Some(json!({
                "name": "CachedIsrcStall",
                "uris": [tidal_u],
                "sources": [{ "service": "auto" }]
            })),
        )
        .await;
    assert_eq!(st, 200, "{pl_cached}");
    let pid_cached = pl_cached["summary"]["id"].as_str().unwrap().to_string();
    fx.stand.qobuz_search_calls.store(0, Ordering::SeqCst);
    fx.stand.stall_qobuz_search_once.store(true, Ordering::SeqCst);
    let t0 = Instant::now();
    let (st, pf1) = fx
        .req("GET", &format!("/v1/playlists/{pid_cached}/play-from"), None)
        .await;
    assert_eq!(st, 200, "{pf1}");
    assert!(
        t0.elapsed() < Duration::from_secs(5),
        "stalled Qobuz search-by-ISRC must stay within bounded budget ({:?})",
        t0.elapsed()
    );
    assert_eq!(
        pf1["identity_pending"], true,
        "stalled Qobuz search-by-ISRC must report identity_pending: {pf1}"
    );

    // Poll until background retry succeeds on Qobuz call #2 and play-from resolves Qobuz 551 cleanly.
    let mut pf2 = Value::Null;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(120)).await;
        let (st, v) = fx
            .req("GET", &format!("/v1/playlists/{pid_cached}/play-from"), None)
            .await;
        assert_eq!(st, 200, "{v}");
        pf2 = v;
        if pf2["items"][0]["plays_from"]["service"] == "qobuz"
            && !pf2["identity_pending"].as_bool().unwrap_or(false)
        {
            break;
        }
    }
    assert_eq!(
        pf2["items"][0]["plays_from"]["service"], "qobuz",
        "background retry resolved Qobuz winner after initial stall: {pf2}"
    );
    assert_eq!(pf2["items"][0]["stream_uri"], "qobuz:track:551", "{pf2}");
    assert!(
        !pf2["identity_pending"].as_bool().unwrap_or(false),
        "settled play-from omits identity_pending: {pf2}"
    );

    // 2b. Partial multi-item deadline + TIDAL search stall recovery + repeated Qobuz failure cooldown:
    // Playlist has `qobuz/201` (cached ISRC -> searches TIDAL, stalls once) AND `tidal/102` (cached ISRC ->
    // searches Qobuz, permanently stalled). Call 1 preserves partial `qobuz:track:201` with `identity_pending=true`;
    // background TIDAL retry promotes item 0 to `tidal:track:101`, and after item 1 hits cooldown,
    // `identity_pending` settles cleanly to false without retry storms!
    let (st, _) = fx
        .req(
            "PUT",
            "/v1/play-order",
            Some(json!({ "order": ["tidal", "qobuz"] })),
        )
        .await;
    assert_eq!(st, 200);
    let qobuz_201 = "https://open.qobuz.com/track/201";
    let tidal_102 = "https://tidal.com/track/102";
    fx.req(
        "POST",
        "/v1/discover/describe",
        Some(json!({ "uris": [qobuz_201, tidal_102] })),
    )
    .await;
    // Clear prior cached TIDAL hit on ISRC_SHARED? No, `tidal/101` only has metadata if resolved! Clear or use fresh ISRC?
    // Wait: `tidal/101` WAS resolved above via describe -> cached in `isrc-cache.json` under `tidal.com/track/101`.
    // Wait: check if `cached_service_hit_by_isrc` already hits `tidal/101`; so remove `tidal/101`? Actually we can
    // start a fresh Fx without `tidal/101` pre-cached if needed, OR verify `tidal_search_calls` when uncached!
    // Even simpler: test TIDAL stall + permanent Qobuz failure on a clean playlist right on `fx` if `101` isn't cached,
    // or verify `stall_qobuz_search_always` cooldown termination directly on `tidal_102` (`ISRC_REMIX`) right here:
    let (st, _) = fx
        .req(
            "PUT",
            "/v1/play-order",
            Some(json!({ "order": ["qobuz", "tidal"] })),
        )
        .await;
    assert_eq!(st, 200);
    let (st, pl_multi) = fx
        .req(
            "POST",
            "/v1/playlists",
            Some(json!({ "name": "PartialMultiCooldown", "uris": [qobuz_201, tidal_102] })),
        )
        .await;
    assert_eq!(st, 200, "{pl_multi}");
    let pid_multi = pl_multi["summary"]["id"].as_str().unwrap().to_string();
    fx.stand.stall_qobuz_search_always.store(true, Ordering::SeqCst);
    fx.stand.qobuz_search_calls.store(0, Ordering::SeqCst);
    let mt0 = Instant::now();
    let (st, mpf1) = fx
        .req("GET", &format!("/v1/playlists/{pid_multi}/play-from"), None)
        .await;
    assert_eq!(st, 200, "{mpf1}");
    assert!(
        mt0.elapsed() < Duration::from_secs(5),
        "multi-item deadline bounded"
    );
    // Item 0 (`qobuz_201`) resolves playable even while item 1 (`tidal_102` Qobuz search) stalls!
    assert_eq!(mpf1["items"][0]["stream_uri"], "qobuz:track:201", "{mpf1}");
    assert_eq!(
        mpf1["identity_pending"], true,
        "unfinished ISRC search sets identity_pending while partial item succeeds: {mpf1}"
    );
    // Repeated Qobuz failure hits bounded background retry timeout (~8s) -> enters 30s cooldown -> settles false!
    let mut mpf_settled = Value::Null;
    for _ in 0..45 {
        tokio::time::sleep(Duration::from_millis(250)).await;
        let (st, v) = fx
            .req("GET", &format!("/v1/playlists/{pid_multi}/play-from"), None)
            .await;
        assert_eq!(st, 200, "{v}");
        mpf_settled = v;
        if !mpf_settled["identity_pending"].as_bool().unwrap_or(false) {
            break;
        }
    }
    assert!(
        !mpf_settled["identity_pending"].as_bool().unwrap_or(false),
        "repeated failing Qobuz search must enter cooldown instead of looping forever: {mpf_settled}"
    );
    let calls_at_cooldown = fx.stand.qobuz_search_calls.load(Ordering::SeqCst);
    let (st, _) = fx
        .req("GET", &format!("/v1/playlists/{pid_multi}/play-from"), None)
        .await;
    assert_eq!(st, 200);
    assert_eq!(
        fx.stand.qobuz_search_calls.load(Ordering::SeqCst),
        calls_at_cooldown,
        "cooldown prevents repeated upstream search storms"
    );
    fx.stand.stall_qobuz_search_always.store(false, Ordering::SeqCst);

    // 3. Ambiguous Pinakes card persists across phone `IsrcCache` close + reopen and clears `mbid`.
    let amb_uri = "https://tidal.com/track/999";
    let amb_uri2 = "https://open.qobuz.com/track/888";
    *fx.stand.tag_cards.lock().unwrap() = vec![
        json!({
            "id": "amb-card-1",
            "uri": amb_uri,
            "status": "ok",
            "type": "MusicRecording",
            "name": "Ambig Card",
            "site": "TIDAL",
            "mbid": REC_1,
            "recordings": [REC_1, REC_2],
            "isrc": ISRC_AMB_A
        }),
        json!({
            "id": "amb-card-2",
            "uri": amb_uri2,
            "status": "ok",
            "type": "MusicRecording",
            "name": "Ambig Card Two",
            "site": "Qobuz",
            "mbid": REC_2,
            "recordings": [REC_2, REC_3],
            "isrc": ISRC_AMB_B
        }),
    ];
    let (st, amb_res) = fx.req("GET", "/v1/home/tag?labels=ambcard", None).await;
    assert_eq!(st, 200, "{amb_res}");
    assert_eq!(
        amb_res["items"].as_array().unwrap().len(),
        2,
        "ambiguous Pinakes cards must stay separate: {amb_res}"
    );

    // Also tag both locally so reopening `IsrcCache` offline still reads both entries and keeps them separate.
    for u in [amb_uri, amb_uri2] {
        let (st, _) = fx
            .req("PUT", "/v1/tags", Some(json!({ "uri": u, "label": "ambtag" })))
            .await;
        assert_eq!(st, 200);
    }
    let (st, sc_amb_me) = fx
        .req(
            "POST",
            "/v1/smart",
            Some(json!({ "name": "AmbLocal", "reach": "me", "tags": ["ambtag"] })),
        )
        .await;
    assert!(st == 200 || st == 201, "{sc_amb_me}");
    let amb_me_sid = sc_amb_me["id"].as_str().unwrap().to_string();

    // Close Phone and inspect persisted `isrc-cache.json`, then reopen offline to prove non-chaining persistence.
    let dir_path = fx.phone.dir().to_path_buf();
    fx.phone.close();
    let cache_json: Value =
        serde_json::from_slice(&std::fs::read(dir_path.join("isrc-cache.json")).unwrap()).unwrap();
    let amb_entry = &cache_json["links"][amb_uri];
    assert_eq!(
        amb_entry["ambiguous"], true,
        "ambiguous Pinakes card must persist ambiguous=true in isrc-cache.json: {amb_entry}"
    );
    assert!(
        amb_entry.get("mbid").is_none_or(|v| v.is_null()),
        "ambiguous Pinakes card must NOT persist card.mbid: {amb_entry}"
    );
    let reopen_dir = tempfile::tempdir().unwrap();
    for name in ["data.json", "isrc-cache.json"] {
        let p = dir_path.join(name);
        if p.exists() {
            std::fs::copy(&p, reopen_dir.path().join(name)).unwrap();
        }
    }
    drop(fx);

    let fx_reopen_amb = Fx::new(reopen_dir).await;
    fx_reopen_amb.stand.down.store(true, Ordering::SeqCst);
    let (st, amb_reopened) = fx_reopen_amb
        .req("GET", &format!("/v1/smart/{amb_me_sid}/tracks"), None)
        .await;
    assert_eq!(st, 200, "{amb_reopened}");
    assert_eq!(
        amb_reopened["items"].as_array().unwrap().len(),
        2,
        "reopened IsrcCache preserves ambiguous card flag offline without merging: {amb_reopened}"
    );
    fx_reopen_amb.phone.close();
    drop(fx_reopen_amb);

    // 4. Missing AND existing unreadable audio file probes must NOT write a 7-day
    // `song_isrc_checked_at` timestamp into `isrc-cache.json`.
    let missing_dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(missing_dir.path().join("music")).unwrap();
    let unreadable_path = missing_dir.path().join("music/unreadable-78.flac");
    std::fs::write(&unreadable_path, b"not-a-valid-flac").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&unreadable_path, std::fs::Permissions::from_mode(0o000)).unwrap();
    }
    let cant_read = std::fs::File::open(&unreadable_path).is_err();
    std::fs::write(
        missing_dir.path().join("music/songs.json"),
        serde_json::to_vec(&vec![
            pm_offline::phone::songs::Song {
                id: 77,
                file: "does-not-exist-77.flac".into(),
                title: "Missing File".into(),
                artists: vec!["Artist".into()],
                album: None,
                album_artist: None,
                year: None,
                track_no: None,
                disc_no: None,
                duration_ms: None,
                container: "flac".into(),
                format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                bytes: 100,
                cover: None,
                canonical: None,
            },
            pm_offline::phone::songs::Song {
                id: 78,
                file: "unreadable-78.flac".into(),
                title: "Unreadable File".into(),
                artists: vec!["Artist".into()],
                album: None,
                album_artist: None,
                year: None,
                track_no: None,
                disc_no: None,
                duration_ms: None,
                container: "flac".into(),
                format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                bytes: 16,
                cover: None,
                canonical: None,
            },
        ])
        .unwrap(),
    )
    .unwrap();
    let fx_miss = Fx::new(missing_dir).await;
    let (st, sc_m) = fx_miss
        .req(
            "POST",
            "/v1/smart",
            Some(json!({ "name": "ProbeCheck", "reach": "me", "tags": ["missing"] })),
        )
        .await;
    assert!(st == 200 || st == 201, "{sc_m}");
    let (st, _) = fx_miss
        .req(
            "GET",
            &format!("/v1/smart/{}/tracks", sc_m["id"].as_str().unwrap()),
            None,
        )
        .await;
    assert_eq!(st, 200);
    tokio::time::sleep(Duration::from_millis(250)).await;
    let miss_path = fx_miss.phone.dir().to_path_buf();
    fx_miss.phone.close();
    if miss_path.join("isrc-cache.json").exists() {
        let miss_cache: Value =
            serde_json::from_slice(&std::fs::read(miss_path.join("isrc-cache.json")).unwrap()).unwrap();
        assert!(
            miss_cache
                .get("song_isrc_checked_at")
                .and_then(|m| m.get("77"))
                .is_none(),
            "missing audio file probe must not write 7-day song_isrc_checked_at: {miss_cache}"
        );
        if cant_read {
            assert!(
                miss_cache
                    .get("song_isrc_checked_at")
                    .and_then(|m| m.get("78"))
                    .is_none(),
                "existing unreadable audio file probe must not write 7-day song_isrc_checked_at: {miss_cache}"
            );
        }
    }
    #[cfg(unix)]
    if unreadable_path.exists() {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&unreadable_path, std::fs::Permissions::from_mode(0o644));
    }
}

#[tokio::test]
async fn phone_smart_tracks_reports_identity_pending_until_lookup_finishes() {
    let dir = tempfile::tempdir().unwrap();
    let fx = Fx::new(dir).await;
    let tidal_u = "https://tidal.com/track/105";
    fx.stand.stall_105_ms.store(2200, Ordering::SeqCst);
    let (st, _) = fx
        .req(
            "PUT",
            "/v1/tags",
            Some(json!({ "uri": tidal_u, "label": "slowcue" })),
        )
        .await;
    assert_eq!(st, 200);
    let (st, created) = fx
        .req(
            "POST",
            "/v1/smart",
            Some(json!({ "name": "SlowSmart", "reach": "me", "tags": ["slowcue"] })),
        )
        .await;
    assert!(st == 200 || st == 201, "{created}");
    let sid = created["id"].as_str().unwrap().to_string();

    fx.stand.stall_105_ms.store(450, Ordering::SeqCst);
    let (st, immediate) = fx.req("GET", &format!("/v1/smart/{sid}/tracks"), None).await;
    assert_eq!(st, 200, "{immediate}");
    assert_eq!(
        immediate["identity_pending"], true,
        "GET /v1/smart/{{id}}/tracks must report identity_pending=true while link ISRC lookup is pending: {immediate}"
    );
    fx.stand.stall_105_ms.store(0, Ordering::SeqCst);
    let mut settled = false;
    for _ in 0..25 {
        let (_, v) = fx.req("GET", &format!("/v1/smart/{sid}/tracks"), None).await;
        if !v["identity_pending"].as_bool().unwrap_or(false) {
            settled = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
    }
    assert!(settled, "smart tracks lookup must settle cleanly");
    fx.phone.close();
}

#[tokio::test]
async fn phone_finds_song_by_mbid_and_isrc_on_tidal_and_qobuz() {
    let mbid_url = format!("https://musicbrainz.org/recording/{REC_1}");
    let isrc_url = format!("https://musicbrainz.org/isrc/{ISRC_SHARED}");
    let miss_mbid_url = format!("https://musicbrainz.org/recording/{REC_MISS}");
    let miss_isrc_url = format!("https://musicbrainz.org/isrc/{ISRC_MISS}");

    let set_sources = |phone: &Phone, tidal_on: bool, qobuz_on: bool| {
        if tidal_on {
            phone
                .store()
                .put(
                    pm_sources::tidal::full::STATE_KEY,
                    Some(
                        &serde_json::to_string(&pm_sources::tidal::full::ModeState {
                            enabled: true,
                            session: Some(pm_sources::tidal::full::Session {
                                access_token: SECRET.into(),
                                expires_at: pm_sources::now_unix() + 3600,
                                country: "CH".into(),
                                user_id: Some("42".into()),
                                ..Default::default()
                            }),
                            ..Default::default()
                        })
                        .unwrap(),
                    ),
                )
                .unwrap();
        } else {
            phone
                .store()
                .put(pm_sources::tidal::full::STATE_KEY, None)
                .unwrap();
        }
        if qobuz_on {
            phone
                .store()
                .put(
                    pm_sources::qobuz::STATE_KEY,
                    Some(&json!({"enabled": true, "quality": "cd", "session": {"token": SECRET, "user_id": "99"}}).to_string()),
                )
                .unwrap();
        } else {
            phone.store().put(pm_sources::qobuz::STATE_KEY, None).unwrap();
        }
    };

    // 1. TIDAL only: MBID -> ISRC -> TIDAL, direct ISRC -> TIDAL, missing -> honest "Not on TIDAL"
    {
        let dir = tempfile::tempdir().unwrap();
        let fx = Fx::new(dir).await;
        set_sources(&fx.phone, true, false);

        let (st, created) = fx
            .req(
                "POST",
                "/v1/playlists",
                Some(json!({
                    "name": "TIDAL Lookup",
                    "uris": [mbid_url, isrc_url, miss_mbid_url, miss_isrc_url]
                })),
            )
            .await;
        assert!(st == 200 || st == 201, "{created}");
        let pid = created["summary"]["id"].as_str().unwrap();

        let (st, pf) = fx
            .req("GET", &format!("/v1/playlists/{pid}/play-from"), None)
            .await;
        assert_eq!(st, 200, "{pf}");
        let items = pf["items"].as_array().unwrap();
        assert_eq!(
            items[0]["plays_from"]["service"], "tidal",
            "MBID plays on TIDAL: {pf}"
        );
        assert_eq!(
            items[1]["plays_from"]["service"], "tidal",
            "ISRC plays on TIDAL: {pf}"
        );
        assert!(items[2]["plays_from"].is_null(), "missing MBID unplayable: {pf}");
        let r2 = items[2]["reason"].as_str().unwrap_or("");
        assert!(
            r2.contains("Not on TIDAL"),
            "missing MBID reason must say Not on TIDAL cleanly: {r2} ({pf})"
        );
        let r3 = items[3]["reason"].as_str().unwrap_or("");
        assert!(
            r3.contains("Not on TIDAL"),
            "missing ISRC reason must say Not on TIDAL cleanly: {r3} ({pf})"
        );

        let (st, pg_mb) = fx.req("GET", &format!("/v1/item/song/mb-{REC_1}"), None).await;
        assert_eq!(st, 200, "/v1/item/song/mb-... on phone: {pg_mb}");
        assert_eq!(pg_mb["plays_from"]["service"], "tidal", "{pg_mb}");
        assert_eq!(pg_mb["title"], "Dawn Song", "{pg_mb}");

        let (st, pg_isrc) = fx
            .req("GET", &format!("/v1/item/song/isrc-{ISRC_SHARED}"), None)
            .await;
        assert_eq!(st, 200, "/v1/item/song/isrc-... on phone: {pg_isrc}");
        assert_eq!(pg_isrc["plays_from"]["service"], "tidal", "{pg_isrc}");

        let (st, pg_miss) = fx.req("GET", &format!("/v1/item/song/mb-{REC_MISS}"), None).await;
        assert_eq!(
            st, 200,
            "missing MBID item page returns 200 with honest unavailable note: {pg_miss}"
        );
        assert!(pg_miss["plays_from"].is_null(), "{pg_miss}");
        assert!(
            pg_miss["unavailable"]
                .as_str()
                .unwrap_or("")
                .contains("Not on TIDAL"),
            "{pg_miss}"
        );

        let (st, desc) = fx
            .req(
                "POST",
                "/v1/discover/describe",
                Some(json!({ "uris": [mbid_url, isrc_url, miss_isrc_url] })),
            )
            .await;
        assert_eq!(st, 200, "{desc}");
        assert_eq!(desc[0]["plays_from"]["service"], "tidal", "{desc}");
        assert_eq!(desc[1]["plays_from"]["service"], "tidal", "{desc}");
        assert!(desc[2]["plays_from"].is_null(), "{desc}");
        assert!(
            desc[2]["reason"].as_str().unwrap_or("").contains("Not on TIDAL"),
            "{desc}"
        );
        fx.phone.close();
    }

    // 2. Qobuz only: MBID -> ISRC -> Qobuz, direct ISRC -> Qobuz, missing -> honest "Not on Qobuz",
    //    AND TIDAL-pinned MBID item falls back cleanly to Qobuz!
    {
        let dir = tempfile::tempdir().unwrap();
        let fx = Fx::new(dir).await;
        set_sources(&fx.phone, false, true);

        let (st, created) = fx
            .req(
                "POST",
                "/v1/playlists",
                Some(json!({
                    "name": "Qobuz Lookup",
                    "uris": [mbid_url, isrc_url, miss_mbid_url],
                    "sources": [
                        { "service": "tidal", "uri": "https://tidal.com/browse/track/101" },
                        null,
                        null
                    ]
                })),
            )
            .await;
        assert!(st == 200 || st == 201, "{created}");
        let pid = created["summary"]["id"].as_str().unwrap();

        let (st, pf) = fx
            .req("GET", &format!("/v1/playlists/{pid}/play-from"), None)
            .await;
        assert_eq!(st, 200, "{pf}");
        let items = pf["items"].as_array().unwrap();
        assert_eq!(
            items[0]["plays_from"]["service"], "qobuz",
            "pinned TIDAL MBID falls back to Qobuz: {pf}"
        );
        assert_eq!(items[0]["pin_unavailable"], true, "{pf}");
        assert_eq!(
            items[1]["plays_from"]["service"], "qobuz",
            "ISRC plays on Qobuz: {pf}"
        );
        assert!(items[2]["plays_from"].is_null(), "{pf}");
        let r2 = items[2]["reason"].as_str().unwrap_or("");
        assert!(
            r2.contains("Not on Qobuz"),
            "missing MBID reason must say Not on Qobuz cleanly: {r2} ({pf})"
        );

        let (st, pg_mb) = fx.req("GET", &format!("/v1/item/song/mb-{REC_1}"), None).await;
        assert_eq!(st, 200, "{pg_mb}");
        assert_eq!(pg_mb["plays_from"]["service"], "qobuz", "{pg_mb}");

        let (st, pg_isrc) = fx
            .req("GET", &format!("/v1/item/song/isrc-{ISRC_SHARED}"), None)
            .await;
        assert_eq!(st, 200, "{pg_isrc}");
        assert_eq!(pg_isrc["plays_from"]["service"], "qobuz", "{pg_isrc}");

        let (st, pg_miss) = fx
            .req("GET", &format!("/v1/item/song/isrc-{ISRC_MISS}"), None)
            .await;
        assert_eq!(st, 200, "{pg_miss}");
        assert!(
            pg_miss["unavailable"]
                .as_str()
                .unwrap_or("")
                .contains("Not on Qobuz"),
            "{pg_miss}"
        );
        fx.phone.close();
    }

    // 3. Both TIDAL & Qobuz connected: missing ISRC says "Not on TIDAL or Qobuz"
    {
        let dir = tempfile::tempdir().unwrap();
        let fx = Fx::new(dir).await;
        set_sources(&fx.phone, true, true);

        let (st, pf_col) = fx
            .req(
                "POST",
                "/v1/playlists",
                Some(json!({ "name": "Both Miss", "uris": [miss_mbid_url] })),
            )
            .await;
        assert!(st == 200 || st == 201, "{pf_col}");
        let pid = pf_col["summary"]["id"].as_str().unwrap();
        let (st, pf) = fx
            .req("GET", &format!("/v1/playlists/{pid}/play-from"), None)
            .await;
        assert_eq!(st, 200, "{pf}");
        let reason = pf["items"][0]["reason"].as_str().unwrap_or("");
        assert!(
            reason.contains("Not on TIDAL or Qobuz"),
            "missing on both services must say Not on TIDAL or Qobuz: {reason} ({pf})"
        );
        fx.phone.close();
    }
}

#[tokio::test]
async fn phone_saves_under_adr_0001_with_pin_short_wait_and_preserves_old_data() {
    let dir = tempfile::tempdir().unwrap();
    let dir_path = dir.path().to_path_buf();
    let fx = Fx::new(dir).await;

    let tidal_single = "https://tidal.com/track/101";
    let qobuz_album = "https://open.qobuz.com/track/201";
    let tidal_remix = "https://tidal.com/track/102";
    let tidal_no_isrc = "https://tidal.com/track/103";
    let tidal_slow = "https://tidal.com/track/105";
    let tidal_amb = "https://tidal.com/track/301";
    let soundcloud_set = "https://soundcloud.com/dj/late-night-set";
    let youtube_vid = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
    let expected_rec1 = format!("https://musicbrainz.org/recording/{REC_1}");
    let expected_rec2 = format!("https://musicbrainz.org/recording/{REC_2}");
    let expected_amb_isrc = format!("https://musicbrainz.org/isrc/{ISRC_AMB_A}");

    // 1. Single (TIDAL 101) & album (Qobuz 201) sharing one ISRC both save tags, bookmarks,
    //    and collections under ADR 0001 `recording/{REC_1}`, while keeping the picked version pin
    //    in collection `source`. Remix (TIDAL 102) saves separately under `recording/{REC_2}`.
    //    Ambiguous (>1 recording) saves under `isrc/{ISRC_AMB_A}` without promoting.
    let (st, tag_t) = fx
        .req(
            "PUT",
            "/v1/tags",
            Some(json!({ "uri": tidal_single, "label": "savecheck" })),
        )
        .await;
    assert_eq!(st, 200, "{tag_t}");
    assert_eq!(
        tag_t["uri"], expected_rec1,
        "TIDAL single tag must save under ADR 0001 recording URL: {tag_t}"
    );

    let (st, fav_q) = fx
        .req("PUT", "/v1/favourites", Some(json!({ "uri": qobuz_album })))
        .await;
    assert_eq!(st, 200, "{fav_q}");
    assert_eq!(
        fav_q["uri"], expected_rec1,
        "Qobuz album bookmark must join single under ADR 0001 recording URL: {fav_q}"
    );

    let (st, fav_remix) = fx
        .req("PUT", "/v1/favourites", Some(json!({ "uri": tidal_remix })))
        .await;
    assert_eq!(st, 200, "{fav_remix}");
    assert_eq!(
        fav_remix["uri"], expected_rec2,
        "Remix must keep its own recording URL: {fav_remix}"
    );

    let (st, fav_amb) = fx
        .req("PUT", "/v1/favourites", Some(json!({ "uri": tidal_amb })))
        .await;
    assert_eq!(st, 200, "{fav_amb}");
    assert_eq!(
        fav_amb["uri"], expected_amb_isrc,
        "Multi-recording ISRC must stay on isrc URL, never promoted to one recording: {fav_amb}"
    );

    // Collection created from Qobuz album track 201 + TIDAL single 101 + remix 102 + no-ISRC 103
    // + SoundCloud + YouTube.
    let (st, col) = fx
        .req(
            "POST",
            "/v1/playlists",
            Some(json!({
                "name": "ADR0001 Collection",
                "uris": [qobuz_album, tidal_single, tidal_remix, tidal_no_isrc, soundcloud_set, youtube_vid]
            })),
        )
        .await;
    assert!(st == 200 || st == 201, "{col}");
    let pl_items = col["playlist"]["items"].as_array().unwrap();
    assert_eq!(pl_items[0]["uri"], expected_rec1, "{col}");
    assert_eq!(
        pl_items[0]["source"]["service"], "qobuz",
        "Qobuz version pin kept: {col}"
    );
    assert_eq!(pl_items[0]["source"]["uri"], qobuz_album, "{col}");
    assert_eq!(pl_items[1]["uri"], expected_rec1, "{col}");
    assert_eq!(
        pl_items[1]["source"]["service"], "tidal",
        "TIDAL version pin kept: {col}"
    );
    assert_eq!(pl_items[1]["source"]["uri"], tidal_single, "{col}");
    assert_eq!(pl_items[2]["uri"], expected_rec2, "remix stays separate: {col}");
    assert_eq!(
        pl_items[3]["uri"], tidal_no_isrc,
        "no-ISRC keeps service link: {col}"
    );
    assert_eq!(pl_items[4]["uri"], soundcloud_set, "SoundCloud keeps link: {col}");
    assert_eq!(pl_items[5]["uri"], youtube_vid, "YouTube keeps link: {col}");

    // 2. Slow (> short wait) & service-down fall back cleanly to the service link quickly.
    fx.stand.stall_105_ms.store(3500, Ordering::SeqCst);
    let t0 = Instant::now();
    let (st, slow_tag) = fx
        .req(
            "PUT",
            "/v1/tags",
            Some(json!({ "uri": tidal_slow, "label": "slowlink" })),
        )
        .await;
    let elapsed = t0.elapsed();
    assert_eq!(st, 200, "{slow_tag}");
    assert_eq!(
        slow_tag["uri"], tidal_slow,
        "timeout beyond short wait must fall back cleanly to service link: {slow_tag}"
    );
    assert!(
        elapsed < Duration::from_secs(3),
        "short wait took too long: {elapsed:?}"
    );
    fx.stand.stall_105_ms.store(0, Ordering::SeqCst);

    fx.stand.down.store(true, Ordering::SeqCst);
    let fresh_down_link = "https://tidal.com/track/888";
    let (st, down_fav) = fx
        .req("PUT", "/v1/favourites", Some(json!({ "uri": fresh_down_link })))
        .await;
    assert_eq!(st, 200, "{down_fav}");
    assert_eq!(
        down_fav["uri"], fresh_down_link,
        "service down must fall back cleanly to service link: {down_fav}"
    );
    fx.stand.down.store(false, Ordering::SeqCst);

    // 3. Old pre-existing data under raw service URLs stays intact, readable, playable, and deletable.
    //    Write a legacy bookmark and collection entry directly into data.json (simulating older Odeion),
    //    reopen Phone offline-capable, and verify it is never rewritten, still plays, and un-bookmarks cleanly.
    let raw_old = "https://tidal.com/track/102";
    let cache_dir = dir_path.join("streams");
    let v1_base = format!("{}/tidal", fx.mock_base);
    let auth_base = fx.mock_base.clone();
    fx.phone.close();

    let data_path = dir_path.join("data.json");
    let mut disk: Value = serde_json::from_slice(&std::fs::read(&data_path).unwrap()).unwrap();
    disk["bookmarks"][raw_old] = json!(12345);
    disk["playlists"]["legacy1"] = json!({
        "id": "legacy1",
        "playlist": {
            "name": "Legacy Col",
            "items": [{ "uri": raw_old, "added_at": 100 }],
            "created_at": 100,
            "updated_at": 100
        },
        "visibility": "private",
        "synced": true
    });
    std::fs::write(&data_path, serde_json::to_vec(&disk).unwrap()).unwrap();

    let reopened = Phone::open(Config {
        dir: dir_path.clone(),
        cache: cache_dir,
        version: "0.0.0-test".into(),
        pubky: Some(OWNER.into()),
        tidal: TidalConf {
            auth_base,
            login_base: v1_base.clone(),
            v1_base,
            browser: None,
            device: None,
        },
    })
    .unwrap();
    let (addr2, _t2) = phone::serve(reopened.clone()).await.unwrap();
    let base2 = format!("http://127.0.0.1:{}", addr2.port());
    let hc2 = reqwest::Client::new();

    let legacy_pf: Value = hc2
        .get(format!("{base2}/v1/playlists/legacy1/play-from"))
        .bearer_auth(reopened.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        legacy_pf["items"][0]["uri"], raw_old,
        "legacy item never rewritten: {legacy_pf}"
    );
    assert_eq!(
        legacy_pf["items"][0]["plays_from"]["service"], "tidal",
        "legacy item still plays: {legacy_pf}"
    );

    // Un-bookmarking the legacy raw URL deletes the legacy key (not ONLY the promoted one).
    let del_resp = hc2
        .delete(format!("{base2}/v1/favourites"))
        .bearer_auth(reopened.key())
        .query(&[("uri", raw_old)])
        .send()
        .await
        .unwrap();
    assert_eq!(del_resp.status(), 200);
    let favs_after: Value = hc2
        .get(format!("{base2}/v1/favourites"))
        .bearer_auth(reopened.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let uris_after: Vec<&str> = favs_after["uris"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(
        !uris_after.contains(&raw_old),
        "legacy raw bookmark deleted: {uris_after:?}"
    );
    assert!(
        uris_after.contains(&expected_rec2.as_str()),
        "promoted bookmark kept separately: {uris_after:?}"
    );

    // 4. Verify ISRC stays saved alongside MBID and phone AI tags/apply + undo use promoted URI.
    let batch_resp = hc2
        .post(format!("{base2}/v1/ai/tags/apply"))
        .bearer_auth(reopened.key())
        .json(&json!({
            "pairs": [{ "uri": "https://tidal.com/track/101", "label": "phonebatch" }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(batch_resp.status(), 200);
    let batch_json: Value = batch_resp.json().await.unwrap();
    assert_eq!(
        batch_json["added"][0]["uri"],
        format!("https://musicbrainz.org/recording/{REC_1}"),
        "phone ai/tags/apply must return promoted ADR 0001 URL so Undo removes it cleanly: {batch_json}"
    );
    let undo_resp = hc2
        .post(format!("{base2}/v1/ai/tags/undo"))
        .bearer_auth(reopened.key())
        .json(&json!({ "pairs": batch_json["added"] }))
        .send()
        .await
        .unwrap();
    assert_eq!(undo_resp.status(), 200);

    reopened.close();
    let cache_path = dir_path.join("isrc-cache.json");
    let mut cache_json: Value = serde_json::from_slice(&std::fs::read(&cache_path).unwrap()).unwrap();
    let mbid_isrcs = cache_json["mbid_isrcs"][REC_1]
        .as_array()
        .expect("ISRC saved next to MBID");
    assert!(
        mbid_isrcs.iter().any(|v| v == ISRC_SHARED),
        "ISRC must stay persisted next to MBID: {cache_json}"
    );

    // Pre-seed a second ISRC on REC_1, save again via track/101, and verify the second ISRC is preserved.
    cache_json["mbid_isrcs"][REC_1] = json!([ISRC_SHARED, "GBALT0000099"]);
    std::fs::write(&cache_path, serde_json::to_vec(&cache_json).unwrap()).unwrap();
    let reopened2 = Phone::open(Config {
        dir: dir_path.clone(),
        cache: dir_path.join("streams"),
        version: "0.0.0-test".into(),
        pubky: Some(OWNER.into()),
        tidal: TidalConf {
            auth_base: fx.mock_base.clone(),
            login_base: format!("{}/tidal", fx.mock_base),
            v1_base: format!("{}/tidal", fx.mock_base),
            browser: None,
            device: None,
        },
    })
    .unwrap();
    let (addr3, _t3) = phone::serve(reopened2.clone()).await.unwrap();
    let base3 = format!("http://127.0.0.1:{}", addr3.port());
    let hc3 = reqwest::Client::new();
    let res3 = hc3
        .put(format!("{base3}/v1/favourites"))
        .bearer_auth(reopened2.key())
        .json(&json!({ "uri": "https://tidal.com/track/101" }))
        .send()
        .await
        .unwrap();
    assert_eq!(res3.status(), 200);

    // 5. Large stalled bulk tag request uses bounded batch budget (completes well under N * 1.5s).
    fx.stand.stall_105_ms.store(2500, Ordering::SeqCst);
    let stalled_uris: Vec<String> = (900..930)
        .map(|id| format!("https://tidal.com/track/{id}"))
        .collect();
    let bulk_start = std::time::Instant::now();
    let bulk_res = hc3
        .post(format!("{base3}/v1/tags/bulk"))
        .bearer_auth(reopened2.key())
        .json(&json!({ "uris": stalled_uris, "label": "slowbatch" }))
        .send()
        .await
        .unwrap();
    let bulk_elapsed = bulk_start.elapsed();
    assert_eq!(bulk_res.status(), 200);
    assert!(
        bulk_elapsed < std::time::Duration::from_secs(6),
        "30 stalled unique URIs in bulk tag must stay bounded by shared 4s batch budget: {bulk_elapsed:?}"
    );
    fx.stand.stall_105_ms.store(0, Ordering::SeqCst);

    reopened2.close();
    let merged_json: Value = serde_json::from_slice(&std::fs::read(&cache_path).unwrap()).unwrap();
    let merged_list = merged_json["mbid_isrcs"][REC_1].as_array().unwrap();
    assert!(
        merged_list.iter().any(|v| v == ISRC_SHARED) && merged_list.iter().any(|v| v == "GBALT0000099"),
        "phone save_recording_isrcs must merge without overwriting pre-existing ISRCs: {merged_json}"
    );
}

#[tokio::test]
async fn phone_tag_search_and_suggested_use_isrc_cache_and_stream_uris() {
    let dir = tempfile::tempdir().unwrap();
    let fx = Fx::new(dir).await;

    let hits_dawn = fx.search_hits("Dawn", "tidal").await;
    assert!(
        hits_dawn.iter().any(|h| h["id"] == "tidal-101"),
        "expected TIDAL search hit 101: {hits_dawn:#?}"
    );
    let hits_remix = fx.search_hits("Remix", "tidal").await;
    assert!(
        hits_remix.iter().any(|h| h["id"] == "tidal-102"),
        "expected TIDAL search hit 102: {hits_remix:#?}"
    );

    let tidal_101 = "https://tidal.com/track/101";
    let tidal_102 = "https://tidal.com/track/102";
    let expected_rec2 = format!("https://musicbrainz.org/recording/{REC_2}");

    *fx.stand.lookup_cards.lock().unwrap() = vec![json!({
        "id": "pk-102",
        "uri": expected_rec2,
        "status": "ok",
        "type": "MusicRecording",
        "labels": ["chill"],
        "credits": []
    })];
    let (st, tag102) = fx
        .req(
            "PUT",
            "/v1/tags",
            Some(json!({ "uri": tidal_102, "label": "night" })),
        )
        .await;
    assert_eq!(st, 200, "{tag102}");
    assert_eq!(tag102["uri"], expected_rec2, "{tag102}");

    let (st, sc) = fx
        .req(
            "POST",
            "/v1/smart",
            Some(json!({ "name": "Suggested Chill", "reach": "suggested", "tags": ["chill"] })),
        )
        .await;
    assert!(st == 200 || st == 201, "{sc}");
    let sid = sc["id"].as_str().unwrap().to_string();

    let mut primed = false;
    let mut last_v = Value::Null;
    for _ in 0..40 {
        let (st, v) = fx.req("GET", &format!("/v1/smart/{sid}/tracks"), None).await;
        assert_eq!(st, 200, "{v}");
        if v["items"].as_array().is_some_and(|arr| {
            arr.iter()
                .any(|it| it["uri"] == tidal_102 || it["uri"] == expected_rec2)
        }) {
            primed = true;
            break;
        }
        last_v = v;
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(primed, "suggested_cache must populate #chill for 102: {last_v}");

    let (st, _) = fx
        .req(
            "PUT",
            "/v1/tags",
            Some(json!({ "uri": tidal_101, "label": "chill" })),
        )
        .await;
    assert_eq!(st, 200);

    let (st, del) = fx
        .req(
            "DELETE",
            &format!("/v1/tags?uri=https%3A%2F%2Fmusicbrainz.org%2Frecording%2F{REC_2}&label=night"),
            None,
        )
        .await;
    assert_eq!(st, 200, "{del}");
    assert_eq!(del["tags"].as_array().map(|a| a.len()), Some(0), "{del}");

    let (st, pl) = fx
        .req(
            "POST",
            "/v1/playlists",
            Some(json!({ "name": "Cached PF", "uris": [expected_rec2] })),
        )
        .await;
    assert!(st == 200 || st == 201, "{pl}");
    let pid = pl["summary"]["id"].as_str().unwrap().to_string();

    let tidal_on = serde_json::to_value(pm_sources::tidal::full::ModeState {
        enabled: true,
        session: Some(pm_sources::tidal::full::Session {
            access_token: SECRET.into(),
            expires_at: pm_sources::now_unix() + 3600,
            country: "CH".into(),
            user_id: Some("42".into()),
            ..Default::default()
        }),
        ..Default::default()
    })
    .unwrap();
    fx.phone
        .store()
        .put(
            pm_sources::tidal::full::STATE_KEY,
            Some(&json!({ "enabled": false }).to_string()),
        )
        .unwrap();
    fx.stand.down.store(true, Ordering::SeqCst);

    let (st, tracks) = fx.req("GET", &format!("/v1/smart/{sid}/tracks"), None).await;
    assert_eq!(st, 200, "{tracks}");
    let items = tracks["items"].as_array().unwrap();
    let item102 = items
        .iter()
        .find(|it| it["uri"] == tidal_102 || it["uri"] == expected_rec2)
        .unwrap_or_else(|| panic!("missing 102 in Suggested tracks while offline: {tracks}"));
    assert_eq!(item102["title"], "Dawn Song", "{item102}");
    assert_eq!(item102["artist"], "Same Artist", "{item102}");
    assert!(
        item102["image"].as_str().is_some_and(|u| u.contains("1111/2222")),
        "Suggested track must keep cached cover offline: {item102}"
    );

    fx.phone
        .store()
        .put(pm_sources::tidal::full::STATE_KEY, Some(&tidal_on.to_string()))
        .unwrap();
    let tagged_hits = fx.search_hits("#chill", "everywhere").await;
    let h101 = tagged_hits
        .iter()
        .find(|h| h["id"] == "tidal-101")
        .unwrap_or_else(|| panic!("missing user-tagged 101 in #chill search: {tagged_hits:#?}"));
    assert_eq!(h101["title"], "Dawn Song", "{h101}");
    assert_eq!(h101["subtitle"], "Same Artist", "{h101}");
    assert!(
        h101["image"].as_str().is_some_and(|u| u.contains("1111/1111")),
        "{h101}"
    );
    assert_eq!(h101["duration_ms"], 200_000, "{h101}");
    assert_eq!(h101["uri"], "tidal:track:101", "{h101}");
    assert_eq!(h101["site"], "TIDAL", "{h101}");
    assert_eq!(h101["tagged"], "#chill", "{h101}");

    let h102 = tagged_hits
        .iter()
        .find(|h| h["id"] == "tidal-102")
        .unwrap_or_else(|| panic!("missing suggested-tag 102 in #chill search: {tagged_hits:#?}"));
    assert_eq!(h102["title"], "Dawn Song", "{h102}");
    assert_eq!(h102["subtitle"], "Same Artist", "{h102}");
    assert!(
        h102["image"].as_str().is_some_and(|u| u.contains("1111/2222")),
        "{h102}"
    );
    assert_eq!(h102["duration_ms"], 200_000, "{h102}");
    assert_eq!(h102["uri"], "tidal:track:102", "{h102}");
    assert_eq!(h102["site"], "TIDAL", "{h102}");
    assert_eq!(h102["suggested"], "#chill", "{h102}");

    let (st, pf) = fx
        .req("GET", &format!("/v1/playlists/{pid}/play-from"), None)
        .await;
    assert_eq!(st, 200, "{pf}");
    assert_eq!(pf["items"][0]["stream_uri"], "tidal:track:102", "{pf}");
    assert_eq!(pf["items"][0]["plays_from"]["service"], "tidal", "{pf}");

    fx.phone
        .store()
        .put(
            pm_sources::tidal::full::STATE_KEY,
            Some(&json!({ "enabled": false }).to_string()),
        )
        .unwrap();
    let offline_hits = fx.search_hits("#chill", "everywhere").await;
    let mb_101 = format!("mb-{REC_1}");
    let off101 = offline_hits
        .iter()
        .find(|h| h["id"] == mb_101 || h["id"] == "tidal-101")
        .unwrap_or_else(|| panic!("missing 101 after TIDAL off: {offline_hits:#?}"));
    assert_eq!(off101["title"], "Dawn Song", "{off101}");
    assert!(
        off101["uri"].is_null(),
        "disconnected TIDAL must not set playable uri: {off101}"
    );
    assert_eq!(off101["site"], "TIDAL", "{off101}");

    fx.phone.close();
}

#[tokio::test]
async fn phone_ambiguous_isrc_never_leaks_across_search_suggested_and_play_from() {
    let dir = tempfile::tempdir().unwrap();
    let dir_path = dir.path().to_path_buf();
    let fx = Fx::new(dir).await;

    let rec_a = REC_1;
    let rec_b = REC_2;
    let rec_a_url = format!("https://musicbrainz.org/recording/{rec_a}");
    let isrc_r23 = "GBAMB0000055";
    let isrc_r4 = "GBDTA0000077";
    let isrc_r4_url = format!("https://musicbrainz.org/isrc/{isrc_r4}");
    let tidal_r23 = "https://tidal.com/track/400";
    let tidal_r4 = "https://tidal.com/track/401";

    let (st, sc_sugg) = fx
        .req(
            "POST",
            "/v1/smart",
            Some(json!({ "name": "Suggested Ambig", "reach": "suggested", "tags": ["chill"] })),
        )
        .await;
    assert!(st == 200 || st == 201, "{sc_sugg}");
    let sc_sugg_id = sc_sugg["id"].as_str().unwrap().to_string();

    let (st, sc_me) = fx
        .req(
            "POST",
            "/v1/smart",
            Some(json!({ "name": "Me Ambig", "reach": "me", "tags": ["chill"] })),
        )
        .await;
    assert!(st == 200 || st == 201, "{sc_me}");
    let sc_me_id = sc_me["id"].as_str().unwrap().to_string();

    let (st, pl_r23) = fx
        .req(
            "POST",
            "/v1/playlists",
            Some(json!({ "name": "Ambig Rec", "uris": [rec_a_url] })),
        )
        .await;
    assert!(st == 200 || st == 201, "{pl_r23}");
    let pl_r23_id = pl_r23["summary"]["id"].as_str().unwrap().to_string();

    let (st, pl_r4) = fx
        .req(
            "POST",
            "/v1/playlists",
            Some(json!({ "name": "Ambig DataJson", "uris": [isrc_r4_url] })),
        )
        .await;
    assert!(st == 200 || st == 201, "{pl_r4}");
    let pl_r4_id = pl_r4["summary"]["id"].as_str().unwrap().to_string();

    fx.phone.close();

    let dir2 = tempfile::tempdir().unwrap();
    for ent in std::fs::read_dir(&dir_path).unwrap().flatten() {
        if ent.path().is_file() {
            std::fs::copy(ent.path(), dir2.path().join(ent.file_name())).unwrap();
        }
    }
    drop(fx);

    let data_path = dir2.path().join("data.json");
    let mut disk: Value = serde_json::from_slice(&std::fs::read(&data_path).unwrap()).unwrap();
    let now = pm_sources::now_unix();
    disk["suggested_enabled"] = json!(true);
    // Round 2 + Round 3 Scenario 1: tag both `rec_a_url` and `tidal_r23`, and label `rec_a_url` in suggested_cache.
    // Round 3 Scenario 2 + Round 4 Scenario 1: `isrc_r4` has multiple recordings ONLY in `data.json:suggested_isrc_ids`.
    disk["tags"][format!("{rec_a_url}\0chill")] = json!({
        "uri": rec_a_url, "label": "chill", "created_at": 1, "synced": false
    });
    disk["tags"][format!("{tidal_r23}\0chill")] = json!({
        "uri": tidal_r23, "label": "chill", "created_at": 2, "synced": false
    });
    disk["tags"][format!("{isrc_r4_url}\0chill")] = json!({
        "uri": isrc_r4_url, "label": "chill", "created_at": 3, "synced": false
    });
    disk["suggested_cache"][&rec_a_url] = json!({
        "uri": rec_a_url, "kind": "track", "mbid": rec_a, "isrcs": [isrc_r23],
        "artist_names": ["Artist A"], "labels": ["chill"], "genres": [], "credits": [],
        "status": "ok", "fetched_at": now, "next_retry_at": now + 86400
    });
    disk["suggested_cache"][&isrc_r4_url] = json!({
        "uri": isrc_r4_url, "kind": "track", "isrcs": [isrc_r4],
        "artist_names": ["Leaked Suggested Artist B"], "labels": ["chill"], "genres": [], "credits": [],
        "status": "ok", "fetched_at": now, "next_retry_at": now + 86400
    });
    disk["suggested_isrc_ids"][isrc_r4] = json!({
        "recordings": [rec_a, rec_b],
        "artists": [],
        "artist_names": [],
        "next_retry_at": now + 86400
    });
    std::fs::write(&data_path, serde_json::to_vec_pretty(&disk).unwrap()).unwrap();

    // `isrc-cache.json`:
    // - `isrc_recs[isrc_r23] = [rec_a, rec_b]`, `tidal_r23` has `isrc = isrc_r23, mbid = None`.
    // - `isrc_recs[isrc_r4]` is ABSENT! `tidal_r4` is a non-ambiguous cached track for `isrc_r4`,
    //   and `isrc_r4_url` has leaked cached metadata.
    let cache_path = dir2.path().join("isrc-cache.json");
    let cache_json = json!({
        "links": {
            rec_a_url.clone(): {
                "isrc": isrc_r23, "mbid": rec_a,
                "title": "Song A", "artist": "Artist A"
            },
            tidal_r23: {
                "isrc": isrc_r23,
                "title": "Song B", "artist": "Artist B", "album": "Album B",
                "image": "https://example.com/b.jpg", "duration_ms": 240000
            },
            isrc_r4_url.clone(): {
                "isrc": isrc_r4,
                "title": "Leaked ISRC Title", "artist": "Leaked Artist", "album": "Leaked Album",
                "image": "https://example.com/leaked.jpg", "duration_ms": 241000
            },
            tidal_r4: {
                "isrc": isrc_r4,
                "title": "Arbitrary Track 401", "artist": "Arbitrary Artist", "album": "Arbitrary Album",
                "image": "https://example.com/401.jpg", "duration_ms": 210000
            }
        },
        "isrc_recs": {
            isrc_r23: [rec_a, rec_b]
        },
        "mbid_isrcs": {
            rec_a: [isrc_r23]
        },
        "mbid_full": [rec_a]
    });
    std::fs::write(&cache_path, serde_json::to_vec_pretty(&cache_json).unwrap()).unwrap();

    // `bookmark-names.json`: NameCache entries for `tidal_r23` and `isrc_r4_url`.
    let names_path = dir2.path().join("bookmark-names.json");
    let names_json = json!({
        tidal_r23: {
            "title": "Song B", "artist": "Artist B", "image": "https://example.com/b.jpg",
            "kind": "track", "site": "TIDAL", "playable": "tidal:track:400",
            "album": "Album B", "isrc": isrc_r23, "duration_ms": 240000, "at": 1
        },
        isrc_r4_url.clone(): {
            "title": "Leaked NameCache Title", "artist": "Leaked Artist",
            "image": "https://example.com/leaked.jpg", "kind": "track",
            "album": "Leaked Album", "isrc": isrc_r4, "duration_ms": 241000, "at": 1
        }
    });
    std::fs::write(&names_path, serde_json::to_vec_pretty(&names_json).unwrap()).unwrap();

    let fx2 = Fx::new(dir2).await;
    fx2.stand.tidal_search_calls.store(0, Ordering::SeqCst);
    fx2.stand.qobuz_search_calls.store(0, Ordering::SeqCst);

    // 1. Tag search `#chill`:
    let hits = fx2.search_hits("#chill", "everywhere").await;
    let mb_a_id = format!("mb-{rec_a}");
    let ha = hits
        .iter()
        .find(|h| h["id"] == mb_a_id)
        .unwrap_or_else(|| panic!("recording A must stay separate in tag search: {hits:#?}"));
    assert_eq!(ha["title"], "Song A", "A must keep its own title: {ha}");
    assert!(ha["album"].is_null(), "A must not inherit B's album: {ha}");
    assert!(ha["image"].is_null(), "A must not inherit B's image: {ha}");
    assert!(
        ha["duration_ms"].is_null(),
        "A must not inherit B's duration: {ha}"
    );
    assert!(ha["uri"].is_null(), "A must not play B's stream: {ha}");
    assert_eq!(ha["page"], rec_a_url, "{ha}");

    let hb = hits
        .iter()
        .find(|h| h["page"] == tidal_r23)
        .unwrap_or_else(|| panic!("tidal B must remain separate hit in tag search: {hits:#?}"));
    assert!(
        !hb["keys"]
            .as_array()
            .is_some_and(|k| k.iter().any(|x| x == &format!("mb:{rec_a}"))),
        "tidal B must not fold with recording A: {hb}"
    );

    let hr4_id = format!("isrc-{isrc_r4}");
    let hr4 = hits
        .iter()
        .find(|h| h["id"] == hr4_id)
        .unwrap_or_else(|| panic!("isrc_r4 hit missing in tag search: {hits:#?}"));
    assert_eq!(
        hr4["title"], "Untitled on MusicBrainz",
        "ambiguous data.json ISRC must not leak NameCache/isrc_cache title: {hr4}"
    );
    assert!(
        hr4["subtitle"].is_null(),
        "ambiguous ISRC must not leak suggested_cache artist_names as subtitle: {hr4}"
    );
    assert!(hr4["album"].is_null(), "{hr4}");
    assert!(hr4["image"].is_null(), "{hr4}");
    assert!(hr4["duration_ms"].is_null(), "{hr4}");
    assert!(
        hr4["uri"].is_null(),
        "ambiguous data.json ISRC must not play arbitrary track: {hr4}"
    );

    // 2. Suggested smart collection AND `reach = "me"` smart collection:
    for (label, sid) in [("suggested", &sc_sugg_id), ("me", &sc_me_id)] {
        let (st, tracks) = fx2.req("GET", &format!("/v1/smart/{sid}/tracks"), None).await;
        assert_eq!(st, 200, "{label}: {tracks}");
        let items = tracks["items"].as_array().unwrap();
        let sa = items
            .iter()
            .find(|it| it["uri"] == rec_a_url)
            .unwrap_or_else(|| panic!("{label}: recording A must stay separate: {tracks}"));
        assert_eq!(sa["title"], "Song A", "{label}: {sa}");
        assert!(
            sa["album"].is_null(),
            "{label}: A must not inherit B's album: {sa}"
        );
        assert!(
            sa["image"].is_null(),
            "{label}: A must not inherit B's cover: {sa}"
        );
        assert!(
            sa["duration_ms"].is_null(),
            "{label}: A must not inherit B's duration: {sa}"
        );
        assert!(
            sa["stream_uri"].is_null(),
            "{label}: A must not play B's stream: {sa}"
        );
        assert!(sa["plays_from"].is_null(), "{label}: {sa}");

        let sr4 = items
            .iter()
            .find(|it| it["uri"] == isrc_r4_url)
            .unwrap_or_else(|| panic!("{label}: isrc_r4 missing: {tracks}"));
        assert!(
            sr4["title"].is_null(),
            "{label}: ambiguous data.json ISRC must not leak title: {sr4}"
        );
        assert!(
            sr4["artist"].is_null(),
            "{label}: ambiguous data.json ISRC must not leak artist_names: {sr4}"
        );
        assert!(sr4["album"].is_null(), "{label}: {sr4}");
        assert!(sr4["image"].is_null(), "{label}: {sr4}");
        assert!(
            sr4["stream_uri"].is_null(),
            "{label}: must not play arbitrary stream: {sr4}"
        );
        assert!(sr4["plays_from"].is_null(), "{label}: {sr4}");
    }

    // 3. Playlist `play-from` for both `rec_a_url` and `isrc_r4_url`:
    let (st, pf_r23) = fx2
        .req("GET", &format!("/v1/playlists/{pl_r23_id}/play-from"), None)
        .await;
    assert_eq!(st, 200, "{pf_r23}");
    let it_r23 = &pf_r23["items"][0];
    assert_eq!(it_r23["title"], "Song A", "{it_r23}");
    assert!(it_r23["album"].is_null(), "{it_r23}");
    assert!(it_r23["image"].is_null(), "{it_r23}");
    assert!(
        it_r23["stream_uri"].is_null(),
        "play-from must not play B for A: {it_r23}"
    );
    assert!(it_r23["plays_from"].is_null(), "{it_r23}");

    let (st, pf_r4) = fx2
        .req("GET", &format!("/v1/playlists/{pl_r4_id}/play-from"), None)
        .await;
    assert_eq!(st, 200, "{pf_r4}");
    let it_r4 = &pf_r4["items"][0];
    assert!(
        it_r4["title"].is_null(),
        "play-from must not leak title for ambiguous data.json ISRC: {it_r4}"
    );
    assert!(it_r4["album"].is_null(), "{it_r4}");
    assert!(it_r4["image"].is_null(), "{it_r4}");
    assert!(
        it_r4["stream_uri"].is_null(),
        "play-from must not play arbitrary track: {it_r4}"
    );
    assert!(it_r4["plays_from"].is_null(), "{it_r4}");

    // 4. Playlist detail/covers must not leak `isrc_r4` cover or metadata:
    let (st, det_r4) = fx2.req("GET", &format!("/v1/playlists/{pl_r4_id}"), None).await;
    assert_eq!(st, 200, "{det_r4}");
    assert_eq!(
        det_r4["summary"]["covers"].as_array().map(|a| a.len()),
        Some(0),
        "ambiguous data.json ISRC must not leak cover: {det_r4}"
    );
    assert!(
        det_r4["tracks"][0].is_null(),
        "ambiguous data.json ISRC must not leak track metadata: {det_r4}"
    );

    // 5. Uncached ambiguous ISRC (`ISRC_AMB_A` -> [REC_1, REC_2] on MusicBrainz) via item page
    //    and play-from must learn ambiguity from MB and run 0 TIDAL/Qobuz ISRC searches.
    let amb_isrc_url = format!("https://musicbrainz.org/isrc/{ISRC_AMB_A}");
    let (st, pg_amb) = fx2
        .req("GET", &format!("/v1/item/song/isrc-{ISRC_AMB_A}"), None)
        .await;
    assert_eq!(st, 200, "{pg_amb}");
    assert!(pg_amb["plays_from"].is_null(), "{pg_amb}");

    let (st, pl_amb) = fx2
        .req(
            "POST",
            "/v1/playlists",
            Some(json!({ "name": "Uncached Ambig", "uris": [amb_isrc_url] })),
        )
        .await;
    assert!(st == 200 || st == 201, "{pl_amb}");
    let pl_amb_id = pl_amb["summary"]["id"].as_str().unwrap().to_string();
    let (st, pf_amb) = fx2
        .req("GET", &format!("/v1/playlists/{pl_amb_id}/play-from"), None)
        .await;
    assert_eq!(st, 200, "{pf_amb}");
    assert!(pf_amb["items"][0]["stream_uri"].is_null(), "{pf_amb}");
    assert!(pf_amb["items"][0]["plays_from"].is_null(), "{pf_amb}");

    assert_eq!(
        fx2.stand.tidal_search_calls.load(Ordering::SeqCst),
        0,
        "ambiguous ISRC must never trigger network TIDAL ISRC search"
    );
    assert_eq!(
        fx2.stand.qobuz_search_calls.load(Ordering::SeqCst),
        0,
        "ambiguous ISRC must never trigger network Qobuz ISRC search"
    );

    fx2.phone.close();
}

#[tokio::test]
async fn phone_exact_recording_stream_survives_conflicting_mbid_links_across_search_suggested_and_play_from()
{
    let dir = tempfile::tempdir().unwrap();
    let dir_path = dir.path().to_path_buf();
    let fx = Fx::new(dir).await;

    let rec_a = REC_1;
    let rec_b = REC_2;
    let rec_c = REC_3;
    let rec_a_url = format!("https://musicbrainz.org/recording/{rec_a}");
    let rec_c_url = format!("https://musicbrainz.org/recording/{rec_c}");
    let isrc_exm = "GBEXM0000066";
    let isrc_miss_rec = "GBEXM0000067";
    let tidal_b = "https://tidal.com/track/200";
    let tidal_a = "https://tidal.com/track/201";
    let tidal_other = "https://tidal.com/track/202";

    let (st, sc) = fx
        .req(
            "POST",
            "/v1/smart",
            Some(json!({ "name": "Suggested Exact", "reach": "suggested", "tags": ["chill"] })),
        )
        .await;
    assert!(st == 200 || st == 201, "{sc}");
    let sc_id = sc["id"].as_str().unwrap().to_string();

    let (st, pl) = fx
        .req(
            "POST",
            "/v1/playlists",
            Some(json!({ "name": "Exact PF", "uris": [rec_a_url, rec_c_url] })),
        )
        .await;
    assert!(st == 200 || st == 201, "{pl}");
    let pl_id = pl["summary"]["id"].as_str().unwrap().to_string();

    fx.phone.close();

    let dir2 = tempfile::tempdir().unwrap();
    for ent in std::fs::read_dir(&dir_path).unwrap().flatten() {
        if ent.path().is_file() {
            std::fs::copy(ent.path(), dir2.path().join(ent.file_name())).unwrap();
        }
    }
    drop(fx);

    let data_path = dir2.path().join("data.json");
    let mut disk: Value = serde_json::from_slice(&std::fs::read(&data_path).unwrap()).unwrap();
    let now = pm_sources::now_unix();
    disk["suggested_enabled"] = json!(true);
    for (u, ts) in [(&rec_a_url, 1), (&rec_c_url, 2)] {
        disk["tags"][format!("{u}\0chill")] = json!({
            "uri": u, "label": "chill", "created_at": ts, "synced": false
        });
    }
    disk["suggested_cache"][&rec_a_url] = json!({
        "uri": rec_a_url, "kind": "track", "mbid": rec_a, "isrcs": [isrc_exm],
        "artist_names": ["Artist A"], "labels": ["chill"], "genres": [], "credits": [],
        "status": "ok", "fetched_at": now, "next_retry_at": now + 86400
    });
    disk["suggested_cache"][&rec_c_url] = json!({
        "uri": rec_c_url, "kind": "track", "mbid": rec_c, "isrcs": [isrc_miss_rec],
        "artist_names": ["Artist C"], "labels": ["chill"], "genres": [], "credits": [],
        "status": "ok", "fetched_at": now, "next_retry_at": now + 86400
    });
    std::fs::write(&data_path, serde_json::to_vec_pretty(&disk).unwrap()).unwrap();

    // No `isrc_recs` entry for either ISRC.
    // `tidal_b` (200) sorts BEFORE `tidal_a` (201) in BTreeMap, mapped to `rec_b` and `rec_a`.
    // For `rec_c` (`isrc_miss_rec`), only `tidal_other` (202, mapped to `rec_b`) exists:
    // resolving `rec_c` must return NO stream and must NOT fall back to network ISRC search!
    let cache_path = dir2.path().join("isrc-cache.json");
    let cache_json = json!({
        "links": {
            rec_a_url.clone(): { "isrc": isrc_exm, "mbid": rec_a, "title": "Song A", "artist": "Artist A" },
            tidal_b: { "isrc": isrc_exm, "mbid": rec_b, "title": "Song B", "artist": "Artist B", "album": "Album B" },
            tidal_a: { "isrc": isrc_exm, "mbid": rec_a, "title": "Song A", "artist": "Artist A", "album": "Album A" },
            rec_c_url.clone(): { "isrc": isrc_miss_rec, "mbid": rec_c, "title": "Song C", "artist": "Artist C" },
            tidal_other: { "isrc": isrc_miss_rec, "mbid": rec_b, "title": "Song Other", "artist": "Artist B", "album": "Album Other" }
        },
        "mbid_isrcs": {
            rec_a: [isrc_exm],
            rec_c: [isrc_miss_rec]
        },
        "mbid_full": [rec_a, rec_c]
    });
    std::fs::write(&cache_path, serde_json::to_vec_pretty(&cache_json).unwrap()).unwrap();

    let fx2 = Fx::new(dir2).await;
    fx2.stand.tidal_search_calls.store(0, Ordering::SeqCst);
    fx2.stand.qobuz_search_calls.store(0, Ordering::SeqCst);

    // 1. Tag search `#chill`:
    let hits = fx2.search_hits("#chill", "everywhere").await;
    let ha = hits
        .iter()
        .find(|h| {
            h["keys"]
                .as_array()
                .is_some_and(|k| k.iter().any(|x| x == &format!("mb:{rec_a}")))
        })
        .unwrap_or_else(|| panic!("missing recording A in tag search: {hits:#?}"));
    assert_eq!(ha["title"], "Song A", "{ha}");
    assert_eq!(ha["album"], "Album A", "{ha}");
    assert_eq!(
        ha["uri"], "tidal:track:201",
        "must play exact TIDAL A, not B: {ha}"
    );

    let hc = hits
        .iter()
        .find(|h| {
            h["keys"]
                .as_array()
                .is_some_and(|k| k.iter().any(|x| x == &format!("mb:{rec_c}")))
        })
        .unwrap_or_else(|| panic!("missing recording C in tag search: {hits:#?}"));
    assert_eq!(hc["title"], "Song C", "{hc}");
    assert!(hc["uri"].is_null(), "C must not play mismatched B track: {hc}");

    // 2. Suggested smart collection:
    let (st, tracks) = fx2.req("GET", &format!("/v1/smart/{sc_id}/tracks"), None).await;
    assert_eq!(st, 200, "{tracks}");
    let items = tracks["items"].as_array().unwrap();
    let sa = items
        .iter()
        .find(|it| it["uri"] == tidal_a || it["uri"] == rec_a_url)
        .unwrap_or_else(|| panic!("missing recording A in Suggested: {tracks}"));
    assert_eq!(sa["title"], "Song A", "{sa}");
    assert_eq!(sa["album"], "Album A", "{sa}");
    assert_eq!(
        sa["stream_uri"], "tidal:track:201",
        "Suggested must keep exact TIDAL A: {sa}"
    );
    assert_eq!(sa["plays_from"]["service"], "tidal", "{sa}");

    let sc_it = items
        .iter()
        .find(|it| it["uri"] == rec_c_url)
        .unwrap_or_else(|| panic!("missing recording C in Suggested: {tracks}"));
    assert_eq!(sc_it["title"], "Song C", "{sc_it}");
    assert!(
        sc_it["stream_uri"].is_null(),
        "Suggested C must not play mismatched track: {sc_it}"
    );
    assert!(sc_it["plays_from"].is_null(), "{sc_it}");

    // 3. Playlist `play-from`:
    let (st, pf) = fx2
        .req("GET", &format!("/v1/playlists/{pl_id}/play-from"), None)
        .await;
    assert_eq!(st, 200, "{pf}");
    let p_a = &pf["items"][0];
    assert_eq!(p_a["title"], "Song A", "{p_a}");
    assert_eq!(p_a["album"], "Album A", "{p_a}");
    assert_eq!(
        p_a["stream_uri"], "tidal:track:201",
        "play-from must keep exact TIDAL A: {p_a}"
    );
    assert_eq!(p_a["plays_from"]["service"], "tidal", "{p_a}");

    let p_c = &pf["items"][1];
    assert_eq!(p_c["title"], "Song C", "{p_c}");
    assert!(
        p_c["stream_uri"].is_null(),
        "play-from C must not play mismatched track: {p_c}"
    );
    assert!(p_c["plays_from"].is_null(), "{p_c}");

    // 4. Item page & Describe for exact recording A vs mismatched C:
    let (st, pg_a) = fx2.req("GET", &format!("/v1/item/song/mb-{rec_a}"), None).await;
    assert_eq!(st, 200, "{pg_a}");
    assert_eq!(pg_a["title"], "Song A", "{pg_a}");
    assert_eq!(pg_a["plays_from"]["service"], "tidal", "{pg_a}");
    assert_eq!(pg_a["plays_from"]["id"], "tidal:track:201", "{pg_a}");
    assert_eq!(pg_a["songs"][0]["uri"], "tidal:track:201", "{pg_a}");
    assert!(
        pg_a["also_on"]
            .as_array()
            .is_some_and(|srcs| srcs.iter().any(|s| s["id"] == "tidal:track:201")),
        "item page for A must select TIDAL 201: {pg_a}"
    );
    assert!(
        !pg_a["also_on"]
            .as_array()
            .is_some_and(|srcs| srcs.iter().any(|s| s["id"] == "tidal:track:200")),
        "item page for A must not include TIDAL B (200): {pg_a}"
    );

    let (st, pg_c) = fx2.req("GET", &format!("/v1/item/song/mb-{rec_c}"), None).await;
    assert_eq!(st, 200, "{pg_c}");
    assert!(
        pg_c["plays_from"].is_null(),
        "item page for C must not play mismatched track: {pg_c}"
    );

    for cached_only in [true, false] {
        let (st, desc) = fx2
            .req(
                "POST",
                "/v1/discover/describe",
                Some(json!({ "uris": [rec_a_url, rec_c_url], "cached_only": cached_only })),
            )
            .await;
        assert_eq!(st, 200, "cached_only={cached_only}: {desc}");
        let items = desc.as_array().unwrap();
        assert_eq!(
            items[0]["title"], "Song A",
            "cached_only={cached_only}: {items:?}"
        );
        assert_eq!(
            items[0]["playable"], "tidal:track:201",
            "describe A must play TIDAL 201 (cached_only={cached_only}): {items:?}"
        );
        assert!(
            items[1]["playable"].is_null() && items[1]["plays_from"].is_null(),
            "describe C must not play mismatched B (cached_only={cached_only}): {items:?}"
        );
    }

    assert_eq!(
        fx2.stand.tidal_search_calls.load(Ordering::SeqCst),
        0,
        "conflicting/mismatched MBID ISRC must not trigger unqualified network TIDAL search"
    );
    assert_eq!(
        fx2.stand.qobuz_search_calls.load(Ordering::SeqCst),
        0,
        "conflicting/mismatched MBID ISRC must not trigger unqualified network Qobuz search"
    );

    // 5. Real online `[A, B]` MusicBrainz `isrc_recs` + multi-recording Pinakes card on concrete
    //    `tidal_a` transition -> flush -> reopen offline:
    //    Query bare `isrc-GBEXM0000066` so `ensure_isrc_recs_until` records
    //    `isrc_recs["GBEXM0000066"] = [REC_1, REC_2]`, then save a multi-recording Pinakes card
    //    (`recordings: [REC_1, REC_2]`) onto `tidal_a`, flush, and reopen completely offline.
    //    Exact per-link MBID mappings (`tidal_a -> REC_1`, `tidal_b -> REC_2`) must survive!
    let (st, pg_amb_exm) = fx2
        .req("GET", &format!("/v1/item/song/isrc-{isrc_exm}"), None)
        .await;
    assert_eq!(st, 200, "{pg_amb_exm}");
    assert!(
        pg_amb_exm["plays_from"].is_null(),
        "bare isrc-{isrc_exm} must be unplayable once MB returns [A, B]: {pg_amb_exm}"
    );
    *fx2.stand.tag_cards.lock().unwrap() = vec![json!({
        "id": "amb-exm-tidal-a",
        "uri": tidal_a,
        "status": "ok",
        "type": "MusicRecording",
        "name": "Song A",
        "site": "TIDAL",
        "mbid": rec_a,
        "recordings": [rec_a, rec_b],
        "isrc": isrc_exm
    })];
    let (st, tag_resp) = fx2.req("GET", "/v1/home/tag?labels=chill", None).await;
    assert_eq!(st, 200, "{tag_resp}");
    fx2.phone.close();
    let dir3_path = fx2._dir.path().to_path_buf();
    let dir3 = tempfile::tempdir().unwrap();
    for ent in std::fs::read_dir(&dir3_path).unwrap().flatten() {
        if ent.path().is_file() {
            std::fs::copy(ent.path(), dir3.path().join(ent.file_name())).unwrap();
        }
    }
    drop(fx2);

    let fx3 = Fx::new(dir3).await;
    fx3.stand.down.store(true, Ordering::SeqCst);
    fx3.phone.set_musicbrainz_base("http://127.0.0.1:9");
    fx3.phone.set_pinakes_base("http://127.0.0.1:9");

    let hits3 = fx3.search_hits("#chill", "everywhere").await;
    let ha3 = hits3
        .iter()
        .find(|h| {
            h["keys"]
                .as_array()
                .is_some_and(|k| k.iter().any(|x| x == &format!("mb:{rec_a}")))
        })
        .unwrap_or_else(|| panic!("offline tag search lost A after [A,B] lookup: {hits3:#?}"));
    assert_eq!(ha3["uri"], "tidal:track:201", "{ha3}");

    let (st, tracks3) = fx3.req("GET", &format!("/v1/smart/{sc_id}/tracks"), None).await;
    assert_eq!(st, 200, "{tracks3}");
    let sa3 = tracks3["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|it| it["uri"] == tidal_a || it["uri"] == rec_a_url)
        .unwrap_or_else(|| panic!("offline Suggested lost A after [A,B] lookup: {tracks3}"));
    assert_eq!(sa3["stream_uri"], "tidal:track:201", "{sa3}");

    let (st, pf3) = fx3
        .req("GET", &format!("/v1/playlists/{pl_id}/play-from"), None)
        .await;
    assert_eq!(st, 200, "{pf3}");
    assert_eq!(pf3["items"][0]["stream_uri"], "tidal:track:201", "{pf3}");

    let (st, pg_a3) = fx3.req("GET", &format!("/v1/item/song/mb-{rec_a}"), None).await;
    assert_eq!(st, 200, "{pg_a3}");
    assert_eq!(pg_a3["plays_from"]["service"], "tidal", "{pg_a3}");

    let (st, desc3) = fx3
        .req(
            "POST",
            "/v1/discover/describe",
            Some(json!({ "uris": [rec_a_url], "cached_only": true })),
        )
        .await;
    assert_eq!(st, 200, "{desc3}");
    assert_eq!(desc3[0]["playable"], "tidal:track:201", "{desc3}");

    fx3.phone.close();
}

#[tokio::test]
async fn phone_cached_isrc_and_stalled_search_invalidate_when_ambiguity_arrives() {
    // Part A: Cached-before-MB: bare `isrc/ISRC_AMB_A` has cached `tidal/301` (`mbid: None`)
    // and NO `isrc_recs` yet. Online MusicBrainz learns `[REC_1, REC_2]`; item, Describe, and
    // Suggested must rebuild after the MB lookup and return NO stream or leaked metadata.
    let amb_uri = format!("https://musicbrainz.org/isrc/{ISRC_AMB_A}");
    let seed_cached_before_mb = |dir_path: &std::path::Path| {
        let data_path = dir_path.join("data.json");
        let mut disk: Value = if data_path.exists() {
            serde_json::from_slice(&std::fs::read(&data_path).unwrap()).unwrap()
        } else {
            json!({})
        };
        let now = pm_sources::now_unix();
        disk["suggested_enabled"] = json!(true);
        disk["tags"][format!("{amb_uri}\0chill")] = json!({
            "uri": amb_uri, "label": "chill", "created_at": 1, "synced": false
        });
        disk["suggested_cache"][&amb_uri] = json!({
            "uri": amb_uri, "kind": "track", "isrcs": [ISRC_AMB_A],
            "artist_names": ["Stale Cached Artist"], "labels": ["chill"],
            "genres": [], "credits": [], "status": "ok",
            "fetched_at": now, "next_retry_at": now + 86400
        });
        std::fs::write(&data_path, serde_json::to_vec_pretty(&disk).unwrap()).unwrap();

        let cache_json = json!({
            "links": {
                "https://tidal.com/track/301": {
                    "isrc": ISRC_AMB_A,
                    "title": "Stale Chain A",
                    "artist": "Stale Cached Artist",
                    "album": "Stale Album",
                    "album_id": "tidal-301-alb",
                    "image": "https://example.com/301.jpg",
                    "duration_ms": 210000
                },
                amb_uri.clone(): {
                    "isrc": ISRC_AMB_A,
                    "title": "Stale Chain A",
                    "artist": "Stale Cached Artist",
                    "album": "Stale Album",
                    "album_id": "tidal-301-alb",
                    "duration_ms": 210000
                }
            }
        });
        std::fs::write(
            dir_path.join("isrc-cache.json"),
            serde_json::to_vec_pretty(&cache_json).unwrap(),
        )
        .unwrap();
    };

    for check in ["item", "describe", "suggested"] {
        let dir = tempfile::tempdir().unwrap();
        let dir_path = dir.path().to_path_buf();
        let fx = Fx::new(dir).await;
        let sc_id = if check == "suggested" {
            let (st, sc) = fx
                .req(
                    "POST",
                    "/v1/smart",
                    Some(json!({ "name": "CachedBeforeMB", "reach": "suggested", "tags": ["chill"] })),
                )
                .await;
            assert!(st == 200 || st == 201, "{sc}");
            Some(sc["id"].as_str().unwrap().to_string())
        } else {
            None
        };
        fx.phone.close();
        let dir2 = tempfile::tempdir().unwrap();
        for ent in std::fs::read_dir(&dir_path).unwrap().flatten() {
            if ent.path().is_file() {
                std::fs::copy(ent.path(), dir2.path().join(ent.file_name())).unwrap();
            }
        }
        drop(fx);
        seed_cached_before_mb(dir2.path());

        let fx2 = Fx::new(dir2).await;
        fx2.stand.tidal_search_calls.store(0, Ordering::SeqCst);
        fx2.stand.qobuz_search_calls.store(0, Ordering::SeqCst);

        match check {
            "item" => {
                let (st, pg) = fx2
                    .req("GET", &format!("/v1/item/song/isrc-{ISRC_AMB_A}"), None)
                    .await;
                assert_eq!(st, 200, "{pg}");
                assert!(
                    pg["plays_from"].is_null(),
                    "cached-before-MB item must clear stream: {pg}"
                );
                assert!(
                    pg["songs"][0]["uri"].is_null(),
                    "cached-before-MB item must clear song stream uri: {pg}"
                );
                assert!(
                    pg["also_on"].as_array().is_some_and(|s| s.is_empty()),
                    "cached-before-MB item must clear also_on sources: {pg}"
                );
            }
            "describe" => {
                let (st, desc) = fx2
                    .req(
                        "POST",
                        "/v1/discover/describe",
                        Some(json!({ "uris": [&amb_uri], "cached_only": false })),
                    )
                    .await;
                assert_eq!(st, 200, "{desc}");
                let it = &desc[0];
                assert_eq!(it["uri"], amb_uri, "{desc}");
                assert!(
                    it["playable"].is_null(),
                    "cached-before-MB describe must clear playable: {it}"
                );
                assert!(
                    it["plays_from"].is_null(),
                    "cached-before-MB describe must clear plays_from: {it}"
                );
                assert!(
                    it["title"].is_null(),
                    "cached-before-MB describe must clear title: {it}"
                );
            }
            "suggested" => {
                let sid = sc_id.unwrap();
                let (st, tracks) = fx2.req("GET", &format!("/v1/smart/{sid}/tracks"), None).await;
                assert_eq!(st, 200, "{tracks}");
                let it = tracks["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|x| x["uri"] == amb_uri)
                    .unwrap_or_else(|| panic!("missing amb_uri in Suggested: {tracks}"));
                assert!(
                    it["stream_uri"].is_null() && it["plays_from"].is_null(),
                    "cached-before-MB Suggested must clear stream: {it}"
                );
                assert!(
                    it["title"].is_null()
                        && it["artist"].is_null()
                        && it["album"].is_null()
                        && it["album_id"].is_null()
                        && it["image"].is_null()
                        && it["duration_ms"].is_null(),
                    "cached-before-MB Suggested must clear stale meta (incl. album_id and duration_ms): {it}"
                );
            }
            _ => unreachable!(),
        }
        assert_eq!(fx2.stand.tidal_search_calls.load(Ordering::SeqCst), 0, "{check}");
        assert_eq!(fx2.stand.qobuz_search_calls.load(Ordering::SeqCst), 0, "{check}");
        fx2.phone.close();
    }

    // Part B: Ambiguity learned while TIDAL ISRC search is stalled:
    // `GBSTALL00099` starts uncached and passes initial qualification, stalls inside TIDAL
    // search while `data.json:suggested_isrc_ids[GBSTALL00099]` records `[REC_1, REC_2]`, then
    // TIDAL returns `Found` (track 499). Item, Describe, and Suggested must all discard the
    // late hit.
    let stall_isrc = "GBSTL0000099";
    let stall_uri = format!("https://musicbrainz.org/isrc/{stall_isrc}");
    for check in ["item", "describe", "suggested"] {
        let dir = tempfile::tempdir().unwrap();
        let fx = Fx::new(dir).await;
        let data_path = fx._dir.path().join("data.json");
        if check == "suggested" {
            let (st, sc) = fx
                .req(
                    "POST",
                    "/v1/smart",
                    Some(json!({ "name": "StalledSearch", "reach": "suggested", "tags": ["chill"] })),
                )
                .await;
            assert!(st == 200 || st == 201, "{sc}");
            fx.phone.close();
            let dir_path = fx._dir.path().to_path_buf();
            let dir2 = tempfile::tempdir().unwrap();
            for ent in std::fs::read_dir(&dir_path).unwrap().flatten() {
                if ent.path().is_file() {
                    std::fs::copy(ent.path(), dir2.path().join(ent.file_name())).unwrap();
                }
            }
            drop(fx);
            let dp = dir2.path().join("data.json");
            let now = pm_sources::now_unix();
            let mut disk: Value = serde_json::from_slice(&std::fs::read(&dp).unwrap()).unwrap();
            disk["suggested_enabled"] = json!(true);
            disk["tags"][format!("{stall_uri}\0chill")] = json!({
                "uri": stall_uri, "label": "chill", "created_at": 1, "synced": false
            });
            disk["suggested_cache"][&stall_uri] = json!({
                "uri": stall_uri, "kind": "track", "isrcs": [stall_isrc],
                "artist_names": [], "labels": ["chill"],
                "genres": [], "credits": [], "status": "ok",
                "fetched_at": now, "next_retry_at": now + 86400
            });
            std::fs::write(&dp, serde_json::to_vec_pretty(&disk).unwrap()).unwrap();
            let fx2 = Fx::new(dir2).await;
            fx2.stand.pause_tidal_search.store(true, Ordering::SeqCst);
            let sid = sc["id"].as_str().unwrap().to_string();
            let dp2 = fx2._dir.path().join("data.json");
            let smart_path = format!("/v1/smart/{sid}/tracks");
            let req_fut = fx2.req("GET", &smart_path, None);
            let inj_fut = async {
                tokio::time::timeout(Duration::from_secs(10), fx2.stand.tidal_search_started.notified())
                    .await
                    .expect("TIDAL search should start for Suggested stall test");
                let now = pm_sources::now_unix();
                let mut disk: Value = serde_json::from_slice(&std::fs::read(&dp2).unwrap()).unwrap();
                disk["suggested_isrc_ids"][stall_isrc] = json!({
                    "recordings": [REC_1, REC_2],
                    "artists": [],
                    "artist_names": [],
                    "next_retry_at": now + 86400
                });
                let tmp = dp2.with_extension("json.tmp");
                std::fs::write(&tmp, serde_json::to_vec_pretty(&disk).unwrap()).unwrap();
                std::fs::rename(&tmp, &dp2).unwrap();
                fx2.stand.pause_tidal_search.store(false, Ordering::SeqCst);
                fx2.stand.tidal_search_release.notify_one();
            };
            let ((st, body), ()) = tokio::join!(req_fut, inj_fut);
            assert_eq!(st, 200, "{body}");
            assert!(
                fx2.stand.tidal_search_calls.load(Ordering::SeqCst) >= 1,
                "expected TIDAL search to have run before invalidation"
            );
            let it = body["items"]
                .as_array()
                .unwrap()
                .iter()
                .find(|x| x["uri"] == stall_uri)
                .unwrap_or_else(|| panic!("missing stall_uri in Suggested: {body}"));
            assert!(
                it["stream_uri"].is_null() && it["plays_from"].is_null(),
                "stalled TIDAL search must be discarded in Suggested: {it}"
            );
            fx2.phone.close();
            continue;
        }

        // Ensure `data.json` exists on disk before concurrent update during stalled search.
        let (st, _) = fx.req("GET", "/v1/me", None).await;
        assert_eq!(st, 200);
        if !data_path.exists() {
            let _ = fx
                .req(
                    "PUT",
                    "/v1/tags",
                    Some(json!({ "uri": "https://tidal.com/track/101", "label": "warm" })),
                )
                .await;
        }

        fx.stand.pause_tidal_search.store(true, Ordering::SeqCst);
        let inj_fut = async {
            tokio::time::timeout(Duration::from_secs(10), fx.stand.tidal_search_started.notified())
                .await
                .expect("TIDAL search should start for stall test");
            let now = pm_sources::now_unix();
            let mut disk: Value = serde_json::from_slice(&std::fs::read(&data_path).unwrap()).unwrap();
            disk["suggested_isrc_ids"][stall_isrc] = json!({
                "recordings": [REC_1, REC_2],
                "artists": [],
                "artist_names": [],
                "next_retry_at": now + 86400
            });
            let tmp = data_path.with_extension("json.tmp");
            std::fs::write(&tmp, serde_json::to_vec_pretty(&disk).unwrap()).unwrap();
            std::fs::rename(&tmp, &data_path).unwrap();
            fx.stand.pause_tidal_search.store(false, Ordering::SeqCst);
            fx.stand.tidal_search_release.notify_one();
        };

        if check == "item" {
            let item_path = format!("/v1/item/song/isrc-{stall_isrc}");
            let req_fut = fx.req("GET", &item_path, None);
            let ((st, pg), ()) = tokio::join!(req_fut, inj_fut);
            assert_eq!(st, 200, "{pg}");
            assert!(
                fx.stand.tidal_search_calls.load(Ordering::SeqCst) >= 1,
                "expected TIDAL search to have run before invalidation"
            );
            assert!(
                pg["plays_from"].is_null(),
                "stalled TIDAL hit must be discarded in item page: {pg}"
            );
        } else {
            let req_fut = fx.req(
                "POST",
                "/v1/discover/describe",
                Some(json!({ "uris": [&stall_uri], "cached_only": false })),
            );
            let ((st, desc), ()) = tokio::join!(req_fut, inj_fut);
            assert_eq!(st, 200, "{desc}");
            assert!(
                fx.stand.tidal_search_calls.load(Ordering::SeqCst) >= 1,
                "expected TIDAL search to have run before invalidation"
            );
            let it = &desc[0];
            assert_eq!(it["uri"], stall_uri, "{desc}");
            assert!(
                it["playable"].is_null() && it["plays_from"].is_null(),
                "stalled TIDAL hit must be discarded in describe: {it}"
            );
        }
        fx.phone.close();
    }

    // Part C: Pre-await cached source on Qobuz while TIDAL search returns `Empty` or
    // `Unfinished` (timeout) AND `data.json` becomes `[REC_1, REC_2]` or corrupt/unreadable:
    // item and Describe must still rebuild from `eff_snap` and revoke Qobuz's cached stream/meta.
    for (isrc_case, corrupt_during_wait) in [
        ("GBEMP0000097", false),
        ("GBUNF0000098", false),
        ("GBEMP0000097", true),
    ] {
        for check in ["item", "describe"] {
            let dir = tempfile::tempdir().unwrap();
            let dir_path = dir.path().to_path_buf();
            let fx = Fx::new(dir).await;
            let (st, _) = fx
                .req(
                    "PUT",
                    "/v1/tags",
                    Some(json!({ "uri": "https://tidal.com/track/101", "label": "warm" })),
                )
                .await;
            assert_eq!(st, 200);
            fx.phone.close();

            let dir2 = tempfile::tempdir().unwrap();
            for ent in std::fs::read_dir(&dir_path).unwrap().flatten() {
                if ent.path().is_file() {
                    std::fs::copy(ent.path(), dir2.path().join(ent.file_name())).unwrap();
                }
            }
            drop(fx);

            let isrc_uri = format!("https://musicbrainz.org/isrc/{isrc_case}");
            let cache_json = json!({
                "links": {
                    "https://open.qobuz.com/track/598": {
                        "isrc": isrc_case,
                        "title": "Pre-Await Qobuz Title",
                        "artist": "Pre-Await Qobuz Artist",
                        "album": "Pre-Await Qobuz Album"
                    }
                },
                "isrc_recs": { isrc_case: [] }
            });
            std::fs::write(
                dir2.path().join("isrc-cache.json"),
                serde_json::to_vec_pretty(&cache_json).unwrap(),
            )
            .unwrap();

            let fx2 = Fx::new(dir2).await;
            let dp2 = fx2._dir.path().join("data.json");
            fx2.stand.pause_tidal_search.store(true, Ordering::SeqCst);
            let inj_fut = async {
                tokio::time::timeout(Duration::from_secs(10), fx2.stand.tidal_search_started.notified())
                    .await
                    .expect("TIDAL search should start with cached Qobuz fallback");
                let tmp = dp2.with_extension("json.tmp");
                if corrupt_during_wait {
                    std::fs::write(&tmp, b"{corrupt mid wait").unwrap();
                } else {
                    let now = pm_sources::now_unix();
                    let mut disk: Value = serde_json::from_slice(&std::fs::read(&dp2).unwrap()).unwrap();
                    disk["suggested_isrc_ids"][isrc_case] = json!({
                        "recordings": [REC_1, REC_2],
                        "artists": [],
                        "artist_names": [],
                        "next_retry_at": now + 86400
                    });
                    std::fs::write(&tmp, serde_json::to_vec_pretty(&disk).unwrap()).unwrap();
                }
                std::fs::rename(&tmp, &dp2).unwrap();
                fx2.stand.pause_tidal_search.store(false, Ordering::SeqCst);
                fx2.stand.tidal_search_release.notify_one();
            };

            if check == "item" {
                let item_path = format!("/v1/item/song/isrc-{isrc_case}");
                let req_fut = fx2.req("GET", &item_path, None);
                let ((st, pg), ()) = tokio::join!(req_fut, inj_fut);
                assert_eq!(st, 200, "{pg}");
                assert!(
                    pg["plays_from"].is_null() && pg["songs"][0]["uri"].is_null(),
                    "Empty/Unfinished TIDAL search must revoke pre-await Qobuz cache in item (case={isrc_case}, corrupt={corrupt_during_wait}): {pg}"
                );
            } else {
                let req_fut = fx2.req(
                    "POST",
                    "/v1/discover/describe",
                    Some(json!({ "uris": [&isrc_uri], "cached_only": false })),
                );
                let ((st, desc), ()) = tokio::join!(req_fut, inj_fut);
                assert_eq!(st, 200, "{desc}");
                let it = &desc[0];
                assert!(
                    it["playable"].is_null() && it["plays_from"].is_null() && it["title"].is_null(),
                    "Empty/Unfinished TIDAL search must revoke pre-await Qobuz cache in describe (case={isrc_case}, corrupt={corrupt_during_wait}): {it}"
                );
            }
            fx2.phone.close();
        }
    }

    // Part D: Singleton-to-multi (`[REC_1] -> [REC_1, REC_2]`) and unreadable `data.json` while
    // Qobuz ISRC search is stalled on bare `isrc/...` with exact cached `tidal/... -> mbid: REC_1`
    // in both Suggested and playlist `play-from`.
    for (endpoint, corrupt_during_wait) in [("suggested", false), ("play-from", false), ("play-from", true)] {
        let sgl_isrc = if endpoint == "suggested" {
            "GBSGL0000071"
        } else {
            "GBSGL0000072"
        };
        let sgl_uri = format!("https://musicbrainz.org/isrc/{sgl_isrc}");
        let dir = tempfile::tempdir().unwrap();
        let dir_path = dir.path().to_path_buf();
        let fx = Fx::new(dir).await;
        let id = if endpoint == "suggested" {
            let (st, sc) = fx
                .req(
                    "POST",
                    "/v1/smart",
                    Some(json!({ "name": "SingletonTransition", "reach": "suggested", "tags": ["chill"] })),
                )
                .await;
            assert!(st == 200 || st == 201, "{sc}");
            sc["id"].as_str().unwrap().to_string()
        } else {
            let (st, pl) = fx
                .req(
                    "POST",
                    "/v1/playlists",
                    Some(json!({ "name": "SingletonPF", "uris": [&sgl_uri] })),
                )
                .await;
            assert!(st == 200 || st == 201, "{pl}");
            pl["summary"]["id"].as_str().unwrap().to_string()
        };
        fx.phone.close();

        let dir2 = tempfile::tempdir().unwrap();
        for ent in std::fs::read_dir(&dir_path).unwrap().flatten() {
            if ent.path().is_file() {
                std::fs::copy(ent.path(), dir2.path().join(ent.file_name())).unwrap();
            }
        }
        drop(fx);

        let now = pm_sources::now_unix();
        let dp = dir2.path().join("data.json");
        let mut disk: Value = serde_json::from_slice(&std::fs::read(&dp).unwrap()).unwrap();
        disk["suggested_enabled"] = json!(true);
        if endpoint == "suggested" {
            disk["tags"][format!("{sgl_uri}\0chill")] = json!({
                "uri": sgl_uri, "label": "chill", "created_at": 1, "synced": false
            });
            disk["suggested_cache"][&sgl_uri] = json!({
                "uri": sgl_uri, "kind": "track", "mbid": REC_1, "isrcs": [sgl_isrc],
                "artist_names": ["Singleton Artist A"], "labels": ["chill"],
                "genres": [], "credits": [], "status": "ok",
                "fetched_at": now, "next_retry_at": now + 86400
            });
        }
        disk["suggested_isrc_ids"][sgl_isrc] = json!({
            "recordings": [REC_1],
            "artists": [],
            "artist_names": [],
            "next_retry_at": now + 86400
        });
        std::fs::write(&dp, serde_json::to_vec_pretty(&disk).unwrap()).unwrap();

        let cache_json = json!({
            "links": {
                "https://tidal.com/track/701": {
                    "isrc": sgl_isrc,
                    "mbid": REC_1,
                    "title": "Singleton Song A",
                    "artist": "Singleton Artist A",
                    "album": "Singleton Album A"
                }
            }
        });
        std::fs::write(
            dir2.path().join("isrc-cache.json"),
            serde_json::to_vec_pretty(&cache_json).unwrap(),
        )
        .unwrap();

        let fx2 = Fx::new(dir2).await;
        let dp2 = fx2._dir.path().join("data.json");
        fx2.stand.pause_qobuz_search.store(true, Ordering::SeqCst);
        let path = if endpoint == "suggested" {
            format!("/v1/smart/{id}/tracks")
        } else {
            format!("/v1/playlists/{id}/play-from")
        };
        let req_fut = fx2.req("GET", &path, None);
        let inj_fut = async {
            tokio::time::timeout(Duration::from_secs(10), fx2.stand.qobuz_search_started.notified())
                .await
                .expect("Qobuz search should start for singleton transition test");
            let tmp = dp2.with_extension("json.tmp");
            if corrupt_during_wait {
                std::fs::write(&tmp, b"{corrupt singleton data").unwrap();
            } else {
                let now = pm_sources::now_unix();
                let mut disk: Value = serde_json::from_slice(&std::fs::read(&dp2).unwrap()).unwrap();
                disk["suggested_isrc_ids"][sgl_isrc] = json!({
                    "recordings": [REC_1, REC_2],
                    "artists": [],
                    "artist_names": [],
                    "next_retry_at": now + 86400
                });
                std::fs::write(&tmp, serde_json::to_vec_pretty(&disk).unwrap()).unwrap();
            }
            std::fs::rename(&tmp, &dp2).unwrap();
            fx2.stand.pause_qobuz_search.store(false, Ordering::SeqCst);
            fx2.stand.qobuz_search_release.notify_one();
        };

        let ((st, body), ()) = tokio::join!(req_fut, inj_fut);
        assert_eq!(st, 200, "{body}");
        assert!(
            fx2.stand.qobuz_search_calls.load(Ordering::SeqCst) >= 1,
            "expected Qobuz search to run during {endpoint} stall test"
        );
        let it = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|x| x["uri"] == sgl_uri)
            .unwrap_or_else(|| panic!("missing {sgl_uri} in {endpoint}: {body}"));
        assert!(
            it["stream_uri"].is_null() && it["plays_from"].is_null(),
            "singleton-to-multi/unreadable transition in {endpoint} (corrupt={corrupt_during_wait}) must drop derived recording & TIDAL A stream: {it}"
        );
        assert!(
            it["title"].is_null() && it["artist"].is_null(),
            "singleton-to-multi/unreadable transition in {endpoint} must clear stale metadata: {it}"
        );
        fx2.phone.close();
    }
}

#[tokio::test]
async fn phone_unreadable_data_or_isrc_cache_fails_closed_for_isrc_playback() {
    let isrc_unr = "GBUNR0000088";
    let isrc_uri = format!("https://musicbrainz.org/isrc/{isrc_unr}");
    let rec_a = REC_1;
    let rec_a_url = format!("https://musicbrainz.org/recording/{rec_a}");

    // Case A: Unreadable `data.json`, intact `isrc-cache.json`.
    let dir_a = tempfile::tempdir().unwrap();
    let corrupt_data = b"{not valid json at all";
    std::fs::write(dir_a.path().join("data.json"), corrupt_data).unwrap();
    let cache_json = json!({
        "links": {
            isrc_uri.clone(): { "isrc": isrc_unr, "title": "Should Fail Closed" },
            "https://tidal.com/track/401": { "isrc": isrc_unr, "title": "Arbitrary 401", "artist": "Artist 401" },
            rec_a_url.clone(): { "isrc": "GBEXM0000066", "mbid": rec_a, "title": "Exact Song A" },
            "https://tidal.com/track/201": { "isrc": "GBEXM0000066", "mbid": rec_a, "title": "Exact Song A", "album": "Album A" }
        },
        "mbid_isrcs": { rec_a: ["GBEXM0000066"] },
        "mbid_full": [rec_a]
    });
    let orig_cache = serde_json::to_vec_pretty(&cache_json).unwrap();
    std::fs::write(dir_a.path().join("isrc-cache.json"), &orig_cache).unwrap();

    let fx_a = Fx::new(dir_a).await;
    fx_a.stand.tidal_search_calls.store(0, Ordering::SeqCst);
    fx_a.stand.qobuz_search_calls.store(0, Ordering::SeqCst);

    let (st, pg_isrc) = fx_a
        .req("GET", &format!("/v1/item/song/isrc-{isrc_unr}"), None)
        .await;
    assert_eq!(st, 200, "{pg_isrc}");
    assert!(
        pg_isrc["plays_from"].is_null(),
        "unreadable data.json must fail closed for ISRC item page: {pg_isrc}"
    );

    for cached_only in [true, false] {
        let (st, desc) = fx_a
            .req(
                "POST",
                "/v1/discover/describe",
                Some(json!({ "uris": [&isrc_uri], "cached_only": cached_only })),
            )
            .await;
        assert_eq!(st, 200, "{desc}");
        let it = &desc[0];
        assert_eq!(it["uri"], isrc_uri, "{desc}");
        assert!(
            it["playable"].is_null() && it["plays_from"].is_null() && it["title"].is_null(),
            "unreadable data.json must fail closed in describe (cached_only={cached_only}): {it}"
        );
    }

    assert_eq!(fx_a.stand.tidal_search_calls.load(Ordering::SeqCst), 0);
    assert_eq!(fx_a.stand.qobuz_search_calls.load(Ordering::SeqCst), 0);

    // Exact direct recording link still resolves TIDAL 201 without network ISRC search!
    let (st, pg_rec) = fx_a.req("GET", &format!("/v1/item/song/mb-{rec_a}"), None).await;
    assert_eq!(st, 200, "{pg_rec}");
    assert_eq!(pg_rec["plays_from"]["service"], "tidal", "{pg_rec}");
    assert_eq!(pg_rec["plays_from"]["id"], "tidal:track:201", "{pg_rec}");
    assert_eq!(pg_rec["songs"][0]["uri"], "tidal:track:201", "{pg_rec}");
    assert!(
        pg_rec["also_on"]
            .as_array()
            .is_some_and(|srcs| srcs.iter().any(|s| s["id"] == "tidal:track:201")),
        "{pg_rec}"
    );
    assert_eq!(fx_a.stand.tidal_search_calls.load(Ordering::SeqCst), 0);
    assert_eq!(fx_a.stand.qobuz_search_calls.load(Ordering::SeqCst), 0);

    let data_after = std::fs::read(fx_a._dir.path().join("data.json")).unwrap();
    assert_eq!(data_after, corrupt_data, "corrupt data.json must stay untouched");
    fx_a.phone.close();
    drop(fx_a);

    // Case B: Unreadable `isrc-cache.json`, valid `data.json`.
    let dir_b = tempfile::tempdir().unwrap();
    let dir_b_path = dir_b.path().to_path_buf();
    let fx_b0 = Fx::new(dir_b).await;
    let isrc_b = "GBUNR0000089";
    let isrc_b_uri = format!("https://musicbrainz.org/isrc/{isrc_b}");
    let (st, pl) = fx_b0
        .req(
            "POST",
            "/v1/playlists",
            Some(json!({ "name": "Unreadable Cache PF", "uris": [&isrc_b_uri] })),
        )
        .await;
    assert!(st == 200 || st == 201, "{pl}");
    let pl_id = pl["summary"]["id"].as_str().unwrap().to_string();
    let (st, sc) = fx_b0
        .req(
            "POST",
            "/v1/smart",
            Some(json!({ "name": "Unreadable Cache Smart", "reach": "me", "tags": ["chill"] })),
        )
        .await;
    assert!(st == 200 || st == 201, "{sc}");
    let sc_id = sc["id"].as_str().unwrap().to_string();
    fx_b0.phone.close();

    let dir_b2 = tempfile::tempdir().unwrap();
    for ent in std::fs::read_dir(&dir_b_path).unwrap().flatten() {
        if ent.path().is_file() {
            std::fs::copy(ent.path(), dir_b2.path().join(ent.file_name())).unwrap();
        }
    }
    drop(fx_b0);
    let dp_b = dir_b2.path().join("data.json");
    let mut disk_b: Value = serde_json::from_slice(&std::fs::read(&dp_b).unwrap()).unwrap();
    disk_b["tags"][format!("{isrc_b_uri}\0chill")] = json!({
        "uri": isrc_b_uri, "label": "chill", "created_at": 1, "synced": false
    });
    std::fs::write(&dp_b, serde_json::to_vec_pretty(&disk_b).unwrap()).unwrap();
    let corrupt_cache = b"{corrupt isrc cache";
    std::fs::write(dir_b2.path().join("isrc-cache.json"), corrupt_cache).unwrap();

    let fx_b = Fx::new(dir_b2).await;
    fx_b.stand.tidal_search_calls.store(0, Ordering::SeqCst);
    fx_b.stand.qobuz_search_calls.store(0, Ordering::SeqCst);

    let (st, pg_b) = fx_b
        .req("GET", &format!("/v1/item/song/isrc-{isrc_b}"), None)
        .await;
    assert_eq!(st, 200, "{pg_b}");
    assert!(pg_b["plays_from"].is_null(), "{pg_b}");

    let (st, pf_b) = fx_b
        .req("GET", &format!("/v1/playlists/{pl_id}/play-from"), None)
        .await;
    assert_eq!(st, 200, "{pf_b}");
    assert!(pf_b["items"][0]["stream_uri"].is_null(), "{pf_b}");
    assert!(pf_b["items"][0]["plays_from"].is_null(), "{pf_b}");

    let (st, sm_b) = fx_b.req("GET", &format!("/v1/smart/{sc_id}/tracks"), None).await;
    assert_eq!(st, 200, "{sm_b}");
    assert!(
        sm_b["items"].as_array().is_some_and(|arr| {
            arr.iter()
                .all(|it| it["stream_uri"].is_null() && it["plays_from"].is_null())
        }),
        "unreadable isrc-cache.json must fail closed in smart: {sm_b}"
    );

    assert_eq!(fx_b.stand.tidal_search_calls.load(Ordering::SeqCst), 0);
    assert_eq!(fx_b.stand.qobuz_search_calls.load(Ordering::SeqCst), 0);
    let cache_after = std::fs::read(fx_b._dir.path().join("isrc-cache.json")).unwrap();
    assert_eq!(
        cache_after, corrupt_cache,
        "corrupt isrc-cache.json must stay untouched"
    );
    fx_b.phone.close();
}

#[tokio::test]
async fn phone_stalled_recording_lookup_invalidates_when_data_changes_without_service_search() {
    let mb_isrc = "GBMBS0000073";
    let mb_uri = format!("https://musicbrainz.org/isrc/{mb_isrc}");
    for check in ["item", "describe"] {
        for corrupt_during_wait in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let dir_path = dir.path().to_path_buf();
            let fx = Fx::new(dir).await;
            let (st, _) = fx
                .req(
                    "PUT",
                    "/v1/tags",
                    Some(json!({ "uri": "https://tidal.com/track/101", "label": "warm" })),
                )
                .await;
            assert_eq!(st, 200);
            fx.phone.close();

            let dir2 = tempfile::tempdir().unwrap();
            for ent in std::fs::read_dir(&dir_path).unwrap().flatten() {
                if ent.path().is_file() {
                    std::fs::copy(ent.path(), dir2.path().join(ent.file_name())).unwrap();
                }
            }
            drop(fx);

            let now = pm_sources::now_unix();
            let dp = dir2.path().join("data.json");
            let mut disk: Value = serde_json::from_slice(&std::fs::read(&dp).unwrap()).unwrap();
            disk["suggested_isrc_ids"][mb_isrc] = json!({
                "recordings": [REC_MB_STALL],
                "artists": [],
                "artist_names": [],
                "next_retry_at": now + 86400
            });
            std::fs::write(&dp, serde_json::to_vec_pretty(&disk).unwrap()).unwrap();

            let cache_json = json!({
                "links": {
                    "https://tidal.com/track/701": {
                        "isrc": mb_isrc,
                        "mbid": REC_MB_STALL,
                        "title": "Stalled MB Song",
                        "artist": "Stalled MB Artist",
                        "album": "Stalled MB Album"
                    }
                },
                "isrc_recs": {
                    mb_isrc: [REC_MB_STALL]
                }
            });
            std::fs::write(
                dir2.path().join("isrc-cache.json"),
                serde_json::to_vec_pretty(&cache_json).unwrap(),
            )
            .unwrap();

            let fx2 = Fx::new(dir2).await;
            // Only TIDAL active and cached; Qobuz disabled so no service search runs after MB await.
            fx2.phone.store().put(pm_sources::qobuz::STATE_KEY, None).unwrap();
            let dp2 = fx2._dir.path().join("data.json");
            fx2.stand.pause_mb_recording.store(true, Ordering::SeqCst);

            let inj_fut = async {
                tokio::time::timeout(Duration::from_secs(10), fx2.stand.mb_recording_started.notified())
                    .await
                    .expect("MusicBrainz recording lookup should start");
                let tmp = dp2.with_extension("json.tmp");
                if corrupt_during_wait {
                    std::fs::write(&tmp, b"{corrupt mb stall data").unwrap();
                } else {
                    let now = pm_sources::now_unix();
                    let mut disk: Value = serde_json::from_slice(&std::fs::read(&dp2).unwrap()).unwrap();
                    disk["suggested_isrc_ids"][mb_isrc] = json!({
                        "recordings": [REC_MB_STALL, REC_2],
                        "artists": [],
                        "artist_names": [],
                        "next_retry_at": now + 86400
                    });
                    std::fs::write(&tmp, serde_json::to_vec_pretty(&disk).unwrap()).unwrap();
                }
                std::fs::rename(&tmp, &dp2).unwrap();
                fx2.stand.pause_mb_recording.store(false, Ordering::SeqCst);
                fx2.stand.mb_recording_release.notify_one();
            };

            if check == "item" {
                let item_path = format!("/v1/item/song/isrc-{mb_isrc}");
                let req_fut = fx2.req("GET", &item_path, None);
                let ((st, pg), ()) = tokio::join!(req_fut, inj_fut);
                assert_eq!(st, 200, "{pg}");
                assert!(
                    fx2.stand.mb_recording_calls.load(Ordering::SeqCst) >= 1,
                    "expected MB recording lookup to run"
                );
                assert_eq!(
                    fx2.stand.tidal_search_calls.load(Ordering::SeqCst),
                    0,
                    "expected no TIDAL search after MB lookup"
                );
                assert_eq!(
                    fx2.stand.qobuz_search_calls.load(Ordering::SeqCst),
                    0,
                    "expected no Qobuz search after MB lookup"
                );
                assert!(
                    pg["plays_from"].is_null()
                        && pg["songs"][0]["uri"].is_null()
                        && pg["also_on"].as_array().is_some_and(|s| s.is_empty()),
                    "stalled MB recording lookup in item (corrupt={corrupt_during_wait}) must invalidate cached TIDAL A: {pg}"
                );
            } else {
                let req_fut = fx2.req(
                    "POST",
                    "/v1/discover/describe",
                    Some(json!({ "uris": [&mb_uri], "cached_only": false })),
                );
                let ((st, desc), ()) = tokio::join!(req_fut, inj_fut);
                assert_eq!(st, 200, "{desc}");
                assert!(
                    fx2.stand.mb_recording_calls.load(Ordering::SeqCst) >= 1,
                    "expected MB recording lookup to run"
                );
                assert_eq!(
                    fx2.stand.tidal_search_calls.load(Ordering::SeqCst),
                    0,
                    "expected no TIDAL search after MB lookup"
                );
                assert_eq!(
                    fx2.stand.qobuz_search_calls.load(Ordering::SeqCst),
                    0,
                    "expected no Qobuz search after MB lookup"
                );
                let it = &desc[0];
                assert!(
                    it["playable"].is_null() && it["plays_from"].is_null() && it["title"].is_null(),
                    "stalled MB recording lookup in describe (corrupt={corrupt_during_wait}) must invalidate cached TIDAL A: {it}"
                );
            }
            fx2.phone.close();
        }
    }
}

#[tokio::test]
async fn phone_exact_recording_rejects_unverified_service_hit_when_mb_isrc_empty_or_failed() {
    let mb_uri = format!("https://musicbrainz.org/recording/{REC_MB_EMPTY_ISRC}");
    for fail_mb in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        let fx = Fx::new(dir).await;
        fx.stand.fail_mb_isrc.store(fail_mb, Ordering::SeqCst);
        fx.stand.tidal_search_calls.store(0, Ordering::SeqCst);

        let (st, pg) = fx
            .req("GET", &format!("/v1/item/song/mb-{REC_MB_EMPTY_ISRC}"), None)
            .await;
        assert_eq!(st, 200, "{pg}");
        if fail_mb {
            assert_eq!(
                fx.stand.tidal_search_calls.load(Ordering::SeqCst),
                0,
                "failed MB isrc lookup must not trigger service search for exact recording"
            );
        } else {
            assert!(
                fx.stand.tidal_search_calls.load(Ordering::SeqCst) >= 1,
                "empty MB isrc list must run TIDAL ISRC search before rejecting unverified hit 499"
            );
        }
        assert!(
            pg["plays_from"].is_null() && pg["songs"][0]["uri"].is_null(),
            "exact recording (fail_mb={fail_mb}) must reject unverified service hit: {pg}"
        );
        assert_ne!(
            pg["title"], "Wrong Network Match",
            "unverified service hit title leaked for exact recording (fail_mb={fail_mb}): {pg}"
        );

        let (st, desc) = fx
            .req(
                "POST",
                "/v1/discover/describe",
                Some(json!({ "uris": [&mb_uri], "cached_only": false })),
            )
            .await;
        assert_eq!(st, 200, "{desc}");
        let it = &desc[0];
        assert!(
            it["playable"].is_null() && it["plays_from"].is_null(),
            "describe exact recording (fail_mb={fail_mb}) must reject unverified service hit: {it}"
        );
        assert_ne!(
            it["title"], "Wrong Network Match",
            "describe leaked unverified hit title (fail_mb={fail_mb}): {it}"
        );
        let dir_path = fx.phone.dir().to_path_buf();
        fx.phone.close();
        if !fail_mb {
            let cache_json: Value =
                serde_json::from_slice(&std::fs::read(dir_path.join("isrc-cache.json")).unwrap()).unwrap();
            assert_eq!(
                cache_json["links"]["https://tidal.com/track/499"]["isrc"], "GBMBE0000091",
                "expected TIDAL ISRC search to return and cache track 499: {cache_json}"
            );
        }
    }
}

impl Fx {
    /// The person's tags on `uri`, as its page reads them.
    async fn tags_on(&self, uri: &str) -> Vec<String> {
        let q: String = url::form_urlencoded::byte_serialize(uri.as_bytes()).collect();
        let (st, v) = self.req("GET", &format!("/v1/tags?uri={q}"), None).await;
        assert_eq!(st, 200, "{v}");
        let tags = v["tags"].as_array().unwrap();
        tags.iter().map(|t| t["label"].as_str().unwrap().into()).collect()
    }

    /// Adds a tag; the address it was saved under, and the tags the answer names.
    async fn tag(&self, uri: &str, label: &str) -> (String, Vec<String>) {
        let body = json!({ "uri": uri, "label": label });
        let (st, v) = self.req("PUT", "/v1/tags", Some(body)).await;
        assert_eq!(st, 200, "{v}");
        let tags = v["tags"].as_array().unwrap();
        let labels = tags.iter().map(|t| t["label"].as_str().unwrap().into()).collect();
        (v["uri"].as_str().unwrap().into(), labels)
    }

    async fn untag(&self, uri: &str, label: &str) -> u64 {
        let q: String = url::form_urlencoded::byte_serialize(uri.as_bytes()).collect();
        let (st, v) = self
            .req("DELETE", &format!("/v1/tags?uri={q}&label={label}"), None)
            .await;
        assert_eq!(st, 200, "{v}");
        v["deleted"].as_u64().unwrap()
    }

    /// Every address that holds a tag with this label.
    async fn kept_under(&self, label: &str) -> Vec<String> {
        let (_, v) = self.req("GET", "/v1/tags", None).await;
        let tags = v["tags"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|t| t["label"] == label);
        tags.map(|t| t["uri"].as_str().unwrap().into()).collect()
    }
}

/// Gil, 2027-01-01: "Tags don't show directly after adding locally". A tag added from a TIDAL or
/// Qobuz link is saved under the song's MusicBrainz recording or ISRC; the link's page asks with the link.
#[tokio::test]
async fn phone_a_tag_just_added_is_on_the_link_it_was_added_from() {
    let fx = Fx::new(tempfile::tempdir().unwrap()).await;
    let rec1 = format!("https://musicbrainz.org/recording/{REC_1}");
    let rec2 = format!("https://musicbrainz.org/recording/{REC_2}");
    let (tidal, qobuz) = ("https://tidal.com/track/101", "https://open.qobuz.com/track/201");

    // With a MusicBrainz recording: from TIDAL, and the same song's Qobuz link once that is known
    let (at, now) = fx.tag(tidal, "dawn").await;
    assert_eq!((at, now), (rec1.clone(), vec!["dawn".to_string()]));
    assert_eq!(fx.tags_on(tidal).await, ["dawn"]);
    assert_eq!(fx.tags_on(&rec1).await, ["dawn"]);
    let (_, now) = fx.tag(qobuz, "dusk").await;
    assert_eq!(now, ["dawn", "dusk"]);
    assert_eq!(fx.tags_on(qobuz).await, ["dawn", "dusk"]);
    assert_eq!(fx.tags_on(tidal).await, ["dawn", "dusk"]);
    // and the suggestions don't offer it again
    let (_, sug) = fx
        .req(
            "GET",
            "/v1/tags/suggestions?uri=https%3A%2F%2Ftidal.com%2Ftrack%2F101",
            None,
        )
        .await;
    assert!(
        !sug["mine"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["label"] == "dawn"),
        "{sug}"
    );

    // The same label twice is one tag; taken off right after adding, it is gone everywhere
    fx.tag(tidal, "Dawn").await;
    fx.tag(qobuz, "dawn").await;
    assert_eq!(fx.tags_on(tidal).await, ["dawn", "dusk"]);
    assert_eq!(fx.kept_under("dawn").await, std::slice::from_ref(&rec1));
    assert_eq!(fx.untag(tidal, "dawn").await, 1);
    assert_eq!(fx.tags_on(tidal).await, ["dusk"]);
    assert_eq!(fx.tags_on(&rec1).await, ["dusk"]);

    // The remix is a song of its own, at its link and at MusicBrainz
    fx.tag("https://tidal.com/track/102", "club").await;
    assert_eq!(fx.tags_on("https://tidal.com/track/102").await, ["club"]);
    assert_eq!(fx.tags_on(&rec2).await, ["club"]);
    assert_eq!(fx.tags_on(tidal).await, ["dusk"]);
    // (asked for one address only, as a tag moved between two is: it is kept under the other)
    assert_eq!(fx.untag("https://tidal.com/track/102", "club&exact=1").await, 0);
    assert_eq!(fx.tags_on(&rec2).await, ["club"]);

    // An ISRC only: MusicBrainz names no recording for it
    let only_isrc = "https://tidal.com/track/202";
    let (at, now) = fx.tag(only_isrc, "late").await;
    assert_eq!(
        (at.as_str(), now),
        (
            "https://musicbrainz.org/isrc/GBEXM0000067",
            vec!["late".to_string()]
        )
    );
    assert_eq!(fx.tags_on(only_isrc).await, ["late"]);
    assert_eq!(fx.untag(only_isrc, "late").await, 1);
    assert!(fx.tags_on(only_isrc).await.is_empty());

    // Neither: the link itself
    let bare = "https://tidal.com/track/103";
    assert_eq!(
        fx.tag(bare, "bare").await,
        (bare.to_string(), vec!["bare".to_string()])
    );
    assert_eq!(fx.tags_on(bare).await, ["bare"]);

    // An ISRC MusicBrainz has for two recordings: on the link it was added from, on neither recording
    // (another link with that ISRC has it too: kept under the ISRC, as ADR 0001 says)
    let several = "https://tidal.com/track/301";
    fx.tag(several, "mixed").await;
    assert_eq!(fx.tags_on(several).await, ["mixed"]);
    for other in [&rec1, &rec2] {
        assert!(!fx.tags_on(other).await.contains(&"mixed".to_string()), "{other}");
    }
    fx.tag(&rec2, "remixonly").await;
    assert!(!fx.tags_on(several).await.contains(&"remixonly".to_string()));
    assert_eq!(fx.untag(several, "mixed").await, 1);
    assert!(fx.kept_under("mixed").await.is_empty());
}

/// On a slow or dead line the tag stays on the link; once the song is known it is still the one tag.
#[tokio::test]
async fn phone_a_tag_added_on_a_slow_or_dead_line_stays_one_tag() {
    let fx = Fx::new(tempfile::tempdir().unwrap()).await;
    let rec1 = format!("https://musicbrainz.org/recording/{REC_1}");
    let slow = "https://tidal.com/track/105";
    fx.stand.stall_105_ms.store(3500, Ordering::SeqCst);
    let t0 = Instant::now();
    assert_eq!(
        fx.tag(slow, "slow").await,
        (slow.to_string(), vec!["slow".to_string()])
    );
    println!(
        "PUT /v1/tags with a service that doesn't answer: {:?}",
        t0.elapsed()
    );
    assert_eq!(fx.tags_on(slow).await, ["slow"]);

    fx.stand.down.store(true, Ordering::SeqCst);
    let t0 = Instant::now();
    fx.tag("https://tidal.com/track/101", "gone").await;
    println!("PUT /v1/tags with the service down: {:?}", t0.elapsed());
    assert_eq!(fx.tags_on("https://tidal.com/track/101").await, ["gone"]);
    fx.stand.down.store(false, Ordering::SeqCst);
    fx.stand.stall_105_ms.store(0, Ordering::SeqCst);

    // The song is known now: no second tag, the recording's page has it, and one removal is enough
    fx.tag(slow, "other").await;
    let (at, now) = fx.tag(slow, "slow").await;
    assert_eq!(
        (at, now),
        (rec1.clone(), vec!["other".to_string(), "slow".to_string()])
    );
    assert_eq!(fx.kept_under("slow").await, [slow]);
    assert_eq!(fx.tags_on(&rec1).await, ["other", "slow"]);
    assert_eq!(fx.untag(&rec1, "slow").await, 1);
    assert_eq!(fx.tags_on(slow).await, ["other"]);
    assert!(fx.kept_under("slow").await.is_empty());
}
