//! TIDAL: sign-in ways, search and streams against a mock.
//!
//! Part of pm-api's unit tests (`mod tests` in lib.rs, which holds the helpers these use). A new
//! test of this area goes at the end of this file.

use super::*;

/// TIDAL full tracks (unofficial) against a mock of TIDAL's auth and private API: the device
/// sign-in, a BTS stream and a DASH stream read whole, an encrypted track refused, and a
/// refused client switching the mode off (playback then falls back to the official path).
#[tokio::test]
async fn tidal_full_tracks_sign_in_and_stream_from_a_mock() {
    use base64::Engine;
    let flac = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-audio/tests/fixtures/60_mono_audio.flac"
    ))
    .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let base = format!("http://127.0.0.1:{port}");
    let b64 = |v: &str| base64::engine::general_purpose::STANDARD.encode(v);
    let polls = Arc::new(std::sync::atomic::AtomicU32::new(0));
    let mpd = format!(
        r#"<MPD><Period><AdaptationSet mimeType="audio/mp4"><Representation codecs="flac" audioSamplingRate="96000"><SegmentTemplate initialization="{base}/seg/init" media="{base}/seg/$Number$" startNumber="1"><SegmentTimeline><S d="1" r="1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>"#
    );
    let bts = format!(
        r#"{{"mimeType":"audio/flac","codecs":"flac","encryptionType":"NONE","urls":["{base}/file.flac"]}}"#
    );
    let enc = format!(
        r#"{{"mimeType":"audio/flac","codecs":"flac","encryptionType":"OLD_AES","urls":["{base}/file.flac"]}}"#
    );
    let mock = Router::new()
        .route(
            "/v1/oauth2/device_authorization",
            post(|body: String| async move {
                // An app from TIDAL's developer portal gets TIDAL's refusal
                if body.contains("client_id=portal-app") {
                    return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "invalid_request", "error_description": "Client is not a Limited Input Device client"})));
                }
                if body.contains("client_id=nobody") {
                    return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({"error": "invalid_client"})));
                }
                assert!(body.contains("client_id=dev-id"), "{body}");
                (StatusCode::OK, Json(serde_json::json!({"deviceCode": "DC", "userCode": "ABCDE", "verificationUriComplete": "link.tidal.com/ABCDE", "expiresIn": 300, "interval": 1})))
            }),
        )
        .route(
            "/v1/oauth2/token",
            post({
                let polls = polls.clone();
                move |body: String| {
                    let polls = polls.clone();
                    async move {
                        if !body.contains("client_secret=dev-secret") {
                            return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({"error": "invalid_client", "error_description": "Client authentication failed"})));
                        }
                        // The first token request (the check's, below) waits; the owner approves at the next
                        if polls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                            return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "authorization_pending"})));
                        }
                        (StatusCode::OK, Json(serde_json::json!({"access_token": "AT", "refresh_token": "RT", "expires_in": 3600})))
                    }
                }
            }),
        )
        .route(
            "/v1/sessions",
            get(|| async { Json(serde_json::json!({"userId": 42, "countryCode": "CH", "sessionId": "sid"})) }),
        )
        .route(
            "/v1/tracks/{id}/playbackinfopostpaywall",
            get(move |Path(id): Path<String>, q: axum::extract::Query<std::collections::HashMap<String, String>>| {
                let (mpd, bts, enc) = (mpd.clone(), bts.clone(), enc.clone());
                async move {
                    assert_eq!(q.get("countryCode").map(String::as_str), Some("CH"));
                    assert_eq!(q.get("audioquality").map(String::as_str), Some("HI_RES_LOSSLESS"));
                    let (kind, m) = match id.as_str() {
                        "1" => ("application/vnd.tidal.bts", bts),
                        "2" => ("application/dash+xml", mpd),
                        "3" => ("application/vnd.tidal.bts", enc),
                        _ => return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({"userMessage": "client not allowed"}))),
                    };
                    (StatusCode::OK, Json(serde_json::json!({"assetPresentation": "FULL", "manifestMimeType": kind, "manifest": b64(&m)})))
                }
            }),
        )
        .route("/file.flac", get(move || { let f = flac.clone(); async move { f } }))
        .route("/seg/{n}", get(|Path(n): Path<String>| async move { format!("[{n}]") }));
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    {
        let mut ep = s.tidal.write().unwrap();
        ep.auth_base = base.clone();
        ep.v1_base = format!("{base}/v1");
    }
    let app = router(s.clone());
    let (_, st) = call(&app, "GET", "/v1/sources/tidal/unofficial", None).await;
    assert_eq!(st["enabled"], false, "off by default");
    assert!(st["warning"].as_str().unwrap().contains("not approved"));
    let (st, r) = call(&app, "POST", "/v1/sources/tidal/unofficial/login", None).await;
    assert_eq!(st, StatusCode::BAD_GATEWAY, "no device client yet: {r}");
    // A developer-portal app is not a device client: plain words, not TIDAL's raw error
    let (_, _) = call(
        &app,
        "PUT",
        "/v1/sources/tidal/unofficial",
        Some(serde_json::json!({"client_id": "portal-app", "client_secret": "portal-secret"})),
    )
    .await;
    let (st, r) = call(&app, "POST", "/v1/sources/tidal/unofficial/login", None).await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{r}");
    assert_eq!(r["error"], tidal_unofficial::NOT_A_DEVICE_CLIENT, "{r}");
    // The client check (the step card's Check): an unknown ID, a portal app, a wrong secret and
    // a good client, each in its own words, nothing saved
    let check = |id: &str, secret: &str| {
        let app = app.clone();
        let body = serde_json::json!({"client_id": id, "client_secret": secret});
        async move {
            call(
                &app,
                "POST",
                "/v1/sources/tidal/unofficial/client/check",
                Some(body),
            )
            .await
            .1
        }
    };
    let r = check("nobody", "x").await;
    assert_eq!(r["ok"], false, "{r}");
    assert!(
        r["detail"]
            .as_str()
            .unwrap()
            .contains("doesn't know this client ID"),
        "{r}"
    );
    let r = check("portal-app", "x").await;
    assert_eq!(
        (r["ok"].as_bool(), r["detail"].as_str()),
        (Some(false), Some(tidal_unofficial::NOT_A_DEVICE_CLIENT)),
        "{r}"
    );
    let r = check("dev-id", "wrong").await;
    assert!(
        r["ok"] == false && r["detail"].as_str().unwrap().contains("secret"),
        "{r}"
    );
    let r = check("dev-id", "dev-secret").await;
    assert!(
        r["ok"] == true && r["detail"].as_str().unwrap().starts_with("OK"),
        "{r}"
    );
    let (_, st) = call(&app, "GET", "/v1/sources/tidal/unofficial", None).await;
    assert_eq!(
        st["client_from"], "settings",
        "a check saves nothing: the portal app is still set: {st}"
    );
    let (_, r) = call(
        &app,
        "PUT",
        "/v1/sources/tidal/unofficial",
        Some(serde_json::json!({"client_id": "dev-id", "client_secret": "dev-secret"})),
    )
    .await;
    assert_eq!(r["client_from"], "settings");
    let (st, r) = call(&app, "POST", "/v1/sources/tidal/unofficial/login", None).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(r["pending"]["user_code"], "ABCDE");
    assert_eq!(r["pending"]["uri"], "https://link.tidal.com/ABCDE");
    let mut signed = serde_json::Value::Null;
    for _ in 0..50 {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let (_, r) = call(&app, "GET", "/v1/sources/tidal/unofficial", None).await;
        if r["signed_in"] == true {
            signed = r;
            break;
        }
    }
    assert_eq!(signed["user"], "42", "{signed}");
    assert_eq!(signed["enabled"], true, "signing in switches the mode on");
    assert!(signed.get("pending").is_none());

    let open = |id: &'static str| {
        let s = s.clone();
        tokio::task::spawn_blocking(move || {
            use std::io::Read;
            let ep = s.tidal.read().unwrap().clone();
            let r = crate::tidal_unofficial::open_blocking(&s.library, &ep, id, &accounts::Who::Owner);
            crate::tidal_unofficial::record(&s.library, &accounts::Who::Owner, &r);
            r.map(|o| {
                o.map(|mut f| {
                    let mut b = Vec::new();
                    f.reader.read_to_end(&mut b).unwrap();
                    (f.ext, b)
                })
            })
        })
    };
    let (ext, bytes) = open("1").await.unwrap().unwrap().unwrap();
    assert_eq!(ext, "flac");
    assert!(
        bytes.starts_with(b"fLaC") && bytes.len() > 1000,
        "the whole file through BTS"
    );
    let (ext, bytes) = open("2").await.unwrap().unwrap().unwrap();
    assert_eq!(
        (ext, String::from_utf8(bytes).unwrap().as_str()),
        ("m4a", "[init][1][2]"),
        "DASH: init, then the segments in order"
    );
    match open("3").await.unwrap() {
        Err(crate::tidal_unofficial::FullError::Track(e)) => assert!(e.contains("encrypted"), "{e}"),
        other => panic!(
            "an encrypted track is refused, never decrypted: {:?}",
            other.map(|o| o.map(|x| x.0))
        ),
    }
    let (_, r) = call(&app, "GET", "/v1/sources/tidal/unofficial", None).await;
    assert_eq!(r["enabled"], true, "one track's trouble leaves the mode on");
    match open("9").await.unwrap() {
        Err(crate::tidal_unofficial::FullError::Mode(e)) => {
            assert!(e.contains("client not allowed"), "{e}")
        }
        other => panic!(
            "a refused client is the mode's failure: {:?}",
            other.map(|o| o.map(|x| x.0))
        ),
    }
    let (_, r) = call(&app, "GET", "/v1/sources/tidal/unofficial", None).await;
    assert_eq!(r["enabled"], false, "the mode switched itself off: {r}");
    assert_eq!(r["health"]["ok"], false);
    assert_eq!(r["signed_in"], true, "the sign-in is kept for Retry");
    assert!(
        open("1").await.unwrap().unwrap().is_none(),
        "off: the official path plays"
    );
    let (_, r) = call(
        &app,
        "PUT",
        "/v1/sources/tidal/unofficial",
        Some(serde_json::json!({"enabled": true})),
    )
    .await;
    assert!(r["enabled"] == true && r.get("health").is_none(), "Retry: {r}");
    let (st, _) = call(
        &app,
        "PUT",
        "/v1/sources/tidal/unofficial",
        Some(serde_json::json!({"quality": "best"})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
}

/// Behind a reverse proxy with no public_url, the TIDAL redirect URI is
/// built from the request the browser made.
#[tokio::test]
async fn the_tidal_redirect_follows_the_request_host() {
    let dir = tempfile::tempdir().unwrap();
    // A node reached by another name than localhost has a token
    let s = state(dir.path(), Some("s3cret")).await;
    // The node's own app, with its secret: the sign-in comes straight back
    s.tidal.write().unwrap().creds = tidal::TidalCredentials {
        client_id: "cid".into(),
        client_secret: "sec".into(),
        scopes: String::new(),
    };
    let app = router(s);
    let req = Request::builder()
        .uri("/v1/sources/tidal/status")
        .header("host", "music.example")
        .header("x-forwarded-proto", "https")
        .header("authorization", "Bearer s3cret")
        .body(Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(v["redirect_uri"], "https://music.example/tidal/callback");
}

#[tokio::test]
async fn tidal_searches_signs_in_and_lists_albums() {
    use axum::extract::RawQuery;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let base = format!("http://127.0.0.1:{port}");
    let tokens = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let tokens2 = tokens.clone();
    let album = serde_json::json!({"id": "20115556", "type": "albums", "attributes": {"title": "Random Access Memories", "releaseDate": "2013-05-17", "mediaTags": ["LOSSLESS"], "barcodeId": "886443927087"},
        "relationships": {"artists": {"data": [{"id": "3996", "type": "artists"}]}, "coverArt": {"data": [{"id": "art1", "type": "artworks"}]},
                          "items": {"data": [{"id": "20115564", "type": "tracks", "meta": {"trackNumber": 8, "volumeNumber": 1}}, {"id": "20115557", "type": "tracks", "meta": {"trackNumber": 1, "volumeNumber": 1}}]}}});
    let artist = serde_json::json!({"id": "3996", "type": "artists", "attributes": {"name": "Daft Punk"}});
    let art = serde_json::json!({"id": "art1", "type": "artworks", "attributes": {"files": [{"href": "https://img/160.jpg", "meta": {"width": 160, "height": 160}}, {"href": "https://img/640.jpg", "meta": {"width": 640, "height": 640}}]}});
    let track = |id: &str, title: &str| {
        serde_json::json!({"id": id, "type": "tracks", "attributes": {"title": title, "isrc": "USQX91300108", "duration": "PT6M9S", "mediaTags": ["HIRES_LOSSLESS"]},
        "relationships": {"artists": {"data": [{"id": "3996", "type": "artists"}]}, "albums": {"data": [{"id": "20115556", "type": "albums"}]}}})
    };
    let (t1, t2) = (
        track("20115564", "Get Lucky"),
        track("20115557", "Give Life Back to Music"),
    );
    let mock = Router::new()
        .route(
            "/v1/oauth2/token",
            post(move |body: String| {
                let tokens = tokens2.clone();
                async move {
                    let grant = body.split('&').find(|p| p.starts_with("grant_type=")).unwrap_or("").to_string();
                    tokens.lock().unwrap().push(body.clone());
                    if grant.ends_with("client_credentials") {
                        Json(serde_json::json!({"access_token": "app-token", "expires_in": 14400, "token_type": "Bearer"}))
                    } else {
                        assert!(body.contains("code_verifier="), "{body}");
                        assert!(body.contains("code=the-code"), "{body}");
                        Json(serde_json::json!({"access_token": "user-token", "refresh_token": "refresh-1", "expires_in": 3600, "user_id": 4242, "scope": "playback collection.read"}))
                    }
                }
            }),
        )
        .route("/users/{id}", get(|| async { Json(serde_json::json!({"data": {"id": "4242", "type": "users", "attributes": {"country": "DE"}}})) }))
        .route(
            "/searchResults",
            get({
                let (album, t1) = (album.clone(), t1.clone());
                move |RawQuery(q): RawQuery| {
                    let (album, t1) = (album.clone(), t1.clone());
                    async move {
                        let q = q.unwrap_or_default();
                        assert!(q.contains("filter%5Bquery%5D=daft+punk") || q.contains("filter%5Bquery%5D=daft%20punk"), "{q}");
                        if q.contains("include=albums") {
                            Json(serde_json::json!({"data": [{"id": "s", "type": "searchResults", "relationships": {"albums": {"data": [{"id": "20115556", "type": "albums"}]}}}], "included": [album]}))
                        } else if q.contains("include=artists") {
                            Json(serde_json::json!({"data": [{"id": "s", "type": "searchResults", "relationships": {"artists": {"data": [{"id": "3996", "type": "artists"}]}}}]}))
                        } else {
                            Json(serde_json::json!({"data": [{"id": "s", "type": "searchResults", "relationships": {"tracks": {"data": [{"id": "20115564", "type": "tracks"}]}}}], "included": [t1]}))
                        }
                    }
                }
            }),
        )
        .route("/albums", get({ let (album, artist, art) = (album.clone(), artist.clone(), art.clone()); move || async move { Json(serde_json::json!({"data": [album], "included": [artist, art]})) } }))
        .route("/albums/{id}", get({ let (album, artist, art, t1, t2) = (album.clone(), artist.clone(), art.clone(), t1.clone(), t2.clone()); move || async move { Json(serde_json::json!({"data": album, "included": [artist, art, t1, t2]})) } }))
        .route("/tracks", get({ let (t1, artist, album, art) = (t1.clone(), artist.clone(), album.clone(), art.clone()); move || async move { Json(serde_json::json!({"data": [t1], "included": [artist, album, art]})) } }))
        .route(
            "/tracks/{id}",
            get({
                let (t1, t2, artist, album, art) = (
                    t1.clone(),
                    t2.clone(),
                    artist.clone(),
                    album.clone(),
                    art.clone(),
                );
                move |Path(id): Path<String>| {
                    let (t1, mut t2, artist, album, art) = (
                        t1.clone(),
                        t2.clone(),
                        artist.clone(),
                        album.clone(),
                        art.clone(),
                    );
                    async move {
                        let data = if id == "20115557" {
                            t2["attributes"]["isrc"] = serde_json::Value::Null;
                            t2
                        } else {
                            t1
                        };
                        Json(serde_json::json!({"data": data, "included": [artist, album, art]}))
                    }
                }
            }),
        )
        .route(
            "/userCollectionTracks/{uid}/relationships/items",
            get(|Path(uid): Path<String>| async move {
                assert_eq!(uid, "me");
                Json(serde_json::json!({"data": [{"id": "20115564", "type": "tracks"}]}))
            }),
        )
        .route(
            "/userCollectionAlbums/{uid}/relationships/items",
            get(|| async { Json(serde_json::json!({"data": [{"id": "20115556", "type": "albums"}]})) }),
        )
        .route(
            "/playlists",
            get(|RawQuery(q): RawQuery| async move {
                assert!(q.unwrap_or_default().contains("owners.id%5D=4242"), "owner filter");
                Json(serde_json::json!({"data": [{"id": "pl-1", "type": "playlists", "attributes": {"name": "Road trip", "description": "", "numberOfTrackItems": 2}}]}))
            }),
        )
        .route(
            "/playlists/{id}",
            get(|| async { Json(serde_json::json!({"data": {"id": "pl-1", "type": "playlists", "attributes": {"name": "Road trip"}}})) }),
        )
        .route(
            "/playlists/{id}/relationships/items",
            get({
                let (t1, t2) = (t1.clone(), t2.clone());
                move || async move {
                    let mut t2 = t2.clone();
                    t2["attributes"]["isrc"] = serde_json::Value::Null;
                    Json(serde_json::json!({"data": [{"id": "20115564", "type": "tracks"}, {"id": "20115557", "type": "tracks"}, {"id": "v1", "type": "videos"}], "included": [t1, t2]}))
                }
            }),
        )
        .route(
            "/artists",
            get(|| async {
                Json(serde_json::json!({"data": [{"id": "3996", "type": "artists", "attributes": {"name": "Daft Punk", "numberOfFollowers": 12}, "relationships": {"profileArt": {"data": [{"id": "pa1", "type": "artworks"}]}}}],
                    "included": [{"id": "pa1", "type": "artworks", "attributes": {"files": [{"href": "https://img/artist.jpg", "meta": {"width": 640, "height": 640}}]}}]}))
            }),
        )
        .route(
            "/artists/{id}/relationships/albums",
            get(|| async { Json(serde_json::json!({"data": [{"id": "20115556", "type": "albums"}]})) }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    {
        let mut ep = s.tidal.write().unwrap();
        ep.api_base = base.clone();
        ep.auth_base = base.clone();
        ep.login_base = base.clone();
    }
    let app = router(s.clone());
    // Not configured: the source says so and login refuses.
    let (_, srcs) = call(&app, "GET", "/v1/sources", None).await;
    let tidal = srcs
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["id"] == "tidal")
        .unwrap();
    assert!(tidal["status"].as_str().unwrap().starts_with("not configured"));
    let (st, _) = call(&app, "GET", "/v1/sources/tidal/login", None).await;
    assert_eq!(st, StatusCode::PRECONDITION_FAILED);
    s.tidal.write().unwrap().creds = tidal::TidalCredentials {
        client_id: "cid".into(),
        client_secret: "sec".into(),
        scopes: String::new(),
    };
    // Search with the app token: albums carry artists and art, tracks carry artists.
    let (st, r) = call(
        &app,
        "GET",
        "/v1/sources/tidal/search?q=daft%20punk&limit=10",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    let items = r["items"].as_array().unwrap();
    assert_eq!(items[0]["kind"], "artist", "artists come first: {r}");
    assert_eq!(items[0]["id"], "artist:3996");
    assert_eq!(items[0]["image"], "https://img/artist.jpg");
    assert_eq!(items[1]["kind"], "album");
    assert_eq!(items[1]["creator"], "Daft Punk");
    assert_eq!(items[1]["image"], "https://img/640.jpg");
    assert_eq!(items[1]["url"], "https://tidal.com/browse/album/20115556");
    assert_eq!(items[2]["kind"], "track");
    assert_eq!(items[2]["title"], "Get Lucky");
    assert_eq!(items[2]["creator"], "Daft Punk");
    assert_eq!(items[2]["duration_ms"], 369_000);
    // An artist page lists the artist's albums with library matches.
    let (st, a) = call(&app, "GET", "/v1/sources/tidal/artists/artist:3996", None).await;
    assert_eq!(st, StatusCode::OK, "{a}");
    assert_eq!(a["name"], "Daft Punk");
    assert_eq!(a["albums"][0]["id"], "album:20115556");
    let (st, _) = call(&app, "GET", "/v1/sources/archive/artists/x", None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert!(tokens
        .lock()
        .unwrap()
        .iter()
        .any(|b| b.contains("client_credentials")));
    // An album item lists its tracks in order with hi-res labels and tidal: URIs.
    let (st, it) = call(&app, "GET", "/v1/sources/tidal/items/album:20115556", None).await;
    assert_eq!(st, StatusCode::OK, "{it}");
    assert_eq!(it["title"], "Random Access Memories");
    assert_eq!(it["creator"], "Daft Punk");
    assert_eq!(it["year"], 2013);
    let tracks = it["tracks"].as_array().unwrap();
    assert_eq!(tracks.len(), 2);
    assert_eq!(tracks[0]["track_no"], 8);
    assert_eq!(tracks[0]["url"], "tidal:track:20115564");
    assert_eq!(tracks[0]["duration_ms"], 369_000);
    assert_eq!(tracks[0]["format"], "FLAC hi-res (TIDAL)");
    let (st, _) = call(&app, "GET", "/v1/sources/tidal/items/nope", None).await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    // One song's page names its album (a download tags the song with it)
    let (st, one) = call(&app, "GET", "/v1/sources/tidal/items/track:20115564", None).await;
    assert_eq!(st, StatusCode::OK, "{one}");
    assert_eq!(one["description"], "From Random Access Memories", "{one}");
    // Unified search: the library answer carries TIDAL hits, flagged when the
    // library already has the same ISRC or UPC.
    {
        let lib = s.library.lock().unwrap();
        let mut t = pm_model::Track {
            id: None,
            title: "Get Lucky".into(),
            artists: vec![pm_model::Artist {
                id: None,
                name: "Daft Punk".into(),
                mbid: None,
            }],
            album: Some(pm_model::Album {
                id: None,
                title: "Random Access Memories".into(),
                album_artist: Some("Daft Punk".into()),
                release_mbid: None,
                release_group_mbid: None,
                year: Some(2013),
                upc: pm_model::Upc::parse("886443927087").ok(),
                total_discs: None,
            }),
            track_no: Some(8),
            disc_no: None,
            duration_ms: Some(369_000),
            file: pm_model::AudioFile {
                path: dir.path().join("get-lucky.flac"),
                size_bytes: 1,
                mtime_unix: 0,
                container: "flac".into(),
                format: pm_model::AudioFormat::pcm(44_100, 16, 2),
                duration_ms: Some(369_000),
            },
            recording_mbid: None,
            isrc: pm_model::Isrc::parse("USQX91300108").ok(),
            acoustid: None,
            canonical: Some((
                pm_model::MusicUri::Isrc {
                    isrc: pm_model::Isrc::parse("USQX91300108").unwrap(),
                },
                pm_model::Confidence::TaggedIsrc,
            )),
            replaygain_track_gain_db: None,
            replaygain_album_gain_db: None,
            genres: vec![],
        };
        t.id = None;
        lib.upsert_track(&t).unwrap();
    }
    let (st, r) = call(&app, "GET", "/v1/library/search?q=daft%20punk", None).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(r["tracks"][0]["title"], "Get Lucky");
    let src = r["sources"].as_array().unwrap();
    assert_eq!(src.len(), 1, "{r}");
    assert_eq!(src[0]["source"], "tidal");
    let tidal_hits = src[0]["items"].as_array().unwrap();
    let track_hit = tidal_hits.iter().find(|h| h["kind"] == "track").unwrap();
    assert_eq!(track_hit["isrc"], "USQX91300108");
    assert!(track_hit["library_track_id"].is_i64(), "{track_hit}");
    let album_hit = tidal_hits.iter().find(|h| h["kind"] == "album").unwrap();
    assert_eq!(album_hit["upc"], "886443927087");
    assert!(album_hit["library_album_id"].is_i64(), "{album_hit}");
    let (_, r) = call(&app, "GET", "/v1/library/search?q=daft%20punk&sources=0", None).await;
    assert!(r["sources"].as_array().unwrap().is_empty());
    // Versions: the library album and track point back at TIDAL by UPC / ISRC.
    let lid = track_hit["library_track_id"].as_i64().unwrap();
    let aid = album_hit["library_album_id"].as_i64().unwrap();
    let (st, v) = call(&app, "GET", &format!("/v1/library/albums/{aid}/versions"), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v[0]["id"], "album:20115556");
    assert!(v[0]["label"].as_str().unwrap().starts_with("TIDAL"));
    let (st, v) = call(&app, "GET", &format!("/v1/library/tracks/{lid}/versions"), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v[0]["uri"], "tidal:track:20115564");
    // Sign-in: the login URL carries PKCE, the callback exchanges the code and stores the user.
    let (st, l) = call(&app, "GET", "/v1/sources/tidal/login", None).await;
    assert_eq!(st, StatusCode::OK);
    let url = url::Url::parse(l["url"].as_str().unwrap()).unwrap();
    let q: std::collections::HashMap<String, String> = url.query_pairs().into_owned().collect();
    assert_eq!(q["code_challenge_method"], "S256");
    assert!(q["scope"].contains("playback"));
    assert!(q["redirect_uri"].ends_with("/tidal/callback"));
    let state_param = q["state"].clone();
    let req = Request::builder()
        .uri(format!("/tidal/callback?code=the-code&state={state_param}"))
        .body(Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::SEE_OTHER, "callback redirects");
    assert_eq!(resp.headers().get("location").unwrap(), "/?tidal=signed_in");
    let (_, stv) = call(&app, "GET", "/v1/sources/tidal/status", None).await;
    assert_eq!(stv["signed_in"], true, "{stv}");
    assert_eq!(stv["user_id"], "4242");
    assert_eq!(stv["country"], "DE");
    let (_, srcs) = call(&app, "GET", "/v1/sources", None).await;
    let tidal = srcs
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["id"] == "tidal")
        .unwrap();
    assert_eq!(tidal["status"], "ready");
    // Signed in: the collection lists, and imports land as favourites and a Pubky playlist.
    let (st, c) = call(&app, "GET", "/v1/sources/tidal/collection", None).await;
    assert_eq!(st, StatusCode::OK, "{c}");
    assert_eq!(c["tracks"][0]["title"], "Get Lucky");
    assert_eq!(c["albums"][0]["creator"], "Daft Punk");
    // The same music, live in Library (one page per kind), and a playlist opens with its songs
    let (st, lp) = call(&app, "GET", "/v1/sources/tidal/library/tracks?limit=10", None).await;
    assert_eq!(st, StatusCode::OK, "{lp}");
    assert_eq!(lp["kind"], "tracks");
    assert_eq!(
        lp["items"][0]["uri"], "tidal:track:20115564",
        "playable at once: {lp}"
    );
    assert!(lp.get("next").is_none(), "one page: {lp}");
    let (_, la) = call(&app, "GET", "/v1/sources/tidal/library/albums", None).await;
    assert_eq!(la["items"][0]["id"], "album:20115556", "{la}");
    let (st, _) = call(&app, "GET", "/v1/sources/tidal/library/videos", None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let (st, pl) = call(&app, "GET", "/v1/sources/tidal/items/playlist:pl-1", None).await;
    assert_eq!(st, StatusCode::OK, "{pl}");
    assert_eq!(pl["title"], "Road trip");
    assert_eq!(pl["tracks"][0]["url"], "tidal:track:20115564", "{pl}");
    assert_eq!(pl["tracks"][0]["image"], "https://img/640.jpg", "{pl}");
    assert_eq!(pl["tracks"][0]["album"], "Random Access Memories", "{pl}");
    assert_eq!(
        pl["tracks"][0]["album_url"], "https://tidal.com/browse/album/20115556",
        "{pl}"
    );
    let (st, _) = call(&app, "GET", "/v1/sources/tidal/items/playlist:..%2Fx", None).await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    let (st, r) = call(&app, "POST", "/v1/sources/tidal/collection/import", None).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(r["imported"], 2);
    let (_, favs) = call(&app, "GET", "/v1/bookmarks", None).await;
    let uris: Vec<&str> = favs["uris"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|u| u.as_str())
        .collect();
    assert!(
        uris.contains(&"https://musicbrainz.org/isrc/USQX91300108"),
        "{uris:?}"
    );
    assert!(
        uris.iter().any(|u| u.contains("tidal.com/album/20115556")),
        "{uris:?}"
    );
    let (st, pls) = call(&app, "GET", "/v1/sources/tidal/playlists", None).await;
    assert_eq!(st, StatusCode::OK, "{pls}");
    assert_eq!(pls[0]["name"], "Road trip");
    assert_eq!(pls[0]["items"], 2);
    let (st, r) = call(&app, "POST", "/v1/sources/tidal/playlists/pl-1/import", None).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(
        r["imported"], 2,
        "ISRC for one, the TIDAL link for the other; the video is skipped"
    );
    assert_eq!(r["skipped"], 1);
    let items = r["playlist"]["playlist"]["items"].as_array().unwrap();
    assert_eq!(items[0]["uri"], "https://musicbrainz.org/isrc/USQX91300108");
    assert!(items[1]["uri"]
        .as_str()
        .unwrap()
        .contains("tidal.com/track/20115557"));
    assert!(items[0].get("source").is_none(), "Auto unless asked");
    // "Keep TIDAL as the source": every song is pinned to its TIDAL track
    let (st, r) = call(
        &app,
        "POST",
        "/v1/sources/tidal/playlists/pl-1/import?keep_source=true",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    let items = r["playlist"]["playlist"]["items"].as_array().unwrap();
    assert_eq!(
        items[0]["uri"], "https://musicbrainz.org/isrc/USQX91300108",
        "items stay canonical"
    );
    assert_eq!(items[0]["source"]["service"], "tidal");
    assert!(
        items[0]["source"]["uri"].as_str().unwrap().contains("tidal.com/"),
        "{}",
        items[0]
    );
    assert_eq!(items[1]["source"]["service"], "tidal");
    // A stale state is refused; sign-out forgets the tokens.
    let req = Request::builder()
        .uri("/tidal/callback?code=x&state=unknown")
        .body(Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert!(resp
        .headers()
        .get("location")
        .unwrap()
        .to_str()
        .unwrap()
        .starts_with("/?tidal=error"));
    let (_, stv) = call(&app, "DELETE", "/v1/sources/tidal/session", None).await;
    assert_eq!(stv["signed_in"], false);
    let (st, _) = call(&app, "GET", "/v1/sources/tidal/collection", None).await;
    assert_eq!(st, StatusCode::PRECONDITION_FAILED);
}

/// "New from artists you like" with TIDAL's official sign-in: an artist's albums come in no date
/// order, 20 a page, so a new album on the second page is found too (its date read by id).
#[tokio::test]
async fn new_from_artists_you_like_reads_an_artists_later_album_pages() {
    use axum::extract::RawQuery;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let recent = (time::OffsetDateTime::now_utc() - time::Duration::days(10))
        .date()
        .to_string();
    let album = |id: &str, title: &str, day: &str| serde_json::json!({"id": id, "type": "albums", "attributes": {"title": title, "releaseDate": day}});
    let (old, new) = (
        album("501", "Old One", "2001-01-01"),
        album("502", "New One", &recent),
    );
    let artist_asks = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let asks = artist_asks.clone();
    let mock = Router::new()
        .route(
            "/userCollectionArtists/{uid}/relationships/items",
            get(move |h: HeaderMap| {
                let asks = asks.clone();
                async move {
                    asks.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    // (slow enough for two asks to meet; account B: TIDAL busy)
                    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                    if h.get("authorization").and_then(|v| v.to_str().ok()) == Some("Bearer token-busy") {
                        return (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"errors": [{"detail": "busy"}]})));
                    }
                    (StatusCode::OK, Json(serde_json::json!({"data": [{"id": "77", "type": "artists"}]})))
                }
            }),
        )
        .route(
            "/artists/{id}/relationships/albums",
            get({
                let old = old.clone();
                move |RawQuery(q): RawQuery| {
                    let old = old.clone();
                    async move {
                        if q.unwrap_or_default().contains("cursor=2") {
                            Json(serde_json::json!({"data": [{"id": "502", "type": "albums"}]}))
                        } else {
                            Json(serde_json::json!({"data": [{"id": "501", "type": "albums"}], "included": [old],
                                "links": {"next": "/artists/77/relationships/albums?cursor=2"}}))
                        }
                    }
                }
            }),
        )
        .route(
            "/albums",
            get(move |RawQuery(q): RawQuery| {
                let (old, new) = (old.clone(), new.clone());
                async move {
                    let q = q.unwrap_or_default();
                    let data: Vec<serde_json::Value> = [("501", old), ("502", new)]
                        .into_iter()
                        .filter(|(id, _)| q.contains(&format!("filter%5Bid%5D={id}")))
                        .map(|(_, a)| a)
                        .collect();
                    Json(serde_json::json!({"data": data}))
                }
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    {
        let mut ep = s.tidal.write().unwrap();
        ep.api_base = base.clone();
        ep.auth_base = base.clone();
        ep.creds = tidal::TidalCredentials {
            client_id: "cid".into(),
            client_secret: "sec".into(),
            scopes: String::new(),
        };
    }
    let sign_in = |token: &str, uid: &str| {
        let u = tidal::UserSession {
            access_token: token.into(),
            refresh_token: None,
            expires_at: 4_000_000_000,
            user_id: Some(uid.into()),
            country: Some("DE".into()),
            scope: "collection.read".into(),
            access_tier: None,
        };
        s.library
            .lock()
            .unwrap()
            .set_setting("tidal.user", &serde_json::to_string(&u).unwrap())
            .unwrap();
    };
    sign_in("token-new", "94001");
    let app = router(s.clone());
    // Two asks at once (Home drawn twice): one read of TIDAL, the same answer for both
    let new = "/v1/sources/tidal/library/new";
    let ((st, p), (st2, p2)) = tokio::join!(call(&app, "GET", new, None), call(&app, "GET", new, None));
    assert_eq!((st, st2), (StatusCode::OK, StatusCode::OK), "{p}");
    assert_eq!(p, p2);
    assert_eq!(
        artist_asks.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "one read for both"
    );
    let ids: Vec<&str> = p["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|h| h["id"].as_str())
        .collect();
    assert_eq!(
        ids,
        ["album:502"],
        "the new album from page 2, not the old one: {p}"
    );
    // TIDAL busy for another account: said, and said again for a while without asking again
    sign_in("token-busy", "94002");
    let (st, _) = call(&app, "GET", new, None).await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);
    let asked = artist_asks.load(std::sync::atomic::Ordering::SeqCst);
    let (st, _) = call(&app, "GET", new, None).await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);
    assert_eq!(
        artist_asks.load(std::sync::atomic::Ordering::SeqCst),
        asked,
        "not asked again so soon"
    );
    // Signed out: none of the last account's releases
    s.library.lock().unwrap().delete_setting("tidal.user").unwrap();
    let (st, _) = call(&app, "GET", new, None).await;
    assert_eq!(st, StatusCode::PRECONDITION_FAILED);
}

#[tokio::test]
async fn tidal_tracks_play_through_the_manifest_and_hls_segments() {
    let flac = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-audio/tests/fixtures/60_mono_audio.flac"
    ))
    .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let base = format!("http://127.0.0.1:{port}");
    let seg_len = flac.len().div_ceil(3);
    let segs: Vec<Vec<u8>> = flac.chunks(seg_len).map(|c| c.to_vec()).collect();
    let manifest_base = base.clone();
    let mock = Router::new()
        .route(
            "/trackManifests/{id}",
            get(move |Path(id): Path<String>, headers: HeaderMap| {
                let manifest_base = manifest_base.clone();
                async move {
                    assert_eq!(id, "20115564");
                    assert_eq!(headers.get("authorization").unwrap(), "Bearer user-token");
                    Json(serde_json::json!({"data": {"id": id, "type": "trackManifests", "attributes": {
                        "uri": format!("{manifest_base}/hls/master.m3u8"), "formats": ["FLAC"], "trackPresentation": "FULL", "hash": "h"}}}))
                }
            }),
        )
        .route("/hls/master.m3u8", get(|| async { "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nmedia.m3u8\n" }))
        .route("/hls/media.m3u8", get(|| async { "#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:1.0,\nseg/0\n#EXTINF:1.0,\nseg/1\n#EXTINF:1.0,\n/hls/seg/2\n#EXT-X-ENDLIST\n" }))
        .route(
            "/hls/seg/{n}",
            get(move |Path(n): Path<usize>| {
                let segs = segs.clone();
                async move { ([(header::CONTENT_TYPE, "application/octet-stream")], segs[n].clone()) }
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    {
        let mut ep = s.tidal.write().unwrap();
        ep.api_base = base.clone();
        ep.auth_base = base.clone();
        ep.creds = tidal::TidalCredentials {
            client_id: "cid".into(),
            client_secret: "sec".into(),
            scopes: String::new(),
        };
    }
    s.library
        .lock()
        .unwrap()
        .set_setting(
            "tidal.user",
            &serde_json::json!({"access_token": "user-token", "refresh_token": "r", "expires_at": pm_library::db::now_unix() + 3600, "user_id": "4242", "scope": "playback"}).to_string(),
        )
        .unwrap();
    let app = router(s.clone());
    let (_, zones) = call(&app, "GET", "/v1/zones", None).await;
    let zid = zones[0]["id"].as_str().unwrap().to_string();
    let zone = s.zones.get(&ZoneId::new(&zid)).unwrap();
    let mut events = zone.subscribe();
    let (st, _) = call(
        &app,
        "POST",
        &format!("/v1/zones/{zid}/queue"),
        Some(serde_json::json!({"items": [{"uri": "tidal:track:20115564", "title": "Get Lucky"}], "replace": true, "play": true})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let mut started = false;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while std::time::Instant::now() < deadline {
        match tokio::time::timeout(std::time::Duration::from_secs(1), events.recv()).await {
            Ok(Ok(pm_zones::ZoneEvent::TrackStarted { source_format, .. })) => {
                started = true;
                assert_eq!(source_format.rate_hz, 44_100);
            }
            Ok(Ok(pm_zones::ZoneEvent::Error { message })) => panic!("playback error: {message}"),
            Ok(Ok(pm_zones::ZoneEvent::Stopped { .. })) if started => break,
            Ok(Ok(_)) => {}
            Ok(Err(_)) => break,
            Err(_) => {}
        }
    }
    assert!(started, "the TIDAL track never started");
    let st = zone.wait_stopped().await;
    assert!(st.error.is_none(), "{:?}", st.error);
    // The browser proxy serves the same segments as one body.
    let req = Request::builder()
        .uri("/v1/sources/tidal/stream/20115564")
        .body(Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert!(resp
        .headers()
        .get("content-type")
        .unwrap()
        .to_str()
        .unwrap()
        .starts_with("audio/mp4"));
    assert_eq!(resp.headers().get("accept-ranges").unwrap(), "bytes");
    let body = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
    assert_eq!(body.len(), flac.len(), "proxy body is the whole file");
    assert_eq!(&body[..], &flac[..]);
    // Seeking: a byte range comes back as 206 with the right slice.
    let req = Request::builder()
        .uri("/v1/sources/tidal/stream/20115564")
        .header("range", "bytes=100-199")
        .body(Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        resp.headers().get("content-range").unwrap(),
        &format!("bytes 100-199/{}", flac.len())
    );
    let part = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
    assert_eq!(&part[..], &flac[100..200]);
    // Without a session the resolver refuses with a clear reason.
    s.library.lock().unwrap().delete_setting("tidal.user").unwrap();
    let (_, _) = call(
        &app,
        "POST",
        &format!("/v1/zones/{zid}/queue"),
        Some(serde_json::json!({"items": [{"uri": "tidal:track:20115564"}], "replace": true, "play": true})),
    )
    .await;
    let st = zone.wait_stopped().await;
    assert!(
        st.error.as_deref().is_some_and(|e| e.contains("sign in")),
        "{:?}",
        st.error
    );
}

/// Sources › TIDAL › Sign in: the ways side by side, the picked one remembered, what is in
/// use (user and expiry, never a token) and one line for the overview
/// (STEWARD-CREDENTIALS-REUSE.md).
#[tokio::test]
async fn tidal_sign_in_lists_the_ways_and_remembers_the_choice() {
    let _home_guard = imports::HOME_TEST_LOCK.lock().await;
    let home = tempfile::tempdir().unwrap();
    *imports::HOME_OVERRIDE.write().unwrap() = Some(home.path().to_path_buf());
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    // A build without TIDAL's built-in clients
    s.tidal.write().unwrap().browser_client = None;
    s.tidal.write().unwrap().creds = tidal::TidalCredentials {
        client_id: "own-app".into(),
        client_secret: String::new(),
        scopes: String::new(),
    };
    let app = router(s.clone());
    let signin = "/v1/sources/tidal/signin";
    // Without the build's clients: Sign in with TIDAL and the code sign-in are listed but not
    // available, each saying why; the device client of your own is under Advanced
    let (st, si) = call(&app, "GET", signin, None).await;
    assert_eq!(st, StatusCode::OK, "{si}");
    let ids: Vec<&str> = si["ways"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        ids,
        ["browser", "device", "app", "own-device", "paste"],
        "no import way: nothing found"
    );
    assert!(
        si["ways"]
            .as_array()
            .unwrap()
            .iter()
            .all(|w| w["recommended"] == false),
        "{si}"
    );
    assert_eq!(si["ways"][0]["available"], false);
    assert_eq!(si["ways"][1]["available"], false);
    assert!(
        si["ways"][1]["reason"]
            .as_str()
            .unwrap()
            .contains("Advanced › Your own device client"),
        "{si}"
    );
    assert_eq!(
        si["ways"][2]["label"], "Your own TIDAL app",
        "no project app in a test build"
    );
    assert_eq!(
        (
            si["ways"][2]["available"].as_bool(),
            si["ways"][2]["advanced"].as_bool()
        ),
        (Some(true), Some(true))
    );
    assert_eq!(
        si["ways"][3]["available"], true,
        "the owner sets a device client up"
    );
    assert_eq!(si["ways"][4]["available"], true);
    assert!(si["in_use"].is_null(), "{si}");
    assert_eq!(si["line"], "Not signed in");
    assert_eq!(si["details"]["unofficial"]["enabled"], false);
    assert_eq!(si["details"]["status"]["signed_in"], false);
    // Something that is not a way is refused in plain words
    let (st, r) = call(&app, "PUT", signin, Some(serde_json::json!({"way": "nope"}))).await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{r}");
    assert!(
        r["error"]
            .as_str()
            .unwrap()
            .contains("one of browser, device, app, own-device, paste"),
        "{r}"
    );
    // Your own device client makes the device way available, labelled as yours; picking it is
    // what the Full tracks switch used to do
    call(
        &app,
        "PUT",
        "/v1/sources/tidal/unofficial",
        Some(serde_json::json!({"client_id": "dev-1", "client_secret": "s"})),
    )
    .await;
    let (st, r) = call(&app, "PUT", signin, Some(serde_json::json!({"way": "device"}))).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(r["chosen"], "device");
    assert_eq!(r["ways"][1]["label"], "Your own device client");
    assert_eq!(r["ways"][1]["available"], true);
    assert_eq!(r["details"]["unofficial"]["enabled"], true, "{r}");
    assert!(r["in_use"].is_null(), "picked, not signed in yet: {r}");
    // The approval stores a session: it is in use, shown by user and expiry, never the token
    {
        let lib = s.library.lock().unwrap();
        let mut m = tidal_unofficial::load(&lib, &accounts::Who::Owner);
        m.session = Some(tidal_unofficial::Session {
            access_token: "secret-token".into(),
            refresh_token: Some("secret-refresh".into()),
            expires_at: 4_000_000_000,
            user_id: Some("4242".into()),
            country: "DE".into(),
            session_id: None,
            from: None,
            client: Default::default(),
            unconfirmed: false,
            named_client: None,
        });
        lib.set_setting(tidal_unofficial::STATE_KEY, &serde_json::to_string(&m).unwrap())
            .unwrap();
    }
    let (_, r) = call(&app, "GET", signin, None).await;
    assert_eq!(r["in_use"]["way"], "device", "{r}");
    assert_eq!(r["in_use"]["user"], "4242");
    assert_eq!(r["in_use"]["expires_at"], 4_000_000_000i64);
    assert_eq!(r["in_use"]["gives"], "full tracks");
    assert_eq!(r["line"], "Your own device client · full tracks");
    assert!(!r.to_string().contains("secret-"), "{r}");
    // The Sources overview carries the same line; a source without a sign-in has none
    let (_, srcs) = call(&app, "GET", "/v1/sources", None).await;
    let row = |id: &str| {
        srcs.as_array()
            .unwrap()
            .iter()
            .find(|x| x["id"] == id)
            .unwrap()
            .clone()
    };
    assert_eq!(row("tidal")["sign_in"], "Your own device client · full tracks");
    assert_eq!(
        row("tidal")["status"],
        "ready",
        "the device sign-in counts: {srcs}"
    );
    assert!(row("deezer").get("sign_in").is_none(), "{srcs}");
    // Picking the app way turns the device way off (its session is kept until Sign out)
    let (st, r) = call(&app, "PUT", signin, Some(serde_json::json!({"way": "app"}))).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(r["details"]["unofficial"]["enabled"], false);
    assert!(r["in_use"].is_null(), "{r}");
    assert_eq!(r["line"], "Not signed in");
    // The official sign-in on a third-party tier app: previews
    {
        let lib = s.library.lock().unwrap();
        let u = tidal::UserSession {
            access_token: "secret-official".into(),
            refresh_token: None,
            expires_at: 4_000_000_000,
            user_id: Some("7".into()),
            country: Some("DE".into()),
            scope: String::new(),
            access_tier: Some("THIRD_PARTY".into()),
        };
        lib.set_setting("tidal.user", &serde_json::to_string(&u).unwrap())
            .unwrap();
    }
    let (_, r) = call(&app, "GET", signin, None).await;
    assert_eq!(r["in_use"]["way"], "app", "{r}");
    assert_eq!(r["in_use"]["gives"], "30-second previews, your collection");
    assert_eq!(r["line"], "Your own TIDAL app · previews");
    assert!(!r.to_string().contains("secret-"), "{r}");
    // Sign out of the way in use; the picked way stays remembered
    let (st, r) = call(&app, "DELETE", signin, None).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert!(r["in_use"].is_null(), "{r}");
    assert_eq!(r["chosen"], "app");
    assert_eq!(r["line"], "Not signed in");
    assert_eq!(r["details"]["status"]["signed_in"], false);
    // Sources without ways, and unknown ones
    let (st, _) = call(&app, "GET", "/v1/sources/deezer/signin", None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let (st, _) = call(&app, "GET", "/v1/sources/nope/signin", None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    *imports::HOME_OVERRIDE.write().unwrap() = None;
}

/// Sources › TIDAL › Sign in › from another app on this machine: the known places are read,
/// what was found is listed by user and expiry (never a token), a usable one is imported on
/// a click, an unusable one is refused in plain words, the other app's file is untouched,
/// and a pasted token works too (STEWARD-CREDENTIALS-REUSE.md step 2).
#[tokio::test]
async fn tidal_sign_ins_from_other_apps_are_listed_imported_or_refused() {
    let _home_guard = imports::HOME_TEST_LOCK.lock().await;
    use base64::Engine;
    let jwt = |uid: i64, exp: i64| {
        let b = |v: &str| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(v);
        format!(
            "{}.{}.{}",
            b(r#"{"alg":"RS256"}"#),
            b(&format!(r#"{{"uid":{uid},"cc":"DE","exp":{exp}}}"#)),
            b("s")
        )
    };
    let home = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(home.path().join(".config/tidal_dl_ng")).unwrap();
    std::fs::write(
        home.path().join(".config/tidal_dl_ng/token.json"),
        format!(
            r#"{{"token_type": {{"data": "Bearer"}}, "access_token": {{"data": "{}"}}, "refresh_token": {{"data": "secret-refresh"}}, "is_pkce": {{"data": false}}, "expiry_time": {{"data": "2096-01-01T00:00:00"}}}}"#,
            jwt(4242, 4_000_000_000)
        ),
    )
    .unwrap();
    std::fs::write(
        home.path().join(".tidal-dl.token.json"),
        base64::engine::general_purpose::STANDARD.encode(format!(
            r#"{{"userid": 7, "countryCode": "US", "accessToken": "{}", "refreshToken": "r", "expiresAfter": 1000}}"#,
            jwt(7, 1000)
        )),
    )
    .unwrap();
    *imports::HOME_OVERRIDE.write().unwrap() = Some(home.path().to_path_buf());
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    // A device client of the owner's (a fake one): it renews python-tidal's device sessions
    s.library
        .lock()
        .unwrap()
        .set_setting(
            tidal_unofficial::CLIENT_KEY,
            r#"{"id": "fake-device-client-id", "secret": "fake-device-secret", "from": "settings"}"#,
        )
        .unwrap();
    let app = router(s.clone());
    let signin = "/v1/sources/tidal/signin";
    let import = "/v1/sources/tidal/signin/import";
    let (st, si) = call(&app, "GET", signin, None).await;
    assert_eq!(st, StatusCode::OK, "{si}");
    let found = si["imports"].as_array().unwrap();
    assert_eq!(found.len(), 2, "{si}");
    assert_eq!(found[0]["id"], "tidal-dl-ng");
    assert_eq!(found[0]["user"], "4242");
    assert_eq!(found[0]["usable"], true);
    assert_eq!(
        found[0]["renews"], true,
        "a device session renews with the node's device client"
    );
    assert_eq!(found[1]["id"], "tidal-dl");
    assert_eq!(found[1]["usable"], false);
    assert!(found[1]["reason"].as_str().unwrap().contains("expired"), "{si}");
    assert!(
        si["places"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p.as_str().unwrap().starts_with("Music Assistant: not read")),
        "{si}"
    );
    // Found: listed after the code sign-in, not under Advanced
    assert_eq!(si["ways"][2]["id"], "import", "{si}");
    assert_eq!(si["ways"][2]["available"], true);
    assert!(si["ways"][2].get("advanced").is_none(), "{si}");
    assert!(
        si["ways"][2]["note"]
            .as_str()
            .unwrap()
            .contains("tidal-dl-ng (user 4242)"),
        "{si}"
    );
    let text = si.to_string();
    assert!(
        !text.contains("secret-refresh") && !text.contains(&jwt(4242, 4_000_000_000)),
        "{si}"
    );
    // Refused in plain words; nothing changes
    let (st, r) = call(&app, "POST", import, Some(serde_json::json!({"id": "tidal-dl"}))).await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{r}");
    assert!(r["error"].as_str().unwrap().contains("expired"), "{r}");
    let (st, _) = call(&app, "POST", import, Some(serde_json::json!({"id": "nope"}))).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let (st, r) = call(&app, "POST", import, Some(serde_json::json!({"text": "hello"}))).await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{r}");
    assert!(r["error"].as_str().unwrap().starts_with("Not usable"), "{r}");
    let (_, r) = call(&app, "GET", signin, None).await;
    assert!(r["in_use"].is_null(), "{r}");
    // Used on a click: the device-way session, named after the app
    let (st, r) = call(
        &app,
        "POST",
        import,
        Some(serde_json::json!({"id": "tidal-dl-ng"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(r["in_use"]["way"], "import");
    assert_eq!(r["in_use"]["label"], "tidal-dl-ng's sign-in");
    assert_eq!(r["in_use"]["user"], "4242");
    assert_eq!(r["chosen"], "import");
    assert_eq!(r["line"], "tidal-dl-ng's sign-in · full tracks");
    assert_eq!(r["details"]["unofficial"]["enabled"], true);
    assert_eq!(r["details"]["unofficial"]["from"], "tidal-dl-ng");
    assert!(!r.to_string().contains("secret-refresh"), "{r}");
    let (_, srcs) = call(&app, "GET", "/v1/sources", None).await;
    let t = srcs
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["id"] == "tidal")
        .unwrap();
    assert_eq!(t["sign_in"], "tidal-dl-ng's sign-in · full tracks");
    assert_eq!(t["status"], "ready");
    assert!(
        std::fs::read_to_string(home.path().join(".config/tidal_dl_ng/token.json"))
            .unwrap()
            .contains("secret-refresh"),
        "the other app's file is only read"
    );
    // Sign out, then a pasted token with its refresh token on the next line
    let (_, r) = call(&app, "DELETE", signin, None).await;
    assert!(r["in_use"].is_null(), "{r}");
    let (st, r) = call(
        &app,
        "POST",
        import,
        Some(serde_json::json!({"text": format!("{}\nmy-refresh", jwt(5, 4_000_000_000))})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(r["in_use"]["way"], "paste");
    assert_eq!(r["in_use"]["label"], "Pasted token");
    assert_eq!(r["in_use"]["user"], "5");
    assert_eq!(r["chosen"], "paste");
    assert!(!r.to_string().contains("my-refresh"), "{r}");
    *imports::HOME_OVERRIDE.write().unwrap() = None;
}

/// Each person plays TIDAL with their own account, never anyone else's
/// (TASK-per-person-service-accounts): the owner's items with the owner's token, a listener's
/// with theirs, in the same zone; a listener without TIDAL gets "Connect TIDAL" and TIDAL is
/// never asked with someone else's token. The browser proxy does the same.
#[tokio::test]
async fn each_person_plays_tidal_with_their_own_account() {
    let flac = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-audio/tests/fixtures/60_mono_audio.flac"
    ))
    .unwrap();
    let (base, seen) = tidal_mock_recording_tokens(flac).await;
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), Some("s3cret")).await;
    {
        let mut ep = s.tidal.write().unwrap();
        ep.api_base = base.clone();
        ep.auth_base = base.clone();
        ep.creds = tidal::TidalCredentials {
            client_id: "cid".into(),
            client_secret: "sec".into(),
            scopes: String::new(),
        };
    }
    let session = |token: &str| {
        serde_json::json!({"access_token": token, "refresh_token": "r", "expires_at": pm_library::db::now_unix() + 3600, "user_id": "1", "scope": "playback"}).to_string()
    };
    let (anna, ben) = (
        "tbepfp8fisyiqpskbmxsmpub47gxb7xdsh5x9ut9qrb97gcq9phy",
        "o4dksfbqk85ogzdb5osziw6befigbuxmuxkuxq8434q89uj56uyy",
    );
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting("tidal.user", &session("owner-token")).unwrap();
        lib.set_setting(&format!("person.{anna}.tidal.user"), &session("anna-token"))
            .unwrap();
        lib.set_setting(
            "people",
            &serde_json::json!({"people": [
            {"key": anna, "access": "music", "music_enabled": true, "added_at": 1},
            {"key": ben, "access": "music", "music_enabled": true, "added_at": 1}]})
            .to_string(),
        )
        .unwrap();
    }
    let (anna_tok, ben_tok) = (
        accounts::mint(&s, anna).unwrap(),
        accounts::mint(&s, ben).unwrap(),
    );
    let app = router(s.clone());
    let send = |method: &'static str, uri: String, token: String, body: Option<serde_json::Value>| {
        let app = app.clone();
        async move {
            let req = Request::builder()
                .method(method)
                .uri(uri)
                .header("authorization", format!("Bearer {token}"))
                .header("content-type", "application/json")
                .body(
                    body.map(|b| Body::from(b.to_string()))
                        .unwrap_or_else(Body::empty),
                )
                .unwrap();
            let r = app.oneshot(req).await.unwrap();
            let st = r.status();
            let b = r.into_body().collect().await.unwrap().to_bytes();
            (
                st,
                serde_json::from_slice::<serde_json::Value>(&b).unwrap_or_default(),
                b,
            )
        }
    };
    let zones = s.zones.list();
    let zid = zones[0].id.to_string();
    let zone = s.zones.get(&ZoneId::new(&zid)).unwrap();
    // One person's item at a time; each plays to its end (or fails)
    let play = |token: String, by_in_body: Option<&'static str>| {
        let send = &send;
        let zone = zone.clone();
        let zid = zid.clone();
        async move {
            let mut item = serde_json::json!({"uri": "tidal:track:20115564"});
            if let Some(b) = by_in_body {
                // What a client says about who queued it is never believed
                item["by"] = b.into();
            }
            let (st, v, _) = send(
                "POST",
                format!("/v1/zones/{zid}/queue"),
                token,
                Some(serde_json::json!({"items": [item], "replace": true, "play": true})),
            )
            .await;
            assert_eq!(st, StatusCode::OK, "{v}");
            zone.wait_stopped().await
        }
    };
    let st = play("s3cret".into(), None).await;
    assert!(st.error.is_none(), "{:?}", st.error);
    let st = play(anna_tok.clone(), None).await;
    assert!(st.error.is_none(), "{:?}", st.error);
    assert_eq!(
        *seen.lock().unwrap(),
        ["Bearer owner-token", "Bearer anna-token"],
        "each item with its queuer's account"
    );
    // Ben has no TIDAL: no fallback to the owner's (nor Anna's), even claiming to be them
    let st = play(ben_tok.clone(), Some(anna)).await;
    assert!(
        st.error.as_deref().is_some_and(|e| e.contains("Connect TIDAL")),
        "{:?}",
        st.error
    );
    let st = play(anna_tok.clone(), Some("")).await;
    assert!(st.error.is_none(), "{:?}", st.error);
    assert_eq!(seen.lock().unwrap().len(), 3, "{:?}", seen.lock().unwrap());
    assert_eq!(seen.lock().unwrap()[2], "Bearer anna-token");

    // The browser proxy: each with their own, Ben refused with the same words
    let (st, _, body) = send(
        "GET",
        "/v1/sources/tidal/stream/20115564".into(),
        anna_tok.clone(),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(!body.is_empty());
    assert_eq!(seen.lock().unwrap().last().unwrap(), "Bearer anna-token");
    let n = seen.lock().unwrap().len();
    let (st, v, _) = send(
        "GET",
        "/v1/sources/tidal/stream/20115564".into(),
        ben_tok.clone(),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::PRECONDITION_FAILED, "{v}");
    assert!(v["error"].as_str().unwrap().contains("Connect TIDAL"), "{v}");
    assert_eq!(seen.lock().unwrap().len(), n, "TIDAL never asked for Ben");
    // Each sees their own sign-in, and can't change the node's device client
    let (_, me, _) = send("GET", "/v1/sources/tidal/status".into(), anna_tok.clone(), None).await;
    assert_eq!(me["signed_in"], true, "{me}");
    let (_, me, _) = send("GET", "/v1/sources/tidal/status".into(), ben_tok.clone(), None).await;
    assert_eq!(me["signed_in"], false, "{me}");
    let (st, _, _) = send(
        "PUT",
        "/v1/sources/tidal/unofficial".into(),
        ben_tok.clone(),
        Some(serde_json::json!({"client_id": "x", "client_secret": "y"})),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    // Ben signing out touches nothing of anyone else's
    let (st, _, _) = send(
        "DELETE",
        "/v1/sources/tidal/session".into(),
        ben_tok.clone(),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let lib = s.library.lock().unwrap();
    assert!(lib.get_setting("tidal.user").unwrap().is_some());
    assert!(lib
        .get_setting(&format!("person.{anna}.tidal.user"))
        .unwrap()
        .is_some());
}

/// The TIDAL stream for browsers refuses someone with no account of their own: nothing
/// fetched for anyone else is served to them (#226 review L3, the missing test).
#[tokio::test]
async fn the_tidal_stream_refuses_someone_without_an_account() {
    let dir = tempfile::tempdir().unwrap();
    let (s, _, _) = two_people_node(dir.path(), "http://127.0.0.1:9").await;
    let guest = accounts::Caller {
        role: accounts::Role::Guest,
        key: None,
    };
    let r = tidal::stream(
        State(s),
        axum::Extension(guest),
        axum::extract::Path("4242".to_string()),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(r.err().map(|e| e.status), Some(StatusCode::FORBIDDEN));
}

/// TIDAL tracks kept for browsers are bounded by their bytes, not only by their count, and a
/// byte range is served as a slice of the kept track, never a copy of it (security review
/// 2026-11-02, medium 4).
#[tokio::test]
async fn tidal_tracks_kept_for_browsers_are_bounded_and_ranges_not_copied() {
    let at = std::time::Instant::now();
    let mut cache = Vec::new();
    // Zeroed allocations: the pages are never touched
    let track = |n: usize| bytes::Bytes::from(vec![0u8; n]);
    for i in 0..6 {
        tidal::keep_stream(
            &mut cache,
            (format!("k/{i}"), at, track(100 * 1024 * 1024), "audio/mp4".into()),
        );
        let held: usize = cache.iter().map(|(_, _, b, _)| b.len()).sum();
        assert!(held <= tidal::STREAM_CACHE_BYTES, "{held} bytes kept after {i}");
        assert_eq!(cache.last().unwrap().0, format!("k/{i}"), "the newest is kept");
    }
    // One bigger than all of it is served, not kept
    tidal::keep_stream(
        &mut cache,
        (
            "k/big".into(),
            at,
            track(tidal::STREAM_CACHE_BYTES + 1),
            "audio/mp4".into(),
        ),
    );
    assert!(cache.iter().all(|(k, _, _, _)| k != "k/big"));

    let kept: bytes::Bytes = (0..=255u8).cycle().take(1 << 20).collect::<Vec<u8>>().into();
    let mut h = HeaderMap::new();
    h.insert(header::RANGE, "bytes=1000-1999".parse().unwrap());
    let resp = ranged_response(&h, kept.clone(), "audio/mp4");
    assert_eq!(resp.status(), StatusCode::PARTIAL_CONTENT);
    let body = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
    assert_eq!(&body[..], &kept[1000..2000]);
    assert_eq!(
        body.as_ptr(),
        kept[1000..].as_ptr(),
        "the range is the kept bytes, not a copy"
    );
    let resp = ranged_response(&HeaderMap::new(), kept.clone(), "audio/mp4");
    let body = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
    assert_eq!(
        body.as_ptr(),
        kept.as_ptr(),
        "the whole track is not a copy either"
    );
}

/// The pasted address of the browser sign-in: the whole tidal.com address or the bare code;
/// anything else (another host, a look-alike, http, no code, TIDAL's error) in plain words.
#[test]
fn tidal_browser_sign_in_paste_is_parsed_after_its_host() {
    use tidal_unofficial::code_from_paste as code;
    assert_eq!(
        code(" https://tidal.com/android/login/auth?code=abc_DEF-1.2~3&state=na \n").as_deref(),
        Ok("abc_DEF-1.2~3")
    );
    assert_eq!(
        code("https://listen.tidal.com/login/auth?code=x1").as_deref(),
        Ok("x1")
    );
    assert_eq!(
        code("tidal.com/android/login/auth?code=x2").as_deref(),
        Ok("x2"),
        "no scheme: https"
    );
    assert_eq!(
        code("HTTPS://TIDAL.COM./android/login/auth?code=x3").as_deref(),
        Ok("x3")
    );
    assert_eq!(code("bare-Code_123.x~y").as_deref(), Ok("bare-Code_123.x~y"));
    let err = |t: &str| code(t).unwrap_err();
    for evil in [
        "https://evil.example/android/login/auth?code=x",
        "https://tidal.com.evil.example/android/login/auth?code=x",
        "https://eviltidal.com/android/login/auth?code=x",
        "https://tidal.com@evil.example/?code=x",
    ] {
        assert!(
            err(evil).contains("isn't a TIDAL address"),
            "{evil}: {}",
            err(evil)
        );
    }
    assert!(err("http://tidal.com/android/login/auth?code=x").contains("https://"));
    assert!(err("https://tidal.com/android/login/auth?state=1").contains("no sign-in code"));
    assert!(err("https://tidal.com/android/login/auth?code=").contains("no sign-in code"));
    assert!(err(
        "https://tidal.com/android/login/auth?error=access_denied&error_description=User%20cancelled"
    )
    .contains("User cancelled"));
    assert!(err("  ").contains("Paste the address"));
    assert!(err("hello world").contains("neither a TIDAL address nor a sign-in code"));
}

/// Sign in with TIDAL against a mock TIDAL: the login.tidal.com address carries python-tidal's
/// parameters and an S256 challenge of the verifier kept here; a wrong paste, a refused code,
/// no attempt and an expired one each say so; the code is exchanged with the verifier and the
/// client unique key (no secret); the session is kept marked as the browser one, is in use as
/// "Sign in with TIDAL", renews with the browser client, and nothing secret is ever logged.
#[tokio::test]
async fn tidal_browser_sign_in_from_a_mock() {
    let _home_guard = imports::HOME_TEST_LOCK.lock().await;
    let home = tempfile::tempdir().unwrap();
    *imports::HOME_OVERRIDE.write().unwrap() = Some(home.path().to_path_buf());
    let (logs, dispatch) = log_capture();
    let _logging = tracing::dispatcher::set_default(&dispatch);
    let flac = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-audio/tests/fixtures/60_mono_audio.flac"
    ))
    .unwrap();
    let (base, seen) = full_tracks_mock(flac).await;
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    point_tidal_at(&s, &base, true);
    let app = router(s.clone());
    let signin = "/v1/sources/tidal/signin";

    // The chooser: Sign in with TIDAL first and Recommended, the code sign-in next; the rest
    // under Advanced; no import way with nothing found
    let (_, si) = call(&app, "GET", signin, None).await;
    let ids: Vec<&str> = si["ways"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["browser", "device", "app", "own-device", "paste"], "{si}");
    let flags: Vec<(bool, bool)> = si["ways"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| (w["recommended"] == true, w["advanced"] == true))
        .collect();
    assert_eq!(
        flags,
        [
            (true, false),
            (false, false),
            (false, true),
            (false, true),
            (false, true)
        ],
        "{si}"
    );
    assert_eq!(si["ways"][0]["label"], "Sign in with TIDAL");
    assert_eq!(si["ways"][0]["available"], true);
    assert!(si["ways"][1]["note"].as_str().unwrap().contains("AAC"), "{si}");
    assert_eq!(si["details"]["unofficial"]["browser_available"], true);

    let finish = |text: &str| {
        let app = app.clone();
        let body = serde_json::json!({ "text": text });
        async move {
            call(
                &app,
                "POST",
                "/v1/sources/tidal/unofficial/browser/finish",
                Some(body),
            )
            .await
        }
    };
    // Nothing started yet
    let (st, r) = finish("https://tidal.com/android/login/auth?code=good-code").await;
    assert_eq!(st, StatusCode::CONFLICT, "{r}");
    assert!(
        r["error"].as_str().unwrap().contains("Press Sign in with TIDAL"),
        "{r}"
    );

    // The address to open
    let (st, r) = call(&app, "POST", "/v1/sources/tidal/unofficial/browser", None).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    let url = url::Url::parse(r["url"].as_str().unwrap()).unwrap();
    assert_eq!(
        url.as_str().split('?').next().unwrap(),
        format!("{base}/authorize")
    );
    let pending = tidal_unofficial::load(&s.library.lock().unwrap(), &accounts::Who::Owner)
        .browser
        .unwrap();
    assert_eq!(
        pending.code_verifier.len(),
        43,
        "32 random bytes, base64url without padding"
    );
    assert!(pending
        .code_verifier
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
    let q: Vec<(String, String)> = url.query_pairs().into_owned().collect();
    let names: Vec<&str> = q.iter().map(|(k, _)| k.as_str()).collect();
    assert_eq!(
        names,
        [
            "response_type",
            "redirect_uri",
            "client_id",
            "lang",
            "appMode",
            "client_unique_key",
            "code_challenge",
            "code_challenge_method",
            "restrict_signup"
        ],
        "python-tidal's pkce_login_url, in its order"
    );
    let v = |k: &str| q.iter().find(|(n, _)| n == k).unwrap().1.as_str();
    assert_eq!(v("response_type"), "code");
    assert_eq!(v("redirect_uri"), "https://tidal.com/android/login/auth");
    assert_eq!(v("client_id"), FAKE_BROWSER_ID);
    assert_eq!(
        (v("lang"), v("appMode"), v("restrict_signup")),
        ("EN", "android", "true")
    );
    assert_eq!(v("client_unique_key"), pending.client_unique_key);
    assert_eq!(v("code_challenge_method"), "S256");
    {
        use base64::Engine;
        use sha2::Digest;
        let want = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(sha2::Sha256::digest(pending.code_verifier.as_bytes()));
        assert_eq!(v("code_challenge"), want);
        assert_ne!(v("code_challenge"), pending.code_verifier);
    }
    assert!(
        !r.to_string().contains(&pending.code_verifier),
        "the verifier stays on the node"
    );
    let (_, u) = call(&app, "GET", "/v1/sources/tidal/unofficial", None).await;
    assert!(
        u["browser_pending"].as_i64().unwrap() > pm_library::db::now_unix(),
        "{u}"
    );
    assert!(!u.to_string().contains(&pending.code_verifier));

    // Wrong pastes: nothing is sent to TIDAL for them
    for (text, says) in [
        (
            "https://evil.example/android/login/auth?code=good-code",
            "isn't a TIDAL address",
        ),
        ("http://tidal.com/android/login/auth?code=good-code", "https://"),
        ("https://tidal.com/android/login/auth", "no sign-in code"),
    ] {
        let (st, r) = finish(text).await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{text}: {r}");
        assert!(r["error"].as_str().unwrap().contains(says), "{text}: {r}");
    }
    assert!(
        seen.lock().unwrap().tokens.is_empty(),
        "nothing sent for a wrong paste"
    );
    // TIDAL refuses the code: said so, the attempt stays for another code
    let (st, r) = finish("https://tidal.com/android/login/auth?code=old-code").await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{r}");
    assert!(
        r["error"]
            .as_str()
            .unwrap()
            .contains("didn't accept that sign-in code"),
        "{r}"
    );
    assert!(
        r["error"]
            .as_str()
            .unwrap()
            .contains("Authorization code is invalid"),
        "{r}"
    );
    // The right address
    let (st, r) = finish("https://tidal.com/android/login/auth?code=good-code&lang=en").await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(r["signed_in"], true, "{r}");
    assert_eq!(r["enabled"], true, "{r}");
    assert_eq!(r["session_client"], "pkce", "{r}");
    assert_eq!(r["user"], "77");
    assert!(r.get("browser_pending").is_none(), "{r}");
    let exchange = seen.lock().unwrap().tokens.last().unwrap().clone();
    let form: std::collections::HashMap<String, String> = url::form_urlencoded::parse(exchange.as_bytes())
        .into_owned()
        .collect();
    assert_eq!(form["grant_type"], "authorization_code");
    assert_eq!(form["code"], "good-code");
    assert_eq!(form["client_id"], FAKE_BROWSER_ID);
    assert_eq!(form["redirect_uri"], "https://tidal.com/android/login/auth");
    assert_eq!(
        form["scope"], "r_usr+w_usr+w_sub",
        "python-tidal's scope, as it sends it"
    );
    assert_eq!(form["code_verifier"], pending.code_verifier);
    assert_eq!(form["client_unique_key"], pending.client_unique_key);
    assert!(
        !form.contains_key("client_secret"),
        "python-tidal's exchange has no secret: {exchange}"
    );
    // Kept marked as the browser sign-in; in use as Sign in with TIDAL, the way remembered
    let raw = s
        .library
        .lock()
        .unwrap()
        .get_setting(tidal_unofficial::STATE_KEY)
        .unwrap()
        .unwrap();
    assert!(
        raw.contains(r#""client":"pkce""#),
        "the session says which client renews it"
    );
    let (_, si) = call(&app, "GET", signin, None).await;
    assert_eq!(si["in_use"]["way"], "browser", "{si}");
    assert_eq!(si["in_use"]["label"], "Sign in with TIDAL");
    assert_eq!(si["chosen"], "browser");
    assert_eq!(si["line"], "Sign in with TIDAL · full tracks");
    assert!(
        !si.to_string().contains("pk-at") && !si.to_string().contains("pk-rt"),
        "{si}"
    );
    // The attempt is used up
    let (st, _) = finish("https://tidal.com/android/login/auth?code=good-code").await;
    assert_eq!(st, StatusCode::CONFLICT);

    // An expired attempt
    call(&app, "POST", "/v1/sources/tidal/unofficial/browser", None).await;
    tidal_unofficial::update(&s, &accounts::Who::Owner, |st| {
        st.browser.as_mut().unwrap().expires_at = pm_library::db::now_unix() - 1;
    });
    let (st, r) = finish("good-code").await;
    assert_eq!(st, StatusCode::GONE, "{r}");
    assert!(r["error"].as_str().unwrap().contains("expired"), "{r}");
    assert!(
        tidal_unofficial::load(&s.library.lock().unwrap(), &accounts::Who::Owner)
            .browser
            .is_none()
    );
    // A bare code works as well as the address
    call(&app, "POST", "/v1/sources/tidal/unofficial/browser", None).await;
    let (st, r) = finish("good-code").await;
    assert_eq!(st, StatusCode::OK, "{r}");

    // Renewal with the browser client (python-tidal's token_refresh: id and secret, no scope)
    tidal_unofficial::update(&s, &accounts::Who::Owner, |st| {
        st.session.as_mut().unwrap().expires_at = pm_library::db::now_unix();
    });
    let (ext, lossy, bytes) = open_full(&s, accounts::Who::Owner, "2", &dispatch)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        (ext, lossy),
        ("m4a", false),
        "hi-res DASH FLAC: fragmented MP4 into the decoder"
    );
    assert_eq!(String::from_utf8(bytes).unwrap(), "[init][1][2][3]");
    let renewal = seen.lock().unwrap().tokens.last().unwrap().clone();
    let form: std::collections::HashMap<String, String> = url::form_urlencoded::parse(renewal.as_bytes())
        .into_owned()
        .collect();
    assert_eq!(form["grant_type"], "refresh_token");
    assert_eq!(form["refresh_token"], "pk-rt");
    assert_eq!(form["client_id"], FAKE_BROWSER_ID);
    assert_eq!(form["client_secret"], FAKE_BROWSER_SECRET);
    assert!(!form.contains_key("scope"), "{renewal}");
    let st = tidal_unofficial::load(&s.library.lock().unwrap(), &accounts::Who::Owner);
    let sess = st.session.unwrap();
    assert_eq!(sess.access_token, "pk-at-renewed");
    assert_eq!(
        sess.refresh_token.as_deref(),
        Some("pk-rt"),
        "kept when TIDAL sends none"
    );
    assert_eq!(
        sess.client,
        tidal_unofficial::ClientKind::Pkce,
        "still the browser one"
    );
    // python-tidal's Android web view headers on the private API
    assert!(seen.lock().unwrap().agents.iter().all(|a| a.contains("Android")));

    // A build without the browser client: the way is there, not available, says why, and is
    // not recommended; its endpoints refuse; a browser session can't be renewed
    point_tidal_at(&s, &base, false);
    let (_, si) = call(&app, "GET", signin, None).await;
    assert_eq!(si["ways"][0]["id"], "browser");
    assert_eq!(si["ways"][0]["available"], false);
    assert_eq!(si["ways"][0]["recommended"], false);
    assert!(
        si["ways"][0]["reason"].as_str().unwrap().contains("code sign-in"),
        "{si}"
    );
    let (st, _) = call(&app, "POST", "/v1/sources/tidal/unofficial/browser", None).await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    tidal_unofficial::update(&s, &accounts::Who::Owner, |st| {
        st.session.as_mut().unwrap().expires_at = pm_library::db::now_unix();
    });
    let r = open_full(&s, accounts::Who::Owner, "1", &dispatch).await;
    assert!(
        r.as_ref()
            .is_err_and(|e| e.starts_with("mode:") && e.contains("Sign in with TIDAL")),
        "{r:?}"
    );

    *imports::HOME_OVERRIDE.write().unwrap() = None;
    // Nothing secret in any log line: the client, the verifier, tokens, CDN addresses
    let text = logs.text();
    assert!(text.contains("signed in with TIDAL"), "the sign-in is logged");
    for secret in [
        FAKE_BROWSER_SECRET,
        FAKE_BROWSER_ID,
        pending.code_verifier.as_str(),
        "pk-at",
        "pk-rt",
        "good-code",
        "SECRET-CDN",
    ] {
        assert!(!text.contains(secret), "a secret in the logs: {secret}");
    }
}

/// Each person's Sign in with TIDAL is their own: an attempt, its pasted address and the
/// session it makes belong to whoever started it.
#[tokio::test]
async fn tidal_browser_sign_in_is_per_person() {
    let (base, _) = full_tracks_mock(Vec::new()).await;
    let dir = tempfile::tempdir().unwrap();
    let (s, anna, _ben) = two_people_node(dir.path(), "http://127.0.0.1:9").await;
    point_tidal_at(&s, &base, true);
    let app = router(s.clone());
    let anna_tok = accounts::mint(&s, anna).unwrap();
    let owner = Some("s3cret");
    let start = "/v1/sources/tidal/unofficial/browser";
    let finish = "/v1/sources/tidal/unofficial/browser/finish";
    let (st, r, _) = send_as(&app, "POST", start, Some(&anna_tok), &[], None).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    // The owner has no attempt of their own: Anna's address does nothing for them
    let body = serde_json::json!({"text": "https://tidal.com/android/login/auth?code=anna-code"});
    let (st, r, _) = send_as(&app, "POST", finish, owner, &[], Some(body.clone())).await;
    assert_eq!(st, StatusCode::CONFLICT, "{r}");
    let (st, r, _) = send_as(&app, "POST", finish, Some(&anna_tok), &[], Some(body)).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(r["session_client"], "pkce");
    let anna_who = accounts::Who::Listener(anna.to_string());
    {
        let lib = s.library.lock().unwrap();
        let a = tidal_unofficial::load(&lib, &anna_who);
        assert_eq!(a.session.unwrap().access_token, "pk-at-anna-code");
        assert!(tidal_unofficial::load(&lib, &accounts::Who::Owner)
            .session
            .is_none());
    }
    let (_, u, _) = send_as(&app, "GET", "/v1/sources/tidal/unofficial", owner, &[], None).await;
    assert_eq!(u["signed_in"], false, "{u}");
    let (_, si, _) = send_as(
        &app,
        "GET",
        "/v1/sources/tidal/signin",
        Some(&anna_tok),
        &[],
        None,
    )
    .await;
    assert_eq!(si["in_use"]["way"], "browser", "{si}");
    assert_eq!(
        si["ways"][0]["available"], true,
        "a listener signs in with TIDAL too: {si}"
    );
    // Nobody signed in to the node has no attempt to start
    let (st, _, _) = send_as(&app, "POST", start, None, &[], None).await;
    assert!(
        st == StatusCode::UNAUTHORIZED || st == StatusCode::FORBIDDEN,
        "{st}"
    );
}

/// What TIDAL answered is logged per track (quality, manifest, codecs, depth and rate; no
/// address, no token); AAC for HI_RES_LOSSLESS is asked again as LOSSLESS before it plays; a
/// code sign-in that still gets AAC says so on its health line with what to do; and a session
/// stored before sessions said their client still loads and renews with the device client.
#[tokio::test]
async fn tidal_full_track_answers_are_logged_and_aac_is_asked_again() {
    let (logs, dispatch) = log_capture();
    let _logging = tracing::dispatcher::set_default(&dispatch);
    let flac = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-audio/tests/fixtures/60_mono_audio.flac"
    ))
    .unwrap();
    let (base, seen) = full_tracks_mock(flac).await;
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    point_tidal_at(&s, &base, true);
    let app = router(s.clone());
    call(
        &app,
        "PUT",
        "/v1/sources/tidal/unofficial",
        Some(serde_json::json!({"client_id": "dev-id", "client_secret": "dev-secret"})),
    )
    .await;
    // As an older node stored it: no `client`, ran out
    let old = format!(
        r#"{{"enabled":true,"quality":"max","session":{{"access_token":"dev-at","refresh_token":"dev-rt","expires_at":{},"user_id":"42","country":"CH","session_id":"sid"}}}}"#,
        pm_library::db::now_unix() - 10
    );
    s.library
        .lock()
        .unwrap()
        .set_setting(tidal_unofficial::STATE_KEY, &old)
        .unwrap();
    let (_, u) = call(&app, "GET", "/v1/sources/tidal/unofficial", None).await;
    assert_eq!(
        (u["signed_in"].as_bool(), u["session_client"].as_str()),
        (Some(true), Some("device")),
        "{u}"
    );
    let who = accounts::Who::Owner;

    // BTS FLAC (16/44.1): the old session renewed with the device client first
    let (ext, lossy, bytes) = open_full(&s, who.clone(), "1", &dispatch).await.unwrap().unwrap();
    assert_eq!((ext, lossy), ("flac", false));
    assert!(bytes.starts_with(b"fLaC"));
    let renewal = seen.lock().unwrap().tokens.last().unwrap().clone();
    assert!(
        renewal.contains("grant_type=refresh_token")
            && renewal.contains("refresh_token=dev-rt")
            && renewal.contains("client_id=dev-id")
            && renewal.contains("client_secret=dev-secret")
            && renewal.contains("scope=r_usr+w_usr+w_sub"),
        "{renewal}"
    );
    let raw = s
        .library
        .lock()
        .unwrap()
        .get_setting(tidal_unofficial::STATE_KEY)
        .unwrap()
        .unwrap();
    assert!(
        raw.contains("dev-at-renewed") && !raw.contains(r#""client""#),
        "still a device session"
    );
    let (_, u) = call(&app, "GET", "/v1/sources/tidal/unofficial", None).await;
    assert_eq!(u["health"]["detail"], "full tracks are playing", "{u}");
    assert!(u["health"].get("lossy").is_none(), "{u}");

    // DASH FLAC, hi-res
    let (ext, lossy, bytes) = open_full(&s, who.clone(), "2", &dispatch).await.unwrap().unwrap();
    assert_eq!(
        (ext, lossy, bytes.as_slice()),
        ("m4a", false, b"[init][1][2][3]".as_slice())
    );
    // DASH AAC for HI_RES_LOSSLESS: asked again as LOSSLESS, which is FLAC
    let (ext, lossy, _) = open_full(&s, who.clone(), "3", &dispatch).await.unwrap().unwrap();
    assert_eq!((ext, lossy), ("flac", false), "the LOSSLESS answer plays");
    // AAC either way: played, and the health line says why and what to do
    let (ext, lossy, _) = open_full(&s, who.clone(), "4", &dispatch).await.unwrap().unwrap();
    assert_eq!((ext, lossy), ("m4a", true));
    let asked: Vec<(String, String)> = seen.lock().unwrap().asked.clone();
    let q = |id: &str| {
        asked
            .iter()
            .filter(|(t, _)| t == id)
            .map(|(_, q)| q.as_str())
            .collect::<Vec<_>>()
    };
    assert_eq!(q("1"), ["HI_RES_LOSSLESS"]);
    assert_eq!(q("2"), ["HI_RES_LOSSLESS"]);
    assert_eq!(q("3"), ["HI_RES_LOSSLESS", "LOSSLESS"]);
    assert_eq!(q("4"), ["HI_RES_LOSSLESS", "LOSSLESS"]);
    let (_, u) = call(&app, "GET", "/v1/sources/tidal/unofficial", None).await;
    assert_eq!(u["health"]["ok"], true, "AAC plays: {u}");
    assert_eq!(u["health"]["lossy"], true, "{u}");
    assert_eq!(u["health"]["detail"], tidal_unofficial::AAC_ONLY_DEVICE);
    assert!(tidal_unofficial::AAC_ONLY_DEVICE.contains("Sign in with TIDAL again for lossless"));
    assert_eq!(u["enabled"], true, "AAC is not a failure of the mode");
    // A lossless track again: OK again
    open_full(&s, who.clone(), "1", &dispatch).await.unwrap().unwrap();
    let (_, u) = call(&app, "GET", "/v1/sources/tidal/unofficial", None).await;
    assert_eq!(u["health"]["detail"], "full tracks are playing", "{u}");
    // High asks LOSSLESS only: no second question
    call(
        &app,
        "PUT",
        "/v1/sources/tidal/unofficial",
        Some(serde_json::json!({"quality": "high"})),
    )
    .await;
    open_full(&s, who.clone(), "4", &dispatch).await.unwrap().unwrap();
    assert_eq!(
        seen.lock().unwrap().asked.last().unwrap(),
        &("4".to_string(), "LOSSLESS".to_string())
    );
    assert_eq!(
        seen.lock()
            .unwrap()
            .asked
            .iter()
            .filter(|(t, _)| t == "4")
            .count(),
        3
    );
    // A build without the browser client doesn't send people to Sign in with TIDAL: it says
    // what lossless needs
    let browser = s.tidal.write().unwrap().browser_client.take();
    assert!(browser.is_some());
    open_full(&s, who.clone(), "4", &dispatch).await.unwrap().unwrap();
    let (_, u) = call(&app, "GET", "/v1/sources/tidal/unofficial", None).await;
    assert_eq!(
        u["health"]["detail"],
        tidal_unofficial::AAC_ONLY_NO_BROWSER,
        "{u}"
    );
    assert!(!tidal_unofficial::AAC_ONLY_NO_BROWSER.contains("again"));
    s.tidal.write().unwrap().browser_client = browser;
    // An imported device session wasn't signed in here: Sign in with TIDAL, not "again"
    tidal_unofficial::update(&s, &who, |st| {
        st.session.as_mut().unwrap().from = Some("tidal-dl-ng".into())
    });
    open_full(&s, who.clone(), "4", &dispatch).await.unwrap().unwrap();
    let (_, u) = call(&app, "GET", "/v1/sources/tidal/unofficial", None).await;
    assert_eq!(u["health"]["detail"], tidal_unofficial::AAC_ONLY_IMPORTED, "{u}");
    tidal_unofficial::update(&s, &who, |st| st.session.as_mut().unwrap().from = None);
    // A browser session's AAC track: that track, not the sign-in
    call(
        &app,
        "PUT",
        "/v1/sources/tidal/unofficial",
        Some(serde_json::json!({"quality": "max"})),
    )
    .await;
    tidal_unofficial::update(&s, &who, |st| {
        st.session.as_mut().unwrap().client = tidal_unofficial::ClientKind::Pkce
    });
    open_full(&s, who.clone(), "4", &dispatch).await.unwrap().unwrap();
    let (_, u) = call(&app, "GET", "/v1/sources/tidal/unofficial", None).await;
    assert_eq!(u["health"]["detail"], tidal_unofficial::AAC_TRACK, "{u}");

    // One line per opened track with what TIDAL answered; no address or token in any line
    let text = logs.text();
    let lines: Vec<&str> = text.lines().filter(|l| l.contains("TIDAL full track ")).collect();
    let line = |id: &str| {
        lines
            .iter()
            .find(|l| l.contains(&format!("TIDAL full track {id} ")))
            .copied()
            .unwrap_or_else(|| panic!("no line for {id}: {text}"))
    };
    assert!(line("1").contains("(code sign-in): asked HI_RES_LOSSLESS, TIDAL answered audioQuality=LOSSLESS manifestMimeType=application/vnd.tidal.bts codecs=flac bitDepth=16 sampleRate=44100"), "{}", line("1"));
    assert!(line("2").contains("audioQuality=HI_RES_LOSSLESS manifestMimeType=application/dash+xml codecs=flac bitDepth=24 sampleRate=96000"), "{}", line("2"));
    assert!(line("3").contains("asked LOSSLESS, TIDAL answered audioQuality=LOSSLESS") && line("3").contains("(HI_RES_LOSSLESS had answered audioQuality=HIGH manifestMimeType=application/dash+xml codecs=mp4a.40.2 sampleRate=44100)"), "{}", line("3"));
    assert!(line("4").contains("codecs=mp4a.40.2"), "{}", line("4"));
    assert!(lines.iter().any(|l| l.contains("(browser sign-in)")), "{text}");
    for secret in [
        "SECRET-CDN",
        "dev-secret",
        "dev-at",
        "dev-rt",
        FAKE_BROWSER_SECRET,
    ] {
        assert!(!text.contains(secret), "a secret in the logs: {secret}");
    }
}

/// The vault carries each kind of TIDAL full-tracks session under its own app: a code sign-in
/// under the device client's id (as before), a Sign in with TIDAL one under `pkce:` and the
/// browser client's id. A node takes only a session it can renew, and a code sign-in made on a
/// node without the browser client doesn't replace a lossless session made elsewhere.
#[tokio::test]
async fn the_vault_carries_each_kind_of_tidal_session_under_its_own_app() {
    use vault_cache::{
        decide, made_with_our_app, node_app_for, sign_in_for, Do, Side, Synced, VaultSide, Wipe,
    };
    let b = vault_cache::BRIDGES
        .iter()
        .find(|b| b.service == "tidal-full")
        .unwrap();
    let node = |device: &'static str, browser: bool| async move {
        let dir = tempfile::tempdir().unwrap();
        let s = state(dir.path(), None).await;
        s.library
            .lock()
            .unwrap()
            .set_setting(
                tidal_unofficial::CLIENT_KEY,
                &serde_json::json!({"id": device, "secret": "fake-device-secret", "from": "settings"})
                    .to_string(),
            )
            .unwrap();
        s.tidal.write().unwrap().browser_client = browser.then(|| tidal_unofficial::BrowserClient {
            id: "fake-browser-client-id".into(),
            secret: "fake-browser-secret".into(),
        });
        (dir, s)
    };
    let travels = |client: Option<&str>, at: &str| {
        let mut sess = serde_json::json!({"access_token": at, "refresh_token": "fake-rt", "expires_at": 4_000_000_000i64, "user_id": "42"});
        if let Some(c) = client {
            sess["client"] = serde_json::json!(c);
        }
        serde_json::json!({"tidal.unofficial": {"session": sess}})
            .as_object()
            .unwrap()
            .clone()
    };
    let (device, browser) = (
        travels(None, "fake-at-device"),
        travels(Some("pkce"), "fake-at-browser"),
    );
    let (_d1, both) = node("fake-device-client-id", true).await;
    // Labelled by kind; the device one exactly as before, so device sessions synced already
    // still match
    let device_app = node_app_for(&both, b, Some(&device));
    let browser_app = node_app_for(&both, b, Some(&browser));
    assert_eq!(device_app.as_deref(), Some("fake-device-client-id"));
    assert_eq!(browser_app.as_deref(), Some("pkce:fake-browser-client-id"));
    assert_eq!(
        node_app_for(&both, b, None),
        device_app,
        "no copy: the usual kind's"
    );
    let in_vault_device = sign_in_for(b, &device, None, device_app.clone(), "L-device");
    let in_vault_browser = sign_in_for(b, &browser, None, browser_app.clone(), "L-browser");
    assert_eq!(
        in_vault_browser.client_id.as_deref(),
        Some("pkce:fake-browser-client-id")
    );
    assert!(made_with_our_app(&both, b, &in_vault_device));
    assert!(made_with_our_app(&both, b, &in_vault_browser));
    // The same device client, no browser client (a build from source): the device session
    // is taken, the browser one isn't (it couldn't be renewed here)
    let (_d2, no_browser) = node("fake-device-client-id", false).await;
    assert_eq!(node_app_for(&no_browser, b, Some(&browser)), None);
    assert!(made_with_our_app(&no_browser, b, &in_vault_device));
    assert!(!made_with_our_app(&no_browser, b, &in_vault_browser));
    // A device client of the owner's and this build's browser client: the browser session is
    // taken (it renews with the browser client), the other device client's isn't
    let (_d3, own_device) = node("fake-own-device-client-id", true).await;
    assert!(made_with_our_app(&own_device, b, &in_vault_browser));
    assert!(!made_with_our_app(&own_device, b, &in_vault_device));
    // On the node without the browser client: it synced a code sign-in, another node then
    // signed in with TIDAL. Its own code sign-in, refreshed or new, doesn't replace that
    // lossless session in the vault
    let side = |hash: &str, lineage: &str| Side {
        hash: hash.into(),
        account: Some("42".into()),
        lineage: Some(lineage.into()),
        expires_at: Some(4_000_000_000),
    };
    let seen = Synced {
        hash: "h-device".into(),
        account: Some("42".into()),
        lineage: Some("L-device".into()),
        app: device_app.clone(),
        ..Default::default()
    };
    let theirs = VaultSide {
        side: side("h-browser", "L-browser"),
        from_a_node: true,
        our_app: made_with_our_app(&no_browser, b, &in_vault_browser),
        vouched: true,
    };
    let wipe = Wipe::default();
    let refreshed = side("h-device-2", "L-device");
    let new_code = side("h-device-3", "L-device-new");
    assert_eq!(
        decide(Some(&seen), Some(&refreshed), Some(&theirs), &wipe),
        Do::NotUsable
    );
    assert_ne!(
        decide(Some(&seen), Some(&new_code), Some(&theirs), &wipe),
        Do::Push
    );
    assert_ne!(decide(None, Some(&new_code), Some(&theirs), &wipe), Do::Push);
    // ...while on a node with the browser client, the same vault copy is taken
    let ours = VaultSide {
        our_app: made_with_our_app(&both, b, &in_vault_browser),
        ..theirs.clone()
    };
    assert_eq!(
        decide(Some(&seen), Some(&refreshed), Some(&ours), &wipe),
        Do::Pull
    );
}

/// The chooser's Sign out while TIDAL is asked for the browser sign-in's tokens: the attempt
/// ends with the sign-out, so the answer is not kept (`tidal::sign_out_of`).
#[tokio::test]
async fn tidal_sign_out_during_the_browser_exchange_is_not_undone() {
    let arrived = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let mock = Router::new()
        .route(
            "/v1/oauth2/token",
            post({
                let (arrived, release) = (arrived.clone(), release.clone());
                move || {
                    let (arrived, release) = (arrived.clone(), release.clone());
                    async move {
                        arrived.notify_one();
                        release.notified().await;
                        Json(serde_json::json!({"access_token": "late-at", "refresh_token": "late-rt", "expires_in": 3600, "user_id": 77, "user": {"userId": 77, "countryCode": "CH"}}))
                    }
                }
            }),
        )
        .route(
            "/v1/sessions",
            get(|| async { Json(serde_json::json!({"userId": 77, "countryCode": "CH", "sessionId": "sid"})) }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    point_tidal_at(&s, &base, true);
    let app = router(s.clone());
    let signin = "/v1/sources/tidal/signin";
    // A code sign-in in use, then Sign in with TIDAL started
    tidal_unofficial::update(&s, &accounts::Who::Owner, |st| {
        st.enabled = true;
        st.session = Some(tidal_unofficial::Session {
            access_token: "code-at".into(),
            refresh_token: Some("code-rt".into()),
            expires_at: 4_000_000_000,
            user_id: Some("42".into()),
            ..Default::default()
        });
    });
    let (st, r) = call(&app, "POST", "/v1/sources/tidal/unofficial/browser", None).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    let (_, si) = call(&app, "GET", signin, None).await;
    assert_eq!(si["in_use"]["way"], "device", "{si}");
    // The paste goes in; TIDAL holds its answer while the person signs out
    let finish = tokio::spawn({
        let app = app.clone();
        async move {
            call(
                &app,
                "POST",
                "/v1/sources/tidal/unofficial/browser/finish",
                Some(serde_json::json!({ "text": "https://tidal.com/android/login/auth?code=late-code" })),
            )
            .await
        }
    });
    tokio::time::timeout(std::time::Duration::from_secs(10), arrived.notified())
        .await
        .expect("the token request reached TIDAL");
    let (st, si) = call(&app, "DELETE", signin, None).await;
    assert_eq!(st, StatusCode::OK, "{si}");
    assert!(si["in_use"].is_null(), "{si}");
    let m = tidal_unofficial::load(&s.library.lock().unwrap(), &accounts::Who::Owner);
    assert!(m.browser.is_none(), "the sign-out ends the attempt");
    release.notify_one();
    let (st, r) = finish.await.unwrap();
    assert_eq!(st, StatusCode::CONFLICT, "{r}");
    assert!(r["error"].as_str().unwrap().contains("changed meanwhile"), "{r}");
    let m = tidal_unofficial::load(&s.library.lock().unwrap(), &accounts::Who::Owner);
    assert!(
        m.session.is_none() && !m.enabled,
        "signed out stays signed out (session kept: {})",
        m.session.is_some()
    );
    let (_, si) = call(&app, "GET", signin, None).await;
    assert!(si["in_use"].is_null(), "{si}");
}

/// Radio after a TIDAL song goes on only from a song that really played: with TIDAL refusing
/// playback (a lapsed plan) while its catalogue and radio still answer, a queue that ends on a
/// TIDAL song that failed to open ends there, and TIDAL's radio is never asked (it was, and each
/// round's picks failed and started another, for ever).
#[tokio::test]
async fn radio_after_tidal_songs_that_never_played_does_not_go_on() {
    use axum::extract::RawQuery;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let radio_asks = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let asks = radio_asks.clone();
    let mock = Router::new()
        .route(
            "/tracks/{id}/relationships/radio",
            get(move || {
                let asks = asks.clone();
                async move {
                    asks.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    Json(serde_json::json!({"data": [{"id": "mix-1", "type": "playlists"}]}))
                }
            }),
        )
        .route(
            "/playlists/{id}/relationships/items",
            get(|| async { Json(serde_json::json!({"data": [{"id": "601", "type": "tracks"}, {"id": "602", "type": "tracks"}]})) }),
        )
        .route(
            "/tracks",
            get(|RawQuery(q): RawQuery| async move {
                let q = q.unwrap_or_default();
                let data: Vec<serde_json::Value> = q
                    .split('&')
                    .filter_map(|p| p.strip_prefix("filter%5Bid%5D="))
                    .map(|id| serde_json::json!({"id": id, "type": "tracks", "attributes": {"title": format!("Song {id}"), "duration": "PT3M"}}))
                    .collect();
                Json(serde_json::json!({"data": data}))
            }),
        )
        // Playback refused
        .route(
            "/trackManifests/{id}",
            get(|| async { (StatusCode::FORBIDDEN, Json(serde_json::json!({"errors": [{"detail": "no plan"}]}))) }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("music")).unwrap();
    write_wav(&dir.path().join("music/short.wav"), 4410);
    let s = state(dir.path(), None).await;
    let app = router(s.clone());
    call(&app, "POST", "/v1/library/scan", Some(serde_json::json!({}))).await;
    for _ in 0..500 {
        if !s.is_scanning() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let (_, tracks) = call(&app, "GET", "/v1/library/tracks?limit=10", None).await;
    let own = tracks["tracks"][0]["id"]
        .as_i64()
        .unwrap_or_else(|| panic!("no song: {tracks}"));
    {
        let mut ep = s.tidal.write().unwrap();
        ep.api_base = base.clone();
        ep.auth_base = base.clone();
        ep.creds = tidal::TidalCredentials {
            client_id: "cid".into(),
            client_secret: "sec".into(),
            scopes: String::new(),
        };
        let u = tidal::UserSession {
            access_token: "token-lapsed".into(),
            refresh_token: None,
            expires_at: 4_000_000_000,
            user_id: Some("95001".into()),
            country: Some("DE".into()),
            scope: "playback".into(),
            access_tier: None,
        };
        s.library
            .lock()
            .unwrap()
            .set_setting("tidal.user", &serde_json::to_string(&u).unwrap())
            .unwrap();
    }
    let zone = s.create_zone("Lapsed", Arc::new(NullOutput::new()));
    zone.set_radio(true);
    // A song of your own plays, then a TIDAL song TIDAL refuses: the queue ends on it
    let mut song = pm_zones::QueueItem::new("tidal:track:600");
    song.title = Some("Never plays".into());
    zone.enqueue(
        vec![pm_zones::QueueItem::new(format!("track:{own}")), song],
        pm_zones::Insert::End,
    );
    zone.play();
    let st = zone.wait_stopped().await;
    // (time for a radio round to be asked, had one started)
    tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
    assert_eq!(
        radio_asks.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "radio asked after a song that never played ({st:?})"
    );
    assert_eq!(zone.queue().len(), 2, "{:?}", zone.queue());
    zone.set_radio(false);
}

/// Radio after a TIDAL song a listener queued: TIDAL's track radio is read with that listener's
/// own sign-in (never the owner's), each pick is theirs (`by`) with one reason; and once the zone
/// has moved on (another queue) nothing is added.
#[tokio::test]
async fn radio_after_a_listeners_tidal_song_reads_their_radio_and_says_why() {
    use axum::extract::RawQuery;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let seen2 = seen.clone();
    let mock = Router::new()
        .route(
            "/tracks/{id}/relationships/radio",
            get(move |Path(id): Path<String>, h: HeaderMap| {
                let seen = seen2.clone();
                async move {
                    let auth = h.get("authorization").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
                    seen.lock().unwrap().push(format!("radio {id} {auth}"));
                    Json(serde_json::json!({"data": [{"id": "mix-1", "type": "playlists"}]}))
                }
            }),
        )
        .route(
            "/playlists/{id}/relationships/items",
            get(|| async {
                Json(serde_json::json!({"data": [{"id": "111", "type": "tracks"}, {"id": "201", "type": "tracks"}, {"id": "202", "type": "tracks"}]}))
            }),
        )
        .route(
            "/tracks",
            get(|RawQuery(q): RawQuery| async move {
                let q = q.unwrap_or_default();
                let data: Vec<serde_json::Value> = q
                    .split('&')
                    .filter_map(|p| p.strip_prefix("filter%5Bid%5D="))
                    .map(|id| serde_json::json!({"id": id, "type": "tracks", "attributes": {"title": format!("Song {id}"), "duration": "PT3M"}}))
                    .collect();
                Json(serde_json::json!({"data": data}))
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let (s, anna, _) = two_people_node(dir.path(), &base).await;
    let zone = s.create_zone("Radio", Arc::new(NullOutput::new()));
    zone.set_radio(true);
    // Anna's song ended the queue
    let mut last = pm_zones::QueueItem::new("tidal:track:111");
    last.title = Some("Says".into());
    last.by = Some(anna.to_string());
    zone.enqueue(vec![last], pm_zones::Insert::End);
    let last = zone.queue().last().cloned().unwrap();
    crate::keep_playing::continue_after_service_song(
        s.clone(),
        zone.clone(),
        last.clone(),
        vec![last.uri.clone()],
    )
    .await;
    let q = zone.queue();
    // (this round's picks; the zone then plays on)
    let added: Vec<&pm_zones::QueueItem> = q.iter().skip(1).take(2).collect();
    assert_eq!(
        added.iter().map(|i| i.uri.as_str()).collect::<Vec<_>>(),
        ["tidal:track:201", "tidal:track:202"],
        "the radio's songs, not the one that ended: {q:?}"
    );
    assert!(added.iter().all(|i| i.by.as_deref() == Some(anna)), "{q:?}");
    assert!(
        added
            .iter()
            .all(|i| i.reason.as_deref() == Some("TIDAL radio after “Says”")),
        "{q:?}"
    );
    // (the zone plays on, so later rounds may follow: each with Anna's sign-in too)
    let asked = seen.lock().unwrap().clone();
    assert_eq!(
        asked.first().map(String::as_str),
        Some("radio 111 Bearer anna-token")
    );
    assert!(
        asked.iter().all(|a| a.ends_with("Bearer anna-token")),
        "{asked:?}"
    );
    zone.stop();
    // The zone moved on (a new queue) while the radio was being read: nothing is added
    zone.clear();
    let mut other = pm_zones::QueueItem::new("tidal:track:300");
    other.by = Some(anna.to_string());
    zone.enqueue(vec![other], pm_zones::Insert::End);
    crate::keep_playing::continue_after_service_song(s.clone(), zone.clone(), last, Vec::new()).await;
    assert_eq!(zone.queue().len(), 1, "{:?}", zone.queue());
}

/// Discover (official sign-in) against a stand-in TIDAL: every saved song is left out, also one
/// saved long ago (on the third page of saved songs), the newest saved are the seeds, the week's
/// copy is the account's own (another account gets its own picks), and signed out it answers 412.
#[tokio::test]
async fn discover_leaves_out_every_saved_song_and_keeps_a_copy_per_account() {
    use axum::extract::RawQuery;
    use axum::http::HeaderMap;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let base = format!("http://127.0.0.1:{port}");
    // Saved songs 2001..=2060, newest first, 20 to a page (TIDAL's page size)
    let saved_page = |q: Option<String>| {
        let q = q.unwrap_or_default();
        let page = if q.contains("cursor=3") {
            2
        } else if q.contains("cursor=2") {
            1
        } else {
            0
        };
        let ids: Vec<serde_json::Value> = (0..20)
            .map(|i| serde_json::json!({"id": (2001 + page * 20 + i).to_string(), "type": "tracks"}))
            .collect();
        let mut v = serde_json::json!({"data": ids});
        if page < 2 {
            v["links"]["next"] =
                format!("/userCollectionTracks/me/relationships/items?cursor={}", page + 2).into();
        }
        v
    };
    let saved_asks = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let saved_asks2 = saved_asks.clone();
    let mock = Router::new()
        .route(
            "/userCollectionTracks/{uid}/relationships/items",
            get(move |RawQuery(q): RawQuery, h: HeaderMap| {
                let saved_asks = saved_asks2.clone();
                async move {
                    saved_asks.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let auth = h.get("authorization").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
                    let later = q.as_deref().unwrap_or("").contains("cursor=");
                    // Account C: TIDAL busy after the first page; account D: busy from the start
                    if (auth == "Bearer token-c" && later) || auth == "Bearer token-d" {
                        return (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"errors": [{"detail": "busy"}]})));
                    }
                    (StatusCode::OK, Json(saved_page(q)))
                }
            }),
        )
        .route(
            "/tracks",
            get(|RawQuery(q): RawQuery| async move {
                let q = q.unwrap_or_default();
                let data: Vec<serde_json::Value> = q
                    .split('&')
                    .filter_map(|p| p.strip_prefix("filter%5Bid%5D="))
                    .map(|id| serde_json::json!({"id": id, "type": "tracks", "attributes": {"title": format!("Song {id}"), "duration": "PT3M"}}))
                    .collect();
                Json(serde_json::json!({"data": data}))
            }),
        )
        .route(
            "/tracks/{id}/relationships/similarTracks",
            get(|Path(id): Path<String>, h: HeaderMap| async move {
                // The second account's songs are its own; the first one's similar songs include
                // 2055 (saved, on the third page) and 2001 (saved, a seed)
                let auth = h.get("authorization").and_then(|v| v.to_str().ok()).unwrap_or("");
                let other = auth == "Bearer token-b";
                // (account E: TIDAL knows nothing similar)
                if auth == "Bearer token-e" {
                    return Json(serde_json::json!({"data": []}));
                }
                let ids: Vec<String> = if other {
                    vec![format!("8{id}")]
                } else {
                    vec!["2055".into(), "2001".into(), format!("9{id}")]
                };
                Json(serde_json::json!({"data": ids.iter().map(|i| serde_json::json!({"id": i, "type": "tracks"})).collect::<Vec<_>>()}))
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    {
        let mut ep = s.tidal.write().unwrap();
        ep.api_base = base.clone();
        ep.auth_base = base.clone();
        ep.login_base = base.clone();
        ep.creds = tidal::TidalCredentials {
            client_id: "cid".into(),
            client_secret: "sec".into(),
            scopes: String::new(),
        };
    }
    let sign_in = |token: &str, uid: &str| {
        let lib = s.library.lock().unwrap();
        let u = tidal::UserSession {
            access_token: token.into(),
            refresh_token: None,
            expires_at: 4_000_000_000,
            user_id: Some(uid.into()),
            country: Some("DE".into()),
            scope: "collection.read".into(),
            access_tier: None,
        };
        lib.set_setting("tidal.user", &serde_json::to_string(&u).unwrap())
            .unwrap();
    };
    let app = router(s.clone());
    sign_in("token-a", "93001");
    let (st, d) = call(&app, "GET", "/v1/sources/tidal/discover", None).await;
    assert_eq!(st, StatusCode::OK, "{d}");
    let uris: Vec<&str> = d["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|h| h["uri"].as_str())
        .collect();
    // The five newest saved songs are the seeds, one pick each, none saved
    assert_eq!(
        uris,
        [
            "tidal:track:92001",
            "tidal:track:92002",
            "tidal:track:92003",
            "tidal:track:92004",
            "tidal:track:92005"
        ],
        "{d}"
    );
    assert!(
        !d.to_string().contains("tidal:track:2055"),
        "saved long ago, still left out: {d}"
    );
    assert_eq!(d["reasons"][0], "Because you saved “Song 2001”", "{d}");
    // Another account: its own picks, never the first account's week copy
    sign_in("token-b", "93002");
    let (st, d2) = call(&app, "GET", "/v1/sources/tidal/discover", None).await;
    assert_eq!(st, StatusCode::OK, "{d2}");
    assert_eq!(d2["items"][0]["uri"], "tidal:track:82001", "{d2}");
    // A saved-songs page after the first that TIDAL doesn't answer: Discover from what came
    sign_in("token-c", "93003");
    let (st, d3) = call(&app, "GET", "/v1/sources/tidal/discover", None).await;
    assert_eq!(st, StatusCode::OK, "{d3}");
    assert!(!d3["items"].as_array().unwrap().is_empty(), "{d3}");
    assert!(
        !crate::service_library::discover_kept()
            .lock()
            .unwrap()
            .keys()
            .any(|k| k.contains("|93003|")),
        "read from part of the saved songs: not kept for the week"
    );
    // TIDAL not answering at all: said, and said again for a while without asking TIDAL again
    sign_in("token-d", "93004");
    let (st, _) = call(&app, "GET", "/v1/sources/tidal/discover", None).await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);
    let asked = saved_asks.load(std::sync::atomic::Ordering::SeqCst);
    let (st, _) = call(&app, "GET", "/v1/sources/tidal/discover", None).await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);
    assert_eq!(
        saved_asks.load(std::sync::atomic::Ordering::SeqCst),
        asked,
        "not asked again so soon"
    );
    // Nothing found (TIDAL has no similar songs for any seed): kept a while too, not asked again
    sign_in("token-e", "93005");
    let (st, e1) = call(&app, "GET", "/v1/sources/tidal/discover", None).await;
    assert_eq!(st, StatusCode::OK, "{e1}");
    assert!(e1["items"].as_array().unwrap().is_empty(), "{e1}");
    let asked = saved_asks.load(std::sync::atomic::Ordering::SeqCst);
    let (st, _) = call(&app, "GET", "/v1/sources/tidal/discover", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        saved_asks.load(std::sync::atomic::Ordering::SeqCst),
        asked,
        "nothing found, not asked again so soon"
    );
    // Two asks at once (two tabs): one read of the saved songs (3 pages), the same answer
    sign_in("token-f", "93006");
    let before = saved_asks.load(std::sync::atomic::Ordering::SeqCst);
    let disc = "/v1/sources/tidal/discover";
    let ((s1, f1), (s2, f2)) = tokio::join!(call(&app, "GET", disc, None), call(&app, "GET", disc, None));
    assert_eq!((s1, s2), (StatusCode::OK, StatusCode::OK));
    assert_eq!(f1, f2);
    assert_eq!(
        saved_asks.load(std::sync::atomic::Ordering::SeqCst) - before,
        3,
        "one read for both"
    );
    // Signed out: no copy shows
    s.library.lock().unwrap().delete_setting("tidal.user").unwrap();
    let (st, _) = call(&app, "GET", "/v1/sources/tidal/discover", None).await;
    assert_eq!(st, StatusCode::PRECONDITION_FAILED);
}

/// Saved TIDAL songs in a smart collection: the ids are read once, not once per page of songs; a
/// slow TIDAL never holds the collection up, a second look doesn't start a second read and finds
/// what the first one read; one that fails isn't asked again at once.
#[tokio::test]
async fn a_collection_reads_saved_tidal_songs_once_and_never_waits_long() {
    use axum::extract::RawQuery;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let asks = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (open, gate) = tokio::sync::watch::channel(false);
    let list = {
        let (asks, gate) = (asks.clone(), gate.clone());
        move |RawQuery(q): RawQuery, h: axum::http::HeaderMap| {
            let (asks, mut gate) = (asks.clone(), gate.clone());
            async move {
                asks.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let _ = gate.wait_for(|open| *open).await;
                if h["authorization"] == "Bearer token-bad" {
                    return (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({})));
                }
                let q = q.unwrap_or_default();
                let page: usize = (1..5).find(|n| q.contains(&format!("cursor={n}"))).unwrap_or(0);
                let ids: Vec<serde_json::Value> = (0..20)
                    .map(|i| serde_json::json!({"id": (3000 + page * 20 + i).to_string(), "type": "tracks"}))
                    .collect();
                let mut v = serde_json::json!({ "data": ids });
                if page < 4 {
                    v["links"]["next"] =
                        format!("/userCollectionTracks/me/relationships/items?cursor={}", page + 1).into();
                }
                (StatusCode::OK, Json(v))
            }
        }
    };
    let mock = Router::new()
        .route("/userCollectionTracks/{uid}/relationships/items", get(list))
        .route(
            "/tracks",
            get(|RawQuery(q): RawQuery| async move {
                let q = q.unwrap_or_default();
                let ids = q.split('&').filter_map(|p| p.strip_prefix("filter%5Bid%5D="));
                let data: Vec<serde_json::Value> = ids
                    .map(|id| serde_json::json!({"id": id, "type": "tracks", "attributes": {"title": format!("Song {id}"), "duration": "PT3M"}}))
                    .collect();
                Json(serde_json::json!({ "data": data }))
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    {
        let mut ep = s.tidal.write().unwrap();
        ep.api_base = base.clone();
        ep.auth_base = base.clone();
        ep.login_base = base.clone();
        ep.creds = tidal::TidalCredentials {
            client_id: "cid".into(),
            client_secret: "sec".into(),
            scopes: String::new(),
        };
    }
    let sign_in = |token: &str, uid: &str| {
        let u = serde_json::json!({"access_token": token, "expires_at": 4_000_000_000_i64, "user_id": uid, "country": "DE", "scope": "collection.read"});
        let lib = s.library.lock().unwrap();
        lib.set_setting("tidal.user", &u.to_string()).unwrap();
    };
    sign_in("token-slow", "94001");
    let app = router(s.clone());
    let rule = serde_json::json!({"rules": [{"field": "bookmark", "value": true}], "limit": 1000});
    let look = || call(&app, "POST", "/v1/smart/preview", Some(rule.clone()));
    let began = std::time::Instant::now();
    let ((st, a), (_, b)) = tokio::join!(look(), look());
    assert_eq!(st, StatusCode::OK, "{a}");
    assert!(
        began.elapsed() < std::time::Duration::from_secs(5),
        "TIDAL never answered"
    );
    for r in [&a, &b] {
        let note = r["network_note"].as_str().unwrap_or_default();
        assert!(note.contains("TIDAL tracks are still being read"), "{r}");
    }
    open.send(true).unwrap();
    let mut seen = serde_json::Value::Null;
    for _ in 0..100 {
        seen = look().await.1;
        if seen["matched"] == 100 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert_eq!(seen["matched"], 100, "{}", seen["network_note"]);
    assert!(seen["network_note"].is_null(), "{}", seen["network_note"]);
    let asked = || asks.load(std::sync::atomic::Ordering::SeqCst);
    assert_eq!(asked(), 5, "five pages of ids, once");
    sign_in("token-bad", "94002");
    for _ in 0..3 {
        let (_, r) = look().await;
        assert_eq!(r["matched"], 0, "{r}");
        let note = r["network_note"].as_str().unwrap_or_default();
        assert!(note.contains("could not be read completely"), "{r}");
    }
    assert_eq!(asked(), 6, "a failure is remembered a while");
}

/// The TIDAL songs under way have a limit for each person, whoever else plays; an answer left
/// unread keeps its place, also for a song the node kept, and gives it back when it is read.
#[tokio::test(flavor = "multi_thread")]
async fn tidal_songs_under_way_have_a_limit_for_each_person() {
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    use std::time::Duration;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    // Songs being sent, each held until `go`
    let sending = Arc::new(AtomicUsize::new(0));
    let (go, going) = tokio::sync::watch::channel(false);
    let manifest_base = base.clone();
    let count = sending.clone();
    let mock = Router::new()
        .route("/trackManifests/{id}", get(move |Path(id): Path<String>| {
            let base = manifest_base.clone();
            async move {
                Json(serde_json::json!({"data": {"id": id, "type": "trackManifests", "attributes": {
                    "uri": format!("{base}/hls/{id}/media.m3u8"), "formats": ["FLAC"], "trackPresentation": "FULL", "hash": "h"}}}))
            }
        }))
        .route("/hls/{id}/media.m3u8", get(|| async { "#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:1.0,\nfirst\n#EXTINF:1.0,\nseg\n#EXT-X-ENDLIST\n" }))
        .route("/hls/{id}/first", get(|| async { "song " }))
        .route("/hls/{id}/seg", get(move |Path(id): Path<String>| {
            let (count, mut going) = (count.clone(), going.clone());
            async move {
                count.fetch_add(1, SeqCst);
                let _ = going.wait_for(|g| *g).await;
                id
            }
        }));
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let (s, anna, _) = two_people_node(dir.path(), &base).await;
    let anna = accounts::mint(&s, anna).unwrap();
    let app = router(s.clone());
    let ask = |n: usize, token: &str| {
        let req = Request::builder()
            .uri(format!("/v1/sources/tidal/stream/12220{n}"))
            .header("authorization", format!("Bearer {token}"))
            .body(Body::empty())
            .unwrap();
        let app = app.clone();
        tokio::spawn(async move { app.oneshot(req).await.unwrap() })
    };
    let answered = |r: tokio::task::JoinHandle<Response>| async move {
        tokio::time::timeout(Duration::from_secs(10), r)
            .await
            .expect("answered, not left waiting")
            .unwrap()
    };
    let sent = |n: usize| {
        let sending = sending.clone();
        async move {
            for _ in 0..200 {
                if sending.load(SeqCst) == n {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            panic!("{} songs asked for, not {n}", sending.load(SeqCst));
        }
    };
    // Song 1 is fetched and read, and kept by the node; the others wait
    go.send(true).unwrap();
    let r = answered(ask(1, "s3cret")).await;
    assert_eq!(
        &r.into_body().collect().await.unwrap().to_bytes()[..],
        b"song 122201"
    );
    go.send(false).unwrap();
    let mut songs: Vec<_> = (2..=9).map(|n| ask(n, "s3cret")).collect();
    sent(9).await;
    // Kept or not, a song being sent takes a place
    let kept = answered(ask(1, "s3cret")).await;
    assert_eq!(kept.status(), StatusCode::OK);
    // One under way asked for again joins; a tenth is refused; Anna's own is fetched
    let same = ask(2, "s3cret");
    let r = answered(ask(10, "s3cret")).await;
    assert_eq!(r.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(r.headers().contains_key("retry-after"));
    assert_eq!(sending.load(SeqCst), 9, "TIDAL was asked for no other song");
    let annas = ask(10, &anna);
    sent(10).await;
    drop(kept);
    songs.push(ask(10, "s3cret"));
    sent(11).await;
    go.send(true).unwrap();
    assert_eq!(answered(annas).await.status(), StatusCode::OK);
    assert_eq!(answered(same).await.status(), StatusCode::OK);
    let mut unread = Vec::new();
    for r in songs {
        let r = answered(r).await;
        assert_eq!(r.status(), StatusCode::OK);
        unread.push(r);
    }
    // Whole answers nobody reads keep their places; one read to its end gives its back
    let r = answered(ask(11, "s3cret")).await;
    assert_eq!(r.status(), StatusCode::SERVICE_UNAVAILABLE);
    let read = unread.remove(0).into_body().collect().await.unwrap().to_bytes();
    assert_eq!(&read[..], b"song 122202");
    // (its bytes are the node's own until the last holder lets them go)
    drop(read);
    assert_eq!(answered(ask(11, "s3cret")).await.status(), StatusCode::OK);
}

/// A full track too big for the node to hold is refused before it is downloaded.
#[tokio::test(flavor = "multi_thread")]
async fn a_tidal_track_too_big_to_hold_is_refused_at_once() {
    use base64::Engine;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let manifest = base64::engine::general_purpose::STANDARD.encode(format!(
        r#"{{"mimeType":"audio/flac","codecs":"flac","encryptionType":"NONE","urls":["{base}/file.flac"]}}"#
    ));
    let mock = Router::new()
        .route("/v1/tracks/{id}/playbackinfopostpaywall", get(move || {
            let manifest = manifest.clone();
            async move {
                Json(serde_json::json!({"assetPresentation": "FULL", "manifestMimeType": "application/vnd.tidal.bts", "manifest": manifest}))
            }
        }))
        .route("/file.flac", get(|| async {
            let first = futures_util::stream::iter([Ok::<_, std::convert::Infallible>(bytes::Bytes::from_static(b"fLaC"))]);
            let rest = futures_util::stream::pending();
            use futures_util::StreamExt;
            axum::response::Response::builder()
                .header("content-length", (301u64 << 20).to_string())
                .body(Body::from_stream(first.chain(rest)))
                .unwrap()
        }));
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    point_tidal_at(&s, &base, false);
    tidal_unofficial::update(&s, &accounts::Who::Owner, |st| {
        st.enabled = true;
        st.session = Some(tidal_unofficial::Session {
            access_token: "AT".into(),
            expires_at: pm_library::db::now_unix() + 3600,
            user_id: Some("too-big-1222".into()),
            country: "CH".into(),
            ..Default::default()
        });
    });
    let (st, r) = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        call(&router(s), "GET", "/v1/sources/tidal/stream/12229", None),
    )
    .await
    .expect("refused at once, not streamed");
    assert_eq!(st, StatusCode::BAD_GATEWAY, "{r}");
    assert!(r["error"].as_str().unwrap().contains("larger"), "{r}");
}

/// Someone going through songs in the app: with every place taken, the last one wanted ends the
/// oldest still waiting its turn. That one is said to be given up, and TIDAL's official stream
/// (a preview) is never fetched and kept in its place.
#[tokio::test(flavor = "multi_thread")]
async fn a_tidal_song_gone_past_gives_its_place_and_plays_no_preview() {
    use base64::Engine;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    use std::time::Duration;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let official = Arc::new(AtomicUsize::new(0));
    let (files, count) = (base.clone(), official.clone());
    let mock = Router::new()
        .route("/v1/tracks/{id}/playbackinfopostpaywall", get(move |Path(id): Path<String>| {
            let manifest = base64::engine::general_purpose::STANDARD.encode(format!(
                r#"{{"mimeType":"audio/flac","codecs":"flac","encryptionType":"NONE","urls":["{files}/file/{id}"]}}"#
            ));
            async move {
                Json(serde_json::json!({"assetPresentation": "FULL", "manifestMimeType": "application/vnd.tidal.bts", "manifest": manifest}))
            }
        }))
        .route("/file/{id}", get(|Path(id): Path<String>| async move { format!("song {id}") }))
        .route("/trackManifests/{id}", get(move || {
            count.fetch_add(1, SeqCst);
            async { StatusCode::NOT_FOUND }
        }));
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let (s, _, _) = two_people_node(dir.path(), &base).await;
    point_tidal_at(&s, &base, false);
    let session = tidal_unofficial::Session {
        access_token: "AT".into(),
        expires_at: pm_library::db::now_unix() + 3600,
        user_id: Some("gone-past-1222".into()),
        country: "CH".into(),
        ..Default::default()
    };
    let account = pm_sources::tidal::full::gate_account(&session);
    tidal_unofficial::update(&s, &accounts::Who::Owner, |st| {
        st.enabled = true;
        st.session = Some(session);
    });
    let app = router(s.clone());
    let ask = |n: usize| {
        let req = Request::builder()
            .uri(format!("/v1/sources/tidal/stream/12221{n}"))
            .header("authorization", "Bearer s3cret")
            .body(Body::empty())
            .unwrap();
        let app = app.clone();
        tokio::spawn(async move { app.oneshot(req).await.unwrap() })
    };
    // Another download has the account's turn: each song waits for it
    let turn = tokio::task::spawn_blocking(move || pm_sources::readahead::acquire(&account).unwrap())
        .await
        .unwrap();
    let mut songs = Vec::new();
    for n in 1..=9 {
        songs.push(ask(n));
        while s.streams.places_taken() < n {
            turn.touch();
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
    let wanted = ask(10);
    let first = tokio::time::timeout(Duration::from_secs(5), async {
        while !songs[0].is_finished() {
            turn.touch();
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        songs.remove(0).await.unwrap()
    })
    .await
    .expect("the oldest gives its place");
    assert_eq!(first.status(), StatusCode::BAD_GATEWAY);
    drop(turn);
    let r = wanted.await.unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    let body = r.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(&body[..], b"song 1222110");
    for song in songs {
        assert_eq!(song.await.unwrap().status(), StatusCode::OK);
    }
    assert_eq!(official.load(SeqCst), 0, "no preview in a song's place");
    // With every other place taken, the owner's song still plays
    drop(body);
    let _others = s.streams.full_but_for_the_owner().await;
    assert_eq!(ask(11).await.unwrap().status(), StatusCode::OK);
}

fn synthetic_flac_for_fast_clicks(frames: usize) -> Vec<u8> {
    fn crc8(data: &[u8]) -> u8 {
        let mut c = 0u8;
        for &b in data {
            c ^= b;
            for _ in 0..8 {
                c = if (c & 0x80) != 0 { (c << 1) ^ 0x07 } else { c << 1 };
            }
        }
        c
    }
    fn crc16(data: &[u8]) -> u16 {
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
    fn utf8_num(mut n: u64) -> Vec<u8> {
        if n < 0x80 {
            return vec![n as u8];
        }
        let mut out = Vec::new();
        while n > 0 {
            out.push(0x80 | (n as u8 & 0x3F));
            n >>= 6;
        }
        let len = out.len();
        let mask = ((1u8 << len) - 1) << (8 - len);
        if let Some(last) = out.last_mut() {
            let low = *last & 0x3F;
            if low >= (1u8 << (7 - len)) {
                out.push(mask);
            } else {
                *last = mask | low;
            }
        }
        out.reverse();
        out
    }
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
    let pcm: Vec<u8> = (0..block)
        .flat_map(|i| ((i * 200) as i16).to_be_bytes())
        .collect();
    for idx in 0..frames as u64 {
        let mut frame = Vec::with_capacity(12 + pcm.len());
        frame.extend_from_slice(&[0xFF, 0xF8, 0xC9, 0x08]);
        frame.extend_from_slice(&utf8_num(idx));
        frame.push(crc8(&frame));
        frame.push(0x02);
        frame.extend_from_slice(&pcm);
        let c16 = crc16(&frame);
        frame.extend_from_slice(&c16.to_be_bytes());
        out.extend_from_slice(&frame);
    }
    out
}

#[derive(Default)]
struct NodeFastMock {
    asked_v1: std::sync::Mutex<Vec<String>>,
    /// The asks left before their answer.
    left_v1: std::sync::Mutex<Vec<String>>,
    now_downloading: std::sync::atomic::AtomicUsize,
    peak_downloads: std::sync::atomic::AtomicUsize,
    finished_bytes: std::sync::Mutex<Vec<(String, usize)>>,
}

async fn start_slow_tidal(
    audio: Arc<Vec<u8>>,
    v1_delay_ms: u64,
    chunk_delay_ms: u64,
) -> (String, Arc<NodeFastMock>) {
    use base64::Engine;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    let mock = Arc::new(NodeFastMock::default());
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    let (m1, b1, m2) = (mock.clone(), base.clone(), mock.clone());
    struct Guard(String, Arc<AtomicUsize>, Arc<NodeFastMock>);
    impl Drop for Guard {
        fn drop(&mut self) {
            self.2.now_downloading.fetch_sub(1, SeqCst);
            self.2
                .finished_bytes
                .lock()
                .unwrap()
                .push((self.0.clone(), self.1.load(SeqCst)));
        }
    }
    struct Asked(Option<String>, Arc<NodeFastMock>);
    impl Drop for Asked {
        fn drop(&mut self) {
            if let Some(id) = self.0.take() {
                self.1.left_v1.lock().unwrap().push(id);
            }
        }
    }
    let app = Router::new()
        .route(
            "/v1/tracks/{id}/playbackinfopostpaywall",
            get(move |Path(id): Path<String>| {
                let (m, base) = (m1.clone(), b1.clone());
                async move {
                    m.asked_v1.lock().unwrap().push(id.clone());
                    let mut asked = Asked(Some(id.clone()), m.clone());
                    if v1_delay_ms > 0 {
                        tokio::time::sleep(std::time::Duration::from_millis(v1_delay_ms)).await;
                    }
                    asked.0 = None;
                    let manifest = base64::engine::general_purpose::STANDARD.encode(format!(
                        r#"{{"mimeType":"audio/flac","codecs":"flac","encryptionType":"NONE","urls":["{base}/file/{id}"]}}"#
                    ));
                    Json(serde_json::json!({"assetPresentation": "FULL", "audioQuality": "LOSSLESS", "manifestMimeType": "application/vnd.tidal.bts", "manifest": manifest}))
                }
            }),
        )
        .route(
            "/file/{id}",
            get(move |Path(id): Path<String>| {
                let (m, audio) = (m2.clone(), audio.clone());
                async move {
                    let n = m.now_downloading.fetch_add(1, SeqCst) + 1;
                    m.peak_downloads.fetch_max(n, SeqCst);
                    let len = audio.len();
                    let sent = Arc::new(AtomicUsize::new(0));
                    let guard = Guard(id, sent.clone(), m);
                    let body = futures_util::stream::unfold((audio, 0usize, guard, sent), move |(d, at, g, s)| async move {
                        if at >= d.len() {
                            return None;
                        }
                        if chunk_delay_ms > 0 {
                            tokio::time::sleep(std::time::Duration::from_millis(chunk_delay_ms)).await;
                        }
                        let to = (at + 25_000).min(d.len());
                        s.store(to, SeqCst);
                        Some((Ok::<_, std::io::Error>(d[at..to].to_vec()), (d, to, g, s)))
                    });
                    axum::response::Response::builder()
                        .header("content-type", "audio/flac")
                        .header("content-length", len.to_string())
                        .body(Body::from_stream(body))
                        .unwrap()
                }
            }),
        );
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    (base, mock)
}

#[tokio::test(flavor = "multi_thread")]
async fn fast_clicks_in_a_browser_replace_previous_downloads_and_keep_one_per_account() {
    use std::sync::atomic::Ordering::SeqCst;
    use std::time::Duration;
    let flac = Arc::new(synthetic_flac_for_fast_clicks(600));
    let full_len = flac.len();
    let (base, mock) = start_slow_tidal(flac, 350, 40).await;
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    point_tidal_at(&s, &base, false);
    tidal_unofficial::update(&s, &accounts::Who::Owner, |st| {
        st.enabled = true;
        st.session = Some(tidal_unofficial::Session {
            access_token: "AT".into(),
            expires_at: pm_library::db::now_unix() + 3600,
            user_id: Some("browser-fast-clicks-1223".into()),
            country: "CH".into(),
            ..Default::default()
        });
    });
    let nl = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let node_base = format!("http://{}", nl.local_addr().unwrap());
    let app = router(s);
    tokio::spawn(async move { axum::serve(nl, app).await.unwrap() });
    let client = reqwest::Client::new();

    // Case 1: fast clicks 1..=4 in one browser tab (100 ms apart) while 1 asks TIDAL (350 ms).
    let mut old_reqs = Vec::new();
    for seq in 1..=4u64 {
        let u = format!("{node_base}/v1/sources/tidal/stream/1223{seq}?pmp=tab1&pms={seq}");
        let fut = tokio::spawn({
            let client = client.clone();
            async move { client.get(&u).send().await }
        });
        if seq < 4 {
            old_reqs.push(fut);
            tokio::time::sleep(Duration::from_millis(100)).await;
        } else {
            let r = tokio::time::timeout(Duration::from_secs(10), fut)
                .await
                .expect("last clicked song responds promptly")
                .unwrap()
                .unwrap();
            assert_eq!(r.status(), StatusCode::OK);
            let body = r.bytes().await.unwrap();
            assert_eq!(body.len(), full_len);
        }
    }
    for old in old_reqs {
        let _ = old.await;
    }
    assert_eq!(mock.peak_downloads.load(SeqCst), 1);
    // Whatever began of the songs clicked past stopped short, and nothing of them still comes
    assert_eq!(mock.now_downloading.load(SeqCst), 0);
    for (id, bytes) in mock.finished_bytes.lock().unwrap().iter() {
        assert!(
            id == "12234" || *bytes < full_len / 2,
            "song {id} stopped short ({bytes} of {full_len})"
        );
    }
    // The song that came whole is kept: played again, or read from elsewhere, TIDAL isn't asked
    let asked = |id: &str| mock.asked_v1.lock().unwrap().iter().filter(|x| *x == id).count();
    assert_eq!(asked("12234"), 1);
    let again = client
        .get(format!(
            "{node_base}/v1/sources/tidal/stream/12234?pmp=tab1&pms=5"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(again.bytes().await.unwrap().len(), full_len);
    assert_eq!(asked("12234"), 1, "kept once it came whole");

    // Part B: while the account's turn is held briefly, songs clicked past while waiting must
    // never be asked from TIDAL once overtaken by the last click.
    mock.asked_v1.lock().unwrap().clear();
    let gate_name = pm_sources::readahead::account("tidal", "browser-fast-clicks-1223");
    let mut hold = Some(pm_sources::readahead::with_saving(true, || {
        pm_sources::readahead::acquire(&gate_name).unwrap()
    }));
    let mut skipped_reqs = Vec::new();
    for seq in 10..=13u64 {
        let u = format!("{node_base}/v1/sources/tidal/stream/1223{seq}?pmp=tab2&pms={seq}");
        let fut = tokio::spawn({
            let client = client.clone();
            async move { client.get(&u).send().await }
        });
        if seq < 13 {
            skipped_reqs.push(fut);
            tokio::time::sleep(Duration::from_millis(80)).await;
        } else {
            tokio::time::sleep(Duration::from_millis(100)).await;
            drop(hold.take());
            let r = tokio::time::timeout(Duration::from_secs(10), fut)
                .await
                .expect("last waiting browser song plays once turn frees")
                .unwrap()
                .unwrap();
            assert_eq!(r.status(), StatusCode::OK);
            assert_eq!(r.bytes().await.unwrap().len(), full_len);
        }
    }
    for req in skipped_reqs {
        let _ = req.await;
    }
    let asked_b = mock.asked_v1.lock().unwrap().clone();
    assert!(
        !asked_b.contains(&"122311".to_string()) && !asked_b.contains(&"122312".to_string()),
        "browser fast clicks while waiting must never ask TIDAL for superseded songs: {asked_b:?}"
    );
    assert!(asked_b.contains(&"122313".to_string()), "{asked_b:?}");

    // Case 2: while 21 streams live via x-pm-player, 22 is clicked by hand.
    let mut r21 = client
        .get(format!("{node_base}/v1/sources/tidal/stream/122321"))
        .header("x-pm-player", "app1")
        .header("x-pm-seq", "1")
        .send()
        .await
        .unwrap();
    assert_eq!(r21.status(), StatusCode::OK);
    // Read one chunk (21 is still downloading on TIDAL).
    let _ = r21.chunk().await.unwrap();
    let t0 = std::time::Instant::now();
    let r22 = tokio::time::timeout(
        Duration::from_secs(10),
        client
            .get(format!("{node_base}/v1/sources/tidal/stream/122322"))
            .header("x-pm-player", "app1")
            .header("x-pm-seq", "2")
            .send(),
    )
    .await
    .expect("new choice does not wait for previous full download")
    .unwrap();
    assert_eq!(r22.status(), StatusCode::OK);
    assert!(t0.elapsed() < Duration::from_secs(5), "took {:?}", t0.elapsed());
    drop(r21);
    let b22 = r22.bytes().await.unwrap();
    assert_eq!(b22.len(), full_len);
    let b21 = mock
        .finished_bytes
        .lock()
        .unwrap()
        .iter()
        .find(|(id, _)| id == "122321")
        .map(|(_, b)| *b)
        .expect("song 21's download ended");
    assert!(
        b21 < full_len,
        "playing song 21 stopped early when replaced by 22 ({b21} of {full_len})"
    );
    assert_eq!(mock.peak_downloads.load(SeqCst), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn fast_clicks_on_a_node_zone_cancel_past_opens_and_keep_one_download_per_account() {
    use std::sync::atomic::Ordering::SeqCst;
    use std::time::Duration;
    let flac = Arc::new(synthetic_flac_for_fast_clicks(500));
    let full_len = flac.len();
    let (base, mock) = start_slow_tidal(flac, 350, 40).await;
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    point_tidal_at(&s, &base, false);
    tidal_unofficial::update(&s, &accounts::Who::Owner, |st| {
        st.enabled = true;
        st.session = Some(tidal_unofficial::Session {
            access_token: "AT".into(),
            expires_at: pm_library::db::now_unix() + 3600,
            user_id: Some("zone-fast-clicks-1223".into()),
            country: "CH".into(),
            ..Default::default()
        });
    });
    let zone = s
        .zones
        .create("rt-zone", Arc::new(pm_zones::outputs::NullOutput::realtime()));

    for n in 1..=4u32 {
        let q = pm_zones::QueueItem::new(format!("tidal:track:12233{n}"));
        zone.stop();
        zone.clear();
        zone.enqueue(vec![q], pm_zones::Insert::End);
        zone.play_index(0);
        if n == 1 {
            // (its question is at TIDAL, which takes 350 ms, before the next click)
            let since = std::time::Instant::now();
            while !mock.asked_v1.lock().unwrap().iter().any(|id| id == "122331") {
                assert!(since.elapsed() < Duration::from_secs(10), "song 31 was asked for");
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        } else if n < 4 {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let st = zone.state();
            if st.transport == pm_zones::Transport::Playing
                && st
                    .now_playing
                    .as_ref()
                    .is_some_and(|np| np.item.uri == "tidal:track:122334")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .unwrap_or_else(|_| {
        panic!(
            "track 4 started playing on zone; state={:?}; asked={:?}; finished={:?}",
            zone.state(),
            mock.asked_v1.lock().unwrap(),
            mock.finished_bytes.lock().unwrap()
        )
    });

    assert_eq!(
        mock.peak_downloads.load(SeqCst),
        1,
        "zone never had two downloads at once on one account"
    );
    // Song 31 was let go while TIDAL still had its question (350 ms): it left before the answer
    let left = mock.left_v1.lock().unwrap().clone();
    assert!(left.contains(&"122331".to_string()), "{left:?}");
    for (id, bytes) in mock.finished_bytes.lock().unwrap().iter() {
        assert!(
            *bytes < full_len / 2,
            "song {id} stopped short ({bytes} of {full_len})"
        );
    }

    // While track 34 is still playing & downloading, switch zone to track 35: track 35 must
    // end 34's download and start promptly rather than waiting for 34 to finish downloading.
    let switch_t0 = std::time::Instant::now();
    let q35 = pm_zones::QueueItem::new("tidal:track:122335");
    zone.stop();
    zone.clear();
    zone.enqueue(vec![q35], pm_zones::Insert::End);
    zone.play_index(0);
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let st = zone.state();
            if st.transport == pm_zones::Transport::Playing
                && st
                    .now_playing
                    .as_ref()
                    .is_some_and(|np| np.item.uri == "tidal:track:122335")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .expect("track 35 started playing promptly while track 34 was downloading");
    assert!(
        switch_t0.elapsed() < Duration::from_secs(4),
        "zone switch waited {:?}",
        switch_t0.elapsed()
    );
    assert_eq!(mock.peak_downloads.load(SeqCst), 1);
    let b34 = mock
        .finished_bytes
        .lock()
        .unwrap()
        .iter()
        .find(|(id, _)| id == "122334")
        .map(|(_, b)| *b)
        .unwrap_or(full_len);
    assert!(
        b34 < full_len / 2,
        "track 34 ended early when replaced by 35 ({b34} of {full_len})"
    );

    // Superseded zone opens while account turn is held must never ask TIDAL.
    zone.stop();
    mock.asked_v1.lock().unwrap().clear();
    let gate_name = pm_sources::readahead::account("tidal", "zone-fast-clicks-1223");
    let hold =
        pm_sources::readahead::with_saving(true, || pm_sources::readahead::acquire(&gate_name).unwrap());
    for n in 6..=8u32 {
        let q = pm_zones::QueueItem::new(format!("tidal:track:12233{n}"));
        zone.stop();
        zone.clear();
        zone.enqueue(vec![q], pm_zones::Insert::End);
        zone.play_index(0);
        tokio::time::sleep(Duration::from_millis(80)).await;
    }
    tokio::time::sleep(Duration::from_millis(120)).await;
    drop(hold);
    tokio::time::timeout(Duration::from_secs(6), async {
        loop {
            let st = zone.state();
            if st.transport == pm_zones::Transport::Playing
                && st
                    .now_playing
                    .as_ref()
                    .is_some_and(|np| np.item.uri == "tidal:track:122338")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .expect("last waiting zone track played");
    let asked = mock.asked_v1.lock().unwrap().clone();
    assert!(
        !asked.contains(&"122336".to_string()) && !asked.contains(&"122337".to_string()),
        "superseded zone opens while waiting never asked TIDAL: {asked:?}"
    );
    assert!(asked.contains(&"122338".to_string()), "{asked:?}");
    zone.stop();
}

/// A TIDAL that sends its songs in segments (DASH): the initialization segment `0`, then `1` to `4`.
#[derive(Default)]
struct SegmentedMock {
    /// Segments 2 to 4 wait for this.
    go: std::sync::atomic::AtomicBool,
    /// How it answers an ask for a segment's size: `ok`; `refused`; `head` (only a HEAD says it);
    /// `none` (without one); `wrong` (the last one's is 10 too few); `huge` (100 MB each); `held` (it doesn't).
    sizes: std::sync::Mutex<&'static str>,
    /// The size asks, and the segments sent.
    size_asks: std::sync::Mutex<Vec<String>>,
    sent: std::sync::Mutex<Vec<usize>>,
}

impl SegmentedMock {
    async fn segment(
        self: Arc<Self>,
        parts: Arc<Vec<Vec<u8>>>,
        k: usize,
        method: axum::http::Method,
        headers: axum::http::HeaderMap,
    ) -> axum::response::Response {
        use std::sync::atomic::Ordering::SeqCst;
        let (len, head) = (parts[k].len(), method == axum::http::Method::HEAD);
        let answer = |status: u16, name: &str, value: String, body: Vec<u8>| {
            axum::response::Response::builder()
                .status(status)
                .header(name, value)
                .body(Body::from(body))
                .unwrap()
        };
        if head || headers.contains_key("range") {
            let how = *self.sizes.lock().unwrap();
            self.size_asks.lock().unwrap().push(format!("{method} {k}"));
            let len = if how == "wrong" && k + 1 == parts.len() {
                len - 10
            } else {
                len
            };
            return match how {
                "held" => std::future::pending().await,
                "ok" | "wrong" if !head => answer(
                    206,
                    "content-range",
                    format!("bytes 0-0/{len}"),
                    vec![parts[k][0]],
                ),
                "head" if head => answer(200, "content-length", len.to_string(), Vec::new()),
                "none" if !head => answer(206, "content-range", "bytes 0-0/*".into(), vec![parts[k][0]]),
                "huge" if !head => answer(
                    206,
                    "content-range",
                    "bytes 0-0/99999999".into(),
                    vec![parts[k][0]],
                ),
                _ => answer(403, "x-why", "no".into(), Vec::new()),
            };
        }
        while k >= 2 && !self.go.load(SeqCst) {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        self.sent.lock().unwrap().push(k);
        answer(200, "x-segment", k.to_string(), parts[k].clone())
    }
}

/// A node signed in to such a TIDAL as `account`: the node, its address, and the whole song.
async fn segmented_tidal(
    dir: &std::path::Path,
    account: &str,
) -> (Arc<NodeState>, String, Arc<SegmentedMock>, Vec<u8>) {
    use super::segmented_streams::{init_segment, media_segment};
    use base64::Engine;
    let mock = Arc::new(SegmentedMock::default());
    *mock.sizes.lock().unwrap() = "ok";
    let parts: Vec<Vec<u8>> = std::iter::once(init_segment())
        .chain((0..4).map(media_segment))
        .collect();
    let (song, parts) = (parts.concat(), Arc::new(parts));
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    let mpd = format!(
        r#"<MPD><Period><AdaptationSet mimeType="audio/mp4"><Representation codecs="flac" audioSamplingRate="8000"><SegmentTemplate timescale="8000" initialization="{base}/seg/0" media="{base}/seg/$Number$" startNumber="1"><SegmentTimeline><S d="8000" r="3"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>"#
    );
    let info = serde_json::json!({"assetPresentation": "FULL", "audioQuality": "LOSSLESS", "manifestMimeType": "application/dash+xml", "manifest": base64::engine::general_purpose::STANDARD.encode(mpd)});
    let m2 = mock.clone();
    let app = Router::new()
        .route(
            "/v1/tracks/{id}/playbackinfopostpaywall",
            get(move || async move { Json(info) }),
        )
        .route(
            "/seg/{k}",
            get(
                move |Path(k): Path<usize>, method: axum::http::Method, headers: axum::http::HeaderMap| {
                    m2.segment(parts, k, method, headers)
                },
            ),
        );
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    let s = state(dir, None).await;
    point_tidal_at(&s, &base, false);
    tidal_unofficial::update(&s, &accounts::Who::Owner, |st| {
        st.enabled = true;
        st.session = Some(tidal_unofficial::Session {
            access_token: "AT".into(),
            expires_at: pm_library::db::now_unix() + 3600,
            user_id: Some(account.into()),
            country: "CH".into(),
            ..Default::default()
        });
    });
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let node = format!("http://{}/v1/sources/tidal/stream", l.local_addr().unwrap());
    let app = router(s.clone());
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    (s, node, mock, song)
}

/// `GET` of `url` for `range`, as a browser does (a real connection: what a body that breaks off
/// looks like to it).
async fn ranged(url: &str, range: &str) -> reqwest::Response {
    let r = reqwest::Client::new().get(url).header("range", range).send();
    tokio::time::timeout(std::time::Duration::from_secs(20), r)
        .await
        .expect("answered")
        .unwrap()
}

/// Safari's first request for a TIDAL song in segments (`bytes=0-1`) is answered while the later
/// ones still come: the length is the segments' sizes together. A part of the song, and the rest
/// of it, are the right bytes.
#[tokio::test(flavor = "multi_thread")]
async fn safari_starts_a_segmented_tidal_song_before_it_is_whole() {
    use std::sync::atomic::Ordering::SeqCst;
    for (how, id) in [("ok", "122401"), ("head", "122402")] {
        let dir = tempfile::tempdir().unwrap();
        let (_s, node, mock, song) = segmented_tidal(dir.path(), &format!("safari-{how}-1224")).await;
        *mock.sizes.lock().unwrap() = how;
        let (url, n) = (format!("{node}/{id}"), song.len());
        let r = ranged(&url, "bytes=0-1").await;
        assert_eq!(r.status().as_u16(), 206);
        assert_eq!(r.headers()["content-range"], format!("bytes 0-1/{n}"));
        assert_eq!(r.headers()["cache-control"], "private, no-store", "as it comes");
        assert_eq!(&r.bytes().await.unwrap()[..], &song[..2]);
        assert!(
            !mock.sent.lock().unwrap().contains(&2),
            "answered with segment 2 still held"
        );
        let r = ranged(&url, "bytes=100-299").await;
        assert_eq!(r.headers()["content-range"], format!("bytes 100-299/{n}"));
        assert_eq!(&r.bytes().await.unwrap()[..], &song[100..300]);
        // The rest, as Safari asks for it, begins now and ends with the song
        let r = ranged(&url, &format!("bytes=2-{}", n - 1)).await;
        assert_eq!(r.status().as_u16(), 206);
        assert_eq!(r.headers()["content-length"], (n - 2).to_string());
        assert!(!mock.sent.lock().unwrap().contains(&2));
        mock.go.store(true, SeqCst);
        assert!(
            r.bytes().await.unwrap()[..] == song[2..],
            "{how}: the song's own bytes"
        );
        let mut asks = mock.size_asks.lock().unwrap().clone();
        asks.sort();
        let each = |m: &str| (0..5).map(|k| format!("{m} {k}")).collect::<Vec<_>>();
        let want = match how {
            "ok" => each("GET"),
            _ => [vec!["GET 0".to_string()], each("HEAD")].concat(),
        };
        assert_eq!(asks, want, "{how}: each size asked once");
        // Kept: again from what is there, with the same length
        let r = ranged(&url, "bytes=0-1").await;
        assert_eq!(r.headers()["content-range"], format!("bytes 0-1/{n}"));
        assert_eq!(mock.sent.lock().unwrap().len(), 5);
    }
}

/// Sizes TIDAL refuses, doesn't know, doesn't answer, or that are more than the node holds: Safari's
/// first request waits for the whole song, as before, and then has the right length (asks still
/// open then are let go).
#[tokio::test(flavor = "multi_thread")]
async fn a_segmented_tidal_song_without_sizes_is_answered_whole() {
    use std::sync::atomic::Ordering::SeqCst;
    for (how, id) in [
        ("refused", "122411"),
        ("none", "122412"),
        ("held", "122413"),
        ("huge", "122414"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let (_s, node, mock, song) = segmented_tidal(dir.path(), &format!("no-size-{how}-1224")).await;
        *mock.sizes.lock().unwrap() = how;
        let url = format!("{node}/{id}");
        let asked = tokio::spawn(async move { ranged(&url, "bytes=0-1").await });
        let since = std::time::Instant::now();
        while mock.size_asks.lock().unwrap().is_empty() || !mock.sent.lock().unwrap().contains(&1) {
            assert!(
                since.elapsed() < std::time::Duration::from_secs(20),
                "{how}: asked"
            );
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        // (past the start buffer's wait, 2 s, so the first bytes are there to answer with)
        tokio::time::sleep(std::time::Duration::from_millis(2600)).await;
        assert!(!asked.is_finished(), "{how}: no length, no answer yet");
        mock.go.store(true, SeqCst);
        let r = asked.await.unwrap();
        assert_eq!(r.status().as_u16(), 206);
        assert_eq!(r.headers()["content-range"], format!("bytes 0-1/{}", song.len()));
        assert_eq!(
            r.headers()["cache-control"],
            "private, max-age=600",
            "{how}: whole"
        );
        assert_eq!(&r.bytes().await.unwrap()[..], &song[..2]);
    }
}

/// One size TIDAL said is wrong: the answer that said the length breaks off, and the next request
/// waits for the whole song and gets it.
#[tokio::test(flavor = "multi_thread")]
async fn a_segmented_tidal_song_with_a_wrong_size_breaks_off_then_plays_whole() {
    use std::sync::atomic::Ordering::SeqCst;
    let dir = tempfile::tempdir().unwrap();
    let (_s, node, mock, song) = segmented_tidal(dir.path(), "wrong-size-1224").await;
    *mock.sizes.lock().unwrap() = "wrong";
    let url = format!("{node}/122421");
    let r = ranged(&url, "bytes=0-1").await;
    let said = song.len() - 10;
    assert_eq!(r.headers()["content-range"], format!("bytes 0-1/{said}"));
    let r = ranged(&url, "bytes=0-").await;
    assert_eq!(r.headers()["content-length"], said.to_string());
    mock.go.store(true, SeqCst);
    assert!(r.bytes().await.is_err(), "not a complete song");
    let asks = mock.size_asks.lock().unwrap().len();
    let r = ranged(&url, "bytes=0-1").await;
    assert_eq!(r.headers()["content-range"], format!("bytes 0-1/{}", song.len()));
    assert_eq!(
        mock.size_asks.lock().unwrap().len(),
        asks,
        "its sizes aren't asked again"
    );
    let r = ranged(&url, "bytes=0-").await;
    assert!(r.bytes().await.unwrap()[..] == song[..]);
}

/// Nobody but a player that needs the length has the sizes asked: not a zone, nor a browser that
/// plays from the start.
#[tokio::test(flavor = "multi_thread")]
async fn a_zone_and_a_play_from_the_start_ask_tidal_for_no_sizes() {
    use std::sync::atomic::Ordering::SeqCst;
    let dir = tempfile::tempdir().unwrap();
    let (s, node, mock, song) = segmented_tidal(dir.path(), "no-asks-1224").await;
    // With segment `n` of all the plays sent and the next one held, there is time to ask for sizes
    let held_after = async |n: usize| {
        let since = std::time::Instant::now();
        while mock.sent.lock().unwrap().len() < n {
            assert!(since.elapsed() < std::time::Duration::from_secs(20), "{n} sent");
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        assert_eq!(mock.sent.lock().unwrap().len(), n, "the next one is held");
        let asks = mock.size_asks.lock().unwrap().clone();
        assert!(asks.is_empty(), "{asks:?}");
        mock.go.store(true, SeqCst);
    };
    let zone = s
        .zones
        .create("seg-zone", Arc::new(pm_zones::outputs::NullOutput::realtime()));
    zone.enqueue(
        vec![pm_zones::QueueItem::new("tidal:track:122431".to_string())],
        pm_zones::Insert::End,
    );
    zone.play_index(0);
    held_after(2).await;
    let since = std::time::Instant::now();
    while mock.sent.lock().unwrap().len() < 5 || zone.state().transport != pm_zones::Transport::Playing {
        assert!(
            since.elapsed() < std::time::Duration::from_secs(20),
            "the zone plays it: {:?}, {:?}",
            zone.state(),
            mock.sent.lock().unwrap()
        );
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    zone.stop();
    for range in [None, Some("bytes=0-")] {
        let mut ask = reqwest::Client::new().get(format!(
            "{node}/{}",
            if range.is_some() { "122432" } else { "122433" }
        ));
        if let Some(r) = range {
            ask = ask.header("range", r);
        }
        let n = mock.sent.lock().unwrap().len();
        mock.go.store(false, SeqCst);
        let (r, ()) = tokio::join!(ask.send(), held_after(n + 2));
        let r = r.unwrap();
        assert!(r.status().is_success());
        assert!(r.bytes().await.unwrap()[..] == song[..]);
    }
    assert_eq!(mock.sent.lock().unwrap().len(), 15);
    let asks = mock.size_asks.lock().unwrap().clone();
    assert!(asks.is_empty(), "{asks:?}");
}

/// A TIDAL song's page names its album with the song's own cover: TIDAL's answer about the song has the
/// album's name and link only, and the row showed the title's letters instead.
#[tokio::test]
async fn a_tidal_songs_album_has_the_songs_cover() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let cover = "https://resources.tidal.com/images/a/640x640.jpg";
    let mock = Router::new()
        .route(
            "/v1/oauth2/token",
            post(|| async { Json(serde_json::json!({"access_token": "app", "expires_in": 14400})) }),
        )
        .route(
            "/tracks/{id}",
            get(move |Path(id): Path<String>, axum::extract::RawQuery(q): axum::extract::RawQuery| {
                let q = q.unwrap_or_default();
                async move {
                    let mut included = vec![
                        serde_json::json!({"id": "77", "type": "albums", "attributes": {"title": "Night Drive", "releaseDate": "2022-04-01"}, "relationships": {"coverArt": {"data": [{"id": "art", "type": "artworks"}]}}}),
                    ];
                    // (the cover comes only when it is asked for with the album)
                    if q.contains("coverArt") {
                        included.push(serde_json::json!({"id": "art", "type": "artworks", "attributes": {"files": [{"href": cover, "meta": {"width": 640, "height": 640}}]}}));
                    }
                    Json(serde_json::json!({
                        "data": {"id": id, "type": "tracks", "attributes": {"title": "Neon", "duration": "PT3M"}, "relationships": {"albums": {"data": [{"id": "77", "type": "albums"}]}}},
                        "included": included
                    }))
                }
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    {
        let mut ep = s.tidal.write().unwrap();
        ep.api_base = base.clone();
        ep.auth_base = base;
        ep.creds = tidal::TidalCredentials {
            client_id: "cid".into(),
            client_secret: "sec".into(),
            scopes: String::new(),
        };
    }
    let user = r#"{"access_token": "u", "expires_at": 4000000000, "country": "DE"}"#;
    s.library.lock().unwrap().set_setting("tidal.user", user).unwrap();
    let (st, pg) = call(&router(s), "GET", "/v1/item/song/tidal-224104660", None).await;
    assert_eq!(st, StatusCode::OK, "{pg}");
    assert_eq!(pg["image"], cover, "{pg}");
    assert_eq!(pg["albums"][0]["title"], "Night Drive", "{pg}");
    assert_eq!(pg["albums"][0]["image"], cover, "{pg}");
}

/// Two people signed in with the same TIDAL account still download one song at a time across the
/// process (`pm_sources::readahead`), while keeping their proxy stream caches separated by person.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn two_people_sharing_tidal_account_keep_one_download_at_a_time() {
    use base64::Engine;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    let flac = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-audio/tests/fixtures/60_mono_audio.flac"
    ))
    .unwrap();
    let active = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let asked_v1 = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let b64 = |v: &str| base64::engine::general_purpose::STANDARD.encode(v);
    let b1 = base.clone();
    let (a1, p1, q1, q1b, f1) = (
        active.clone(),
        peak.clone(),
        asked_v1.clone(),
        asked_v1.clone(),
        flac.clone(),
    );
    let mock = Router::new()
        .route(
            "/v1/sessions",
            get(|| async {
                Json(serde_json::json!({"userId": 42, "countryCode": "CH", "sessionId": "sid"}))
            }),
        )
        .route(
            "/v1/tracks/{id}/playbackinfopostpaywall",
            get(move |Path(id): Path<String>| {
                let (b1, q1b, b64) = (b1.clone(), q1b.clone(), b64);
                async move {
                    q1b.lock().unwrap().push(format!("info:{id}"));
                    let m = serde_json::json!({
                        "mimeType": "audio/flac", "codecs": "flac", "encryptionType": "NONE",
                        "urls": [format!("{b1}/file/{id}")]
                    });
                    Json(serde_json::json!({
                        "assetPresentation": "FULL",
                        "audioQuality": "LOSSLESS",
                        "manifestMimeType": "application/vnd.tidal.bts",
                        "manifest": b64(&m.to_string())
                    }))
                }
            }),
        )
        .route(
            "/file/{id}",
            get(move |Path(id): Path<String>| {
                let (a1, p1, q1, f1) = (a1.clone(), p1.clone(), q1.clone(), f1.clone());
                async move {
                    let n = a1.fetch_add(1, SeqCst) + 1;
                    p1.fetch_max(n, SeqCst);
                    q1.lock().unwrap().push(format!("file:{id}"));
                    let body = futures_util::stream::unfold(0usize, move |step| {
                        let (a1, q1, id, f1) = (a1.clone(), q1.clone(), id.clone(), f1.clone());
                        async move {
                            if step == 4 {
                                a1.fetch_sub(1, SeqCst);
                                q1.lock().unwrap().push(format!("done:{id}"));
                                return None;
                            }
                            tokio::time::sleep(std::time::Duration::from_millis(60)).await;
                            let chunk = if step == 0 { f1 } else { vec![0u8; 4096] };
                            Some((Ok::<_, std::io::Error>(chunk), step + 1))
                        }
                    });
                    axum::body::Body::from_stream(body)
                }
            }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let (s, anna, _ben) = two_people_node(dir.path(), &base).await;
    point_tidal_at(&s, &base, false);
    let app = router(s.clone());
    let anna_tok = accounts::mint(&s, anna).unwrap();
    let tok42 = {
        let b = |v: &str| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(v);
        format!(
            "{}.{}.{}",
            b(r#"{"alg":"RS256"}"#),
            b(r#"{"uid":42,"cc":"CH","exp":4000000000}"#),
            b("s")
        )
    };
    // Both owner and Anna sign in with the SAME TIDAL account ("42")
    let (st, r, _) = send_as(
        &app,
        "POST",
        "/v1/sources/tidal/signin/import",
        Some("s3cret"),
        &[],
        Some(serde_json::json!({"text": tok42})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    let (st, r, _) = send_as(
        &app,
        "POST",
        "/v1/sources/tidal/signin/import",
        Some(&anna_tok),
        &[],
        Some(serde_json::json!({"text": tok42})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");

    let (r1, r2) = tokio::join!(
        send_as(
            &app,
            "GET",
            "/v1/sources/tidal/stream/101",
            Some("s3cret"),
            &[],
            None
        ),
        send_as(
            &app,
            "GET",
            "/v1/sources/tidal/stream/102",
            Some(&anna_tok),
            &[("x-pm-ahead", "1")],
            None
        ),
    );
    assert_eq!(r1.0, StatusCode::OK, "owner stream");
    assert_eq!(r2.0, StatusCode::OK, "anna stream");
    assert_eq!(
        peak.load(SeqCst),
        1,
        "two people on the same TIDAL account never download simultaneously: {:?}",
        asked_v1.lock().unwrap()
    );
}

/// Caching `GET /v1/sources/tidal/collection` stays per-person and is cleared on sign-out / account switch.
#[tokio::test]
async fn tidal_collection_cache_is_isolated_per_account_and_cleared_on_sign_out() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let col = |uid: &str| {
        serde_json::json!({
            "data": [{"id": uid, "type": "tracks"}],
            "included": [
                {"id": uid, "type": "tracks", "attributes": {"title": format!("Song {uid}"), "duration": "PT3M"}}
            ]
        })
    };
    let tracks_doc = |uid: &str| {
        serde_json::json!({
            "data": [
                {"id": uid, "type": "tracks", "attributes": {"title": format!("Song {uid}"), "duration": "PT3M"}}
            ],
            "included": []
        })
    };
    let mock = Router::new()
        .route(
            "/userCollectionTracks/me/relationships/items",
            get(move |headers: axum::http::HeaderMap| async move {
                let auth = headers
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("");
                if auth.contains("tok-a") {
                    Json(col("101"))
                } else {
                    Json(col("202"))
                }
            }),
        )
        .route(
            "/tracks",
            get(move |headers: axum::http::HeaderMap| async move {
                let auth = headers
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("");
                if auth.contains("tok-a") {
                    Json(tracks_doc("101"))
                } else {
                    Json(tracks_doc("202"))
                }
            }),
        )
        .route(
            "/userCollectionAlbums/me/relationships/items",
            get(|| async { Json(serde_json::json!({"data": [], "included": []})) }),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    {
        let mut ep = s.tidal.write().unwrap();
        ep.api_base = base.clone();
        ep.auth_base = base;
    }
    let app = router(s.clone());
    let set_user = |tok: &str, uid: &str| {
        s.library
            .lock()
            .unwrap()
            .set_setting(
                "tidal.user",
                &serde_json::json!({"access_token": tok, "expires_at": 4_000_000_000i64, "user_id": uid})
                    .to_string(),
            )
            .unwrap();
    };
    set_user("tok-a", "1");
    let (st, c1) = call(&app, "GET", "/v1/sources/tidal/collection", None).await;
    assert_eq!(st, StatusCode::OK, "{c1}");
    assert_eq!(c1["tracks"][0]["title"], "Song 101", "{c1}");

    // Sign out and sign in with another TIDAL account: must NOT serve stale Song 101
    let (st, _) = call(&app, "DELETE", "/v1/sources/tidal/session", None).await;
    assert_eq!(st, StatusCode::OK);
    set_user("tok-b", "2");
    let (st, c2) = call(&app, "GET", "/v1/sources/tidal/collection", None).await;
    assert_eq!(st, StatusCode::OK, "{c2}");
    assert_eq!(c2["tracks"][0]["title"], "Song 202", "{c2}");
}

/// When TIDAL refuses playback because the account is playing elsewhere, neither zones nor the
/// browser stream endpoint retry or fall back to official 30s previews, and full tracks stay on.
#[tokio::test]
async fn tidal_playing_on_another_device_never_falls_back_to_preview_or_disables_mode() {
    let preview_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let p2 = preview_hits.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let b2 = base.clone();
    let mock = Router::new()
        .route(
            "/v1/tracks/{id}/playbackinfopostpaywall",
            get(|| async {
                (
                    StatusCode::FORBIDDEN,
                    Json(serde_json::json!({
                        "status": 403,
                        "subStatus": 4010,
                        "userMessage": "Playback was paused because you are currently on another device."
                    })),
                )
            }),
        )
        .route(
            "/trackManifests/{id}",
            get(move |axum::extract::Path(id): axum::extract::Path<String>| {
                let (p2, b2) = (p2.clone(), b2.clone());
                async move {
                    p2.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let m3u8 = if id == "998" { "p-elsewhere.m3u8" } else { "p.m3u8" };
                    Json(serde_json::json!({"data": {"attributes": {"uri": format!("{b2}/{m3u8}"), "trackPresentation": "PREVIEW", "formats": ["AACLC"]}}}))
                }
            }),
        )
        .route(
            "/p-elsewhere.m3u8",
            get(|| async {
                (
                    StatusCode::FORBIDDEN,
                    "Playback was paused because you are currently on another device.",
                )
            }),
        )
        .route(
            "/p.m3u8",
            get({
                let b3 = base.clone();
                move || {
                    let b3 = b3.clone();
                    async move { format!("#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n{b3}/p.ts\n#EXT-X-ENDLIST\n") }
                }
            }),
        )
        .route("/p.ts", get(|| async { vec![0u8; 64] }));
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    point_tidal_at(&s, &base, false);
    {
        let mut ep = s.tidal.write().unwrap();
        ep.api_base = base.clone();
        ep.creds = tidal::TidalCredentials {
            client_id: "cid".into(),
            client_secret: "sec".into(),
            scopes: String::new(),
        };
    }
    s.library
        .lock()
        .unwrap()
        .set_setting(
            "tidal.user",
            &serde_json::json!({"access_token": "official", "expires_at": 4_000_000_000i64, "user_id": "42"})
                .to_string(),
        )
        .unwrap();
    tidal_unofficial::update(&s, &accounts::Who::Owner, |st| {
        st.enabled = true;
        st.session = Some(tidal_unofficial::Session {
            access_token: "full".into(),
            expires_at: 4_000_000_000,
            user_id: Some("42".into()),
            country: "CH".into(),
            ..Default::default()
        });
    });
    let app = router(s.clone());
    // 1. Browser / app stream proxy: returns 409 with plain words, zero fallback hits to official preview
    let (st, r) = call(&app, "GET", "/v1/sources/tidal/stream/999", None).await;
    assert_eq!(st, StatusCode::CONFLICT, "{r}");
    assert_eq!(r["error"], "TIDAL is playing on another device with this account");
    assert_eq!(preview_hits.load(std::sync::atomic::Ordering::SeqCst), 0);

    // 2. Zone source open: returns SourceError::Stopped with plain words, zero fallback hits, mode stays enabled
    let s2 = s.clone();
    let err = tokio::task::spawn_blocking(move || {
        crate::tidal::open_track_blocking(&s2.library, &s2.tidal, "999", &accounts::Who::Owner)
            .err()
            .unwrap()
    })
    .await
    .unwrap();
    assert!(
        matches!(
            &err,
            pm_zones::SourceError::Stopped { reason, .. }
                if reason == "TIDAL is playing on another device with this account"
        ),
        "expected SourceError::Stopped, got {err:?}"
    );
    assert_eq!(preview_hits.load(std::sync::atomic::Ordering::SeqCst), 0);
    let (_, uno) = call(&app, "GET", "/v1/sources/tidal/unofficial", None).await;
    assert_eq!(uno["enabled"], true, "full tracks stays enabled: {uno}");
    assert_eq!(uno["signed_in"], true, "stays signed in: {uno}");

    // 3. Official HLS playlist refusal (`currently on another device`): 409 / SourceError::Stopped too
    tidal_unofficial::update(&s, &accounts::Who::Owner, |st| st.enabled = false);
    let (st, r) = call(&app, "GET", "/v1/sources/tidal/stream/998", None).await;
    assert_eq!(st, StatusCode::CONFLICT, "{r}");
    assert_eq!(r["error"], "TIDAL is playing on another device with this account");
    let s3 = s.clone();
    let err = tokio::task::spawn_blocking(move || {
        crate::tidal::open_track_blocking(&s3.library, &s3.tidal, "998", &accounts::Who::Owner)
            .err()
            .unwrap()
    })
    .await
    .unwrap();
    assert!(
        matches!(
            &err,
            pm_zones::SourceError::Stopped { reason, .. }
                if reason == "TIDAL is playing on another device with this account"
        ),
        "expected SourceError::Stopped on official HLS, got {err:?}"
    );
}

/// An ahead-of-time (`x-pm-ahead: 1`) 409 refusal must not populate or read the short-lived
/// refusal cache, so a fresh non-ahead open seconds later still reaches TIDAL.
#[tokio::test]
async fn ahead_409_does_not_block_fresh_playback_ask_on_tidal() {
    use base64::Engine;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
    let flac = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-audio/tests/fixtures/60_mono_audio.flac"
    ))
    .unwrap();
    let busy = Arc::new(AtomicBool::new(true));
    let hits = Arc::new(AtomicUsize::new(0));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let bts = base64::engine::general_purpose::STANDARD.encode(format!(
        r#"{{"mimeType":"audio/flac","codecs":"flac","encryptionType":"NONE","urls":["{base}/file.flac"]}}"#
    ));
    let (busy_c, hits_c) = (busy.clone(), hits.clone());
    let mock = Router::new()
        .route(
            "/v1/tracks/{id}/playbackinfopostpaywall",
            get(move || {
                let (busy, hits, bts) = (busy_c.clone(), hits_c.clone(), bts.clone());
                async move {
                    hits.fetch_add(1, SeqCst);
                    if busy.load(SeqCst) {
                        (
                            StatusCode::FORBIDDEN,
                            Json(serde_json::json!({"subStatus": 4012, "userMessage": "Concurrent playback limit reached on another device"})),
                        )
                    } else {
                        (
                            StatusCode::OK,
                            Json(serde_json::json!({
                                "trackId": 1,
                                "assetPresentation": "FULL",
                                "audioMode": "STEREO",
                                "audioQuality": "LOSSLESS",
                                "manifestMimeType": "application/vnd.tidal.bts",
                                "manifest": bts
                            })),
                        )
                    }
                }
            }),
        )
        .route("/file.flac", get(move || { let f = flac.clone(); async move { f } }));
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    point_tidal_at(&s, &base, false);
    tidal_unofficial::update(&s, &accounts::Who::Owner, |st| {
        st.enabled = true;
        st.session = Some(tidal_unofficial::Session {
            access_token: "full".into(),
            expires_at: 4_000_000_000,
            user_id: Some("42".into()),
            country: "CH".into(),
            ..Default::default()
        });
    });
    let app = router(s.clone());
    let (st, r, _) = send_as(
        &app,
        "GET",
        "/v1/sources/tidal/stream/997",
        None,
        &[
            ("x-pm-ahead", "1"),
            ("x-pm-player", "app-tidal"),
            ("x-pm-seq", "42"),
        ],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "{r}");
    assert_eq!(hits.load(SeqCst), 1);

    // Other device stopped; fresh open (without x-pm-ahead) with same player/seq must ask TIDAL again.
    busy.store(false, SeqCst);
    let (st, _, _) = send_as(
        &app,
        "GET",
        "/v1/sources/tidal/stream/997",
        None,
        &[("x-pm-player", "app-tidal"), ("x-pm-seq", "42")],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hits.load(SeqCst),
        2,
        "fresh open must reach TIDAL instead of hitting cached ahead 409"
    );
}

/// Same as `ahead_409_does_not_block_fresh_playback_ask_on_tidal`, for the official HLS fallback.
#[tokio::test]
async fn ahead_409_does_not_block_fresh_playback_ask_on_tidal_official_hls() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
    let busy = Arc::new(AtomicBool::new(true));
    let hits = Arc::new(AtomicUsize::new(0));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let (busy_c, hits_c, b_c, b2) = (busy.clone(), hits.clone(), base.clone(), base.clone());
    let mock = Router::new()
        .route(
            "/trackManifests/{id}",
            get(move || {
                let b2 = b2.clone();
                async move {
                    Json(serde_json::json!({
                        "data": {
                            "attributes": {
                                "uri": format!("{b2}/p.m3u8"),
                                "trackPresentation": "PREVIEW",
                                "formats": ["AACLC"]
                            }
                        }
                    }))
                }
            }),
        )
        .route(
            "/p.m3u8",
            get(move || {
                let (busy, hits, base) = (busy_c.clone(), hits_c.clone(), b_c.clone());
                async move {
                    hits.fetch_add(1, SeqCst);
                    if busy.load(SeqCst) {
                        (
                            StatusCode::FORBIDDEN,
                            "Playback was paused because you are currently on another device.",
                        )
                            .into_response()
                    } else {
                        format!("#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n{base}/p.ts\n#EXT-X-ENDLIST\n")
                            .into_response()
                    }
                }
            }),
        )
        .route("/p.ts", get(|| async { vec![0u8; 64] }));
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    point_tidal_at(&s, &base, false);
    {
        let mut ep = s.tidal.write().unwrap();
        ep.api_base = base.clone();
        ep.creds = tidal::TidalCredentials {
            client_id: "cid".into(),
            client_secret: "sec".into(),
            scopes: String::new(),
        };
    }
    s.library
        .lock()
        .unwrap()
        .set_setting(
            "tidal.user",
            &serde_json::json!({"access_token": "official", "expires_at": 4_000_000_000i64, "user_id": "42"})
                .to_string(),
        )
        .unwrap();
    let app = router(s.clone());
    let (st, r, _) = send_as(
        &app,
        "GET",
        "/v1/sources/tidal/stream/996",
        None,
        &[
            ("x-pm-ahead", "1"),
            ("x-pm-player", "app-tidal-hls"),
            ("x-pm-seq", "42"),
        ],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "{r}");
    assert_eq!(hits.load(SeqCst), 1);

    busy.store(false, SeqCst);
    let (st, _, _) = send_as(
        &app,
        "GET",
        "/v1/sources/tidal/stream/996",
        None,
        &[("x-pm-player", "app-tidal-hls"), ("x-pm-seq", "42")],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hits.load(SeqCst),
        2,
        "fresh open must reach official HLS instead of hitting cached ahead 409"
    );
}
