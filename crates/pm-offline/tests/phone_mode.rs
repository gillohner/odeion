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
        "tracks/2" => song(),
        "artists/9" => json!({"id": 9, "name": "Fixture Band", "picture": "aa11-bb22"}),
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
fn urgent_wait_guard(d: std::time::Duration) -> (std::sync::MutexGuard<'static, ()>, impl Drop) {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    let g = LOCK
        .get_or_init(|| std::sync::Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    pm_sources::readahead::set_urgent_wait_for_tests(d);
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            pm_sources::readahead::set_urgent_wait_for_tests(pm_sources::readahead::URGENT_WAIT);
        }
    }
    (g, Reset)
}

#[tokio::test]
async fn a_song_by_hand_plays_beside_a_download_and_the_next_songs_early_ask_waits() {
    let f = Fixture::new().await;
    let _uw = urgent_wait_guard(std::time::Duration::from_millis(300));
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
    assert!(info["capabilities"]
        .as_array()
        .unwrap()
        .contains(&json!("suggested-tags")));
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

fn crc8_flac(data: &[u8]) -> u8 {
    let mut c = 0u8;
    for &b in data {
        c ^= b;
        for _ in 0..8 {
            c = if (c & 0x80) != 0 { (c << 1) ^ 0x07 } else { c << 1 };
        }
    }
    c
}

fn crc16_flac(data: &[u8]) -> u16 {
    let mut c = 0u16;
    for &b in data {
        c ^= u16::from(b) << 8;
        for _ in 0..8 {
            c = if (c & 0x8000) != 0 {
                (c << 1) ^ 0x8005
            } else {
                c << 1
            };
        }
    }
    c
}

fn encode_utf8_num(mut n: u64) -> Vec<u8> {
    if n < 0x80 {
        return vec![n as u8];
    }
    let mut out = Vec::new();
    while n > 0 {
        out.push(0x80 | (n as u8 & 0x3F));
        n >>= 6;
    }
    let len = out.len();
    let head_mask = ((1u8 << len) - 1) << (8 - len);
    if let Some(last) = out.last_mut() {
        let low = *last & 0x3F;
        if low >= (1u8 << (7 - len)) {
            out.push(head_mask);
        } else {
            *last = head_mask | low;
        }
    }
    out.reverse();
    out
}

/// Valid seekable-frames 44.1 kHz mono 16-bit verbatim FLAC (~8.2 KB per frame, ~0.093 s per frame).
fn synthetic_flac(frames: usize) -> Vec<u8> {
    let block = 4096u32;
    let total = frames as u64 * u64::from(block);
    let mut out = Vec::with_capacity(42 + frames * (8 + block as usize * 2));
    out.extend_from_slice(b"fLaC");
    out.push(0x80);
    out.extend_from_slice(&34u32.to_be_bytes()[1..]);
    let mut si = [0u8; 34];
    si[0..2].copy_from_slice(&(block as u16).to_be_bytes());
    si[2..4].copy_from_slice(&(block as u16).to_be_bytes());
    let sr = 44_100u32;
    si[10] = (sr >> 12) as u8;
    si[11] = (sr >> 4) as u8;
    si[12] = (sr as u8 & 0x0F) << 4;
    si[13] = (15 << 4) | ((total >> 32) as u8 & 0x0F);
    si[14..18].copy_from_slice(&(total as u32).to_be_bytes());
    out.extend_from_slice(&si);
    let sample_pcm: Vec<u8> = (0..block)
        .flat_map(|i| ((i * 200) as i16).to_be_bytes())
        .collect();
    for idx in 0..frames as u64 {
        let mut frame = Vec::with_capacity(12 + sample_pcm.len());
        frame.extend_from_slice(&[0xFF, 0xF8, 0xC9, 0x08]);
        frame.extend_from_slice(&encode_utf8_num(idx));
        frame.push(crc8_flac(&frame));
        frame.push(0x02); // verbatim subframe, 0 wasted bits
        frame.extend_from_slice(&sample_pcm);
        let c16 = crc16_flac(&frame);
        frame.extend_from_slice(&c16.to_be_bytes());
        out.extend_from_slice(&frame);
    }
    out
}

#[derive(Default)]
struct FastClickMock {
    asked_v1: std::sync::Mutex<Vec<String>>,
    now_downloading: AtomicUsize,
    peak_downloads: std::sync::atomic::AtomicUsize,
    finished_bytes: std::sync::Mutex<Vec<(String, usize)>>,
}

async fn fast_click_fixture(
    user_id: &str,
    audio: Arc<Vec<u8>>,
    v1_delay_ms: u64,
    chunk_delay_ms: u64,
) -> (Fixture, Arc<FastClickMock>) {
    let mock = Arc::new(FastClickMock::default());
    let base_cell = Arc::new(std::sync::OnceLock::<String>::new());
    let m1 = mock.clone();
    let b1 = base_cell.clone();
    let m2 = mock.clone();
    let audio2 = audio.clone();
    struct ActiveGuard {
        id: String,
        sent: Arc<AtomicUsize>,
        mock: Arc<FastClickMock>,
    }
    impl Drop for ActiveGuard {
        fn drop(&mut self) {
            self.mock.now_downloading.fetch_sub(1, Ordering::SeqCst);
            self.mock
                .finished_bytes
                .lock()
                .unwrap()
                .push((self.id.clone(), self.sent.load(Ordering::SeqCst)));
        }
    }
    let app = Router::new()
        .route(
            "/v1/tracks/{id}/playbackinfopostpaywall",
            get(move |Path(id): Path<String>, headers: HeaderMap| {
                let (mock, base_cell) = (m1.clone(), b1.clone());
                async move {
                    if !signed(&headers) {
                        return (StatusCode::UNAUTHORIZED, Json(json!({"userMessage": "no"}))).into_response();
                    }
                    mock.asked_v1.lock().unwrap().push(id.clone());
                    if v1_delay_ms > 0 {
                        tokio::time::sleep(std::time::Duration::from_millis(v1_delay_ms)).await;
                    }
                    let base = base_cell.get().unwrap();
                    let manifest = json!({
                        "mimeType": "audio/flac",
                        "codecs": "flac",
                        "encryptionType": "NONE",
                        "urls": [format!("{base}/media/big/{id}")]
                    });
                    Json(json!({
                        "assetPresentation": "FULL",
                        "audioQuality": "LOSSLESS",
                        "manifestMimeType": "application/vnd.tidal.bts",
                        "manifest": base64::engine::general_purpose::STANDARD.encode(manifest.to_string())
                    }))
                    .into_response()
                }
            }),
        )
        .route(
            "/v1/albums/7",
            get(|| async {
                Json(json!({"id": 7, "title": "Download Album", "cover": "ab12-cd34", "releaseDate": "2026-01-02",
                    "artists": [{"id": 9, "name": "Fixture Band"}]}))
            }),
        )
        .route(
            "/v1/albums/7/tracks",
            get(|| async {
                Json(json!({"totalNumberOfItems": 1, "items": [{"id": 77, "title": "Saved Slow Song", "duration": 10, "trackNumber": 1,
                    "artists": [{"id": 9, "name": "Fixture Band"}], "streamReady": true, "audioQuality": "LOSSLESS"}]}))
            }),
        )
        .route(
            "/media/big/{id}",
            get(move |Path(id): Path<String>| {
                let (mock, audio) = (m2.clone(), audio2.clone());
                async move {
                    let n = mock.now_downloading.fetch_add(1, Ordering::SeqCst) + 1;
                    mock.peak_downloads.fetch_max(n, Ordering::SeqCst);
                    let len = audio.len();
                    let sent = Arc::new(AtomicUsize::new(0));
                    let guard = ActiveGuard {
                        id,
                        sent: sent.clone(),
                        mock,
                    };
                    let body = futures_util::stream::unfold((audio, 0usize, guard, sent), move |(d, at, g, s)| async move {
                        if at >= d.len() {
                            return None;
                        }
                        if chunk_delay_ms > 0 {
                            tokio::time::sleep(std::time::Duration::from_millis(chunk_delay_ms)).await;
                        }
                        let to = (at + 25_000).min(d.len());
                        s.store(to, Ordering::SeqCst);
                        Some((Ok::<_, std::io::Error>(d[at..to].to_vec()), (d, to, g, s)))
                    });
                    (
                        [
                            (header::CONTENT_TYPE, "audio/flac".to_string()),
                            (header::CONTENT_LENGTH, len.to_string()),
                        ],
                        axum::body::Body::from_stream(body),
                    )
                        .into_response()
                }
            }),
        );
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let tbase = format!("http://{}", l.local_addr().unwrap());
    base_cell.set(tbase.clone()).unwrap();
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });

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
            user_id: Some(user_id.into()),
            ..Default::default()
        }),
        ..Default::default()
    };
    let v = serde_json::to_string(&st).unwrap();
    phone
        .store()
        .update(pm_sources::tidal::full::STATE_KEY, &mut |_| Some(v.clone()));
    let (addr, _task) = phone::serve(phone.clone()).await.unwrap();
    (
        Fixture {
            _dir: dir,
            phone,
            base: format!("http://127.0.0.1:{}", addr.port()),
            tidal: Arc::new(Tidal::default()),
            http: reqwest::Client::new(),
        },
        mock,
    )
}

/// How much of `id` was sent once its download ended.
async fn bytes_of(mock: &FastClickMock, id: &str) -> usize {
    let started = std::time::Instant::now();
    loop {
        let sent = {
            let ended = mock.finished_bytes.lock().unwrap();
            ended.iter().find(|(x, _)| x == id).map(|(_, n)| *n)
        };
        if let Some(n) = sent {
            return n;
        }
        assert!(
            started.elapsed() < std::time::Duration::from_secs(20),
            "song {id}'s download ended"
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn fast_clicks_cancel_past_songs_and_play_the_last_at_once() {
    let _uw = urgent_wait_guard(pm_sources::readahead::URGENT_WAIT);
    // ~2.5 MB FLAC (~300 frames) streamed at ~500 KB/s (25 KB every 50 ms = ~5 s full download)
    let flac = Arc::new(synthetic_flac(300));
    let full_len = flac.len();
    let (f, mock) = fast_click_fixture("fast-clicks-loading", flac, 400, 50).await;
    f.phone
        .streams()
        .set_whole_within(std::time::Duration::from_millis(800));
    let p = std::thread::spawn(|| {
        pm_app_player::AppPlayer::new(
            Arc::new(pm_zones::outputs::NullOutput::realtime()),
            pm_endpoint::owner::OutputOwner::new(),
        )
    })
    .join()
    .unwrap();
    // Part A: click 11, 12, 13, 14 at 500 ms intervals (repro_loading cadence). Replaced downloads
    // stop at once, never more than 1 download at once, and 14 plays promptly.
    for (wait, id) in [(0u64, 11u32), (500, 12), (500, 13), (500, 14)] {
        tokio::time::sleep(std::time::Duration::from_millis(wait)).await;
        let (p2, url) = (
            p.clone(),
            format!("{}/v1/sources/tidal/stream/{id}?token={}", f.base, f.phone.key()),
        );
        std::thread::spawn(move || {
            let _ = p2.load(&url, 0, None);
        });
    }
    let started = std::time::Instant::now();
    loop {
        let st = p.status();
        if st.transport == pm_app_player::Transport::Playing
            && st.url.as_deref().is_some_and(|u| u.contains("/stream/14"))
            && st.position_ms > 0
        {
            break;
        }
        assert!(
            started.elapsed() < std::time::Duration::from_secs(6),
            "last clicked song 14 took too long to play: {st:?}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    // Wait long enough that any uncancelled urgent_wait / late fetches would show up
    tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
    assert_eq!(
        mock.peak_downloads.load(Ordering::SeqCst),
        1,
        "never more than one download at once per account"
    );
    let asked = mock.asked_v1.lock().unwrap().clone();
    assert!(asked.contains(&"14".to_string()), "{asked:?}");
    let finished = mock.finished_bytes.lock().unwrap().clone();
    for (id, bytes) in &finished {
        if id != "14" {
            assert!(
                *bytes < full_len / 2,
                "replaced song {id} should have ended at once ({bytes} of {full_len})"
            );
        }
    }
    p.stop();

    // Part B: while the account's turn is held briefly, songs 112 and 113 are clicked past before
    // reaching TIDAL (replaced by 114 while still waiting): 112 and 113 must NEVER be asked.
    mock.asked_v1.lock().unwrap().clear();
    let gate_name = pm_sources::readahead::account("tidal", "fast-clicks-loading");
    let hold =
        pm_sources::readahead::with_saving(true, || pm_sources::readahead::acquire(&gate_name).unwrap());
    for (wait, id) in [(0u64, 112u32), (80, 113), (80, 114)] {
        tokio::time::sleep(std::time::Duration::from_millis(wait)).await;
        let (p2, url) = (
            p.clone(),
            format!("{}/v1/sources/tidal/stream/{id}?token={}", f.base, f.phone.key()),
        );
        std::thread::spawn(move || {
            let _ = p2.load(&url, 0, None);
        });
    }
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    drop(hold);
    let wait_114 = std::time::Instant::now();
    loop {
        let st = p.status();
        if st.transport == pm_app_player::Transport::Playing
            && st.url.as_deref().is_some_and(|u| u.contains("/stream/114"))
            && st.position_ms > 0
        {
            break;
        }
        assert!(wait_114.elapsed() < std::time::Duration::from_secs(6), "{st:?}");
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let asked_b = mock.asked_v1.lock().unwrap().clone();
    assert!(
        !asked_b.contains(&"112".to_string()) && !asked_b.contains(&"113".to_string()),
        "songs clicked past while waiting in gate must never be asked from TIDAL: {asked_b:?}"
    );
    assert!(asked_b.contains(&"114".to_string()), "{asked_b:?}");
    p.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_choice_ends_the_playing_songs_download_while_a_file_download_keeps_going() {
    // ~3.3 MB FLAC (~400 frames) streamed at ~500 KB/s (~6.6 s full download)
    let flac = Arc::new(synthetic_flac(400));
    let full_len = flac.len();
    let (f, mock) = fast_click_fixture("fast-clicks-playing", flac, 150, 50).await;
    f.phone
        .streams()
        .set_whole_within(std::time::Duration::from_millis(600));
    let p = std::thread::spawn(|| {
        pm_app_player::AppPlayer::new(
            Arc::new(pm_zones::outputs::NullOutput::realtime()),
            pm_endpoint::owner::OutputOwner::new(),
        )
    })
    .join()
    .unwrap();
    // Part A: Play song 21; once it plays while still downloading, click song 22.
    let (p2, u21) = (
        p.clone(),
        format!("{}/v1/sources/tidal/stream/21?token={}", f.base, f.phone.key()),
    );
    std::thread::spawn(move || {
        let _ = p2.load(&u21, 0, None);
    });
    let wait_21 = std::time::Instant::now();
    loop {
        let st = p.status();
        if st.transport == pm_app_player::Transport::Playing
            && st.url.as_deref().is_some_and(|u| u.contains("/stream/21"))
            && st.position_ms > 0
        {
            break;
        }
        assert!(wait_21.elapsed() < std::time::Duration::from_secs(5), "{st:?}");
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    // Click song 22 while song 21 is actively downloading (roughly 5+ s remaining on 21).
    let click_22_at = std::time::Instant::now();
    let (p3, u22) = (
        p.clone(),
        format!("{}/v1/sources/tidal/stream/22?token={}", f.base, f.phone.key()),
    );
    std::thread::spawn(move || {
        let _ = p3.load(&u22, 0, None);
    });
    loop {
        let st = p.status();
        if st.transport == pm_app_player::Transport::Playing
            && st.url.as_deref().is_some_and(|u| u.contains("/stream/22"))
            && st.position_ms > 0
        {
            break;
        }
        assert!(
            click_22_at.elapsed() < std::time::Duration::from_millis(2500),
            "song 22 waited for song 21's download instead of ending it: {st:?}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(mock.peak_downloads.load(Ordering::SeqCst), 1);
    let b21 = mock
        .finished_bytes
        .lock()
        .unwrap()
        .iter()
        .find(|(id, _)| id == "21")
        .map(|(_, b)| *b)
        .unwrap_or(full_len);
    assert!(
        b21 < full_len / 2,
        "song 21 download must end at once when replaced by 22 ({b21} of {full_len})"
    );
    // Let song 22 finish downloading cleanly, then Part B: save album:7 (track 77) as a file and
    // verify a new playback choice (song 23) does not cancel the file download.
    assert_eq!(bytes_of(&mock, "22").await, full_len);
    p.stop();
    let r = f
        .http
        .post(format!("{}/v1/sources/tidal/downloads", f.base))
        .bearer_auth(f.phone.key())
        .json(&json!({"id": "album:7"}))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 202);
    // Wait until track 77 has started downloading, then click song 23 by hand.
    let wait_77 = std::time::Instant::now();
    while mock.now_downloading.load(Ordering::SeqCst) == 0 {
        assert!(
            wait_77.elapsed() < std::time::Duration::from_secs(20),
            "the file download began"
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(mock.asked_v1.lock().unwrap().iter().any(|id| id == "77"));
    let (p4, u23) = (
        p.clone(),
        format!("{}/v1/sources/tidal/stream/23?token={}", f.base, f.phone.key()),
    );
    std::thread::spawn(move || {
        let _ = p4.load(&u23, 0, None);
    });
    let mut dl_done = Value::Null;
    for _ in 0..600 {
        let (_, jobs) = f.json("/v1/sources/downloads").await;
        if let Some(j) = jobs.as_array().and_then(|a| a.first()) {
            dl_done = j.clone();
            if dl_done["state"] == "done" || dl_done["state"] == "failed" {
                break;
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(
        dl_done["state"], "done",
        "file download must not be stopped by a new song choice: {dl_done}"
    );
    let b77 = mock
        .finished_bytes
        .lock()
        .unwrap()
        .iter()
        .find(|(id, _)| id == "77")
        .map(|(_, b)| *b)
        .unwrap_or(0);
    assert_eq!(b77, full_len, "saved file download must complete intact");
    p.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn fast_clicks_reclick_and_cached_song_cancels_download() {
    let flac = Arc::new(synthetic_flac(300));
    let full_len = flac.len();
    let (f, mock) = fast_click_fixture("fast-clicks-reclick", flac, 200, 50).await;
    f.phone
        .streams()
        .set_whole_within(std::time::Duration::from_millis(600));
    // Overtaken sequence is rejected with 409 even for cached/new asks.
    let mut r_hi = f
        .http
        .get(format!(
            "{}/v1/sources/tidal/stream/31?pmp=p1&pms=5&token={}",
            f.base,
            f.phone.key()
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(r_hi.status(), 200);
    while r_hi.chunk().await.unwrap().is_some() {}
    // Song 31 is now cached on disk; an older sequence for cached song 31 is still refused (409).
    let r_old = f
        .http
        .get(format!(
            "{}/v1/sources/tidal/stream/31?pmp=p1&pms=4&token={}",
            f.base,
            f.phone.key()
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(r_old.status(), 409);

    // Start slow song 33 while actively reading its stream, then click cached song 31: 33 must stop
    // promptly via prepare() even though 31 hits cache and 33 still has a reader.
    let (h33, base33, key33) = (f.http.clone(), f.base.clone(), f.phone.key().to_string());
    let task33 = tokio::spawn(async move {
        let mut r = h33
            .get(format!(
                "{base33}/v1/sources/tidal/stream/33?pmp=p1&pms=6&token={key33}"
            ))
            .send()
            .await
            .unwrap();
        while matches!(r.chunk().await, Ok(Some(_))) {}
    });
    for _ in 0..80 {
        if mock.now_downloading.load(Ordering::SeqCst) > 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert!(
        mock.now_downloading.load(Ordering::SeqCst) > 0,
        "song 33 should have started downloading before cached click"
    );
    let r31_cached = f
        .http
        .get(format!(
            "{}/v1/sources/tidal/stream/31?pmp=p1&pms=7&token={}",
            f.base,
            f.phone.key()
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(r31_cached.status(), 200);
    assert_eq!(r31_cached.bytes().await.unwrap().len(), full_len);
    tokio::time::timeout(std::time::Duration::from_secs(3), task33)
        .await
        .expect("song 33's answer ended")
        .unwrap();
    let b33 = bytes_of(&mock, "33").await;
    assert!(
        b33 < full_len / 2,
        "cached choice 31 should end 33's download ({b33} of {full_len})"
    );

    // A -> B -> A while A was not yet cached: second click on A (34 -> 35 -> 34) starts cleanly.
    let (h1, b1, k1) = (f.http.clone(), f.base.clone(), f.phone.key().to_string());
    let t_a1 = tokio::spawn(async move {
        let mut r = h1
            .get(format!("{b1}/v1/sources/tidal/stream/34?pmp=p2&pms=1&token={k1}"))
            .send()
            .await
            .unwrap();
        while matches!(r.chunk().await, Ok(Some(_))) {}
    });
    for _ in 0..40 {
        if mock.asked_v1.lock().unwrap().iter().any(|id| id == "34") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    let (h2, b2, k2) = (f.http.clone(), f.base.clone(), f.phone.key().to_string());
    let t_b = tokio::spawn(async move {
        h2.get(format!("{b2}/v1/sources/tidal/stream/35?pmp=p2&pms=2&token={k2}"))
            .send()
            .await
    });
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    let mut r_a2 = f
        .http
        .get(format!(
            "{}/v1/sources/tidal/stream/34?pmp=p2&pms=3&token={}",
            f.base,
            f.phone.key()
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(r_a2.status(), 200);
    let mut got = 0usize;
    while let Some(c) = r_a2.chunk().await.unwrap() {
        got += c.len();
    }
    assert_eq!(got, full_len, "re-clicked song 34 must download completely");
    let _ = tokio::time::timeout(std::time::Duration::from_secs(3), t_a1).await;
    let _ = tokio::time::timeout(std::time::Duration::from_secs(3), t_b).await;
    assert_eq!(mock.peak_downloads.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn phone_mode_bookmarks_describe_tidal_and_qobuz() {
    let _qobuz_lock = pm_sources::qobuz::API_TEST_LOCK.lock().await;
    let qobuz_mock = Router::new()
        .route(
            "/track/get",
            get(
                |req: axum::extract::Query<std::collections::HashMap<String, String>>| async move {
                    if req.get("track_id").is_some_and(|id| id == "401") {
                        return (StatusCode::UNAUTHORIZED, Json(json!({})));
                    }
                    (StatusCode::OK, Json(json!({
                        "id": 404,
                        "title": "Qobuz Song",
                        "performer": {"name": "Qobuz Artist"},
                        "album": {"id": "qa1", "title": "Qobuz Album", "image": {"large": "https://img.qobuz/track.jpg"}}
                    })))
                },
            ),
        )
        .route(
            "/album/get",
            get(|| async {
                Json(json!({
                    "id": "qa1",
                    "title": "Qobuz Album",
                    "artist": {"name": "Qobuz Artist"},
                    "image": {"large": "https://img.qobuz/album.jpg"}
                }))
            }),
        )
        .route(
            "/artist/get",
            get(|| async {
                Json(json!({
                    "id": 505,
                    "name": "Qobuz Artist",
                    "image": {"large": "https://img.qobuz/artist.jpg"}
                }))
            }),
        );
    let ql = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let qbase = format!("http://{}", ql.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(ql, qobuz_mock).await.unwrap() });
    pm_sources::qobuz::set_api_base(&qbase);

    let f = Fixture::new().await;
    // Sign in to Qobuz on this phone too
    let q_app = pm_sources::qobuz::App {
        id: "app1".into(),
        secret: "sec1".into(),
        private_key: None,
        from: "test".into(),
        bundle_url: None,
    };
    let q_st = pm_sources::qobuz::ModeState {
        enabled: true,
        quality: "cd".into(),
        session: Some(pm_sources::qobuz::Session {
            token: "qtok".into(),
            user_id: Some("99".into()),
            ..Default::default()
        }),
        health: None,
    };
    f.phone
        .store()
        .put(
            pm_sources::qobuz::APP_KEY,
            Some(&serde_json::to_string(&q_app).unwrap()),
        )
        .unwrap();
    f.phone
        .store()
        .put(
            pm_sources::qobuz::STATE_KEY,
            Some(&serde_json::to_string(&q_st).unwrap()),
        )
        .unwrap();

    let uris = vec![
        "https://tidal.com/track/2".to_string(),
        "https://tidal.com/album/1".to_string(),
        "https://tidal.com/artist/9".to_string(),
        "https://open.qobuz.com/track/404".to_string(),
        "https://open.qobuz.com/album/qa1".to_string(),
        "https://open.qobuz.com/artist/505".to_string(),
    ];
    for uri in &uris {
        let r = f
            .http
            .put(format!("{}/v1/favourites", f.base))
            .bearer_auth(f.phone.key())
            .json(&json!({ "uri": uri }))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
    }

    let r = f
        .http
        .post(format!("{}/v1/discover/describe", f.base))
        .bearer_auth(f.phone.key())
        .json(&json!({ "uris": uris }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        r.status(),
        200,
        "phone mode /discover/describe should answer 200, got {}",
        r.status()
    );
    let rows: Vec<Value> = r.json().await.unwrap();
    assert_eq!(rows.len(), 6);
    assert_eq!(rows[0]["title"], "Fixture Song");
    assert_eq!(rows[0]["artist"], "Fixture Band");
    assert!(rows[0]["image"].as_str().unwrap().starts_with("https://"));
    assert_eq!(rows[0]["playable"], "tidal:track:2");
    assert_eq!(rows[1]["title"], "Fixture Album");
    assert_eq!(rows[1]["kind"], "album");
    assert_eq!(rows[2]["title"], "Fixture Band");
    assert_eq!(rows[2]["kind"], "artist");
    assert!(rows[2]["image"].as_str().unwrap().starts_with("https://"));
    assert_eq!(rows[3]["title"], "Qobuz Song");
    assert_eq!(rows[3]["artist"], "Qobuz Artist");
    assert_eq!(rows[3]["playable"], "qobuz:track:404");
    assert_eq!(rows[4]["title"], "Qobuz Album");
    assert_eq!(rows[5]["title"], "Qobuz Artist");
    assert_eq!(rows[5]["kind"], "artist");

    // Qobuz refuses a name: the row says so, and nobody is signed out (the page asks for names by itself)
    let r = f
        .http
        .post(format!("{}/v1/discover/describe", f.base))
        .bearer_auth(f.phone.key())
        .json(&json!({ "uris": ["https://open.qobuz.com/track/401"] }))
        .send()
        .await
        .unwrap();
    let rows: Vec<Value> = r.json().await.unwrap();
    assert!(rows[0]["title"].is_null(), "{rows:?}");
    assert_eq!(rows[0]["error"], pm_sources::qobuz::SESSION_ENDED, "{rows:?}");
    let (_, st) = f.json("/v1/sources/qobuz/unofficial").await;
    assert_eq!(
        (&st["signed_in"], &st["enabled"]),
        (&json!(true), &json!(true)),
        "{st}"
    );
}

#[tokio::test]
async fn phone_mode_bookmark_names_cache_reopen_offline_corrupt_and_app_hint() {
    let f = Fixture::new().await;
    let url = "https://tidal.com/track/2";

    // Bookmark via app with shown metadata hint (works immediately offline/cached without a service hit)
    let hint_url = "https://tidal.com/track/999001";
    let r = f
        .http
        .put(format!("{}/v1/favourites", f.base))
        .bearer_auth(f.phone.key())
        .json(&json!({
            "uri": hint_url,
            "title": "Shown In App",
            "artist": "Shown Artist",
            "image": "https://img.example/cover.jpg",
            "kind": "track",
            "site": "TIDAL"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);

    // One of a service this phone can't read keeps its name, but is no song with a page here
    let spotify = "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC";
    let r = f
        .http
        .put(format!("{}/v1/favourites", f.base))
        .bearer_auth(f.phone.key())
        .json(&json!({ "uri": spotify, "title": "From Spotify", "kind": "track", "site": "Spotify" }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);

    // Fetch live name for track/2, populating bookmark-names.json
    let r = f
        .http
        .put(format!("{}/v1/favourites", f.base))
        .bearer_auth(f.phone.key())
        .json(&json!({ "uri": url }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);

    let r = f
        .http
        .post(format!("{}/v1/discover/describe", f.base))
        .bearer_auth(f.phone.key())
        .json(&json!({ "uris": [url, hint_url, spotify] }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    let rows: Vec<Value> = r.json().await.unwrap();
    assert_eq!(rows[0]["title"], "Fixture Song");
    assert_eq!(rows[1]["title"], "Shown In App");
    assert_eq!(rows[1]["artist"], "Shown Artist");
    assert_eq!(rows[1]["kind"], "track");
    assert_eq!(rows[2]["title"], "From Spotify");
    assert_eq!(rows[2]["kind"], "other", "{}", rows[2]);

    let saved_dir = tempfile::tempdir().unwrap();
    let dir = saved_dir.path().to_path_buf();
    assert!(f._dir.path().join("bookmark-names.json").exists());
    for entry in std::fs::read_dir(f._dir.path()).unwrap() {
        let entry = entry.unwrap();
        if entry.file_type().unwrap().is_file() {
            std::fs::copy(entry.path(), dir.join(entry.file_name())).unwrap();
        }
    }
    drop(f);

    // Reopen same data dir offline (unreachable TIDAL endpoint) -> cached names still return cleanly
    let offline_phone = Phone::open(Config {
        dir: dir.clone(),
        cache: dir.join("streams"),
        version: "0.0.0-test".into(),
        pubky: Some("o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo".into()),
        tidal: TidalConf {
            auth_base: "http://127.0.0.1:1".into(),
            login_base: "http://127.0.0.1:1".into(),
            v1_base: "http://127.0.0.1:1/v1".into(),
            browser: None,
            device: None,
        },
    })
    .unwrap();
    let (addr, _task) = phone::serve(offline_phone.clone()).await.unwrap();
    let base = format!("http://127.0.0.1:{}", addr.port());
    let http = reqwest::Client::new();
    let r = http
        .post(format!("{base}/v1/discover/describe"))
        .bearer_auth(offline_phone.key())
        .json(&json!({ "uris": [url, hint_url, "https://tidal.com/track/999002"], "cached_only": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    let rows: Vec<Value> = r.json().await.unwrap();
    assert_eq!(rows[0]["title"], "Fixture Song");
    assert_eq!(rows[1]["title"], "Shown In App");
    assert!(rows[2]["title"].is_null());

    // Corrupt bookmark-names.json -> phone still opens cleanly and loses no bookmarks
    drop(offline_phone);
    std::fs::write(dir.join("bookmark-names.json"), b"{not valid json").unwrap();
    let recovered = Phone::open(Config {
        dir: dir.clone(),
        cache: dir.join("streams"),
        version: "0.0.0-test".into(),
        pubky: Some("o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo".into()),
        tidal: TidalConf {
            auth_base: "http://127.0.0.1:1".into(),
            login_base: "http://127.0.0.1:1".into(),
            v1_base: "http://127.0.0.1:1/v1".into(),
            browser: None,
            device: None,
        },
    })
    .unwrap();
    let (addr2, _task2) = phone::serve(recovered.clone()).await.unwrap();
    let r = http
        .get(format!("http://127.0.0.1:{}/v1/favourites", addr2.port()))
        .bearer_auth(recovered.key())
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    let fav: Value = r.json().await.unwrap();
    assert_eq!(fav["other"].as_array().unwrap().len(), 3);
}

#[tokio::test]
async fn phone_mode_bookmark_names_concurrency_429_404_and_privacy() {
    let _qobuz_lock = pm_sources::qobuz::API_TEST_LOCK.lock().await;
    let qobuz_seen: Arc<std::sync::Mutex<Vec<String>>> = Default::default();
    let qobuz_seen_c = qobuz_seen.clone();
    let qobuz_mock = Router::new().route(
        "/track/get",
        get(move |req: axum::extract::Query<std::collections::HashMap<String, String>>| {
            let qobuz_seen_c = qobuz_seen_c.clone();
            async move {
                let id = req.get("track_id").cloned().unwrap_or_default();
                qobuz_seen_c.lock().unwrap().push(id.clone());
                Json(json!({
                    "id": 9001,
                    "title": format!("Qobuz {id}"),
                    "performer": {"name": "Q Band"},
                    "album": {"id": "qa9", "title": "Q Album", "image": {"large": "https://img.qobuz/q.jpg"}}
                }))
            }
        }),
    );
    let ql = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let qbase = format!("http://{}", ql.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(ql, qobuz_mock).await.unwrap() });
    pm_sources::qobuz::set_api_base(&qbase);

    #[derive(Default)]
    struct CountingTidal {
        active: AtomicUsize,
        peak: AtomicUsize,
        calls: AtomicUsize,
        seen: std::sync::Mutex<Vec<String>>,
    }
    let state = Arc::new(CountingTidal::default());
    let app = Router::new()
        .route(
            "/v1/tracks/{id}",
            get(
                |State(s): State<Arc<CountingTidal>>, Path(id): Path<String>| async move {
                    s.calls.fetch_add(1, Ordering::SeqCst);
                    s.seen.lock().unwrap().push(id.clone());
                    let cur = s.active.fetch_add(1, Ordering::SeqCst) + 1;
                    s.peak.fetch_max(cur, Ordering::SeqCst);
                    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                    s.active.fetch_sub(1, Ordering::SeqCst);
                    if id == "404" {
                        return (StatusCode::NOT_FOUND, Json(json!({"userMessage": "missing"})))
                            .into_response();
                    }
                    if id == "429" {
                        return (
                            StatusCode::TOO_MANY_REQUESTS,
                            Json(json!({"userMessage": "slow down"})),
                        )
                            .into_response();
                    }
                    Json(json!({
                        "id": id.parse::<u64>().unwrap_or(1),
                        "title": format!("Track {id}"),
                        "artists": [{"id": 9, "name": "T Band"}],
                        "album": {"id": 1, "title": "A", "cover": "ab12-cd34"}
                    }))
                    .into_response()
                },
            ),
        )
        .with_state(state.clone());
    let tl = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let tbase = format!("http://{}", tl.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(tl, app).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let phone = Phone::open(Config {
        dir: dir.path().to_path_buf(),
        cache: dir.path().join("streams"),
        version: "0.0.0-test".into(),
        pubky: None,
        tidal: TidalConf {
            auth_base: tbase.clone(),
            login_base: tbase.clone(),
            v1_base: format!("{tbase}/v1"),
            browser: None,
            device: None,
        },
    })
    .unwrap();
    // 1. Signed out on TIDAL: error says sign in, not cached, never calls TIDAL
    let (addr, _task) = phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://127.0.0.1:{}", addr.port());
    let http = reqwest::Client::new();
    let r = http
        .post(format!("{base}/v1/discover/describe"))
        .bearer_auth(phone.key())
        .json(&json!({ "uris": ["https://tidal.com/track/100"] }))
        .send()
        .await
        .unwrap();
    let rows: Vec<Value> = r.json().await.unwrap();
    assert!(rows[0]["title"].is_null());
    assert!(rows[0]["error"].as_str().unwrap().contains("Sign in to TIDAL"));
    assert_eq!(state.calls.load(Ordering::SeqCst), 0);

    // Sign in to TIDAL and Qobuz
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
    phone
        .store()
        .put(
            pm_sources::tidal::full::STATE_KEY,
            Some(&serde_json::to_string(&st).unwrap()),
        )
        .unwrap();
    phone
        .store()
        .put(
            pm_sources::qobuz::APP_KEY,
            Some(
                &serde_json::to_string(&pm_sources::qobuz::App {
                    id: "app1".into(),
                    secret: "sec1".into(),
                    private_key: None,
                    from: "test".into(),
                    bundle_url: None,
                })
                .unwrap(),
            ),
        )
        .unwrap();
    phone
        .store()
        .put(
            pm_sources::qobuz::STATE_KEY,
            Some(
                &serde_json::to_string(&pm_sources::qobuz::ModeState {
                    enabled: true,
                    quality: "cd".into(),
                    session: Some(pm_sources::qobuz::Session {
                        token: "qtok".into(),
                        user_id: Some("99".into()),
                        ..Default::default()
                    }),
                    health: None,
                })
                .unwrap(),
            ),
        )
        .unwrap();

    // 2. Peak concurrency <= 4 across 12 TIDAL URLs + 404 gone + isolation from Qobuz
    let mut uris: Vec<String> = (1..=12).map(|i| format!("https://tidal.com/track/{i}")).collect();
    uris.push("https://tidal.com/track/404".into());
    uris.push("https://open.qobuz.com/track/9001".into());
    let r = http
        .post(format!("{base}/v1/discover/describe"))
        .bearer_auth(phone.key())
        .json(&json!({ "uris": uris }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    let rows: Vec<Value> = r.json().await.unwrap();
    assert!(
        state.peak.load(Ordering::SeqCst) <= 4,
        "peak concurrency {} exceeded 4",
        state.peak.load(Ordering::SeqCst)
    );
    assert_eq!(rows[0]["title"], "Track 1");
    assert_eq!(rows[12]["gone"], true);
    assert!(rows[12]["error"].as_str().unwrap().contains("No longer on TIDAL"));
    assert_eq!(rows[13]["title"], "Qobuz 9001");
    assert!(
        !state.seen.lock().unwrap().iter().any(|x| x == "9001"),
        "TIDAL must never see Qobuz ids"
    );
    assert_eq!(
        qobuz_seen.lock().unwrap().as_slice(),
        &["9001".to_string()],
        "Qobuz must only see Qobuz ids"
    );

    // 3. 429 stops remaining un-cached TIDAL calls while still resolving Qobuz
    state.calls.store(0, Ordering::SeqCst);
    let mut rl_uris = vec!["https://tidal.com/track/429".to_string()];
    rl_uris.extend((200..220).map(|i| format!("https://tidal.com/track/{i}")));
    let r = http
        .post(format!("{base}/v1/discover/describe"))
        .bearer_auth(phone.key())
        .json(&json!({ "uris": rl_uris }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    let rows: Vec<Value> = r.json().await.unwrap();
    assert!(
        rows.iter().any(|row| row["rate_limited"] == true),
        "expected rate_limited flag on 429"
    );
    assert!(
        state.calls.load(Ordering::SeqCst) < 10,
        "429 must stop remaining batch calls quickly, got {}",
        state.calls.load(Ordering::SeqCst)
    );
}

/// Insert a FLAC VORBIS_COMMENT block into a valid FLAC fixture so `pm-library` reads embedded tags.
fn flac_with_comments(base_flac: &[u8], comments: &[(&str, &str)]) -> Vec<u8> {
    assert_eq!(&base_flac[..4], b"fLaC");
    let mut pos = 4usize;
    let mut last_hdr_pos;
    loop {
        last_hdr_pos = pos;
        let hdr = base_flac[pos];
        let is_last = (hdr & 0x80) != 0;
        let len =
            u32::from_be_bytes([0, base_flac[pos + 1], base_flac[pos + 2], base_flac[pos + 3]]) as usize;
        pos += 4 + len;
        if is_last {
            break;
        }
    }
    let mut vc = Vec::new();
    let vendor = b"odeion-test";
    vc.extend_from_slice(&(vendor.len() as u32).to_le_bytes());
    vc.extend_from_slice(vendor);
    vc.extend_from_slice(&(comments.len() as u32).to_le_bytes());
    for (k, v) in comments {
        let entry = format!("{k}={v}");
        vc.extend_from_slice(&(entry.len() as u32).to_le_bytes());
        vc.extend_from_slice(entry.as_bytes());
    }
    let mut out = Vec::with_capacity(base_flac.len() + vc.len() + 4);
    out.extend_from_slice(&base_flac[..pos]);
    out[last_hdr_pos] &= 0x7f;
    let vc_len = vc.len() as u32;
    out.push(0x80 | 4); // last block, type 4 = VORBIS_COMMENT
    out.extend_from_slice(&vc_len.to_be_bytes()[1..4]);
    out.extend_from_slice(&vc);
    out.extend_from_slice(&base_flac[pos..]);
    out
}

#[tokio::test]
async fn phone_mode_serves_lyrics_from_local_files_and_lrclib_with_offline_cache() {
    let f = Fixture::new().await;

    // 1. /v1/info advertises the lyrics capability.
    let (st, info) = f.json("/v1/info").await;
    assert_eq!(st, 200);
    let caps = info["capabilities"].as_array().unwrap();
    assert!(caps.iter().any(|c| c == "lyrics"), "capabilities: {caps:?}");

    // 2. Stand-in LRCLIB server.
    #[derive(Default)]
    struct LrclibMock {
        gets: AtomicUsize,
        searches: AtomicUsize,
        uas: std::sync::Mutex<Vec<String>>,
        flaky_once: std::sync::atomic::AtomicBool,
    }
    let mock = Arc::new(LrclibMock {
        flaky_once: std::sync::atomic::AtomicBool::new(true),
        ..Default::default()
    });
    let app =
        Router::new()
            .route(
                "/api/get",
                get(
                    |State(m): State<Arc<LrclibMock>>,
                     headers: HeaderMap,
                     axum::extract::Query(q): axum::extract::Query<
                        std::collections::HashMap<String, String>,
                    >| async move {
                        m.gets.fetch_add(1, Ordering::SeqCst);
                        if let Some(ua) = headers.get(header::USER_AGENT).and_then(|v| v.to_str().ok()) {
                            m.uas.lock().unwrap().push(ua.to_string());
                        }
                        let title = q.get("track_name").map(String::as_str).unwrap_or("");
                        if title == "Flaky" && m.flaky_once.swap(false, Ordering::SeqCst) {
                            return (StatusCode::BAD_GATEWAY, Json(json!({"error": "upstream down"})))
                                .into_response();
                        }
                        match title {
                            "Blinding Lights" if !q.contains_key("album_name") => Json(json!({
                                "trackName": "Blinding Lights",
                                "artistName": "The Weeknd",
                                "duration": 200,
                                "instrumental": false,
                                "syncedLyrics": "[00:01.00]I said ooh",
                                "plainLyrics": "I said ooh"
                            }))
                            .into_response(),
                            "Trip to Ireland" => Json(json!({
                                "trackName": "Trip to Ireland",
                                "artistName": "Dr. Peacock",
                                "duration": 220,
                                "instrumental": true,
                                "plainLyrics": "",
                                "syncedLyrics": ""
                            }))
                            .into_response(),
                            "Flaky" => Json(json!({
                                "trackName": "Flaky",
                                "artistName": "Artist",
                                "duration": 180,
                                "plainLyrics": "Recovered"
                            }))
                            .into_response(),
                            "Local No Lyrics" => Json(json!({
                                "trackName": "Local No Lyrics",
                                "artistName": "Artist",
                                "duration": 5,
                                "plainLyrics": "Fallback words"
                            }))
                            .into_response(),
                            _ => (StatusCode::NOT_FOUND, Json(json!({"statusCode": 404}))).into_response(),
                        }
                    },
                ),
            )
            .route(
                "/api/search",
                get(|State(m): State<Arc<LrclibMock>>| async move {
                    m.searches.fetch_add(1, Ordering::SeqCst);
                    Json(json!([]))
                }),
            )
            .with_state(mock.clone());
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let laddr = l.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    f.phone.set_lrclib_base(&format!("http://{laddr}"));

    // 3. Stepped lookup (album dropped) + User-Agent check (app name, no pubky/personal contact).
    let (st, v) = f
        .json("/v1/lyrics?title=Blinding%20Lights&artist=The%20Weeknd&album=Wrong%20Album&duration_ms=200000")
        .await;
    assert_eq!(st, 200, "{v}");
    assert_eq!(v["source"], "lrclib");
    assert_eq!(v["synced"], true);
    assert_eq!(v["lines"][0]["text"], "I said ooh");
    let uas = mock.uas.lock().unwrap().clone();
    assert!(!uas.is_empty());
    for ua in &uas {
        assert!(ua.starts_with("Odeion/"), "unexpected UA: {ua}");
        assert!(!ua.contains("o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo"));
        assert!(!ua.contains('@'));
    }

    // 4. Instrumental returns 404 with instrumental: true.
    let (st, v) = f
        .json("/v1/lyrics?title=Trip%20to%20Ireland&artist=Dr.%20Peacock&duration_ms=220000")
        .await;
    assert_eq!(st, 404, "{v}");
    assert_eq!(v["instrumental"], true);

    // 5. Upstream 502 error returns 502 and is NOT cached as "none"; retry succeeds.
    let (st, _) = f
        .json("/v1/lyrics?title=Flaky&artist=Artist&duration_ms=180000")
        .await;
    assert_eq!(st, 502);
    let (st, v) = f
        .json("/v1/lyrics?title=Flaky&artist=Artist&duration_ms=180000")
        .await;
    assert_eq!(st, 200, "{v}");
    assert_eq!(v["text"], "Recovered");

    // 6. Cached found lyrics still show with NO network.
    f.phone.set_lrclib_base("http://127.0.0.1:1");
    let (st, v) = f
        .json("/v1/lyrics?title=Blinding%20Lights&artist=The%20Weeknd&album=Wrong%20Album&duration_ms=200000")
        .await;
    assert_eq!(st, 200, "{v}");
    assert_eq!(v["lines"][0]["text"], "I said ooh");

    // 7. Phone songs: sidecar .lrc first, then embedded tags, then LRCLIB fallback.
    let base_flac = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-audio/tests/fixtures/60_mono_audio.flac"
    ))
    .unwrap();

    // Embedded tag song
    let tagged_bytes = flac_with_comments(
        &base_flac,
        &[
            ("TITLE", "Tagged Song"),
            ("ARTIST", "Tag Artist"),
            ("LYRICS", "[00:02.00]From embedded tag"),
        ],
    );
    let p_tag = f._dir.path().join("tag.part");
    std::fs::write(&p_tag, tagged_bytes).unwrap();
    let tag_song = f.phone.songs().store(&p_tag, "tag.flac").unwrap();
    let (st, v) = f
        .json(&format!("/v1/library/tracks/{}/lyrics", tag_song.id))
        .await;
    assert_eq!(st, 200, "{v}");
    assert_eq!(v["source"], "tag");
    assert_eq!(v["synced"], true);
    assert_eq!(v["lines"][0]["text"], "From embedded tag");

    // Sidecar .lrc beats embedded tag
    let lrc_path = f.phone.songs().path_of(&tag_song).with_extension("lrc");
    std::fs::write(&lrc_path, "[00:01.00]From sidecar file").unwrap();
    let (st, v) = f
        .json(&format!("/v1/library/tracks/{}/lyrics", tag_song.id))
        .await;
    assert_eq!(st, 200, "{v}");
    assert_eq!(v["source"], "lrc");
    assert_eq!(v["lines"][0]["text"], "From sidecar file");

    // Song without local lyrics falls back to LRCLIB (cached offline too!)
    f.phone.set_lrclib_base(&format!("http://{laddr}"));
    let plain_bytes = flac_with_comments(&base_flac, &[("TITLE", "Local No Lyrics"), ("ARTIST", "Artist")]);
    let p_plain = f._dir.path().join("plain.part");
    std::fs::write(&p_plain, plain_bytes).unwrap();
    let plain_song = f.phone.songs().store(&p_plain, "plain.flac").unwrap();
    let (st, v) = f
        .json(&format!("/v1/library/tracks/{}/lyrics", plain_song.id))
        .await;
    assert_eq!(st, 200, "{v}");
    assert_eq!(v["source"], "lrclib");
    assert_eq!(v["text"], "Fallback words");
    f.phone.set_lrclib_base("http://127.0.0.1:1");
    let (st, v) = f
        .json(&format!("/v1/library/tracks/{}/lyrics", plain_song.id))
        .await;
    assert_eq!(st, 200, "{v}");
    assert_eq!(v["text"], "Fallback words");
}

#[tokio::test]
async fn phone_mode_bookmark_names_tidal_403_5xx_short_uri_and_hint_site() {
    #[derive(Default)]
    struct TidalMock {
        calls: AtomicUsize,
    }
    let state = Arc::new(TidalMock::default());
    let app = Router::new()
        .route(
            "/v1/tracks/{id}",
            get(
                |State(s): State<Arc<TidalMock>>, Path(id): Path<String>| async move {
                    s.calls.fetch_add(1, Ordering::SeqCst);
                    if id == "401" {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({"userMessage": "token expired"})),
                        )
                            .into_response();
                    }
                    if id == "403" {
                        return (
                            StatusCode::FORBIDDEN,
                            Json(json!({"userMessage": "not available in region"})),
                        )
                            .into_response();
                    }
                    if id == "500" {
                        return (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            Json(json!({"userMessage": "server error"})),
                        )
                            .into_response();
                    }
                    Json(json!({
                        "id": id.parse::<u64>().unwrap_or(1),
                        "title": format!("Track {id}"),
                        "artists": [{"id": 9, "name": "T Band"}],
                        "album": {"id": 1, "title": "A", "cover": "ab12-cd34"}
                    }))
                    .into_response()
                },
            ),
        )
        .with_state(state.clone());
    let tl = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let tbase = format!("http://{}", tl.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(tl, app).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let phone = Phone::open(Config {
        dir: dir.path().to_path_buf(),
        cache: dir.path().join("streams"),
        version: "0.0.0-test".into(),
        pubky: None,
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
    phone
        .store()
        .put(
            pm_sources::tidal::full::STATE_KEY,
            Some(&serde_json::to_string(&st).unwrap()),
        )
        .unwrap();
    let (addr, _task) = phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://127.0.0.1:{}", addr.port());
    let http = reqwest::Client::new();

    // 1. One 403 or 5xx does not abort the rest of the TIDAL batch.
    let mut uris = vec![
        "https://tidal.com/track/403".to_string(),
        "https://tidal.com/track/500".to_string(),
    ];
    uris.extend((1001..=1010).map(|i| format!("https://tidal.com/track/{i}")));
    let r = http
        .post(format!("{base}/v1/discover/describe"))
        .bearer_auth(phone.key())
        .json(&json!({ "uris": uris }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    let rows: Vec<Value> = r.json().await.unwrap();
    assert!(rows[0]["title"].is_null() && rows[0]["error"] == "Unavailable on TIDAL");
    assert!(rows[1]["title"].is_null() && rows[1]["error"] == "TIDAL isn't answering right now");
    for i in 0..10 {
        assert_eq!(
            rows[2 + i]["title"],
            format!("Track {}", 1001 + i),
            "403/500 must not skip track {}",
            1001 + i
        );
    }

    // 2. Short URI (`tidal:track:1001` cached, `tidal:track:999003` uncached, `tidal:track:1002` live) resolves `kind`, `site`, `page`, `plays_from`.
    let r = http
        .post(format!("{base}/v1/discover/describe"))
        .bearer_auth(phone.key())
        .json(&json!({ "uris": ["tidal:track:1001", "tidal:track:999003"], "cached_only": true }))
        .send()
        .await
        .unwrap();
    let short_rows: Vec<Value> = r.json().await.unwrap();
    assert_eq!(short_rows[0]["title"], "Track 1001");
    assert_eq!(short_rows[0]["page"], "https://tidal.com/track/1001");
    assert_eq!(short_rows[0]["plays_from"]["service"], "tidal");
    assert_eq!(short_rows[0]["plays_from"]["url"], "https://tidal.com/track/1001");
    assert_eq!(short_rows[1]["kind"], "track");
    assert_eq!(short_rows[1]["site"], "TIDAL");
    assert_eq!(short_rows[1]["page"], "https://tidal.com/track/999003");
    assert_eq!(short_rows[1]["plays_from"]["service"], "tidal");
    assert_eq!(
        short_rows[1]["plays_from"]["url"],
        "https://tidal.com/track/999003"
    );

    let r = http
        .post(format!("{base}/v1/discover/describe"))
        .bearer_auth(phone.key())
        .json(&json!({ "uris": ["tidal:track:1002"] }))
        .send()
        .await
        .unwrap();
    let live_short: Vec<Value> = r.json().await.unwrap();
    assert_eq!(live_short[0]["title"], "Track 1002");
    assert_eq!(live_short[0]["page"], "https://tidal.com/track/1002");
    assert_eq!(live_short[0]["plays_from"]["url"], "https://tidal.com/track/1002");

    // 3. 401 (expired sign-in) still stops the remaining chunks in the batch.
    state.calls.store(0, Ordering::SeqCst);
    let mut unauth_uris = vec!["https://tidal.com/track/401".to_string()];
    unauth_uris.extend((2001..=2012).map(|i| format!("https://tidal.com/track/{i}")));
    let r = http
        .post(format!("{base}/v1/discover/describe"))
        .bearer_auth(phone.key())
        .json(&json!({ "uris": unauth_uris }))
        .send()
        .await
        .unwrap();
    let unauth_rows: Vec<Value> = r.json().await.unwrap();
    assert!(unauth_rows[4..].iter().all(|row| row["title"].is_null()));
    assert!(state.calls.load(Ordering::SeqCst) < 10);

    // 4. Kept service name normalizes "musicbrainz" and strips "This phone".
    let mb1 = "https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111111";
    let mb2 = "https://musicbrainz.org/recording/22222222-2222-4222-8222-222222222222";
    let web3 = "https://artist.bandcamp.com/track/song";
    for (uri, title, site) in [
        (mb1, "MB Song", "musicbrainz"),
        (mb2, "Phone MB Song", "This phone"),
        (web3, "Web Song", "This phone"),
    ] {
        let r = http
            .put(format!("{base}/v1/favourites"))
            .bearer_auth(phone.key())
            .json(&json!({ "uri": uri, "title": title, "site": site }))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
    }
    let r = http
        .post(format!("{base}/v1/discover/describe"))
        .bearer_auth(phone.key())
        .json(&json!({ "uris": [mb1, mb2, web3], "cached_only": true }))
        .send()
        .await
        .unwrap();
    let hint_rows: Vec<Value> = r.json().await.unwrap();
    assert_eq!(hint_rows[0]["site"], "MusicBrainz");
    assert_eq!(hint_rows[1]["site"], "MusicBrainz");
    assert_eq!(hint_rows[2]["site"], "Bandcamp");

    // 5. A local song on the phone with a MusicBrainz canonical URL resolves as library playable.
    const LOCAL_MBID: &str = "33333333-3333-4333-8333-333333333333";
    let bytes = tagged_flac(&[
        "TITLE=Local MB Song",
        &format!("MUSICBRAINZ_TRACKID={LOCAL_MBID}"),
    ]);
    let up: Value = http
        .post(format!("{base}/v1/library/uploads"))
        .bearer_auth(phone.key())
        .json(&json!({ "name": "local-mb.flac", "size": bytes.len() }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let up_id = up["id"].as_str().unwrap();
    let done: Value = http
        .put(format!("{base}/v1/library/uploads/{up_id}?offset=0"))
        .bearer_auth(phone.key())
        .body(bytes)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(done["state"], "stored", "{done}");
    let local_mb_uri = format!("https://musicbrainz.org/recording/{LOCAL_MBID}");
    let r = http
        .post(format!("{base}/v1/discover/describe"))
        .bearer_auth(phone.key())
        .json(&json!({ "uris": [local_mb_uri], "cached_only": true }))
        .send()
        .await
        .unwrap();
    let local_rows: Vec<Value> = r.json().await.unwrap();
    assert_eq!(local_rows[0]["title"], "Local MB Song");
    assert_eq!(local_rows[0]["kind"], "track");
    assert_eq!(local_rows[0]["plays_from"]["service"], "library");
}

#[tokio::test]
async fn shared_resolve_accepts_all_pubky_link_formats() {
    let dir = tempfile::tempdir().unwrap();
    let phone = Phone::open(Config {
        dir: dir.path().to_path_buf(),
        cache: dir.path().join("streams"),
        version: "test".into(),
        pubky: None,
        tidal: Default::default(),
    })
    .unwrap();
    let (addr, srv) = phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://{addr}");
    let http = reqwest::Client::new();
    let key = "o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy";
    for (raw, want_id) in [
        (format!("https://pubky.app/profile/{key}"), None),
        (format!("https://www.pubky.app/profile/{key}/"), None),
        (format!("pk:{key}"), None),
        (
            format!("PUBKY://{key}/pub/social/v1/posts/0035WKVKQDHSM"),
            Some("0035WKVKQDHSM"),
        ),
        (
            format!("pk:{key}/pub/social/v1/posts/0035WKVKQDHSM"),
            Some("0035WKVKQDHSM"),
        ),
        (
            format!("https://pubky.app/post/{key}/0035WKVKQDHSM"),
            Some("0035WKVKQDHSM"),
        ),
    ] {
        let r = http
            .get(format!("{base}/v1/shared/resolve"))
            .bearer_auth(phone.key())
            .query(&[("link", raw.as_str())])
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200, "failed for {raw}");
        let body: Value = r.json().await.unwrap();
        assert_eq!(body["user"], key);
        assert_eq!(body["id"].as_str(), want_id);
    }
    srv.abort();
}

#[tokio::test]
async fn phone_mode_describe_normalizes_local_isrc_page_and_canonical_lookup() {
    let f = Fixture::new().await;
    let upload = |name: &'static str, bytes: Vec<u8>| {
        let f = &f;
        async move {
            let up: Value = f
                .http
                .post(format!("{}/v1/library/uploads", f.base))
                .bearer_auth(f.phone.key())
                .json(&json!({ "name": name, "size": bytes.len() }))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let id = up["id"].as_str().unwrap().to_string();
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

    const MBID: &str = "33333333-3333-4333-8333-333333333333";
    upload(
        "local-isrc.flac",
        tagged_flac(&["TITLE=Local ISRC Song", "ISRC=USRC17607839"]),
    )
    .await;
    upload(
        "local-mb.flac",
        tagged_flac(&["TITLE=Local MB Song", &format!("MUSICBRAINZ_TRACKID={MBID}")]),
    )
    .await;

    let raw_isrc = "https://musicbrainz.org/isrc/US-RC1-76-07839";
    let raw_mb = format!("http://www.musicbrainz.org/recording/{MBID}");
    let r = f
        .http
        .post(format!("{}/v1/discover/describe", f.base))
        .bearer_auth(f.phone.key())
        .json(&json!({
            "uris": [raw_isrc, raw_mb, "https://tidal.com/track/2"],
            "cached_only": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    let rows: Vec<Value> = r.json().await.unwrap();
    assert_eq!(rows.len(), 3);

    assert_eq!(rows[0]["uri"], raw_isrc);
    assert_eq!(rows[0]["title"], "Local ISRC Song");
    assert_eq!(rows[0]["kind"], "track");
    assert_eq!(rows[0]["plays_from"]["service"], "library");
    assert_eq!(rows[0]["page"], "https://musicbrainz.org/isrc/USRC17607839");

    assert_eq!(rows[1]["uri"], raw_mb);
    assert_eq!(rows[1]["title"], "Local MB Song");
    assert_eq!(rows[1]["plays_from"]["service"], "library");
    assert_eq!(
        rows[1]["page"],
        format!("https://musicbrainz.org/recording/{MBID}")
    );

    assert_eq!(rows[2]["uri"], "https://tidal.com/track/2");
    assert_eq!(rows[2]["site"], "TIDAL");
}

#[tokio::test]
async fn phone_mode_qobuz_browser_oauth_callback_rotation_and_ended_session() {
    let _qobuz_lock = pm_sources::qobuz::API_TEST_LOCK.lock().await;
    use base64::Engine;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};

    pm_sources::qobuz::forget_discovery();
    let flac = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-audio/tests/fixtures/60_mono_audio.flac"
    ))
    .unwrap();
    let make_bundle = |priv_key: &str| {
        let piece = |secret: &str, zone: &str| {
            let padded = format!(
                "{}{}",
                base64::engine::general_purpose::STANDARD.encode(secret),
                "A".repeat(44)
            );
            let (seed, rest) = padded.split_at(8);
            let (info, extras) = rest.split_at(8);
            format!(
                "a.initialSeed(\"{seed}\",window.utimezone.{});name:\"Region/{zone}\",info:\"{info}\",extras:\"{extras}\";",
                zone.to_ascii_lowercase()
            )
        };
        format!(
            "production:{{api:{{appId:\"100000000\",appSecret:\"{}\"}}}};n.authenticate({{privateKey:\"{priv_key}\",code:t}});{}{}",
            "a".repeat(32),
            piece("wrongSecr123", "First"),
            piece("phoneSecret1", "Second"),
        )
    };
    let expected_key = Arc::new(std::sync::RwLock::new("phonePriv1".to_string()));
    let bundle_text = Arc::new(std::sync::RwLock::new(make_bundle("phonePriv1")));
    let ended = Arc::new(AtomicBool::new(false));
    let qobuz_hits = Arc::new(AtomicUsize::new(0));
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let qbase = format!("http://127.0.0.1:{}", l.local_addr().unwrap().port());
    let base_for_url = qbase.clone();
    let mock = Router::new()
        .route("/login", get({
            let qobuz_hits = qobuz_hits.clone();
            move || async move {
                qobuz_hits.fetch_add(1, SeqCst);
                "<script src=\"/resources/1.2.3-a004/bundle.js\"></script>"
            }
        }))
        .route("/resources/1.2.3-a004/bundle.js", get({
            let bundle_text = bundle_text.clone();
            move || async move { bundle_text.read().unwrap().clone() }
        }))
        .route("/oauth/callback", get({
            let expected_key = expected_key.clone();
            let qobuz_hits = qobuz_hits.clone();
            move |axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| {
                qobuz_hits.fetch_add(1, SeqCst);
                let want_key = expected_key.read().unwrap().clone();
                async move {
                    if q["private_key"] != want_key {
                        return (StatusCode::BAD_REQUEST, Json(json!({"message": "Invalid private_key"})));
                    }
                    match q["code"].as_str() {
                        "bad-code" => (StatusCode::NOT_FOUND, Json(json!({"message": "Invalid code"}))),
                        "free-code" => (StatusCode::OK, Json(json!({"token": "t-free"}))),
                        _ => (StatusCode::OK, Json(json!({"token": "t-phone"}))),
                    }
                }
            }
        }))
        .route("/user/login", axum::routing::post({
            let qobuz_hits = qobuz_hits.clone();
            move |headers: HeaderMap| {
                qobuz_hits.fetch_add(1, SeqCst);
                async move {
                    let tok = headers.get("x-user-auth-token").and_then(|v| v.to_str().ok()).unwrap_or("");
                    if tok == "t-free" {
                        return Json(json!({"user_auth_token": "t-free", "user": {"id": 2, "credential": {"parameters": null}}}));
                    }
                    Json(json!({"user_auth_token": "t-phone", "user": {"id": 1, "display_name": "Phone User", "credential": {"label": "Studio", "parameters": {"hires_streaming": true}}}}))
                }
            }
        }))
        .route("/catalog/search", get({
            let ended = ended.clone();
            let qobuz_hits = qobuz_hits.clone();
            move || {
                qobuz_hits.fetch_add(1, SeqCst);
                let is_ended = ended.load(SeqCst);
                async move {
                    if is_ended {
                        return (StatusCode::UNAUTHORIZED, Json(json!({"message": "Invalid user auth token"})));
                    }
                    (StatusCode::OK, Json(json!({"albums": {"items": []}, "tracks": {"items": []}, "artists": {"items": []}})))
                }
            }
        }))
        .route("/track/getFileUrl", get({
            let base_for_url = base_for_url.clone();
            let ended = ended.clone();
            let qobuz_hits = qobuz_hits.clone();
            move |axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| {
                qobuz_hits.fetch_add(1, SeqCst);
                let base_for_url = base_for_url.clone();
                let is_ended = ended.load(SeqCst);
                async move {
                    if is_ended {
                        return (StatusCode::UNAUTHORIZED, Json(json!({"message": "Invalid user auth token"})));
                    }
                    let expected_app = pm_sources::qobuz::App {
                        id: "100000000".into(),
                        secret: "phoneSecret1".into(),
                        private_key: None,
                        from: "web".into(),
                        bundle_url: None,
                    };
                    let want = pm_sources::qobuz::file_url_query(
                        &expected_app,
                        &q["track_id"],
                        q["format_id"].parse().unwrap_or(5),
                        q["request_ts"].parse().unwrap_or(0),
                    )
                    .into_iter()
                    .find(|(k, _)| *k == "request_sig")
                    .unwrap()
                    .1;
                    if q["request_sig"] != want {
                        return (StatusCode::BAD_REQUEST, Json(json!({"message": "Invalid Request Signature parameter (request_sig)"})));
                    }
                    (StatusCode::OK, Json(json!({"url": format!("{base_for_url}/file.flac"), "format_id": 27})))
                }
            }
        }))
        .route("/file.flac", get({ let flac = flac.clone(); move || async move { flac.clone() } }));
    let srv = tokio::spawn(async move { axum::serve(l, mock).await.unwrap() });
    pm_sources::qobuz::set_api_base(&qbase);
    pm_sources::qobuz::set_player(&qbase);
    pm_sources::qobuz::set_signin_origin(&qbase);

    let f = Fixture::new().await;

    // 1. Old password route answers 410 without hitting Qobuz.
    let hits_before = qobuz_hits.load(SeqCst);
    let r = f
        .http
        .post(format!("{}/v1/sources/qobuz/unofficial/login", f.base))
        .bearer_auth(f.phone.key())
        .json(&json!({"email": "me@example.com", "password": "pw"}))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 410);
    let body: Value = r.json().await.unwrap();
    assert_eq!(body["error"], pm_sources::qobuz::retired_login_error().message);
    assert_eq!(qobuz_hits.load(SeqCst), hits_before);

    // 2. Browser start issues a loopback redirect URL with a nonce; no page key is needed on callback.
    let start = f
        .http
        .post(format!("{}/v1/sources/qobuz/unofficial/browser", f.base))
        .bearer_auth(f.phone.key())
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    let start_st = start.status();
    let start_body = start.text().await.unwrap();
    assert_eq!(start_st, 200, "{start_body}");
    let start_json: Value = serde_json::from_str(&start_body).unwrap();
    let auth_url = url::Url::parse(start_json["url"].as_str().unwrap()).unwrap();
    assert_eq!(auth_url.path(), "/signin/oauth");
    let redirect_url = auth_url
        .query_pairs()
        .find(|(k, _)| k == "redirect_url")
        .unwrap()
        .1
        .into_owned();
    assert!(redirect_url.starts_with(&format!("{}/qobuz/callback/", f.base)));

    let (_, st) = f.json("/v1/sources/qobuz/unofficial").await;
    assert_eq!(st["browser_pending"], true);
    assert_eq!(st["signed_in"], false);

    // 3. Wrong nonce leaves state unchanged; expired nonce (>10 min) leaves state unchanged.
    let wrong = f
        .http
        .get(format!(
            "{}/qobuz/callback/not-a-valid-nonce?code_autorisation=ok-code",
            f.base
        ))
        .send()
        .await
        .unwrap();
    assert!(!wrong.status().is_success());
    let (_, st) = f.json("/v1/sources/qobuz/unofficial").await;
    assert_eq!(st["signed_in"], false);

    f.phone.age_qobuz_pending(std::time::Duration::from_secs(11 * 60));
    let expired = f
        .http
        .get(format!("{redirect_url}?code_autorisation=ok-code"))
        .send()
        .await
        .unwrap();
    assert!(!expired.status().is_success());
    let (_, st) = f.json("/v1/sources/qobuz/unofficial").await;
    assert_eq!(st["signed_in"], false);

    // 4. Refused code and free account fail cleanly; nonces are single-use.
    for code in ["bad-code", "free-code"] {
        let start2: Value = f
            .http
            .post(format!("{}/v1/sources/qobuz/unofficial/browser", f.base))
            .bearer_auth(f.phone.key())
            .json(&json!({}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let redir2 = url::Url::parse(start2["url"].as_str().unwrap())
            .unwrap()
            .query_pairs()
            .find(|(k, _)| k == "redirect_url")
            .unwrap()
            .1
            .into_owned();
        let cb = f
            .http
            .get(format!("{redir2}?code_autorisation={code}"))
            .send()
            .await
            .unwrap();
        assert!(!cb.status().is_success());
        let reuse = f
            .http
            .get(format!("{redir2}?code_autorisation=ok-code"))
            .send()
            .await
            .unwrap();
        assert!(!reuse.status().is_success(), "used nonce must not work twice");
    }

    // 5. Real callback without page key finishes sign-in and returns odeion://qobuz/done HTML.
    let start3: Value = f
        .http
        .post(format!("{}/v1/sources/qobuz/unofficial/browser", f.base))
        .bearer_auth(f.phone.key())
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let redir3 = url::Url::parse(start3["url"].as_str().unwrap())
        .unwrap()
        .query_pairs()
        .find(|(k, _)| k == "redirect_url")
        .unwrap()
        .1
        .into_owned();
    let done = f
        .http
        .get(format!("{redir3}?code_autorisation=ok-code"))
        .send()
        .await
        .unwrap();
    assert_eq!(done.status(), 200);
    assert_eq!(done.headers()["cache-control"], "no-store");
    assert_eq!(done.headers()["referrer-policy"], "no-referrer");
    assert_eq!(done.headers()["x-frame-options"], "DENY");
    assert_eq!(done.headers()["x-content-type-options"], "nosniff");
    let html = done.text().await.unwrap();
    assert!(html.contains("Signed in, go back to Odeion"), "{html}");
    assert!(html.contains("odeion://qobuz/done"), "{html}");
    assert!(!html.contains("ok-code") && !html.contains("t-phone") && !html.contains("phonePriv1"));

    let (_, st) = f.json("/v1/sources/qobuz/unofficial").await;
    assert_eq!(st["signed_in"], true);
    assert_eq!(st["enabled"], true);
    assert_eq!(st["plan"], "Studio");

    // 6. Rotated privateKey refreshes bundle.js and retries sign-in cleanly.
    f.http
        .put(format!("{}/v1/sources/qobuz/unofficial", f.base))
        .bearer_auth(f.phone.key())
        .json(&json!({"quality": "cd"}))
        .send()
        .await
        .unwrap();
    let bm_put = f
        .http
        .put(format!("{}/v1/bookmarks", f.base))
        .bearer_auth(f.phone.key())
        .json(&json!({"uri": "https://open.qobuz.com/track/5966783"}))
        .send()
        .await
        .unwrap();
    assert_eq!(bm_put.status(), 200);

    f.http
        .delete(format!("{}/v1/sources/qobuz/unofficial/login", f.base))
        .bearer_auth(f.phone.key())
        .send()
        .await
        .unwrap();
    *expected_key.write().unwrap() = "phonePriv2".into();
    *bundle_text.write().unwrap() = make_bundle("phonePriv2");
    pm_sources::qobuz::age_discovery(std::time::Duration::from_secs(6 * 60));
    let start4: Value = f
        .http
        .post(format!("{}/v1/sources/qobuz/unofficial/browser", f.base))
        .bearer_auth(f.phone.key())
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let redir4 = url::Url::parse(start4["url"].as_str().unwrap())
        .unwrap()
        .query_pairs()
        .find(|(k, _)| k == "redirect_url")
        .unwrap()
        .1
        .into_owned();
    let finish = f
        .http
        .post(format!("{}/v1/sources/qobuz/unofficial/browser/finish", f.base))
        .bearer_auth(f.phone.key())
        .json(&json!({"text": format!("{redir4}?code_autorisation=ok-code")}))
        .send()
        .await
        .unwrap();
    assert_eq!(finish.status(), 200);

    // 7. 401 session ended clears session and turns off, keeping quality and bookmarks.
    ended.store(true, SeqCst);
    let _ = f
        .get("/v1/search?q=daft&in=qobuz")
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    let (_, st) = f.json("/v1/sources/qobuz/unofficial").await;
    assert_eq!(st["signed_in"], false);
    assert_eq!(st["enabled"], false);
    assert_eq!(st["quality"], "cd");
    assert_eq!(st["health"]["detail"], pm_sources::qobuz::SESSION_ENDED);
    let (_, bms) = f.json("/v1/bookmarks").await;
    assert!(bms.to_string().contains("https://open.qobuz.com/track/5966783"));

    // 8. Stream 401 (`track/getFileUrl`) also clears session cleanly and keeps quality="cd" + bookmarks.
    ended.store(false, SeqCst);
    let start5: Value = f
        .http
        .post(format!("{}/v1/sources/qobuz/unofficial/browser", f.base))
        .bearer_auth(f.phone.key())
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let redir5 = url::Url::parse(start5["url"].as_str().unwrap())
        .unwrap()
        .query_pairs()
        .find(|(k, _)| k == "redirect_url")
        .unwrap()
        .1
        .into_owned();
    let done5 = f
        .http
        .get(format!("{redir5}?code_autorisation=ok-code"))
        .send()
        .await
        .unwrap();
    assert_eq!(done5.status(), 200);

    ended.store(true, SeqCst);
    let stream = f.get("/v1/sources/qobuz/stream/5966783").send().await.unwrap();
    assert!(!stream.status().is_success());
    let (_, st2) = f.json("/v1/sources/qobuz/unofficial").await;
    assert_eq!(st2["signed_in"], false);
    assert_eq!(st2["enabled"], false);
    assert_eq!(st2["quality"], "cd");
    assert_eq!(st2["health"]["detail"], pm_sources::qobuz::SESSION_ENDED);
    let (_, bms2) = f.json("/v1/bookmarks").await;
    assert!(bms2.to_string().contains("https://open.qobuz.com/track/5966783"));

    srv.abort();
}

/// As on the node: a sign-out while Qobuz still exchanges the code stands, and a late "this session has
/// ended" is not said of the sign-in made meanwhile.
#[tokio::test]
async fn phone_mode_qobuz_a_late_answer_never_undoes_what_the_person_did_meanwhile() {
    let _qobuz_lock = pm_sources::qobuz::API_TEST_LOCK.lock().await;
    use base64::Engine;
    const LIMIT: std::time::Duration = std::time::Duration::from_secs(20);
    pm_sources::qobuz::forget_discovery();
    let piece = |secret: &str, zone: &str| {
        let padded = format!(
            "{}{}",
            base64::engine::general_purpose::STANDARD.encode(secret),
            "A".repeat(44)
        );
        format!(
            "a.initialSeed(\"{}\",window.utimezone.{});name:\"Region/{zone}\",info:\"{}\",extras:\"{}\";",
            &padded[..8],
            zone.to_ascii_lowercase(),
            &padded[8..16],
            &padded[16..]
        )
    };
    let bundle = format!(
        "production:{{api:{{appId:\"100000000\",appSecret:\"{}\"}}}};n.authenticate({{privateKey:\"phonePriv1\",code:t}});{}{}",
        "a".repeat(32),
        piece("wrongSecr123", "First"),
        piece("phoneSecret1", "Second"),
    );
    let (asked, go) = (
        Arc::new(tokio::sync::Notify::new()),
        Arc::new(tokio::sync::Notify::new()),
    );
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let qbase = format!("http://127.0.0.1:{}", l.local_addr().unwrap().port());
    let mock = Router::new()
        .route(
            "/login",
            get(|| async { "<script src=\"/resources/1.2.3-a004/bundle.js\"></script>" }),
        )
        .route("/resources/1.2.3-a004/bundle.js", get(move || async move { bundle }))
        .route(
            "/oauth/callback",
            get({
                let (asked, go) = (asked.clone(), go.clone());
                move |axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| async move {
                    if q["code"].starts_with("slow") {
                        asked.notify_one();
                        go.notified().await;
                    }
                    Json(json!({ "token": format!("t-{}", q["code"]) }))
                }
            }),
        )
        .route(
            "/user/login",
            axum::routing::post(|h: HeaderMap| async move {
                let token = h["x-user-auth-token"].to_str().unwrap().to_string();
                Json(json!({"user_auth_token": token, "user": {"id": 1, "display_name": "Phone User", "credential": {"label": "Studio", "parameters": {"hires_streaming": true}}}}))
            }),
        )
        .route(
            "/catalog/search",
            get({
                let (asked, go) = (asked.clone(), go.clone());
                move || async move {
                    asked.notify_one();
                    go.notified().await;
                    (StatusCode::UNAUTHORIZED, Json(json!({"message": "Invalid user auth token"})))
                }
            }),
        )
        .route(
            "/track/getFileUrl",
            get(|| async { Json(json!({"url": "http://127.0.0.1:9/file.flac"})) }),
        );
    let srv = tokio::spawn(async move { axum::serve(l, mock).await.unwrap() });
    pm_sources::qobuz::set_api_base(&qbase);
    pm_sources::qobuz::set_player(&qbase);
    pm_sources::qobuz::set_signin_origin(&qbase);
    let f = Fixture::new().await;
    // Starts a sign-in; the answer is Qobuz' return with this code, still to be sent
    let start = |code: &'static str| {
        let f = &f;
        async move {
            let r = f
                .http
                .post(format!("{}/v1/sources/qobuz/unofficial/browser", f.base))
                .bearer_auth(f.phone.key())
                .json(&json!({}))
                .send()
                .await
                .unwrap();
            let v: Value = r.json().await.unwrap();
            let url = url::Url::parse(v["url"].as_str().unwrap()).unwrap();
            let to = url
                .query_pairs()
                .find(|(k, _)| k == "redirect_url")
                .unwrap()
                .1
                .into_owned();
            f.http.get(format!("{to}?code_autorisation={code}"))
        }
    };
    let arrived = || async {
        tokio::time::timeout(LIMIT, asked.notified())
            .await
            .expect("Qobuz was asked")
    };
    let status = "/v1/sources/qobuz/unofficial";

    // Signed out while the code is exchanged: stays signed out. Until then the page still waits.
    let under_way = tokio::spawn(start("slow-1").await.send());
    arrived().await;
    assert_eq!(f.json(status).await.1["browser_pending"], true);
    let out = f
        .http
        .delete(format!("{}/v1/sources/qobuz/unofficial/login", f.base))
        .bearer_auth(f.phone.key())
        .send()
        .await
        .unwrap();
    assert!(out.status().is_success());
    go.notify_one();
    let r = tokio::time::timeout(LIMIT, under_way)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(r.status(), 409);
    let q = f.json(status).await.1;
    assert_eq!(
        (&q["signed_in"], q.get("browser_pending")),
        (&json!(false), None),
        "{q}"
    );

    // The search asked with the first session is told late that it ended: the second one stays.
    assert_eq!(start("first").await.send().await.unwrap().status(), 200);
    let search = tokio::spawn(f.get("/v1/search?q=daft&in=qobuz").send());
    arrived().await;
    assert_eq!(start("second").await.send().await.unwrap().status(), 200);
    go.notify_one();
    tokio::time::timeout(LIMIT, search)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let q = f.json(status).await.1;
    assert_eq!(
        (&q["signed_in"], &q["enabled"]),
        (&json!(true), &json!(true)),
        "{q}"
    );
    srv.abort();
}

#[tokio::test]
async fn phone_bookmarks_resolve_local_aliases_connect_and_merge_order() {
    use axum::extract::{Path, State};
    use axum::routing::get;
    use axum::Router;
    use std::sync::atomic::{AtomicBool, Ordering};

    const MB_LOCAL: &str = "44444444-4444-4444-8444-444444444444";
    const ISRC_LOCAL: &str = "USLOC0000001";
    const ISRC_REMOTE: &str = "USREM0000002";

    #[derive(Default)]
    struct MockTidal {
        down: AtomicBool,
    }
    let state = Arc::new(MockTidal::default());
    let app = Router::new()
        .route(
            "/v1/tracks/{id}",
            get(
                |State(s): State<Arc<MockTidal>>, Path(id): Path<String>| async move {
                    if s.down.load(Ordering::SeqCst) {
                        return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({}))).into_response();
                    }
                    let isrc = if id == "701" { ISRC_LOCAL } else { ISRC_REMOTE };
                    Json(json!({
                        "id": id.parse::<u64>().unwrap_or(1),
                        "title": format!("TIDAL {id}"),
                        "isrc": isrc,
                        "artists": [{"id": 9, "name": "Remote Artist"}],
                        "album": {"id": 1, "title": "Remote Album", "cover": "ab12-cd34"}
                    }))
                    .into_response()
                },
            ),
        )
        .with_state(state.clone());
    let tl = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let tbase = format!("http://{}", tl.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(tl, app).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let phone = Phone::open(Config {
        dir: dir.path().to_path_buf(),
        cache: dir.path().join("streams"),
        version: "0.0.0-test".into(),
        pubky: None,
        tidal: TidalConf {
            auth_base: tbase.clone(),
            login_base: tbase.clone(),
            v1_base: format!("{tbase}/v1"),
            browser: None,
            device: None,
        },
    })
    .unwrap();
    let t_on = pm_sources::tidal::full::ModeState {
        enabled: true,
        session: Some(pm_sources::tidal::full::Session {
            access_token: "tok".into(),
            expires_at: pm_sources::now_unix() + 3600,
            country: "US".into(),
            user_id: Some("1".into()),
            ..Default::default()
        }),
        ..Default::default()
    };
    phone
        .store()
        .put(
            pm_sources::tidal::full::STATE_KEY,
            Some(&serde_json::to_string(&t_on).unwrap()),
        )
        .unwrap();

    let (addr, srv) = phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://127.0.0.1:{}", addr.port());
    let http = reqwest::Client::new();

    // 1. Upload a local song carrying MB recording + ISRC tags.
    let bytes = tagged_flac(&[
        "TITLE=Local Alias Song",
        "ARTIST=Local Band",
        "ALBUM=Local Album",
        &format!("MUSICBRAINZ_TRACKID={MB_LOCAL}"),
        &format!("ISRC={ISRC_LOCAL}"),
    ]);
    let up: Value = http
        .post(format!("{base}/v1/library/uploads"))
        .bearer_auth(phone.key())
        .json(&json!({ "name": "local-alias.flac", "size": bytes.len() }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let up_id = up["id"].as_str().unwrap();
    let done: Value = http
        .put(format!("{base}/v1/library/uploads/{up_id}?offset=0"))
        .bearer_auth(phone.key())
        .body(bytes)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(done["state"], "stored", "{done}");

    let mb_local = format!("https://musicbrainz.org/recording/{MB_LOCAL}");
    let isrc_local = format!("https://musicbrainz.org/isrc/{ISRC_LOCAL}");
    let isrc_remote = format!("https://musicbrainz.org/isrc/{ISRC_REMOTE}");
    let tidal_local = "https://tidal.com/track/701";
    let tidal_remote = "https://tidal.com/track/702";

    // Bookmark TIDAL URLs while TIDAL is down/uncached so they stay verbatim in l.bookmarks.
    state.down.store(true, Ordering::SeqCst);
    for u in [tidal_local, tidal_remote] {
        let r = http
            .put(format!("{base}/v1/favourites"))
            .bearer_auth(phone.key())
            .json(&json!({ "uri": u }))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
    }
    state.down.store(false, Ordering::SeqCst);

    // Seed TIDAL link ISRCs via /discover/describe while TIDAL is connected; track 701 must
    // immediately resolve to This phone even when first fetched via its TIDAL URL.
    let desc_seed: Vec<Value> = http
        .post(format!("{base}/v1/discover/describe"))
        .bearer_auth(phone.key())
        .json(&json!({ "uris": [tidal_local, tidal_remote] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(desc_seed[0]["plays_from"]["service"], "library", "{desc_seed:?}");
    assert_eq!(desc_seed[0]["playable"], "track:1", "{desc_seed:?}");
    assert_eq!(desc_seed[0]["in_library"]["id"], 1, "{desc_seed:?}");
    assert_eq!(desc_seed[0]["page"], mb_local, "{desc_seed:?}");
    assert_eq!(desc_seed[1]["playable"], "tidal:track:702", "{desc_seed:?}");

    // Turn off TIDAL and check offline/disconnected describe + cached_only + merged bookmarks.
    state.down.store(true, Ordering::SeqCst);
    phone
        .store()
        .put(
            pm_sources::tidal::full::STATE_KEY,
            Some(&json!({ "enabled": false }).to_string()),
        )
        .unwrap();

    for cached_only in [true, false] {
        let rows: Vec<Value> = http
            .post(format!("{base}/v1/discover/describe"))
            .bearer_auth(phone.key())
            .json(&json!({
                "uris": [isrc_local, tidal_local, isrc_remote],
                "cached_only": cached_only
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        for idx in [0usize, 1usize] {
            assert_eq!(
                rows[idx]["plays_from"]["service"], "library",
                "cached_only={cached_only} idx={idx}: {rows:?}"
            );
            assert_eq!(
                rows[idx]["playable"], "track:1",
                "cached_only={cached_only} idx={idx}: {rows:?}"
            );
            assert_eq!(
                rows[idx]["in_library"]["id"], 1,
                "cached_only={cached_only} idx={idx}: {rows:?}"
            );
            assert_eq!(
                rows[idx]["page"], mb_local,
                "cached_only={cached_only} idx={idx}: {rows:?}"
            );
        }
        assert!(
            rows[2]["plays_from"].is_null(),
            "cached_only={cached_only}: {rows:?}"
        );
        assert_eq!(
            rows[2]["connect"],
            json!(["tidal"]),
            "cached_only={cached_only} must report disconnected TIDAL: {rows:?}"
        );
        assert!(
            rows[2]["reason"].as_str().is_some_and(|s| !s.is_empty()),
            "cached_only={cached_only} must include unavailable reason: {rows:?}"
        );
    }

    // Bookmark MB + ISRC URIs alongside the verbatim TIDAL URLs while TIDAL is disconnected:
    // ?merge=1 must choose This phone's canonical recording over disconnected TIDAL/ISRC,
    // and ISRC_REMOTE over disconnected TIDAL.
    for u in [&mb_local, &isrc_local, &isrc_remote] {
        let r = http
            .put(format!("{base}/v1/favourites"))
            .bearer_auth(phone.key())
            .json(&json!({ "uri": u }))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
    }
    let favs: Value = http
        .get(format!("{base}/v1/favourites?merge=1"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let other: Vec<&str> = favs["other"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(
        other.contains(&mb_local.as_str())
            && !other.contains(&tidal_local)
            && !other.contains(&isrc_local.as_str()),
        "merged bookmarks must prefer local MB recording over disconnected TIDAL and ISRC: {favs}"
    );
    assert!(
        other.contains(&isrc_remote.as_str()) && !other.contains(&tidal_remote),
        "merged bookmarks must prefer canonical ISRC over disconnected TIDAL: {favs}"
    );
    let grp_local = favs["groups"][&mb_local]
        .as_array()
        .expect("local bookmark group");
    assert!(
        grp_local.iter().any(|v| v == mb_local.as_str())
            && grp_local.iter().any(|v| v == tidal_local)
            && grp_local.iter().any(|v| v == isrc_local.as_str()),
        "local group must keep MB, ISRC, and TIDAL URIs: {favs}"
    );
    let grp_remote = favs["groups"][&isrc_remote]
        .as_array()
        .expect("remote bookmark group");
    assert!(
        grp_remote.iter().any(|v| v == isrc_remote.as_str()) && grp_remote.iter().any(|v| v == tidal_remote),
        "remote group must keep ISRC and TIDAL URIs: {favs}"
    );
    srv.abort();
}

#[tokio::test]
async fn phone_bookmarks_merge_local_mb_and_isrc_offline_without_describe() {
    const MB_LOCAL: &str = "55555555-5555-4555-8555-555555555555";
    const ISRC_LOCAL: &str = "USOFF0000003";

    let dir = tempfile::tempdir().unwrap();
    let phone = Phone::open(Config {
        dir: dir.path().to_path_buf(),
        cache: dir.path().join("streams"),
        version: "0.0.0-test".into(),
        pubky: None,
        tidal: TidalConf::default(),
    })
    .unwrap();
    let (addr, srv) = phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://127.0.0.1:{}", addr.port());
    let http = reqwest::Client::new();

    // Bookmark the ISRC and MB recording links before the local song is uploaded (just like
    // synced Pubky bookmarks when offline, before any /discover/describe or MB lookup).
    let mb_local = format!("https://musicbrainz.org/recording/{MB_LOCAL}");
    let isrc_local = format!("https://musicbrainz.org/isrc/{ISRC_LOCAL}");
    for u in [&isrc_local, &mb_local] {
        let r = http
            .put(format!("{base}/v1/favourites"))
            .bearer_auth(phone.key())
            .json(&json!({ "uri": u }))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
    }

    // Upload a local song carrying both MB recording and ISRC tags afterwards.
    let bytes = tagged_flac(&[
        "TITLE=Offline Local Song",
        "ARTIST=Offline Band",
        "ALBUM=Offline Album",
        &format!("MUSICBRAINZ_TRACKID={MB_LOCAL}"),
        &format!("ISRC={ISRC_LOCAL}"),
    ]);
    let up: Value = http
        .post(format!("{base}/v1/library/uploads"))
        .bearer_auth(phone.key())
        .json(&json!({ "name": "offline-local.flac", "size": bytes.len() }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let up_id = up["id"].as_str().unwrap();
    let done: Value = http
        .put(format!("{base}/v1/library/uploads/{up_id}?offset=0"))
        .bearer_auth(phone.key())
        .body(bytes)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(done["state"], "stored", "{done}");

    let favs: Value = http
        .get(format!("{base}/v1/favourites?merge=1"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let other: Vec<&str> = favs["other"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert_eq!(
        other,
        vec![mb_local.as_str()],
        "offline local MB + ISRC bookmarks must merge into one row: {favs}"
    );
    let grp = favs["groups"][&mb_local]
        .as_array()
        .expect("offline local bookmark group");
    assert!(
        grp.iter().any(|v| v == mb_local.as_str()) && grp.iter().any(|v| v == isrc_local.as_str()),
        "offline local group must include both MB and ISRC URIs: {favs}"
    );
    srv.abort();
}

#[tokio::test]
async fn phone_bookmarks_ambiguous_isrc_never_outranks_or_plays_wrong_local_song() {
    const ISRC_AMB: &str = "USAMB0000099";
    const REC_1: &str = "66666666-6666-4666-8666-666666666661";
    const REC_2: &str = "66666666-6666-4666-8666-666666666662";

    let seed_dir = tempfile::tempdir().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let isrc_url = format!("https://musicbrainz.org/isrc/{ISRC_AMB}");
    let tidal_url = "https://tidal.com/track/701".to_string();

    // Seed bookmarks without isrc-cache.json so bookmarking saves verbatim URIs (as offline/legacy
    // bookmarks or synced bookmarks do before identity resolution). Copy data.json to a fresh
    // folder so Phone::open starts cold instead of reusing the still-closing backend in OPEN.
    {
        let phone0 = Phone::open(Config {
            dir: seed_dir.path().to_path_buf(),
            cache: seed_dir.path().join("streams"),
            version: "0.0.0-test".into(),
            pubky: None,
            tidal: TidalConf::default(),
        })
        .unwrap();
        let (addr0, srv0) = phone::serve(phone0.clone()).await.unwrap();
        let base0 = format!("http://127.0.0.1:{}", addr0.port());
        let http0 = reqwest::Client::new();
        for u in [&isrc_url, &tidal_url] {
            let r = http0
                .put(format!("{base0}/v1/favourites"))
                .bearer_auth(phone0.key())
                .json(&json!({ "uri": u }))
                .send()
                .await
                .unwrap();
            assert_eq!(r.status(), 200);
        }
        srv0.abort();
    }
    std::fs::copy(seed_dir.path().join("data.json"), dir.path().join("data.json")).unwrap();

    let cache_json = json!({
        "links_case_preserved": true,
        "links": {
            tidal_url.clone(): {
                "isrc": ISRC_AMB,
                "mbid": REC_2,
                "title": "TIDAL Recording 2",
                "artist": "Remote Artist"
            }
        },
        "isrc_recs": {
            ISRC_AMB: [REC_1, REC_2]
        }
    });
    std::fs::write(
        dir.path().join("isrc-cache.json"),
        serde_json::to_vec_pretty(&cache_json).unwrap(),
    )
    .unwrap();

    let phone = Phone::open(Config {
        dir: dir.path().to_path_buf(),
        cache: dir.path().join("streams"),
        version: "0.0.0-test".into(),
        pubky: None,
        tidal: TidalConf::default(),
    })
    .unwrap();
    let t_on = pm_sources::tidal::full::ModeState {
        enabled: true,
        session: Some(pm_sources::tidal::full::Session {
            access_token: "tok".into(),
            expires_at: pm_sources::now_unix() + 3600,
            country: "US".into(),
            user_id: Some("1".into()),
            ..Default::default()
        }),
        ..Default::default()
    };
    phone
        .store()
        .put(
            pm_sources::tidal::full::STATE_KEY,
            Some(&serde_json::to_string(&t_on).unwrap()),
        )
        .unwrap();

    let (addr, srv) = phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://127.0.0.1:{}", addr.port());
    let http = reqwest::Client::new();

    // Upload a local song whose canonical URI is the bare ISRC (no MB recording tag).
    let bytes = tagged_flac(&[
        "TITLE=Ambiguous Local Song",
        "ARTIST=Local Band",
        &format!("ISRC={ISRC_AMB}"),
    ]);
    let up: Value = http
        .post(format!("{base}/v1/library/uploads"))
        .bearer_auth(phone.key())
        .json(&json!({ "name": "ambig-local.flac", "size": bytes.len() }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let up_id = up["id"].as_str().unwrap();
    let done: Value = http
        .put(format!("{base}/v1/library/uploads/{up_id}?offset=0"))
        .bearer_auth(phone.key())
        .body(bytes)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(done["state"], "stored", "{done}");

    // Both while TIDAL is active and while TIDAL is disconnected, the ambiguous bare ISRC must
    // never merge onto or outrank the concrete TIDAL track, and describe must never play the
    // ambiguous local file for bare isrc/X.
    for active in [true, false] {
        if !active {
            phone
                .store()
                .put(
                    pm_sources::tidal::full::STATE_KEY,
                    Some(&json!({ "enabled": false }).to_string()),
                )
                .unwrap();
        }
        let favs: Value = http
            .get(format!("{base}/v1/favourites?merge=1"))
            .bearer_auth(phone.key())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let other: Vec<&str> = favs["other"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(
            other.contains(&tidal_url.as_str()),
            "active={active}: concrete TIDAL bookmark must remain in other: {favs}"
        );
        assert!(
            favs["groups"][&isrc_url].is_null(),
            "active={active}: ambiguous bare ISRC must not merge TIDAL track onto itself: {favs}"
        );

        let desc: Vec<Value> = http
            .post(format!("{base}/v1/discover/describe"))
            .bearer_auth(phone.key())
            .json(&json!({ "uris": [&isrc_url], "cached_only": true }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(
            desc[0]["plays_from"].is_null()
                && desc[0]["playable"].is_null()
                && desc[0]["in_library"].is_null(),
            "active={active}: ambiguous bare ISRC must never resolve to local song playback: {desc:?}"
        );
    }
    srv.abort();
}

#[tokio::test]
async fn phone_bookmarks_service_alias_marks_track_and_deletes_cleanly() {
    const MB_LOCAL: &str = "77777777-7777-4777-8777-777777777777";
    const ISRC_1: &str = "USSVC0000011";
    const ISRC_2: &str = "USSVC0000012";

    let seed_dir = tempfile::tempdir().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let tidal_1 = "https://tidal.com/track/801";
    let tidal_2 = "https://tidal.com/track/802";

    // Bookmark only the TIDAL URLs while uncached so they stay verbatim in l.bookmarks, then copy
    // data.json to a fresh folder so Phone::open starts cold from disk with isrc-cache.json.
    {
        let phone0 = Phone::open(Config {
            dir: seed_dir.path().to_path_buf(),
            cache: seed_dir.path().join("streams"),
            version: "0.0.0-test".into(),
            pubky: None,
            tidal: TidalConf::default(),
        })
        .unwrap();
        let (addr0, srv0) = phone::serve(phone0.clone()).await.unwrap();
        let base0 = format!("http://127.0.0.1:{}", addr0.port());
        let http0 = reqwest::Client::new();
        for u in [tidal_1, tidal_2] {
            let r = http0
                .put(format!("{base0}/v1/favourites"))
                .bearer_auth(phone0.key())
                .json(&json!({ "uri": u }))
                .send()
                .await
                .unwrap();
            assert_eq!(r.status(), 200);
        }
        srv0.abort();
    }
    std::fs::copy(seed_dir.path().join("data.json"), dir.path().join("data.json")).unwrap();

    let cache_json = json!({
        "links_case_preserved": true,
        "links": {
            tidal_1: { "isrc": ISRC_1, "title": "TIDAL 801", "artist": "Band" },
            tidal_2: { "isrc": ISRC_2, "title": "TIDAL 802", "artist": "Band" }
        },
        "song_isrcs": {
            "2": ISRC_2
        }
    });
    std::fs::write(
        dir.path().join("isrc-cache.json"),
        serde_json::to_vec_pretty(&cache_json).unwrap(),
    )
    .unwrap();

    let phone = Phone::open(Config {
        dir: dir.path().to_path_buf(),
        cache: dir.path().join("streams"),
        version: "0.0.0-test".into(),
        pubky: None,
        tidal: TidalConf::default(),
    })
    .unwrap();
    let (addr, srv) = phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://127.0.0.1:{}", addr.port());
    let http = reqwest::Client::new();

    // Song 1 has MB + ISRC canonical; Song 2 has no canonical tag (only cached song_isrcs[2]).
    for (name, comments) in [
        (
            "svc-alias-1.flac",
            vec![
                "TITLE=Canonical Local".to_string(),
                "ARTIST=Band".to_string(),
                format!("MUSICBRAINZ_TRACKID={MB_LOCAL}"),
                format!("ISRC={ISRC_1}"),
            ],
        ),
        (
            "svc-alias-2.flac",
            vec!["TITLE=NoCanon Local".to_string(), "ARTIST=Band".to_string()],
        ),
    ] {
        let refs: Vec<&str> = comments.iter().map(String::as_str).collect();
        let bytes = tagged_flac(&refs);
        let up: Value = http
            .post(format!("{base}/v1/library/uploads"))
            .bearer_auth(phone.key())
            .json(&json!({ "name": name, "size": bytes.len() }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let up_id = up["id"].as_str().unwrap();
        let done: Value = http
            .put(format!("{base}/v1/library/uploads/{up_id}?offset=0"))
            .bearer_auth(phone.key())
            .body(bytes)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(done["state"], "stored", "{done}");
    }

    let favs: Value = http
        .get(format!("{base}/v1/favourites?merge=1"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let uris: Vec<&str> = favs["uris"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(
        uris.contains(&"track:1") && uris.contains(&"track:2"),
        "service-only bookmarks matching local songs must expose track:<id> in uris: {favs}"
    );
    assert_eq!(favs["groups"]["track:1"], json!([tidal_1]), "{favs}");
    assert_eq!(favs["groups"]["track:2"], json!([tidal_2]), "{favs}");

    // Unbookmarking via ?track_id=1 and ?track_id=2 (including non-canonical track 2) removes
    // the original TIDAL aliases cleanly.
    for tid in [1, 2] {
        let r = http
            .delete(format!("{base}/v1/favourites?track_id={tid}"))
            .bearer_auth(phone.key())
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200, "delete track_id={tid}");
    }
    let after: Value = http
        .get(format!("{base}/v1/favourites?merge=1"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        after["uris"].as_array().unwrap().is_empty() && after["other"].as_array().unwrap().is_empty(),
        "both service aliases must be cleared: {after}"
    );
    srv.abort();
}

#[tokio::test]
async fn phone_bookmarks_undo_verbatim_restores_exact_service_aliases_with_warm_cache() {
    const MB_LOCAL: &str = "99999999-9999-4999-8999-999999999999";
    const ISRC_1: &str = "USUND0000001";
    const ISRC_2: &str = "USUND0000002";

    let seed_dir = tempfile::tempdir().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let mb_local = format!("https://musicbrainz.org/recording/{MB_LOCAL}");
    let isrc_2 = format!("https://musicbrainz.org/isrc/{ISRC_2}");
    let tidal_1 = "https://tidal.com/track/901".to_string();
    let tidal_2 = "https://tidal.com/track/902".to_string();

    // Seed mixed canonical + service bookmarks on song 1 and service-only bookmark on song 2
    // before isrc-cache.json exists, then cold-open Phone::open with a warm identity cache.
    {
        let phone0 = Phone::open(Config {
            dir: seed_dir.path().to_path_buf(),
            cache: seed_dir.path().join("streams"),
            version: "0.0.0-test".into(),
            pubky: None,
            tidal: TidalConf::default(),
        })
        .unwrap();
        let (addr0, srv0) = phone::serve(phone0.clone()).await.unwrap();
        let base0 = format!("http://127.0.0.1:{}", addr0.port());
        let http0 = reqwest::Client::new();
        for u in [&mb_local, &tidal_1, &tidal_2] {
            let r = http0
                .put(format!("{base0}/v1/favourites"))
                .bearer_auth(phone0.key())
                .json(&json!({ "uri": u }))
                .send()
                .await
                .unwrap();
            assert_eq!(r.status(), 200);
        }
        srv0.abort();
    }
    std::fs::copy(seed_dir.path().join("data.json"), dir.path().join("data.json")).unwrap();

    let cache_json = json!({
        "links_case_preserved": true,
        "links": {
            tidal_1.clone(): {
                "isrc": ISRC_1,
                "mbid": MB_LOCAL,
                "title": "Mixed Alias",
                "artist": "Band"
            },
            tidal_2.clone(): {
                "isrc": ISRC_2,
                "title": "Service Only Alias",
                "artist": "Band"
            }
        },
        "song_isrcs": {
            "2": ISRC_2
        }
    });
    std::fs::write(
        dir.path().join("isrc-cache.json"),
        serde_json::to_vec_pretty(&cache_json).unwrap(),
    )
    .unwrap();

    let phone = Phone::open(Config {
        dir: dir.path().to_path_buf(),
        cache: dir.path().join("streams"),
        version: "0.0.0-test".into(),
        pubky: None,
        tidal: TidalConf::default(),
    })
    .unwrap();
    let (addr, srv) = phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://127.0.0.1:{}", addr.port());
    let http = reqwest::Client::new();

    for (name, comments) in [
        (
            "undo-1.flac",
            vec![
                "TITLE=Mixed Local".to_string(),
                "ARTIST=Band".to_string(),
                format!("MUSICBRAINZ_TRACKID={MB_LOCAL}"),
                format!("ISRC={ISRC_1}"),
            ],
        ),
        (
            "undo-2.flac",
            vec!["TITLE=Service Local".to_string(), "ARTIST=Band".to_string()],
        ),
    ] {
        let refs: Vec<&str> = comments.iter().map(String::as_str).collect();
        let bytes = tagged_flac(&refs);
        let up: Value = http
            .post(format!("{base}/v1/library/uploads"))
            .bearer_auth(phone.key())
            .json(&json!({ "name": name, "size": bytes.len() }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let up_id = up["id"].as_str().unwrap();
        let done: Value = http
            .put(format!("{base}/v1/library/uploads/{up_id}?offset=0"))
            .bearer_auth(phone.key())
            .body(bytes)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(done["state"], "stored", "{done}");
    }

    // Remove all three bookmarks (as UI Undo-capable removeFavourites does).
    for u in [&mb_local, &tidal_1, &tidal_2] {
        let enc: String = url::form_urlencoded::byte_serialize(u.as_bytes()).collect();
        let r = http
            .delete(format!("{base}/v1/favourites?uri={enc}"))
            .bearer_auth(phone.key())
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
    }

    // Without verbatim: true, warm cache canonicalizes tidal_2 to isrc_2.
    let plain_put: Value = http
        .put(format!("{base}/v1/favourites"))
        .bearer_auth(phone.key())
        .json(&json!({ "uri": tidal_2 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        plain_put["uri"], isrc_2,
        "warm identity cache must still canonicalize ordinary saves: {plain_put}"
    );
    let enc_isrc2: String = url::form_urlencoded::byte_serialize(isrc_2.as_bytes()).collect();
    let del_plain = http
        .delete(format!("{base}/v1/favourites?uri={enc_isrc2}"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(del_plain.status(), 200);

    // Undo restores with verbatim: true, preserving the exact removed URIs even with a warm cache.
    for u in [&mb_local, &tidal_1, &tidal_2] {
        let resp: Value = http
            .put(format!("{base}/v1/favourites"))
            .bearer_auth(phone.key())
            .json(&json!({ "uri": u, "verbatim": true }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            resp["uri"],
            u.as_str(),
            "verbatim Undo restore must return exact URI without canonicalizing: {resp}"
        );
    }

    let restored: Value = http
        .get(format!("{base}/v1/favourites?merge=1"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let uris: Vec<&str> = restored["uris"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(
        uris.contains(&mb_local.as_str())
            && uris.contains(&tidal_1.as_str())
            && uris.contains(&tidal_2.as_str())
            && !uris.contains(&isrc_2.as_str()),
        "restored bookmarks must keep exact mb_local, tidal_1, tidal_2 URIs: {restored}"
    );
    assert_eq!(
        restored["groups"]["track:1"],
        json!([mb_local, tidal_1]),
        "{restored}"
    );
    assert_eq!(restored["groups"]["track:2"], json!([tidal_2]), "{restored}");
    srv.abort();
}

#[tokio::test]
async fn phone_bookmarks_names_cache_isrc_matches_local_song_offline() {
    const ISRC_NAMES: &str = "USNAM0000007";
    let seed_dir = tempfile::tempdir().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let tidal_url = "https://tidal.com/track/777".to_string();

    {
        let phone0 = Phone::open(Config {
            dir: seed_dir.path().to_path_buf(),
            cache: seed_dir.path().join("streams"),
            version: "0.0.0-test".into(),
            pubky: None,
            tidal: TidalConf::default(),
        })
        .unwrap();
        let (addr0, srv0) = phone::serve(phone0.clone()).await.unwrap();
        let base0 = format!("http://127.0.0.1:{}", addr0.port());
        let http0 = reqwest::Client::new();
        let r = http0
            .put(format!("{base0}/v1/favourites"))
            .bearer_auth(phone0.key())
            .json(&json!({ "uri": tidal_url }))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
        srv0.abort();
    }
    std::fs::copy(seed_dir.path().join("data.json"), dir.path().join("data.json")).unwrap();

    // Seed only bookmark-names.json (no isrc-cache.json) with a cached ISRC for the TIDAL bookmark.
    let names_json = json!({
        tidal_url.clone(): {
            "title": "Legacy Cached Song",
            "artist": "Legacy Band",
            "kind": "track",
            "site": "TIDAL",
            "isrc": ISRC_NAMES
        }
    });
    std::fs::write(
        dir.path().join("bookmark-names.json"),
        serde_json::to_vec_pretty(&names_json).unwrap(),
    )
    .unwrap();

    let phone = Phone::open(Config {
        dir: dir.path().to_path_buf(),
        cache: dir.path().join("streams"),
        version: "0.0.0-test".into(),
        pubky: None,
        tidal: TidalConf::default(),
    })
    .unwrap();
    let (addr, srv) = phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://127.0.0.1:{}", addr.port());
    let http = reqwest::Client::new();

    let bytes = tagged_flac(&[
        "TITLE=Legacy Cached Song",
        "ARTIST=Legacy Band",
        &format!("ISRC={ISRC_NAMES}"),
    ]);
    let up: Value = http
        .post(format!("{base}/v1/library/uploads"))
        .bearer_auth(phone.key())
        .json(&json!({ "name": "names-cache.flac", "size": bytes.len() }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let up_id = up["id"].as_str().unwrap();
    let done: Value = http
        .put(format!("{base}/v1/library/uploads/{up_id}?offset=0"))
        .bearer_auth(phone.key())
        .body(bytes)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(done["state"], "stored", "{done}");

    // Offline / disconnected: describe and /favourites must still match the local phone song from
    // bookmark-names.json's ISRC alone.
    let desc: Value = http
        .post(format!("{base}/v1/discover/describe"))
        .bearer_auth(phone.key())
        .json(&json!({ "uris": [&tidal_url], "cached_only": true }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let rows = desc.as_array().unwrap();
    assert_eq!(rows[0]["plays_from"]["service"], "library", "{rows:?}");
    assert_eq!(rows[0]["in_library"]["id"], 1, "{rows:?}");
    assert_eq!(rows[0]["playable"], "track:1", "{rows:?}");

    let favs: Value = http
        .get(format!("{base}/v1/favourites?merge=1"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let uris: Vec<&str> = favs["uris"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(
        uris.contains(&"track:1"),
        "bookmark-names.json ISRC must match local song offline: {favs}"
    );
    assert_eq!(favs["groups"]["track:1"], json!([tidal_url]), "{favs}");
    srv.abort();
}

#[tokio::test]
async fn phone_own_page_returns_track_id_target_and_structured_artists() {
    const MB_ART: &str = "88888888-8888-4888-8888-888888888888";
    let dir = tempfile::tempdir().unwrap();
    let phone = Phone::open(Config {
        dir: dir.path().to_path_buf(),
        cache: dir.path().join("streams"),
        version: "0.0.0-test".into(),
        pubky: None,
        tidal: TidalConf::default(),
    })
    .unwrap();
    let (addr, srv) = phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://127.0.0.1:{}", addr.port());
    let http = reqwest::Client::new();

    let bytes = tagged_flac(&[
        "TITLE=Dual Artist Song",
        "ARTIST=Sefa",
        "ARTIST=Dr. Peacock",
        &format!("MUSICBRAINZ_TRACKID={MB_ART}"),
    ]);
    let up: Value = http
        .post(format!("{base}/v1/library/uploads"))
        .bearer_auth(phone.key())
        .json(&json!({ "name": "dual-artist.flac", "size": bytes.len() }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let up_id = up["id"].as_str().unwrap();
    let done: Value = http
        .put(format!("{base}/v1/library/uploads/{up_id}?offset=0"))
        .bearer_auth(phone.key())
        .body(bytes)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(done["state"], "stored", "{done}");

    for path in [
        "/v1/item/song/lib-1".to_string(),
        format!("/v1/item/song/mb-{MB_ART}"),
    ] {
        let r = http
            .get(format!("{base}{path}"))
            .bearer_auth(phone.key())
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
        let pg: Value = r.json().await.unwrap();
        assert!(pg.get("song_uri").is_none(), "{path}: {pg}");
        assert_eq!(pg["target"], json!({ "track_id": 1 }), "{path}: {pg}");
        assert_eq!(pg["artist"]["name"], "Sefa, Dr. Peacock", "{path}: {pg}");
        assert_eq!(
            pg["artists"],
            json!([{ "name": "Sefa" }, { "name": "Dr. Peacock" }]),
            "{path}: {pg}"
        );
        assert_eq!(
            pg["songs"][0]["artists"],
            json!([{ "name": "Sefa" }, { "name": "Dr. Peacock" }]),
            "{path}: {pg}"
        );
    }
    srv.abort();
}
