//! Qobuz: sign-in, search and streams against a mock.
//!
//! Part of pm-api's unit tests (`mod tests` in lib.rs, which holds the helpers these use). A new
//! test of this area goes at the end of this file.

use super::*;

fn qobuz_redirect_url(authorize_url: &str) -> String {
    let parsed = url::Url::parse(authorize_url).expect("authorize url");
    parsed
        .query_pairs()
        .find(|(k, _)| k == "redirect_url")
        .map(|(_, v)| v.into_owned())
        .expect("redirect_url query param")
}

async fn qobuz_start(
    app: &Router,
    bearer: Option<&str>,
    in_app: bool,
) -> (StatusCode, serde_json::Value, Option<String>) {
    let (st, val, headers) = send_as(
        app,
        "POST",
        "/v1/sources/qobuz/unofficial/browser",
        bearer,
        &[],
        Some(serde_json::json!({"in_app": in_app})),
    )
    .await;
    let cookie = headers
        .get(axum::http::header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(';').next().unwrap_or(s).to_string());
    (st, val, cookie)
}

async fn qobuz_finish_paste(
    app: &Router,
    bearer: Option<&str>,
    redirect_url: &str,
    code: &str,
) -> (StatusCode, serde_json::Value) {
    let text = format!("{redirect_url}?code_autorisation={code}");
    let (st, val, _) = send_as(
        app,
        "POST",
        "/v1/sources/qobuz/unofficial/browser/finish",
        bearer,
        &[],
        Some(serde_json::json!({"text": text})),
    )
    .await;
    (st, val)
}

async fn qobuz_sign_in_as(app: &Router, bearer: Option<&str>, code: &str) -> (StatusCode, serde_json::Value) {
    let (st, start, _) = qobuz_start(app, bearer, false).await;
    if st != StatusCode::OK {
        return (st, start);
    }
    let redirect = qobuz_redirect_url(start["url"].as_str().expect("url"));
    qobuz_finish_paste(app, bearer, &redirect, code).await
}

async fn qobuz_sign_in(app: &Router, code: &str) -> (StatusCode, serde_json::Value) {
    qobuz_sign_in_as(app, None, code).await
}

/// Qobuz (unofficial-only): the owner's app and sign-in, search, an album, a signed stream
/// request for browsers and zones, and the mode switching itself off when Qobuz refuses the app.
#[tokio::test]
async fn qobuz_signs_in_searches_and_streams_from_a_mock() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    use md5::Digest;
    let flac = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-audio/tests/fixtures/60_mono_audio.flac"
    ))
    .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let secret_ok = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let expected_format = Arc::new(std::sync::atomic::AtomicU32::new(5));
    let file_base = base.clone();
    let ok2 = secret_ok.clone();
    let format2 = expected_format.clone();
    let mp3 = b"synthetic MP3 stream";
    let bundle = qobuz_mock_bundle(&["s3cret"]);
    let album = serde_json::json!({"id": "0060253780968", "title": "Random Access Memories", "artist": {"name": "Daft Punk"}, "upc": "0886443927087",
        "release_date_original": "2013-05-17", "image": {"large": "https://img/600.jpg"}, "maximum_bit_depth": 24, "maximum_sampling_rate": 88.2,
        "tracks": {"items": [{"id": 5966783, "title": "Get Lucky", "track_number": 8, "duration": 369, "performer": {"name": "Daft Punk"}, "isrc": "USQX91300108"}]}});
    let names_asked = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let mock = Router::new()
        .route("/login", get(|| async { "<script src=\"/resources/1.2.3-a004/bundle.js\"></script>" }))
        .route("/resources/1.2.3-a004/bundle.js", get(move || { let bundle = bundle.clone(); async move { bundle } }))
        .route(
            "/oauth/callback",
            get(|headers: axum::http::HeaderMap, axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| async move {
                assert_eq!(headers.get("x-app-id").unwrap(), "100000000");
                assert_eq!(q["private_key"], "mockPrivKey1");
                match q["code"].as_str() {
                    "bad-code" => (StatusCode::NOT_FOUND, Json(serde_json::json!({"message": "Invalid code"}))),
                    "free-code" => (StatusCode::OK, Json(serde_json::json!({"token": "t-free"}))),
                    _ => (StatusCode::OK, Json(serde_json::json!({"token": "t-1"}))),
                }
            }),
        )
        .route(
            "/user/login",
            post(|headers: axum::http::HeaderMap, body: String| async move {
                assert_eq!(headers.get("x-app-id").unwrap(), "100000000");
                assert_eq!(body, "extra=partner");
                if headers.get("x-user-auth-token").and_then(|v| v.to_str().ok()) == Some("t-free") {
                    return (StatusCode::OK, Json(serde_json::json!({"user_auth_token": "t-free", "user": {"id": 2, "credential": {"parameters": null}}})));
                }
                (StatusCode::OK, Json(serde_json::json!({"user_auth_token": "t-1", "user": {"id": 1, "display_name": "Listener", "country_code": "CH",
                    "credential": {"label": "Studio", "parameters": {"lossless_streaming": true, "hires_streaming": true}}}})))
            }),
        )
        .route("/catalog/search", get({ let album = album.clone(); move |headers: axum::http::HeaderMap| { let album = album.clone(); async move {
            assert_eq!(headers.get("x-user-auth-token").unwrap(), "t-1");
            assert!(headers["user-agent"].to_str().unwrap().contains("Firefox"), "Qobuz gets the browser User-Agent");
            Json(serde_json::json!({"albums": {"items": [album.clone()]}, "tracks": {"items": [{"id": 5966783, "title": "Get Lucky", "duration": 369, "performer": {"name": "Daft Punk"}, "isrc": "USQX91300108", "album": album}]},
                "artists": {"items": [{"id": 36819, "name": "Daft Punk"}]}}))
        } } }))
        .route("/track/get", get({ let (album, asked) = (album.clone(), names_asked.clone()); move |headers: HeaderMap, Query(q): Query<std::collections::HashMap<String, String>>| {
            let mut t = album["tracks"]["items"][0].clone();
            t["album"] = album.clone();
            asked.lock().unwrap().push(q["track_id"].clone());
            async move {
                assert_eq!(headers["x-user-auth-token"], "t-1");
                match q["track_id"].as_str() {
                    "404" => (StatusCode::NOT_FOUND, Json(serde_json::json!({}))),
                    "401" => (StatusCode::UNAUTHORIZED, Json(serde_json::json!({}))),
                    "60" => { tokio::time::sleep(std::time::Duration::from_secs(60)).await; (StatusCode::OK, Json(t)) }
                    _ => (StatusCode::OK, Json(t)),
                }
            }
        } }))
        .route("/artist/get", get({ let asked = names_asked.clone(); move |Query(q): Query<std::collections::HashMap<String, String>>| {
            asked.lock().unwrap().push(format!("artist {}", q["artist_id"]));
            async move {
                if q["artist_id"] == "401" {
                    return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({})));
                }
                (StatusCode::OK, Json(serde_json::json!({"id": 36819, "name": "Daft Punk"})))
            }
        } }))
        .route("/album/get", get({ let album = album.clone(); move |headers: axum::http::HeaderMap| { let album = album.clone(); async move {
            assert!(headers["user-agent"].to_str().unwrap().contains("Firefox"), "Qobuz gets the browser User-Agent");
            Json(album)
        } } }))
        .route(
            "/track/getFileUrl",
            get(move |headers: axum::http::HeaderMap, axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| {
                let (base, ok, format) = (file_base.clone(), ok2.clone(), format2.clone());
                async move {
                    // The browser stream, the zone's (blocking) one and the probes alike
                    assert!(headers["user-agent"].to_str().unwrap().contains("Firefox"), "Qobuz gets the browser User-Agent");
                    if headers.get("x-app-id").is_some_and(|a| a != "100000000") {
                        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"status": "error", "code": 400, "message": "Invalid Request Parameters app_id"})));
                    }
                    let want = format!("{:x}", md5::Md5::digest(format!("trackgetFileUrlformat_id{}intentstreamtrack_id{}{}s3cret", q["format_id"], q["track_id"], q["request_ts"]).as_bytes()));
                    if !ok.load(std::sync::atomic::Ordering::SeqCst) || q["request_sig"] != want {
                        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"status": "error", "code": 400, "message": "Invalid Request Signature parameter (request_sig)"})));
                    }
                    // Qobuz looks at the account only once the app is in order
                    if headers.get("x-user-auth-token").is_none() {
                        return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({"status": "error", "code": 401, "message": "Invalid user auth token"})));
                    }
                    if q["track_id"] == "2" {
                        return (StatusCode::OK, Json(serde_json::json!({"url": format!("{base}/file.flac"), "sample": true})));
                    }
                    let format = format.load(std::sync::atomic::Ordering::SeqCst);
                    assert_eq!(q["format_id"], format.to_string(), "the selected quality reaches Qobuz");
                    let (file, mime) = if format == 5 { ("file.mp3", "audio/mpeg") } else { ("file.flac", "audio/flac") };
                    (StatusCode::OK, Json(serde_json::json!({"url": format!("{base}/{file}"), "format_id": format, "mime_type": mime})))
                }
            }),
        )
        .route("/file.flac", get({ let f = flac.clone(); move || { let f = f.clone(); async move { f } } }))
        .route("/file.mp3", get(move || async move { mp3.as_slice() }));
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    qobuz::set_api_base(&base);
    qobuz::set_player(&base);
    qobuz::set_signin_origin(&base);

    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    let app = router(s.clone());
    let row = |srcs: &serde_json::Value| {
        srcs.as_array()
            .unwrap()
            .iter()
            .find(|x| x["id"] == "qobuz")
            .unwrap()["status"]
            .as_str()
            .unwrap()
            .to_string()
    };
    let (_, srcs) = call(&app, "GET", "/v1/sources", None).await;
    assert_eq!(row(&srcs), "needs sign-in");
    let (st, q) = call(&app, "GET", "/v1/sources/qobuz/signin", None).await;
    assert_eq!(st, StatusCode::OK, "{q}");
    assert_eq!(q["ways"].as_array().unwrap().len(), 1);
    assert_eq!(q["ways"][0]["id"], "own");
    assert!(q["imports"].as_array().is_none_or(|v| v.is_empty()));
    let (st, _) = call(
        &app,
        "POST",
        "/v1/sources/qobuz/signin/import",
        Some(serde_json::json!({"text": "anything"})),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let (st, _) = call(
        &app,
        "POST",
        "/v1/sources/qobuz/unofficial/app/check",
        Some(serde_json::json!({"app_id": "100000000", "app_secret": "s3cret"})),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    // The retired password sign-in route answers 410 Gone plainly without contacting Qobuz.
    let (st, r) = call(
        &app,
        "POST",
        "/v1/sources/qobuz/unofficial/login",
        Some(serde_json::json!({"email": "me@example.com", "password": "hunter2"})),
    )
    .await;
    assert_eq!(st, StatusCode::GONE, "{r}");
    assert_eq!(r["error"], qobuz::retired_login_error().message);
    // A refused code and a free account are refused in plain words; discovery happens on sign-in.
    let (st, r) = qobuz_sign_in(&app, "bad-code").await;
    assert_eq!(st, StatusCode::BAD_GATEWAY, "{r}");
    assert!(r["error"].as_str().unwrap().contains("refused the sign-in code"));
    // A free account is refused; a paid one signs in and only its token is kept
    let (st, _) = qobuz_sign_in(&app, "free-code").await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    // Qobuz calls every public page "Open Qobuz": a card read from the page names no song. A row
    // kept with that name has none for someone signed out, and Qobuz names it once signed in.
    let page = "https://open.qobuz.com/track/5966783";
    let keep = |page: &str| {
        let row = pm_sources::types::DiscoverItem {
            uri: page.into(),
            title: Some("Open Qobuz".into()),
            kind: "track".into(),
            pinakes_id: Some("card".into()),
            page: Some(page.into()),
            ..Default::default()
        };
        let kept = serde_json::to_string(&(pm_library::db::now_unix(), &row)).unwrap();
        let lib = s.library.lock().unwrap();
        lib.set_setting(&format!("describe2.{page}"), &kept).unwrap();
    };
    keep(page);
    // (a long list asks for what is kept first: no name either, so its page asks again)
    let first = serde_json::json!({"uris": [page], "cached_only": true});
    let (_, d) = call(&app, "POST", "/v1/discover/describe", Some(first)).await;
    assert!(d[0]["title"].is_null(), "{d}");
    let ask = serde_json::json!({"uris": [page]});
    let (st, d) = call(&app, "POST", "/v1/discover/describe", Some(ask.clone())).await;
    assert_eq!(st, StatusCode::OK, "{d}");
    assert!(d[0]["title"].is_null(), "the site's name is no song's: {d}");
    let (st, q) = qobuz_sign_in(&app, "ok-code").await;
    assert_eq!(st, StatusCode::OK, "{q}");
    let (st, d) = call(&app, "POST", "/v1/discover/describe", Some(ask)).await;
    assert_eq!(st, StatusCode::OK, "{d}");
    assert_eq!(
        (&d[0]["title"], &d[0]["artist"]),
        (&serde_json::json!("Get Lucky"), &serde_json::json!("Daft Punk")),
        "{d}"
    );
    assert!(d[0]["image"].is_string(), "the cover comes with it: {d}");
    // A song that is gone, or a refusal, is asked for once and signs nobody out
    names_asked.lock().unwrap().clear();
    let gone = ["track/404", "track/401", "artist/401"].map(|id| format!("https://open.qobuz.com/{id}"));
    gone.iter().for_each(|p| keep(p));
    for _ in 0..2 {
        let ask = serde_json::json!({ "uris": gone });
        let (_, d) = call(&app, "POST", "/v1/discover/describe", Some(ask)).await;
        assert!(d.as_array().unwrap().iter().all(|r| r["title"].is_null()), "{d}");
    }
    let mut seen = std::mem::take(&mut *names_asked.lock().unwrap());
    seen.sort();
    assert_eq!(seen, ["401", "404", "artist 401"]);
    let (_, srcs) = call(&app, "GET", "/v1/sources", None).await;
    assert_eq!(row(&srcs), "signed in");
    let artist = "https://open.qobuz.com/artist/36819";
    keep(artist);
    let ask = serde_json::json!({ "uris": [artist] });
    let (_, d) = call(&app, "POST", "/v1/discover/describe", Some(ask)).await;
    assert_eq!(d[0]["title"], "Daft Punk", "{d}");
    // Qobuz hangs: the list comes without the name, and the next one doesn't wait
    let slow = "https://open.qobuz.com/track/60";
    keep(slow);
    for within in [9, 2] {
        let since = std::time::Instant::now();
        let ask = serde_json::json!({ "uris": [slow] });
        let (_, d) = call(&app, "POST", "/v1/discover/describe", Some(ask)).await;
        assert!(d[0]["title"].is_null(), "{d}");
        assert!(since.elapsed().as_secs() < within, "{:?}", since.elapsed());
    }
    assert_eq!(st, StatusCode::OK, "{q}");
    assert_eq!(
        (
            q["signed_in"].clone(),
            q["enabled"].clone(),
            q["plan"].clone(),
            q["hires"].clone()
        ),
        (
            serde_json::json!(true),
            serde_json::json!(true),
            serde_json::json!("Studio"),
            serde_json::json!(true)
        )
    );
    assert!(
        !q.to_string().contains("s3cret")
            && !q.to_string().contains("t-1")
            && !q.to_string().contains("mockPrivKey1")
            && !q.to_string().contains("ok-code")
    );
    let cached = s
        .library
        .lock()
        .unwrap()
        .get_setting(qobuz::APP_KEY)
        .unwrap()
        .unwrap();
    assert!(cached.contains("s3cret") && cached.contains("1.2.3-a004/bundle.js"));
    expected_format.store(27, std::sync::atomic::Ordering::SeqCst);
    let kept = s
        .library
        .lock()
        .unwrap()
        .get_setting(qobuz::STATE_KEY)
        .unwrap()
        .unwrap();
    assert!(
        !kept.contains("ok-code") && !kept.contains("mockPrivKey1") && !kept.contains("s3cret"),
        "neither authorization code nor app secrets are stored in the user's state"
    );
    let (_, srcs) = call(&app, "GET", "/v1/sources", None).await;
    assert_eq!(row(&srcs), "signed in");
    // Search, an album, and the stream for browsers
    let (st, r) = call(
        &app,
        "GET",
        "/v1/sources/qobuz/search?q=daft%20punk&limit=10",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{r}");
    let items = r["items"].as_array().unwrap();
    assert_eq!(items[0]["kind"], "artist");
    assert_eq!(items[1]["id"], "album:0060253780968");
    assert_eq!(items[1]["year"], 2013);
    assert_eq!(items[2]["uri"], "qobuz:track:5966783");
    assert_eq!(items[2]["isrc"], "USQX91300108");
    let (st, it) = call(&app, "GET", "/v1/sources/qobuz/items/album:0060253780968", None).await;
    assert_eq!(st, StatusCode::OK, "{it}");
    assert_eq!(it["tracks"][0]["url"], "qobuz:track:5966783");
    assert_eq!(it["tracks"][0]["format"], "FLAC 24-bit/88.2 kHz (Qobuz)");
    let req = Request::builder()
        .uri("/v1/sources/qobuz/stream/5966783")
        .body(Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.headers().get("content-type").unwrap(), "audio/flac");
    assert_eq!(
        resp.into_body().collect().await.unwrap().to_bytes().as_ref(),
        flac.as_slice()
    );
    // A zone opens it through the decoder; a sample is refused, not played
    let lib = s.library.clone();
    let opened = tokio::task::spawn_blocking(move || {
        qobuz::open_track_blocking(&lib, "5966783", &accounts::Who::Owner).is_ok()
    })
    .await
    .unwrap();
    assert!(opened);
    let req = Request::builder()
        .uri("/v1/sources/qobuz/stream/2")
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        app.clone().oneshot(req).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    // The browser relay labels the format requested from Qobuz, including MP3 (format 5).
    // Changing quality affects the next request, including switching back to either FLAC mode.
    for (quality, format, mime, bytes) in [
        ("mp3", 5, "audio/mpeg", mp3.as_slice()),
        ("cd", 6, "audio/flac", flac.as_slice()),
        ("max", 27, "audio/flac", flac.as_slice()),
    ] {
        let (st, q) = call(
            &app,
            "PUT",
            "/v1/sources/qobuz/quality",
            Some(serde_json::json!({"id": quality})),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{q}");
        expected_format.store(format, std::sync::atomic::Ordering::SeqCst);
        let req = Request::builder()
            .uri("/v1/sources/qobuz/stream/5966783")
            .body(Body::empty())
            .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers()["content-type"], mime, "{quality}");
        assert_eq!(resp.headers()["content-length"], bytes.len().to_string());
        assert_eq!(
            resp.into_body().collect().await.unwrap().to_bytes().as_ref(),
            bytes,
            "{quality}"
        );
    }
    // (the last song's place is given back a moment after it is read; asked for before that, the song
    // would come from what is still there)
    tokio::time::timeout(std::time::Duration::from_secs(30), async {
        while s.streams.places_taken() > 0 {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("every place given back");
    // Persistent refusal after one rediscovery switches the source off without removing the session.
    secret_ok.store(false, std::sync::atomic::Ordering::SeqCst);
    let req = Request::builder()
        .uri("/v1/sources/qobuz/stream/5966783")
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        app.clone().oneshot(req).await.unwrap().status(),
        StatusCode::BAD_GATEWAY
    );
    let (_, q) = call(&app, "GET", "/v1/sources/qobuz/unofficial", None).await;
    assert_eq!(q["enabled"], false, "{q}");
    assert!(
        q["health"]["detail"].as_str().unwrap().contains("web player"),
        "{q}"
    );
    let (_, srcs) = call(&app, "GET", "/v1/sources", None).await;
    assert!(row(&srcs).starts_with("error:"));
    let (st, _) = call(&app, "GET", "/v1/sources/qobuz/search?q=x", None).await;
    assert_eq!(st, StatusCode::PRECONDITION_FAILED);
    secret_ok.store(true, std::sync::atomic::Ordering::SeqCst);
    let (_, q) = call(
        &app,
        "PUT",
        "/v1/sources/qobuz/unofficial",
        Some(serde_json::json!({"enabled": true})),
    )
    .await;
    assert_eq!(
        (q["enabled"].clone(), q["health"].clone()),
        (serde_json::json!(true), serde_json::Value::Null)
    );
    let (_, r) = call(&app, "DELETE", "/v1/sources/qobuz/signin", None).await;
    assert!(r["in_use"].is_null());
    assert_eq!(r["ways"].as_array().unwrap().len(), 1);
    assert!(!r.to_string().contains("t-1"), "{r}");
}

/// Qobuz plays each person's items with their own sign-in too: the owner's token for the
/// owner, a listener's for theirs, and "Connect Qobuz" for someone without one.
#[tokio::test(flavor = "multi_thread")]
async fn each_person_plays_qobuz_with_their_own_account() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    let flac = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-audio/tests/fixtures/60_mono_audio.flac"
    ))
    .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let (seen2, file_base) = (seen.clone(), base.clone());
    let mock = Router::new()
        .route(
            "/track/getFileUrl",
            get(move |headers: HeaderMap| {
                let (seen, base) = (seen2.clone(), file_base.clone());
                async move {
                    let t = headers.get("x-user-auth-token").unwrap().to_str().unwrap().to_string();
                    seen.lock().unwrap().push(t);
                    Json(serde_json::json!({"url": format!("{base}/file.flac"), "format_id": 27, "mime_type": "audio/flac"}))
                }
            }),
        )
        .route("/file.flac", get(move || { let f = flac.clone(); async move { f } }));
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    qobuz::set_api_base(&base);
    let dir = tempfile::tempdir().unwrap();
    let (s, anna, ben) = two_people_node(dir.path(), "http://127.0.0.1:9").await;
    let mode = |token: &str| {
        serde_json::json!({"enabled": true, "quality": "max", "session": {"token": token, "hires": true}})
            .to_string()
    };
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            qobuz::APP_KEY,
            r#"{"id": "100000000", "secret": "s3cret", "from": "settings"}"#,
        )
        .unwrap();
        lib.set_setting(qobuz::STATE_KEY, &mode("t-owner")).unwrap();
        lib.set_setting(&format!("person.{anna}.{}", qobuz::STATE_KEY), &mode("t-anna"))
            .unwrap();
    }
    let lib = s.library.clone();
    let opened = tokio::task::spawn_blocking(move || {
        [
            accounts::Who::Owner,
            accounts::Who::Listener(anna.into()),
            accounts::Who::Listener(ben.into()),
            accounts::Who::Nobody,
        ]
        .map(|who| {
            qobuz::open_track_blocking(&lib, "5966783", &who)
                .map(drop)
                .map_err(|e| e.to_string())
        })
    })
    .await
    .unwrap();
    assert!(opened[0].is_ok() && opened[1].is_ok(), "{opened:?}");
    assert!(
        opened[2].as_ref().unwrap_err().contains("Connect Qobuz"),
        "{opened:?}"
    );
    assert!(opened[3].is_err(), "nobody's item plays with no one's account");
    assert_eq!(*seen.lock().unwrap(), ["t-owner", "t-anna"]);
}

#[tokio::test]
async fn qobuz_admin_override_wins_and_skips_discovery() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    use md5::Digest;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let discoveries = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let mock = Router::new()
        .route("/login", get({
            let discoveries = discoveries.clone();
            move || async move {
                discoveries.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                "discovery must not run"
            }
        }))
        .route("/oauth/callback", get(|headers: HeaderMap, axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| async move {
            assert_eq!(headers.get("x-app-id").unwrap(), "200000000");
            assert_eq!(q["private_key"], "configuredPrivKey");
            Json(serde_json::json!({"token": "configured-token"}))
        }))
        .route("/user/login", post(|headers: HeaderMap, body: String| async move {
            assert_eq!(headers.get("x-app-id").unwrap(), "200000000");
            assert_eq!(headers.get("x-user-auth-token").unwrap(), "configured-token");
            assert_eq!(body, "extra=partner");
            Json(serde_json::json!({"user_auth_token": "configured-token", "user": {"id": 1, "credential": {"parameters": {"hires_streaming": true}}}}))
        }))
        .route("/track/getFileUrl", get(|axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| async move {
            let want = format!("{:x}", md5::Md5::digest(format!("trackgetFileUrlformat_id{}intentstreamtrack_id5966783{}configuredSecret", q["format_id"], q["request_ts"]).as_bytes()));
            assert_eq!(q["request_sig"], want);
            (StatusCode::BAD_REQUEST, Json(serde_json::json!({"message": "Invalid Request Signature parameter (request_sig)"})))
        }));
    let server = tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    qobuz::set_api_base(&base);
    qobuz::set_player(&base);
    qobuz::set_signin_origin(&base);
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    let old = r#"{"id":"100000000","secret":"cachedSecret","private_key":"cachedPriv","from":"web","bundle_url":"old"}"#;
    s.library
        .lock()
        .unwrap()
        .set_setting(qobuz::APP_KEY, old)
        .unwrap();
    qobuz::set_test_config_app(Some(qobuz::App {
        id: "200000000".into(),
        secret: "configuredSecret".into(),
        private_key: Some("configuredPrivKey".into()),
        from: "config".into(),
        bundle_url: None,
    }));
    let app = router(s.clone());
    let (st, q) = qobuz_sign_in(&app, "owner-code").await;
    assert_eq!(st, StatusCode::OK, "{q}");
    assert_eq!(discoveries.load(std::sync::atomic::Ordering::SeqCst), 0);
    // A signature 400 on a stream refreshes nothing: the admin's values are the admin's
    let req = Request::builder()
        .uri("/v1/sources/qobuz/stream/5966783")
        .body(Body::empty())
        .unwrap();
    let status = app.clone().oneshot(req).await.unwrap().status();
    qobuz::set_test_config_app(None);
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(discoveries.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert_eq!(
        s.library
            .lock()
            .unwrap()
            .get_setting(qobuz::APP_KEY)
            .unwrap()
            .as_deref(),
        Some(old)
    );
    server.abort();
}

#[tokio::test]
async fn qobuz_users_are_isolated_and_rotation_keeps_their_sessions() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    use base64::Engine;
    use md5::Digest;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let fixture = |secret: &str, zone: &str| {
        let padded = format!(
            "{}{}",
            base64::engine::general_purpose::STANDARD.encode(secret),
            "A".repeat(44)
        );
        let (seed, rest) = padded.split_at(8);
        let (info, extras) = rest.split_at(8);
        format!("a.initialSeed(\"{seed}\",window.utimezone.{});name:\"Region/{zone}\",info:\"{info}\",extras:\"{extras}\";", zone.to_ascii_lowercase())
    };
    let bundle = |secret: &str| {
        format!(
            "production:{{api:{{appId:\"100000000\",appSecret:\"{}\"}}}};n.authenticate({{privateKey:\"key-{secret}\",code:t}});{}{}",
            "a".repeat(32),
            fixture("wrongSecret", "First"),
            fixture(secret, "Second")
        )
    };
    let current = Arc::new(std::sync::RwLock::new(("s3cret".to_string(), bundle("s3cret"))));
    let discoveries = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let reject_next_login = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mock = Router::new()
        .route("/login", get(|| async { "<script src=\"/resources/1.2.3-a004/bundle.js\"></script>" }))
        .route("/resources/1.2.3-a004/bundle.js", get({
            let current = current.clone();
            let discoveries = discoveries.clone();
            move || async move {
                discoveries.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                current.read().unwrap().1.clone()
            }
        }))
        .route("/oauth/callback", get({
            let reject_next_login = reject_next_login.clone();
            move |axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| {
                let reject_next_login = reject_next_login.clone();
                async move {
                    if reject_next_login.swap(false, std::sync::atomic::Ordering::SeqCst) {
                        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"message": "Invalid or missing app_id parameter"})));
                    }
                    let tok = if q["code"] == "anna-code" { "t-anna" } else { "t-owner" };
                    (StatusCode::OK, Json(serde_json::json!({"token": tok})))
                }
            }
        }))
        .route("/user/login", post(|headers: HeaderMap| async move {
            let tok = headers.get("x-user-auth-token").and_then(|v| v.to_str().ok()).unwrap_or("t-owner");
            let id = if tok == "t-anna" { 2 } else { 1 };
            (StatusCode::OK, Json(serde_json::json!({"user_auth_token": tok, "user": {"id": id, "display_name": id.to_string(), "credential": {"label": "Studio", "parameters": {"hires_streaming": true}}}})))
        }))
        .route("/track/getFileUrl", get({
            let current = current.clone();
            let file_base = base.clone();
            move |axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| {
                let current = current.clone();
                let base = file_base.clone();
                async move {
                    let secret = current.read().unwrap().0.clone();
                    let want = format!("{:x}", md5::Md5::digest(format!("trackgetFileUrlformat_id{}intentstreamtrack_id{}{}{secret}", q["format_id"], q["track_id"], q["request_ts"]).as_bytes()));
                    if q["request_sig"] != want {
                        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"message": "bad signature"})));
                    }
                    (StatusCode::OK, Json(serde_json::json!({"url": format!("{base}/file.flac"), "format_id": 27})))
                }
            }
        }))
        .route("/file.flac", get(|| async { "synthetic audio" }));
    let server = tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    qobuz::set_api_base(&base);
    qobuz::set_player(&base);
    qobuz::set_signin_origin(&base);
    let dir = tempfile::tempdir().unwrap();
    let (s, anna, _) = two_people_node(dir.path(), "http://127.0.0.1:9").await;
    s.library
        .lock()
        .unwrap()
        .set_setting(accounts::SOURCE_POLICY_KEY, "own")
        .unwrap();
    let app = router(s.clone());
    let anna_token = accounts::mint(&s, anna).unwrap();
    for (token, code) in [("s3cret", "owner-code"), (anna_token.as_str(), "anna-code")] {
        let (st, q) = qobuz_sign_in_as(&app, Some(token), code).await;
        assert_eq!(st, StatusCode::OK, "{q}");
    }
    assert_eq!(
        discoveries.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "the second user reuses the node app"
    );
    let (owner, theirs) = {
        let lib = s.library.lock().unwrap();
        (
            lib.get_setting(qobuz::STATE_KEY).unwrap().unwrap(),
            lib.get_setting(&format!("person.{anna}.{}", qobuz::STATE_KEY))
                .unwrap()
                .unwrap(),
        )
    };
    assert!(owner.contains("t-owner") && !owner.contains("t-anna"));
    assert!(theirs.contains("t-anna") && !theirs.contains("t-owner"));
    *current.write().unwrap() = ("newSecret".into(), bundle("newSecret"));
    // Past the discovery rate limit, so the refused values can be looked up again
    qobuz::age_discovery(std::time::Duration::from_secs(6 * 60));
    let req = Request::builder()
        .uri("/v1/sources/qobuz/stream/5966783")
        .header("authorization", "Bearer s3cret")
        .body(Body::empty())
        .unwrap();
    let response = app.clone().oneshot(req).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        discoveries.load(std::sync::atomic::Ordering::SeqCst),
        2,
        "one refresh after 400"
    );
    let (owner_after, theirs_after, cached) = {
        let lib = s.library.lock().unwrap();
        (
            lib.get_setting(qobuz::STATE_KEY).unwrap().unwrap(),
            lib.get_setting(&format!("person.{anna}.{}", qobuz::STATE_KEY))
                .unwrap()
                .unwrap(),
            lib.get_setting(qobuz::APP_KEY).unwrap().unwrap(),
        )
    };
    let owner_before: serde_json::Value = serde_json::from_str(&owner).unwrap();
    let theirs_before: serde_json::Value = serde_json::from_str(&theirs).unwrap();
    let owner_after: serde_json::Value = serde_json::from_str(&owner_after).unwrap();
    let theirs_after: serde_json::Value = serde_json::from_str(&theirs_after).unwrap();
    assert_eq!(owner_after["session"], owner_before["session"]);
    assert_eq!(theirs_after["session"], theirs_before["session"]);
    assert!(cached.contains("newSecret") && cached.contains("bundle.js"));
    reject_next_login.store(true, std::sync::atomic::Ordering::SeqCst);
    *current.write().unwrap() = ("newerSecret".into(), bundle("newerSecret"));
    qobuz::age_discovery(std::time::Duration::from_secs(6 * 60));
    let (st, _, _) = send_as(
        &app,
        "DELETE",
        "/v1/sources/qobuz/unofficial/login",
        Some("s3cret"),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, q) = qobuz_sign_in_as(&app, Some("s3cret"), "owner-code").await;
    assert_eq!(st, StatusCode::OK, "{q}");
    assert_eq!(
        discoveries.load(std::sync::atomic::Ordering::SeqCst),
        3,
        "one refresh after login 400"
    );
    let theirs_after_login = {
        let lib = s.library.lock().unwrap();
        lib.get_setting(&format!("person.{anna}.{}", qobuz::STATE_KEY))
            .unwrap()
            .unwrap()
    };
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&theirs_after_login).unwrap()["session"],
        theirs_before["session"]
    );
    server.abort();
}

/// The source policy reaches every use of an account, not only TIDAL plays (#277 reviews):
/// under `node` a listener's TIDAL search and item pages and their Qobuz plays use the node's
/// sign-in; under `own` never the node's; Spotify Connect (devices, play) is always the
/// listener's own, so the owner's phone is never listed for them.
#[tokio::test]
async fn the_source_policy_reaches_search_item_pages_qobuz_and_spotify_connect() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    // TIDAL: tokens for the app, every other call recorded with its bearer
    let tl = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let tidal_base = format!("http://127.0.0.1:{}", tl.local_addr().unwrap().port());
    let tidal_seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let ts = tidal_seen.clone();
    let tidal_mock = Router::new()
        .route(
            "/v1/oauth2/token",
            post(|| async {
                Json(serde_json::json!({"access_token": "app-token", "refresh_token": "r", "expires_in": 3600}))
            }),
        )
        .fallback(move |headers: HeaderMap| {
            let seen = ts.clone();
            async move {
                if let Some(b) = headers.get("authorization") {
                    seen.lock().unwrap().push(b.to_str().unwrap().to_string());
                }
                Json(serde_json::json!({"data": [], "included": []}))
            }
        });
    tokio::spawn(async move { axum::serve(tl, tidal_mock).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let (s, anna, ben) = two_people_node(dir.path(), &tidal_base).await;
    let app = router(s.clone());
    let (anna_tok, ben_tok) = (
        accounts::mint(&s, anna).unwrap(),
        accounts::mint(&s, ben).unwrap(),
    );
    let set_policy = |p: &str| {
        s.library
            .lock()
            .unwrap()
            .set_setting(accounts::SOURCE_POLICY_KEY, p)
            .unwrap();
    };
    let asked = |tok: &str, uri: &str| {
        let (app, tok, uri, seen) = (app.clone(), tok.to_string(), uri.to_string(), tidal_seen.clone());
        async move {
            seen.lock().unwrap().clear();
            let (st, v, _) = send_as(&app, "GET", &uri, Some(&tok), &[], None).await;
            assert_eq!(st, StatusCode::OK, "{uri}: {v}");
            let got: Vec<String> = seen.lock().unwrap().drain(..).collect();
            assert!(!got.is_empty(), "TIDAL was asked for {uri}");
            got
        }
    };

    // `node`: Ben (no TIDAL of his own) searches and reads an item page with the node's
    set_policy("node");
    for uri in [
        "/v1/search?q=lucky&scope=tidal",
        "/v1/discover/contents?uri=https://tidal.com/album/4242",
    ] {
        let got = asked(&ben_tok, uri).await;
        assert!(got.iter().all(|b| b == "Bearer owner-token"), "{uri}: {got:?}");
    }
    // `own`: never the node's, for him or for Anna
    set_policy("own");
    let got = asked(&ben_tok, "/v1/search?q=other&scope=tidal").await;
    assert!(got.iter().all(|b| b != "Bearer owner-token"), "{got:?}");
    let got = asked(
        &anna_tok,
        "/v1/discover/contents?uri=https://tidal.com/album/4343",
    )
    .await;
    assert!(got.iter().all(|b| b == "Bearer anna-token"), "{got:?}");

    // Spotify Connect: always the caller's own, whatever the policy
    let sl = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let spotify_base = format!("http://127.0.0.1:{}", sl.local_addr().unwrap().port());
    let sp_seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let sps = sp_seen.clone();
    let sp_mock = Router::new().route(
        "/me/player/devices",
        get(move |headers: HeaderMap| {
            let seen = sps.clone();
            async move {
                let b = headers.get("authorization").unwrap().to_str().unwrap().to_string();
                let name = if b.ends_with("sp-owner") { "Owner's phone" } else { "Anna's laptop" };
                seen.lock().unwrap().push(b);
                Json(serde_json::json!({"devices": [{"id": "d1", "name": name, "type": "Smartphone", "is_active": false}]}))
            }
        }),
    );
    tokio::spawn(async move { axum::serve(sl, sp_mock).await.unwrap() });
    s.spotify.write().unwrap().api_base = spotify_base;
    {
        let lib = s.library.lock().unwrap();
        let until = pm_library::db::now_unix() + 3600;
        let sess = |t: &str| serde_json::json!({"access_token": t, "expires_at": until}).to_string();
        lib.set_setting("spotify.user", &sess("sp-owner")).unwrap();
        lib.set_setting(&format!("person.{anna}.spotify.user"), &sess("sp-anna"))
            .unwrap();
    }
    for p in ["node", "choice"] {
        set_policy(p);
        let (st, v, _) = send_as(
            &app,
            "GET",
            "/v1/sources/spotify/devices",
            Some(&anna_tok),
            &[],
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{p}: {v}");
        assert_eq!(v[0]["name"], "Anna's laptop", "{p}: {v}");
        let (st, v, _) = send_as(
            &app,
            "GET",
            "/v1/sources/spotify/devices",
            Some(&ben_tok),
            &[],
            None,
        )
        .await;
        assert_eq!(
            st,
            StatusCode::PRECONDITION_FAILED,
            "{p}: Ben has no Spotify of his own: {v}"
        );
    }
    assert!(
        sp_seen.lock().unwrap().iter().all(|b| b == "Bearer sp-anna"),
        "the owner's devices never asked for a listener: {:?}",
        sp_seen.lock().unwrap()
    );

    // Qobuz plays: the node's under `node`, none under `own` for someone without their own
    let flac = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-audio/tests/fixtures/60_mono_audio.flac"
    ))
    .unwrap();
    let ql = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let qbase = format!("http://127.0.0.1:{}", ql.local_addr().unwrap().port());
    let q_seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let (qs, file_base) = (q_seen.clone(), qbase.clone());
    let q_mock = Router::new()
        .route(
            "/track/getFileUrl",
            get(move |headers: HeaderMap| {
                let (seen, base) = (qs.clone(), file_base.clone());
                async move {
                    seen.lock().unwrap().push(headers.get("x-user-auth-token").unwrap().to_str().unwrap().to_string());
                    Json(serde_json::json!({"url": format!("{base}/file.flac"), "format_id": 27, "mime_type": "audio/flac"}))
                }
            }),
        )
        .route("/file.flac", get(move || { let f = flac.clone(); async move { f } }));
    tokio::spawn(async move { axum::serve(ql, q_mock).await.unwrap() });
    qobuz::set_api_base(&qbase);
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            qobuz::APP_KEY,
            r#"{"id": "100000000", "secret": "s3cret", "from": "settings"}"#,
        )
        .unwrap();
        lib.set_setting(
            qobuz::STATE_KEY,
            &serde_json::json!({"enabled": true, "quality": "max", "session": {"token": "t-owner", "hires": true}}).to_string(),
        )
        .unwrap();
    }
    let open_as_ben = |policy: &'static str| {
        let lib = s.library.clone();
        async move {
            lib.lock()
                .unwrap()
                .set_setting(accounts::SOURCE_POLICY_KEY, policy)
                .unwrap();
            tokio::task::spawn_blocking(move || {
                let who = accounts::Who::Listener(ben.into()).resolved(&lib.lock().unwrap());
                qobuz::open_track_blocking(&lib, "5966783", &who)
                    .map(drop)
                    .map_err(|e| e.to_string())
            })
            .await
            .unwrap()
        }
    };
    assert!(open_as_ben("node").await.is_ok());
    assert_eq!(*q_seen.lock().unwrap(), ["t-owner"]);
    assert!(open_as_ben("own").await.unwrap_err().contains("Connect Qobuz"));
    assert_eq!(q_seen.lock().unwrap().len(), 1, "never the node's under `own`");
}

#[tokio::test]
async fn qobuz_retries_reuse_one_discovery_and_a_track_400_keeps_the_source_on() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    use md5::Digest;
    use std::sync::atomic::Ordering::SeqCst;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let bundle = qobuz_mock_bundle(&["s3cret"]);
    let looks = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let busy = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mock = Router::new()
        .route("/login", get({
            let looks = looks.clone();
            move || async move {
                looks.fetch_add(1, SeqCst);
                "<script src=\"/resources/1.2.3-a004/bundle.js\"></script>"
            }
        }))
        .route("/resources/1.2.3-a004/bundle.js", get(move || { let bundle = bundle.clone(); async move { bundle } }))
        .route("/oauth/callback", get(|axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| async move {
            match q["code"].as_str() {
                "bad-code" => (StatusCode::NOT_FOUND, Json(serde_json::json!({"message": "refused"}))),
                "free-code" => (StatusCode::OK, Json(serde_json::json!({"token": "t-free"}))),
                _ => (StatusCode::OK, Json(serde_json::json!({"token": "t-1"}))),
            }
        }))
        .route("/user/login", post(|headers: HeaderMap| async move {
            match headers.get("x-user-auth-token").and_then(|v| v.to_str().ok()) {
                Some("t-free") => (StatusCode::OK, Json(serde_json::json!({"user_auth_token": "t-free", "user": {"id": 2, "credential": {"parameters": null}}}))),
                _ => (StatusCode::OK, Json(serde_json::json!({"user_auth_token": "t-1", "user": {"id": 1, "credential": {"label": "Studio", "parameters": {"hires_streaming": true}}}}))),
            }
        }))
        .route("/track/getFileUrl", get({
            let busy = busy.clone();
            move |axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| {
                let busy = busy.load(SeqCst);
                async move {
                    if busy {
                        return (StatusCode::SERVICE_UNAVAILABLE, Json(serde_json::json!({})));
                    }
                    let want = format!("{:x}", md5::Md5::digest(format!("trackgetFileUrlformat_id{}intentstreamtrack_id{}{}s3cret", q["format_id"], q["track_id"], q["request_ts"]).as_bytes()));
                    if q["request_sig"] != want {
                        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"message": "Invalid Request Signature parameter (request_sig)"})));
                    }
                    if q["format_id"] != "5" {
                        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"message": "This format is not available for this track"})));
                    }
                    (StatusCode::OK, Json(serde_json::json!({"url": "https://stream.invalid/mock"})))
                }
            }
        }));
    let server = tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    qobuz::set_api_base(&base);
    qobuz::set_player(&base);
    qobuz::set_signin_origin(&base);
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    let app = router(s.clone());
    let sign_in = |code: &str| {
        let app = app.clone();
        let code = code.to_string();
        async move { qobuz_sign_in(&app, &code).await }
    };
    let cached = || s.library.lock().unwrap().get_setting(qobuz::APP_KEY).unwrap();
    // A refused code and a free account: one look at the web player for both
    assert_eq!(sign_in("bad-code").await.0, StatusCode::BAD_GATEWAY);
    assert_eq!(sign_in("free-code").await.0, StatusCode::FORBIDDEN);
    // A busy Qobuz during the secret probe: a plain temporary error, nothing cached or kept
    busy.store(true, SeqCst);
    let (st, r) = sign_in("me-code").await;
    assert_eq!(st, StatusCode::BAD_GATEWAY, "{r}");
    assert_eq!(r["error"], "Could not reach Qobuz. Try again later.");
    assert_eq!(cached(), None);
    let (_, q) = call(&app, "GET", "/v1/sources/qobuz/unofficial", None).await;
    assert_eq!(q["signed_in"], false, "{q}");
    busy.store(false, SeqCst);
    let (st, q) = sign_in("me-code").await;
    assert_eq!(st, StatusCode::OK, "{q}");
    assert!(cached().unwrap().contains("s3cret"));
    assert_eq!(looks.load(SeqCst), 1);
    // A 400 about the track, not the app: this track fails, nothing is rediscovered, Qobuz stays on
    let req = Request::builder()
        .uri("/v1/sources/qobuz/stream/5966783")
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        app.clone().oneshot(req).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(looks.load(SeqCst), 1);
    let (_, q) = call(&app, "GET", "/v1/sources/qobuz/unofficial", None).await;
    assert_eq!(
        (q["enabled"].clone(), q["health"].clone()),
        (serde_json::json!(true), serde_json::Value::Null),
        "{q}"
    );
    server.abort();
}

#[tokio::test]
async fn qobuz_a_cut_off_or_refused_look_does_not_hold_sign_in_back() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    use md5::Digest;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let bundle = qobuz_mock_bundle(&["s3cret"]);
    let looks = Arc::new(AtomicUsize::new(0));
    let logins = Arc::new(AtomicUsize::new(0));
    let hold = Arc::new(AtomicBool::new(false));
    let held = Arc::new(tokio::sync::Notify::new());
    let refuse_app = Arc::new(AtomicBool::new(false));
    let mock = Router::new()
        .route("/login", get({
            let looks = looks.clone();
            move || async move {
                looks.fetch_add(1, SeqCst);
                "<script src=\"/resources/1.2.3-a004/bundle.js\"></script>"
            }
        }))
        .route("/resources/1.2.3-a004/bundle.js", get({
            let (hold, held) = (hold.clone(), held.clone());
            move || {
                let (bundle, hold, held) = (bundle.clone(), hold.load(SeqCst), held.clone());
                async move {
                    if hold {
                        // The bundle never comes: the sign-in waiting for it is dropped
                        held.notify_one();
                        std::future::pending::<()>().await;
                    }
                    bundle
                }
            }
        }))
        .route("/oauth/callback", get({
            let (logins, refuse_app) = (logins.clone(), refuse_app.clone());
            move |axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| {
                logins.fetch_add(1, SeqCst);
                let refuse_app = refuse_app.load(SeqCst);
                async move {
                    if refuse_app || q["private_key"] == "oldPriv" {
                        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"message": "Invalid app_id"})));
                    }
                    if q["code"] == "bad-code" {
                        return (StatusCode::NOT_FOUND, Json(serde_json::json!({"message": "refused"})));
                    }
                    (StatusCode::OK, Json(serde_json::json!({"token": "t-1"})))
                }
            }
        }))
        .route("/user/login", post(|| async {
            Json(serde_json::json!({"user_auth_token": "t-1", "user": {"id": 1, "credential": {"label": "Studio", "parameters": {"hires_streaming": true}}}}))
        }))
        .route("/track/getFileUrl", get(|axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| async move {
            let want = format!("{:x}", md5::Md5::digest(format!("trackgetFileUrlformat_id{}intentstreamtrack_id{}{}s3cret", q["format_id"], q["track_id"], q["request_ts"]).as_bytes()));
            if q["request_sig"] != want {
                return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"message": "Invalid Request Signature parameter (request_sig)"})));
            }
            (StatusCode::OK, Json(serde_json::json!({"url": "https://stream.invalid/mock"})))
        }));
    let server = tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    qobuz::set_api_base(&base);
    qobuz::set_player(&base);
    qobuz::set_signin_origin(&base);
    let sign_in = |app: &Router, code: &str| {
        let app = app.clone();
        let code = code.to_string();
        async move { qobuz_sign_in(&app, &code).await }
    };
    let cut_off = |app: &Router| {
        hold.store(true, SeqCst);
        let app = app.clone();
        let task = tokio::spawn(async move { qobuz_sign_in(&app, "ok-code").await });
        let (hold, held) = (hold.clone(), held.clone());
        async move {
            tokio::time::timeout(std::time::Duration::from_secs(10), held.notified())
                .await
                .expect("cut_off bundle request started");
            task.abort();
            assert!(task.await.unwrap_err().is_cancelled());
            hold.store(false, SeqCst);
        }
    };
    let cached = |s: &Arc<NodeState>| s.library.lock().unwrap().get_setting(qobuz::APP_KEY).unwrap();

    // Candidates found by an earlier look survive a look that is cut off: a sign-in on a node
    // with nothing cached gets them at once, one whose cached values were refused hears that
    // the look was interrupted
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    let app = router(s.clone());
    assert_eq!(sign_in(&app, "bad-code").await.0, StatusCode::BAD_GATEWAY);
    assert_eq!(looks.load(SeqCst), 1);
    s.library
        .lock()
        .unwrap()
        .set_setting(
            qobuz::APP_KEY,
            r#"{"id":"100000000","secret":"oldSecret","private_key":"oldPriv","from":"web","bundle_url":"old"}"#,
        )
        .unwrap();
    qobuz::age_discovery(std::time::Duration::from_secs(6 * 60));
    cut_off(&app).await;
    assert_eq!(looks.load(SeqCst), 2);
    let (st, r) = sign_in(&app, "me-code").await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE, "{r}");
    assert_eq!(r["error"], "Qobuz setup was interrupted. Try again in a minute.");
    assert_eq!(looks.load(SeqCst), 2);
    let other_dir = tempfile::tempdir().unwrap();
    let other = state(other_dir.path(), None).await;
    let (st, r) = sign_in(&router(other.clone()), "me@example.com").await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert!(cached(&other).unwrap().contains("s3cret"));
    assert_eq!(looks.load(SeqCst), 2);

    // With nothing found yet, a cut-off look says so plainly and holds the next one back only
    // a minute
    qobuz::forget_discovery();
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    let app = router(s.clone());
    cut_off(&app).await;
    let (st, r) = sign_in(&app, "me@example.com").await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE, "{r}");
    assert_eq!(r["error"], "Qobuz setup was interrupted. Try again in a minute.");
    assert_eq!(looks.load(SeqCst), 3);
    qobuz::age_discovery(std::time::Duration::from_secs(61));
    let (st, r) = sign_in(&app, "me@example.com").await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(looks.load(SeqCst), 4);
    assert!(cached(&s).unwrap().contains("s3cret"));

    // An app ID Qobuz refuses at sign-in is not offered again: the next sign-in says so at
    // once, and the one after the rate limit looks again
    qobuz::forget_discovery();
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    let app = router(s.clone());
    refuse_app.store(true, SeqCst);
    let (st, r) = sign_in(&app, "me@example.com").await;
    assert_eq!(st, StatusCode::BAD_GATEWAY, "{r}");
    assert!(
        r["error"].as_str().unwrap().contains("changed its web player"),
        "{r}"
    );
    assert_eq!(looks.load(SeqCst), 5);
    refuse_app.store(false, SeqCst);
    let before = logins.load(SeqCst);
    let (st, r) = sign_in(&app, "me@example.com").await;
    assert_eq!(st, StatusCode::BAD_GATEWAY, "{r}");
    assert_eq!((looks.load(SeqCst), logins.load(SeqCst)), (5, before));
    qobuz::age_discovery(std::time::Duration::from_secs(6 * 60));
    let (st, r) = sign_in(&app, "me@example.com").await;
    assert_eq!(st, StatusCode::OK, "{r}");
    assert_eq!(looks.load(SeqCst), 6);
    assert!(cached(&s).unwrap().contains("s3cret"));
    server.abort();
}

#[tokio::test]
async fn qobuz_a_stream_refresh_off_only_when_the_web_player_values_fail() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    use md5::Digest;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    // What Qobuz takes now, and what the web player offers
    let secret = Arc::new(std::sync::RwLock::new("s3cret".to_string()));
    let bundle = Arc::new(std::sync::RwLock::new(qobuz_mock_bundle(&["s3cret"])));
    let looks = Arc::new(AtomicUsize::new(0));
    let asked = Arc::new(AtomicUsize::new(0));
    let down = Arc::new(AtomicBool::new(false));
    let mock = Router::new()
        .route("/login", get({
            let looks = looks.clone();
            move || async move {
                looks.fetch_add(1, SeqCst);
                "<script src=\"/resources/1.2.3-a004/bundle.js\"></script>"
            }
        }))
        .route("/resources/1.2.3-a004/bundle.js", get({
            let (bundle, down) = (bundle.clone(), down.clone());
            move || {
                let (bundle, down) = (bundle.read().unwrap().clone(), down.load(SeqCst));
                async move {
                    if down {
                        Err(StatusCode::SERVICE_UNAVAILABLE)
                    } else {
                        Ok(bundle)
                    }
                }
            }
        }))
        .route("/oauth/callback", get(|| async {
            Json(serde_json::json!({"token": "t-1"}))
        }))
        .route("/user/login", post(|| async {
            Json(serde_json::json!({"user_auth_token": "t-1", "user": {"id": 1, "credential": {"label": "Studio", "parameters": {"hires_streaming": true}}}}))
        }))
        .route("/track/getFileUrl", get({
            let (secret, asked, file_base) = (secret.clone(), asked.clone(), base.clone());
            move |headers: HeaderMap, axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| {
                asked.fetch_add(1, SeqCst);
                let (secret, base) = (secret.read().unwrap().clone(), file_base.clone());
                async move {
                    assert!(headers["user-agent"].to_str().unwrap().contains("Firefox"), "Qobuz gets the browser User-Agent");
                    let want = format!("{:x}", md5::Md5::digest(format!("trackgetFileUrlformat_id{}intentstreamtrack_id{}{}{secret}", q["format_id"], q["track_id"], q["request_ts"]).as_bytes()));
                    // Track 7 is refused with a signature 400 whatever it is signed with
                    if q["request_sig"] != want || q["track_id"] == "7" {
                        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"message": "Invalid Request Signature parameter (request_sig)"})));
                    }
                    (StatusCode::OK, Json(serde_json::json!({"url": format!("{base}/file.flac")})))
                }
            }
        }))
        .route("/file.flac", get(|| async { "synthetic audio" }));
    let server = tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    qobuz::set_api_base(&base);
    qobuz::set_player(&base);
    qobuz::set_signin_origin(&base);
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    let app = router(s.clone());
    let (st, q) = qobuz_sign_in(&app, "ok-code").await;
    assert_eq!(st, StatusCode::OK, "{q}");
    assert_eq!(looks.load(SeqCst), 1);
    let stream = |id: &str| {
        let app = app.clone();
        let req = Request::builder()
            .uri(format!("/v1/sources/qobuz/stream/{id}"))
            .body(Body::empty())
            .unwrap();
        async move { app.oneshot(req).await.unwrap().status() }
    };
    let mode = || {
        let app = app.clone();
        async move {
            let (_, q) = call(&app, "GET", "/v1/sources/qobuz/unofficial", None).await;
            (
                q["enabled"].as_bool().unwrap(),
                q["health"]["detail"].as_str().unwrap_or("").to_string(),
            )
        }
    };
    let switch_on = || {
        let app = app.clone();
        async move {
            let (st, _) = call(
                &app,
                "PUT",
                "/v1/sources/qobuz/unofficial",
                Some(serde_json::json!({"enabled": true})),
            )
            .await;
            assert_eq!(st, StatusCode::OK);
        }
    };
    // Qobuz rotates its secret while its web player can't be reached: the stream fails for
    // now (503, not "no such track") and the source stays on
    *secret.write().unwrap() = "newSecret".into();
    down.store(true, SeqCst);
    qobuz::age_discovery(std::time::Duration::from_secs(6 * 60));
    assert_eq!(stream("5966783").await, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(looks.load(SeqCst), 2);
    assert_eq!(mode().await, (true, String::new()));
    // Within the minute after that, no look and no probe of the candidates found before:
    // still 503, and the source stays on
    down.store(false, SeqCst);
    let before = asked.load(SeqCst);
    assert_eq!(stream("5966783").await, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(asked.load(SeqCst), before + 1);
    assert_eq!(looks.load(SeqCst), 2);
    assert_eq!(mode().await, (true, String::new()));
    // A look that reaches the web player finds only the old values: Qobuz refuses them all,
    // so the source switches off and says why
    qobuz::age_discovery(std::time::Duration::from_secs(61));
    assert_eq!(stream("5966783").await, StatusCode::BAD_GATEWAY);
    assert_eq!(looks.load(SeqCst), 3);
    let (on, why) = mode().await;
    assert!(!on && why.contains("web player"), "{why}");
    // Those candidates are not probed again until a new look: one ask, the stream's own
    switch_on().await;
    let before = asked.load(SeqCst);
    assert_eq!(stream("5966783").await, StatusCode::BAD_GATEWAY);
    assert_eq!(asked.load(SeqCst), before + 1);
    assert_eq!(looks.load(SeqCst), 3);
    // A new look finds values that work for the probe, but this track's stream still answers
    // a signature 400 with them: the source switches off
    *bundle.write().unwrap() = qobuz_mock_bundle(&["newSecret"]);
    qobuz::age_discovery(std::time::Duration::from_secs(6 * 60));
    switch_on().await;
    assert_eq!(stream("7").await, StatusCode::BAD_GATEWAY);
    assert_eq!(looks.load(SeqCst), 4);
    let (on, why) = mode().await;
    assert!(!on && why.contains("refused the app secret"), "{why}");
    let cached = s
        .library
        .lock()
        .unwrap()
        .get_setting(qobuz::APP_KEY)
        .unwrap()
        .unwrap();
    assert!(cached.contains("newSecret"));
    // The refreshed values play every other track
    switch_on().await;
    assert_eq!(stream("5966783").await, StatusCode::OK);
    assert!(mode().await.0);
    server.abort();
}

#[tokio::test]
async fn qobuz_a_400_not_about_the_app_fails_only_that_sign_in() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    use md5::Digest;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let bundle = qobuz_mock_bundle(&["s3cret"]);
    let looks = Arc::new(AtomicUsize::new(0));
    let mock = Router::new()
        .route("/login", get({
            let looks = looks.clone();
            move || async move {
                looks.fetch_add(1, SeqCst);
                "<script src=\"/resources/1.2.3-a004/bundle.js\"></script>"
            }
        }))
        .route("/resources/1.2.3-a004/bundle.js", get(move || { let bundle = bundle.clone(); async move { bundle } }))
        .route("/oauth/callback", get(|axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| async move {
            let token = match q["code"].as_str() {
                "typo-code" => "t-typo",
                "anna-code" => "t-anna",
                "odd-code" => "t-odd",
                _ => "t-owner",
            };
            Json(serde_json::json!({"token": token}))
        }))
        .route("/user/login", post(|headers: HeaderMap| async move {
            let token = headers.get("x-user-auth-token").and_then(|v| v.to_str().ok()).unwrap_or("t-owner");
            if token == "t-typo" {
                return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"message": "Invalid parameter"})));
            }
            (StatusCode::OK, Json(serde_json::json!({"user_auth_token": token, "user": {"id": 1, "credential": {"label": "Studio", "parameters": {"hires_streaming": true}}}})))
        }))
        .route("/track/getFileUrl", get(|headers: HeaderMap, axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| async move {
            if headers["x-user-auth-token"] == "t-odd" {
                return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"message": "Something about this account"})));
            }
            let want = format!("{:x}", md5::Md5::digest(format!("trackgetFileUrlformat_id{}intentstreamtrack_id{}{}s3cret", q["format_id"], q["track_id"], q["request_ts"]).as_bytes()));
            if q["request_sig"] != want {
                return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"message": "Invalid Request Signature parameter (request_sig)"})));
            }
            (StatusCode::OK, Json(serde_json::json!({"url": "https://stream.invalid/mock"})))
        }));
    let server = tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    qobuz::set_api_base(&base);
    qobuz::set_player(&base);
    qobuz::set_signin_origin(&base);
    let dir = tempfile::tempdir().unwrap();
    let (s, anna, _) = two_people_node(dir.path(), "http://127.0.0.1:9").await;
    s.library
        .lock()
        .unwrap()
        .set_setting(accounts::SOURCE_POLICY_KEY, "own")
        .unwrap();
    let app = router(s.clone());
    let anna_token = accounts::mint(&s, anna).unwrap();
    let sign_in = |token: &str, code: &str| {
        let (app, token, code) = (app.clone(), token.to_string(), code.to_string());
        async move { qobuz_sign_in_as(&app, Some(&token), &code).await }
    };
    let cached = |s: &Arc<NodeState>| s.library.lock().unwrap().get_setting(qobuz::APP_KEY).unwrap();
    let refused = "Qobuz refused this sign-in. Try again.";
    let no_stream = "Qobuz would not stream for this account. Try again later.";
    // The owner's sign-in gets a 400 that is not about the app: theirs alone fails, and Anna's
    // right after it works with what the same look found
    let (st, q) = sign_in("s3cret", "typo-code").await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{q}");
    assert_eq!(q["error"], refused);
    assert_eq!(looks.load(SeqCst), 1);
    let (st, q) = sign_in(&anna_token, "anna-code").await;
    assert_eq!(st, StatusCode::OK, "{q}");
    assert_eq!(looks.load(SeqCst), 1);
    let app_values = cached(&s).unwrap();
    assert!(app_values.contains("s3cret"));
    // With values cached: the same 400 at sign-in, or a probe 400 that is not about the app,
    // changes nothing for anyone
    for (code, status, error) in [
        ("typo-code", StatusCode::BAD_REQUEST, refused),
        ("odd-code", StatusCode::BAD_GATEWAY, no_stream),
    ] {
        let (st, q) = sign_in("s3cret", code).await;
        assert_eq!(st, status, "{q}");
        assert_eq!(q["error"], error);
    }
    let (st, q) = sign_in(&anna_token, "anna-code").await;
    assert_eq!(st, StatusCode::OK, "{q}");
    assert_eq!(cached(&s).unwrap(), app_values);
    assert_eq!(looks.load(SeqCst), 1);
    // On a node with nothing cached, a probe 400 that is not about the app fails only that
    // sign-in: the candidates are not refused, the next sign-in uses them
    let other_dir = tempfile::tempdir().unwrap();
    let other = state(other_dir.path(), None).await;
    let other_app = router(other.clone());
    let (st, q) = qobuz_sign_in(&other_app, "odd-code").await;
    assert_eq!(st, StatusCode::BAD_GATEWAY, "{q}");
    assert_eq!(q["error"], no_stream);
    assert_eq!(cached(&other), None);
    let (st, q) = qobuz_sign_in(&other_app, "me-code").await;
    assert_eq!(st, StatusCode::OK, "{q}");
    assert!(cached(&other).unwrap().contains("s3cret"));
    assert_eq!(looks.load(SeqCst), 1);
    let owner = s.library.lock().unwrap().get_setting(qobuz::STATE_KEY).unwrap();
    assert!(owner.is_none_or(|st| !st.contains("t-owner") && !st.contains("t-odd")));
    server.abort();
}

#[tokio::test]
async fn qobuz_cached_values_qobuz_retired_with_an_unexpected_400_do_not_block_sign_in() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    use md5::Digest;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let bundle = qobuz_mock_bundle(&["s3cret"]);
    let looks = Arc::new(AtomicUsize::new(0));
    let sig = |q: &std::collections::HashMap<String, String>, secret: &str| {
        format!(
            "{:x}",
            md5::Md5::digest(
                format!(
                    "trackgetFileUrlformat_id{}intentstreamtrack_id{}{}{secret}",
                    q["format_id"], q["track_id"], q["request_ts"]
                )
                .as_bytes()
            )
        )
    };
    let mock = Router::new()
        .route("/login", get({
            let looks = looks.clone();
            move || async move {
                looks.fetch_add(1, SeqCst);
                "<script src=\"/resources/1.2.3-a004/bundle.js\"></script>"
            }
        }))
        .route("/resources/1.2.3-a004/bundle.js", get(move || { let bundle = bundle.clone(); async move { bundle } }))
        .route("/oauth/callback", get(|headers: HeaderMap, axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| async move {
            // A retired app ID gets a 400 that says nothing
            if headers.get("x-app-id").and_then(|v| v.to_str().ok()) == Some("999999999") {
                return (StatusCode::BAD_REQUEST, Json(serde_json::json!({})));
            }
            let tok = if q["code"] == "typo-code" { "t-typo" } else { "t-1" };
            (StatusCode::OK, Json(serde_json::json!({"token": tok})))
        }))
        .route("/user/login", post(|headers: HeaderMap| async move {
            if headers.get("x-user-auth-token").and_then(|v| v.to_str().ok()) == Some("t-typo") {
                return (StatusCode::BAD_REQUEST, Json(serde_json::json!({})));
            }
            (StatusCode::OK, Json(serde_json::json!({"user_auth_token": "t-1", "user": {"id": 1, "credential": {"label": "Studio", "parameters": {"hires_streaming": true}}}})))
        }))
        .route("/track/getFileUrl", get(move |axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| async move {
            if q["request_sig"] == sig(&q, "s3cret") {
                return (StatusCode::OK, Json(serde_json::json!({"url": "https://stream.invalid/mock"})));
            }
            // A retired secret refused in words that are not about the signature
            if q["request_sig"] == sig(&q, "oldSecret") {
                return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"message": "Not permitted"})));
            }
            (StatusCode::BAD_REQUEST, Json(serde_json::json!({"message": "Invalid Request Signature parameter (request_sig)"})))
        }));
    let server = tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    qobuz::set_api_base(&base);
    qobuz::set_player(&base);
    qobuz::set_signin_origin(&base);
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    let app = router(s.clone());
    let sign_in = |code: &str| {
        let app = app.clone();
        let code = code.to_string();
        async move { qobuz_sign_in(&app, &code).await }
    };
    let cache = |values: &str| {
        s.library
            .lock()
            .unwrap()
            .set_setting(qobuz::APP_KEY, values)
            .unwrap()
    };
    let cached = || {
        s.library
            .lock()
            .unwrap()
            .get_setting(qobuz::APP_KEY)
            .unwrap()
            .unwrap()
    };

    // The cached app ID's `oauth/callback` answers `400 {}`: the web player's candidate works, the
    // sign-in succeeds and caches it
    cache(
        r#"{"id":"999999999","secret":"s3cret","private_key":"mockPrivKey1","from":"web","bundle_url":"old"}"#,
    );
    let (st, q) = sign_in("me-code").await;
    assert_eq!(st, StatusCode::OK, "{q}");
    assert_eq!(looks.load(SeqCst), 1);
    let app_values = cached();
    assert!(
        app_values.contains("100000000") && app_values.contains("s3cret"),
        "{app_values}"
    );

    // A 400 that the web player's values get too is this person's own: it stands, nothing is
    // refused or looked at again, and the next sign-in works
    let (st, q) = sign_in("typo-code").await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{q}");
    assert_eq!(q["error"], "Qobuz refused this sign-in. Try again.");
    assert_eq!(looks.load(SeqCst), 1);
    assert_eq!(cached(), app_values);
    let (st, q) = sign_in("me-code").await;
    assert_eq!(st, StatusCode::OK, "{q}");

    // The cached secret's stream check answers a 400 not about the signature: the web
    // player's other secret is tried and cached
    cache(
        r#"{"id":"100000000","secret":"oldSecret","private_key":"mockPrivKey1","from":"web","bundle_url":"old"}"#,
    );
    let (st, q) = sign_in("me-code").await;
    assert_eq!(st, StatusCode::OK, "{q}");
    assert_eq!(looks.load(SeqCst), 1);
    assert!(cached().contains("s3cret"));
    server.abort();
}

/// The node's Qobuz route (the web page's zone, and the app's player as a speaker of the node):
/// a song is fetched at full speed however slowly its player reads it, so the next song's early
/// ask (`x-pm-ahead`, the app's gapless next song) gets the account's turn once the song before
/// is in, long before that song is played; Qobuz never sends two files to the account at once; and
/// a song started by hand starts with its first part, not after the whole track or a wait.
#[tokio::test]
async fn qobuz_the_next_songs_early_ask_is_answered_while_the_song_before_still_plays() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    use md5::Digest;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    // Files Qobuz is sending now, and the most at once
    let (now, most) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let mock = Router::new()
        .route("/login", get(|| async { "<script src=\"/resources/1.2.3-a004/bundle.js\"></script>" }))
        .route("/resources/1.2.3-a004/bundle.js", get(|| async { qobuz_mock_bundle(&["s3cret"]) }))
        .route("/oauth/callback", get(|| async { Json(serde_json::json!({"token": "t-1"})) }))
        .route("/user/login", post(|| async {
            Json(serde_json::json!({"user_auth_token": "t-1", "user": {"id": 1, "credential": {"label": "Studio", "parameters": {"hires_streaming": true}}}}))
        }))
        .route("/track/getFileUrl", get({
            let file_base = base.clone();
            move |axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| {
                let base = file_base.clone();
                async move {
                    let want = format!("{:x}", md5::Md5::digest(format!("trackgetFileUrlformat_id{}intentstreamtrack_id{}{}s3cret", q["format_id"], q["track_id"], q["request_ts"]).as_bytes()));
                    assert_eq!(q["request_sig"], want);
                    Json(serde_json::json!({"url": format!("{base}/file/{}", q["track_id"])}))
                }
            }
        }))
        // 16 MiB in 64 KiB parts, a little apart (more than the sockets hold; about a second in all;
        // song 103 about five seconds)
        .route("/file/{id}", get({
            let (now, most) = (now.clone(), most.clone());
            move |Path(id): Path<String>| {
                let (now, most) = (now.clone(), most.clone());
                let gap = if id == "103" { 20 } else { 5 };
                async move {
                    let n = now.fetch_add(1, SeqCst) + 1;
                    most.fetch_max(n, SeqCst);
                    let parts = futures_util::stream::unfold(0usize, move |i| {
                        let now = now.clone();
                        async move {
                            if i == 256 {
                                return None;
                            }
                            tokio::time::sleep(std::time::Duration::from_millis(gap)).await;
                            // (the last part handed over: this file is sent, its reader has it all)
                            if i == 255 {
                                now.fetch_sub(1, SeqCst);
                            }
                            Some((Ok::<_, std::convert::Infallible>(bytes::Bytes::from(vec![b'x'; 64 << 10])), i + 1))
                        }
                    });
                    axum::response::Response::builder()
                        .header("content-length", (256usize * (64 << 10)).to_string())
                        .body(Body::from_stream(parts))
                        .unwrap()
                }
            }
        }));
    let server = tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    qobuz::set_api_base(&base);
    qobuz::set_player(&base);
    qobuz::set_signin_origin(&base);
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    let app = router(s.clone());
    let (st, q) = qobuz_sign_in(&app, "ok-code").await;
    assert_eq!(st, StatusCode::OK, "{q}");
    let ask = |id: &str, ahead: bool| {
        let mut req = Request::builder().uri(format!("/v1/sources/qobuz/stream/{id}"));
        if ahead {
            req = req.header("x-pm-ahead", "1");
        }
        app.clone().oneshot(req.body(Body::empty()).unwrap())
    };
    // The song playing: answered, its body read only a little (a player at playback pace)
    let first = ask("101", false).await.unwrap();
    assert_eq!(first.status(), StatusCode::OK);
    let mut playing = first.into_body().into_data_stream();
    use futures_util::StreamExt;
    assert!(playing.next().await.is_some());
    // The next song's early ask, while the song before still plays: answered in seconds
    let next = tokio::time::timeout(std::time::Duration::from_secs(15), ask("102", true))
        .await
        .expect("the next song's early ask is answered while the song before plays")
        .unwrap();
    assert_eq!(next.status(), StatusCode::OK);
    let body = next.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(body.len(), 256 * (64 << 10));
    assert_eq!(most.load(SeqCst), 1, "one file at a time for the account");
    drop(playing);
    // A song started by hand starts as soon as its first part is in, with its length (no wait
    // for more of it), and comes whole
    let started = std::time::Instant::now();
    let slow = tokio::time::timeout(std::time::Duration::from_secs(2), ask("103", false))
        .await
        .expect("a song started by hand starts at once")
        .unwrap();
    assert!(started.elapsed() < std::time::Duration::from_secs(2));
    assert_eq!(slow.status(), StatusCode::OK);
    assert_eq!(slow.headers()["content-length"], (256 * (64 << 10)).to_string());
    assert_eq!(slow.headers()["accept-ranges"], "bytes");
    let body = slow.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(body.len(), 256 * (64 << 10));
    server.abort();
}

/// A person's songs under way have a limit: with this song and the next on three devices, a
/// seventh asked for ahead is answered 503 with `Retry-After` and asks Qobuz nothing; a song joined
/// under way takes no more room; a paused player keeps its song to the end; and a song given up
/// makes room.
#[tokio::test(flavor = "multi_thread")]
async fn qobuz_songs_under_way_have_a_limit_for_each_person() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    use futures_util::StreamExt;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    use std::time::Duration;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let asked = Arc::new(AtomicUsize::new(0));
    // Songs come one after another; each stops after its first part until `go`
    let (go, going) = tokio::sync::watch::channel(false);
    let mock = Router::new()
        .route("/login", get(|| async { "<script src=\"/resources/1.2.3-a004/bundle.js\"></script>" }))
        .route("/resources/1.2.3-a004/bundle.js", get(|| async { qobuz_mock_bundle(&["s3cret"]) }))
        .route("/oauth/callback", get(|| async { Json(serde_json::json!({"token": "t-1"})) }))
        .route("/user/login", post(|| async {
            Json(serde_json::json!({"user_auth_token": "t-1", "user": {"id": 1222, "credential": {"label": "Studio", "parameters": {"hires_streaming": true}}}}))
        }))
        .route("/track/getFileUrl", get({
            let (file_base, asked) = (base.clone(), asked.clone());
            move |axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| {
                let base = file_base.clone();
                // (the sign-in's own probe of the app is not a song of this test)
                if q["track_id"].starts_with("12220") {
                    asked.fetch_add(1, SeqCst);
                }
                async move { Json(serde_json::json!({"url": format!("{base}/file/{}", q["track_id"])})) }
            }
        }))
        .route("/file/{id}", get(move |Path(_): Path<String>| {
            let going = going.clone();
            async move {
                let parts = futures_util::stream::unfold((0usize, going), |(i, mut going)| async move {
                    if i == 4 {
                        return None;
                    }
                    if i > 0 {
                        going.wait_for(|g| *g).await.ok()?;
                    }
                    Some((Ok::<_, std::convert::Infallible>(bytes::Bytes::from(vec![i as u8; 64 << 10])), (i + 1, going)))
                });
                axum::response::Response::builder()
                    .header("content-length", (4usize * (64 << 10)).to_string())
                    .body(Body::from_stream(parts))
                    .unwrap()
            }
        }));
    let server = tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    qobuz::set_api_base(&base);
    qobuz::set_player(&base);
    qobuz::set_signin_origin(&base);
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    let app = router(s.clone());
    let (st, q) = qobuz_sign_in(&app, "ok-code").await;
    assert_eq!(st, StatusCode::OK, "{q}");
    let ask = |n: usize, ahead: bool| {
        let mut req = Request::builder().uri(format!("/v1/sources/qobuz/stream/12220{n}"));
        if ahead {
            req = req.header("x-pm-ahead", "1");
        }
        let app = app.clone();
        tokio::spawn(async move { app.oneshot(req.body(Body::empty()).unwrap()).await.unwrap() })
    };
    // One song playing (its player paused after the first part), five more waiting their turn
    let first = ask(1, false).await.unwrap();
    assert_eq!(first.status(), StatusCode::OK);
    let mut paused = first.into_body().into_data_stream();
    let begun = paused.next().await.unwrap().unwrap().len();
    let waiting: Vec<_> = (2..=6).map(|n| ask(n, true)).collect();
    while s.streams.places_taken() < 6 {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let refused = tokio::time::timeout(Duration::from_secs(10), ask(7, true))
        .await
        .expect("a seventh song is answered, not left waiting")
        .unwrap();
    assert_eq!(refused.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(refused.headers().contains_key("retry-after"));
    assert_eq!(asked.load(SeqCst), 1, "only the first song was asked for so far");
    // The song playing, asked for again (another device, a player that lost its connection)
    let again = tokio::time::timeout(Duration::from_secs(2), ask(1, false))
        .await
        .expect("a song under way is joined at once")
        .unwrap();
    assert_eq!(again.status(), StatusCode::OK);
    // One given up makes room for another
    let mut waiting = waiting;
    waiting.pop().unwrap().abort();
    let next = ask(8, true);
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert!(!next.is_finished(), "it waits its turn now, with a place");
    // The paused player goes on: every byte of its song is there
    go.send(true).unwrap();
    let mut n = begun;
    while let Some(part) = paused.next().await {
        n += part.unwrap().len();
    }
    assert_eq!(n, 4 * (64 << 10), "the paused song plays to its end");
    for w in waiting.into_iter().chain([next]) {
        let r = tokio::time::timeout(Duration::from_secs(20), w)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(
            r.into_body().collect().await.unwrap().to_bytes().len(),
            4 * (64 << 10)
        );
    }
    // With every other place taken, the owner's song still plays
    drop(again);
    let _others = s.streams.full_but_for_the_owner().await;
    assert_eq!(ask(9, false).await.unwrap().status(), StatusCode::OK);
    server.abort();
}

#[tokio::test(flavor = "multi_thread")]
async fn qobuz_fast_clicks_in_a_browser_replace_previous_downloads_and_keep_one_per_account() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    use std::time::Duration;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let track_data = Arc::new(vec![0x5Au8; 640 * 1024]);
    let full_len = track_data.len();
    let peak = Arc::new(AtomicUsize::new(0));
    let active = Arc::new(AtomicUsize::new(0));
    let asked = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let finished = Arc::new(std::sync::Mutex::new(Vec::<(String, usize)>::new()));
    let (asked_ref, base_ref) = (asked.clone(), base.clone());
    let (td_ref, act_ref, pk_ref, fin_ref) =
        (track_data.clone(), active.clone(), peak.clone(), finished.clone());
    let mock = Router::new()
        .route("/login", get(|| async { "<script src=\"/resources/1.2.3-a004/bundle.js\"></script>" }))
        .route("/resources/1.2.3-a004/bundle.js", get(|| async { qobuz_mock_bundle(&["s3cret"]) }))
        .route("/oauth/callback", get(|| async { Json(serde_json::json!({"token": "t-fast"})) }))
        .route("/user/login", post(|| async {
            Json(serde_json::json!({"user_auth_token": "t-fast", "user": {"id": 1223, "credential": {"label": "Studio", "parameters": {"hires_streaming": true}}}}))
        }))
        .route("/track/getFileUrl", get(move |axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| {
            let tid = q.get("track_id").cloned().unwrap_or_default();
            if tid != "521578" {
                asked_ref.lock().unwrap().push(tid.clone());
            }
            let b = base_ref.clone();
            async move { Json(serde_json::json!({"url": format!("{b}/file/{tid}")})) }
        }))
        .route("/file/{id}", get(move |Path(id): Path<String>| {
            let (td, act, pk, fin) = (
                td_ref.clone(),
                act_ref.clone(),
                pk_ref.clone(),
                fin_ref.clone(),
            );
            async move {
                let cur = act.fetch_add(1, SeqCst) + 1;
                pk.fetch_max(cur, SeqCst);
                struct DropGuard {
                    id: String,
                    sent: Arc<AtomicUsize>,
                    act: Arc<AtomicUsize>,
                    fin: Arc<std::sync::Mutex<Vec<(String, usize)>>>,
                }
                impl Drop for DropGuard {
                    fn drop(&mut self) {
                        self.act.fetch_sub(1, SeqCst);
                        self.fin
                            .lock()
                            .unwrap()
                            .push((self.id.clone(), self.sent.load(SeqCst)));
                    }
                }
                let sent = Arc::new(AtomicUsize::new(0));
                let guard = Arc::new(DropGuard {
                    id,
                    sent: sent.clone(),
                    act,
                    fin,
                });
                let parts = futures_util::stream::unfold((0usize, td, sent, guard), |(off, td, sent, guard)| async move {
                    if off >= td.len() {
                        return None;
                    }
                    tokio::time::sleep(Duration::from_millis(60)).await;
                    let end = (off + 32 * 1024).min(td.len());
                    sent.fetch_add(end - off, SeqCst);
                    Some((
                        Ok::<_, std::convert::Infallible>(bytes::Bytes::copy_from_slice(&td[off..end])),
                        (end, td, sent, guard),
                    ))
                });
                axum::response::Response::builder()
                    .header("content-length", full_len.to_string())
                    .header("content-type", "audio/flac")
                    .body(Body::from_stream(parts))
                    .unwrap()
            }
        }));
    let server = tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    qobuz::set_api_base(&base);
    qobuz::set_player(&base);
    qobuz::set_signin_origin(&base);
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    let app = router(s.clone());
    let (st, q) = qobuz_sign_in(&app, "ok-code").await;
    assert_eq!(st, StatusCode::OK, "{q}");

    let mut handles = Vec::new();
    for (wait, seq, id) in [(0u64, 1u64, 122301u32), (180, 2, 122302), (180, 3, 122303)] {
        if wait > 0 {
            tokio::time::sleep(Duration::from_millis(wait)).await;
        }
        let app2 = app.clone();
        handles.push(tokio::spawn(async move {
            let req = Request::builder()
                .uri(format!("/v1/sources/qobuz/stream/{id}?pmp=br-q&pms={seq}"))
                .body(Body::empty())
                .unwrap();
            let resp = app2.oneshot(req).await.unwrap();
            let st = resp.status();
            let bytes = resp.into_body().collect().await.unwrap().to_bytes().len();
            (id, st, bytes)
        }));
    }
    // Stale lower sequence for same player is rejected with 409 Conflict once seq 3 has arrived.
    for _ in 0..40 {
        if asked.lock().unwrap().iter().any(|id| id == "122303") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let stale = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/v1/sources/qobuz/stream/122302?pmp=br-q&pms=2")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(stale.status(), StatusCode::CONFLICT);

    let last = handles.pop().unwrap().await.unwrap();
    assert_eq!(last, (122303, StatusCode::OK, full_len));
    for h in handles {
        let _ = h.await;
    }
    assert_eq!(peak.load(SeqCst), 1, "at most 1 Qobuz download at once");
    for (id, bytes) in finished.lock().unwrap().iter() {
        if id != "122303" {
            assert!(
                *bytes < full_len / 2,
                "replaced Qobuz track {id} should abort early ({bytes} of {full_len})"
            );
        }
    }
    server.abort();
}

#[tokio::test]
async fn qobuz_browser_oauth_and_retired_login_smoke() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    use md5::Digest;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
    qobuz::forget_discovery();

    let expected_key = Arc::new(std::sync::RwLock::new("keyOld".to_string()));
    let bundle = Arc::new(std::sync::RwLock::new(qobuz_mock_bundle_with_key(
        &["s3cret"],
        "keyOld",
    )));
    let hits = Arc::new(AtomicUsize::new(0));
    let ended = Arc::new(AtomicBool::new(false));
    let flac = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-audio/tests/fixtures/60_mono_audio.flac"
    ))
    .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let stream_base = base.clone();
    let mock = Router::new()
        .route("/login", get({
            let hits = hits.clone();
            move || {
                hits.fetch_add(1, SeqCst);
                async { "<script src=\"/resources/1.2.3-a004/bundle.js\"></script>" }
            }
        }))
        .route("/resources/1.2.3-a004/bundle.js", get({
            let bundle = bundle.clone();
            move || async move { bundle.read().unwrap().clone() }
        }))
        .route("/oauth/callback", get({
            let expected_key = expected_key.clone();
            let hits = hits.clone();
            move |axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| {
                hits.fetch_add(1, SeqCst);
                let want = expected_key.read().unwrap().clone();
                async move {
                    if q["private_key"] != want {
                        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"message": "Invalid private_key"})));
                    }
                    match q["code"].as_str() {
                        "refused" => (StatusCode::NOT_FOUND, Json(serde_json::json!({"message": "bad code"}))),
                        "anna-code" => (StatusCode::OK, Json(serde_json::json!({"token": "t-anna"}))),
                        _ => (StatusCode::OK, Json(serde_json::json!({"token": "t-owner"}))),
                    }
                }
            }
        }))
        .route("/user/login", post({
            let hits = hits.clone();
            move |headers: HeaderMap| {
                hits.fetch_add(1, SeqCst);
                async move {
                    let tok = headers.get("x-user-auth-token").and_then(|v| v.to_str().ok()).unwrap_or("t-owner");
                    let id = if tok == "t-anna" { 2 } else { 1 };
                    Json(serde_json::json!({"user_auth_token": tok, "user": {"id": id, "display_name": id.to_string(), "credential": {"label": "Studio", "parameters": {"hires_streaming": true}}}}))
                }
            }
        }))
        .route("/catalog/search", get({
            let ended = ended.clone();
            let hits = hits.clone();
            move || {
                hits.fetch_add(1, SeqCst);
                let is_ended = ended.load(SeqCst);
                async move {
                    if is_ended {
                        return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({"message": "Invalid user auth token"})));
                    }
                    (StatusCode::OK, Json(serde_json::json!({"albums": {"items": []}, "tracks": {"items": []}, "artists": {"items": []}})))
                }
            }
        }))
        .route("/track/getFileUrl", get({
            let ended = ended.clone();
            let hits = hits.clone();
            let stream_base = stream_base.clone();
            move |axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| {
                hits.fetch_add(1, SeqCst);
                let is_ended = ended.load(SeqCst);
                let stream_base = stream_base.clone();
                async move {
                    if is_ended {
                        return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({"message": "Invalid user auth token"})));
                    }
                    let want = format!("{:x}", md5::Md5::digest(format!("trackgetFileUrlformat_id{}intentstreamtrack_id{}{}s3cret", q["format_id"], q["track_id"], q["request_ts"]).as_bytes()));
                    if q["request_sig"] != want {
                        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"message": "Invalid Request Signature parameter (request_sig)"})));
                    }
                    (StatusCode::OK, Json(serde_json::json!({"url": format!("{stream_base}/file.flac")})))
                }
            }
        }))
        .route("/file.flac", get({ let flac = flac.clone(); move || async move { flac.clone() } }));
    let server = tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    qobuz::set_api_base(&base);
    qobuz::set_player(&base);
    qobuz::set_signin_origin(&base);

    let dir = tempfile::tempdir().unwrap();
    let (s, anna, _) = two_people_node(dir.path(), "http://127.0.0.1:9").await;
    s.library
        .lock()
        .unwrap()
        .set_setting(accounts::SOURCE_POLICY_KEY, "own")
        .unwrap();
    let app = router(s.clone());
    let anna_token = accounts::mint(&s, anna).unwrap();

    // 1. Old password route answers 410 Gone without contacting Qobuz at all.
    let before = hits.load(SeqCst);
    let (st, r, _) = send_as(
        &app,
        "POST",
        "/v1/sources/qobuz/unofficial/login",
        Some("s3cret"),
        &[],
        Some(serde_json::json!({"email": "me@example.com", "password": "secret"})),
    )
    .await;
    assert_eq!(st, StatusCode::GONE, "{r}");
    assert_eq!(r["error"], qobuz::retired_login_error().message);
    assert_eq!(hits.load(SeqCst), before);

    // 2. Two people start browser sign-in concurrently; authorize URL contains ext_app_id & nonce.
    let (st, o_start, _) = qobuz_start(&app, Some("s3cret"), false).await;
    assert_eq!(st, StatusCode::OK, "{o_start}");
    let o_url = o_start["url"].as_str().unwrap();
    assert!(o_url.starts_with(&format!("{base}/signin/oauth?ext_app_id=100000000")));
    let o_redir = qobuz_redirect_url(o_url);

    let (st, a_start, a_cookie) = qobuz_start(&app, Some(&anna_token), false).await;
    assert_eq!(st, StatusCode::OK, "{a_start}");
    let a_redir = qobuz_redirect_url(a_start["url"].as_str().unwrap());
    let a_cookie = a_cookie.expect("listener login cookie set");

    // 3. Wrong nonce, foreign caller, missing cookie, and reused nonce all change nothing.
    let wrong_cb = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/qobuz/callback/wrongnonce123?code_autorisation=ok-code")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(wrong_cb.status(), StatusCode::SEE_OTHER);
    assert!(wrong_cb.headers()["location"]
        .to_str()
        .unwrap()
        .contains("qobuz=error"));

    // Foreign caller pasting Anna's URL is refused without leaking or consuming Anna's nonce.
    let (st, _) = qobuz_finish_paste(&app, Some("s3cret"), &a_redir, "anna-code").await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Callback for Anna without her listener cookie fails.
    let a_path = url::Url::parse(&a_redir).unwrap().path().to_string();
    let no_cookie_cb = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("{a_path}?code_autorisation=anna-code"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(no_cookie_cb.status(), StatusCode::FORBIDDEN);
    let html = no_cookie_cb.into_body().collect().await.unwrap().to_bytes();
    assert!(String::from_utf8_lossy(&html).contains("started in another browser"));
    // It isn't used up by that: her own browser still finishes it, once.
    let own_cb = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("{a_path}?code_autorisation=anna-code"))
                .header("cookie", &a_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(own_cb.headers()["location"], "/?qobuz=signed_in");
    let reuse_cb = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("{a_path}?code_autorisation=anna-code"))
                .header("cookie", &a_cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(reuse_cb.status(), StatusCode::SEE_OTHER);
    assert!(reuse_cb.headers()["location"]
        .to_str()
        .unwrap()
        .contains("qobuz=error"));

    // Expired nonce (> 10 minutes) changes nothing.
    qobuz::age_pending(std::time::Duration::from_secs(11 * 60));
    let o_path = url::Url::parse(&o_redir).unwrap().path().to_string();
    let exp_cb = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("{o_path}?code_autorisation=ok-code"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(exp_cb.status(), StatusCode::SEE_OTHER);
    assert!(exp_cb.headers()["location"]
        .to_str()
        .unwrap()
        .contains("qobuz=error"));
    let (_, q, _) = send_as(
        &app,
        "GET",
        "/v1/sources/qobuz/unofficial",
        Some("s3cret"),
        &[],
        None,
    )
    .await;
    assert_eq!(q["signed_in"], false);

    // 4. Both Owner (browser redirect) and Anna (with listener cookie, in_app HTML) finish cleanly,
    // and in_app listener missing the WebView cookie preserves her nonce for paste-back.
    let (_, o_start2, _) = qobuz_start(&app, Some("s3cret"), false).await;
    let o_path2 = url::Url::parse(&qobuz_redirect_url(o_start2["url"].as_str().unwrap()))
        .unwrap()
        .path()
        .to_string();
    let ok_cb = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("{o_path2}?code_autorisation=ok-code"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(ok_cb.status(), StatusCode::SEE_OTHER);
    assert_eq!(ok_cb.headers()["location"], "/?qobuz=signed_in");

    let (_, a_start2, a_cookie2) = qobuz_start(&app, Some(&anna_token), true).await;
    let a_redir2 = qobuz_redirect_url(a_start2["url"].as_str().unwrap());
    let a_path2 = url::Url::parse(&a_redir2).unwrap().path().to_string();
    // Desktop/app system browser has no WebView cookie: returns 403 HTML asking to paste, keeps nonce!
    let a_no_cookie_in_app = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("{a_path2}?code_autorisation=anna-code"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(a_no_cookie_in_app.status(), StatusCode::FORBIDDEN);
    let _ = a_cookie2;
    let (st, a_pasted) = qobuz_finish_paste(&app, Some(&anna_token), &a_redir2, "anna-code").await;
    assert_eq!(st, StatusCode::OK, "{a_pasted}");

    // Desktop in_app callback omits dead odeion:// link and sends hardening headers.
    let (_, o_app_start, _) = qobuz_start(&app, Some("s3cret"), true).await;
    let o_app_path = url::Url::parse(&qobuz_redirect_url(o_app_start["url"].as_str().unwrap()))
        .unwrap()
        .path()
        .to_string();
    let o_app_done = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("{o_app_path}?code_autorisation=ok-code"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(o_app_done.status(), StatusCode::OK);
    assert_eq!(o_app_done.headers()["referrer-policy"], "no-referrer");
    assert_eq!(o_app_done.headers()["x-frame-options"], "DENY");
    let html_bytes = o_app_done.into_body().collect().await.unwrap().to_bytes();
    let html = String::from_utf8_lossy(&html_bytes);
    assert!(html.contains("Signed in, go back to Odeion"), "{html}");
    assert!(
        !html.contains("odeion://qobuz/done"),
        "desktop in_app omits mobile link: {html}"
    );

    // Mid-flight switch to SourcePolicy::Node blocks listener callback before hitting Qobuz.
    let (_, a_start3, a_cookie3) = qobuz_start(&app, Some(&anna_token), false).await;
    let a_path3 = url::Url::parse(&qobuz_redirect_url(a_start3["url"].as_str().unwrap()))
        .unwrap()
        .path()
        .to_string();
    s.library
        .lock()
        .unwrap()
        .set_setting(accounts::SOURCE_POLICY_KEY, "node")
        .unwrap();
    let hits_before_policy = hits.load(SeqCst);
    let policy_cb = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("{a_path3}?code_autorisation=anna-code"))
                .header("cookie", a_cookie3.unwrap())
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(policy_cb.status(), StatusCode::SEE_OTHER);
    assert!(policy_cb.headers()["location"]
        .to_str()
        .unwrap()
        .contains("qobuz=error"));
    assert_eq!(
        hits.load(SeqCst),
        hits_before_policy,
        "no Qobuz call under SourcePolicy::Node"
    );
    s.library
        .lock()
        .unwrap()
        .set_setting(accounts::SOURCE_POLICY_KEY, "own")
        .unwrap();

    // 5. privateKey rotation refreshes bundle.js and succeeds on sign-in.
    *expected_key.write().unwrap() = "keyNew".into();
    *bundle.write().unwrap() = qobuz_mock_bundle_with_key(&["s3cret"], "keyNew");
    qobuz::age_discovery(std::time::Duration::from_secs(6 * 60));
    let (st, q) = qobuz_sign_in_as(&app, Some("s3cret"), "ok-code").await;
    assert_eq!(st, StatusCode::OK, "{q}");

    // 6. Session ended (401 on search and stream): clears session, turns off, keeps quality & bookmarks, no silent retry.
    let (st, _, _) = send_as(
        &app,
        "PUT",
        "/v1/sources/qobuz/unofficial",
        Some("s3cret"),
        &[],
        Some(serde_json::json!({"quality": "cd"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_as(
        &app,
        "PUT",
        "/v1/bookmarks",
        Some("s3cret"),
        &[],
        Some(serde_json::json!({"uri": "https://open.qobuz.com/track/5966783"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    ended.store(true, SeqCst);
    let before_401 = hits.load(SeqCst);
    let (st, _, _) = send_as(
        &app,
        "GET",
        "/v1/sources/qobuz/search?q=test",
        Some("s3cret"),
        &[],
        None,
    )
    .await;
    assert!(!st.is_success());
    assert_eq!(hits.load(SeqCst) - before_401, 1, "no silent retries after 401");
    let (_, q, _) = send_as(
        &app,
        "GET",
        "/v1/sources/qobuz/unofficial",
        Some("s3cret"),
        &[],
        None,
    )
    .await;
    assert_eq!(q["signed_in"], false);
    assert_eq!(q["enabled"], false);
    assert_eq!(q["quality"], "cd");
    assert_eq!(q["health"]["detail"], qobuz::SESSION_ENDED);

    // Next search makes 0 calls to Qobuz now that session is cleared.
    let after_clear = hits.load(SeqCst);
    let _ = send_as(
        &app,
        "GET",
        "/v1/sources/qobuz/search?q=test",
        Some("s3cret"),
        &[],
        None,
    )
    .await;
    assert_eq!(hits.load(SeqCst), after_clear);

    let (_, bms, _) = send_as(&app, "GET", "/v1/bookmarks", Some("s3cret"), &[], None).await;
    assert!(bms.to_string().contains("https://open.qobuz.com/track/5966783"));

    // 7. Stream 401 (`track/getFileUrl`) also clears session cleanly while preserving quality="cd" & bookmarks.
    ended.store(false, SeqCst);
    let (st, q) = qobuz_sign_in_as(&app, Some("s3cret"), "ok-code").await;
    assert_eq!(st, StatusCode::OK, "{q}");
    assert_eq!(q["quality"], "cd");
    ended.store(true, SeqCst);
    let stream_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/v1/sources/qobuz/stream/5966783")
                .header("authorization", "Bearer s3cret")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(stream_resp.status(), StatusCode::BAD_GATEWAY);
    let (_, q2, _) = send_as(
        &app,
        "GET",
        "/v1/sources/qobuz/unofficial",
        Some("s3cret"),
        &[],
        None,
    )
    .await;
    assert_eq!(q2["signed_in"], false);
    assert_eq!(q2["enabled"], false);
    assert_eq!(q2["quality"], "cd");
    assert_eq!(q2["health"]["detail"], qobuz::SESSION_ENDED);

    // 8. external_base rejects injected X-Forwarded-Proto / X-Forwarded-Host headers.
    let (_, bad_hdr, _) = send_as(
        &app,
        "POST",
        "/v1/sources/qobuz/unofficial/browser",
        Some("s3cret"),
        &[
            ("x-forwarded-proto", "javascript"),
            ("x-forwarded-host", "evil.com/steal"),
            ("host", "127.0.0.1:7788"),
        ],
        Some(serde_json::json!({})),
    )
    .await;
    let redir = qobuz_redirect_url(bad_hdr["url"].as_str().unwrap());
    assert!(
        redir.starts_with("http://127.0.0.1:7788/qobuz/callback/"),
        "{redir}"
    );

    server.abort();
}

/// What a person does while Qobuz still answers is the last word: a sign-out, a newer start or the
/// listener's removal keeps out the session of a code under way, and a late "this session has ended"
/// is not said of the sign-in made meanwhile.
#[tokio::test]
async fn qobuz_a_late_answer_never_undoes_what_the_person_did_meanwhile() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    const LIMIT: std::time::Duration = std::time::Duration::from_secs(20);
    qobuz::forget_discovery();

    // Codes and searches that wait: `asked` says one arrived, `go` lets it go on
    let (asked, go) = (
        Arc::new(tokio::sync::Notify::new()),
        Arc::new(tokio::sync::Notify::new()),
    );
    let exchanges = Arc::new(AtomicUsize::new(0));
    let bundle = qobuz_mock_bundle(&["s3cret"]);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let token_of = |h: &HeaderMap| h["x-user-auth-token"].to_str().unwrap().to_string();
    let mock = Router::new()
        .route(
            "/login",
            get(|| async { "<script src=\"/resources/1.2.3-a004/bundle.js\"></script>" }),
        )
        .route("/resources/1.2.3-a004/bundle.js", get(move || async move { bundle }))
        .route(
            "/oauth/callback",
            get({
                let (asked, go, exchanges) = (asked.clone(), go.clone(), exchanges.clone());
                move |axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| async move {
                    exchanges.fetch_add(1, SeqCst);
                    if q["code"].starts_with("slow") {
                        asked.notify_one();
                        go.notified().await;
                    }
                    Json(serde_json::json!({ "token": format!("t-{}", q["code"]) }))
                }
            }),
        )
        .route(
            "/user/login",
            post(move |h: HeaderMap| async move {
                Json(serde_json::json!({"user_auth_token": token_of(&h), "user": {"id": 1, "display_name": "One", "credential": {"label": "Studio", "parameters": {"hires_streaming": true}}}}))
            }),
        )
        .route(
            "/catalog/search",
            get({
                let (asked, go) = (asked.clone(), go.clone());
                move || async move {
                    asked.notify_one();
                    go.notified().await;
                    (StatusCode::UNAUTHORIZED, Json(serde_json::json!({"message": "Invalid user auth token"})))
                }
            }),
        )
        .route(
            "/track/getFileUrl",
            get(|| async { Json(serde_json::json!({"url": "http://127.0.0.1:9/file.flac"})) }),
        );
    let server = tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    qobuz::set_api_base(&base);
    qobuz::set_player(&base);
    qobuz::set_signin_origin(&base);

    let dir = tempfile::tempdir().unwrap();
    let (s, anna, _) = two_people_node(dir.path(), "http://127.0.0.1:9").await;
    s.library
        .lock()
        .unwrap()
        .set_setting(accounts::SOURCE_POLICY_KEY, "own")
        .unwrap();
    let app = router(s.clone());
    let owner = Some("s3cret");
    let get_as = |uri: &'static str| {
        let app = app.clone();
        async move { send_as(&app, "GET", uri, owner, &[], None).await }
    };
    let status = || async { get_as("/v1/sources/qobuz/unofficial").await.1 };
    // Qobuz sends the browser back with this code
    let back = |start: serde_json::Value, code: &'static str, cookie: String| {
        let app = app.clone();
        async move {
            let path = url::Url::parse(&qobuz_redirect_url(start["url"].as_str().unwrap()))
                .unwrap()
                .path()
                .to_string();
            let r = app
                .oneshot(
                    Request::builder()
                        .uri(format!("{path}?code_autorisation={code}"))
                        .header("cookie", cookie)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            r.headers()["location"].to_str().unwrap().to_string()
        }
    };
    let arrived = || async {
        tokio::time::timeout(LIMIT, asked.notified())
            .await
            .expect("Qobuz was asked")
    };

    // Signed out while the code is exchanged: stays signed out. Until then the page still waits.
    let (_, start, _) = qobuz_start(&app, owner, false).await;
    let under_way = tokio::spawn(back(start, "slow-1", String::new()));
    arrived().await;
    assert_eq!(status().await["browser_pending"], true);
    let (st, _, _) = send_as(
        &app,
        "DELETE",
        "/v1/sources/qobuz/unofficial/login",
        owner,
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    go.notify_one();
    let to = tokio::time::timeout(LIMIT, under_way).await.unwrap().unwrap();
    assert!(to.contains("qobuz=error"), "{to}");
    let q = status().await;
    assert_eq!(
        (&q["signed_in"], q.get("browser_pending")),
        (&serde_json::json!(false), None),
        "{q}"
    );

    // Signed out everywhere (the vault's step on this node): the same.
    let (_, start, _) = qobuz_start(&app, owner, false).await;
    let under_way = tokio::spawn(back(start, "slow-3", String::new()));
    arrived().await;
    crate::vault_cache::prepare_local_clear(&s, &|| true).unwrap();
    go.notify_one();
    let to = tokio::time::timeout(LIMIT, under_way).await.unwrap().unwrap();
    assert!(to.contains("qobuz=error"), "{to}");
    assert_eq!(status().await["signed_in"], false);

    // Started again meanwhile: the newer one is the one that signs in.
    let (_, start, _) = qobuz_start(&app, owner, false).await;
    let under_way = tokio::spawn(back(start, "slow-2", String::new()));
    arrived().await;
    let (_, newer, _) = qobuz_start(&app, owner, false).await;
    go.notify_one();
    let to = tokio::time::timeout(LIMIT, under_way).await.unwrap().unwrap();
    assert!(to.contains("qobuz=error"), "{to}");
    let q = status().await;
    assert_eq!(
        (&q["signed_in"], &q["browser_pending"]),
        (&serde_json::json!(false), &serde_json::json!(true)),
        "{q}"
    );
    assert_eq!(back(newer, "first", String::new()).await, "/?qobuz=signed_in");

    // The search asked with the first session is told late that it ended: the second one stays.
    let search = tokio::spawn(get_as("/v1/sources/qobuz/search?q=test"));
    arrived().await;
    let (st, q) = qobuz_sign_in_as(&app, owner, "second").await;
    assert_eq!(st, StatusCode::OK, "{q}");
    go.notify_one();
    let (st, _, _) = tokio::time::timeout(LIMIT, search).await.unwrap().unwrap();
    assert!(!st.is_success());
    let q = status().await;
    assert_eq!(
        (&q["signed_in"], &q["enabled"]),
        (&serde_json::json!(true), &serde_json::json!(true)),
        "{q}"
    );

    // A listener who is removed: what they had started is gone, Qobuz isn't asked any more.
    let anna_token = accounts::mint(&s, anna).unwrap();
    let (st, start, cookie) = qobuz_start(&app, Some(&anna_token), false).await;
    assert_eq!(st, StatusCode::OK, "{start}");
    let _ = accounts::forget_person(&s, anna).await;
    let before = exchanges.load(SeqCst);
    let to = back(start, "anna", cookie.unwrap()).await;
    assert!(to.contains("expired"), "{to}");
    assert_eq!(exchanges.load(SeqCst), before);
    server.abort();
}

/// Away from home the app reaches the node through its tunnel: Qobuz must send the browser to the
/// app's end of it, not to the node's configured address, which only answers at home. Only for the
/// app, only through the tunnel and only for a plain `127.0.0.1:<port>`.
#[tokio::test]
async fn qobuz_returns_through_the_apps_tunnel_only_for_the_app() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    qobuz::forget_discovery();
    const HOME: &str = "http://192.0.2.10:7788";
    let server = qobuz_tunnel_mock().await;
    let dir = tempfile::tempdir().unwrap();
    let s = state_at(dir.path(), HOME, false).await;
    *s.token.write().unwrap() = Some("s3cret".into());
    let direct = router(s.clone());
    let tunnel = router(s.clone()).layer(axum::Extension(peer::Remote));

    let redirect = |app: &Router, headers: Vec<(&'static str, &'static str)>, body: serde_json::Value| {
        let app = app.clone();
        async move {
            let uri = "/v1/sources/qobuz/unofficial/browser";
            let (st, v, _) = send_as(&app, "POST", uri, Some("s3cret"), &headers, Some(body)).await;
            assert_eq!(st, StatusCode::OK, "{headers:?}: {v}");
            let to = qobuz_redirect_url(v["url"].as_str().unwrap());
            to.split_once("/qobuz/callback/")
                .expect("callback path")
                .0
                .to_string()
        }
    };
    let in_app = || serde_json::json!({"in_app": true, "android": true});
    let host = ("host", "127.0.0.1:41235");

    assert_eq!(
        redirect(&tunnel, vec![host], in_app()).await,
        "http://127.0.0.1:41235"
    );
    // What a page or a proxy adds about its address changes nothing
    let forwarded = vec![
        host,
        ("x-forwarded-host", "evil.example"),
        ("x-forwarded-proto", "https"),
    ];
    assert_eq!(
        redirect(&tunnel, forwarded, in_app()).await,
        "http://127.0.0.1:41235"
    );

    // Not the app; and the app at home or behind a proxy that names the node 127.0.0.1
    assert_eq!(redirect(&tunnel, vec![host], serde_json::json!({})).await, HOME);
    assert_eq!(redirect(&direct, vec![host], in_app()).await, HOME);
    assert_eq!(redirect(&direct, vec![host], serde_json::json!({})).await, HOME);

    for other in [
        "127.0.0.1",
        "127.0.0.1:",
        "127.0.0.1:0",
        "127.0.0.1:080",
        "127.0.0.1:+80",
        "127.0.0.1:65536",
        "127.0.0.1:80:80",
        "127.0.0.1:80/x",
        "127.0.0.1.evil:80",
        "127.0.0.2:80",
        "localhost:80",
        "localhost.evil",
        "localhost.evil:80",
        "me@127.0.0.1:80",
        "127.0.0.1:80@evil.example",
        "evil.example:80",
    ] {
        let got = redirect(&tunnel, vec![("host", other)], in_app()).await;
        assert_eq!(got, HOME, "Host {other}");
    }
    let spoofed = vec![("host", "node.example"), ("x-forwarded-host", "127.0.0.1:41235")];
    assert_eq!(redirect(&tunnel, spoofed, in_app()).await, HOME);
    let twice = vec![host, ("host", "127.0.0.1:41236")];
    assert_eq!(redirect(&tunnel, twice, in_app()).await, HOME);
    server.abort();
}

/// A node with the configured address `home`, its tunnel, and Anna, a listener on it with a token.
async fn qobuz_tunnel_node(
    dir: &std::path::Path,
    home: &str,
) -> (Arc<NodeState>, pm_remote::EndpointAddr, String) {
    let s = state_at(dir, home, false).await;
    *s.token.write().unwrap() = Some("s3cret".into());
    let anna = "tbepfp8fisyiqpskbmxsmpub47gxb7xdsh5x9ut9qrb97gcq9phy";
    {
        let lib = s.library.lock().unwrap();
        let people = serde_json::json!({"people": [{"key": anna, "access": "music", "music_enabled": true, "added_at": 1}]});
        lib.set_setting("people", &people.to_string()).unwrap();
        lib.set_setting(accounts::SOURCE_POLICY_KEY, "own").unwrap();
    }
    let anna_token = accounts::mint(&s, anna).unwrap();
    s.configure_remote(crate::remote::RemoteConfig {
        key_path: dir.join("remote.key"),
        relays: pm_remote::Relays::Off,
        target: peer::serve_remote(s.clone(), Router::new()).await.unwrap(),
    })
    .await;
    s.ensure_remote().await.expect("the tunnel runs");
    let at = s.remote.lock().await.tunnel.as_ref().unwrap().addr();
    (s, at, anna_token)
}

/// An app's tunnel and its address on that device.
async fn qobuz_app(node: &pm_remote::EndpointAddr) -> (pm_remote::ClientTunnel, String) {
    let app = pm_remote::ClientTunnel::start(node.clone(), &pm_remote::Relays::Off)
        .await
        .unwrap();
    let via = app.local_addr().to_string();
    (app, via)
}

/// The device's own browser: no token and no cookie of the app's page. Status and page (or, for a
/// redirect, where to), with `headers` in the place of its own.
async fn qobuz_browser(url: &str, headers: &[(&str, &str)]) -> (u16, String) {
    let mut r = qobuz_http().get(url);
    for (k, v) in headers {
        r = r.header(*k, *v);
    }
    let r = r.send().await.unwrap();
    let st = r.status().as_u16();
    if let Some(to) = r.headers().get("location") {
        return (st, to.to_str().unwrap().to_string());
    }
    let csp = r.headers()["content-security-policy"]
        .to_str()
        .unwrap()
        .to_string();
    assert!(csp.starts_with("default-src 'none'"), "{csp}");
    (st, r.text().await.unwrap())
}

fn qobuz_http() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap()
}

/// The page in the app asks the node at `via`.
async fn qobuz_page(
    via: &str,
    method: &str,
    path: &str,
    token: &str,
    body: serde_json::Value,
) -> serde_json::Value {
    let r = qobuz_http()
        .request(
            method.parse().unwrap(),
            format!("http://{via}/v1/sources/qobuz/unofficial{path}"),
        )
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .unwrap();
    let st = r.status();
    let v: serde_json::Value = r.json().await.unwrap();
    assert_eq!(st, 200, "{v}");
    v
}

/// The address Qobuz sends the browser back to after a sign-in started in the app at `via`.
async fn qobuz_back(via: &str, token: &str) -> String {
    let body = serde_json::json!({"in_app": true, "android": true});
    let v = qobuz_page(via, "POST", "/browser", token, body).await;
    let to = qobuz_redirect_url(v["url"].as_str().unwrap());
    assert!(to.starts_with(&format!("http://{via}/qobuz/callback/")), "{to}");
    format!("{to}?code_autorisation=ok-code")
}

async fn qobuz_signed_in(via: &str, token: &str) -> bool {
    let v = qobuz_page(via, "GET", "", token, serde_json::json!({})).await;
    v["signed_in"].as_bool().unwrap()
}

/// The whole way over a real tunnel to a node whose configured address doesn't answer from here:
/// started in the app, back in the device's browser, signed in. For the owner and for a listener.
/// When the app was started again meanwhile (another port), the old address can still be pasted.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn qobuz_sign_in_in_the_app_comes_back_through_the_tunnel() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    qobuz::forget_discovery();
    let server = qobuz_tunnel_mock().await;
    let dir = tempfile::tempdir().unwrap();
    let (_s, node, anna) = qobuz_tunnel_node(dir.path(), "http://192.0.2.10:7788").await;
    let (app, via) = qobuz_app(&node).await;

    for token in ["s3cret", anna.as_str()] {
        assert!(!qobuz_signed_in(&via, token).await);
        let back = qobuz_back(&via, token).await;
        let (st, html) = qobuz_browser(&back, &[]).await;
        assert_eq!(st, 200, "{html}");
        assert!(html.contains("Signed in, go back to Odeion"), "{html}");
        assert!(html.contains("href=\"odeion://qobuz/done\""), "{html}");
        assert!(qobuz_signed_in(&via, token).await);
        // Once only
        let (st, to) = qobuz_browser(&back, &[]).await;
        assert!(st == 303 && to.contains("expired"), "{st} {to}");
    }

    // Too late
    let back = qobuz_back(&via, &anna).await;
    qobuz::age_pending(std::time::Duration::from_secs(11 * 60));
    let (st, to) = qobuz_browser(&back, &[]).await;
    assert!(st == 303 && to.contains("expired"), "{st} {to}");

    qobuz_page(&via, "DELETE", "/login", &anna, serde_json::json!({})).await;
    let back = qobuz_back(&via, &anna).await;
    app.close().await;
    let (app, via) = qobuz_app(&node).await;
    let q = qobuz_page(&via, "GET", "", &anna, serde_json::json!({})).await;
    assert_eq!(
        (&q["signed_in"], &q["browser_pending"]),
        (&false.into(), &true.into())
    );
    qobuz_page(
        &via,
        "POST",
        "/browser/finish",
        &anna,
        serde_json::json!({ "text": back }),
    )
    .await;
    assert!(qobuz_signed_in(&via, &anna).await);
    app.close().await;
    server.abort();
}

/// A listener could send someone else the link of a sign-in they started, to get that person's
/// Qobuz. Without the cookie it ends only on the device it was started on: through that app's own
/// tunnel and at its address. Everywhere else it says to paste the address, and goes on waiting.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn qobuz_a_listeners_sign_in_ends_only_through_the_tunnel_it_started_in() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    qobuz::forget_discovery();
    let server = qobuz_tunnel_mock().await;
    let dir = tempfile::tempdir().unwrap();
    let (s, node, anna) = qobuz_tunnel_node(dir.path(), "http://192.0.2.10:7788").await;
    let (app, via) = qobuz_app(&node).await;
    let (other_app, other) = qobuz_app(&node).await;
    let paste = |(st, page): (u16, String), what: &str| {
        assert!(
            st == 403 && page.contains("Copy this page’s address"),
            "{what}: {st} {page}"
        );
    };

    let back = qobuz_back(&via, &anna).await;
    // The same device's tunnel, another Host; a forwarding header doesn't make up for it
    for host in ["127.0.0.1:1", "localhost:41235", "192.0.2.10:7788"] {
        let named = [("host", host), ("x-forwarded-host", via.as_str())];
        paste(qobuz_browser(&back, &named).await, host);
    }
    // Someone else's app, also when its address there is the very same
    let elsewhere = back.replace(&via, &other);
    paste(qobuz_browser(&elsewhere, &[]).await, "another tunnel");
    paste(
        qobuz_browser(&elsewhere, &[("host", &via)]).await,
        "another tunnel on the same port",
    );
    // The node's normal address, also behind a proxy that names it like the app does, and a program
    // on the node's machine that asks the tunnel's listener itself
    let path = back.split_once(&via).unwrap().1.to_string();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let normal = listener.local_addr().unwrap();
    tokio::spawn(crate::serve_listener(s.clone(), listener));
    let inside = peer::serve_remote(s.clone(), Router::new()).await.unwrap();
    for (at, host) in [(normal, "192.0.2.10:7788"), (normal, &via), (inside, &via)] {
        paste(
            qobuz_browser(&format!("http://{at}{path}"), &[("host", host)]).await,
            host,
        );
    }
    assert!(!qobuz_signed_in(&via, &anna).await);
    // None of that used it up
    let (st, html) = qobuz_browser(&back, &[]).await;
    assert_eq!(st, 200, "{html}");
    assert!(qobuz_signed_in(&via, &anna).await);

    // Started for the node's own address: not through a tunnel either
    let body = serde_json::json!({"in_app": true, "android": true});
    let v = qobuz_page(&normal.to_string(), "POST", "/browser", &anna, body).await;
    let to = qobuz_redirect_url(v["url"].as_str().unwrap());
    let path = to
        .strip_prefix("http://192.0.2.10:7788")
        .expect("the configured address");
    let through = format!("http://{via}{path}?code_autorisation=ok-code");
    paste(qobuz_browser(&through, &[]).await, "made for the node's address");
    app.close().await;
    other_app.close().await;
    server.abort();
}

/// A Qobuz that signs everyone in, for the tests above.
async fn qobuz_tunnel_mock() -> tokio::task::JoinHandle<()> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let bundle = qobuz_mock_bundle(&["s3cret"]);
    let mock = Router::new()
        .route(
            "/login",
            get(|| async { "<script src=\"/resources/1.2.3-a004/bundle.js\"></script>" }),
        )
        .route("/resources/1.2.3-a004/bundle.js", get(move || async move { bundle }))
        .route("/oauth/callback", get(|| async { Json(serde_json::json!({"token": "t-1"})) }))
        .route(
            "/user/login",
            post(|| async {
                Json(serde_json::json!({"user_auth_token": "t-1", "user": {"id": 1, "display_name": "One",
                    "credential": {"label": "Studio", "parameters": {"hires_streaming": true}}}}))
            }),
        )
        .route(
            "/track/getFileUrl",
            get(|axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| async move {
                use md5::Digest;
                let want = format!("{:x}", md5::Md5::digest(format!("trackgetFileUrlformat_id{}intentstreamtrack_id{}{}s3cret", q["format_id"], q["track_id"], q["request_ts"]).as_bytes()));
                if q["request_sig"] != want {
                    return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"message": "Invalid Request Signature parameter (request_sig)"})));
                }
                (StatusCode::OK, Json(serde_json::json!({"url": "http://127.0.0.1:9/file.flac"})))
            }),
        );
    let server = tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    qobuz::set_api_base(&base);
    qobuz::set_player(&base);
    qobuz::set_signin_origin(&base);
    server
}

/// Qobuz in the play order: a song saved as a TIDAL link, or by its ISRC, plays from Qobuz for whoever
/// put Qobuz above TIDAL, looked up with their own sign-in; one Qobuz doesn't have, or doesn't answer
/// for, plays from the next one; and with TIDAL above, Qobuz isn't asked at all.
#[tokio::test]
async fn a_song_saved_from_tidal_plays_from_qobuz_when_it_stands_higher() {
    use crate::accounts::{Who, ASKING};
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let asked = Arc::new(std::sync::Mutex::new(Vec::<(String, String)>::new()));
    let asked2 = asked.clone();
    let tidal_song = |id: &str| {
        let isrc = match id {
            "11" => "GBDUW0000053",
            "13" => "GBDUW0000055",
            _ => "GBDUW0000054",
        };
        serde_json::json!({"id": id, "type": "tracks", "attributes": {"title": format!("Song {id}"), "isrc": isrc, "duration": "PT3M"}})
    };
    let mock = Router::new()
        .route(
            "/track/search",
            get(
                move |headers: HeaderMap, Query(q): Query<std::collections::HashMap<String, String>>| {
                    let asked = asked2.clone();
                    async move {
                        let token = headers["x-user-auth-token"].to_str().unwrap().to_string();
                        asked.lock().unwrap().push((token, q["query"].clone()));
                        if q["query"].starts_with("GBDUW4") {
                            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                        }
                        if q["query"] == "GBDUW0000055" {
                            return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({})));
                        }
                        // (what its search answers for the words, not only for this ISRC)
                        let song = |id: u64, isrc: &str, streamable: bool| serde_json::json!({"id": id, "title": "One More Time", "isrc": isrc, "streamable": streamable, "duration": 320, "album": {"id": "a1", "title": "Discovery"}});
                        let items = [
                            song(549, "GBDUW0000099", true),
                            song(550, "GBDUW0000053", false),
                            song(551, "gbduw0000053", true),
                        ];
                        (StatusCode::OK, Json(serde_json::json!({"tracks": {"items": items}})))
                    }
                },
            ),
        )
        .route(
            "/v1/oauth2/token",
            post(|| async { Json(serde_json::json!({"access_token": "app", "expires_in": 14400})) }),
        )
        .route(
            "/tracks/{id}",
            get(move |Path(id): Path<String>| async move { Json(serde_json::json!({"data": tidal_song(&id)})) }),
        )
        .route(
            "/tracks",
            get(
                move |Query(q): Query<std::collections::HashMap<String, String>>| async move {
                    let here = q["countryCode"] != "JP" && !q["filter[isrc]"].starts_with("GBDUW3");
                    let data: Vec<_> = here.then(|| tidal_song("11")).into_iter().collect();
                    Json(serde_json::json!({ "data": data }))
                },
            ),
        );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    qobuz::set_api_base(&base);
    let dir = tempfile::tempdir().unwrap();
    let (s, anna, _) = two_people_node(dir.path(), "http://127.0.0.1:9").await;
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
    let mode = |token: &str| {
        serde_json::json!({"enabled": true, "quality": "max", "session": {"token": token, "hires": true}})
            .to_string()
    };
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            qobuz::APP_KEY,
            r#"{"id": "100000000", "secret": "s3cret", "from": "settings"}"#,
        )
        .unwrap();
        let user = r#"{"access_token": "u", "expires_at": 4000000000, "country": "DE"}"#;
        for (at, token) in [(String::new(), "t-owner"), (format!("person.{anna}."), "t-anna")] {
            lib.set_setting(&format!("{at}{}", qobuz::STATE_KEY), &mode(token))
                .unwrap();
            lib.set_setting(&format!("{at}tidal.user"), user).unwrap();
        }
        // The owner's is from before Qobuz was in the list: TIDAL stays above it
        lib.set_setting(
            "me.prefs",
            r#"{"play_order": ["library", "tidal", "spotify", "jamendo"]}"#,
        )
        .unwrap();
        lib.set_setting(
            &format!("me.prefs.{anna}"),
            r#"{"play_order": ["qobuz", "tidal", "library", "spotify", "jamendo"]}"#,
        )
        .unwrap();
    }
    let saved = [
        "https://tidal.com/track/11",
        "https://musicbrainz.org/isrc/GBDUW0000053",
        "https://tidal.com/track/12",
        "https://tidal.com/track/13",
    ];
    let saved = saved.map(|uri| pm_pubky::PlaylistItem::of(uri.into())).to_vec();
    let songs = pm_pubky::Playlist::new("Saved", None, None, saved);
    let queued = |who: Who| {
        let (s, songs) = (s.clone(), songs.clone());
        async move {
            let run = crate::play_from::resolve_playlist(&s, &songs);
            let (order, _, items) = ASKING.scope(who, run).await;
            let uris: Vec<Option<String>> = items.into_iter().map(|r| r.queue.map(|q| q.uri)).collect();
            (order, uris)
        }
    };
    let anna_is = Who::Listener(anna.into());
    let (order, uris) = queued(anna_is.clone()).await;
    assert_eq!(order[..2], ["qobuz", "tidal"]);
    let played: Vec<&str> = uris.iter().map(|u| u.as_deref().unwrap_or("nothing")).collect();
    assert_eq!(
        played,
        [
            "qobuz:track:551",
            "qobuz:track:551",
            "tidal:track:12",
            "tidal:track:13"
        ]
    );
    let seen = std::mem::take(&mut *asked.lock().unwrap());
    assert!(
        !seen.is_empty() && seen.iter().all(|(t, _)| t == "t-anna"),
        "with her own sign-in: {seen:?}"
    );
    assert!(
        ASKING
            .scope(anna_is.clone(), async { qobuz::ready(&s, &anna_is).is_ok() })
            .await,
        "a refused lookup signs nobody out"
    );
    let (order, uris) = queued(Who::Owner).await;
    assert_eq!(order, ["library", "tidal", "qobuz", "spotify", "jamendo"]);
    assert!(
        uris.iter()
            .all(|u| u.as_deref().is_some_and(|u| u.starts_with("tidal:"))),
        "{uris:?}"
    );
    assert_eq!(
        *asked.lock().unwrap(),
        [],
        "TIDAL plays them all: Qobuz isn't asked"
    );

    // Kept per account: Anna on another Qobuz account is not answered with what the first one had
    {
        let lib = s.library.lock().unwrap();
        let other = r#"{"enabled": true, "quality": "max", "session": {"token": "t-anna2", "user_id": "9", "country": "FR", "hires": true}}"#;
        lib.set_setting(&format!("person.{anna}.{}", qobuz::STATE_KEY), other)
            .unwrap();
    }
    let (_, uris) = queued(anna_is.clone()).await;
    assert_eq!(uris[0].as_deref(), Some("qobuz:track:551"));
    let seen = std::mem::take(&mut *asked.lock().unwrap());
    assert!(
        seen.iter().any(|(t, q)| t == "t-anna2" && q == "GBDUW0000053"),
        "asked again: {seen:?}"
    );
    // nor through the node's sign-in with what her own had
    let on_node = Who::ListenerOnNode(anna.into());
    let found = ASKING
        .scope(on_node, qobuz::isrc_versions(&s, "GBDUW0000053"))
        .await;
    assert_eq!(found.unwrap().len(), 1);
    let seen = std::mem::take(&mut *asked.lock().unwrap());
    assert_eq!(seen, [("t-owner".to_string(), "GBDUW0000053".to_string())]);

    // TIDAL's answer for one country is not another's
    let versions = |country: &str| {
        let user = format!(r#"{{"access_token": "u", "expires_at": 4000000000, "country": "{country}"}}"#);
        s.library
            .lock()
            .unwrap()
            .set_setting(&format!("person.{anna}.tidal.user"), &user)
            .unwrap();
        ASKING.scope(anna_is.clone(), crate::tidal::isrc_versions(&s, "GBDUW0000077"))
    };
    assert_eq!(versions("DE").await.unwrap().len(), 1);
    assert_eq!(versions("JP").await.unwrap().len(), 0, "not the German answer");

    // A long collection asks a bounded number a time and goes on at the next opening
    let many = (0..200)
        .map(|n| pm_pubky::PlaylistItem::of(format!("https://musicbrainz.org/isrc/GBDUW1{n:06}")))
        .collect();
    let long = pm_pubky::Playlist::new("Long", None, None, many);
    let open = || async {
        ASKING
            .scope(anna_is.clone(), crate::play_from::resolve_playlist(&s, &long))
            .await;
        let mut q: Vec<String> = asked.lock().unwrap().drain(..).map(|(_, q)| q).collect();
        q.sort();
        q
    };
    let (first, second) = (open().await, open().await);
    assert_eq!((first.len(), second.len()), (40, 40));
    assert!(second.iter().all(|q| !first.contains(q)), "nothing twice");

    // Qobuz hangs: the first songs wait for it, the rest don't
    let hangs = (0..100)
        .map(|n| pm_pubky::PlaylistItem::of(format!("https://musicbrainz.org/isrc/GBDUW4{n:06}")))
        .collect();
    let hangs = pm_pubky::Playlist::new("Hangs", None, None, hangs);
    let since = std::time::Instant::now();
    ASKING
        .scope(anna_is.clone(), crate::play_from::resolve_playlist(&s, &hangs))
        .await;
    assert!(since.elapsed().as_secs() < 15, "{:?}", since.elapsed());
    assert!(asked.lock().unwrap().drain(..).count() <= 12);

    // With TIDAL above Qobuz, songs TIDAL has take none of what may be asked of Qobuz: the one
    // only Qobuz can have is looked up behind them, at the first opening
    assert_eq!(versions("DE").await.unwrap().len(), 1);
    s.library
        .lock()
        .unwrap()
        .set_setting(
            &format!("me.prefs.{anna}"),
            r#"{"play_order": ["tidal", "qobuz", "library", "spotify", "jamendo"]}"#,
        )
        .unwrap();
    let mixed = (0..60)
        .map(|n| format!("https://musicbrainz.org/isrc/GBDUW2{n:06}"))
        .chain(["https://musicbrainz.org/isrc/GBDUW3000001".to_string()])
        .map(pm_pubky::PlaylistItem::of)
        .collect();
    let mixed = pm_pubky::Playlist::new("Mixed", None, None, mixed);
    ASKING
        .scope(anna_is.clone(), crate::play_from::resolve_playlist(&s, &mixed))
        .await;
    let seen: Vec<String> = asked.lock().unwrap().drain(..).map(|(_, q)| q).collect();
    assert_eq!(seen, ["GBDUW3000001"]);
}

/// A Qobuz song whose Pinakes card says nothing (Qobuz's public pages hold no song): its page has the
/// name, artist, album, cover and MusicBrainz song from Qobuz, for the owner and for a listener with
/// their own sign-in, in one request each; a person without Qobuz sees the name learned before. A
/// refusal signs nobody out.
#[tokio::test]
async fn a_qobuz_song_with_an_empty_card_has_its_name_and_its_musicbrainz_song() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    const REC: &str = "11111111-1111-4111-8111-111111111111";
    let asked = Arc::new(std::sync::Mutex::new(Vec::<(String, String)>::new()));
    let asked2 = asked.clone();
    let mock = Router::new()
        .route(
            "/track/get",
            get(
                move |headers: HeaderMap, Query(q): Query<std::collections::HashMap<String, String>>| {
                    let id = q["track_id"].clone();
                    let token = headers["x-user-auth-token"].to_str().unwrap().to_string();
                    asked2.lock().unwrap().push((token, id.clone()));
                    async move {
                        let (title, isrc) = match id.as_str() {
                            "159861566" => ("Illusion of Time", "NLS161600475"),
                            "260776758" => ("La dune aux épaves", "FR2X41900001"),
                            "77" => ("Two Songs", "GBAMB0000003"),
                            _ => return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({}))),
                        };
                        let album = serde_json::json!({"id": "a1", "title": "The Album", "image": {"large": "https://img/600.jpg"}});
                        (StatusCode::OK, Json(serde_json::json!({"id": id.parse::<u64>().unwrap(), "title": title, "isrc": isrc, "duration": 200, "performer": {"name": "Dr. Peacock"}, "album": album})))
                    }
                },
            ),
        )
        // Pinakes: a card that is there and empty
        .route(
            "/v1/resources/by-uri",
            get(|Query(q): Query<std::collections::HashMap<String, String>>| async move {
                if !q["uri"].contains("qobuz.com/track/") {
                    return (StatusCode::NOT_FOUND, Json(serde_json::json!({})));
                }
                (StatusCode::OK, Json(serde_json::json!({"id": "c1", "uri": q["uri"], "type": "MusicRecording", "site": "Qobuz", "status": "ok"})))
            }),
        )
        .route(
            "/mb/isrc/{isrc}",
            get(|Path(isrc): Path<String>| async move {
                let recs = match isrc.as_str() {
                    "NLS161600475" => vec![REC],
                    "GBAMB0000003" => vec![REC, "22222222-2222-4222-8222-222222222222"],
                    _ => vec![],
                };
                let recs: Vec<_> = recs.iter().map(|id| serde_json::json!({"id": id, "title": "x"})).collect();
                Json(serde_json::json!({ "recordings": recs }))
            }),
        )
        .fallback(|| async { (StatusCode::NOT_FOUND, Json(serde_json::json!({}))) });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    qobuz::set_api_base(&base);
    let dir = tempfile::tempdir().unwrap();
    let (s, anna, ben) = two_people_node(dir.path(), "http://127.0.0.1:9").await;
    s.set_contact("test@example.org").unwrap();
    s.set_pinakes_base(&base).unwrap();
    *s.mb_base.write().unwrap() = format!("{base}/mb");
    let mode = |token: &str| {
        serde_json::json!({"enabled": true, "quality": "max", "session": {"token": token, "user_id": token, "hires": true}})
            .to_string()
    };
    let old = "https://open.qobuz.com/track/260776758";
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            qobuz::APP_KEY,
            r#"{"id": "100000000", "secret": "s3cret", "from": "settings"}"#,
        )
        .unwrap();
        lib.set_setting(qobuz::STATE_KEY, &mode("t-owner")).unwrap();
        lib.set_setting(&format!("person.{anna}.{}", qobuz::STATE_KEY), &mode("t-anna"))
            .unwrap();
        lib.set_setting(accounts::SOURCE_POLICY_KEY, "own").unwrap();
        // Played before its name was known: once without one, once with what Qobuz calls its pages
        let plays = serde_json::json!([
            {"id": 2, "uri": old, "played_at": 200},
            {"id": 1, "uri": "https://open.qobuz.com/track/159861566", "title": "Open Qobuz", "played_at": 100},
        ]);
        lib.set_setting(&format!("person.{anna}.play_history"), &plays.to_string())
            .unwrap();
    }
    let app = router(s.clone());
    let (anna_tok, ben_tok) = (
        accounts::mint(&s, anna).unwrap(),
        accounts::mint(&s, ben).unwrap(),
    );
    let page = |id: &str, tok: &str| {
        let (app, tok) = (app.clone(), tok.to_string());
        let url = format!("https://open.qobuz.com/track/{id}");
        let at = format!("/v1/item/song/{}", pm_sources::pages::page_id(&url));
        async move {
            let (st, pg, _) = send_as(&app, "GET", &at, Some(&tok), &[], None).await;
            assert_eq!(st, StatusCode::OK, "{pg}");
            pg
        }
    };
    let recording = format!("https://musicbrainz.org/recording/{REC}");

    // Her Recently played names both, with her own sign-in
    let (st, home, _) = send_as(&app, "GET", "/v1/library/home", Some(&anna_tok), &[], None).await;
    assert_eq!(st, StatusCode::OK, "{home}");
    let titles: Vec<&str> = home["recently_played_items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["title"].as_str().unwrap())
        .collect();
    assert_eq!(titles, ["La dune aux épaves", "Illusion of Time"], "{home}");
    assert!(
        asked.lock().unwrap().iter().all(|(t, _)| t == "t-anna"),
        "{:?}",
        asked.lock().unwrap()
    );

    // Her page, and the one of someone without Qobuz: what is known by now, asking nobody again
    asked.lock().unwrap().clear();
    for tok in [&anna_tok, &ben_tok] {
        let pg = page("159861566", tok).await;
        assert_eq!(pg["title"], "Illusion of Time", "{pg}");
        assert_eq!(pg["artist"]["name"], "Dr. Peacock", "{pg}");
        assert_eq!(pg["album"]["name"], "The Album", "{pg}");
        assert_eq!(pg["image"], "https://img/600.jpg", "{pg}");
        assert_eq!(pg["song_uri"], recording.as_str(), "{pg}");
        assert_eq!(pg["songs"][0]["title"], "Illusion of Time", "{pg}");
    }
    assert!(asked.lock().unwrap().is_empty(), "{:?}", asked.lock().unwrap());

    // The owner opens one nobody knows yet: one request, and an ISRC of several recordings is none
    let pg = page("77", "s3cret").await;
    assert_eq!(pg["title"], "Two Songs", "{pg}");
    assert_eq!(
        pg["song_uri"], "https://musicbrainz.org/isrc/GBAMB0000003",
        "{pg}"
    );
    assert_eq!(
        *asked.lock().unwrap(),
        [("t-owner".to_string(), "77".to_string())]
    );

    // A refusal: no name, and she is still signed in
    let pg = page("401", &anna_tok).await;
    assert!(pg["title"].is_null(), "{pg}");
    let who = accounts::Who::Listener(anna.into());
    assert!(qobuz::ready(&s, &who).is_ok(), "a name never signs anyone out");

    // A queue that kept the song without a name shows it
    let zone = s.zones.list()[0].id.0.clone();
    let add = serde_json::json!({"items": [{"uri": "qobuz:track:159861566"}]});
    let at = format!("/v1/zones/{zone}/queue");
    let (st, r, _) = send_as(&app, "POST", &at, Some("s3cret"), &[], Some(add)).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    let (_, q, _) = send_as(&app, "GET", &at, Some("s3cret"), &[], None).await;
    assert_eq!(
        (&q[0]["title"], &q[0]["artist"]),
        (
            &serde_json::json!("Illusion of Time"),
            &serde_json::json!("Dr. Peacock")
        ),
        "{q}"
    );

    // A name only a queue has: for the owner, and for no listener who may not see that zone
    let add = serde_json::json!({"items": [{"uri": "qobuz:track:402", "title": "Only in the queue"}]});
    let (st, r, _) = send_as(&app, "POST", &at, Some("s3cret"), &[], Some(add)).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    let zones = |open: &str| {
        let lib = s.library.lock().unwrap();
        lib.set_setting("accounts.listener_zones", &serde_json::json!([open]).to_string())
            .unwrap();
    };
    zones("another-zone");
    assert!(page("402", &ben_tok).await["title"].is_null());
    assert_eq!(page("402", "s3cret").await["title"], "Only in the queue");
    zones(&zone);
    assert_eq!(page("402", &ben_tok).await["title"], "Only in the queue");
}

/// Two people on a node may sign in with the same Qobuz account, keep separate sessions (signing
/// out or removing one leaves the other's intact), and still serialize downloads one song at a time.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn two_people_sharing_qobuz_account_keep_separate_sessions_and_one_download_at_a_time() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    let flac = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-audio/tests/fixtures/60_mono_audio.flac"
    ))
    .unwrap();
    let active = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let b1 = base.clone();
    let (a1, p1, f1) = (active.clone(), peak.clone(), flac.clone());
    let mock = Router::new()
        .route(
            "/track/getFileUrl",
            get(move |q: axum::extract::Query<std::collections::HashMap<String, String>>| {
                let b1 = b1.clone();
                async move {
                    let id = q.get("track_id").map(String::as_str).unwrap_or("1");
                    Json(serde_json::json!({"url": format!("{b1}/file/{id}"), "format_id": 6, "mime_type": "audio/flac"}))
                }
            }),
        )
        .route(
            "/file/{id}",
            get(move || {
                let (a1, p1, f1) = (a1.clone(), p1.clone(), f1.clone());
                async move {
                    let n = a1.fetch_add(1, SeqCst) + 1;
                    p1.fetch_max(n, SeqCst);
                    let body = futures_util::stream::unfold(0usize, move |step| {
                        let (a1, f1) = (a1.clone(), f1.clone());
                        async move {
                            if step == 4 {
                                a1.fetch_sub(1, SeqCst);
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
    qobuz::set_api_base(&base);

    let dir = tempfile::tempdir().unwrap();
    let (s, anna, _ben) = two_people_node(dir.path(), "http://127.0.0.1:9").await;
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            qobuz::APP_KEY,
            &serde_json::json!({"id": "100000000", "secret": "s3cret"}).to_string(),
        )
        .unwrap();
        let anna_who = accounts::Who::Listener(anna.to_string());
        for who in [accounts::Who::Owner, anna_who.clone()] {
            who.put(
                &lib,
                qobuz::STATE_KEY,
                Some(
                    &serde_json::json!({
                        "enabled": true,
                        "quality": "cd",
                        "session": {"token": format!("tok-{}", who.tag()), "user_id": "42", "hires": false}
                    })
                    .to_string(),
                ),
            )
            .unwrap();
        }
    }
    let app = router(s.clone());
    let anna_tok = accounts::mint(&s, anna).unwrap();
    let (r1, r2) = tokio::join!(
        send_as(
            &app,
            "GET",
            "/v1/sources/qobuz/stream/101",
            Some("s3cret"),
            &[],
            None
        ),
        send_as(
            &app,
            "GET",
            "/v1/sources/qobuz/stream/102",
            Some(&anna_tok),
            &[("x-pm-ahead", "1")],
            None
        ),
    );
    assert_eq!(r1.0, StatusCode::OK);
    assert_eq!(r2.0, StatusCode::OK);
    assert_eq!(
        peak.load(SeqCst),
        1,
        "two people on the same Qobuz account never download simultaneously"
    );

    // Signing Anna out (and removing her) leaves the owner's same-account Qobuz session intact
    let (st, _, _) = send_as(
        &app,
        "DELETE",
        "/v1/sources/qobuz/unofficial/login",
        Some(&anna_tok),
        &[],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(qobuz::ready(&s, &accounts::Who::Owner).is_ok());
    accounts::forget_person(&s, anna).await.unwrap();
    assert!(qobuz::ready(&s, &accounts::Who::Owner).is_ok());
}

/// When Qobuz refuses playback because the account plays elsewhere, zones and browsers get the
/// plain-words error without signing the person out, turning the mode off, or retrying.
#[tokio::test]
async fn qobuz_playing_on_another_device_stops_without_signing_out_or_retrying() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let h2 = hits.clone();
    let mock = Router::new().route(
        "/track/getFileUrl",
        get(move || {
            let h2 = h2.clone();
            async move {
                h2.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                (
                    StatusCode::UNAUTHORIZED,
                    Json(serde_json::json!({
                        "status": "error",
                        "code": 401,
                        "message": "Your Qobuz account is already playing on another device."
                    })),
                )
            }
        }),
    );
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    qobuz::set_api_base(&base);

    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            qobuz::APP_KEY,
            &serde_json::json!({"id": "100000000", "secret": "s3cret"}).to_string(),
        )
        .unwrap();
        accounts::Who::Owner
            .put(
                &lib,
                qobuz::STATE_KEY,
                Some(
                    &serde_json::json!({
                        "enabled": true,
                        "quality": "cd",
                        "session": {"token": "q-tok", "user_id": "42", "hires": false}
                    })
                    .to_string(),
                ),
            )
            .unwrap();
    }
    let app = router(s.clone());
    let (st, r) = call(&app, "GET", "/v1/sources/qobuz/stream/5966783", None).await;
    assert_eq!(st, StatusCode::CONFLICT, "{r}");
    assert_eq!(r["error"], "Qobuz is playing on another device with this account");
    assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);

    let s2 = s.clone();
    let err = tokio::task::spawn_blocking(move || {
        crate::qobuz::open_track_blocking(&s2.library, "5966783", &accounts::Who::Owner)
            .err()
            .unwrap()
    })
    .await
    .unwrap();
    assert!(
        matches!(
            &err,
            pm_zones::SourceError::Stopped { reason, .. }
                if reason == "Qobuz is playing on another device with this account"
        ),
        "expected SourceError::Stopped, got {err:?}"
    );
    // Session and enabled state stay intact (never logged out by 401 playing elsewhere)
    let st = qobuz::load(&s.library.lock().unwrap(), &accounts::Who::Owner);
    assert!(
        st.enabled && st.session.is_some(),
        "must stay signed in and enabled"
    );
}

/// An ahead-of-time (`x-pm-ahead: 1`) 409 refusal must not populate or read the short-lived
/// refusal cache, so a fresh non-ahead open seconds later still reaches Qobuz.
#[tokio::test]
async fn ahead_409_does_not_block_fresh_playback_ask_on_qobuz() {
    let _api_guard = qobuz::API_TEST_LOCK.lock().await;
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
    let (busy_c, hits_c, b_c) = (busy.clone(), hits.clone(), base.clone());
    let mock = Router::new()
        .route(
            "/track/getFileUrl",
            get(move || {
                let (busy, hits, base) = (busy_c.clone(), hits_c.clone(), b_c.clone());
                async move {
                    hits.fetch_add(1, SeqCst);
                    if busy.load(SeqCst) {
                        (
                            StatusCode::UNAUTHORIZED,
                            Json(serde_json::json!({
                                "status": "error",
                                "code": 401,
                                "message": "Your Qobuz account is already playing on another device."
                            })),
                        )
                    } else {
                        (
                            StatusCode::OK,
                            Json(serde_json::json!({"url": format!("{base}/file.flac"), "format_id": 6, "mime_type": "audio/flac"})),
                        )
                    }
                }
            }),
        )
        .route("/file.flac", get(move || { let f = flac.clone(); async move { f } }));
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
    qobuz::set_api_base(&base);

    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), None).await;
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            qobuz::APP_KEY,
            &serde_json::json!({"id": "100000000", "secret": "s3cret"}).to_string(),
        )
        .unwrap();
        accounts::Who::Owner
            .put(
                &lib,
                qobuz::STATE_KEY,
                Some(
                    &serde_json::json!({
                        "enabled": true,
                        "quality": "cd",
                        "session": {"token": "q-tok", "user_id": "42", "hires": false}
                    })
                    .to_string(),
                ),
            )
            .unwrap();
    }
    let app = router(s.clone());
    let (st, r, _) = send_as(
        &app,
        "GET",
        "/v1/sources/qobuz/stream/5966784",
        None,
        &[
            ("x-pm-ahead", "1"),
            ("x-pm-player", "app-qobuz"),
            ("x-pm-seq", "42"),
        ],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "{r}");
    assert_eq!(hits.load(SeqCst), 1);

    // Other device stopped; fresh open (without x-pm-ahead) with same player/seq must ask Qobuz again.
    busy.store(false, SeqCst);
    let (st, _, _) = send_as(
        &app,
        "GET",
        "/v1/sources/qobuz/stream/5966784",
        None,
        &[("x-pm-player", "app-qobuz"), ("x-pm-seq", "42")],
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hits.load(SeqCst),
        2,
        "fresh open must reach Qobuz instead of hitting cached ahead 409"
    );
}
