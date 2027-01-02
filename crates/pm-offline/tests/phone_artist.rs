//! An artist's page in phone mode has songs to play: the real server on 127.0.0.1 with a person's
//! sign-ins, and a stand-in for TIDAL and Qobuz that counts what it is asked.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use pm_offline::phone::{self, Config, Phone, TidalConf};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const SECRET: &str = "person-session-token";

/// What the stand-in's top songs are.
#[derive(Clone, Copy, Default, PartialEq)]
enum Top {
    #[default]
    Songs,
    None,
    Fails,
    /// 401, as for an ended session, while the other calls work.
    Refused,
    /// An answer cut off on its way.
    Cut,
    /// They come once the test says (`go`).
    Late,
}

#[derive(Default)]
struct Service {
    top: Mutex<Top>,
    no_releases: std::sync::atomic::AtomicBool,
    /// `artist/get` answers 401: the session has ended.
    ended: std::sync::atomic::AtomicBool,
    /// TIDAL's next answer about the artist is cut off on its way.
    cut: std::sync::atomic::AtomicBool,
    /// The first album has nothing Qobuz streams, and the others' reads fail.
    no_albums: std::sync::atomic::AtomicBool,
    /// `artist/get` lists two editions with the same title and a shared song on the next album.
    duplicate_editions: std::sync::atomic::AtomicBool,
    /// `artist/get` and `artists/9` answer 500 while top songs may still work.
    artist_down: std::sync::atomic::AtomicBool,
    /// `artists/9` answers 401 while top songs may still work.
    tidal_ended: std::sync::atomic::AtomicBool,
    /// Return one release credited to Band (`a21`) and two appearances credited to Someone Else (`a22`, `a23`).
    with_appearances: std::sync::atomic::AtomicBool,
    /// Make the release credited to Band (`a21`) have only an unstreamable track.
    own_unstreamable: std::sync::atomic::AtomicBool,
    /// Make the release credited to Band (`a21`) fail with 500.
    own_fails: std::sync::atomic::AtomicBool,
    /// Make the first appearance (`a22`) fail with 500.
    first_appearance_fails: std::sync::atomic::AtomicBool,
    /// Same-title credited vs appearance releases, and distinct songs with identical titles.
    same_title_distinct: std::sync::atomic::AtomicBool,
    go: tokio::sync::Notify,
    asked: Mutex<Vec<String>>,
    album_ids: Mutex<Vec<String>>,
    albums_now: AtomicUsize,
    albums_peak: AtomicUsize,
}

impl Service {
    fn count(&self, path: &str) -> usize {
        let asked = self.asked.lock().unwrap();
        asked.iter().filter(|p| p.starts_with(path)).count()
    }

    /// The top songs' answer around `songs`.
    async fn top_songs(&self, songs: Value) -> Option<Value> {
        let top = *self.top.lock().unwrap();
        match top {
            Top::Songs => Some(songs),
            Top::None => Some(json!([])),
            Top::Fails | Top::Refused | Top::Cut => None,
            Top::Late => {
                self.go.notified().await;
                Some(songs)
            }
        }
    }

    /// One album's read, noting how many run at once.
    async fn album(&self) {
        let now = self.albums_now.fetch_add(1, Ordering::SeqCst) + 1;
        self.albums_peak.fetch_max(now, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(30)).await;
        self.albums_now.fetch_sub(1, Ordering::SeqCst);
    }
}

fn failure() -> Response {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(json!({"message": "down"})),
    )
        .into_response()
}

fn cut() -> Response {
    ([("content-type", "application/json")], r#"{"id": 9, "na"#).into_response()
}

fn refused() -> Response {
    let body = json!({"message": "User authentication is required."});
    (StatusCode::UNAUTHORIZED, Json(body)).into_response()
}

/// The releases of the stand-in's artist, newest first: a single, then four albums.
const RELEASES: [(u32, &str, &str); 5] = [
    (15, "single", "2026"),
    (14, "album", "2025"),
    (13, "album", "2024"),
    (12, "album", "2023"),
    (11, "album", "2022"),
];

async fn qobuz(
    State(s): State<Arc<Service>>,
    Path(path): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    s.asked.lock().unwrap().push(path.clone());
    match path.as_str() {
        "artist/get" if s.ended.load(Ordering::SeqCst) => refused(),
        "artist/get" if s.artist_down.load(Ordering::SeqCst) => failure(),
        "artist/get" => {
            let items: Vec<Value> = if s.duplicate_editions.load(Ordering::SeqCst) {
                [
                    ("a14", "Release 14", "album", "2025"),
                    ("a15", " release 14 ", "album", "2025"),
                    ("a13", "Release 13", "album", "2024"),
                    ("a12", "Release 12", "album", "2023"),
                ]
                .into_iter()
                .map(|(id, title, kind, year)| {
                    json!({"id": id, "title": title, "product_type": kind,
                           "release_date_original": format!("{year}-01-01"), "artist": {"id": 99, "name": "Band"}})
                })
                .collect()
            } else if s.same_title_distinct.load(Ordering::SeqCst) {
                vec![
                    json!({"id": "a31", "title": "Greatest Hits", "product_type": "album",
                           "release_date_original": "2025-01-01", "artist": {"id": 99, "name": "Band"}}),
                    json!({"id": "a32", "title": "Greatest Hits", "product_type": "album",
                           "release_date_original": "2024-01-01", "artist": {"id": 88, "name": "Someone Else"}}),
                    json!({"id": "a33", "title": "Second Compilation", "product_type": "album",
                           "release_date_original": "2023-01-01", "artist": {"id": 77, "name": "Third Artist"}}),
                ]
            } else if s.with_appearances.load(Ordering::SeqCst) {
                vec![
                    json!({"id": "a21", "title": "Own Release", "product_type": "album",
                           "release_date_original": "2025-01-01", "artist": {"id": 99, "name": "Band"}}),
                    json!({"id": "a22", "title": "Guest Appearance", "product_type": "album",
                           "release_date_original": "2024-01-01", "artist": {"id": 88, "name": "Someone Else"}}),
                    json!({"id": "a23", "title": "Second Appearance", "product_type": "album",
                           "release_date_original": "2023-01-01", "artist": {"id": 88, "name": "Someone Else"}}),
                ]
            } else {
                RELEASES
                    .iter()
                    .filter(|_| !s.no_releases.load(Ordering::SeqCst))
                    .map(|(id, kind, year)| {
                        json!({"id": format!("a{id}"), "title": format!("Release {id}"), "product_type": kind,
                               "release_date_original": format!("{year}-01-01"), "artist": {"id": 99, "name": "Band"}})
                    })
                    .collect()
            };
            Json(json!({"id": 99, "name": "Band", "albums": {"total": items.len(), "items": items}}))
                .into_response()
        }
        "artist/page" => {
            assert_eq!(q.get("artist_id").map(String::as_str), Some("99"));
            assert_eq!(q.get("sort").map(String::as_str), Some("relevant"));
            let songs = json!([
                // As the web player's code reads them, and as track/get answers
                {"id": 501, "title": "Most Played", "duration": 200,
                 "artist": {"id": 99, "name": {"display": "Band"}}, "rights": {"streamable": true},
                 "album": {"id": "a14", "title": "Release 14", "image": {"large": "https://img.test/14.jpg"}}},
                {"id": 502, "title": "Not streamed", "rights": {"streamable": false}},
                {"id": 503, "title": "Second", "duration": 100, "performer": {"name": "Band"},
                 "album": {"id": "a13", "title": "Release 13"}}
            ]);
            match s.top_songs(songs).await {
                Some(songs) => Json(json!({"id": 99, "top_tracks": songs, "releases": []})).into_response(),
                None if *s.top.lock().unwrap() == Top::Refused => refused(),
                None if *s.top.lock().unwrap() == Top::Cut => cut(),
                None => failure(),
            }
        }
        "album/get" => {
            s.album().await;
            let id = q["album_id"].clone();
            s.album_ids.lock().unwrap().push(id.clone());
            if s.no_albums.load(Ordering::SeqCst) {
                let off = json!({"id": 1, "title": "Off", "track_number": 1, "streamable": false});
                let first = json!({"id": "a14", "title": "Release 14", "tracks": {"items": [off]}});
                return if id == "a14" {
                    Json(first).into_response()
                } else {
                    failure()
                };
            }
            if s.duplicate_editions.load(Ordering::SeqCst) {
                let tracks = match id.as_str() {
                    "a14" => json!([
                        {"id": 141, "title": "Shared Song", "track_number": 1, "duration": 60},
                        {"id": 142, "title": "14 Unique", "track_number": 2, "duration": 60}
                    ]),
                    "a15" => json!([
                        {"id": 151, "title": "Shared Song", "track_number": 1, "duration": 60},
                        {"id": 152, "title": "15 Edition", "track_number": 2, "duration": 60}
                    ]),
                    "a13" => json!([
                        {"id": 131, "title": " shared  song ", "track_number": 1, "duration": 60},
                        {"id": 132, "title": "13 Unique", "track_number": 2, "duration": 60}
                    ]),
                    "a12" => json!([
                        {"id": 121, "title": "12 Unique", "track_number": 1, "duration": 60}
                    ]),
                    _ => json!([]),
                };
                return Json(json!({"id": id, "title": "Release", "artist": {"name": "Band"}, "tracks": {"items": tracks}}))
                    .into_response();
            }
            if s.same_title_distinct.load(Ordering::SeqCst) {
                let tracks = match id.as_str() {
                    "a31" => json!([
                        {"id": 311, "title": "Off Track", "track_number": 1, "duration": 60, "streamable": false}
                    ]),
                    "a32" => json!([
                        {"id": 321, "title": "Intro", "track_number": 1, "duration": 45, "performer": {"name": "Someone Else"}},
                        {"id": 322, "title": "Intro", "track_number": 2, "duration": 130, "performer": {"name": "Someone Else"}}
                    ]),
                    "a33" => json!([
                        {"id": 331, "title": "Intro", "track_number": 1, "duration": 45, "performer": {"name": "Third Artist"}}
                    ]),
                    _ => json!([]),
                };
                return Json(json!({"id": id, "title": "Greatest Hits", "tracks": {"items": tracks}}))
                    .into_response();
            }
            if id == "a21" && s.own_fails.load(Ordering::SeqCst) {
                return failure();
            }
            if id == "a22" && s.first_appearance_fails.load(Ordering::SeqCst) {
                return failure();
            }
            if id == "a21" && s.own_unstreamable.load(Ordering::SeqCst) {
                return Json(
                    json!({"id": id, "title": "Own Release", "artist": {"name": "Band"},
                    "tracks": {"items": [
                        {"id": 211, "title": "21 Off", "track_number": 1, "streamable": false}]}}),
                )
                .into_response();
            }
            let n: u32 = id[1..].parse().unwrap();
            Json(json!({"id": id, "title": format!("Release {n}"), "artist": {"name": "Band"},
                "tracks": {"items": [
                    {"id": n * 10 + 1, "title": format!("{n} One"), "track_number": 1, "duration": 60},
                    {"id": n * 10 + 2, "title": format!("{n} Off"), "track_number": 2, "streamable": false}]}}))
            .into_response()
        }
        _ => (StatusCode::NOT_FOUND, Json(json!({"message": "no"}))).into_response(),
    }
}

async fn tidal(
    State(s): State<Arc<Service>>,
    Path(path): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    s.asked.lock().unwrap().push(path.clone());
    let track = |id: u32, title: &str, album: u32| {
        json!({"id": id, "title": title, "duration": 60, "artists": [{"id": 9, "name": "Band"}],
               "streamReady": true, "album": {"id": album, "title": format!("Release {album}"), "cover": "ab-cd"}})
    };
    match path.as_str() {
        "artists/9" if s.tidal_ended.load(Ordering::SeqCst) => refused(),
        "artists/9" if s.artist_down.load(Ordering::SeqCst) => failure(),
        "artists/9" if s.cut.swap(false, Ordering::SeqCst) => cut(),
        "artists/9" => Json(json!({"id": 9, "name": "Band"})).into_response(),
        "artists/9/albums" => {
            let items: Vec<Value> = RELEASES
                .iter()
                .filter(|(_, kind, _)| (*kind == "single") == q.contains_key("filter"))
                .map(|(id, kind, year)| {
                    json!({"id": id, "title": format!("Release {id}"), "type": kind.to_uppercase(),
                           "releaseDate": format!("{year}-01-01"), "artists": [{"id": 9, "name": "Band"}]})
                })
                .collect();
            Json(json!({"totalNumberOfItems": items.len(), "items": items})).into_response()
        }
        "artists/9/toptracks" => {
            let mut off = track(702, "Not streamed", 14);
            off["streamReady"] = json!(false);
            match s
                .top_songs(json!([
                    track(701, "Most Played", 14),
                    off,
                    track(703, "Second", 13)
                ]))
                .await
            {
                Some(songs) => Json(json!({"items": songs})).into_response(),
                None => failure(),
            }
        }
        p if p.starts_with("albums/") && p.ends_with("/tracks") => {
            s.album().await;
            let n: u32 = p.split('/').nth(1).unwrap().parse().unwrap();
            Json(json!({"totalNumberOfItems": 1, "items": [track(n * 10 + 1, &format!("{n} One"), n)]}))
                .into_response()
        }
        p if p.starts_with("albums/") => {
            let n = p.split('/').nth(1).unwrap();
            Json(json!({"id": n, "title": format!("Release {n}"), "artists": [{"id": 9, "name": "Band"}]}))
                .into_response()
        }
        _ => (StatusCode::NOT_FOUND, Json(json!({"userMessage": "no"}))).into_response(),
    }
}

struct Fixture {
    _dir: tempfile::TempDir,
    _qobuz: tokio::sync::MutexGuard<'static, ()>,
    phone: Arc<Phone>,
    base: String,
    service: Arc<Service>,
}

impl Fixture {
    async fn new(top: Top) -> Self {
        let lock = pm_sources::qobuz::API_TEST_LOCK.lock().await;
        let service = Arc::new(Service::default());
        *service.top.lock().unwrap() = top;
        let app = Router::new()
            .route("/qobuz/{*path}", get(qobuz))
            .route("/tidal/{*path}", get(tidal))
            .with_state(service.clone());
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let there = format!("http://{}", l.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        pm_sources::qobuz::set_api_base(&format!("{there}/qobuz"));

        let dir = tempfile::tempdir().unwrap();
        let phone = Phone::open(Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "0.0.0-test".into(),
            pubky: None,
            tidal: TidalConf {
                auth_base: there.clone(),
                login_base: there.clone(),
                v1_base: format!("{there}/tidal"),
                browser: None,
                device: None,
            },
        })
        .unwrap();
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
            service,
        }
    }

    async fn get(&self, path: &str) -> (u16, Value) {
        let r = reqwest::Client::new()
            .get(format!("{}{path}", self.base))
            .bearer_auth(self.phone.key())
            .timeout(Duration::from_secs(25))
            .send()
            .await
            .unwrap();
        let status = r.status().as_u16();
        let text = r.text().await.unwrap();
        assert!(!text.contains(SECRET), "the sign-in is never in an answer");
        assert!(!text.contains("needs an Odeion node"), "{text}");
        (status, serde_json::from_str(&text).unwrap())
    }
}

fn qobuz_page() -> String {
    let id = pm_sources::pages::page_id("https://open.qobuz.com/artist/99");
    format!("/v1/item/artist/{id}")
}

const TIDAL_PAGE: &str = "/v1/item/artist/tidal-9";

fn uris(page: &Value) -> Vec<&str> {
    let songs = page["songs"].as_array().unwrap();
    songs.iter().map(|s| s["uri"].as_str().unwrap()).collect()
}

#[tokio::test]
async fn a_qobuz_artists_page_has_the_top_songs_and_play_asks_nothing_more() {
    let f = Fixture::new(Top::Songs).await;
    let (status, page) = f.get(&qobuz_page()).await;
    assert_eq!(status, 200, "{page}");
    assert_eq!(uris(&page), ["qobuz:track:501", "qobuz:track:503"]);
    let song = &page["songs"][0];
    assert_eq!(song["title"], "Most Played");
    assert_eq!(song["artist"], "Band");
    assert_eq!(song["album"], "Release 14");
    assert_eq!(song["image"], "https://img.test/14.jpg");
    assert_eq!(
        song["id"],
        pm_sources::pages::page_id("https://open.qobuz.com/track/501")
    );
    assert_eq!(page["total_ms"], 300_000);
    assert_eq!(page["pending"], false);
    assert_eq!(page["plays_from"]["service"], "qobuz");
    assert_eq!(page["albums"].as_array().unwrap().len(), 5);

    let (_, play) = f.get(&format!("{}?play=1", qobuz_page())).await;
    assert_eq!(uris(&play), uris(&page));
    f.get(&qobuz_page()).await;
    let mut asked = f.service.asked.lock().unwrap().clone();
    asked.sort();
    assert_eq!(asked, ["artist/get", "artist/page"], "each asked once");

    // Signed out: nothing from what was kept
    f.phone.store().put(pm_sources::qobuz::STATE_KEY, None).unwrap();
    let (status, page) = f.get(&qobuz_page()).await;
    assert_eq!(status, 412, "{page}");
}

#[tokio::test]
async fn a_tidal_artists_page_has_the_top_songs_and_play_falls_back_to_albums() {
    let f = Fixture::new(Top::Songs).await;
    let (status, page) = f.get(TIDAL_PAGE).await;
    assert_eq!(status, 200, "{page}");
    assert_eq!(uris(&page), ["tidal:track:701", "tidal:track:703"]);
    assert_eq!(page["songs"][0]["id"], "tidal-701");
    assert_eq!(page["songs"][0]["album_id"], "tidal-14");
    assert_eq!(f.service.count("artists/9/toptracks"), 1);
    assert_eq!(f.service.count("albums/"), 0);
    drop(f);

    let f = Fixture::new(Top::Fails).await;
    let (_, page) = f.get(TIDAL_PAGE).await;
    assert!(uris(&page).is_empty());
    assert_eq!(page["songs_failed"], true);
    let (_, play) = f.get(&format!("{TIDAL_PAGE}?play=1")).await;
    assert_eq!(
        uris(&play),
        ["tidal:track:141", "tidal:track:131", "tidal:track:121"]
    );
}

#[tokio::test]
async fn without_top_songs_play_reads_at_most_three_albums_one_at_a_time() {
    for top in [Top::None, Top::Fails] {
        let f = Fixture::new(top).await;
        let (status, page) = f.get(&qobuz_page()).await;
        assert_eq!(status, 200, "{page}");
        assert!(uris(&page).is_empty());
        assert_eq!(page["songs_failed"], top == Top::Fails);
        assert_eq!(page["pending"], false);
        assert_eq!(page["albums"].as_array().unwrap().len(), 5);
        assert_eq!(
            f.service.count("album/get"),
            0,
            "looking at the page reads no album"
        );

        // The newest albums, not the newer single; what Qobuz doesn't stream is left out
        for _ in 0..2 {
            let (status, play) = f.get(&format!("{}?play=1", qobuz_page())).await;
            assert_eq!(status, 200, "{play}");
            assert_eq!(
                uris(&play),
                ["qobuz:track:141", "qobuz:track:131", "qobuz:track:121"]
            );
            assert_eq!(play["songs"][0]["album"], "Release 14");
            assert_eq!(play["songs"][0]["artist"], "Band");
        }
        assert_eq!(f.service.count("album/get"), 3, "kept for the next Play");
        assert_eq!(f.service.albums_peak.load(Ordering::SeqCst), 1);
        // (a failed read is asked again after a few seconds)
        assert!(top == Top::Fails || f.service.count("artist/page") == 1);
        assert_eq!(f.service.count("artist/get"), 1);
    }
}

#[tokio::test]
async fn a_401_from_the_top_songs_never_signs_the_person_out() {
    let f = Fixture::new(Top::Refused).await;
    let signed_in = || {
        let store = f.phone.store();
        let st = pm_sources::SessionStore::get(&**store, pm_sources::qobuz::STATE_KEY).unwrap();
        let st: Value = serde_json::from_str(&st).unwrap();
        st["enabled"] == true && st["session"]["token"] == SECRET
    };
    let (status, page) = f.get(&qobuz_page()).await;
    assert_eq!(status, 200, "{page}");
    assert_eq!(page["title"], "Band");
    assert_eq!(page["albums"].as_array().unwrap().len(), 5);
    assert_eq!(f.service.count("artist/page"), 1);
    assert!(signed_in());
    let (status, play) = f.get(&format!("{}?play=1", qobuz_page())).await;
    assert_eq!(status, 200, "{play}");
    assert_eq!(
        uris(&play),
        ["qobuz:track:141", "qobuz:track:131", "qobuz:track:121"]
    );
    assert!(signed_in());

    // The artist's own call still says when the session has ended
    f.service.ended.store(true, Ordering::SeqCst);
    f.get(&format!("{}?refresh=1", qobuz_page())).await;
    assert!(!signed_in());
}

#[tokio::test]
async fn slow_top_songs_come_after_the_page() {
    let f = Fixture::new(Top::Late).await;
    let from = Instant::now();
    let (status, page) = f.get(&qobuz_page()).await;
    assert_eq!(status, 200, "{page}");
    assert!(from.elapsed() < Duration::from_secs(10), "{:?}", from.elapsed());
    assert_eq!(page["pending"], true);
    assert_eq!(page["title"], "Band");
    assert_eq!(page["albums"].as_array().unwrap().len(), 5);
    assert!(uris(&page).is_empty());

    f.service.go.notify_one();
    let (_, page) = f.get(&qobuz_page()).await;
    assert_eq!(page["pending"], false);
    assert_eq!(uris(&page), ["qobuz:track:501", "qobuz:track:503"]);
    assert_eq!(
        f.service.count("artist/page"),
        1,
        "the read under way is waited for"
    );
    assert_eq!(f.service.count("artist/get"), 1);
}

#[tokio::test]
async fn an_artist_with_nothing_to_play_is_told_apart_from_a_service_that_is_down() {
    let f = Fixture::new(Top::None).await;
    f.service.no_releases.store(true, Ordering::SeqCst);
    let (status, play) = f.get(&format!("{}?play=1", qobuz_page())).await;
    assert_eq!(status, 200, "{play}");
    assert!(uris(&play).is_empty());
    assert_eq!(
        (play["title"].as_str(), play["source"].as_str()),
        (Some("Band"), Some("Qobuz"))
    );
    drop(f);

    let f = Fixture::new(Top::Fails).await;
    f.service.no_releases.store(true, Ordering::SeqCst);
    let (status, play) = f.get(&format!("{}?play=1", qobuz_page())).await;
    assert_eq!(status, 502, "{play}");

    // Try again asks for the songs that failed again
    *f.service.top.lock().unwrap() = Top::Songs;
    let (_, page) = f.get(&format!("{}?refresh=1", qobuz_page())).await;
    assert_eq!(uris(&page), ["qobuz:track:501", "qobuz:track:503"]);
}

#[tokio::test]
async fn play_waits_for_slow_top_songs_when_there_is_nothing_else() {
    let f = Fixture::new(Top::Late).await;
    f.service.no_releases.store(true, Ordering::SeqCst);
    let service = f.service.clone();
    // Later than Play waits before it goes to the releases, and there are none
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(6500)).await;
        service.go.notify_one();
    });
    let (status, play) = f.get(&format!("{}?play=1", qobuz_page())).await;
    assert_eq!(status, 200, "{play}");
    assert_eq!(uris(&play), ["qobuz:track:501", "qobuz:track:503"]);
    assert_eq!(f.service.count("artist/page"), 1);
}

#[tokio::test]
async fn releases_that_fail_are_not_nothing_to_play() {
    let f = Fixture::new(Top::None).await;
    f.service.no_albums.store(true, Ordering::SeqCst);
    let (status, play) = f.get(&format!("{}?play=1", qobuz_page())).await;
    assert_eq!(status, 502, "{play}");
}

#[tokio::test]
async fn an_answer_cut_off_on_its_way_is_not_kept() {
    let f = Fixture::new(Top::Songs).await;
    f.service.cut.store(true, Ordering::SeqCst);
    let (status, page) = f.get(TIDAL_PAGE).await;
    assert_eq!(status, 502, "{page}");
    let (status, page) = f.get(TIDAL_PAGE).await;
    assert_eq!(status, 200, "{page}");
    assert_eq!(page["title"], "Band");
    drop(f);

    // Top songs cut off are not "no top songs"
    let f = Fixture::new(Top::Cut).await;
    f.service.no_releases.store(true, Ordering::SeqCst);
    let (_, page) = f.get(&qobuz_page()).await;
    assert_eq!(page["songs_failed"], true, "{page}");
    let (status, play) = f.get(&format!("{}?play=1", qobuz_page())).await;
    assert_eq!(status, 502, "{play}");
}

#[tokio::test]
async fn failed_top_songs_are_asked_again_soon() {
    let f = Fixture::new(Top::Fails).await;
    let (_, page) = f.get(&qobuz_page()).await;
    assert_eq!(page["songs_failed"], true);
    *f.service.top.lock().unwrap() = Top::Songs;
    tokio::time::sleep(Duration::from_millis(3300)).await;
    let (_, page) = f.get(&qobuz_page()).await;
    assert_eq!(page["songs_failed"], false);
    assert_eq!(uris(&page), ["qobuz:track:501", "qobuz:track:503"]);
}

#[tokio::test]
async fn a_double_press_reads_everything_once() {
    let f = Fixture::new(Top::None).await;
    let play = format!("{}?play=1", qobuz_page());
    let ((_, one), (_, two)) = tokio::join!(f.get(&play), f.get(&play));
    assert_eq!(uris(&one).len(), 3);
    assert_eq!(uris(&one), uris(&two));
    assert_eq!(f.service.count("artist/get"), 1);
    assert_eq!(f.service.count("album/get"), 3);
    assert_eq!(f.service.albums_peak.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn without_top_songs_play_skips_duplicate_album_editions_and_duplicate_songs() {
    let f = Fixture::new(Top::None).await;
    f.service.duplicate_editions.store(true, Ordering::SeqCst);
    let (status, play) = f.get(&format!("{}?play=1", qobuz_page())).await;
    assert_eq!(status, 200, "{play}");
    assert_eq!(
        uris(&play),
        [
            "qobuz:track:141",
            "qobuz:track:142",
            "qobuz:track:132",
            "qobuz:track:121",
        ]
    );
    assert_eq!(
        f.service.album_ids.lock().unwrap().as_slice(),
        ["a14", "a13", "a12"],
        "duplicate edition a15 is skipped without fetching"
    );
}

#[tokio::test]
async fn play_uses_top_songs_when_the_artist_read_fails() {
    let f = Fixture::new(Top::Songs).await;
    f.service.artist_down.store(true, Ordering::SeqCst);

    // Viewing the artist page without ?play=1 still fails when the artist read fails.
    let (status, _) = f.get(&qobuz_page()).await;
    assert_eq!(status, 502);

    // ?play=1 plays the top songs that arrived, on both Qobuz and TIDAL.
    let (status, play) = f.get(&format!("{}?play=1", qobuz_page())).await;
    assert_eq!(status, 200, "{play}");
    assert_eq!(uris(&play), ["qobuz:track:501", "qobuz:track:503"]);
    assert_eq!(play["title"], "Band");
    assert_eq!(play["plays_from"]["service"], "qobuz");
    assert_eq!(play["open_on"][0]["id"], "artist:99");

    let (status, play_tidal) = f.get(&format!("{TIDAL_PAGE}?play=1")).await;
    assert_eq!(status, 200, "{play_tidal}");
    assert_eq!(uris(&play_tidal), ["tidal:track:701", "tidal:track:703"]);
    assert_eq!(play_tidal["title"], "Band");
    assert_eq!(play_tidal["plays_from"]["service"], "tidal");
    assert_eq!(play_tidal["open_on"][0]["id"], "artist:9");

    drop(f);

    // When both the artist read and the top songs fail (or give nothing), ?play=1 still fails.
    for top in [Top::Fails, Top::None] {
        let f2 = Fixture::new(top).await;
        f2.service.artist_down.store(true, Ordering::SeqCst);
        let (status, _) = f2.get(&format!("{}?play=1", qobuz_page())).await;
        assert_eq!(status, 502);
    }

    // An ended session (401 on artist/get or artists/9) must not fall back to cached top songs.
    let f3 = Fixture::new(Top::Songs).await;
    f3.service.ended.store(true, Ordering::SeqCst);
    let (status, _) = f3.get(&format!("{}?play=1", qobuz_page())).await;
    assert_eq!(status, 502);
    f3.service.tidal_ended.store(true, Ordering::SeqCst);
    let (status, _) = f3.get(&format!("{TIDAL_PAGE}?play=1")).await;
    assert_eq!(status, 412);
}

#[tokio::test]
async fn appearances_play_only_when_credited_releases_have_no_playable_songs() {
    // Credited release has a playable song: do not read or mix in appearances.
    let f = Fixture::new(Top::None).await;
    f.service.with_appearances.store(true, Ordering::SeqCst);
    let (status, play) = f.get(&format!("{}?play=1", qobuz_page())).await;
    assert_eq!(status, 200, "{play}");
    assert_eq!(uris(&play), ["qobuz:track:211"]);
    assert_eq!(f.service.count("album/get"), 1);
    drop(f);

    // Credited release has no playable song: fall back across appearances.
    let f = Fixture::new(Top::None).await;
    f.service.with_appearances.store(true, Ordering::SeqCst);
    f.service.own_unstreamable.store(true, Ordering::SeqCst);
    let (status, play) = f.get(&format!("{}?play=1", qobuz_page())).await;
    assert_eq!(status, 200, "{play}");
    assert_eq!(uris(&play), ["qobuz:track:221", "qobuz:track:231"]);
    assert_eq!(f.service.count("album/get"), 3);
    drop(f);

    // Credited release fails: surface the error instead of playing appearances.
    let f = Fixture::new(Top::None).await;
    f.service.with_appearances.store(true, Ordering::SeqCst);
    f.service.own_fails.store(true, Ordering::SeqCst);
    let (status, play) = f.get(&format!("{}?play=1", qobuz_page())).await;
    assert_eq!(status, 502, "{play}");
    assert_eq!(f.service.count("album/get"), 1);
    drop(f);

    // Credited release has no playable song and the first appearance fails: keep trying the next appearance.
    let f = Fixture::new(Top::None).await;
    f.service.with_appearances.store(true, Ordering::SeqCst);
    f.service.own_unstreamable.store(true, Ordering::SeqCst);
    f.service.first_appearance_fails.store(true, Ordering::SeqCst);
    let (status, play) = f.get(&format!("{}?play=1", qobuz_page())).await;
    assert_eq!(status, 200, "{play}");
    assert_eq!(uris(&play), ["qobuz:track:231"]);
    assert_eq!(f.service.count("album/get"), 3);
}

#[tokio::test]
async fn same_title_releases_and_distinct_recordings_stay_separate() {
    let f = Fixture::new(Top::None).await;
    f.service.same_title_distinct.store(true, Ordering::SeqCst);
    let (status, play) = f.get(&format!("{}?play=1", qobuz_page())).await;
    assert_eq!(status, 200, "{play}");
    assert_eq!(
        uris(&play),
        ["qobuz:track:321", "qobuz:track:322", "qobuz:track:331"]
    );
    assert_eq!(
        f.service.album_ids.lock().unwrap().as_slice(),
        ["a31", "a32", "a33"]
    );
}
