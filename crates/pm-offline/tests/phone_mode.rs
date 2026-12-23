//! Phone mode's backend end to end: the real server on 127.0.0.1 (its key and its own-name
//! check), a person's TIDAL full-tracks session on the phone, and a stand-in TIDAL on another
//! local port answering its v1 API as TIDAL does.

use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use base64::Engine as _;
use pm_offline::phone::{self, Config, Phone, TidalConf};
use pm_sources::SessionStore;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

const TOKEN: &str = "person-session-token";
const AUDIO: &[u8] = b"fLaC\x00\x00\x00\x22 a stand-in for a FLAC file, long enough for ranges";

#[derive(Default)]
struct Tidal {
    playback: AtomicUsize,
    encrypted: std::sync::atomic::AtomicBool,
    base: std::sync::OnceLock<String>,
    /// The slow track's second half comes only once this is told
    rest: tokio::sync::Notify,
}

fn signed(h: &HeaderMap) -> bool {
    h.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) == Some(&format!("Bearer {TOKEN}"))
}

fn album() -> Value {
    json!({"id": 1, "title": "Fixture Album", "cover": "ab12-cd34", "releaseDate": "2026-01-02",
           "artists": [{"id": 9, "name": "Fixture Band"}], "type": "ALBUM", "upc": "1234567890123"})
}

fn song() -> Value {
    json!({"id": 2, "title": "Fixture Song", "duration": 61, "trackNumber": 1, "isrc": "QZFIX2600002",
           "album": album(), "artists": [{"id": 9, "name": "Fixture Band"}], "streamReady": true,
           "audioQuality": "LOSSLESS"})
}

async fn v1(State(t): State<Arc<Tidal>>, Path(rest): Path<String>, headers: HeaderMap) -> Response {
    if !signed(&headers) {
        return (StatusCode::UNAUTHORIZED, Json(json!({"userMessage": "no"}))).into_response();
    }
    let body = match rest.as_str() {
        "search" => {
            json!({"artists": {"items": []}, "albums": {"items": [album()]}, "tracks": {"items": [song()]}})
        }
        "albums/1" => album(),
        "albums/7" => {
            json!({"id": 7, "title": "Download Album", "cover": "ab12-cd34", "releaseDate": "2026-01-02",
                              "artists": [{"id": 9, "name": "Fixture Band"}]})
        }
        "albums/7/tracks" => {
            json!({"totalNumberOfItems": 1, "items": [{"id": 4, "title": "Real Song", "duration": 1, "trackNumber": 2,
            "artists": [{"id": 9, "name": "Fixture Band"}], "streamReady": true, "audioQuality": "LOSSLESS"}]})
        }
        "tracks/4/playbackinfopostpaywall" => {
            let base = t.base.get().unwrap();
            let manifest = json!({"mimeType": "audio/flac", "codecs": "flac", "encryptionType": "NONE",
                "urls": [format!("{base}/media/real.flac")]});
            json!({"assetPresentation": "FULL", "audioQuality": "LOSSLESS",
                   "manifestMimeType": "application/vnd.tidal.bts",
                   "manifest": base64::engine::general_purpose::STANDARD.encode(manifest.to_string())})
        }
        "albums/8" => {
            json!({"id": 8, "title": "Headerless Album", "cover": "ab12-cd34", "releaseDate": "2026-01-02",
                              "artists": [{"id": 9, "name": "Fixture Band"}]})
        }
        "albums/8/tracks" => {
            json!({"totalNumberOfItems": 1, "items": [{"id": 8, "title": "Headerless Song", "duration": 185, "trackNumber": 1,
            "artists": [{"id": 9, "name": "Fixture Band"}], "streamReady": true, "audioQuality": "LOSSLESS"}]})
        }
        "tracks/8/playbackinfopostpaywall" => {
            let base = t.base.get().unwrap();
            let manifest = json!({"mimeType": "audio/mp4", "codecs": "alac", "encryptionType": "NONE",
                "urls": [format!("{base}/media/headerless.m4a")]});
            json!({"assetPresentation": "FULL", "audioQuality": "LOSSLESS",
                   "manifestMimeType": "application/vnd.tidal.bts",
                   "manifest": base64::engine::general_purpose::STANDARD.encode(manifest.to_string())})
        }
        "albums/1/tracks" => json!({"items": [song()], "totalNumberOfItems": 1}),
        "users/42/favorites/tracks" => {
            json!({"items": [{"created": "2026-12-01", "item": song()}], "totalNumberOfItems": 1})
        }
        "tracks/2/radio" => json!({"items": [
            {"id": 2, "title": "Fixture Song", "streamReady": true, "album": album()},
            {"id": 5, "title": "Near Song", "duration": 61, "artists": [{"id": 9, "name": "Fixture Band"}], "streamReady": true, "album": album()}]}),
        "users/42/favorites/albums" => json!({"items": [{"item": album()}], "totalNumberOfItems": 1}),
        "users/42/favorites/artists" => json!({"items": [], "totalNumberOfItems": 0}),
        "users/42/playlistsAndFavoritePlaylists" => {
            json!({"totalNumberOfItems": 1, "items": [{"type": "USER_PLAYLIST",
            "playlist": {"uuid": "abcd-1234", "title": "Evening", "numberOfTracks": 1, "squareImage": "dead-beef",
                         "creator": {"name": "Fixture Person"}}}]})
        }
        "playlists/abcd-1234" => json!({"uuid": "abcd-1234", "title": "Evening", "squareImage": "dead-beef"}),
        "playlists/abcd-1234/items" => {
            json!({"items": [{"type": "track", "item": song()}], "totalNumberOfItems": 1})
        }
        "tracks/3/playbackinfopostpaywall" => {
            t.playback.fetch_add(1, Ordering::SeqCst);
            let base = t.base.get().unwrap();
            let manifest = json!({"mimeType": "audio/flac", "codecs": "flac", "encryptionType": "NONE",
                "urls": [format!("{base}/media/slow.flac")]});
            json!({"assetPresentation": "FULL", "audioQuality": "LOSSLESS",
                   "manifestMimeType": "application/vnd.tidal.bts",
                   "manifest": base64::engine::general_purpose::STANDARD.encode(manifest.to_string())})
        }
        "tracks/2/playbackinfopostpaywall" => {
            t.playback.fetch_add(1, Ordering::SeqCst);
            let base = t.base.get().unwrap();
            let manifest = json!({"mimeType": "audio/flac", "codecs": "flac",
                "encryptionType": if t.encrypted.load(Ordering::SeqCst) { "OLD_AES" } else { "NONE" },
                "urls": [format!("{base}/media/song.flac")]});
            json!({"assetPresentation": "FULL", "audioQuality": "LOSSLESS",
                   "manifestMimeType": "application/vnd.tidal.bts",
                   "manifest": base64::engine::general_purpose::STANDARD.encode(manifest.to_string())})
        }
        _ => return (StatusCode::NOT_FOUND, Json(json!({"userMessage": "not found"}))).into_response(),
    };
    Json(body).into_response()
}

/// A track whose first part comes at once and the rest only when the test says.
async fn slow(State(t): State<Arc<Tidal>>) -> Response {
    let (a, b) = AUDIO.split_at(10);
    let body = futures_util::stream::unfold(0, move |step| {
        let t = t.clone();
        async move {
            match step {
                0 => Some((Ok::<_, std::io::Error>(a.to_vec()), 1)),
                1 => {
                    t.rest.notified().await;
                    Some((Ok(b.to_vec()), 2))
                }
                _ => None,
            }
        }
    });
    (
        [(header::CONTENT_TYPE, "audio/flac")],
        axum::body::Body::from_stream(body),
    )
        .into_response()
}

async fn tidal() -> (Arc<Tidal>, String) {
    let t = Arc::new(Tidal::default());
    let app = Router::new()
        .route("/v1/{*rest}", get(v1))
        .route(
            "/media/song.flac",
            get(|| async { ([(header::CONTENT_TYPE, "audio/flac")], AUDIO) }),
        )
        .route("/media/slow.flac", get(slow))
        .route(
            "/media/real.flac",
            get(|| async {
                std::fs::read(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../pm-audio/tests/fixtures/60_mono_audio.flac"
                ))
                .unwrap()
            }),
        )
        .route(
            "/media/headerless.m4a",
            get(|| async {
                fn b(t: &[u8; 4], p: &[u8]) -> Vec<u8> {
                    let mut v = Vec::with_capacity(8 + p.len());
                    v.extend_from_slice(&((8 + p.len()) as u32).to_be_bytes());
                    v.extend_from_slice(t);
                    v.extend_from_slice(p);
                    v
                }
                fn fb(t: &[u8; 4], body: &[u8]) -> Vec<u8> {
                    let mut p = vec![0u8; 4];
                    p.extend_from_slice(body);
                    b(t, &p)
                }
                let mut ftyp_p = b"isom".to_vec();
                ftyp_p.extend_from_slice(&512u32.to_be_bytes());
                ftyp_p.extend_from_slice(b"isomiso5");
                let mut mvhd = vec![0u8; 96];
                mvhd[8..12].copy_from_slice(&44_100u32.to_be_bytes());
                mvhd[16..20].copy_from_slice(&0x0001_0000u32.to_be_bytes());
                mvhd[20..22].copy_from_slice(&0x0100u16.to_be_bytes());
                mvhd[92..96].copy_from_slice(&2u32.to_be_bytes());
                let mut tkhd = vec![0u8; 80];
                tkhd[8..12].copy_from_slice(&1u32.to_be_bytes());
                let mut mdhd = vec![0u8; 20];
                mdhd[8..12].copy_from_slice(&44_100u32.to_be_bytes());
                let mut hdlr = vec![0u8; 20];
                hdlr[4..8].copy_from_slice(b"soun");
                let mut alac_b = vec![0u8; 24];
                alac_b[0..4].copy_from_slice(&4096u32.to_be_bytes());
                alac_b[5] = 16;
                alac_b[9] = 2;
                alac_b[20..24].copy_from_slice(&44_100u32.to_be_bytes());
                let mut alac_e = vec![0u8; 28];
                alac_e[6..8].copy_from_slice(&1u16.to_be_bytes());
                alac_e[16..18].copy_from_slice(&2u16.to_be_bytes());
                alac_e[18..20].copy_from_slice(&16u16.to_be_bytes());
                alac_e[24..26].copy_from_slice(&44_100u16.to_be_bytes());
                alac_e.extend_from_slice(&fb(b"alac", &alac_b));
                let mut stsd = 1u32.to_be_bytes().to_vec();
                stsd.extend_from_slice(&b(b"alac", &alac_e));
                let stbl = b(
                    b"stbl",
                    &[
                        fb(b"stsd", &stsd),
                        fb(b"stts", &0u32.to_be_bytes()),
                        fb(b"stsc", &0u32.to_be_bytes()),
                        fb(b"stsz", &[0u8; 8]),
                        fb(b"stco", &0u32.to_be_bytes()),
                    ]
                    .concat(),
                );
                let minf = b(
                    b"minf",
                    &[
                        fb(b"smhd", &[0u8; 4]),
                        b(b"dinf", &fb(b"dref", &0u32.to_be_bytes())),
                        stbl,
                    ]
                    .concat(),
                );
                let mdia = b(b"mdia", &[fb(b"mdhd", &mdhd), fb(b"hdlr", &hdlr), minf].concat());
                let trak = b(b"trak", &[fb(b"tkhd", &tkhd), mdia].concat());
                let trex = [1u32, 1, 4410, 4, 0]
                    .into_iter()
                    .flat_map(u32::to_be_bytes)
                    .collect::<Vec<_>>();
                let moov = b(
                    b"moov",
                    &[fb(b"mvhd", &mvhd), trak, b(b"mvex", &fb(b"trex", &trex))].concat(),
                );
                (
                    [(header::CONTENT_TYPE, "audio/mp4")],
                    [b(b"ftyp", &ftyp_p), moov].concat(),
                )
            }),
        )
        .with_state(t.clone());
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    t.base.set(base.clone()).unwrap();
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    (t, base)
}

struct Fixture {
    _dir: tempfile::TempDir,
    phone: Arc<Phone>,
    base: String,
    tidal: Arc<Tidal>,
    http: reqwest::Client,
}

impl Fixture {
    async fn new() -> Self {
        let (tidal, tbase) = tidal().await;
        let dir = tempfile::tempdir().unwrap();
        let phone = Phone::open(Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "0.0.0-test".into(),
            pubky: Some("o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo".into()),
            tidal: TidalConf {
                auth_base: tbase.clone(),
                login_base: tbase.clone(),
                v1_base: format!("{tbase}/v1"),
                browser: None,
                device: None,
            },
        })
        .unwrap();
        let st = pm_sources::tidal::full::ModeState {
            enabled: true,
            session: Some(pm_sources::tidal::full::Session {
                access_token: TOKEN.into(),
                expires_at: pm_sources::now_unix() + 3600,
                country: "CH".into(),
                user_id: Some("42".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let v = serde_json::to_string(&st).unwrap();
        phone
            .store()
            .update(pm_sources::tidal::full::STATE_KEY, &mut |_| Some(v.clone()));
        let (addr, _task) = phone::serve(phone.clone()).await.unwrap();
        Self {
            _dir: dir,
            phone,
            base: format!("http://127.0.0.1:{}", addr.port()),
            tidal,
            http: reqwest::Client::new(),
        }
    }

    fn get(&self, path: &str) -> reqwest::RequestBuilder {
        self.http
            .get(format!("{}{path}", self.base))
            .bearer_auth(self.phone.key())
    }

    async fn json(&self, path: &str) -> (u16, Value) {
        let r = self.get(path).send().await.unwrap();
        let s = r.status().as_u16();
        (s, r.json().await.unwrap_or(Value::Null))
    }
}

#[tokio::test]
async fn phone_mode_comes_back_on_the_same_address() {
    let dir = tempfile::tempdir().unwrap();
    let open = || {
        phone::Phone::open(Config {
            dir: dir.path().to_path_buf(),
            cache: dir.path().join("streams"),
            version: "test".into(),
            pubky: None,
            tidal: Default::default(),
        })
        .unwrap()
    };
    let (first, task) = phone::serve(open()).await.unwrap();
    task.abort();
    let _ = task.await;
    // The next start: the same origin, so what the page keeps in the browser is still there
    let (again, _task) = phone::serve(open()).await.unwrap();
    assert_eq!(again.port(), first.port());
}

#[tokio::test]
async fn the_backend_answers_only_its_own_page_and_only_with_its_key() {
    let f = Fixture::new().await;
    // The page itself loads without the key (the app puts the key in its storage)
    let page = f.http.get(format!("{}/search", f.base)).send().await.unwrap();
    assert_eq!(page.status(), 200);
    assert!(page.headers()[header::CONTENT_SECURITY_POLICY]
        .to_str()
        .unwrap()
        .starts_with("script-src 'self'"));
    // /v1 needs it: none, a wrong one, then the right one as a header or in the address
    let none = f.http.get(format!("{}/v1/info", f.base)).send().await.unwrap();
    assert_eq!(none.status(), 401);
    let wrong = f
        .http
        .get(format!("{}/v1/info", f.base))
        .bearer_auth("not-the-key")
        .send()
        .await
        .unwrap();
    assert_eq!(wrong.status(), 401);
    let (st, info) = f.json("/v1/info").await;
    assert_eq!(st, 200);
    assert_eq!(info["mode"], "phone");
    assert_eq!(info["capabilities"], json!(phone::CAPABILITIES));
    let q = f
        .http
        .get(format!("{}/v1/info?token={}", f.base, f.phone.key()))
        .send()
        .await
        .unwrap();
    assert_eq!(q.status(), 200);
    // Another name for 127.0.0.1 (a rebinding page) is refused before the key is looked at
    let rebound = f
        .http
        .get(format!("{}/v1/info", f.base))
        .bearer_auth(f.phone.key())
        .header(header::HOST, "evil.example")
        .send()
        .await
        .unwrap();
    assert_eq!(rebound.status(), 403);
    // What needs a node says so
    let (st, e) = f.json("/v1/zones/abc/queue").await;
    assert_eq!(st, 503, "{e}");
    let (_, me) = f.json("/v1/me").await;
    assert_eq!(me["role"], "owner");
}

#[tokio::test]
async fn search_finds_tidal_songs_with_the_nodes_ids() {
    let f = Fixture::new().await;
    let r = f.get("/v1/search?q=fixture&in=everywhere").send().await.unwrap();
    assert_eq!(
        r.headers()["x-pm-sources"],
        "tidal",
        "Qobuz isn't signed in on this phone"
    );
    let text = r.text().await.unwrap();
    let lines: Vec<Value> = text.lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    assert_eq!(lines.len(), 1, "{text}");
    assert_eq!(lines[0]["source"], "tidal");
    assert_eq!(lines[0]["status"], "ok", "{text}");
    let hits = lines[0]["hits"].as_array().unwrap();
    let song = hits.iter().find(|h| h["kind"] == "song").unwrap();
    assert_eq!(song["id"], "tidal-2");
    assert_eq!(song["uri"], "tidal:track:2");
    assert_eq!(song["subtitle"], "Fixture Band");
    assert!(song["keys"]
        .as_array()
        .unwrap()
        .contains(&json!("isrc:QZFIX2600002")));
    let album = hits.iter().find(|h| h["kind"] == "album").unwrap();
    assert_eq!(album["id"], "tidal-1");
    // Nothing to search: no source asked
    let r = f.get("/v1/search?q=%20").send().await.unwrap();
    assert_eq!(r.headers()["x-pm-sources"], "");
}

#[tokio::test]
async fn an_album_page_plays_from_tidal_and_its_song_streams_with_ranges() {
    let f = Fixture::new().await;
    let (st, pg) = f.json("/v1/item/album/tidal-1").await;
    assert_eq!(st, 200, "{pg}");
    assert_eq!(pg["title"], "Fixture Album");
    assert_eq!(pg["plays_from"]["service"], "tidal");
    assert_eq!(pg["songs"][0]["uri"], "tidal:track:2");
    assert_eq!(pg["songs"][0]["id"], "tidal-2");
    assert_eq!(pg["total_ms"], 61_000);
    // The song's stream: the full track through the phone, a range of it, then from the cache
    let r = f
        .get("/v1/sources/tidal/stream/2")
        .header(header::RANGE, "bytes=0-3")
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 206);
    assert_eq!(r.headers()[header::CONTENT_TYPE], "audio/flac");
    assert_eq!(&r.bytes().await.unwrap()[..], b"fLaC");
    let whole = f.get("/v1/sources/tidal/stream/2").send().await.unwrap();
    assert_eq!(&whole.bytes().await.unwrap()[..], AUDIO);
    assert_eq!(
        f.tidal.playback.load(Ordering::SeqCst),
        1,
        "the second ask came from the cache"
    );
    // Another quality chosen: the song is fetched again at it, never the one kept at the other
    let r = f
        .http
        .put(format!("{}/v1/sources/tidal/unofficial", f.base))
        .bearer_auth(f.phone.key())
        .json(&json!({ "quality": "high" }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    let again = f.get("/v1/sources/tidal/stream/2").send().await.unwrap();
    assert_eq!(&again.bytes().await.unwrap()[..], AUDIO);
    assert_eq!(
        f.tidal.playback.load(Ordering::SeqCst),
        2,
        "fetched again at the quality chosen"
    );
    // An id that isn't TIDAL's is refused before anything is asked
    let (st, _) = f.json("/v1/sources/tidal/stream/2..%2F3").await;
    assert_eq!(st, 400);
    // Bookmarked from its page, the page knows it is (the same link as the Bookmark's)
    let r = f
        .http
        .put(format!("{}/v1/favourites", f.base))
        .bearer_auth(f.phone.key())
        .json(&json!({ "uri": pg["uri"] }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    let (_, favs) = f.json("/v1/favourites").await;
    assert!(
        favs["uris"].as_array().unwrap().contains(&pg["uri"]),
        "{} in {favs}",
        pg["uri"]
    );
    assert_eq!(pg["target"]["uri"], pg["uri"]);
}

#[tokio::test]
async fn an_encrypted_track_is_refused_never_kept() {
    let f = Fixture::new().await;
    f.tidal.encrypted.store(true, Ordering::SeqCst);
    let (st, e) = f.json("/v1/sources/tidal/stream/2").await;
    assert_eq!(st, 404, "{e}");
    assert!(e["error"].as_str().unwrap().contains("encrypted"), "{e}");
    let left: Vec<_> = std::fs::read_dir(f._dir.path().join("streams"))
        .unwrap()
        .flatten()
        .collect();
    assert!(left.is_empty(), "nothing of it is kept");
    // The sign-in itself is fine: the source is still ready
    let (_, rows) = f.json("/v1/sources").await;
    let tidal = rows
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == "tidal")
        .unwrap();
    assert_eq!(tidal["healthy"], true, "{tidal}");
}

#[tokio::test]
async fn the_sign_in_pages_have_the_nodes_shape() {
    let f = Fixture::new().await;
    let (_, s) = f.json("/v1/sources/tidal/signin").await;
    assert_eq!(s["source"], "tidal");
    assert_eq!(s["in_use"]["way"], "device");
    assert_eq!(s["ways"][0]["id"], "browser");
    assert_eq!(
        s["ways"][0]["available"], false,
        "this test build has no browser client"
    );
    assert_eq!(s["details"]["unofficial"]["signed_in"], true);
    let (_, q) = f.json("/v1/sources/qobuz/signin").await;
    assert_eq!(q["ways"][0]["id"], "own");
    assert!(q["in_use"].is_null());
    // Signing out of TIDAL takes it out of search
    let r = f
        .http
        .delete(format!("{}/v1/sources/tidal/signin", f.base))
        .bearer_auth(f.phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    let r = f.get("/v1/search?q=fixture").send().await.unwrap();
    assert_eq!(r.headers()["x-pm-sources"], "");
    // Nothing secret in what the page gets
    let (_, s) = f.json("/v1/sources/tidal/unofficial").await;
    assert!(!s.to_string().contains(TOKEN));
}

#[tokio::test]
async fn a_slow_track_starts_before_it_is_whole_and_is_fetched_once() {
    let f = Fixture::new().await;
    f.phone
        .streams()
        .set_whole_within(std::time::Duration::from_millis(200));
    // The first ask is answered while the track is still on its way
    let first = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        f.get("/v1/sources/tidal/stream/3").send(),
    )
    .await
    .expect("an answer before the track is whole")
    .unwrap();
    assert_eq!(first.status(), 200);
    assert_eq!(first.headers()[header::CONTENT_TYPE], "audio/flac");
    assert!(
        first.headers().get(header::CONTENT_LENGTH).is_none(),
        "its length isn't known yet"
    );
    // A second ask meanwhile follows the same fetch
    let second = f.get("/v1/sources/tidal/stream/3").send().await.unwrap();
    assert_eq!(second.status(), 200);
    f.tidal.rest.notify_one();
    let (a, b) = tokio::join!(first.bytes(), second.bytes());
    assert_eq!(&a.unwrap()[..], AUDIO);
    assert_eq!(&b.unwrap()[..], AUDIO);
    assert_eq!(f.tidal.playback.load(Ordering::SeqCst), 1, "one fetch for both");
    // Whole now: the next ask has ranges
    let r = f
        .get("/v1/sources/tidal/stream/3")
        .header(header::RANGE, "bytes=0-3")
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 206);
    assert_eq!(&r.bytes().await.unwrap()[..], b"fLaC");
}

#[tokio::test]
async fn a_fetch_nobody_plays_any_more_stops_and_leaves_nothing() {
    let f = Fixture::new().await;
    f.phone
        .streams()
        .set_whole_within(std::time::Duration::from_millis(200));
    let r = f.get("/v1/sources/tidal/stream/3").send().await.unwrap();
    assert_eq!(r.status(), 200);
    // The person moved on: the answer is dropped half-way
    drop(r);
    tokio::time::sleep(std::time::Duration::from_secs(6)).await;
    f.tidal.rest.notify_one();
    tokio::time::sleep(std::time::Duration::from_millis(800)).await;
    let left: Vec<String> = std::fs::read_dir(f._dir.path().join("streams"))
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    assert!(left.is_empty(), "nothing kept or half-written: {left:?}");
    // Asked again, it is fetched anew
    let again = f.get("/v1/sources/tidal/stream/3").send().await.unwrap();
    assert_eq!(again.status(), 200);
    f.tidal.rest.notify_one();
    assert_eq!(&again.bytes().await.unwrap()[..], AUDIO);
    assert_eq!(f.tidal.playback.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn a_song_added_from_the_phone_is_kept_listed_found_and_played() {
    let f = Fixture::new().await;
    let flac = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-audio/tests/fixtures/60_mono_audio.flac"
    ))
    .unwrap();
    let upload = |name: &'static str| {
        let (f, flac) = (&f, flac.clone());
        async move {
            let r: Value = f
                .http
                .post(format!("{}/v1/library/uploads", f.base))
                .bearer_auth(f.phone.key())
                .json(&json!({"name": name, "size": flac.len()}))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let id = r["id"].as_str().unwrap().to_string();
            // A part at the wrong place is refused with where the upload is
            let wrong = f
                .http
                .put(format!("{}/v1/library/uploads/{id}?offset=5", f.base))
                .bearer_auth(f.phone.key())
                .body(flac.clone())
                .send()
                .await
                .unwrap();
            assert_eq!(wrong.status(), 409);
            let done: Value = f
                .http
                .put(format!("{}/v1/library/uploads/{id}?offset=0", f.base))
                .bearer_auth(f.phone.key())
                .body(flac.clone())
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(done["state"], "stored", "{done}");
        }
    };
    upload("01 Mono Test.flac").await;
    // The same file again is the same song
    upload("01 Mono Test.flac").await;
    let (_, list) = f.json("/v1/offline").await;
    let tracks = list["tracks"].as_array().unwrap();
    assert_eq!(tracks.len(), 1, "{list}");
    let id = tracks[0]["id"].as_i64().unwrap();
    assert_eq!(tracks[0]["offline"]["bytes"], flac.len());
    // Kept under the node's file name for it
    let hash = blake3::hash(&flac).to_hex().to_string();
    assert!(f
        ._dir
        .path()
        .join("music")
        .join(format!("{}-01_Mono_Test.flac", &hash[..16]))
        .is_file());
    // It plays from the phone, with ranges
    let r = f
        .get(&format!("/v1/library/tracks/{id}/file"))
        .header(header::RANGE, "bytes=0-3")
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 206);
    assert_eq!(&r.bytes().await.unwrap()[..], b"fLaC");
    // Search finds it among the phone's songs
    let title = tracks[0]["title"].as_str().unwrap().to_string();
    let word = title.split_whitespace().next().unwrap().to_string();
    let r = f.get(&format!("/v1/search?q={word}")).send().await.unwrap();
    assert!(r.headers()["x-pm-sources"].to_str().unwrap().contains("library"));
    let text = r.text().await.unwrap();
    assert!(text.contains(&format!("\"track_id\":{id}")), "{text}");
    // Only music files
    let r = f
        .http
        .post(format!("{}/v1/library/uploads", f.base))
        .bearer_auth(f.phone.key())
        .json(&json!({"name": "setup.exe", "size": 10}))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 400);
}

#[tokio::test]
async fn a_song_sent_in_parts_is_whole_on_the_phone() {
    let f = Fixture::new().await;
    let flac = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-audio/tests/fixtures/60_mono_audio.flac"
    ))
    .unwrap();
    let r: Value = f
        .http
        .post(format!("{}/v1/library/uploads", f.base))
        .bearer_auth(f.phone.key())
        .json(&json!({"name": "Parts.flac", "size": flac.len()}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let id = r["id"].as_str().unwrap().to_string();
    let (a, b) = flac.split_at(20_000);
    let put = |offset: usize, body: Vec<u8>| {
        let (f, id) = (&f, id.clone());
        async move {
            f.http
                .put(format!("{}/v1/library/uploads/{id}?offset={offset}", f.base))
                .bearer_auth(f.phone.key())
                .body(body)
                .send()
                .await
                .unwrap()
        }
    };
    let first: Value = put(0, a.to_vec()).await.json().await.unwrap();
    assert_eq!(
        (first["offset"].as_u64(), first["state"].as_str()),
        (Some(20_000), Some("receiving"))
    );
    // The same part again (a retry after a lost answer) is refused with where the upload is
    assert_eq!(put(0, a.to_vec()).await.status(), 409);
    let done: Value = put(20_000, b.to_vec()).await.json().await.unwrap();
    assert_eq!(done["state"], "stored", "{done}");
    let (_, list) = f.json("/v1/offline").await;
    let id = list["tracks"][0]["id"].as_i64().unwrap();
    let whole = f
        .get(&format!("/v1/library/tracks/{id}/file"))
        .send()
        .await
        .unwrap();
    assert_eq!(whole.bytes().await.unwrap().len(), flac.len());
}

/// The mono FLAC fixture with these Vorbis comments in it.
fn tagged_flac(comments: &[&str]) -> Vec<u8> {
    let src = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-audio/tests/fixtures/60_mono_audio.flac"
    ))
    .unwrap();
    let mut body = Vec::new();
    let vendor = b"phone mode test";
    body.extend_from_slice(&(vendor.len() as u32).to_le_bytes());
    body.extend_from_slice(vendor);
    body.extend_from_slice(&(comments.len() as u32).to_le_bytes());
    for c in comments {
        body.extend_from_slice(&(c.len() as u32).to_le_bytes());
        body.extend_from_slice(c.as_bytes());
    }
    // The blocks as they are, the comment block replaced
    let mut out = src[..4].to_vec();
    let mut i = 4;
    loop {
        let h = src[i];
        let last = h & 0x80 != 0;
        let len = u32::from_be_bytes([0, src[i + 1], src[i + 2], src[i + 3]]) as usize;
        if h & 0x7f == 4 {
            out.push((if last { 0x80 } else { 0 }) | 4);
            out.extend_from_slice(&(body.len() as u32).to_be_bytes()[1..]);
            out.extend_from_slice(&body);
        } else {
            out.extend_from_slice(&src[i..i + 4 + len]);
        }
        i += 4 + len;
        if last {
            break;
        }
    }
    out.extend_from_slice(&src[i..]);
    out
}

#[tokio::test]
async fn a_phone_song_is_bookmarked_and_listened_by_its_canonical_url() {
    let f = Fixture::new().await;
    let add = |name: &'static str, bytes: Vec<u8>| {
        let f = &f;
        async move {
            let r: Value = f
                .http
                .post(format!("{}/v1/library/uploads", f.base))
                .bearer_auth(f.phone.key())
                .json(&json!({"name": name, "size": bytes.len()}))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let id = r["id"].as_str().unwrap().to_string();
            let done: Value = f
                .http
                .put(format!("{}/v1/library/uploads/{id}?offset=0", f.base))
                .bearer_auth(f.phone.key())
                .body(bytes)
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(done["state"], "stored", "{done}");
        }
    };
    const MBID: &str = "b1a9c0e9-d987-4042-ae91-78d6a3267d69";
    add(
        "tagged.flac",
        tagged_flac(&["TITLE=Tagged Song", &format!("MUSICBRAINZ_TRACKID={MBID}")]),
    )
    .await;
    add("plain.flac", tagged_flac(&["TITLE=Plain Song"])).await;
    let (_, list) = f.json("/v1/offline").await;
    let id_of = |t: &str| {
        list["tracks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|x| x["title"] == t)
            .unwrap()["id"]
            .as_i64()
            .unwrap()
    };
    let (tagged, plain) = (id_of("Tagged Song"), id_of("Plain Song"));
    // Their pages come from the phone: by the phone's id, or the song's canonical one
    for page in [
        format!("/v1/item/song/lib-{tagged}"),
        format!("/v1/item/song/mb-{MBID}"),
    ] {
        let (st, pg) = f.json(&page).await;
        assert_eq!(st, 200, "{page}: {pg}");
        assert_eq!(pg["title"], "Tagged Song");
        assert_eq!(pg["songs"][0]["track_id"], tagged, "it plays from the phone");
        assert_eq!(
            pg["songs"][0]["page"],
            format!("https://musicbrainz.org/recording/{MBID}"),
            "its heart knows its Bookmark"
        );
    }
    let (st, _) = f.json("/v1/item/song/lib-999").await;
    assert_eq!(st, 404);
    let put = |track: i64| {
        f.http
            .put(format!("{}/v1/favourites", f.base))
            .bearer_auth(f.phone.key())
            .json(&json!({ "track_id": track }))
            .send()
    };
    // A song with a recording MBID is bookmarked by its MusicBrainz URL, as a node would
    let r = put(tagged).await.unwrap();
    assert_eq!(r.status(), 200);
    let v: Value = r.json().await.unwrap();
    let url = format!("https://musicbrainz.org/recording/{MBID}");
    assert_eq!(v["uri"], url, "{v}");
    let (_, list) = f.json("/v1/offline").await;
    assert_eq!(list["favourites"]["track_ids"], json!([tagged]), "{list}");
    // One without says why it can't be
    let r = put(plain).await.unwrap();
    assert_eq!(r.status(), 422);
    assert!(r.text().await.unwrap().contains("Plain Song"));
    // Playing them: a listen of the tagged one only, and no error for the other
    for track in [tagged, plain] {
        let r = f
            .http
            .post(format!("{}/v1/library/history", f.base))
            .bearer_auth(f.phone.key())
            .json(&json!({ "track_id": track }))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
    }
    let data: Value =
        serde_json::from_slice(&std::fs::read(f._dir.path().join("data.json")).unwrap()).unwrap();
    let listens: Vec<&Value> = data["pending"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|x| x["op"] == "listen")
        .collect();
    assert_eq!(listens.len(), 1, "{data}");
    assert!(listens[0].to_string().contains(&url), "{data}");
}

#[tokio::test]
async fn keeping_songs_on_the_homeserver_is_off_by_default_and_a_choice() {
    let f = Fixture::new().await;
    let (_, st) = f.json("/v1/phone/storage").await;
    assert_eq!(st["on"], false, "off without a node's own homeserver: {st}");
    assert!(st["chosen"].is_null());
    let put = |on: Value| {
        let f = &f;
        async move {
            f.http
                .put(format!("{}/v1/phone/storage", f.base))
                .bearer_auth(f.phone.key())
                .json(&json!({ "on": on }))
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap()
        }
    };
    let st = put(json!(true)).await;
    assert_eq!(
        (st["on"].clone(), st["chosen"].clone()),
        (json!(true), json!(true))
    );
    let st = put(Value::Null).await;
    assert_eq!(st["on"], false, "back to the default");
    let (_, info) = f.json("/v1/info").await;
    assert!(info["capabilities"]
        .as_array()
        .unwrap()
        .contains(&json!("homeserver-files")));
}

#[tokio::test]
async fn your_tidal_songs_albums_and_collections_are_listed_live_and_open() {
    let f = Fixture::new().await;
    let (st, v) = f.json("/v1/sources/tidal/library/tracks").await;
    assert_eq!(st, 200, "{v}");
    assert_eq!(v["kind"], "tracks");
    assert_eq!(v["items"][0]["uri"], "tidal:track:2", "playable at once: {v}");
    assert_eq!(v["total"], 1);
    let (_, v) = f.json("/v1/sources/tidal/library/albums").await;
    assert_eq!(v["items"][0]["id"], "album:1", "{v}");
    let (_, v) = f.json("/v1/sources/tidal/library/playlists").await;
    assert_eq!(v["items"][0]["kind"], "playlist", "{v}");
    let id = v["items"][0]["id"].as_str().unwrap().to_string();
    let (st, it) = f.json(&format!("/v1/sources/tidal/items/{id}")).await;
    assert_eq!(st, 200, "{it}");
    assert_eq!(it["title"], "Evening");
    assert_eq!(it["tracks"][0]["url"], "tidal:track:2");
    let (st, _) = f.json("/v1/sources/tidal/library/videos").await;
    assert_eq!(st, 404);
    // Qobuz isn't signed in here: an answer the page hides the section on, never someone's music
    let (st, v) = f.json("/v1/sources/qobuz/library/tracks").await;
    assert!(st >= 400, "{st} {v}");
    let (_, info) = f.json("/v1/info").await;
    assert!(info["capabilities"]
        .as_array()
        .unwrap()
        .contains(&json!("service-library")));
}

/// A TIDAL song started by hand while a download of the account holds its turn plays beside it
/// after the urgent wait (it waited for the download's song to be whole, past the player's 30 s);
/// the player's early ask for the next song (`x-pm-ahead: 1`) still waits its turn.
#[tokio::test]
async fn a_song_by_hand_plays_beside_a_download_and_the_next_songs_early_ask_waits() {
    let f = Fixture::new().await;
    pm_sources::readahead::set_urgent_wait_for_tests(std::time::Duration::from_millis(300));
    // A download of the fixture's TIDAL account (user 42) under way: its turn held, busy
    let busy = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let b2 = busy.clone();
    let (has_it, turn) = tokio::sync::oneshot::channel();
    let download = std::thread::spawn(move || {
        // (its turn, never beside a download of another test here: that one's end would let the
        // early ask go)
        pm_sources::readahead::set_ahead(true);
        let hold = pm_sources::readahead::acquire(&pm_sources::readahead::account("tidal", "42")).unwrap();
        let _ = has_it.send(());
        while b2.load(Ordering::SeqCst) {
            hold.touch();
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    });
    turn.await.unwrap();
    let by_hand = tokio::time::timeout(
        std::time::Duration::from_secs(8),
        f.get("/v1/sources/tidal/stream/2").send(),
    )
    .await;
    let ok = matches!(&by_hand, Ok(Ok(r)) if r.status() == 200);
    let early = tokio::time::timeout(
        std::time::Duration::from_millis(1500),
        f.get("/v1/sources/tidal/stream/4")
            .header("x-pm-ahead", "1")
            .send(),
    )
    .await;
    busy.store(false, Ordering::SeqCst);
    download.join().unwrap();
    assert!(
        ok,
        "the song started by hand plays beside the download: {by_hand:?}"
    );
    assert!(
        early.is_err(),
        "the early ask waits for the download's turn: {early:?}"
    );
}

/// New releases are kept a while per TIDAL account, and only while signed in: signed out, the kept
/// ones are not answered (they were, for 30 minutes)
#[tokio::test]
async fn new_releases_kept_are_not_answered_once_signed_out() {
    let f = Fixture::new().await;
    let (st, v) = f.json("/v1/sources/tidal/library/new").await;
    assert_eq!(st, 200, "{v}");
    assert_eq!(v["kind"], "new", "{v}");
    let r = f
        .http
        .delete(format!("{}/v1/sources/tidal/signin", f.base))
        .bearer_auth(f.phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    let (st, v) = f.json("/v1/sources/tidal/library/new").await;
    assert!(st >= 400, "signed out: none of the kept releases ({st} {v})");
}

#[tokio::test]
async fn a_tidal_album_downloaded_lands_in_the_phones_songs_tagged() {
    let f = Fixture::new().await;
    let r = f
        .http
        .post(format!("{}/v1/sources/tidal/downloads", f.base))
        .bearer_auth(f.phone.key())
        .json(&json!({"id": "album:7"}))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 202);
    let job: Value = r.json().await.unwrap();
    assert_eq!(job["total"], 1);
    let mut last = Value::Null;
    for _ in 0..200 {
        let (_, jobs) = f.json("/v1/sources/downloads").await;
        last = jobs[0].clone();
        if last["state"] == "done" || last["state"] == "failed" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(last["state"], "done", "{last}");
    assert_eq!(last["done"], 1);
    // In the phone's songs, with the tags written into it
    let (_, list) = f.json("/v1/offline").await;
    let song = list["tracks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["title"] == "Real Song")
        .cloned();
    let song = song.unwrap_or_else(|| panic!("not in the songs: {list}"));
    assert_eq!(song["album"]["title"], "Download Album", "{song}");
    // Something that isn't the service's: refused
    let r = f
        .http
        .post(format!("{}/v1/sources/spotify/downloads", f.base))
        .bearer_auth(f.phone.key())
        .json(&json!({"id": "album:7"}))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 404);
    let (_, info) = f.json("/v1/info").await;
    assert!(info["capabilities"]
        .as_array()
        .unwrap()
        .contains(&json!("service-downloads")));
}

#[tokio::test]
async fn a_tidal_download_without_file_length_keeps_the_services_duration() {
    let f = Fixture::new().await;
    let r = f
        .http
        .post(format!("{}/v1/sources/tidal/downloads", f.base))
        .bearer_auth(f.phone.key())
        .json(&json!({"id": "album:8"}))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 202);
    for _ in 0..200 {
        let (_, jobs) = f.json("/v1/sources/downloads").await;
        if jobs[0]["state"] == "done" || jobs[0]["state"] == "failed" {
            assert_eq!(jobs[0]["state"], "done", "{jobs}");
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let (_, list) = f.json("/v1/offline").await;
    let song = list["tracks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["title"].as_str().is_some_and(|s| s.contains("Headerless Song")))
        .unwrap_or_else(|| panic!("not in offline: {list}"));
    assert_eq!(song["duration_ms"], 185_000, "{song}");
}

#[tokio::test]
async fn discover_gives_songs_like_the_saved_ones_with_why() {
    let f = Fixture::new().await;
    let (st, v) = f.json("/v1/sources/tidal/discover").await;
    assert_eq!(st, 200, "{v}");
    let uris: Vec<&str> = v["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|h| h["uri"].as_str())
        .collect();
    assert_eq!(uris, ["tidal:track:5"], "a saved song is never one of them: {v}");
    assert_eq!(v["reasons"][0], "Because you saved “Fixture Song”");
    let (st, _) = f.json("/v1/sources/qobuz/discover").await;
    assert_eq!(st, 404);
}
