//! A listener's own Home (`/library/home`), location, layouts, `prefs.json` sync,
//! `first-steps`, `discover/describe`, and `/library/new-releases`, isolated per person.

mod personal_fake;

use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use personal_fake::*;
use pm_api::accounts::Who;
use pm_api::router;
use pm_library::Library;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

fn add_track(lib: &Library, title: &str, artist: &str, album: &str, rec_mbid: &str, rel_mbid: &str) -> i64 {
    let uri = format!("https://musicbrainz.org/recording/{rec_mbid}");
    let tr = pm_model::Track {
        id: None,
        title: title.into(),
        artists: vec![pm_model::Artist {
            id: None,
            name: artist.into(),
            mbid: None,
        }],
        album: Some(pm_model::Album {
            id: None,
            title: album.into(),
            album_artist: Some(artist.into()),
            release_mbid: Some(pm_model::Mbid::parse(rel_mbid).unwrap()),
            release_group_mbid: None,
            year: Some(2024),
            upc: None,
            total_discs: None,
        }),
        track_no: Some(1),
        disc_no: Some(1),
        duration_ms: Some(180_000),
        file: pm_model::AudioFile {
            path: format!("/music/{title}.flac").into(),
            size_bytes: 1000,
            mtime_unix: 1,
            container: "flac".into(),
            format: pm_model::AudioFormat::pcm(44_100, 16, 2),
            duration_ms: Some(180_000),
        },
        recording_mbid: Some(pm_model::Mbid::parse(rec_mbid).unwrap()),
        isrc: None,
        acoustid: None,
        canonical: Some((
            pm_model::MusicUri::parse(&uri).unwrap(),
            pm_model::Confidence::TaggedMbid,
        )),
        replaygain_track_gain_db: None,
        replaygain_album_gain_db: None,
        genres: vec![],
    };
    lib.upsert_track(&tr).unwrap().0
}

#[tokio::test]
async fn listener_home_is_isolated_from_owner_and_other_listeners() {
    let dir = tempfile::tempdir().unwrap();
    let (s, fake, ann, bo) = node(dir.path());
    fake.connected
        .lock()
        .unwrap()
        .extend([ANN.to_string(), BO.to_string()]);
    let rel_a = "833f00e1-781f-4edd-90e4-e52712618862";
    let rel_b = "944f00e1-781f-4edd-90e4-e52712618863";
    let rel_c = "a55f00e1-781f-4edd-90e4-e52712618864";
    let t1 = add_track(
        &s.library.lock().unwrap(),
        "Owner Song",
        "Owner Artist",
        "Owner Album",
        "b1a9c0e9-d987-4042-ae91-78d6a3267d69",
        rel_a,
    );
    let t2 = add_track(
        &s.library.lock().unwrap(),
        "Ann Song",
        "Ann Artist",
        "Ann Album",
        "0c9b1d6e-4e5f-4f3a-9c11-5b7d0a6e2f41",
        rel_b,
    );
    let t3 = add_track(
        &s.library.lock().unwrap(),
        "Bo Song",
        "Bo Artist",
        "Bo Album",
        "6f2b1c7e-1d2a-4b3c-8d4e-5f6a7b8c9d0e",
        rel_c,
    );
    let app = router(s.clone());

    // Owner bookmarks & plays Owner Song/Album
    call(
        &app,
        OWNER,
        "PUT",
        "/v1/bookmarks",
        Some(serde_json::json!({"uri": format!("https://musicbrainz.org/release/{rel_a}")})),
    )
    .await;
    call(
        &app,
        OWNER,
        "PUT",
        "/v1/bookmarks",
        Some(serde_json::json!({"uri": SONG_A})),
    )
    .await;
    call(
        &app,
        OWNER,
        "POST",
        "/v1/library/history",
        Some(serde_json::json!({"track_id": t1})),
    )
    .await;

    // Ann has not played anything yet -> first-steps play step is false even though owner played!
    let (st, fs) = call(&app, &ann, "GET", "/v1/me/first-steps", None).await;
    assert_eq!(st, StatusCode::OK, "first-steps: {fs}");
    let play_step = fs["steps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["id"] == "play")
        .unwrap();
    assert_eq!(
        play_step["done"], false,
        "owner play must not mark listener first-step: {fs}"
    );

    // Ann bookmarks Rel B & Song B, plays Ann Song; Bo bookmarks Rel C & plays Bo Song
    call(
        &app,
        &ann,
        "PUT",
        "/v1/bookmarks",
        Some(serde_json::json!({"uri": format!("https://musicbrainz.org/release/{rel_b}")})),
    )
    .await;
    call(
        &app,
        &ann,
        "PUT",
        "/v1/bookmarks",
        Some(serde_json::json!({"uri": SONG_B})),
    )
    .await;
    call(
        &app,
        &ann,
        "POST",
        "/v1/library/history",
        Some(serde_json::json!({"track_id": t2})),
    )
    .await;

    call(
        &app,
        &bo,
        "PUT",
        "/v1/bookmarks",
        Some(serde_json::json!({"uri": format!("https://musicbrainz.org/release/{rel_c}")})),
    )
    .await;
    call(
        &app,
        &bo,
        "POST",
        "/v1/library/history",
        Some(serde_json::json!({"track_id": t3})),
    )
    .await;

    // Ann's first-steps play step is now true
    let (_, fs2) = call(&app, &ann, "GET", "/v1/me/first-steps", None).await;
    let play_step2 = fs2["steps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["id"] == "play")
        .unwrap();
    assert_eq!(play_step2["done"], true, "{fs2}");

    // Ann's Home has ONLY Ann's bookmarks/plays/forgotten, plus shared library recently_added
    let (st, ann_home) = call(&app, &ann, "GET", "/v1/library/home?limit=12", None).await;
    assert_eq!(st, StatusCode::OK, "ann home: {ann_home}");
    let album_titles = |v: &serde_json::Value, key: &str| -> Vec<String> {
        v[key]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|x| x["title"].as_str().map(String::from))
            .collect()
    };
    assert_eq!(album_titles(&ann_home, "bookmarked_albums"), vec!["Ann Album"]);
    assert_eq!(album_titles(&ann_home, "recently_played"), vec!["Ann Album"]);
    assert_eq!(album_titles(&ann_home, "most_played_albums"), vec!["Ann Album"]);
    assert_eq!(
        ann_home["most_played"][0]["track"]["title"], "Ann Song",
        "{ann_home}"
    );
    assert_eq!(ann_home["history"].as_array().unwrap().len(), 1);
    assert_eq!(ann_home["history"][0]["track"]["title"], "Ann Song");
    assert_eq!(ann_home["stats"]["tracks"], 3);
    assert!(ann_home["forgotten"].as_array().unwrap().is_empty());

    // Owner's and Bo's Homes stay completely separate
    let (st, own_home) = call(&app, OWNER, "GET", "/v1/library/home?limit=12", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(album_titles(&own_home, "bookmarked_albums"), vec!["Owner Album"]);
    assert_eq!(album_titles(&own_home, "recently_played"), vec!["Owner Album"]);

    let (st, bo_home) = call(&app, &bo, "GET", "/v1/library/home?limit=12", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(album_titles(&bo_home, "bookmarked_albums"), vec!["Bo Album"]);
    assert_eq!(album_titles(&bo_home, "recently_played"), vec!["Bo Album"]);

    // Forgotten bookmark for Ann: bookmark Song A (never played by Ann!) -> appears in Ann's forgotten
    call(
        &app,
        &ann,
        "PUT",
        "/v1/bookmarks",
        Some(serde_json::json!({"uri": SONG_A})),
    )
    .await;
    let (st, ann_home2) = call(&app, &ann, "GET", "/v1/library/home?limit=12", None).await;
    assert_eq!(st, StatusCode::OK);
    let forg: Vec<&str> = ann_home2["forgotten"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|x| x["title"].as_str())
        .collect();
    assert_eq!(
        forg,
        vec!["Owner Song"],
        "forgotten bookmarks for Ann: {ann_home2}"
    );
}

#[tokio::test]
async fn listener_location_prefs_sync_and_describe_are_per_person() {
    let dir = tempfile::tempdir().unwrap();
    let (s, fake, ann, bo) = node(dir.path());
    fake.connected
        .lock()
        .unwrap()
        .extend([ANN.to_string(), BO.to_string()]);
    // Pre-seed smart_collections in Ann's prefs.json on homeserver to ensure PUT /me/prefs preserves it
    fake.files.lock().unwrap().entry(ANN.into()).or_default().insert(
        "/priv/pubky.music/prefs.json".into(),
        serde_json::to_vec(&serde_json::json!({
            "version": 1,
            "updated_at": 100,
            "smart_collections": {
                "0035WKVKQDHSM": {"id": "0035WKVKQDHSM", "name": "Keep Me", "rules": [], "reach": "me"}
            }
        }))
        .unwrap(),
    );
    let app = router(s.clone());

    // 1. Location is per-person
    let (st, _) = call(
        &app,
        OWNER,
        "PUT",
        "/v1/home/location",
        Some(serde_json::json!({"city": "Berlin", "lat": 52.52, "lon": 13.405})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, ann_loc) = call(&app, &ann, "GET", "/v1/home/location", None).await;
    assert_eq!(st, StatusCode::OK, "ann loc get: {ann_loc}");
    assert!(
        ann_loc.is_null(),
        "owner location must not leak to ann: {ann_loc}"
    );

    let (st, ann_set) = call(
        &app,
        &ann,
        "PUT",
        "/v1/home/location",
        Some(serde_json::json!({"city": "London", "lat": 51.5074, "lon": -0.1278})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "ann loc put: {ann_set}");
    let (_, bo_loc) = call(&app, &bo, "GET", "/v1/home/location", None).await;
    assert!(bo_loc.is_null(), "ann location must not leak to bo: {bo_loc}");
    let (_, own_loc) = call(&app, OWNER, "GET", "/v1/home/location", None).await;
    assert_eq!(own_loc["label"], "Berlin");

    // 2. Layouts (node defaults readable, node PUT forbidden for listeners) & prefs.json sync
    let (st, hl) = call(&app, &ann, "GET", "/v1/home/layout", None).await;
    assert_eq!(st, StatusCode::OK, "{hl}");
    let (st, _) = call(
        &app,
        &ann,
        "PUT",
        "/v1/home/layout",
        Some(serde_json::json!({"order": [], "hidden": []})),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, prefs) = call(
        &app,
        &ann,
        "PUT",
        "/v1/me/prefs",
        Some(serde_json::json!({
            "home_layout": {"order": ["recently-added"], "hidden": ["stats"]},
            "appearance": {"colour_from": "art"}
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "ann prefs put: {prefs}");
    assert_eq!(prefs["saved_on"], "homeserver", "{prefs}");
    assert_eq!(prefs["home_layout"]["applies"], "yours", "{prefs}");
    // Verify smart_collections in /priv/pubky.music/prefs.json survived!
    let hs_prefs: serde_json::Value = serde_json::from_slice(
        fake.files
            .lock()
            .unwrap()
            .get(ANN)
            .unwrap()
            .get("/priv/pubky.music/prefs.json")
            .unwrap(),
    )
    .unwrap();
    assert_eq!(hs_prefs["smart_collections"]["0035WKVKQDHSM"]["name"], "Keep Me");
    assert_eq!(hs_prefs["appearance"]["colour_from"], "art");

    // 3. discover/describe never leaks owner's streaming plays_from from cached describe2.*!
    s.library
        .lock()
        .unwrap()
        .set_setting(
            "tidal.unofficial",
            &serde_json::json!({
                "enabled": true,
                "quality": "max",
                "session": {"access_token": "owner-tok", "expires_at": 9_999_999_999i64}
            })
            .to_string(),
        )
        .unwrap();
    let cached_uri = "https://tidal.com/track/424242";
    s.library
        .lock()
        .unwrap()
        .set_setting(
            &format!("describe2.{cached_uri}"),
            &serde_json::to_string(&(
                pm_library::db::now_unix(),
                serde_json::json!({
                    "uri": cached_uri,
                    "kind": "track",
                    "title": "Cached Song",
                    "page": cached_uri,
                    "plays_from": {
                        "service": "tidal",
                        "kind": "track",
                        "id": "424242",
                        "label": "TIDAL",
                        "mode": "full"
                    },
                    "connect": []
                }),
            ))
            .unwrap(),
        )
        .unwrap();
    let (st, ann_desc) = call(
        &app,
        &ann,
        "POST",
        "/v1/discover/describe",
        Some(serde_json::json!({"uris": [cached_uri], "cached_only": true})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "ann describe: {ann_desc}");
    assert!(
        ann_desc[0]["plays_from"].is_null(),
        "owner's tidal sign-in leaked in cached describe: {ann_desc}"
    );
    assert!(
        ann_desc[0]["connect"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "tidal"),
        "listener without tidal should be offered connect: {ann_desc}"
    );
    let (st, own_desc) = call(
        &app,
        OWNER,
        "POST",
        "/v1/discover/describe",
        Some(serde_json::json!({"uris": [cached_uri], "cached_only": true})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "own describe: {own_desc}");
    assert_eq!(
        own_desc[0]["plays_from"]["service"], "tidal",
        "owner still sees tidal plays_from: {own_desc}"
    );

    // 4. new-releases open for listener
    let (st, nr) = call(&app, &ann, "GET", "/v1/library/new-releases", None).await;
    assert_eq!(st, StatusCode::OK, "ann new-releases: {nr}");
}

#[tokio::test]
async fn listener_home_handles_disconnected_older_grant_down_and_revoke() {
    let dir = tempfile::tempdir().unwrap();
    let (s, fake, ann, _) = node(dir.path());
    let app = router(s.clone());

    // 1. Disconnected listener: /library/home and /me/prefs still open gracefully
    let (st, h) = call(&app, &ann, "GET", "/v1/library/home", None).await;
    assert_eq!(st, StatusCode::OK, "disconnected home: {h}");
    assert_eq!(h["bookmarked_albums"].as_array().unwrap().len(), 0);
    let (st, p) = call(
        &app,
        &ann,
        "PUT",
        "/v1/me/prefs",
        Some(serde_json::json!({"appearance": {"colour_from": "art"}})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "disconnected prefs put: {p}");
    assert_eq!(p["saved_on"], "node", "{p}");

    // 2. Connected with older grant (no PREFS_CAPABILITY): works locally, older_grant is reported, no Ring error
    fake.connected.lock().unwrap().insert(ANN.to_string());
    fake.no_prefs.lock().unwrap().insert(ANN.to_string());
    let (st, hs_old) = call(&app, &ann, "GET", "/v1/me/homeserver", None).await;
    assert_eq!(st, StatusCode::OK, "homeserver status: {hs_old}");
    assert_eq!(hs_old["older_grant"], true, "older_grant flag: {hs_old}");
    let (st, p2) = call(&app, &ann, "GET", "/v1/me/prefs", None).await;
    assert_eq!(st, StatusCode::OK, "no_prefs get: {p2}");
    assert_eq!(p2["saved_on"], "node");
    assert_eq!(p2["appearance"]["colour_from"]["value"], "art");

    // 3. Grant upgraded + homeserver down: Home still opens
    fake.no_prefs.lock().unwrap().remove(ANN);
    let (st, hs_new) = call(&app, &ann, "GET", "/v1/me/homeserver", None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        hs_new.get("older_grant").is_none() || hs_new["older_grant"] == false,
        "upgraded grant clears older_grant: {hs_new}"
    );
    fake.down.store(true, Ordering::SeqCst);
    let (st, h_down) = call(&app, &ann, "GET", "/v1/library/home", None).await;
    assert_eq!(st, StatusCode::OK, "hs down home: {h_down}");
    let (st, p_down) = call(&app, &ann, "GET", "/v1/me/prefs", None).await;
    assert_eq!(st, StatusCode::OK, "hs down prefs: {p_down}");
    assert_eq!(p_down["saved_on"], "node");

    // 4. Homeserver recovers -> pending prefs push to homeserver
    fake.down.store(false, Ordering::SeqCst);
    let (st, p_up) = call(&app, &ann, "GET", "/v1/me/prefs", None).await;
    assert_eq!(st, StatusCode::OK, "hs back prefs: {p_up}");
    assert_eq!(p_up["saved_on"], "homeserver", "{p_up}");

    // 5. Account removed mid-flight while GET /me/prefs waits on homeserver read -> rejects cleanly
    let read_guard = fake.read_gate.write().await;
    let app_c = app.clone();
    let ann_c = ann.clone();
    let req = tokio::spawn(async move { call(&app_c, &ann_c, "GET", "/v1/me/prefs", None).await });
    tokio::time::timeout(Duration::from_secs(2), fake.read_started.notified())
        .await
        .expect("read started");
    let app_rm = app.clone();
    let rm =
        tokio::spawn(async move { call(&app_rm, OWNER, "DELETE", &format!("/v1/people/{ANN}"), None).await });
    tokio::time::sleep(Duration::from_millis(30)).await;
    drop(read_guard);
    let (st_rm, _) = rm.await.unwrap();
    assert_eq!(st_rm, StatusCode::OK);
    let (st_after, body_after) = req.await.unwrap();
    assert_eq!(
        st_after,
        StatusCode::CONFLICT,
        "revoked mid-flight must reject cleanly: {body_after}"
    );
    let lib = s.library.lock().unwrap();
    assert!(
        lib.get_setting(&format!("me.prefs.{ANN}")).unwrap().is_none(),
        "me.prefs.{ANN} must not be resurrected after Remove"
    );
}

#[tokio::test]
async fn describe_personal_provider_cache_and_legacy_playlists_do_not_leak() {
    let _api_guard = pm_sources::qobuz::API_TEST_LOCK.lock().await;
    let pinakes_seen: Arc<Mutex<Vec<String>>> = Default::default();
    let pinakes_c = pinakes_seen.clone();
    let pl_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let pinakes_base = format!("http://127.0.0.1:{}", pl_listener.local_addr().unwrap().port());
    let pinakes_mock = Router::new()
        .route(
            "/v1/lookup",
            post({
                let seen = pinakes_c.clone();
                move |Json(body): Json<serde_json::Value>| {
                    if let Some(uris) = body["uris"].as_array() {
                        let mut g = seen.lock().unwrap();
                        for u in uris {
                            if let Some(s) = u.as_str() {
                                g.push(format!("lookup:{s}"));
                            }
                        }
                    }
                    async move { Json(serde_json::json!({"cards": []})) }
                }
            }),
        )
        .route(
            "/v1/resolve",
            post({
                let seen = pinakes_c.clone();
                move |Json(body): Json<serde_json::Value>| {
                    if let Some(u) = body["uri"].as_str() {
                        seen.lock().unwrap().push(format!("resolve:{u}"));
                    }
                    async move { Json(serde_json::json!({"status": "not_found"})) }
                }
            }),
        );
    tokio::spawn(async move { axum::serve(pl_listener, pinakes_mock).await.unwrap() });

    let ql = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let qobuz_base = format!("http://127.0.0.1:{}", ql.local_addr().unwrap().port());
    let qobuz_mock = Router::new().route(
        "/track/get",
        get(|headers: HeaderMap| {
            let tok = headers
                .get("x-user-auth-token")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            async move {
                if tok != "ann-qobuz-tok" {
                    return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({})));
                }
                (
                    StatusCode::OK,
                    Json(serde_json::json!({
                        "id": 5966783,
                        "title": "Ann Private Qobuz Title",
                        "duration": 200,
                        "performer": {"name": "Ann Qobuz Artist"},
                        "album": {"id": "0060253780968", "title": "Ann Qobuz Album", "image": {"large": "https://img/ann.jpg"}}
                    })),
                )
            }
        }),
    );
    tokio::spawn(async move { axum::serve(ql, qobuz_mock).await.unwrap() });
    pm_sources::qobuz::set_api_base(&qobuz_base);

    let dir = tempfile::tempdir().unwrap();
    let (s, _fake, ann, bo) = node_with_pubky(
        dir.path(),
        pm_pubky::PmPubkyConfig {
            pinakes_base: pinakes_base.clone(),
            user_agent_contact: "test@example.org".into(),
            ..Default::default()
        },
    );
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            "qobuz.app",
            &serde_json::json!({"id": "100000000", "secret": "s3cret"}).to_string(),
        )
        .unwrap();
        Who::Listener(ANN.into())
            .put(
                &lib,
                "qobuz.unofficial",
                Some(
                    &serde_json::json!({
                        "enabled": true,
                        "session": {"token": "ann-qobuz-tok", "user_id": "2", "hires": true}
                    })
                    .to_string(),
                ),
            )
            .unwrap();
        // Legacy cached playlist entry in shared describe2.* (no owner established)
        let legacy_pl = "https://open.qobuz.com/playlist/999";
        lib.set_setting(
            &format!("describe2.{legacy_pl}"),
            &serde_json::to_string(&(
                pm_library::db::now_unix(),
                serde_json::json!({
                    "uri": legacy_pl,
                    "kind": "playlist",
                    "title": "Legacy Private Playlist",
                    "artist": "Secret Owner",
                    "image": "https://img/legacy.jpg",
                    "page": legacy_pl,
                    "also_on": []
                }),
            ))
            .unwrap(),
        )
        .unwrap();
    }
    let app = router(s.clone());

    // 1. Legacy cached playlist entry must fail closed for everyone (including cached_only)
    for tok in [ann.as_str(), bo.as_str(), OWNER] {
        let (st, d) = call(
            &app,
            tok,
            "POST",
            "/v1/discover/describe",
            Some(serde_json::json!({"uris": ["https://open.qobuz.com/playlist/999"], "cached_only": true})),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{d}");
        assert!(d[0]["title"].is_null(), "legacy playlist leaked to {tok}: {d}");
        assert!(d[0]["artist"].is_null(), "legacy playlist artist leaked: {d}");
        assert!(d[0]["image"].is_null(), "legacy playlist image leaked: {d}");
    }

    // 2. Personal URLs (streaming playlists, /priv/ pubky) must NEVER be sent to Pinakes
    let personal_pl = "https://open.qobuz.com/playlist/777";
    let priv_post = format!("pubky://{ANN}/priv/social/v1/posts/001");
    let (st, _) = call(
        &app,
        &ann,
        "POST",
        "/v1/discover/describe",
        Some(serde_json::json!({"uris": [personal_pl, priv_post]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 3. Ann describes a Qobuz track using her own sign-in; result must NOT go to shared describe2.*
    let q_track = "https://open.qobuz.com/track/5966783";
    let (st, ann_desc) = call(
        &app,
        &ann,
        "POST",
        "/v1/discover/describe",
        Some(serde_json::json!({"uris": [q_track]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{ann_desc}");
    assert_eq!(ann_desc[0]["title"], "Ann Private Qobuz Title");
    assert!(
        s.library
            .lock()
            .unwrap()
            .get_setting(&format!("describe2.{q_track}"))
            .unwrap()
            .is_none(),
        "per-person provider response must not be stored in shared describe2.*"
    );

    // Bo and Owner calling describe (cached_only or full) must NEVER receive Ann's cached provider metadata
    for other in [bo.as_str(), OWNER] {
        let (st, d) = call(
            &app,
            other,
            "POST",
            "/v1/discover/describe",
            Some(serde_json::json!({"uris": [q_track], "cached_only": true})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert!(
            d[0]["title"].is_null(),
            "Ann's cached Qobuz metadata leaked to {other}: {d}"
        );
    }

    // Ann herself (with the same Qobuz sign-in) gets her cached entry, and loses it after sign-out
    let (st, ann_cached) = call(
        &app,
        &ann,
        "POST",
        "/v1/discover/describe",
        Some(serde_json::json!({"uris": [q_track], "cached_only": true})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(ann_cached[0]["title"], "Ann Private Qobuz Title");

    let (st, _) = call(&app, &ann, "DELETE", "/v1/sources/qobuz/unofficial/login", None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, ann_after_out) = call(
        &app,
        &ann,
        "POST",
        "/v1/discover/describe",
        Some(serde_json::json!({"uris": [q_track], "cached_only": true})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        ann_after_out[0]["title"].is_null(),
        "signed-out listener should not keep old Qobuz account's private cache: {ann_after_out}"
    );

    tokio::time::sleep(Duration::from_millis(80)).await;
    let sent = pinakes_seen.lock().unwrap().clone();
    assert!(
        !sent
            .iter()
            .any(|x| x.contains("playlist/777") || x.contains("/priv/")),
        "personal URLs must never be sent to Pinakes: {sent:?}"
    );
}

#[tokio::test]
async fn listener_home_recently_played_items_includes_uri_only_streaming_plays() {
    let dir = tempfile::tempdir().unwrap();
    let (s, _fake, ann, bo) = node(dir.path());
    let app = router(s.clone());

    // Ann plays a URI-only TIDAL streaming track in This browser (no library album id)
    let (st, hist_post) = call(
        &app,
        &ann,
        "POST",
        "/v1/library/history",
        Some(serde_json::json!({
            "uri": "https://tidal.com/track/778",
            "title": "Tidal Stream Song",
            "artist": "TIDAL Artist",
            "album": "Tidal Stream Album",
            "image": "https://img/tidal-778.jpg",
            "duration_ms": 190000,
            "zone": "browser"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "streaming play post: {hist_post}");

    // Real Home response must include the URI-only streaming play in recently_played_items
    let (st, ann_home) = call(&app, &ann, "GET", "/v1/library/home?limit=12", None).await;
    assert_eq!(st, StatusCode::OK, "ann home: {ann_home}");
    let items = ann_home["recently_played_items"]
        .as_array()
        .expect("recently_played_items must be present on listener Home");
    assert_eq!(items.len(), 1, "expected streaming play item: {ann_home}");
    assert_eq!(items[0]["kind"], "track");
    assert_eq!(items[0]["title"], "Tidal Stream Song");
    assert_eq!(items[0]["artist"], "TIDAL Artist");
    assert_eq!(items[0]["page"], "https://tidal.com/track/778");
    assert_eq!(items[0]["playable"], "tidal:track:778");
    assert_eq!(items[0]["image"], "https://img/tidal-778.jpg");

    // Bo's Home must not see Ann's streaming play
    let (st, bo_home) = call(&app, &bo, "GET", "/v1/library/home?limit=12", None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        bo_home["recently_played_items"]
            .as_array()
            .is_some_and(|a| a.is_empty()),
        "Ann's streaming play leaked to Bo: {bo_home}"
    );
}
