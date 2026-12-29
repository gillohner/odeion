//! Integration tests for PR 4: Option B phone-mode YouTube & YouTube Music (audio-only, off by
//! default, keyless search, SHA2-256SUMS update verification, SSRF guards, and ".aab" absence).
//! All network calls hit local stand-in servers; nothing contacts YouTube or GitHub.

use axum::{
    extract::Path,
    http::{header, StatusCode},
    routing::get,
    Router,
};
use pm_offline::phone::{Config, Phone, TidalConf};
use pm_sources::youtube::{Backend, Cancel, ResolvedTrack, SearchBases, SearchEntry};
use serde_json::{json, Value};
use sha2::Digest;
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc, Mutex,
};

struct Counts {
    search: AtomicUsize,
    resolve: AtomicUsize,
    version: AtomicUsize,
    audio: AtomicUsize,
    sums: AtomicUsize,
    release_zip: AtomicUsize,
}

impl Default for Counts {
    fn default() -> Self {
        Self {
            search: AtomicUsize::new(0),
            resolve: AtomicUsize::new(0),
            version: AtomicUsize::new(0),
            audio: AtomicUsize::new(0),
            sums: AtomicUsize::new(0),
            release_zip: AtomicUsize::new(0),
        }
    }
}

struct MockBackend {
    counts: Arc<Counts>,
    mock_base: String,
    fail_override: AtomicBool,
    override_path: Mutex<Option<PathBuf>>,
}

impl Backend for MockBackend {
    fn search(
        &self,
        query: &str,
        limit: u32,
        _bases: &SearchBases,
        _cancel: &Cancel,
    ) -> Result<Vec<SearchEntry>, String> {
        self.counts.search.fetch_add(1, Ordering::SeqCst);
        if query.contains("refuse") {
            return Err("Sign in to confirm you're not a bot.".into());
        }
        Ok(vec![SearchEntry {
            id: "ytFixTrack1".into(),
            title: format!("YT Song ({query})"),
            artist: Some("YT Artist".into()),
            album: Some("YT Album".into()),
            duration_ms: Some(120_000),
            thumbnail: None,
            year: Some(2025),
            music_site: true,
        }]
        .into_iter()
        .take(limit as usize)
        .collect())
    }

    fn resolve(
        &self,
        video_id: &str,
        _bases: &SearchBases,
        _cancel: &Cancel,
    ) -> Result<ResolvedTrack, String> {
        self.counts.resolve.fetch_add(1, Ordering::SeqCst);
        match video_id {
            "ytFixRefuse" => Err("HTTP Error 403: Forbidden".into()),
            "ytFixLocal_" => Ok(ResolvedTrack {
                id: video_id.into(),
                title: "Local SSRF Probe".into(),
                artist: Some("Evil".into()),
                duration_ms: Some(10_000),
                thumbnail: None,
                stream_url: "http://127.0.0.1:9/private.m4a".into(),
                mime: Some("audio/mp4".into()),
                ext: Some("m4a".into()),
                user_agent: None,
            }),
            "ytFixWebm__" => Ok(ResolvedTrack {
                id: video_id.into(),
                title: "YT WebM Track".into(),
                artist: Some("YT Artist".into()),
                duration_ms: Some(60_000),
                thumbnail: None,
                stream_url: format!("{}/media/{video_id}.webm", self.mock_base),
                mime: Some("audio/webm".into()),
                ext: Some("webm".into()),
                user_agent: Some("StandIn/1.0".into()),
            }),
            _ => Ok(ResolvedTrack {
                id: video_id.into(),
                title: "YT Playable Track".into(),
                artist: Some("YT Artist".into()),
                duration_ms: Some(60_000),
                thumbnail: None,
                stream_url: format!("{}/media/{video_id}.flac", self.mock_base),
                mime: Some("audio/flac".into()),
                ext: Some("flac".into()),
                user_agent: Some("StandIn/1.0".into()),
            }),
        }
    }

    fn version(&self) -> Option<String> {
        self.counts.version.fetch_add(1, Ordering::SeqCst);
        let custom = self.override_path.lock().unwrap().is_some();
        Some(if custom {
            "2026.12.99".into()
        } else {
            "2026.12.12".into()
        })
    }

    fn set_ytdlp_override(&self, path: Option<PathBuf>) -> Result<(), String> {
        if path.is_some() && self.fail_override.load(Ordering::SeqCst) {
            return Err("corrupt zipimport bundle".into());
        }
        *self.override_path.lock().unwrap() = path;
        Ok(())
    }
}

struct ReleaseMockState {
    counts: Arc<Counts>,
    sums_text: Mutex<String>,
    bundle_bytes: Mutex<Vec<u8>>,
    audio_bytes: Vec<u8>,
}

struct Harness {
    phone: Arc<Phone>,
    base: String,
    http: reqwest::Client,
    counts: Arc<Counts>,
    backend: Arc<MockBackend>,
    rel_state: Arc<ReleaseMockState>,
    _dir: tempfile::TempDir,
}

fn sha256_hex(b: &[u8]) -> String {
    sha2::Sha256::digest(b)
        .iter()
        .map(|x| format!("{x:02x}"))
        .collect()
}

fn minimal_pkzip() -> Vec<u8> {
    let mut b = b"#!/usr/bin/env python3\n".to_vec();
    b.extend_from_slice(b"PK\x03\x04minimal-ytdlp-zip");
    b
}

impl Harness {
    async fn new(with_backend: bool) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let flac = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../pm-audio/tests/fixtures/60_mono_audio.flac"
        ))
        .unwrap();
        let counts = Arc::new(Counts::default());
        let bundle = minimal_pkzip();
        let sums = format!("{}  yt-dlp\n", sha256_hex(&bundle));
        let rel_state = Arc::new(ReleaseMockState {
            counts: counts.clone(),
            sums_text: Mutex::new(sums),
            bundle_bytes: Mutex::new(bundle),
            audio_bytes: flac,
        });
        let st1 = rel_state.clone();
        let st2 = rel_state.clone();
        let st3 = rel_state.clone();
        let mock = Router::new()
            .route(
                "/media/{file}",
                get(move |Path(f): Path<String>| {
                    let st = st1.clone();
                    async move {
                        st.counts.audio.fetch_add(1, Ordering::SeqCst);
                        let ct = if f.ends_with(".webm") {
                            "audio/webm"
                        } else {
                            "audio/flac"
                        };
                        (
                            StatusCode::OK,
                            [(header::CONTENT_TYPE, ct)],
                            st.audio_bytes.clone(),
                        )
                    }
                }),
            )
            .route(
                "/releases/SHA2-256SUMS",
                get(move || {
                    let st = st2.clone();
                    async move {
                        st.counts.sums.fetch_add(1, Ordering::SeqCst);
                        (StatusCode::OK, st.sums_text.lock().unwrap().clone())
                    }
                }),
            )
            .route(
                "/releases/yt-dlp",
                get(move || {
                    let st = st3.clone();
                    async move {
                        st.counts.release_zip.fetch_add(1, Ordering::SeqCst);
                        (
                            StatusCode::OK,
                            [(header::CONTENT_TYPE, "application/octet-stream")],
                            st.bundle_bytes.lock().unwrap().clone(),
                        )
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        tokio::spawn(async move {
            let _ = axum::serve(listener, mock).await;
        });

        let backend = Arc::new(MockBackend {
            counts: counts.clone(),
            mock_base: mock_base.clone(),
            fail_override: AtomicBool::new(false),
            override_path: Mutex::new(None),
        });

        let phone = Phone::open(Config {
            dir: dir.path().join("data"),
            cache: dir.path().join("cache"),
            version: "0.2.4-test".into(),
            pubky: Some("o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo".into()),
            tidal: TidalConf::default(),
        })
        .unwrap();
        if with_backend {
            phone.set_youtube_backend(Some(backend.clone()));
            phone.set_youtube_bases(SearchBases {
                music_base: Some(mock_base.clone()),
                web_base: Some(mock_base.clone()),
                watch_base: Some(mock_base.clone()),
                releases_base: Some(format!("{mock_base}/releases")),
            });
        }

        let (addr, _srv) = pm_offline::phone::serve(phone.clone()).await.unwrap();
        let base = format!("http://{addr}");

        Self {
            phone,
            base,
            http: reqwest::Client::new(),
            counts,
            backend,
            rel_state,
            _dir: dir,
        }
    }

    fn req(&self, method: reqwest::Method, path: &str) -> reqwest::RequestBuilder {
        self.http
            .request(method, format!("{}{}", self.base, path))
            .bearer_auth(self.phone.key())
    }

    async fn json(&self, method: reqwest::Method, path: &str, body: Option<Value>) -> (StatusCode, Value) {
        let mut req = self.req(method, path);
        if let Some(b) = body {
            req = req.json(&b);
        }
        let resp = req.send().await.unwrap();
        let st = resp.status();
        let v = resp.json().await.unwrap_or(Value::Null);
        (st, v)
    }

    async fn ndjson(&self, path: &str) -> Vec<Value> {
        let text = self
            .req(reqwest::Method::GET, path)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        text.lines()
            .filter(|l| !l.trim().is_empty())
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }
}

#[tokio::test]
async fn absent_backend_omits_youtube_everywhere_as_in_aab() {
    let h = Harness::new(false).await;
    let (st, info) = h.json(reqwest::Method::GET, "/v1/info", None).await;
    assert_eq!(st, StatusCode::OK);
    let caps = info["capabilities"].as_array().unwrap();
    assert!(
        !caps.iter().any(|c| c == "youtube-stream"),
        ".aab build must not advertise youtube-stream"
    );

    let (st, sources) = h.json(reqwest::Method::GET, "/v1/sources", None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        !sources.as_array().unwrap().iter().any(|s| s["id"] == "youtube"),
        ".aab build must omit youtube row from /v1/sources"
    );

    let (st, _) = h
        .json(reqwest::Method::GET, "/v1/sources/youtube/unofficial", None)
        .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let resp = h
        .req(reqwest::Method::GET, "/v1/sources/youtube/stream/ytFixTrack1")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn off_by_default_makes_zero_calls_then_enables_search_item_stream_with_range_and_refusal() {
    let h = Harness::new(true).await;

    // 1. Off by default: /v1/info advertises capability; /v1/sources lists youtube off; version is
    //    not probed yet so Python stays uninitialized on startup.
    let (_, info) = h.json(reqwest::Method::GET, "/v1/info", None).await;
    assert!(info["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .any(|c| c == "youtube-stream"));
    let (_, sources) = h.json(reqwest::Method::GET, "/v1/sources", None).await;
    let yt = sources
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == "youtube")
        .unwrap();
    assert_eq!(yt["enabled"], false);
    assert_eq!(yt["status"], "off");
    assert_eq!(yt["downloadable"], false);

    let (st, status) = h
        .json(reqwest::Method::GET, "/v1/sources/youtube/unofficial", None)
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(status["enabled"], false);
    assert!(status["warning"].as_str().unwrap().contains("unofficial"));
    assert!(status["warning"].as_str().unwrap().contains("terms"));
    assert!(status["ytdlp"]["version"].is_null());
    assert_eq!(h.counts.version.load(Ordering::SeqCst), 0);

    // Search & stream while off never invoke backend or upstream audio.
    let lines = h.ndjson("/v1/search?q=ambient&in=youtube").await;
    assert!(lines.is_empty());
    let stream_off = h
        .req(reqwest::Method::GET, "/v1/sources/youtube/stream/ytFixTrack1")
        .send()
        .await
        .unwrap();
    assert_eq!(stream_off.status(), StatusCode::NOT_FOUND);
    assert_eq!(h.counts.search.load(Ordering::SeqCst), 0);
    assert_eq!(h.counts.resolve.load(Ordering::SeqCst), 0);
    assert_eq!(h.counts.audio.load(Ordering::SeqCst), 0);

    // 2. Switch YouTube on: unified "everywhere" search STILL skips YouTube.
    let (st, enabled_row) = h
        .json(
            reqwest::Method::PUT,
            "/v1/sources/youtube/enabled",
            Some(json!({ "enabled": true })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(enabled_row["enabled"], true);

    let unified = h.ndjson("/v1/search?q=ambient&in=everywhere").await;
    assert!(!unified.iter().any(|x| x["source"] == "youtube"));
    assert_eq!(h.counts.search.load(Ordering::SeqCst), 0);

    // Scoped search hits YouTube cleanly and emits youtube:video:<id>.
    let scoped = h.ndjson("/v1/search?q=ambient&in=youtube").await;
    assert_eq!(scoped.len(), 1);
    assert_eq!(scoped[0]["source"], "youtube");
    assert_eq!(scoped[0]["hits"][0]["uri"], "youtube:video:ytFixTrack1");
    assert_eq!(
        scoped[0]["hits"][0]["page"],
        "https://music.youtube.com/watch?v=ytFixTrack1"
    );
    assert_eq!(h.counts.search.load(Ordering::SeqCst), 1);

    // Pasted YouTube link opens cleanly as a playable item.
    let (st, item) = h
        .json(reqwest::Method::GET, "/v1/item/song/youtube-ytFixTrack1", None)
        .await;
    assert_eq!(st, StatusCode::OK, "{item}");
    assert_eq!(item["songs"][0]["uri"], "youtube:video:ytFixTrack1");
    let (st, src_item) = h
        .json(
            reqwest::Method::GET,
            "/v1/sources/youtube/items/ytFixTrack1",
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK, "{src_item}");
    assert_eq!(src_item["tracks"][0]["url"], "youtube:video:ytFixTrack1");

    // Stream resolves once and supports Range requests.
    let resolves_before_stream = h.counts.resolve.load(Ordering::SeqCst);
    let full = h
        .req(reqwest::Method::GET, "/v1/sources/youtube/stream/ytFixTrack1")
        .send()
        .await
        .unwrap();
    assert_eq!(full.status(), StatusCode::OK);
    assert_eq!(full.headers()[header::CONTENT_TYPE], "audio/flac");
    assert!(!full.bytes().await.unwrap().is_empty());

    let ranged = h
        .req(reqwest::Method::GET, "/v1/sources/youtube/stream/ytFixTrack1")
        .header(header::RANGE, "bytes=0-15")
        .send()
        .await
        .unwrap();
    assert_eq!(ranged.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(ranged.bytes().await.unwrap().len(), 16);
    assert_eq!(
        h.counts.resolve.load(Ordering::SeqCst),
        resolves_before_stream + 1
    );

    // WebM fallback stream caches cleanly under .webm for Range seeks without re-resolving.
    let resolves_before_webm = h.counts.resolve.load(Ordering::SeqCst);
    let webm_full = h
        .req(reqwest::Method::GET, "/v1/sources/youtube/stream/ytFixWebm__")
        .send()
        .await
        .unwrap();
    assert_eq!(webm_full.status(), StatusCode::OK);
    assert_eq!(webm_full.headers()[header::CONTENT_TYPE], "audio/webm");
    assert!(!webm_full.bytes().await.unwrap().is_empty());

    let webm_ranged = h
        .req(reqwest::Method::GET, "/v1/sources/youtube/stream/ytFixWebm__")
        .header(header::RANGE, "bytes=0-15")
        .send()
        .await
        .unwrap();
    assert_eq!(webm_ranged.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(webm_ranged.headers()[header::CONTENT_TYPE], "audio/webm");
    assert_eq!(webm_ranged.bytes().await.unwrap().len(), 16);
    assert_eq!(h.counts.resolve.load(Ordering::SeqCst), resolves_before_webm + 1);

    // Bad video id is rejected upfront.
    let bad = h
        .req(reqwest::Method::GET, "/v1/sources/youtube/stream/bad")
        .send()
        .await
        .unwrap();
    assert_eq!(bad.status(), StatusCode::BAD_REQUEST);

    // 3. Bot check / 403 refusal returns 502 with "YouTube refused..." and updates Health.
    let refused = h
        .req(reqwest::Method::GET, "/v1/sources/youtube/stream/ytFixRefuse")
        .send()
        .await
        .unwrap();
    assert_eq!(refused.status(), StatusCode::BAD_GATEWAY);
    let body: Value = refused.json().await.unwrap();
    assert!(
        body["error"].as_str().unwrap().starts_with("YouTube refused"),
        "expected refusal wording, got {body}"
    );
    let (_, st_after) = h
        .json(reqwest::Method::GET, "/v1/sources/youtube/unofficial", None)
        .await;
    assert_eq!(st_after["health"]["ok"], false);
    assert!(st_after["health"]["detail"]
        .as_str()
        .unwrap()
        .starts_with("YouTube refused"));
}

#[tokio::test]
async fn stream_ssrf_and_sha256_update_checks_and_rollback() {
    let h = Harness::new(true).await;
    h.json(
        reqwest::Method::PUT,
        "/v1/sources/youtube/enabled",
        Some(json!({ "enabled": true })),
    )
    .await;

    // 1. Even if an extractor ever returns an unapproved loopback/private IP, stream endpoint blocks it.
    let prev_origins = h.phone.youtube_override_path();
    assert!(!prev_origins.exists());
    // `127.0.0.1:9` has a different port than `mock_base`, so `parse_public_http_url` blocks it!
    let ssrf_resp = h
        .req(reqwest::Method::GET, "/v1/sources/youtube/stream/ytFixLocal_")
        .send()
        .await
        .unwrap();
    assert_eq!(ssrf_resp.status(), StatusCode::BAD_GATEWAY);
    let body: Value = ssrf_resp.json().await.unwrap();
    assert!(
        body["error"]
            .as_str()
            .unwrap()
            .contains("not one this source may fetch")
            || body["error"].as_str().unwrap().contains("non-public"),
        "unexpected SSRF error body: {body}"
    );
    assert_eq!(h.counts.audio.load(Ordering::SeqCst), 0);

    // 2. Checksum mismatch rejects update and writes nothing.
    *h.rel_state.sums_text.lock().unwrap() = format!("{}  yt-dlp\n", "0".repeat(64));
    let (st, v) = h
        .json(
            reqwest::Method::POST,
            "/v1/sources/youtube/unofficial/ytdlp",
            None,
        )
        .await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);
    assert!(v["error"].as_str().unwrap().contains("checksum"));
    assert!(!h.phone.youtube_override_path().exists());

    // 3. Non-ZIP file with valid checksum is still rejected before installing.
    let bad_zip = b"not-a-zip".to_vec();
    *h.rel_state.bundle_bytes.lock().unwrap() = bad_zip.clone();
    *h.rel_state.sums_text.lock().unwrap() = format!("{}  yt-dlp\n", sha256_hex(&bad_zip));
    let (st, v) = h
        .json(
            reqwest::Method::POST,
            "/v1/sources/youtube/unofficial/ytdlp",
            None,
        )
        .await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);
    assert!(v["error"].as_str().unwrap().contains("zipimport"));
    assert!(!h.phone.youtube_override_path().exists());

    // 4. Failed runtime swap rolls back the saved file on disk.
    let good_zip = minimal_pkzip();
    *h.rel_state.bundle_bytes.lock().unwrap() = good_zip.clone();
    *h.rel_state.sums_text.lock().unwrap() = format!("{}  yt-dlp\n", sha256_hex(&good_zip));
    h.backend.fail_override.store(true, Ordering::SeqCst);
    let (st, _) = h
        .json(
            reqwest::Method::POST,
            "/v1/sources/youtube/unofficial/ytdlp",
            None,
        )
        .await;
    assert_eq!(st, StatusCode::INTERNAL_SERVER_ERROR);
    assert!(!h.phone.youtube_override_path().exists());

    // 5. Valid PKZIP with matching SHA2-256SUMS installs with 0o600 permissions and deletes cleanly.
    h.backend.fail_override.store(false, Ordering::SeqCst);
    let (st, updated) = h
        .json(
            reqwest::Method::POST,
            "/v1/sources/youtube/unofficial/ytdlp",
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(updated["ytdlp"]["from"], "downloaded");
    assert_eq!(updated["ytdlp"]["version"], "2026.12.99");
    let ov_path = h.phone.youtube_override_path();
    assert!(ov_path.is_file());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&ov_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "zipimport bundle must be 0600 (never executable)");
    }

    let (st, reverted) = h
        .json(
            reqwest::Method::DELETE,
            "/v1/sources/youtube/unofficial/ytdlp",
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(reverted["ytdlp"]["from"], "bundled");
    assert_eq!(reverted["ytdlp"]["version"], "2026.12.12");
    assert!(!ov_path.exists());

    // 6. Turning YouTube OFF keeps an override untouched on disk without booting Python on /unofficial.
    let (st, _) = h
        .json(
            reqwest::Method::POST,
            "/v1/sources/youtube/unofficial/ytdlp",
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    h.json(
        reqwest::Method::PUT,
        "/v1/sources/youtube/enabled",
        Some(json!({ "enabled": false })),
    )
    .await;
    let ver_before = h.counts.version.load(Ordering::SeqCst);
    let (st, off_with_ov) = h
        .json(reqwest::Method::GET, "/v1/sources/youtube/unofficial", None)
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(off_with_ov["enabled"], false);
    assert_eq!(off_with_ov["ytdlp"]["from"], "downloaded");
    assert!(off_with_ov["ytdlp"]["version"].is_null());
    assert_eq!(h.counts.version.load(Ordering::SeqCst), ver_before);
}

#[tokio::test]
async fn youtube_error_status_and_collection_plus_bookmark_resolve() {
    let h = Harness::new(true).await;

    // 1. Enable YouTube and trigger a refusal -> status must report `error: ...` (matching Settings `Problem` badge).
    let (st, _) = h
        .json(
            reqwest::Method::PUT,
            "/v1/sources/youtube/enabled",
            Some(json!({ "enabled": true })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    let refuse_resp = h
        .req(reqwest::Method::GET, "/v1/sources/youtube/stream/ytFixRefuse")
        .send()
        .await
        .unwrap();
    assert_eq!(refuse_resp.status(), StatusCode::BAD_GATEWAY);

    let (st, sources) = h.json(reqwest::Method::GET, "/v1/sources", None).await;
    assert_eq!(st, StatusCode::OK);
    let yt_row = sources
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["id"] == "youtube")
        .unwrap();
    let yt_status = yt_row["status"].as_str().unwrap_or("");
    assert!(
        yt_status.starts_with("error:") && yt_status.contains("YouTube refused"),
        "refusal status should trigger UI Problem state, got: {yt_row}"
    );

    // 2. Add a YouTube watch link to a collection and check /play-from resolves YouTube playback.
    let yt_url = "https://www.youtube.com/watch?v=ytFixTrack1";
    let (st, col) = h
        .json(
            reqwest::Method::POST,
            "/v1/collections",
            Some(json!({ "name": "YT Mix", "uris": [yt_url] })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "create collection: {col}");
    let col_id = col["summary"]["id"].as_str().unwrap().to_string();

    let (st, pf) = h
        .json(
            reqwest::Method::GET,
            &format!("/v1/playlists/{col_id}/play-from"),
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        pf["items"][0]["plays_from"]["service"], "youtube",
        "play-from: {pf}"
    );
    assert_eq!(pf["items"][0]["stream_uri"], "youtube:video:ytFixTrack1");
    assert_eq!(pf["items"][0]["sources"][0]["available"], true);

    // 3. Bookmark + /discover/describe (cached_only AND uncached offline/online) resolves kind=track + playable + plays_from.
    let (st, fav) = h
        .json(
            reqwest::Method::PUT,
            "/v1/favourites",
            Some(json!({
                "uri": yt_url,
                "title": "YT Playable Track",
                "artist": "YT Artist",
                "site": "YouTube"
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "bookmark: {fav}");
    let (st, described) = h
        .json(
            reqwest::Method::POST,
            "/v1/discover/describe",
            Some(json!({ "uris": [yt_url], "cached_only": true })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(described[0]["kind"], "track", "described: {described}");
    assert_eq!(described[0]["playable"], "youtube:video:ytFixTrack1");
    assert_eq!(described[0]["plays_from"]["service"], "youtube");

    // 3b. Uncached YouTube bookmark when YouTube is enabled hydrates title via fetch_free.
    let yt_uncached = "https://www.youtube.com/watch?v=ytFixUnchd1";
    let (st, described_uncached) = h
        .json(
            reqwest::Method::POST,
            "/v1/discover/describe",
            Some(json!({ "uris": [yt_uncached], "cached_only": false })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        described_uncached[0]["kind"], "track",
        "uncached: {described_uncached}"
    );
    assert_eq!(described_uncached[0]["playable"], "youtube:video:ytFixUnchd1");
    assert_eq!(described_uncached[0]["plays_from"]["service"], "youtube");
    assert_eq!(described_uncached[0]["title"], "YT Playable Track");

    // 4. Turning YouTube OFF disables playback in collections/describe with zero backend lookups.
    h.json(
        reqwest::Method::PUT,
        "/v1/sources/youtube/enabled",
        Some(json!({ "enabled": false })),
    )
    .await;
    let resolves_before = h.counts.resolve.load(Ordering::SeqCst);
    let (st, pf_off) = h
        .json(
            reqwest::Method::GET,
            &format!("/v1/playlists/{col_id}/play-from"),
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert!(pf_off["items"][0]["plays_from"].is_null());
    assert!(pf_off["items"][0]["stream_uri"].is_null());
    assert!(pf_off["items"][0]["reason"]
        .as_str()
        .unwrap_or("")
        .contains("YouTube"));
    let (st, desc_off) = h
        .json(
            reqwest::Method::POST,
            "/v1/discover/describe",
            Some(json!({ "uris": [yt_url], "cached_only": false })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert!(desc_off[0]["plays_from"].is_null());
    assert_eq!(h.counts.resolve.load(Ordering::SeqCst), resolves_before);

    // 5. `.aab` build without YouTube backend never exposes YouTube collection/bookmark playback.
    let h_aab = Harness::new(false).await;
    let (st, col_aab) = h_aab
        .json(
            reqwest::Method::POST,
            "/v1/collections",
            Some(json!({ "name": "AAB Mix", "uris": [yt_url] })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "create aab collection: {col_aab}");
    let aab_id = col_aab["summary"]["id"].as_str().unwrap();
    let (st, pf_aab) = h_aab
        .json(
            reqwest::Method::GET,
            &format!("/v1/playlists/{aab_id}/play-from"),
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert!(pf_aab["items"][0]["plays_from"].is_null());
    assert_eq!(pf_aab["items"][0]["sources"], json!([]));
    let (st, desc_aab) = h_aab
        .json(
            reqwest::Method::POST,
            "/v1/discover/describe",
            Some(json!({ "uris": [yt_url], "cached_only": false })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(desc_aab[0]["kind"], "other");
    assert!(desc_aab[0]["playable"].is_null());
}

#[derive(Default)]
struct StallState {
    search_entered: AtomicBool,
    resolve_entries: Mutex<std::collections::HashMap<String, usize>>,
    releases: Mutex<std::collections::HashMap<String, Arc<tokio::sync::Notify>>>,
    cancels: Mutex<std::collections::HashMap<String, Cancel>>,
    audio_urls: Mutex<Vec<String>>,
}

struct BlockingBackend {
    mock_base: String,
    state: Arc<StallState>,
    release_late: Arc<AtomicBool>,
}

impl Backend for BlockingBackend {
    fn search(
        &self,
        query: &str,
        _limit: u32,
        _bases: &SearchBases,
        cancel: &Cancel,
    ) -> Result<Vec<SearchEntry>, String> {
        self.state
            .cancels
            .lock()
            .unwrap()
            .insert(format!("search:{query}"), cancel.clone());
        self.state.search_entered.store(true, Ordering::SeqCst);
        let start = std::time::Instant::now();
        while start.elapsed() < std::time::Duration::from_secs(6) {
            if cancel.is_cancelled() {
                return Err("YouTube lookup cancelled".into());
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        Ok(vec![])
    }

    fn resolve(
        &self,
        video_id: &str,
        _bases: &SearchBases,
        cancel: &Cancel,
    ) -> Result<ResolvedTrack, String> {
        *self
            .state
            .resolve_entries
            .lock()
            .unwrap()
            .entry(video_id.to_string())
            .or_insert(0) += 1;
        self.state
            .cancels
            .lock()
            .unwrap()
            .insert(video_id.to_string(), cancel.clone());
        if video_id.starts_with("ytStall") {
            let start = std::time::Instant::now();
            while start.elapsed() < std::time::Duration::from_secs(6) {
                let release_late = self
                    .state
                    .releases
                    .lock()
                    .unwrap()
                    .contains_key(&format!("late:{video_id}"));
                if release_late {
                    break;
                }
                if cancel.is_cancelled() && !self.release_late.load(Ordering::SeqCst) {
                    return Err("YouTube lookup cancelled".into());
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        }
        Ok(ResolvedTrack {
            id: video_id.into(),
            title: format!("Track {video_id}"),
            artist: Some("YT Artist".into()),
            duration_ms: Some(30_000),
            thumbnail: None,
            stream_url: format!("{}/audio/{video_id}.flac", self.mock_base),
            mime: Some("audio/flac".into()),
            ext: Some("flac".into()),
            user_agent: None,
        })
    }

    fn version(&self) -> Option<String> {
        Some("2026.12.12".into())
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn stop_skip_and_off_cancel_blocked_lookups_with_zero_audio_requests() {
    let dir = tempfile::tempdir().unwrap();
    let flac = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-audio/tests/fixtures/60_mono_audio.flac"
    ))
    .unwrap();
    let state = Arc::new(StallState::default());
    let st_audio = state.clone();
    let mock = Router::new().route(
        "/audio/{file}",
        get(move |Path(f): Path<String>| {
            let st = st_audio.clone();
            let flac = flac.clone();
            async move {
                st.audio_urls.lock().unwrap().push(f);
                (StatusCode::OK, [(header::CONTENT_TYPE, "audio/flac")], flac)
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    tokio::spawn(async move {
        let _ = axum::serve(listener, mock).await;
    });

    // Even when a blocking resolve finishes late after cancel, ZERO audio HTTP requests may go out.
    let backend = Arc::new(BlockingBackend {
        mock_base: mock_base.clone(),
        state: state.clone(),
        release_late: Arc::new(AtomicBool::new(true)),
    });
    let phone = Phone::open(Config {
        dir: dir.path().join("data"),
        cache: dir.path().join("cache"),
        version: "0.2.4-test".into(),
        pubky: None,
        tidal: TidalConf::default(),
    })
    .unwrap();
    phone.set_youtube_backend(Some(backend));
    phone.set_youtube_bases(SearchBases {
        music_base: Some(mock_base.clone()),
        web_base: Some(mock_base.clone()),
        watch_base: Some(mock_base.clone()),
        releases_base: None,
    });
    let (addr, _srv) = pm_offline::phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://{addr}");
    let http = reqwest::Client::new();

    // Enable YouTube.
    let en = http
        .put(format!("{base}/v1/sources/youtube/enabled"))
        .bearer_auth(phone.key())
        .json(&json!({"enabled": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(en.status(), StatusCode::OK);

    // 1. SKIP: stream 1 stalls on player p1 seq 1; stream 2 arrives on p1 seq 2.
    let h1 = http.clone();
    let b1 = base.clone();
    let k1 = phone.key().to_string();
    let skip_req = tokio::spawn(async move {
        h1.get(format!("{b1}/v1/sources/youtube/stream/ytStallSkip?pmp=p1&pms=1"))
            .bearer_auth(k1)
            .send()
            .await
    });
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while !state.cancels.lock().unwrap().contains_key("ytStallSkip") {
        assert!(std::time::Instant::now() < deadline, "skip resolve never entered");
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }

    // Start next song immediately while old lookup is blocked -> must skip and play next track.
    let next_resp = http
        .get(format!(
            "{base}/v1/sources/youtube/stream/ytNextPlay1?pmp=p1&pms=2"
        ))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(next_resp.status(), StatusCode::OK);

    let skip_cancel = state.cancels.lock().unwrap()["ytStallSkip"].clone();
    assert!(
        skip_cancel.is_cancelled(),
        "skipping must cancel running resolve token promptly"
    );
    // Allow stalled resolve to finish late -> ZERO audio requests for ytStallSkip!
    state
        .releases
        .lock()
        .unwrap()
        .insert("late:ytStallSkip".into(), Arc::new(tokio::sync::Notify::new()));
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), skip_req).await;
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert!(
        !state
            .audio_urls
            .lock()
            .unwrap()
            .iter()
            .any(|u| u.contains("ytStallSkip")),
        "skipped resolve must send ZERO audio requests after late resolve"
    );

    // 2. STOP: abort stream GET while resolve is stalled -> UNREAD_FOR triggers cancel, late resolve sends 0 audio.
    let h2 = http.clone();
    let b2 = base.clone();
    let k2 = phone.key().to_string();
    let stop_req = tokio::spawn(async move {
        let _ = h2
            .get(format!("{b2}/v1/sources/youtube/stream/ytStallStop?pmp=p2&pms=1"))
            .bearer_auth(k2)
            .send()
            .await;
    });
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while !state.cancels.lock().unwrap().contains_key("ytStallStop") {
        assert!(std::time::Instant::now() < deadline, "stop resolve never entered");
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    stop_req.abort();
    let stop_cancel = state.cancels.lock().unwrap()["ytStallStop"].clone();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(4);
    while !stop_cancel.is_cancelled() && std::time::Instant::now() < deadline {
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert!(
        stop_cancel.is_cancelled(),
        "stopping stream reader must cancel resolve token promptly"
    );
    state
        .releases
        .lock()
        .unwrap()
        .insert("late:ytStallStop".into(), Arc::new(tokio::sync::Notify::new()));
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert!(
        !state
            .audio_urls
            .lock()
            .unwrap()
            .iter()
            .any(|u| u.contains("ytStallStop")),
        "stopped resolve must send ZERO audio requests after late resolve"
    );

    // 3. OFF: turn YouTube off while both a stream resolve AND a search are stalled.
    let h3 = http.clone();
    let b3 = base.clone();
    let k3 = phone.key().to_string();
    let off_stream = tokio::spawn(async move {
        h3.get(format!("{b3}/v1/sources/youtube/stream/ytStallOff_?pmp=p3&pms=1"))
            .bearer_auth(k3)
            .send()
            .await
    });
    let h4 = http.clone();
    let b4 = base.clone();
    let k4 = phone.key().to_string();
    let off_search = tokio::spawn(async move {
        h4.get(format!("{b4}/v1/sources/youtube/search?q=stalled"))
            .bearer_auth(k4)
            .send()
            .await
    });
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while !state.cancels.lock().unwrap().contains_key("ytStallOff_")
        || !state.search_entered.load(Ordering::SeqCst)
    {
        assert!(std::time::Instant::now() < deadline, "off tasks never entered");
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let off_resp = http
        .put(format!("{base}/v1/sources/youtube/enabled"))
        .bearer_auth(phone.key())
        .json(&json!({"enabled": false}))
        .send()
        .await
        .unwrap();
    assert_eq!(off_resp.status(), StatusCode::OK);

    let off_cancel = state.cancels.lock().unwrap()["ytStallOff_"].clone();
    let search_cancel = state.cancels.lock().unwrap()["search:stalled"].clone();
    assert!(
        off_cancel.is_cancelled(),
        "turning YouTube off must cancel stalled stream resolve"
    );
    assert!(
        search_cancel.is_cancelled(),
        "turning YouTube off must cancel stalled search"
    );
    let sr = tokio::time::timeout(std::time::Duration::from_secs(2), off_search)
        .await
        .expect("search did not end promptly after disable");
    assert!(!sr.unwrap().unwrap().status().is_success());

    state
        .releases
        .lock()
        .unwrap()
        .insert("late:ytStallOff_".into(), Arc::new(tokio::sync::Notify::new()));
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), off_stream).await;
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert!(
        !state
            .audio_urls
            .lock()
            .unwrap()
            .iter()
            .any(|u| u.contains("ytStallOff_")),
        "disabled resolve must send ZERO audio requests after late resolve"
    );

    // 4. Serialized single-worker backend (modeling CPython GIL/worker queue): skipping song 1 while
    //    its resolve blocks on `cancel.wait_until` must free the worker immediately for song 2.
    struct SerialWorkerBackend {
        mock_base: String,
        worker: Mutex<()>,
        entered: AtomicBool,
        cancel_seen: Mutex<Option<Cancel>>,
    }
    impl Backend for SerialWorkerBackend {
        fn search(
            &self,
            _q: &str,
            _l: u32,
            _b: &SearchBases,
            _c: &Cancel,
        ) -> Result<Vec<SearchEntry>, String> {
            Ok(vec![])
        }
        fn resolve(
            &self,
            video_id: &str,
            _b: &SearchBases,
            cancel: &Cancel,
        ) -> Result<ResolvedTrack, String> {
            let _w = self.worker.lock().unwrap();
            if video_id == "ytSerStall1" {
                *self.cancel_seen.lock().unwrap() = Some(cancel.clone());
                self.entered.store(true, Ordering::SeqCst);
                let _ = cancel.wait_until(std::time::Duration::from_secs(10), || None::<()>);
                return Err("YouTube lookup cancelled".into());
            }
            Ok(ResolvedTrack {
                id: video_id.into(),
                title: "Fast Next".into(),
                artist: None,
                duration_ms: Some(10_000),
                thumbnail: None,
                stream_url: format!("{}/audio/{video_id}.flac", self.mock_base),
                mime: Some("audio/flac".into()),
                ext: Some("flac".into()),
                user_agent: None,
            })
        }
        fn version(&self) -> Option<String> {
            Some("2026.12.12".into())
        }
    }
    let ser = Arc::new(SerialWorkerBackend {
        mock_base: mock_base.clone(),
        worker: Mutex::new(()),
        entered: AtomicBool::new(false),
        cancel_seen: Mutex::new(None),
    });
    let re_on = http
        .put(format!("{base}/v1/sources/youtube/enabled"))
        .bearer_auth(phone.key())
        .json(&json!({"enabled": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(re_on.status(), StatusCode::OK);
    phone.set_youtube_backend(Some(ser.clone()));
    let h_s = http.clone();
    let b_s = base.clone();
    let k_s = phone.key().to_string();
    let _stall_h = tokio::spawn(async move {
        h_s.get(format!(
            "{b_s}/v1/sources/youtube/stream/ytSerStall1?pmp=p4&pms=1"
        ))
        .bearer_auth(k_s)
        .send()
        .await
    });
    let dl = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while !ser.entered.load(Ordering::SeqCst) {
        assert!(std::time::Instant::now() < dl);
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let next_start = std::time::Instant::now();
    let next_ok = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        http.get(format!(
            "{base}/v1/sources/youtube/stream/ytSerNext2_?pmp=p4&pms=2"
        ))
        .bearer_auth(phone.key())
        .send(),
    )
    .await
    .expect("next song held up behind cancelled serialized lookup")
    .unwrap();
    assert_eq!(next_ok.status(), StatusCode::OK);
    assert!(
        next_start.elapsed() < std::time::Duration::from_secs(2),
        "next song waited {:?} behind cancelled song",
        next_start.elapsed()
    );
    assert!(ser.cancel_seen.lock().unwrap().as_ref().unwrap().is_cancelled());
}

#[tokio::test(flavor = "multi_thread")]
async fn close_cancels_in_flight_and_late_youtube_operations_without_backend_or_audio_hits() {
    let dir = tempfile::tempdir().unwrap();
    let flac = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-audio/tests/fixtures/60_mono_audio.flac"
    ))
    .unwrap();
    let state = Arc::new(StallState::default());
    let st_audio = state.clone();
    let mock = Router::new().route(
        "/audio/{file}",
        get(move |Path(f): Path<String>| {
            let st = st_audio.clone();
            let flac = flac.clone();
            async move {
                st.audio_urls.lock().unwrap().push(f);
                (StatusCode::OK, [(header::CONTENT_TYPE, "audio/flac")], flac)
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    tokio::spawn(async move {
        let _ = axum::serve(listener, mock).await;
    });

    let backend = Arc::new(BlockingBackend {
        mock_base: mock_base.clone(),
        state: state.clone(),
        release_late: Arc::new(AtomicBool::new(false)),
    });
    let phone = Phone::open(Config {
        dir: dir.path().join("data"),
        cache: dir.path().join("cache"),
        version: "0.2.4-test".into(),
        pubky: None,
        tidal: TidalConf::default(),
    })
    .unwrap();
    phone.set_youtube_backend(Some(backend));
    phone.set_youtube_bases(SearchBases {
        music_base: Some(mock_base.clone()),
        web_base: Some(mock_base.clone()),
        watch_base: Some(mock_base.clone()),
        releases_base: None,
    });
    let (addr, srv_task) = pm_offline::phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://{addr}");
    let http = reqwest::Client::new();

    // Keep an existing connection router listener mimicking an in-flight connection task surviving
    // `srv_task.abort(); phone.close();` (as `Running::stop` in `crates/pm-desktop/src/phone.rs`).
    let late_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let late_base = format!("http://127.0.0.1:{}", late_listener.local_addr().unwrap().port());
    let late_router = pm_offline::phone::router(phone.clone());
    tokio::spawn(async move {
        let _ = axum::serve(late_listener, late_router).await;
    });

    let en = http
        .put(format!("{base}/v1/sources/youtube/enabled"))
        .bearer_auth(phone.key())
        .json(&json!({"enabled": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(en.status(), StatusCode::OK);

    // 1. In-flight blocked search and blocked stream resolve while open.
    let h_srch = http.clone();
    let b_srch = base.clone();
    let k_srch = phone.key().to_string();
    let inflight_search = tokio::spawn(async move {
        let resp = h_srch
            .get(format!("{b_srch}/v1/search?q=closeblk&in=youtube"))
            .bearer_auth(k_srch)
            .send()
            .await
            .unwrap();
        resp.text().await
    });
    let h_stm = http.clone();
    let b_stm = base.clone();
    let k_stm = phone.key().to_string();
    let inflight_stream = tokio::spawn(async move {
        h_stm
            .get(format!(
                "{b_stm}/v1/sources/youtube/stream/ytStallCls1?pmp=p9&pms=1"
            ))
            .bearer_auth(k_stm)
            .send()
            .await
    });

    let dl = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while !state.search_entered.load(Ordering::SeqCst)
        || !state.cancels.lock().unwrap().contains_key("ytStallCls1")
    {
        assert!(
            std::time::Instant::now() < dl,
            "in-flight close test never entered backend search and resolve"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }

    // Abort accept loop and close Phone mode while lookups block.
    srv_task.abort();
    phone.close();

    let close_t0 = std::time::Instant::now();
    let srch_res = tokio::time::timeout(std::time::Duration::from_secs(2), inflight_search)
        .await
        .expect("in-flight search stayed blocked after Phone::close")
        .unwrap();
    let stm_res = tokio::time::timeout(std::time::Duration::from_secs(2), inflight_stream)
        .await
        .expect("in-flight stream resolve stayed blocked after Phone::close")
        .unwrap();
    let _ = (srch_res, stm_res);
    assert!(
        close_t0.elapsed() < std::time::Duration::from_secs(2),
        "close cancellation took {:?}",
        close_t0.elapsed()
    );
    assert!(state
        .cancels
        .lock()
        .unwrap()
        .get("search:closeblk")
        .unwrap()
        .is_cancelled());
    assert!(state
        .cancels
        .lock()
        .unwrap()
        .get("ytStallCls1")
        .unwrap()
        .is_cancelled());

    // 2. Late resumed search, item lookup, and stream requests after Phone::close (while enabled
    //    remains true) must register-and-cancel without invoking backend search/resolve or audio HTTP.
    let late_search = http
        .get(format!("{late_base}/v1/search?q=lateClose&in=youtube"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    let _ = late_search.text().await;

    let late_item = http
        .get(format!("{late_base}/v1/item/song/youtube-ytLateClose"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_ne!(late_item.status(), StatusCode::OK);

    let late_stream = http
        .get(format!(
            "{late_base}/v1/sources/youtube/stream/ytLateClose?pmp=p9&pms=2"
        ))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_ne!(late_stream.status(), StatusCode::OK);

    assert!(
        !state.cancels.lock().unwrap().contains_key("search:lateClose"),
        "late search after Phone::close must not call backend.search"
    );
    assert_eq!(
        *state
            .resolve_entries
            .lock()
            .unwrap()
            .get("ytLateClose")
            .unwrap_or(&0),
        0,
        "late item/stream after Phone::close must not call backend.resolve"
    );
    assert!(
        state.audio_urls.lock().unwrap().is_empty(),
        "unexpected audio HTTP requests: {:?}",
        *state.audio_urls.lock().unwrap()
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn pre_close_requests_paused_before_registration_do_not_run_after_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let flac = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-audio/tests/fixtures/60_mono_audio.flac"
    ))
    .unwrap();
    let state = Arc::new(StallState::default());
    let st_audio = state.clone();
    let mock = Router::new().route(
        "/audio/{file}",
        get(move |Path(f): Path<String>| {
            let st = st_audio.clone();
            let flac = flac.clone();
            async move {
                st.audio_urls.lock().unwrap().push(f);
                (StatusCode::OK, [(header::CONTENT_TYPE, "audio/flac")], flac)
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    tokio::spawn(async move {
        let _ = axum::serve(listener, mock).await;
    });

    let backend = Arc::new(BlockingBackend {
        mock_base: mock_base.clone(),
        state: state.clone(),
        release_late: Arc::new(AtomicBool::new(false)),
    });
    let phone = Phone::open(Config {
        dir: dir.path().join("data"),
        cache: dir.path().join("cache"),
        version: "0.2.4-test".into(),
        pubky: None,
        tidal: TidalConf::default(),
    })
    .unwrap();
    phone.set_youtube_backend(Some(backend));
    phone.set_youtube_bases(SearchBases {
        music_base: Some(mock_base.clone()),
        web_base: Some(mock_base.clone()),
        watch_base: Some(mock_base.clone()),
        releases_base: None,
    });

    // Dedicated router mimicking existing connection tasks surviving `srv_task.abort(); phone.close();`.
    let conn_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let conn_base = format!("http://127.0.0.1:{}", conn_listener.local_addr().unwrap().port());
    let conn_router = pm_offline::phone::router(phone.clone());
    tokio::spawn(async move {
        let _ = axum::serve(conn_listener, conn_router).await;
    });

    let (addr, srv_task) = pm_offline::phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://{addr}");
    let http = reqwest::Client::new();
    let en = http
        .put(format!("{base}/v1/sources/youtube/enabled"))
        .bearer_auth(phone.key())
        .json(&json!({"enabled": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(en.status(), StatusCode::OK);

    // Pause search, item, and stream handlers right after passing handler entry / enablement
    // checks and right before register_youtube_op.
    let hook = pm_offline::phone::YoutubePreRegisterHook::new();
    phone.set_youtube_pre_register_hook(Some(hook.clone()));

    let h_srch = http.clone();
    let c_srch = conn_base.clone();
    let k_srch = phone.key().to_string();
    let pre_search = tokio::spawn(async move {
        h_srch
            .get(format!("{c_srch}/v1/search?q=reopenSrch&in=youtube"))
            .bearer_auth(k_srch)
            .send()
            .await
            .unwrap()
            .text()
            .await
    });
    let h_itm = http.clone();
    let c_itm = conn_base.clone();
    let k_itm = phone.key().to_string();
    let pre_item = tokio::spawn(async move {
        h_itm
            .get(format!("{c_itm}/v1/item/song/youtube-ytReopenItm"))
            .bearer_auth(k_itm)
            .send()
            .await
    });
    let h_stm = http.clone();
    let c_stm = conn_base.clone();
    let k_stm = phone.key().to_string();
    let pre_stream = tokio::spawn(async move {
        h_stm
            .get(format!(
                "{c_stm}/v1/sources/youtube/stream/ytReopenStm?pmp=p1&pms=1"
            ))
            .bearer_auth(k_stm)
            .send()
            .await
    });

    tokio::time::timeout(std::time::Duration::from_secs(3), hook.wait_entered(3))
        .await
        .expect("pre-close handlers never reached pre-registration pause");

    // Rapid close followed immediately by reopen via serve() before the paused requests resume.
    srv_task.abort();
    phone.close();
    let (new_addr, new_srv) = pm_offline::phone::serve(phone.clone()).await.unwrap();
    assert!(!phone.closed());

    // Clear the hook for subsequent fresh requests, then release the 3 pre-close requests.
    phone.set_youtube_pre_register_hook(None);
    hook.release();

    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), pre_search)
        .await
        .expect("pre-close search hung after reopen")
        .unwrap();
    let itm_resp = tokio::time::timeout(std::time::Duration::from_secs(2), pre_item)
        .await
        .expect("pre-close item hung after reopen")
        .unwrap()
        .unwrap();
    let stm_resp = tokio::time::timeout(std::time::Duration::from_secs(2), pre_stream)
        .await
        .expect("pre-close stream hung after reopen")
        .unwrap()
        .unwrap();
    assert_ne!(itm_resp.status(), StatusCode::OK);
    assert_ne!(stm_resp.status(), StatusCode::OK);

    assert!(
        !state.cancels.lock().unwrap().contains_key("search:reopenSrch"),
        "pre-close search must not run backend.search after close+reopen"
    );
    assert_eq!(
        *state
            .resolve_entries
            .lock()
            .unwrap()
            .get("ytReopenItm")
            .unwrap_or(&0),
        0,
        "pre-close item must not run backend.resolve after close+reopen"
    );
    assert_eq!(
        *state
            .resolve_entries
            .lock()
            .unwrap()
            .get("ytReopenStm")
            .unwrap_or(&0),
        0,
        "pre-close stream must not run backend.resolve after close+reopen"
    );
    assert!(
        state.audio_urls.lock().unwrap().is_empty(),
        "pre-close stream must not request audio HTTP after close+reopen: {:?}",
        *state.audio_urls.lock().unwrap()
    );

    // A fresh request made AFTER reopen runs normally.
    let fresh_stream = http
        .get(format!(
            "http://{new_addr}/v1/sources/youtube/stream/ytFreshOpen?pmp=p1&pms=2"
        ))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(fresh_stream.status(), StatusCode::OK);
    new_srv.abort();
    phone.close();
}

#[tokio::test(flavor = "multi_thread")]
async fn pre_close_describe_chunks_do_not_run_later_chunks_after_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(StallState::default());
    let backend = Arc::new(BlockingBackend {
        mock_base: "http://127.0.0.1:9".into(),
        state: state.clone(),
        release_late: Arc::new(AtomicBool::new(false)),
    });
    let phone = Phone::open(Config {
        dir: dir.path().join("data"),
        cache: dir.path().join("cache"),
        version: "0.2.4-test".into(),
        pubky: None,
        tidal: TidalConf::default(),
    })
    .unwrap();
    phone.set_youtube_backend(Some(backend));

    // Dedicated router mimicking existing connection tasks surviving `srv_task.abort(); phone.close();`.
    let conn_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let conn_base = format!("http://127.0.0.1:{}", conn_listener.local_addr().unwrap().port());
    let conn_router = pm_offline::phone::router(phone.clone());
    tokio::spawn(async move {
        let _ = axum::serve(conn_listener, conn_router).await;
    });

    let (addr, srv_task) = pm_offline::phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://{addr}");
    let http = reqwest::Client::new();
    let en = http
        .put(format!("{base}/v1/sources/youtube/enabled"))
        .bearer_auth(phone.key())
        .json(&json!({"enabled": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(en.status(), StatusCode::OK);

    // 6 uncached YouTube watch links span 2 chunks (CONCURRENCY = 4 in describe::fetch_service):
    // chunk 1 stalls inside backend.resolve; chunk 2 must never invoke backend.resolve after reopen.
    let chunk1_ids = ["ytStallD001", "ytStallD002", "ytStallD003", "ytStallD004"];
    let chunk2_ids = ["ytNextChnk5", "ytNextChnk6"];
    let uris: Vec<String> = chunk1_ids
        .iter()
        .chain(chunk2_ids.iter())
        .map(|id| format!("https://www.youtube.com/watch?v={id}"))
        .collect();

    let h_desc = http.clone();
    let c_desc = conn_base.clone();
    let k_desc = phone.key().to_string();
    let pre_describe = tokio::spawn(async move {
        h_desc
            .post(format!("{c_desc}/v1/discover/describe"))
            .bearer_auth(k_desc)
            .json(&json!({ "uris": uris, "cached_only": false }))
            .send()
            .await
    });

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        let entered_all = {
            let cancels = state.cancels.lock().unwrap();
            chunk1_ids.iter().all(|id| cancels.contains_key(*id))
        };
        if entered_all {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "chunk 1 describe items never entered backend.resolve: {:?}",
            state.cancels.lock().unwrap().keys().collect::<Vec<_>>()
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }

    srv_task.abort();
    phone.close();
    let (new_addr, new_srv) = pm_offline::phone::serve(phone.clone()).await.unwrap();
    assert!(!phone.closed());

    let pre_resp = tokio::time::timeout(std::time::Duration::from_secs(3), pre_describe)
        .await
        .expect("pre-close describe hung after reopen")
        .unwrap()
        .unwrap();
    assert_eq!(pre_resp.status(), StatusCode::OK);

    for id in chunk2_ids {
        assert_eq!(
            *state.resolve_entries.lock().unwrap().get(id).unwrap_or(&0),
            0,
            "chunk 2 item {id} must not invoke backend.resolve after close+reopen"
        );
    }

    // Fresh describe after reopen resolves normally.
    let fresh_desc = http
        .post(format!("http://{new_addr}/v1/discover/describe"))
        .bearer_auth(phone.key())
        .json(&json!({
            "uris": ["https://www.youtube.com/watch?v=ytFreshDesc"],
            "cached_only": false,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(fresh_desc.status(), StatusCode::OK);
    let fresh_body: Value = fresh_desc.json().await.unwrap();
    assert_eq!(fresh_body[0]["title"], "Track ytFreshDesc");

    new_srv.abort();
    phone.close();
}

#[tokio::test(flavor = "multi_thread")]
async fn pre_close_collection_play_from_buffered_hydration_does_not_run_after_reopen_or_poison_cache() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(StallState::default());
    let backend = Arc::new(BlockingBackend {
        mock_base: "http://127.0.0.1:9".into(),
        state: state.clone(),
        release_late: Arc::new(AtomicBool::new(false)),
    });
    let phone = Phone::open(Config {
        dir: dir.path().join("data"),
        cache: dir.path().join("cache"),
        version: "0.2.4-test".into(),
        pubky: None,
        tidal: TidalConf::default(),
    })
    .unwrap();
    phone.set_youtube_backend(Some(backend));

    // Dedicated router mimicking existing connection tasks surviving `srv_task.abort(); phone.close();`.
    let conn_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let conn_base = format!("http://127.0.0.1:{}", conn_listener.local_addr().unwrap().port());
    let conn_router = pm_offline::phone::router(phone.clone());
    tokio::spawn(async move {
        let _ = axum::serve(conn_listener, conn_router).await;
    });

    let (addr, srv_task) = pm_offline::phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://{addr}");
    let http = reqwest::Client::new();
    let en = http
        .put(format!("{base}/v1/sources/youtube/enabled"))
        .bearer_auth(phone.key())
        .json(&json!({"enabled": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(en.status(), StatusCode::OK);

    // 10 uncached YouTube watch links exceed `buffer_unordered(8)` concurrency in
    // `collections::hydrate_service_tracks_bounded`: wave 1 (8) stalls in `backend.resolve`;
    // wave 2 (2) must not invoke `backend.resolve` after close+reopen.
    let wave1_ids = [
        "ytStallB001",
        "ytStallB002",
        "ytStallB003",
        "ytStallB004",
        "ytStallB005",
        "ytStallB006",
        "ytStallB007",
        "ytStallB008",
    ];
    let wave2_ids = ["ytWave2Br09", "ytWave2Br10"];
    let uris: Vec<String> = wave1_ids
        .iter()
        .chain(wave2_ids.iter())
        .map(|id| format!("https://www.youtube.com/watch?v={id}"))
        .collect();
    let col_resp = http
        .post(format!("{base}/v1/collections"))
        .bearer_auth(phone.key())
        .json(&json!({ "name": "YT Wave Test", "uris": uris }))
        .send()
        .await
        .unwrap();
    assert_eq!(col_resp.status(), StatusCode::OK);
    let col_body: Value = col_resp.json().await.unwrap();
    let col_id = col_body["summary"]["id"].as_str().unwrap().to_string();

    let h_pf = http.clone();
    let c_pf = conn_base.clone();
    let k_pf = phone.key().to_string();
    let col_id_c = col_id.clone();
    let pre_play_from = tokio::spawn(async move {
        h_pf.get(format!("{c_pf}/v1/playlists/{col_id_c}/play-from"))
            .bearer_auth(k_pf)
            .send()
            .await
    });

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        let entered_all = {
            let cancels = state.cancels.lock().unwrap();
            wave1_ids.iter().all(|id| cancels.contains_key(*id))
        };
        if entered_all {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "wave 1 play-from items never entered backend.resolve: {:?}",
            state.cancels.lock().unwrap().keys().collect::<Vec<_>>()
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }

    srv_task.abort();
    phone.close();
    let (new_addr, new_srv) = pm_offline::phone::serve(phone.clone()).await.unwrap();
    assert!(!phone.closed());

    let pre_resp = tokio::time::timeout(std::time::Duration::from_secs(3), pre_play_from)
        .await
        .expect("pre-close play-from hung after reopen")
        .unwrap()
        .unwrap();
    assert_eq!(pre_resp.status(), StatusCode::OK);

    for id in wave2_ids {
        assert_eq!(
            *state.resolve_entries.lock().unwrap().get(id).unwrap_or(&0),
            0,
            "wave 2 item {id} must not invoke backend.resolve after close+reopen"
        );
    }

    // Release stalled ids for the fresh post-reopen request: cancelled pre-close lookups must NOT
    // poison `track_cache` with negative entries, so every track hydrates cleanly after reopen.
    {
        let mut rel = state.releases.lock().unwrap();
        for id in wave1_ids {
            rel.insert(format!("late:{id}"), Arc::new(tokio::sync::Notify::new()));
        }
    }
    let fresh_pf = http
        .get(format!("http://{new_addr}/v1/playlists/{col_id}/play-from"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(fresh_pf.status(), StatusCode::OK);
    let fresh_body: Value = fresh_pf.json().await.unwrap();
    assert_eq!(fresh_body["items"][0]["title"], "Track ytStallB001");
    assert_eq!(fresh_body["items"][8]["title"], "Track ytWave2Br09");

    new_srv.abort();
    phone.close();
}
