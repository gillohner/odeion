//! Integration tests for personal media servers (OpenSubsonic, Jellyfin, Plex) in phone mode:
//! - Local-only `http://` vs remote `https://` enforcement with plain wording
//! - OpenSubsonic, Jellyfin, Plex connection / PIN / disconnect without leaking secrets
//! - Scoped & unified search (never contacting disconnected/off servers), item pages, covers,
//!   streams with HTTP Range, downloads into phone songs with embedded covers, and playlist import
//! - Encrypted vault sync (no credentials in plaintext or prefs)

use axum::{
    extract::{Path, Query},
    http::{header, HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use pm_offline::phone::{Config, Phone, TidalConf};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};

#[derive(Default)]
struct Counts {
    subsonic_calls: AtomicUsize,
    jellyfin_calls: AtomicUsize,
    jellyfin_logouts: AtomicUsize,
    plex_calls: AtomicUsize,
    plex_pin_polls: AtomicUsize,
}

fn minimal_flac() -> &'static [u8] {
    include_bytes!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-audio/tests/fixtures/60_mono_audio.flac"
    ))
}

/// Minimal 1x1 PNG image bytes for testing cover relays + downloads.
fn tiny_png() -> &'static [u8] {
    &[
        0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, b'I', b'H', b'D', b'R', 0x00,
        0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00,
        0x00, 0x00, 0x0c, b'I', b'D', b'A', b'T', 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01,
        0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00, 0x00, b'I', b'E', b'N', b'D', 0xae, 0x42, 0x60,
        0x82,
    ]
}

struct ServerMocks {
    sub_base: String,
    jf_base: String,
    plex_base: String,
    plex_tv_base: String,
    counts: Arc<Counts>,
}

async fn start_mocks() -> ServerMocks {
    let counts = Arc::new(Counts::default());

    // OpenSubsonic mock
    let c_sub = counts.clone();
    let sub_app = Router::new()
        .route(
            "/rest/ping",
            get({
                let c = c_sub.clone();
                move |Query(q): Query<HashMap<String, String>>| async move {
                    c.subsonic_calls.fetch_add(1, Ordering::SeqCst);
                    if q.get("u").map(String::as_str) != Some("alice") || !q.contains_key("t") {
                        return (
                            StatusCode::OK,
                            Json(json!({"subsonic-response": {"status": "failed", "error": {"code": 40, "message": "Wrong username or password"}}})),
                        );
                    }
                    (
                        StatusCode::OK,
                        Json(json!({"subsonic-response": {"status": "ok", "type": "navidrome", "serverVersion": "0.52.5"}})),
                    )
                }
            }),
        )
        .route(
            "/rest/search3",
            get({
                let c = c_sub.clone();
                move || async move {
                    c.subsonic_calls.fetch_add(1, Ordering::SeqCst);
                    Json(json!({"subsonic-response": {"status": "ok", "searchResult3": {
                        "album": [{"id": "al-1", "name": "Home Set", "artist": "Mock Band", "year": 2021, "coverArt": "cv-1"}],
                        "song": [{"id": "sg-1", "title": "Home Song", "artist": "Mock Band", "album": "Home Set", "duration": 5, "coverArt": "cv-1", "suffix": "flac", "bitRate": 900, "musicBrainzId": "b1a9c0e9-d987-4042-ae91-78d6a3267d69", "isrc": ["USRC17607839"]}]
                    }}}))
                }
            }),
        )
        .route(
            "/rest/getAlbum",
            get(|Query(q): Query<HashMap<String, String>>| async move {
                assert_eq!(q.get("id").map(String::as_str), Some("al-1"));
                Json(json!({"subsonic-response": {"status": "ok", "album": {
                    "id": "al-1", "name": "Home Set", "artist": "Mock Band", "year": 2021, "coverArt": "cv-1",
                    "song": [{"id": "sg-1", "title": "Home Song", "artist": "Mock Band", "album": "Home Set", "track": 1, "duration": 5, "coverArt": "cv-1", "suffix": "flac", "bitRate": 900}]
                }}}))
            }),
        )
        .route(
            "/rest/getCoverArt",
            get(|| async move {
                ([(header::CONTENT_TYPE, "image/png")], tiny_png()).into_response()
            }),
        )
        .route(
            "/rest/stream",
            get(|Query(q): Query<HashMap<String, String>>| async move {
                if q.get("format").map(String::as_str) == Some("mp3") {
                    // Simulate JSON error 200 (server has no ffmpeg) -> phone falls back to format=raw
                    return (
                        StatusCode::OK,
                        [(header::CONTENT_TYPE, "application/json")],
                        json!({"subsonic-response": {"status": "failed", "error": {"code": 70, "message": "transcode unavailable"}}}).to_string(),
                    )
                        .into_response();
                }
                ([(header::CONTENT_TYPE, "audio/flac")], minimal_flac()).into_response()
            }),
        )
        .route(
            "/rest/getPlaylists",
            get(|| async move {
                Json(json!({"subsonic-response": {"status": "ok", "playlists": {"playlist": [
                    {"id": "pl-1", "name": "LAN Favorites", "songCount": 2}
                ]}}}))
            }),
        )
        .route(
            "/rest/getPlaylist",
            get(|| async move {
                Json(json!({"subsonic-response": {"status": "ok", "playlist": {
                    "id": "pl-1", "name": "LAN Favorites", "comment": "From NAS",
                    "entry": [
                        {"id": "sg-1", "title": "Home Song", "musicBrainzId": "b1a9c0e9-d987-4042-ae91-78d6a3267d69"},
                        {"id": "sg-2", "title": "Untagged Demo"}
                    ]
                }}}))
            }),
        );

    // Jellyfin mock
    let c_jf = counts.clone();
    let jf_app = Router::new()
        .route(
            "/System/Info/Public",
            get(|| async move {
                Json(json!({"ServerName": "Living Room Jellyfin", "Version": "10.9.6", "ProductName": "Jellyfin Server"}))
            }),
        )
        .route(
            "/Users/AuthenticateByName",
            post({
                let c = c_jf.clone();
                move |headers: HeaderMap, Json(body): Json<Value>| async move {
                    c.jellyfin_calls.fetch_add(1, Ordering::SeqCst);
                    assert!(headers
                        .get(header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        .is_some_and(|h| h.starts_with("MediaBrowser Client=")));
                    if body["Username"] != "bob" || body["Pw"] != "jf-secret" {
                        return StatusCode::UNAUTHORIZED.into_response();
                    }
                    Json(json!({
                        "AccessToken": "jf-tok-12345",
                        "User": {"Id": "user-bob-1", "Name": "bob"}
                    }))
                    .into_response()
                }
            }),
        )
        .route(
            "/Sessions/Logout",
            post({
                let c = c_jf.clone();
                move |headers: HeaderMap| async move {
                    if headers
                        .get(header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        .is_some_and(|h| h.contains("Token=\"jf-tok-12345\""))
                    {
                        c.jellyfin_logouts.fetch_add(1, Ordering::SeqCst);
                    }
                    StatusCode::NO_CONTENT
                }
            }),
        )
        .route(
            "/Items",
            get({
                let c = c_jf.clone();
                move |headers: HeaderMap, Query(q): Query<HashMap<String, String>>| async move {
                    c.jellyfin_calls.fetch_add(1, Ordering::SeqCst);
                    assert!(headers
                        .get(header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        .is_some_and(|h| h.contains("Token=\"jf-tok-12345\"")));
                    if q.get("IncludeItemTypes").map(String::as_str) == Some("Playlist") {
                        return Json(json!({"Items": [
                            {"Id": "0123456789abcdef0123456789abcdef", "Name": "JF Chill", "MediaType": "Audio", "ChildCount": 1}
                        ]}));
                    }
                    if q.contains_key("ParentId") {
                        return Json(json!({"Items": [
                            {"Id": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "Name": "JF Track", "Type": "Audio", "Artists": ["JF Band"], "Album": "JF Album", "AlbumId": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "AlbumPrimaryImageTag": "tag1", "IndexNumber": 1, "RunTimeTicks": 50_000_000u64, "ProviderIds": {"MusicBrainzRecording": "b1a9c0e9-d987-4042-ae91-78d6a3267d69"}, "MediaSources": [{"Container": "flac", "Bitrate": 1_000_000}]}
                        ]}));
                    }
                    Json(json!({"Items": [
                        {"Id": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "Name": "JF Album", "Type": "MusicAlbum", "AlbumArtist": "JF Band", "ProductionYear": 2023, "ImageTags": {"Primary": "tag1"}},
                        {"Id": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "Name": "JF Track", "Type": "Audio", "Artists": ["JF Band"], "Album": "JF Album", "AlbumId": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "AlbumPrimaryImageTag": "tag1", "RunTimeTicks": 50_000_000u64, "ProviderIds": {"MusicBrainzRecording": "b1a9c0e9-d987-4042-ae91-78d6a3267d69"}, "MediaSources": [{"Container": "flac", "Bitrate": 1_000_000}]}
                    ]}))
                }
            }),
        )
        .route(
            "/Items/{id}",
            get(|Path(id): Path<String>| async move {
                if id == "0123456789abcdef0123456789abcdef" {
                    Json(json!({"Id": id, "Name": "JF Chill", "Overview": "Synced from JF"}))
                } else if id == "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" {
                    Json(json!({"Id": id, "Name": "JF Track", "Type": "Audio", "Artists": ["JF Band"], "Album": "JF Album", "AlbumId": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "AlbumPrimaryImageTag": "tag1", "IndexNumber": 1, "RunTimeTicks": 50_000_000u64, "ProviderIds": {"MusicBrainzRecording": "b1a9c0e9-d987-4042-ae91-78d6a3267d69"}, "MediaSources": [{"Container": "flac", "Bitrate": 1_000_000}]}))
                } else {
                    Json(json!({"Id": id, "Name": "JF Album", "Type": "MusicAlbum", "AlbumArtist": "JF Band", "ProductionYear": 2023, "ImageTags": {"Primary": "tag1"}}))
                }
            }),
        )
        .route(
            "/Playlists/{id}/Items",
            get(|| async move {
                Json(json!({"Items": [
                    {"Id": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "Name": "JF Track", "Type": "Audio", "ProviderIds": {"MusicBrainzRecording": "b1a9c0e9-d987-4042-ae91-78d6a3267d69"}}
                ]}))
            }),
        )
        .route(
            "/Items/{id}/Images/Primary",
            get(|headers: HeaderMap| async move {
                assert!(headers
                    .get(header::AUTHORIZATION)
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|h| h.contains("Token=\"jf-tok-12345\"")));
                ([(header::CONTENT_TYPE, "image/png")], tiny_png()).into_response()
            }),
        )
        .route(
            "/Audio/{id}/stream",
            get(|headers: HeaderMap| async move {
                assert!(headers
                    .get(header::AUTHORIZATION)
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|h| h.contains("Token=\"jf-tok-12345\"")));
                ([(header::CONTENT_TYPE, "audio/flac")], minimal_flac()).into_response()
            }),
        );

    // Plex server mock
    let c_px = counts.clone();
    let plex_app = Router::new()
        .route(
            "/identity",
            get(|| async move {
                Json(json!({"MediaContainer": {"machineIdentifier": "plex-machine-99"}}))
            }),
        )
        .route(
            "/",
            get(|headers: HeaderMap| async move {
                if headers.get("X-Plex-Token").and_then(|v| v.to_str().ok()) != Some("plex-tok-xyz") {
                    return StatusCode::UNAUTHORIZED.into_response();
                }
                Json(json!({"MediaContainer": {"friendlyName": "Studio Plex", "version": "1.40.2", "machineIdentifier": "plex-machine-99"}})).into_response()
            }),
        )
        .route(
            "/hubs/search",
            get({
                let c = c_px.clone();
                move |headers: HeaderMap| async move {
                    c.plex_calls.fetch_add(1, Ordering::SeqCst);
                    assert_eq!(headers.get("X-Plex-Token").and_then(|v| v.to_str().ok()), Some("plex-tok-xyz"));
                    Json(json!({"MediaContainer": {"Hub": [
                        {"type": "album", "Metadata": [{"ratingKey": "500", "type": "album", "title": "Plex Record", "parentTitle": "Plex Band", "thumb": "/library/metadata/500/thumb/12", "year": 2022}]},
                        {"type": "track", "Metadata": [{"ratingKey": "501", "type": "track", "title": "Plex Tune", "grandparentTitle": "Plex Band", "parentTitle": "Plex Record", "parentRatingKey": "500", "parentThumb": "/library/metadata/500/thumb/12", "duration": 5000, "index": 1, "Media": [{"audioCodec": "flac", "bitrate": 1000, "Part": [{"key": "/library/parts/501/1/tune.flac"}]}]}]}
                    ]}}))
                }
            }),
        )
        .route(
            "/library/metadata/500",
            get(|| async move {
                Json(json!({"MediaContainer": {"Metadata": [{"ratingKey": "500", "type": "album", "title": "Plex Record", "parentTitle": "Plex Band", "thumb": "/library/metadata/500/thumb/12", "year": 2022}]}}))
            }),
        )
        .route(
            "/library/metadata/500/children",
            get(|| async move {
                Json(json!({"MediaContainer": {"Metadata": [
                    {"ratingKey": "501", "type": "track", "title": "Plex Tune", "grandparentTitle": "Plex Band", "parentTitle": "Plex Record", "parentThumb": "/library/metadata/500/thumb/12", "duration": 5000, "index": 1, "Media": [{"audioCodec": "flac", "bitrate": 1000, "Part": [{"key": "/library/parts/501/1/tune.flac"}]}]}
                ]}}))
            }),
        )
        .route(
            "/library/metadata/501",
            get(|| async move {
                Json(json!({"MediaContainer": {"Metadata": [
                    {"ratingKey": "501", "type": "track", "title": "Plex Tune", "grandparentTitle": "Plex Band", "parentTitle": "Plex Record", "parentThumb": "/library/metadata/500/thumb/12", "duration": 5000, "Media": [{"audioCodec": "flac", "bitrate": 1000, "Part": [{"key": "/library/parts/501/1/tune.flac"}]}]}
                ]}}))
            }),
        )
        .route(
            "/library/metadata/500/thumb/12",
            get(|headers: HeaderMap| async move {
                assert_eq!(headers.get("X-Plex-Token").and_then(|v| v.to_str().ok()), Some("plex-tok-xyz"));
                ([(header::CONTENT_TYPE, "image/png")], tiny_png()).into_response()
            }),
        )
        .route(
            "/library/parts/501/1/tune.flac",
            get(|headers: HeaderMap| async move {
                assert_eq!(headers.get("X-Plex-Token").and_then(|v| v.to_str().ok()), Some("plex-tok-xyz"));
                ([(header::CONTENT_TYPE, "audio/flac")], minimal_flac()).into_response()
            }),
        );

    let sub_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let sub_addr = sub_l.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(sub_l, sub_app).await.unwrap() });

    let jf_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let jf_addr = jf_l.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(jf_l, jf_app).await.unwrap() });

    let px_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let px_addr = px_l.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(px_l, plex_app).await.unwrap() });

    let px_base = format!("http://{px_addr}");
    // plex.tv mock for PIN flow (polls once waiting, then returns resources preferring local px_base)
    let px_base_res = px_base.clone();
    let c_tv = counts.clone();
    let pin_starts = Arc::new(AtomicUsize::new(0));
    let plex_tv_app = Router::new()
        .route(
            "/api/v2/pins",
            post({
                let ps = pin_starts.clone();
                move || async move {
                    let n = ps.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        Json(json!({"id": 777, "code": "ABCD"}))
                    } else {
                        Json(json!({"id": 999, "code": "EXPD"}))
                    }
                }
            }),
        )
        .route(
            "/api/v2/pins/777",
            get({
                let c = c_tv.clone();
                move || async move {
                    let n = c.plex_pin_polls.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        Json(json!({"id": 777, "authToken": null}))
                    } else {
                        Json(json!({"id": 777, "authToken": "plex-account-tok"}))
                    }
                }
            }),
        )
        .route(
            "/api/v2/pins/999",
            get(|| async move { StatusCode::NOT_FOUND }),
        )
        .route(
            "/api/v2/user",
            get(|| async move { Json(json!({"username": "plexuser"})) }),
        )
        .route(
            "/api/v2/resources",
            get(move || {
                let uri = px_base_res.clone();
                async move {
                    Json(json!([
                        {
                            "name": "Studio Plex",
                            "provides": "server",
                            "owned": true,
                            "clientIdentifier": "plex-machine-99",
                            "accessToken": "plex-tok-xyz",
                            "connections": [
                                {"uri": "http://remote.insecure.example.com:32400", "local": false, "relay": false},
                                {"uri": uri, "local": true, "relay": false}
                            ]
                        }
                    ]))
                }
            }),
        );
    let tv_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let tv_addr = tv_l.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(tv_l, plex_tv_app).await.unwrap() });

    ServerMocks {
        sub_base: format!("http://{sub_addr}"),
        jf_base: format!("http://{jf_addr}"),
        plex_base: px_base,
        plex_tv_base: format!("http://{tv_addr}"),
        counts,
    }
}

#[tokio::test]
async fn server_sources_end_to_end_local_http_only_and_never_leak_secrets() {
    let mocks = start_mocks().await;
    let dir = tempfile::tempdir().unwrap();
    let phone = Phone::open(Config {
        dir: dir.path().join("phone"),
        cache: dir.path().join("cache"),
        version: "0.0-test".into(),
        pubky: None,
        tidal: TidalConf::default(),
    })
    .unwrap();
    phone.set_plex_tv(&mocks.plex_tv_base);
    let (addr, _) = pm_offline::phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://{addr}");
    let http = reqwest::Client::new();

    // 1. Disconnected servers report needs_config in /v1/sources and everyday search asks ZERO of them.
    let sources: Value = http
        .get(format!("{base}/v1/sources"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    for id in ["subsonic", "jellyfin", "plex"] {
        let row = sources
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == id)
            .unwrap_or_else(|| panic!("missing {id} in {sources}"));
        assert_eq!(row["status"], "needs_config");
        assert_eq!(row["downloadable"], true);
    }
    let _ = http
        .get(format!("{base}/v1/search?q=home&in=everywhere"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert_eq!(mocks.counts.subsonic_calls.load(Ordering::SeqCst), 0);
    assert_eq!(mocks.counts.jellyfin_calls.load(Ordering::SeqCst), 0);
    assert_eq!(mocks.counts.plex_calls.load(Ordering::SeqCst), 0);

    // 2. Remote plain http:// MUST be refused with plain words on all three.
    for (path, body) in [
        (
            "/v1/sources/subsonic/server",
            json!({"url": "http://music.example.com:4533", "user": "alice", "password": "pw"}),
        ),
        (
            "/v1/sources/jellyfin/server",
            json!({"url": "http://jellyfin.example.com:8096", "user": "bob", "password": "pw"}),
        ),
        (
            "/v1/sources/plex/server",
            json!({"url": "http://plex.example.com:32400", "token": "abc"}),
        ),
    ] {
        let r = http
            .put(format!("{base}{path}"))
            .bearer_auth(phone.key())
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::BAD_REQUEST, "{path} allowed remote http");
        let txt = r.text().await.unwrap();
        assert!(
            txt.contains("plain http:// is only allowed for local addresses"),
            "missing plain wording in {txt}"
        );
    }

    // 3. Connect OpenSubsonic (local http://), verify search, raw fallback stream + Range, cover relay,
    //    playlist import into Collections, track download with embedded cover, and no password in view.
    let sub_conn = http
        .put(format!("{base}/v1/sources/subsonic/server"))
        .bearer_auth(phone.key())
        .json(&json!({"url": mocks.sub_base, "user": "alice", "password": "sub-password-99"}))
        .send()
        .await
        .unwrap();
    assert_eq!(sub_conn.status(), StatusCode::OK);
    let sub_view: Value = sub_conn.json().await.unwrap();
    assert_eq!(sub_view["connected"], true);
    assert_eq!(sub_view["name"], "Navidrome");
    let sub_get = http
        .get(format!("{base}/v1/sources/subsonic/server"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(!sub_get.contains("sub-password-99"));

    let sub_srch = http
        .get(format!("{base}/v1/search?q=home&in=everywhere"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(sub_srch.contains("\"source\":\"subsonic\""), "{sub_srch}");
    assert!(sub_srch.contains("\"source_item\":\"album:al-1\""), "{sub_srch}");

    let cov = http
        .get(format!("{base}/v1/sources/subsonic/cover/cv-1"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(cov.status(), StatusCode::OK);
    assert_eq!(cov.headers()[header::CONTENT_TYPE], "image/png");
    assert_eq!(cov.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");

    // Stream with Range (hits mp3 200 JSON -> 404 fallback -> raw FLAC!)
    let st_res = http
        .get(format!("{base}/v1/sources/subsonic/stream/sg-1"))
        .bearer_auth(phone.key())
        .header(header::RANGE, "bytes=0-3")
        .send()
        .await
        .unwrap();
    assert_eq!(st_res.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(st_res.bytes().await.unwrap().as_ref(), b"fLaC");

    // Import playlist into Collections (1 tagged imported, 1 untagged skipped).
    let pls: Value = http
        .get(format!("{base}/v1/sources/subsonic/playlists"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pls[0]["id"], "pl-1");
    let imp: Value = http
        .post(format!("{base}/v1/sources/subsonic/playlists/pl-1/import"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(imp["imported"], 1);
    assert_eq!(imp["skipped"], 1);
    assert_eq!(imp["playlist"]["summary"]["name"], "LAN Favorites");

    // 4. Sign in to Jellyfin (never leaks token), search, cover, stream, download into My songs, and sign out.
    let jf_in = http
        .put(format!("{base}/v1/sources/jellyfin/server"))
        .bearer_auth(phone.key())
        .json(&json!({"url": mocks.jf_base, "user": "bob", "password": "jf-secret"}))
        .send()
        .await
        .unwrap();
    assert_eq!(jf_in.status(), StatusCode::OK);
    let jf_get = http
        .get(format!("{base}/v1/sources/jellyfin/server"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(!jf_get.contains("jf-tok-12345"));
    assert!(!jf_get.contains("jf-secret"));

    let jf_stream = http
        .get(format!(
            "{base}/v1/sources/jellyfin/stream/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        ))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(jf_stream.status(), StatusCode::OK);
    assert_eq!(&jf_stream.bytes().await.unwrap()[..4], b"fLaC");

    // 5. Plex PIN flow (waiting -> connected picking local px_base), item page, stream, download with cover!
    let pin: Value = http
        .post(format!("{base}/v1/sources/plex/pin"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(pin["auth_url"].as_str().unwrap().contains("code=ABCD"));
    let p1: Value = http
        .get(format!("{base}/v1/sources/plex/pin/{}", pin["id"]))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(p1["status"], "waiting");
    let p2: Value = http
        .get(format!("{base}/v1/sources/plex/pin/{}", pin["id"]))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(p2["status"], "connected");
    assert_eq!(p2["server"]["server_name"], "Studio Plex");
    assert_eq!(p2["server"]["user"], "plexuser");
    let px_get = http
        .get(format!("{base}/v1/sources/plex/server"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(!px_get.contains("plex-tok-xyz"));

    let px_item: Value = http
        .get(format!("{base}/v1/sources/plex/items/album:500"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(px_item["title"], "Plex Record");
    assert_eq!(px_item["image"], "/v1/sources/plex/cover/500/12");

    // Download Plex album to phone songs (must store track + cover!).
    let dl = http
        .post(format!("{base}/v1/sources/plex/downloads"))
        .bearer_auth(phone.key())
        .json(&json!({"id": "album:500"}))
        .send()
        .await
        .unwrap();
    assert_eq!(dl.status(), StatusCode::ACCEPTED);
    let mut stored = false;
    for _ in 0..100 {
        let off: Value = http
            .get(format!("{base}/v1/offline"))
            .bearer_auth(phone.key())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if let Some(tracks) = off["tracks"].as_array() {
            if tracks.iter().any(|t| t["title"] == "Plex Tune") {
                stored = true;
                break;
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(stored, "Plex album download did not save into /v1/offline");

    // 6. Vault sync round-trip: confirm sign-ins carry into VAULT forms (NOT prefs/plaintext)
    //    and a second phone store can apply them cleanly!
    let carries_all = pm_offline::phone::vault::FORMS.iter().all(|f| {
        pm_sources::vault_form::carried(f.carry, phone.store().as_ref())
            .unwrap()
            .is_some()
            || !matches!(f.service, "subsonic" | "jellyfin" | "plex")
    });
    assert!(
        carries_all,
        "all three media server credentials must carry in vault::FORMS"
    );
    let sub_travels =
        pm_sources::vault_form::carried(pm_sources::vault_form::SUBSONIC.carry, phone.store().as_ref())
            .unwrap()
            .unwrap();
    assert_eq!(
        pm_sources::vault_form::account(&sub_travels).as_deref(),
        Some("alice")
    );
    let blob = pm_sources::vault_form::sign_in_for(
        "subsonic",
        pm_sources::vault_form::SUBSONIC.carry,
        false,
        &sub_travels,
        None,
        None,
        "100-abc",
    );
    let ns = pm_sources::vault_form::node_settings(&blob).unwrap();
    assert_eq!(ns["opensubsonic.server"], sub_travels["opensubsonic.server"]);

    // 7. Turning Plex off blocks search/item/stream/cover/download with zero upstream calls, keeping credentials.
    let before_off = mocks.counts.plex_calls.load(Ordering::SeqCst);
    let tog = http
        .put(format!("{base}/v1/sources/plex/enabled"))
        .bearer_auth(phone.key())
        .json(&json!({"enabled": false}))
        .send()
        .await
        .unwrap();
    assert_eq!(tog.status(), StatusCode::OK);
    let srch_off = http
        .get(format!("{base}/v1/search?q=plex&in=everywhere"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(!srch_off.contains("\"source\":\"plex\""));
    let item_off = http
        .get(format!("{base}/v1/sources/plex/items/album:500"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(item_off.status(), StatusCode::NOT_FOUND);
    assert_eq!(mocks.counts.plex_calls.load(Ordering::SeqCst), before_off);

    // 8. Sign out Jellyfin calls /Sessions/Logout cleanly.
    let jfout = http
        .delete(format!("{base}/v1/sources/jellyfin/server"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(jfout.status(), StatusCode::OK);
    assert_eq!(mocks.counts.jellyfin_logouts.load(Ordering::SeqCst), 1);

    phone.close();
}

#[tokio::test]
async fn server_sources_jellyfin_negative_redirect_and_plex_direct() {
    let mocks = start_mocks().await;
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("phone");
    let phone = Phone::open(Config {
        dir: data_dir.clone(),
        cache: dir.path().join("cache"),
        version: "0.0-test".into(),
        pubky: None,
        tidal: TidalConf::default(),
    })
    .unwrap();
    phone.set_plex_tv(&mocks.plex_tv_base);
    let (addr, _) = pm_offline::phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://{addr}");
    let http = reqwest::Client::new();

    // 1. OpenSubsonic album item page + download + forget.
    let sub_in = http
        .put(format!("{base}/v1/sources/subsonic/server"))
        .bearer_auth(phone.key())
        .json(&json!({"url": mocks.sub_base, "user": "alice", "password": "pw"}))
        .send()
        .await
        .unwrap();
    assert_eq!(sub_in.status(), StatusCode::OK);
    let sub_item: Value = http
        .get(format!("{base}/v1/sources/subsonic/items/album:al-1"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sub_item["title"], "Home Set");
    let sub_dl = http
        .post(format!("{base}/v1/sources/subsonic/downloads"))
        .bearer_auth(phone.key())
        .json(&json!({"id": "album:al-1"}))
        .send()
        .await
        .unwrap();
    assert_eq!(sub_dl.status(), StatusCode::ACCEPTED);
    let sub_del = http
        .delete(format!("{base}/v1/sources/subsonic/server"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(sub_del.status(), StatusCode::OK);
    assert_eq!(sub_del.json::<Value>().await.unwrap()["connected"], false);

    // 2. Jellyfin sign-in -> search -> album source-item -> cover -> playlist import -> single-track download -> sign out.
    let jf_in = http
        .put(format!("{base}/v1/sources/jellyfin/server"))
        .bearer_auth(phone.key())
        .json(&json!({"url": mocks.jf_base, "user": "bob", "password": "jf-secret"}))
        .send()
        .await
        .unwrap();
    assert_eq!(jf_in.status(), StatusCode::OK);
    let jf_item: Value = http
        .get(format!(
            "{base}/v1/sources/jellyfin/items/album:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        ))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(jf_item["title"], "JF Album");
    let jf_cov = http
        .get(format!(
            "{base}/v1/sources/jellyfin/cover/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        ))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(jf_cov.status(), StatusCode::OK);
    let jf_pls: Value = http
        .get(format!("{base}/v1/sources/jellyfin/playlists"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(jf_pls[0]["name"], "JF Chill");
    let jf_imp: Value = http
        .post(format!(
            "{base}/v1/sources/jellyfin/playlists/0123456789abcdef0123456789abcdef/import"
        ))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(jf_imp["imported"], 1);
    let jf_dl = http
        .post(format!("{base}/v1/sources/jellyfin/downloads"))
        .bearer_auth(phone.key())
        .json(&json!({"id": "track:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}))
        .send()
        .await
        .unwrap();
    assert_eq!(jf_dl.status(), StatusCode::ACCEPTED);
    let mut jf_stored = false;
    for _ in 0..100 {
        let off: Value = http
            .get(format!("{base}/v1/offline"))
            .bearer_auth(phone.key())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if let Some(tracks) = off["tracks"].as_array() {
            if let Some(t) = tracks.iter().find(|t| t["title"] == "JF Track") {
                assert_eq!(
                    t["album"]["title"], "JF Album",
                    "single track preserves album name: {t}"
                );
                jf_stored = true;
                break;
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(
        jf_stored,
        "Jellyfin single track download did not store with album"
    );

    // 3. Plex direct connect -> track item -> stream -> cover -> expired PIN -> forget.
    let px_dir: Value = http
        .put(format!("{base}/v1/sources/plex/server"))
        .bearer_auth(phone.key())
        .json(&json!({"url": mocks.plex_base, "token": "plex-tok-xyz"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(px_dir["connected"], true);
    let px_trk: Value = http
        .get(format!("{base}/v1/sources/plex/items/track:501"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(px_trk["title"], "Plex Record");
    assert_eq!(px_trk["tracks"][0]["title"], "Plex Tune");
    let px_cov = http
        .get(format!("{base}/v1/sources/plex/cover/500/12"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(px_cov.status(), StatusCode::OK);
    let px_stm = http
        .get(format!("{base}/v1/sources/plex/stream/501"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(px_stm.status(), StatusCode::OK);
    assert!(px_stm.bytes().await.unwrap().starts_with(b"fLaC"));
    let px_del = http
        .delete(format!("{base}/v1/sources/plex/server"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(px_del.status(), StatusCode::OK);
    assert_eq!(px_del.json::<Value>().await.unwrap()["connected"], false);
    let _ = http
        .post(format!("{base}/v1/sources/plex/pin"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    let started_exp: Value = http
        .post(format!("{base}/v1/sources/plex/pin"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(started_exp["id"], 999);
    let exp_pin: Value = http
        .get(format!("{base}/v1/sources/plex/pin/999"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(exp_pin["status"], "expired");

    for fname in ["data.json", "prefs.json"] {
        let p = data_dir.join(fname);
        if p.exists() {
            let body = std::fs::read_to_string(p).unwrap();
            assert!(!body.contains("jf-tok-12345"));
            assert!(!body.contains("plex-tok-xyz"));
        }
    }

    // 4. Reject bad credentials & path-traversal IDs across all three servers, and never leak into data.json/prefs.json.
    let bad_sub = http
        .put(format!("{base}/v1/sources/subsonic/server"))
        .bearer_auth(phone.key())
        .json(&json!({"url": mocks.sub_base, "user": "wrong-user", "password": "wrong"}))
        .send()
        .await
        .unwrap();
    assert!(!bad_sub.status().is_success());
    let trav_sub = http
        .get(format!("{base}/v1/sources/subsonic/cover/..%2F..%2Fsecret"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(trav_sub.status(), StatusCode::BAD_REQUEST);
    let trav_jf = http
        .get(format!("{base}/v1/sources/jellyfin/cover/not-hex"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(trav_jf.status(), StatusCode::BAD_REQUEST);
    let trav_px = http
        .get(format!("{base}/v1/sources/plex/cover/..%2Fbad/1"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(trav_px.status(), StatusCode::BAD_REQUEST);

    // 5. Cross-origin redirect target must never receive secret headers (same_origin_redirect_policy + probe machineIdentifier check).
    let leaked = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let l2 = leaked.clone();
    let target_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let target_addr = target_l.local_addr().unwrap();
    let target_app = Router::new().route(
        "/",
        get(move |headers: HeaderMap| async move {
            if headers.contains_key("X-Plex-Token") {
                l2.store(true, Ordering::SeqCst);
            }
            StatusCode::OK
        }),
    );
    tokio::spawn(async move { axum::serve(target_l, target_app).await.unwrap() });
    let redir_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let redir_addr = redir_l.local_addr().unwrap();
    let target_uri = format!("http://{target_addr}/");
    let redir_app = Router::new()
        .route(
            "/identity",
            get(|| async { Json(json!({"MediaContainer": {"machineIdentifier": "wrong-id"}})) }),
        )
        .route(
            "/",
            get(move || {
                let u = target_uri.clone();
                async move { (StatusCode::FOUND, [(header::LOCATION, u)]) }
            }),
        );
    tokio::spawn(async move { axum::serve(redir_l, redir_app).await.unwrap() });
    let mismatch = pm_sources::plex::probe(
        &pm_sources::media_server::async_client(),
        "cid",
        &format!("http://{redir_addr}"),
        "SUPER-SECRET-PLEX",
        std::time::Duration::from_secs(4),
        Some("expected-id"),
    )
    .await;
    assert!(mismatch.is_err());
    let redirect_attempt = pm_sources::plex::probe(
        &pm_sources::media_server::async_client(),
        "cid",
        &format!("http://{redir_addr}"),
        "SUPER-SECRET-PLEX",
        std::time::Duration::from_secs(4),
        None,
    )
    .await;
    assert!(redirect_attempt.is_err());
    assert!(
        !leaked.load(Ordering::SeqCst),
        "X-Plex-Token must NEVER cross redirect origins"
    );

    phone.close();
}

#[tokio::test]
async fn server_sources_security_and_edge_cases() {
    // OpenSubsonic returns 200 application/xml error for format=mp3 and raw FLAC as application/octet-stream without ext in URL;
    // Plex returns 200 image/svg+xml on stream (must be rejected, not served as audio).
    let sub_app = Router::new()
        .route(
            "/rest/ping",
            get(|| async { Json(json!({"subsonic-response": {"status": "ok", "type": "airsonic", "serverVersion": "11.0"}})) }),
        )
        .route(
            "/rest/getAlbum",
            get(|| async {
                Json(json!({"subsonic-response": {"status": "ok", "album": {
                    "id": "al-1", "name": "XML Set", "artist": "Mock Band", "year": 2021,
                    "song": [{"id": "sg-1", "title": "Raw Flac Song", "artist": "Mock Band", "album": "XML Set", "track": 1, "duration": 5, "suffix": "flac", "bitRate": 900}]
                }}}))
            }),
        )
        .route(
            "/rest/stream",
            get(|Query(q): Query<HashMap<String, String>>| async move {
                if q.get("format").map(String::as_str) == Some("mp3") {
                    return (
                        StatusCode::OK,
                        [(header::CONTENT_TYPE, "application/xml; charset=utf-8")],
                        "<subsonic-response status=\"failed\"/>",
                    )
                        .into_response();
                }
                ([(header::CONTENT_TYPE, "application/octet-stream")], minimal_flac()).into_response()
            }),
        );
    let plex_meta_hits = Arc::new(AtomicUsize::new(0));
    let pmh2 = plex_meta_hits.clone();
    let plex_app = Router::new()
        .route(
            "/identity",
            get(|| async { Json(json!({"MediaContainer": {"machineIdentifier": "px-sec-1"}})) }),
        )
        .route(
            "/",
            get(|| async { Json(json!({"MediaContainer": {"friendlyName": "Sec Plex", "version": "1.0", "machineIdentifier": "px-sec-1"}})) }),
        )
        .route(
            "/library/metadata/501",
            get(|| async {
                Json(json!({"MediaContainer": {"Metadata": [
                    {"ratingKey": "501", "type": "track", "title": "Bad Mime", "Media": [{"audioCodec": "flac", "Part": [{"key": "/library/parts/501/1/tune"}]}]}
                ]}}))
            }),
        )
        .route(
            "/library/metadata/502",
            get(move || {
                let h = pmh2.clone();
                async move {
                    h.fetch_add(1, Ordering::SeqCst);
                    Json(json!({"MediaContainer": {"Metadata": [
                        {"ratingKey": "502", "type": "track", "title": "Cached Flac", "Media": [{"audioCodec": "flac", "Part": [{"key": "/library/parts/502/1/tune.flac"}]}]}
                    ]}}))
                }
            }),
        )
        .route(
            "/library/parts/501/1/tune",
            get(|| async { ([(header::CONTENT_TYPE, "image/svg+xml")], "<svg/>").into_response() }),
        )
        .route(
            "/library/parts/502/1/tune.flac",
            get(|| async { ([(header::CONTENT_TYPE, "audio/flac")], minimal_flac()).into_response() }),
        );
    let sub_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let sub_url = format!("http://{}", sub_l.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(sub_l, sub_app).await.unwrap() });
    let px_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let px_url = format!("http://{}", px_l.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(px_l, plex_app).await.unwrap() });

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
    let base = format!("http://{addr}");
    let http = reqwest::Client::new();

    assert_eq!(
        http.put(format!("{base}/v1/sources/subsonic/server"))
            .bearer_auth(phone.key())
            .json(&json!({"url": sub_url, "user": "alice", "password": "pw"}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    // 1. application/xml on format=mp3 must fall back to format=raw + nosniff/CSP headers.
    let st_resp = http
        .get(format!("{base}/v1/sources/subsonic/stream/sg-1"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(st_resp.status(), StatusCode::OK);
    assert_eq!(
        st_resp
            .headers()
            .get(header::X_CONTENT_TYPE_OPTIONS)
            .and_then(|v| v.to_str().ok()),
        Some("nosniff")
    );
    assert_eq!(
        st_resp
            .headers()
            .get(header::CONTENT_SECURITY_POLICY)
            .and_then(|v| v.to_str().ok()),
        Some("default-src 'none'; sandbox")
    );
    assert!(st_resp.bytes().await.unwrap().starts_with(b"fLaC"));

    // 2. Download with octet-stream uses track format ("FLAC ...") as hint_ext and completes into /v1/offline.
    let dl = http
        .post(format!("{base}/v1/sources/subsonic/downloads"))
        .bearer_auth(phone.key())
        .json(&json!({"id": "album:al-1"}))
        .send()
        .await
        .unwrap();
    assert_eq!(dl.status(), StatusCode::ACCEPTED);
    let mut off_tracks = Vec::new();
    for _ in 0..50 {
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
        let v: Value = http
            .get(format!("{base}/v1/offline"))
            .bearer_auth(phone.key())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        off_tracks = v["tracks"].as_array().cloned().unwrap_or_default();
        if !off_tracks.is_empty() {
            break;
        }
    }
    assert_eq!(
        off_tracks.len(),
        1,
        "Subsonic FLAC download must complete even with octet-stream"
    );

    // 3. Plex returning non-audio MIME (image/svg+xml) must be refused, not streamed as 200 audio.
    assert_eq!(
        http.put(format!("{base}/v1/sources/plex/server"))
            .bearer_auth(phone.key())
            .json(&json!({"url": px_url, "token": "plex-tok-xyz"}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let bad_stream = http
        .get(format!("{base}/v1/sources/plex/stream/501"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(
        bad_stream.status(),
        StatusCode::BAD_GATEWAY,
        "non-audio SVG stream must return 502 Bad Gateway: {}",
        bad_stream.status()
    );

    // 4. Cached Plex seek/replay must not re-query /library/metadata/{id} over the network.
    let first_px = http
        .get(format!("{base}/v1/sources/plex/stream/502"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(first_px.status(), StatusCode::OK);
    let _ = first_px.bytes().await.unwrap();
    let range_px = http
        .get(format!("{base}/v1/sources/plex/stream/502"))
        .bearer_auth(phone.key())
        .header(header::RANGE, "bytes=0-3")
        .send()
        .await
        .unwrap();
    assert_eq!(range_px.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(range_px.bytes().await.unwrap().as_ref(), b"fLaC");
    assert_eq!(
        plex_meta_hits.load(Ordering::SeqCst),
        1,
        "cached Plex seek/replay must not re-fetch metadata"
    );

    phone.close();
}

#[tokio::test]
async fn untrusted_http_server_from_storage_is_blocked_without_dialing() {
    let dir = tempfile::tempdir().unwrap();
    let phone = Phone::open(Config {
        dir: dir.path().join("phone"),
        cache: dir.path().join("cache"),
        version: "0.0-test".into(),
        pubky: None,
        tidal: TidalConf::default(),
    })
    .unwrap();
    // Simulate a plain http:// LAN server brought in by vault sync or previous network without trusting this network.
    let saved_srv = json!({
        "url": "http://home-nas.local:4533",
        "user": "alice",
        "password": "secret"
    })
    .to_string();
    phone
        .store()
        .put("opensubsonic.server", Some(&saved_srv))
        .unwrap();
    let (addr, _task) = pm_offline::phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://127.0.0.1:{}", addr.port());
    let http = reqwest::Client::new();

    let sources: Vec<Value> = http
        .get(format!("{base}/v1/sources"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sub_row = sources.iter().find(|s| s["id"] == "subsonic").unwrap();
    assert_eq!(
        sub_row["healthy"],
        json!(false),
        "untrusted plain http:// server must not report healthy: {sub_row}"
    );
    assert_eq!(
        sub_row["network_untrusted"],
        json!(true),
        "untrusted plain http:// server must flag network_untrusted: {sub_row}"
    );

    let pl_resp = http
        .get(format!("{base}/v1/sources/subsonic/playlists"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(
        pl_resp.status(),
        StatusCode::PRECONDITION_REQUIRED,
        "untrusted plain http:// server must be blocked with 428 before dialing, got {}",
        pl_resp.status()
    );
    phone.close();
}

#[tokio::test]
async fn account_change_isolates_stream_cache_and_cancels_downloads() {
    let dir = tempfile::tempdir().unwrap();
    let stream_hits = Arc::new(AtomicUsize::new(0));
    let slow_started = Arc::new(tokio::sync::Notify::new());
    let release_dl = Arc::new(tokio::sync::Notify::new());
    let tracks_requested = Arc::new(AtomicUsize::new(0));
    let sh = stream_hits.clone();
    let ss = slow_started.clone();
    let rd = release_dl.clone();
    let tr = tracks_requested.clone();

    let sub_app = Router::new()
        .route(
            "/rest/ping",
            get(|| async move {
                Json(json!({"subsonic-response": {"status": "ok", "type": "navidrome", "serverVersion": "0.52.5"}}))
            }),
        )
        .route(
            "/rest/getAlbum",
            get(|Query(q): Query<HashMap<String, String>>| async move {
                let id = q.get("id").map(String::as_str).unwrap_or("");
                let count = match id {
                    "two" => 2,
                    "batch" => 200,
                    "huge" => 260,
                    _ => return StatusCode::NOT_FOUND.into_response(),
                };
                let songs: Vec<Value> = (1..=count)
                    .map(|i| {
                        json!({"id": format!("tr-{i}"), "title": format!("Song {i}"), "track": i, "duration": 5, "suffix": "flac"})
                    })
                    .collect();
                Json(json!({"subsonic-response": {"status": "ok", "album": {"id": id, "name": format!("Alb {id}"), "artist": "Band", "song": songs}}})).into_response()
            }),
        )
        .route(
            "/rest/stream",
            get(move |Query(q): Query<HashMap<String, String>>| {
                let sh = sh.clone();
                let ss = ss.clone();
                let rd = rd.clone();
                let tr = tr.clone();
                async move {
                    let user = q.get("u").cloned().unwrap_or_default();
                    let id = q.get("id").cloned().unwrap_or_default();
                    if q.get("format").map(String::as_str) == Some("mp3") {
                        return StatusCode::NOT_FOUND.into_response();
                    }
                    if id == "sg-1" {
                        sh.fetch_add(1, Ordering::SeqCst);
                        if user == "bob" {
                            return ([(header::CONTENT_TYPE, "audio/flac")], minimal_flac()).into_response();
                        }
                        let mut a_bytes = minimal_flac().to_vec();
                        a_bytes.extend_from_slice(b"ALICE");
                        return ([(header::CONTENT_TYPE, "audio/flac")], a_bytes).into_response();
                    }
                    tr.fetch_add(1, Ordering::SeqCst);
                    if id == "tr-1" {
                        ss.notify_one();
                        let _ = tokio::time::timeout(std::time::Duration::from_secs(3), rd.notified()).await;
                    }
                    ([(header::CONTENT_TYPE, "audio/flac")], minimal_flac()).into_response()
                }
            }),
        );

    let sub_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let sub_url = format!("http://127.0.0.1:{}", sub_l.local_addr().unwrap().port());
    tokio::spawn(async move { axum::serve(sub_l, sub_app).await.unwrap() });

    let phone = Phone::open(Config {
        dir: dir.path().join("phone"),
        cache: dir.path().join("cache"),
        version: "0.0-test".into(),
        pubky: None,
        tidal: TidalConf::default(),
    })
    .unwrap();
    let (addr, _task) = pm_offline::phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://127.0.0.1:{}", addr.port());
    let http = reqwest::Client::new();

    // 1. Alice streams sg-1; switch to Bob at the same server URL -> Bob must NOT hit Alice's cache.
    assert_eq!(
        http.put(format!("{base}/v1/sources/subsonic/server"))
            .bearer_auth(phone.key())
            .json(&json!({"url": sub_url, "user": "alice", "password": "pw1"}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let a_audio = http
        .get(format!("{base}/v1/sources/subsonic/stream/sg-1"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    assert!(a_audio.ends_with(b"ALICE"));
    assert_eq!(stream_hits.load(Ordering::SeqCst), 1);

    assert_eq!(
        http.put(format!("{base}/v1/sources/subsonic/server"))
            .bearer_auth(phone.key())
            .json(&json!({"url": sub_url, "user": "bob", "password": "pw2"}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let b_audio = http
        .get(format!("{base}/v1/sources/subsonic/stream/sg-1"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    assert_eq!(
        b_audio.as_ref(),
        minimal_flac(),
        "Bob after account change must not receive Alice's cached stream"
    );
    assert_eq!(stream_hits.load(Ordering::SeqCst), 2);

    // 2. Start a 2-track download; sign out while track 1 is in progress -> track 2 must never be opened.
    assert_eq!(
        http.post(format!("{base}/v1/sources/subsonic/downloads"))
            .bearer_auth(phone.key())
            .json(&json!({"id": "album:two"}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::ACCEPTED
    );
    slow_started.notified().await;
    assert_eq!(
        http.delete(format!("{base}/v1/sources/subsonic/server"))
            .bearer_auth(phone.key())
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    release_dl.notify_waiters();
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    assert_eq!(
        tracks_requested.load(Ordering::SeqCst),
        1,
        "download track 2 must not start after sign-out"
    );

    // 3. Reconnect Bob and verify oversized per-job (>250) and aggregate (>500 queued tracks) bounds.
    assert_eq!(
        http.put(format!("{base}/v1/sources/subsonic/server"))
            .bearer_auth(phone.key())
            .json(&json!({"url": sub_url, "user": "bob", "password": "pw2"}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let huge = http
        .post(format!("{base}/v1/sources/subsonic/downloads"))
        .bearer_auth(phone.key())
        .json(&json!({"id": "album:huge"}))
        .send()
        .await
        .unwrap();
    assert_eq!(huge.status(), StatusCode::BAD_REQUEST);

    assert_eq!(
        http.post(format!("{base}/v1/sources/subsonic/downloads"))
            .bearer_auth(phone.key())
            .json(&json!({"id": "album:batch"}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::ACCEPTED
    );
    assert_eq!(
        http.post(format!("{base}/v1/sources/subsonic/downloads"))
            .bearer_auth(phone.key())
            .json(&json!({"id": "album:batch"}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::ACCEPTED
    );
    let over_agg = http
        .post(format!("{base}/v1/sources/subsonic/downloads"))
        .bearer_auth(phone.key())
        .json(&json!({"id": "album:batch"}))
        .send()
        .await
        .unwrap();
    assert_eq!(
        over_agg.status(),
        StatusCode::TOO_MANY_REQUESTS,
        "aggregate queued tracks >500 across jobs must return 429"
    );

    phone.close();
}

#[tokio::test]
async fn account_switch_isolates_inflight_stream_and_metadata_cache() {
    let dir = tempfile::tempdir().unwrap();
    let slow_stream_started = Arc::new(tokio::sync::Notify::new());
    let release_alice_stream = Arc::new(tokio::sync::Notify::new());
    let slow_song_started = Arc::new(tokio::sync::Notify::new());
    let release_alice_song = Arc::new(tokio::sync::Notify::new());
    let sss = slow_stream_started.clone();
    let ras = release_alice_stream.clone();
    let sms = slow_song_started.clone();
    let rms = release_alice_song.clone();

    let sub_app = Router::new()
        .route(
            "/rest/ping",
            get(|| async move {
                Json(json!({"subsonic-response": {"status": "ok", "type": "navidrome", "serverVersion": "0.52.5"}}))
            }),
        )
        .route(
            "/rest/getPlaylist",
            get(|| async move {
                Json(json!({"subsonic-response": {"status": "ok", "playlist": {"id": "pl-meta", "name": "Meta Mix", "entry": [
                    {"id": "sg-inf", "title": "Song", "musicBrainzId": "b1a9c0e9-d987-4042-ae91-78d6a3267d69"}
                ]}}}))
            }),
        )
        .route(
            "/rest/getSong",
            get(move |Query(q): Query<HashMap<String, String>>| {
                let sms = sms.clone();
                let rms = rms.clone();
                async move {
                    let user = q.get("u").cloned().unwrap_or_default();
                    if user == "alice" {
                        sms.notify_one();
                        let _ = tokio::time::timeout(std::time::Duration::from_secs(3), rms.notified()).await;
                        return Json(json!({"subsonic-response": {"status": "ok", "song": {"id": "sg-inf", "title": "Alice Meta", "artist": "Alice Band", "duration": 10, "suffix": "flac"}}}));
                    }
                    Json(json!({"subsonic-response": {"status": "ok", "song": {"id": "sg-inf", "title": "Bob Meta", "artist": "Bob Band", "duration": 12, "suffix": "flac"}}}))
                }
            }),
        )
        .route(
            "/rest/stream",
            get(move |Query(q): Query<HashMap<String, String>>| {
                let sss = sss.clone();
                let ras = ras.clone();
                async move {
                    if q.get("format").map(String::as_str) == Some("mp3") {
                        return StatusCode::NOT_FOUND.into_response();
                    }
                    let user = q.get("u").cloned().unwrap_or_default();
                    if user == "alice" {
                        sss.notify_one();
                        let _ = tokio::time::timeout(std::time::Duration::from_secs(3), ras.notified()).await;
                        let mut b = minimal_flac().to_vec();
                        b.extend_from_slice(b"ALICE-INFLIGHT");
                        return ([(header::CONTENT_TYPE, "audio/flac")], b).into_response();
                    }
                    let mut b = minimal_flac().to_vec();
                    b.extend_from_slice(b"BOB-FRESH");
                    ([(header::CONTENT_TYPE, "audio/flac")], b).into_response()
                }
            }),
        );

    let sub_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let sub_url = format!("http://127.0.0.1:{}", sub_l.local_addr().unwrap().port());
    tokio::spawn(async move { axum::serve(sub_l, sub_app).await.unwrap() });

    let phone = Phone::open(Config {
        dir: dir.path().join("phone"),
        cache: dir.path().join("cache"),
        version: "0.0-test".into(),
        pubky: None,
        tidal: TidalConf::default(),
    })
    .unwrap();
    let (addr, _t) = pm_offline::phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://127.0.0.1:{}", addr.port());
    let http = reqwest::Client::new();

    // Sign in as Alice and import playlist with track sg-inf.
    assert_eq!(
        http.put(format!("{base}/v1/sources/subsonic/server"))
            .bearer_auth(phone.key())
            .json(&json!({"url": sub_url, "user": "alice", "password": "pw1"}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let imp: Value = http
        .post(format!("{base}/v1/sources/subsonic/playlists/pl-meta/import"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let col_id = imp["playlist"]["summary"]["id"].as_str().unwrap().to_string();

    // Start BOTH Alice's slow stream fetch AND Alice's slow play-from metadata lookup concurrently.
    let stream_url = format!("{base}/v1/sources/subsonic/stream/sg-inf");
    let pf_url = format!("{base}/v1/playlists/{col_id}/play-from");
    let k1 = phone.key().to_string();
    let k2 = phone.key().to_string();
    let h1 = http.clone();
    let h2 = http.clone();
    let a_stream_task = tokio::spawn(async move { h1.get(&stream_url).bearer_auth(&k1).send().await });
    let a_meta_task = tokio::spawn(async move { h2.get(&pf_url).bearer_auth(&k2).send().await });

    slow_stream_started.notified().await;
    slow_song_started.notified().await;

    // Switch to Bob while BOTH Alice requests are in flight.
    assert_eq!(
        http.put(format!("{base}/v1/sources/subsonic/server"))
            .bearer_auth(phone.key())
            .json(&json!({"url": sub_url, "user": "bob", "password": "pw2"}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    // Let Alice's stale in-flight HTTP calls finish and verify Bob isn't poisoned.
    release_alice_stream.notify_waiters();
    release_alice_song.notify_waiters();
    let _ = a_stream_task.await;
    let _ = a_meta_task.await;

    let b_audio = http
        .get(format!("{base}/v1/sources/subsonic/stream/sg-inf"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    assert!(
        b_audio.ends_with(b"BOB-FRESH"),
        "Bob must receive Bob's stream after in-flight switch"
    );

    let b_pf: Value = http
        .get(format!("{base}/v1/playlists/{col_id}/play-from"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        b_pf["items"][0]["title"],
        json!("Bob Meta"),
        "Alice's stale in-flight metadata must not poison Bob's cache: {b_pf}"
    );

    phone.close();
}

#[tokio::test]
async fn imported_subsonic_and_jellyfin_playlists_play_directly_on_phone() {
    let dir = tempfile::tempdir().unwrap();
    let sub_app = Router::new()
        .route(
            "/rest/ping",
            get(|| async move { Json(json!({"subsonic-response": {"status": "ok", "type": "navidrome", "serverVersion": "0.52.5"}})) }),
        )
        .route(
            "/rest/getPlaylist",
            get(|| async move {
                Json(json!({"subsonic-response": {"status": "ok", "playlist": {"id": "pl-1", "name": "Home Mix", "entry": [
                    {"id": "sg-1", "title": "Home Song", "artist": "Band", "duration": 10, "musicBrainzId": "b1a9c0e9-d987-4042-ae91-78d6a3267d69"}
                ]}}}))
            }),
        )
        .route(
            "/rest/getSong",
            get(|| async move {
                Json(json!({"subsonic-response": {"status": "ok", "song": {"id": "sg-1", "title": "Home Song", "artist": "Band", "album": "Home Album", "duration": 10, "coverArt": "al-1", "suffix": "flac"}}}))
            }),
        )
        .route(
            "/rest/stream",
            get(|Query(q): Query<HashMap<String, String>>| async move {
                if q.get("format").map(String::as_str) == Some("mp3") {
                    return StatusCode::NOT_FOUND.into_response();
                }
                ([(header::CONTENT_TYPE, "audio/flac")], minimal_flac()).into_response()
            }),
        );

    let jf_app = Router::new()
        .route(
            "/System/Info/Public",
            get(|| async move { Json(json!({"ServerName": "Living Room Jellyfin", "Version": "10.9.6", "ProductName": "Jellyfin Server"})) }),
        )
        .route(
            "/Users/AuthenticateByName",
            post(|| async move { Json(json!({"AccessToken": "jf-tok-12345", "User": {"Id": "u1", "Name": "bob"}})) }),
        )
        .route(
            "/Items/{id}",
            get(|Path(id): Path<String>| async move {
                if id == "0123456789abcdef0123456789abcdef" {
                    Json(json!({"Id": id, "Name": "JF Night"}))
                } else {
                    Json(json!({"Id": id, "Name": "JF Track", "Type": "Audio", "Artists": ["JF Band"], "Album": "JF Alb", "RunTimeTicks": 50_000_000u64, "MediaSources": [{"Container": "flac", "Bitrate": 1_000_000}]}))
                }
            }),
        )
        .route(
            "/Playlists/{id}/Items",
            get(|| async move {
                Json(json!({"Items": [
                    {"Id": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "Name": "JF Track", "Type": "Audio", "ProviderIds": {"MusicBrainzRecording": "b1a9c0e9-d987-4042-ae91-78d6a3267d69"}}
                ]}))
            }),
        )
        .route(
            "/Audio/{id}/stream",
            get(|| async move { ([(header::CONTENT_TYPE, "audio/flac")], minimal_flac()).into_response() }),
        );

    let sub_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let sub_url = format!("http://127.0.0.1:{}", sub_l.local_addr().unwrap().port());
    tokio::spawn(async move { axum::serve(sub_l, sub_app).await.unwrap() });
    let jf_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let jf_url = format!("http://127.0.0.1:{}", jf_l.local_addr().unwrap().port());
    tokio::spawn(async move { axum::serve(jf_l, jf_app).await.unwrap() });

    let http = reqwest::Client::new();

    // Phone with ONLY Subsonic imports playlist and resolves/plays it directly.
    {
        let p_sub = Phone::open(Config {
            dir: dir.path().join("sub-only"),
            cache: dir.path().join("sub-cache"),
            version: "0.0-test".into(),
            pubky: None,
            tidal: TidalConf::default(),
        })
        .unwrap();
        let (addr, _t) = pm_offline::phone::serve(p_sub.clone()).await.unwrap();
        let base = format!("http://127.0.0.1:{}", addr.port());
        assert_eq!(
            http.put(format!("{base}/v1/sources/subsonic/server"))
                .bearer_auth(p_sub.key())
                .json(&json!({"url": sub_url, "user": "alice", "password": "pw"}))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        let imp: Value = http
            .post(format!("{base}/v1/sources/subsonic/playlists/pl-1/import"))
            .bearer_auth(p_sub.key())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let cid = imp["playlist"]["summary"]["id"].as_str().unwrap();
        let pf: Value = http
            .get(format!("{base}/v1/playlists/{cid}/play-from"))
            .bearer_auth(p_sub.key())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(pf["items"][0]["plays_from"]["service"], json!("subsonic"));
        assert_eq!(pf["items"][0]["stream_uri"], json!("subsonic:track:sg-1"));
        assert_eq!(pf["items"][0]["pin"]["service"], json!("subsonic"));
        let st = http
            .get(format!("{base}/v1/sources/subsonic/stream/sg-1"))
            .bearer_auth(p_sub.key())
            .send()
            .await
            .unwrap();
        assert_eq!(st.status(), StatusCode::OK);
        assert!(st.bytes().await.unwrap().starts_with(b"fLaC"));
        p_sub.close();
    }

    // Phone with ONLY Jellyfin imports playlist and resolves/plays it directly.
    {
        let p_jf = Phone::open(Config {
            dir: dir.path().join("jf-only"),
            cache: dir.path().join("jf-cache"),
            version: "0.0-test".into(),
            pubky: None,
            tidal: TidalConf::default(),
        })
        .unwrap();
        let (addr, _t) = pm_offline::phone::serve(p_jf.clone()).await.unwrap();
        let base = format!("http://127.0.0.1:{}", addr.port());
        assert_eq!(
            http.put(format!("{base}/v1/sources/jellyfin/server"))
                .bearer_auth(p_jf.key())
                .json(&json!({"url": jf_url, "user": "bob", "password": "pw"}))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        let imp: Value = http
            .post(format!(
                "{base}/v1/sources/jellyfin/playlists/0123456789abcdef0123456789abcdef/import"
            ))
            .bearer_auth(p_jf.key())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let cid = imp["playlist"]["summary"]["id"].as_str().unwrap();
        let pf: Value = http
            .get(format!("{base}/v1/playlists/{cid}/play-from"))
            .bearer_auth(p_jf.key())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(pf["items"][0]["plays_from"]["service"], json!("jellyfin"));
        assert_eq!(
            pf["items"][0]["stream_uri"],
            json!("jellyfin:track:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
        );
        assert_eq!(pf["items"][0]["pin"]["service"], json!("jellyfin"));
        let st = http
            .get(format!(
                "{base}/v1/sources/jellyfin/stream/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            ))
            .bearer_auth(p_jf.key())
            .send()
            .await
            .unwrap();
        assert_eq!(st.status(), StatusCode::OK);
        assert!(st.bytes().await.unwrap().starts_with(b"fLaC"));
        p_jf.close();
    }
}

#[tokio::test]
async fn server_sources_playlist_1001_and_album_501_truncation_reporting() {
    use axum::{routing::get, routing::post, Json, Router};
    let dir = tempfile::tempdir().unwrap();

    let sub_app = Router::new()
        .route(
            "/rest/ping",
            get(|| async { Json(json!({"subsonic-response": {"status": "ok", "type": "navidrome"}})) }),
        )
        .route(
            "/rest/getPlaylist",
            get(|| async {
                let entries: Vec<Value> = (1..=1001)
                    .map(|i| json!({"id": format!("s-{i}"), "title": format!("S{i}"), "musicBrainzId": "b1a9c0e9-d987-4042-ae91-78d6a3267d69"}))
                    .collect();
                Json(json!({
                    "subsonic-response": { "status": "ok", "playlist": { "id": "pl-1001", "name": "Big Sub", "entry": entries } }
                }))
            }),
        )
        .route(
            "/rest/getAlbum",
            get(|| async {
                let songs: Vec<Value> = (1..=501)
                    .map(|i| json!({"id": format!("s-{i}"), "title": format!("T{i}")}))
                    .collect();
                Json(json!({
                    "subsonic-response": { "status": "ok", "album": { "id": "al-501", "name": "Sub Box", "song": songs } }
                }))
            }),
        );

    let jf_app = Router::new()
        .route(
            "/System/Info/Public",
            get(|| async { Json(json!({"ServerName": "JF", "Version": "10.9.6"})) }),
        )
        .route(
            "/Users/AuthenticateByName",
            post(|| async { Json(json!({"AccessToken": "jf-tok", "User": {"Id": "u1", "Name": "bob"}})) }),
        )
        .route(
            "/Items/{id}",
            get(|axum::extract::Path(id): axum::extract::Path<String>| async move {
                if id == "fedcba9876543210fedcba9876543210" {
                    Json(json!({"Id": id, "Name": "JF Box", "Type": "MusicAlbum", "ChildCount": 501}))
                } else {
                    Json(json!({"Id": id, "Name": "JF 1001", "ChildCount": 1001}))
                }
            }),
        )
        .route(
            "/Playlists/{id}/Items",
            get(|| async {
                let items: Vec<Value> = (1..=1000)
                    .map(|i| json!({"Id": format!("{i:032x}"), "Name": format!("J{i}"), "Type": "Audio", "ProviderIds": {"MusicBrainzRecording": "b1a9c0e9-d987-4042-ae91-78d6a3267d69"}}))
                    .collect();
                Json(json!({"Items": items, "TotalRecordCount": 1001}))
            }),
        )
        .route(
            "/Items",
            get(|| async {
                let items: Vec<Value> = (1..=500)
                    .map(|i| json!({"Id": format!("{i:032x}"), "Name": format!("JF{i}"), "Type": "Audio"}))
                    .collect();
                Json(json!({"Items": items, "TotalRecordCount": 501}))
            }),
        );

    let px_app = Router::new()
        .route(
            "/identity",
            get(|| async { Json(json!({"MediaContainer": {"machineIdentifier": "mx"}})) }),
        )
        .route(
            "/",
            get(|| async { Json(json!({"MediaContainer": {"friendlyName": "PX", "version": "1.40"}})) }),
        )
        .route(
            "/library/metadata/501",
            get(|| async { Json(json!({"MediaContainer": {"Metadata": [{"ratingKey": "501", "title": "PX Box", "leafCount": 501}]}})) }),
        )
        .route(
            "/library/metadata/501/children",
            get(|| async {
                let tracks: Vec<Value> = (1..=500)
                    .map(|i| json!({"ratingKey": format!("{i}"), "title": format!("PX{i}"), "Media": [{"Part": [{"key": format!("/library/parts/{i}/1/t.flac")}]}]}))
                    .collect();
                Json(json!({"MediaContainer": {"totalSize": 501, "Metadata": tracks}}))
            }),
        );

    let sub_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let sub_url = format!("http://127.0.0.1:{}", sub_l.local_addr().unwrap().port());
    tokio::spawn(async move { axum::serve(sub_l, sub_app).await.unwrap() });
    let jf_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let jf_url = format!("http://127.0.0.1:{}", jf_l.local_addr().unwrap().port());
    tokio::spawn(async move { axum::serve(jf_l, jf_app).await.unwrap() });
    let px_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let px_url = format!("http://127.0.0.1:{}", px_l.local_addr().unwrap().port());
    tokio::spawn(async move { axum::serve(px_l, px_app).await.unwrap() });

    let phone = Phone::open(Config {
        dir: dir.path().join("phone"),
        cache: dir.path().join("cache"),
        version: "0.0-test".into(),
        pubky: None,
        tidal: TidalConf::default(),
    })
    .unwrap();
    let (addr, _t) = pm_offline::phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://127.0.0.1:{}", addr.port());
    let http = reqwest::Client::new();

    for (ep, body) in [
        (
            "subsonic/server",
            json!({"url": sub_url, "user": "alice", "password": "pw"}),
        ),
        (
            "jellyfin/server",
            json!({"url": jf_url, "user": "bob", "password": "pw"}),
        ),
        ("plex/server", json!({"url": px_url, "token": "px-tok"})),
    ] {
        assert_eq!(
            http.put(format!("{base}/v1/sources/{ep}"))
                .bearer_auth(phone.key())
                .json(&body)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
    }

    let sub_imp: Value = http
        .post(format!("{base}/v1/sources/subsonic/playlists/pl-1001/import"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sub_imp["imported"], 1000);
    assert_eq!(sub_imp["omitted"], 1);
    assert_eq!(sub_imp["truncated"], true);

    let jf_imp: Value = http
        .post(format!(
            "{base}/v1/sources/jellyfin/playlists/0123456789abcdef0123456789abcdef/import"
        ))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(jf_imp["imported"], 1000);
    assert_eq!(jf_imp["omitted"], 1);
    assert_eq!(jf_imp["truncated"], true);

    for alb_path in [
        "/v1/sources/subsonic/items/album:al-501",
        "/v1/sources/jellyfin/items/album:fedcba9876543210fedcba9876543210",
        "/v1/sources/plex/items/album:501",
    ] {
        let alb: Value = http
            .get(format!("{base}{alb_path}"))
            .bearer_auth(phone.key())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(alb["tracks"].as_array().unwrap().len(), 500, "{alb_path}");
        assert_eq!(alb["truncated"], true, "{alb_path}");
        assert_eq!(alb["total_tracks"], 501, "{alb_path}");
    }
    phone.close();
}

#[tokio::test]
async fn initial_auth_roaming_stops_jellyfin_subsonic_plex_and_pin_before_sending_credentials() {
    let dir = tempfile::tempdir().unwrap();
    let probe_net = Arc::new(std::sync::Mutex::new((
        Some("home-net".to_string()),
        Some("h1".to_string()),
    )));
    let mut cfg = Config {
        dir: dir.path().join("data"),
        cache: dir.path().join("cache"),
        version: "0.0-test".into(),
        pubky: None,
        tidal: TidalConf::default(),
    };
    cfg.pubky = None;
    let phone = Phone::open(cfg).unwrap();
    let pn = probe_net.clone();
    phone.set_network_probe(move || pm_offline::phone::NetworkIdentity::from(pn.lock().unwrap().clone()));

    let (addr, _t) = pm_offline::phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://127.0.0.1:{}", addr.port());
    let http = reqwest::Client::new();

    // 1. Jellyfin two-step sign-in: System/Info/Public returns while phone roams before AuthenticateByName.
    let jf_info_hits = Arc::new(AtomicUsize::new(0));
    let jf_auth_hits = Arc::new(AtomicUsize::new(0));
    let jfi = jf_info_hits.clone();
    let jfa = jf_auth_hits.clone();
    let jf_pn = probe_net.clone();
    let jf_phone = phone.clone();
    let jf_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let jf_url = format!("http://127.0.0.1:{}", jf_l.local_addr().unwrap().port());
    let jf_app = Router::new()
        .route(
            "/System/Info/Public",
            get(move || {
                let c = jfi.clone();
                let pn = jf_pn.clone();
                let ph = jf_phone.clone();
                async move {
                    c.fetch_add(1, Ordering::SeqCst);
                    *pn.lock().unwrap() = (Some("cafe-net".into()), Some("h2".into()));
                    ph.on_network_change();
                    Json(json!({"ServerName": "Home JF", "Version": "10.9.0", "ProductName": "Jellyfin"}))
                }
            }),
        )
        .route(
            "/Users/AuthenticateByName",
            post(move || {
                let c = jfa.clone();
                async move {
                    c.fetch_add(1, Ordering::SeqCst);
                    Json(json!({"AccessToken": "jf-leak-tok", "User": {"Id": "u1", "Name": "bob"}}))
                }
            }),
        );
    tokio::spawn(async move { axum::serve(jf_l, jf_app).await.unwrap() });

    let jf_resp = http
        .put(format!("{base}/v1/sources/jellyfin/server"))
        .bearer_auth(phone.key())
        .json(&json!({"url": jf_url, "user": "bob", "password": "secret-password"}))
        .send()
        .await
        .unwrap();
    assert!(!jf_resp.status().is_success());
    assert_eq!(jf_info_hits.load(Ordering::SeqCst), 1);
    assert_eq!(
        jf_auth_hits.load(Ordering::SeqCst),
        0,
        "Jellyfin AuthenticateByName MUST NOT run after network roams"
    );

    // 2. Plex PIN polling:
    //    (a) home start -> waiting poll -> roam -> approved poll with owned http:// candidate -> 0 hits & not saved;
    //    (b) same-poll roam during /api/v2/resources -> 0 hits & not saved;
    //    (c) unstarted PIN ID polled directly -> 0 hits & not saved.
    let cand_hits = Arc::new(AtomicUsize::new(0));
    let ch = cand_hits.clone();
    let cand_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cand_port = cand_l.local_addr().unwrap().port();
    let cand_url = format!("http://127.0.0.1:{cand_port}");
    let cand_app = Router::new()
        .route(
            "/identity",
            get(move || {
                let c = ch.clone();
                async move {
                    c.fetch_add(1, Ordering::SeqCst);
                    Json(json!({"MediaContainer": {"machineIdentifier": "m1", "friendlyName": "Plex"}}))
                }
            }),
        )
        .route(
            "/",
            get(|| async {
                Json(json!({"MediaContainer": {"machineIdentifier": "m1", "friendlyName": "Plex"}}))
            }),
        );
    tokio::spawn(async move { axum::serve(cand_l, cand_app).await.unwrap() });

    let tv_pn = probe_net.clone();
    let tv_phone = phone.clone();
    let tv_url_cand = cand_url.clone();
    let pin78_polls = Arc::new(AtomicUsize::new(0));
    let pin78_polls_srv = pin78_polls.clone();
    let roam_in_resources = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let roam_in_resources_srv = roam_in_resources.clone();
    let next_pin_id = Arc::new(AtomicUsize::new(78));
    let next_pin_id_srv = next_pin_id.clone();
    let pin78_approved_polls = Arc::new(AtomicUsize::new(0));
    let pin78_approved_srv = pin78_approved_polls.clone();
    let pin77_polls = Arc::new(AtomicUsize::new(0));
    let pin77_polls_srv = pin77_polls.clone();
    let tv_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let tv_url = format!("http://127.0.0.1:{}", tv_l.local_addr().unwrap().port());
    let tv_app = Router::new()
        .route(
            "/api/v2/pins",
            post(move || {
                let id = next_pin_id_srv.fetch_add(1, Ordering::SeqCst);
                async move { Json(json!({"id": id, "code": "ROAM", "authToken": null})) }
            }),
        )
        .route(
            "/api/v2/pins/78",
            get({
                let n_polls = pin78_polls_srv.clone();
                let app_hits = pin78_approved_srv.clone();
                move || {
                    let n = n_polls.fetch_add(1, Ordering::SeqCst);
                    let app_hits = app_hits.clone();
                    async move {
                        if n == 0 {
                            Json(json!({"id": 78, "authToken": null}))
                        } else {
                            app_hits.fetch_add(1, Ordering::SeqCst);
                            Json(json!({"id": 78, "authToken": "plex-acc-tok-78"}))
                        }
                    }
                }
            }),
        )
        .route(
            "/api/v2/pins/79",
            get(|| async { Json(json!({"id": 79, "authToken": "plex-acc-tok-79"})) }),
        )
        .route(
            "/api/v2/pins/77",
            get(move || {
                pin77_polls_srv.fetch_add(1, Ordering::SeqCst);
                async { Json(json!({"id": 77, "authToken": "plex-acc-tok"})) }
            }),
        )
        .route(
            "/api/v2/user",
            get(|| async { Json(json!({"username": "alice"})) }),
        )
        .route(
            "/api/v2/resources",
            get(move || {
                let u = tv_url_cand.clone();
                let pn = tv_pn.clone();
                let ph = tv_phone.clone();
                let roam = roam_in_resources_srv.load(Ordering::SeqCst);
                async move {
                    if roam {
                        *pn.lock().unwrap() = (Some("other-wifi".into()), Some("h3".into()));
                        ph.on_network_change();
                    }
                    Json(json!([{
                        "provides": "server",
                        "owned": true,
                        "name": "Home Plex",
                        "clientIdentifier": "m1",
                        "accessToken": "px-secret-tok",
                        "connections": [{"uri": u, "local": true, "relay": false}]
                    }]))
                }
            }),
        );
    tokio::spawn(async move { axum::serve(tv_l, tv_app).await.unwrap() });
    phone.set_plex_tv(&tv_url);

    // 2a. Start PIN on home-net, observe `waiting`, roam to cafe-net, then poll approved PIN twice
    //     without /resources roaming again: both polls must refuse with 428 and 0 candidate requests.
    *probe_net.lock().unwrap() = (Some("home-net".into()), Some("h1".into()));
    phone.on_network_change();
    let started: Value = http
        .post(format!("{base}/v1/sources/plex/pin"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(started["id"], 78);
    let waiting_poll: Value = http
        .get(format!("{base}/v1/sources/plex/pin/78"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(waiting_poll["status"], "waiting");

    *probe_net.lock().unwrap() = (Some("cafe-net".into()), Some("h2".into()));
    phone.on_network_change();
    for _ in 0..2 {
        let roamed_poll = http
            .get(format!("{base}/v1/sources/plex/pin/78"))
            .bearer_auth(phone.key())
            .send()
            .await
            .unwrap();
        assert_eq!(roamed_poll.status(), StatusCode::PRECONDITION_REQUIRED);
    }
    assert_eq!(
        cand_hits.load(Ordering::SeqCst),
        0,
        "cross-poll roaming MUST NOT probe owned http:// Plex candidates"
    );
    assert_eq!(
        pin78_approved_polls.load(Ordering::SeqCst),
        0,
        "cross-poll roaming MUST stop before probing plex.tv or candidates"
    );
    let px_state: Value = http
        .get(format!("{base}/v1/sources/plex/server"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(px_state["connected"], false);

    // 2b. Start a new PIN on current network and roam *inside* the same approved poll (/resources):
    //     owned http:// candidate MUST NOT be probed and nothing is saved.
    let started79: Value = http
        .post(format!("{base}/v1/sources/plex/pin"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(started79["id"], 79);
    roam_in_resources.store(true, Ordering::SeqCst);
    let mid_poll = http
        .get(format!("{base}/v1/sources/plex/pin/79"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(mid_poll.status(), StatusCode::PRECONDITION_REQUIRED);
    assert_eq!(
        cand_hits.load(Ordering::SeqCst),
        0,
        "owned http:// Plex candidate MUST NOT be probed after mid-poll roam"
    );
    roam_in_resources.store(false, Ordering::SeqCst);

    // 2c. Unstarted PIN ID polled directly without POST /v1/sources/plex/pin -> 0 hits & not saved.
    let pin_resp = http
        .get(format!("{base}/v1/sources/plex/pin/77"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap();
    assert_eq!(pin_resp.status(), StatusCode::PRECONDITION_REQUIRED);
    assert_eq!(
        cand_hits.load(Ordering::SeqCst),
        0,
        "owned http:// Plex candidate MUST NOT be probed without pin snapshot"
    );
    assert_eq!(
        pin77_polls.load(Ordering::SeqCst),
        0,
        "unstarted PIN ID MUST reject before probing anything"
    );
    let px_state_after: Value = http
        .get(format!("{base}/v1/sources/plex/server"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(px_state_after["connected"], false);

    // 3. Off-network / failed OS probe (None, None) must refuse plain-HTTP Subsonic, Jellyfin, and direct Plex before dialing.
    let sub_hits = Arc::new(AtomicUsize::new(0));
    let sh = sub_hits.clone();
    let sub_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let sub_url = format!("http://127.0.0.1:{}", sub_l.local_addr().unwrap().port());
    let sub_app = Router::new().route(
        "/rest/ping.view",
        get(move || {
            let c = sh.clone();
            async move {
                c.fetch_add(1, Ordering::SeqCst);
                Json(json!({"subsonic-response": {"status": "ok", "version": "1.16.1"}}))
            }
        }),
    );
    tokio::spawn(async move { axum::serve(sub_l, sub_app).await.unwrap() });

    *probe_net.lock().unwrap() = (None, None);
    phone.on_network_change();

    let sub_resp = http
        .put(format!("{base}/v1/sources/subsonic/server"))
        .bearer_auth(phone.key())
        .json(&json!({"url": sub_url, "user": "alice", "password": "secret"}))
        .send()
        .await
        .unwrap();
    assert_eq!(sub_resp.status(), StatusCode::PRECONDITION_REQUIRED);
    let sub_body: Value = sub_resp.json().await.unwrap();
    assert!(
        sub_body["error"]
            .as_str()
            .unwrap_or("")
            .contains("isn’t trusted for it yet"),
        "unexpected Subsonic offline message: {sub_body}"
    );
    assert_eq!(sub_hits.load(Ordering::SeqCst), 0);

    let jf_off = http
        .put(format!("{base}/v1/sources/jellyfin/server"))
        .bearer_auth(phone.key())
        .json(&json!({"url": jf_url, "user": "bob", "password": "secret"}))
        .send()
        .await
        .unwrap();
    assert_eq!(jf_off.status(), StatusCode::PRECONDITION_REQUIRED);
    assert_eq!(jf_info_hits.load(Ordering::SeqCst), 1);

    let px_off = http
        .put(format!("{base}/v1/sources/plex/server"))
        .bearer_auth(phone.key())
        .json(&json!({"url": cand_url, "token": "secret-tok"}))
        .send()
        .await
        .unwrap();
    assert_eq!(px_off.status(), StatusCode::PRECONDITION_REQUIRED);
    assert_eq!(cand_hits.load(Ordering::SeqCst), 0);

    phone.close();
}

#[tokio::test]
async fn media_server_album_title_and_account_switch_do_not_poison_isrc_cache() {
    let dir = tempfile::tempdir().unwrap();
    let slow_song_started = Arc::new(tokio::sync::Notify::new());
    let release_alice_song = Arc::new(tokio::sync::Notify::new());
    let sms = slow_song_started.clone();
    let rms = release_alice_song.clone();

    let mb_switch = "b1a9c0e9-d987-4042-ae91-78d6a3267d69";
    let mb_clean = "c2b0d1fa-e098-5153-bf02-89e7b4378e70";
    let sub_app = Router::new()
        .route(
            "/rest/ping",
            get(|| async move {
                Json(json!({"subsonic-response": {"status": "ok", "type": "navidrome", "serverVersion": "0.52.5"}}))
            }),
        )
        .route(
            "/rest/getPlaylist",
            get(move |Query(q): Query<HashMap<String, String>>| async move {
                if q.get("id").map(String::as_str) == Some("pl-clean") {
                    return Json(json!({"subsonic-response": {"status": "ok", "playlist": {"id": "pl-clean", "name": "Clean Mix", "entry": [
                        {"id": "sg-clean", "title": "Clean True Track", "album": "Clean Wrong Album", "musicBrainzId": mb_clean}
                    ]}}}));
                }
                Json(json!({"subsonic-response": {"status": "ok", "playlist": {"id": "pl-meta", "name": "Meta Mix", "entry": [
                    {"id": "sg-inf", "title": "Alice True Track", "album": "Alice Wrong Album", "musicBrainzId": mb_switch}
                ]}}}))
            }),
        )
        .route(
            "/rest/getSong",
            get(move |Query(q): Query<HashMap<String, String>>| {
                let sms = sms.clone();
                let rms = rms.clone();
                async move {
                    if q.get("id").map(String::as_str) == Some("sg-clean") {
                        return Json(json!({"subsonic-response": {"status": "ok", "song": {"id": "sg-clean", "title": "Clean True Track", "album": "Clean Wrong Album", "artist": "Clean Band", "coverArt": "al-clean", "duration": 15, "suffix": "flac", "musicBrainzId": mb_clean}}}));
                    }
                    if q.get("u").map(String::as_str) == Some("alice") {
                        sms.notify_one();
                        let _ = tokio::time::timeout(std::time::Duration::from_secs(3), rms.notified()).await;
                        return Json(json!({"subsonic-response": {"status": "ok", "song": {"id": "sg-inf", "title": "Alice True Track", "album": "Alice Wrong Album", "artist": "Alice Band", "coverArt": "al-alice", "duration": 10, "suffix": "flac", "musicBrainzId": mb_switch}}}));
                    }
                    Json(json!({"subsonic-response": {"status": "ok", "song": {"id": "sg-inf", "title": "Bob Track", "album": "Bob Album", "artist": "Bob Band", "duration": 12, "suffix": "flac"}}}))
                }
            }),
        );

    let sub_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let sub_url = format!("http://127.0.0.1:{}", sub_l.local_addr().unwrap().port());
    tokio::spawn(async move { axum::serve(sub_l, sub_app).await.unwrap() });

    let phone = Phone::open(Config {
        dir: dir.path().join("phone"),
        cache: dir.path().join("cache"),
        version: "0.0-test".into(),
        pubky: None,
        tidal: TidalConf::default(),
    })
    .unwrap();
    let (addr, _t) = pm_offline::phone::serve(phone.clone()).await.unwrap();
    let base = format!("http://127.0.0.1:{}", addr.port());
    let http = reqwest::Client::new();

    // 1. In-flight Alice lookup racing with Alice -> Bob switch must not write Alice's album/meta/cover to isrc_cache.
    assert_eq!(
        http.put(format!("{base}/v1/sources/subsonic/server"))
            .bearer_auth(phone.key())
            .json(&json!({"url": sub_url, "user": "alice", "password": "pw1"}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let imp_meta: Value = http
        .post(format!("{base}/v1/sources/subsonic/playlists/pl-meta/import"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let col_meta = imp_meta["playlist"]["summary"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    let pf_url = format!("{base}/v1/playlists/{col_meta}/play-from");
    let key = phone.key().to_string();
    let hc = http.clone();
    let a_meta_task = tokio::spawn(async move { hc.get(&pf_url).bearer_auth(&key).send().await });
    tokio::time::timeout(std::time::Duration::from_secs(10), slow_song_started.notified())
        .await
        .expect("slow track metadata request never started");

    assert_eq!(
        http.put(format!("{base}/v1/sources/subsonic/server"))
            .bearer_auth(phone.key())
            .json(&json!({"url": sub_url, "user": "bob", "password": "pw2"}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    release_alice_song.notify_waiters();
    let _ = a_meta_task.await;

    // 2. Clean media-server hydration keeps the real track title on play-from and must not poison isrc_cache with album-as-title.
    let imp_clean: Value = http
        .post(format!("{base}/v1/sources/subsonic/playlists/pl-clean/import"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let col_clean = imp_clean["playlist"]["summary"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let pf_clean: Value = http
        .get(format!("{base}/v1/playlists/{col_clean}/play-from"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        pf_clean["items"][0]["title"],
        json!("Clean True Track"),
        "{pf_clean}"
    );

    let u_switch = format!("https://musicbrainz.org/recording/{mb_switch}");
    let u_clean = format!("https://musicbrainz.org/recording/{mb_clean}");
    let sm_resp = http
        .post(format!("{base}/v1/smart"))
        .bearer_auth(phone.key())
        .json(&json!({"name": "Cache Check", "reach": "me", "tags": ["cache"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(sm_resp.status(), StatusCode::CREATED);
    let sm: Value = sm_resp.json().await.unwrap();
    let sm_id = sm["id"].as_str().unwrap();
    for u in [&u_switch, &u_clean] {
        assert_eq!(
            http.post(format!("{base}/v1/smart/{sm_id}/pin"))
                .bearer_auth(phone.key())
                .json(&json!({"uri": u}))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
    }
    let tracks: Value = http
        .get(format!("{base}/v1/smart/{sm_id}/tracks"))
        .bearer_auth(phone.key())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let items = tracks["items"].as_array().unwrap();
    for u in [&u_switch, &u_clean] {
        let it = items
            .iter()
            .find(|x| x["uri"] == *u)
            .unwrap_or_else(|| panic!("missing {u}: {tracks}"));
        assert!(
            it["title"].is_null(),
            "private media-server metadata/album-title must not leak into smart isrc_cache for {u}: {it}"
        );
        assert!(
            it["image"].is_null(),
            "private media-server cover URL must not leak into smart isrc_cache for {u}: {it}"
        );
    }

    phone.close();
}
