//! Integration tests for Pinakes suggested tags: bulk lookup, slow paced resolve,
//! 429/503 Retry-After cooldown persistence, label cleaning & credit provenance,
//! search/discover/smart-collection filtering, and owner/listener/guest capabilities.

use super::*;
use crate::{accounts, people};
use axum::{
    extract::State as AxumState,
    http::{header, StatusCode},
    routing::post,
    Json, Router,
};
use pm_model::{Album, Artist, AudioFile, AudioFormat, Isrc, Mbid, Track};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex,
};
use std::time::Duration;

fn mk_track(
    path: &str,
    title: &str,
    artist: (&str, &str),
    album: (&str, &str),
    rec_mbid: Option<&str>,
    isrc: Option<&str>,
) -> Track {
    let (artist_name, artist_mbid) = artist;
    let (album_title, rg_mbid) = album;
    Track {
        id: None,
        title: title.into(),
        artists: vec![Artist {
            id: None,
            name: artist_name.into(),
            mbid: Some(Mbid::parse(artist_mbid).unwrap()),
        }],
        album: Some(Album {
            id: None,
            title: album_title.into(),
            album_artist: Some(artist_name.into()),
            release_mbid: None,
            release_group_mbid: Some(Mbid::parse(rg_mbid).unwrap()),
            year: Some(2022),
            upc: None,
            total_discs: None,
        }),
        track_no: Some(1),
        disc_no: Some(1),
        duration_ms: Some(180_000),
        file: AudioFile {
            path: path.into(),
            size_bytes: 1000,
            mtime_unix: 10,
            container: "flac".into(),
            format: AudioFormat::pcm(44_100, 16, 2),
            duration_ms: Some(180_000),
        },
        recording_mbid: rec_mbid.map(|m| Mbid::parse(m).unwrap()),
        isrc: isrc.map(|i| Isrc::parse(i).unwrap()),
        acoustid: None,
        canonical: None,
        replaygain_track_gain_db: None,
        replaygain_album_gain_db: None,
        genres: vec!["Ambient".into(), "Rock".into()],
    }
}

#[derive(Default)]
struct MockPinakes {
    lookup_batches: Mutex<Vec<Vec<String>>>,
    resolved_uris: Mutex<Vec<String>>,
    rate_limit_next_resolve: AtomicUsize,
}

#[tokio::test]
async fn suggested_tags_bulk_slow_resolve_search_smart_and_cooldown() {
    let mp = Arc::new(MockPinakes::default());
    let rec1 = "11111111-1111-1111-1111-111111111111";
    let rec2 = "22222222-2222-2222-2222-222222222222";
    let rg1 = "aaaa1111-1111-1111-1111-111111111111";
    let ar1 = "bbbb1111-1111-1111-1111-111111111111";

    let mp_lookup = mp.clone();
    let mp_resolve = mp.clone();
    let mock = Router::new()
        .route(
            "/v1/resources/lookup",
            post(move |AxumState(st): AxumState<Arc<MockPinakes>>, Json(body): Json<serde_json::Value>| async move {
                let uris: Vec<String> = body["uris"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect();
                st.lookup_batches.lock().unwrap().push(uris.clone());
                let mut cards = Vec::new();
                for u in uris {
                    if u.ends_with(rec1) {
                        cards.push(serde_json::json!({
                            "id": "c1",
                            "uri": u,
                            "status": "ok",
                            "type": "MusicRecording",
                            "labels": ["chill", "music", "The_Band", "spotify"]
                        }));
                    }
                }
                Json(serde_json::Value::Array(cards))
            })
            .with_state(mp_lookup),
        )
        .route(
            "/v1/resolve",
            post(move |AxumState(st): AxumState<Arc<MockPinakes>>, Json(body): Json<serde_json::Value>| async move {
                let left = st.rate_limit_next_resolve.load(Ordering::SeqCst);
                if left > 0 {
                    st.rate_limit_next_resolve.store(left - 1, Ordering::SeqCst);
                    return (
                        StatusCode::TOO_MANY_REQUESTS,
                        [(header::RETRY_AFTER, "120")],
                        Json(serde_json::json!({"error": "slow down"})),
                    )
                        .into_response();
                }
                let uri = body["uri"].as_str().unwrap_or("").to_string();
                st.resolved_uris.lock().unwrap().push(uri.clone());
                if uri.ends_with(rg1) {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "g1",
                            "uri": uri,
                            "status": "ok",
                            "type": "MusicAlbum",
                            "labels": ["dream pop"],
                            "credits": [{
                                "field": "genre",
                                "provider": "musicbrainz",
                                "author": "MusicBrainz contributors",
                                "license": "CC-BY-NC-SA-3.0",
                                "license_url": "https://creativecommons.org/licenses/by-nc-sa/3.0/",
                                "source_url": uri,
                            }],
                            "details": {
                                "facts": {
                                    "genre": "ambient; shoegaze"
                                }
                            }
                        })),
                    )
                        .into_response();
                }
                if uri.ends_with(ar1) {
                    return (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "id": "a1",
                            "uri": uri,
                            "status": "ok",
                            "type": "MusicGroup",
                            "labels": ["ambient", "electronic", "Band"],
                        })),
                    )
                        .into_response();
                }
                (
                    StatusCode::NOT_FOUND,
                    Json(serde_json::json!({"error": "not found"})),
                )
                    .into_response()
            })
            .with_state(mp_resolve),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), Some("s3cret"), pubky).await;
    s.set_contact("test@example.org").unwrap();

    // Two library tracks: rec1 has song-level label from bulk lookup, rec2 gets album & artist suggestions only;
    // plain rec2 is NEVER resolved by POST /v1/resolve!
    let (tid1, _tid2) = {
        let lib = s.library.lock().expect("library");
        let id1 = lib
            .upsert_track(&mk_track(
                "/m/1.flac",
                "One",
                ("The Band", ar1),
                ("Album", rg1),
                Some(rec1),
                Some("USAAA1100001"),
            ))
            .unwrap()
            .0;
        let id2 = lib
            .upsert_track(&mk_track(
                "/m/2.flac",
                "Two",
                ("The Band", ar1),
                ("Album", rg1),
                Some(rec2),
                None,
            ))
            .unwrap()
            .0;
        (id1, id2)
    };

    // Pass 1: bulk lookup finds `rec1`, resolve runs ONLY for album (`rg1`) & artist (`ar1`), never `rec2`
    let report = crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert!(report.bulk_asked >= 4);
    assert_eq!(report.bulk_found, 1);
    assert_eq!(report.resolved, 2);
    let resolved = mp.resolved_uris.lock().unwrap().clone();
    assert!(
        !resolved.iter().any(|u| u.ends_with(rec2)),
        "plain library recordings must never hit /resolve: {resolved:?}"
    );
    assert!(resolved.iter().any(|u| u.ends_with(rg1)));
    assert!(resolved.iter().any(|u| u.ends_with(ar1)));

    // Verify ordering (song -> album -> artist), cleaning, artist-name dropping, and deduping
    let app = router(s.clone());
    let (st, v) = call_auth(
        &app,
        "GET",
        &format!("/v1/tags/suggested?track_id={tid1}"),
        "s3cret",
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    let tags: Vec<(&str, &str)> = v["tags"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| (t["from"].as_str().unwrap(), t["label"].as_str().unwrap()))
        .collect();
    assert_eq!(
        tags,
        vec![
            ("song", "chill"),
            ("album", "dream-pop"),
            ("album", "ambient"),
            ("album", "shoegaze"),
            ("artist", "electronic"),
        ],
        "{v}"
    );
    assert_eq!(v["credits"][0]["license"], "CC-BY-NC-SA-3.0");

    // Item page includes suggested_tags
    let (st, item_pg) = call_auth(&app, "GET", &format!("/v1/item/song/lib-{tid1}"), "s3cret").await;
    assert_eq!(st, StatusCode::OK, "{item_pg}");
    assert!(
        !item_pg["suggested_tags"].as_array().unwrap().is_empty(),
        "{item_pg}"
    );

    // Tag picker suggestions include `suggested` and drop doubles of file's `ambient` genre!
    let (st, picker) = call_auth(
        &app,
        "GET",
        &format!("/v1/tags/suggestions?track_id={tid1}"),
        "s3cret",
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{picker}");
    let sugg_labels: Vec<&str> = picker["suggested"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x["label"].as_str().unwrap())
        .collect();
    assert!(sugg_labels.contains(&"ambient"), "{picker}");
    let genre_labels: Vec<&str> = picker["genres"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x["label"].as_str().unwrap())
        .collect();
    assert!(
        !genre_labels.contains(&"ambient"),
        "double of file genre must be dropped: {picker}"
    );
    assert!(genre_labels.contains(&"rock"), "{picker}");

    // Tag search `#ambient` / `tags=ambient` returns songs via suggested tags with `suggested: "#ambient"`
    // and `?suggested=false` leaves them out!
    let req = Request::builder()
        .method("GET")
        .uri("/v1/search?q=%23ambient&in=library")
        .header("authorization", "Bearer s3cret")
        .body(axum::body::Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body = axum::body::to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
    let text = String::from_utf8(body.to_vec()).unwrap();
    assert!(text.contains("\"suggested\":\"#ambient\""), "{text}");
    assert!(!text.contains("\"tagged\":"), "{text}");

    let req_nosug = Request::builder()
        .method("GET")
        .uri("/v1/search?q=%23ambient&in=library&suggested=false")
        .header("authorization", "Bearer s3cret")
        .body(axum::body::Body::empty())
        .unwrap();
    let resp2 = app.clone().oneshot(req_nosug).await.unwrap();
    let text2 = String::from_utf8(
        axum::body::to_bytes(resp2.into_body(), 1024 * 1024)
            .await
            .unwrap()
            .to_vec(),
    )
    .unwrap();
    assert!(
        !text2.contains("\"suggested\":"),
        "filter must omit suggested tags: {text2}"
    );

    // Smart collection: `reach: "me"` returns 0 matches for suggested tags; `reach: "suggested"` returns both!
    let (st, me_res) = as_who(
        &app,
        "POST",
        "/v1/smart/preview".into(),
        "s3cret",
        Some(serde_json::json!({"reach": "me", "tags": ["shoegaze"]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{me_res}");
    assert_eq!(me_res["matched"], 0, "reach me must NEVER match suggested tags");

    let (st, sug_smart) = as_who(
        &app,
        "POST",
        "/v1/smart/preview".into(),
        "s3cret",
        Some(serde_json::json!({"reach": "suggested", "tags": ["shoegaze"]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{sug_smart}");
    assert_eq!(sug_smart["matched"], 2, "{sug_smart}");

    // Status endpoint + capability checks (owner, listener OK; guest 403)
    let (st, status) = call_auth(&app, "GET", "/v1/tags/suggested/status", "s3cret").await;
    assert_eq!(st, StatusCode::OK, "{status}");
    assert_eq!(status["with_tags"], 2, "{status}");
    assert_eq!(status["enabled"], true, "{status}");

    s.library
        .lock()
        .unwrap()
        .set_setting(
            "people",
            &serde_json::json!({
                "people": [{
                    "key": ROSTER_KEY,
                    "name": "Ann",
                    "access": "homeserver_music",
                    "music_enabled": true,
                    "added_at": 1
                }]
            })
            .to_string(),
        )
        .unwrap();
    let ann_tok = accounts::mint(&s, ROSTER_KEY).unwrap();
    let _ = people::load(&s);

    // Create a party guest token cleanly via POST /v1/party + /v1/party/join
    let (st, zones) = call_auth(&app, "GET", "/v1/zones", "s3cret").await;
    assert_eq!(st, StatusCode::OK, "{zones}");
    let zone = zones[0]["id"].as_str().unwrap().to_string();
    let (st, made) = as_who(
        &app,
        "POST",
        "/v1/party".into(),
        "s3cret",
        Some(serde_json::json!({"zone": zone})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{made}");
    let code = made["url"]
        .as_str()
        .unwrap()
        .rsplit('/')
        .next()
        .unwrap()
        .to_string();
    let join_req = Request::builder()
        .method("POST")
        .uri("/v1/party/join")
        .header("content-type", "application/json")
        .body(Body::from(
            serde_json::json!({"code": code, "name": "Guest"}).to_string(),
        ))
        .unwrap();
    let join_resp = app.clone().oneshot(join_req).await.unwrap();
    assert_eq!(join_resp.status(), StatusCode::OK);
    let join_bytes = join_resp.into_body().collect().await.unwrap().to_bytes();
    let join_v: serde_json::Value = serde_json::from_slice(&join_bytes).unwrap();
    let guest_tok = join_v["token"].as_str().unwrap().to_string();

    let (st, _) = call_auth(
        &app,
        "GET",
        &format!("/v1/tags/suggested?track_id={tid1}"),
        &ann_tok,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = call_auth(&app, "GET", "/v1/tags/suggested/status", &ann_tok).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = call_auth(
        &app,
        "GET",
        &format!("/v1/tags/suggested?track_id={tid1}"),
        &guest_tok,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _) = call_auth(&app, "GET", "/v1/tags/suggested/status", &guest_tok).await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 429 Retry-After persists cooldown in settings across passes
    mp.rate_limit_next_resolve.store(1, Ordering::SeqCst);
    {
        let lib = s.library.lock().expect("library");
        lib.mark_wanted_uri(
            "https://tidal.com/track/999",
            "",
            "track",
            "open",
            None,
            None,
            &[],
            100,
        )
        .unwrap();
    }
    let cd_rep = crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert!(cd_rep.cooled_down, "{cd_rep:?}");
    let rep_blocked = crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert!(rep_blocked.cooled_down && rep_blocked.resolved == 0);

    // Switch OFF hides suggested tags everywhere
    let (st, sw) = as_who(
        &app,
        "PUT",
        "/v1/node/settings".into(),
        "s3cret",
        Some(serde_json::json!({"suggested_tags": false})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{sw}");
    assert_eq!(sw["suggested_tags"], false);
    let (st, off_v) = call_auth(
        &app,
        "GET",
        &format!("/v1/tags/suggested?track_id={tid1}"),
        "s3cret",
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(off_v["tags"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn catalogue_chunking_invalidation_and_stopgap_replacement() {
    use axum::routing::get;
    use std::sync::atomic::AtomicBool;

    let cat_on = Arc::new(AtomicBool::new(false));
    let lookup_batches: Arc<Mutex<Vec<Vec<String>>>> = Default::default();
    let resolve_uris: Arc<Mutex<Vec<String>>> = Default::default();

    let rec1 = "11111111-1111-4111-8111-111111111101";
    let cat_info = cat_on.clone();
    let cat_lookup = cat_on.clone();
    let batches_ref = lookup_batches.clone();
    let res_ref = resolve_uris.clone();

    let mock = Router::new()
        .route(
            "/v1/info",
            get(move || {
                let on = cat_info.load(Ordering::SeqCst);
                async move {
                    Json(serde_json::json!({
                        "catalogues": [{ "name": "musicbrainz", "enabled": on }]
                    }))
                }
            }),
        )
        .route(
            "/v1/resources/lookup",
            post(move |Json(body): Json<serde_json::Value>| {
                let batches_ref = batches_ref.clone();
                let on = cat_lookup.load(Ordering::SeqCst);
                async move {
                    let uris: Vec<String> = body["uris"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect();
                    batches_ref.lock().unwrap().push(uris.clone());
                    if on {
                        let cards: Vec<_> = uris
                            .into_iter()
                            .filter(|u| {
                                u.ends_with(rec1) || u.contains("/recording/11111111-1111-4111-8111-")
                            })
                            .map(|u| {
                                serde_json::json!({
                                    "id": format!("mb:{u}"),
                                    "uri": u,
                                    "status": "ok",
                                    "type": "MusicRecording",
                                    "labels": ["dub-techno"],
                                    "credits": []
                                })
                            })
                            .collect();
                        Json(serde_json::Value::Array(cards))
                    } else {
                        Json(serde_json::json!([]))
                    }
                }
            }),
        )
        .route(
            "/v1/resolve",
            post(move |Json(body): Json<serde_json::Value>| {
                let res_ref = res_ref.clone();
                async move {
                    let u = body["uri"].as_str().unwrap_or("").to_string();
                    res_ref.lock().unwrap().push(u.clone());
                    if u.ends_with(rec1) {
                        (
                            StatusCode::OK,
                            Json(serde_json::json!({
                                "id": "res-stopgap",
                                "uri": u,
                                "status": "ok",
                                "type": "MusicRecording",
                                "labels": [],
                                "credits": [{
                                    "field": "genre",
                                    "provider": "musicbrainz",
                                    "license": "CC-BY-NC-SA-3.0"
                                }],
                                "details": { "facts": { "genre": "trip hop" } }
                            })),
                        )
                            .into_response()
                    } else {
                        (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "none"}))).into_response()
                    }
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), Some("s3cret"), pubky).await;
    s.set_contact("test@example.org").unwrap();

    // 10 library tracks -> 10 recordings + artist + album (> 8 chunk size!).
    let ar1 = "bbbb1111-1111-4111-8111-111111111101";
    let rg1 = "aaaa1111-1111-4111-8111-111111111101";
    let mut tids = Vec::new();
    {
        let lib = s.library.lock().expect("library");
        for i in 1..=10 {
            let rec = format!("11111111-1111-4111-8111-1111111111{i:02}");
            let tid = lib
                .upsert_track(&mk_track(
                    &format!("/m/{i}.flac"),
                    &format!("Song {i}"),
                    ("Act", ar1),
                    ("LP", rg1),
                    Some(&rec),
                    None,
                ))
                .unwrap()
                .0;
            tids.push(tid);
        }
        // Mark rec1, rec2, and rec3 wanted while catalogue is OFF so resolve answers stopgap on
        // rec1 & 404 ('none') on rec2, while lookup_empty marks rec3 before catalogue flips ON.
        lib.mark_wanted_uri(
            &format!("https://musicbrainz.org/recording/{rec1}"),
            "",
            "track",
            "open",
            Some(rec1),
            None,
            &[],
            100,
        )
        .unwrap();
        lib.mark_wanted_uri(
            "https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111102",
            "",
            "track",
            "open",
            Some("11111111-1111-4111-8111-111111111102"),
            None,
            &[],
            101,
        )
        .unwrap();
        lib.upsert_pinakes_card(&pm_library::suggested_tags::PinakesCardWrite {
            uri: "https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111103".into(),
            kind: "track".into(),
            mbid: None,
            isrcs: Vec::new(),
            labels: Vec::new(),
            genres: Vec::new(),
            credits: Vec::new(),
            status: "lookup_empty".into(),
            fetched_at: 100,
            next_retry_at: 9_999_999_999,
        })
        .unwrap();
    }

    let rep1 = crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert!(!rep1.catalogue_on);
    assert!(
        lookup_batches
            .lock()
            .unwrap()
            .iter()
            .all(|b| !b.is_empty() && b.len() <= 8),
        "all catalogue lookup batches must be <= 8 URIs: {:?}",
        *lookup_batches.lock().unwrap()
    );
    assert!(!resolve_uris.lock().unwrap().is_empty());
    {
        let lib = s.library.lock().expect("library");
        let tags1 = lib.suggested_tags_for_track(pm_model::TrackId(tids[0])).unwrap();
        let labels1: Vec<&str> = tags1.iter().map(|t| t.label.as_str()).collect();
        assert_eq!(
            labels1,
            vec!["trip-hop"],
            "expected stopgap genre while catalogue is OFF"
        );
    }

    // Flip Pinakes /v1/info catalogue ON and mark rec1 fallback due for upgrade on next pass:
    cat_on.store(true, Ordering::SeqCst);
    lookup_batches.lock().unwrap().clear();
    let prev_resolves = resolve_uris.lock().unwrap().len();
    let rep2 = crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert!(rep2.invalidated, "{rep2:?}");
    assert!(rep2.catalogue_on, "{rep2:?}");
    assert!(
        lookup_batches
            .lock()
            .unwrap()
            .iter()
            .all(|b| !b.is_empty() && b.len() <= 8),
        "batches must stay <= 8 after catalogue turns on: {:?}",
        *lookup_batches.lock().unwrap()
    );
    // Switching catalogue ON must NOT hit /v1/resolve for any MusicBrainz entities!
    assert_eq!(resolve_uris.lock().unwrap().len(), prev_resolves);
    {
        let lib = s.library.lock().expect("library");
        let tags1 = lib.suggested_tags_for_track(pm_model::TrackId(tids[0])).unwrap();
        let labels1: Vec<&str> = tags1.iter().map(|t| t.label.as_str()).collect();
        assert_eq!(
            labels1,
            vec!["dub-techno"],
            "stopgap trip-hop genre must be replaced when catalogue labels arrive"
        );
        // Both 'none' (rec2) and 'lookup_empty' (rec3) must invalidate and recover tags cleanly.
        let labels2: Vec<String> = lib
            .suggested_tags_for_track(pm_model::TrackId(tids[1]))
            .unwrap()
            .into_iter()
            .map(|t| t.label)
            .collect();
        assert_eq!(labels2, vec!["dub-techno"], "'none' entry did not refresh");
        let labels3: Vec<String> = lib
            .suggested_tags_for_track(pm_model::TrackId(tids[2]))
            .unwrap()
            .into_iter()
            .map(|t| t.label)
            .collect();
        assert_eq!(
            labels3,
            vec!["dub-techno"],
            "'lookup_empty' entry did not refresh"
        );
    }
}

#[tokio::test]
async fn service_isrc_resolves_via_mb_gate_and_populates_catalogue_labels() {
    use axum::routing::get;

    let mb_rec = "99991111-1111-4111-8111-111111111111";
    let mb_art = "88881111-1111-4111-8111-111111111111";
    let mb_rec2 = "99992222-1111-4111-8111-111111111111";

    let mb_mock = Router::new().route(
        "/isrc/{code}",
        get(
            move |axum::extract::Path(code): axum::extract::Path<String>| async move {
                let rec_id = if code == "GBXYZ2200007" { mb_rec } else { mb_rec2 };
                Json(serde_json::json!({
                    "recordings": [{
                        "id": rec_id,
                        "title": "Service Song",
                        "artist-credit": [{
                            "name": "Boardwalk",
                            "artist": { "id": mb_art, "name": "Boardwalk" }
                        }]
                    }]
                }))
            },
        ),
    );
    let mb_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mb_port = mb_l.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(mb_l, mb_mock).await.unwrap() });

    let pk_mock = Router::new()
        .route(
            "/v1/info",
            get(|| async {
                Json(serde_json::json!({
                    "catalogues": [{ "name": "musicbrainz", "enabled": true }]
                }))
            }),
        )
        .route(
            "/v1/resources/lookup",
            post(move |Json(body): Json<serde_json::Value>| async move {
                let uris = body["uris"].as_array().cloned().unwrap_or_default();
                let mut cards = Vec::new();
                for u in uris.into_iter().filter_map(|v| v.as_str().map(str::to_string)) {
                    if u.ends_with(mb_rec) || u.ends_with(mb_rec2) {
                        cards.push(serde_json::json!({
                            "id": "mb-r",
                            "uri": u,
                            "status": "ok",
                            "type": "MusicRecording",
                            "labels": ["acid-house"]
                        }));
                    } else if u.ends_with(mb_art) {
                        cards.push(serde_json::json!({
                            "id": "mb-a",
                            "uri": u,
                            "status": "ok",
                            "type": "MusicGroup",
                            // Artist name "boardwalk" should be stripped!
                            "labels": ["Boardwalk", "chicago-house"]
                        }));
                    }
                }
                Json(serde_json::Value::Array(cards))
            }),
        );
    let pk_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let pk_port = pk_l.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(pk_l, pk_mock).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let s = state_with(dir.path(), Some("s3cret"), Default::default()).await;
    s.set_contact("test@example.org").unwrap();
    *s.mb_base.write().unwrap() = format!("http://127.0.0.1:{mb_port}");

    let app = router(s.clone());
    // Update runtime pinakes_base via PUT /v1/node/settings
    let (st, v) = as_who(
        &app,
        "PUT",
        "/v1/node/settings".into(),
        "s3cret",
        Some(serde_json::json!({ "pinakes_base": format!("http://127.0.0.1:{pk_port}") })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["pinakes_base"], format!("http://127.0.0.1:{pk_port}"));

    {
        let lib = s.library.lock().expect("library");
        lib.mark_wanted_uri(
            "https://tidal.com/track/777",
            "",
            "track",
            "open",
            None,
            Some("GBXYZ2200007"),
            &[],
            100,
        )
        .unwrap();
        lib.set_setting("isrc.of.tidal.888", "GBXYZ2200008").unwrap();
    }
    // Exercise the real `TrackStarted` hook & `wanted_play_target` allowlist directly
    assert_eq!(
        crate::state::wanted_play_target("http://192.168.1.50/private.mp3"),
        None
    );
    assert_eq!(
        crate::state::wanted_play_target("https://user:pass@open.spotify.com/track/1"),
        None
    );
    assert_eq!(
        crate::state::wanted_play_target("https://podcast.example.org/ep?token=secret"),
        None
    );
    crate::state::on_zone_track_started(
        &s,
        "owner-zone",
        &pm_zones::QueueItem {
            id: 1,
            uri: "tidal:track:888".into(),
            title: Some("Track 888".into()),
            artist: Some("Boardwalk".into()),
            album: None,
            duration_ms: None,
            image: None,
            limit: None,
            by: None,
            reason: None,
        },
    );

    let rep = crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert_eq!(rep.isrc_resolved, 2, "{rep:?}");
    assert!(rep.catalogue_on);

    let (st, body) = call_auth(
        &app,
        "GET",
        "/v1/tags/suggested?uri=https%3A%2F%2Ftidal.com%2Fbrowse%2Ftrack%2F777",
        "s3cret",
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{body}");
    let labels: Vec<&str> = body["tags"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["label"].as_str())
        .collect();
    assert_eq!(labels, vec!["acid-house", "chicago-house"]);
}

#[tokio::test]
async fn pending_preserves_ok_tags_and_cooldown_survives_restart() {
    use axum::routing::get;

    let pending_hits = Arc::new(AtomicUsize::new(0));
    let pending_hits_r = pending_hits.clone();
    let total_resolves = Arc::new(AtomicUsize::new(0));
    let total_resolves_r = total_resolves.clone();
    let pk_mock = Router::new()
        .route(
            "/v1/info",
            get(|| async { Json(serde_json::json!({ "catalogues": [] })) }),
        )
        .route(
            "/v1/resources/lookup",
            // Return 500 so Phase 1 aborts before wiping track/99's retry timestamp, letting Phase 2
            // actually exercise `202 Accepted` on track/99 (higher wanted_at) before track/100's 503!
            post(|| async { (StatusCode::INTERNAL_SERVER_ERROR, "lookup down") }),
        )
        .route(
            "/v1/resolve",
            post(move |Json(body): Json<serde_json::Value>| {
                let pending_hits_r = pending_hits_r.clone();
                let total_resolves_r = total_resolves_r.clone();
                async move {
                    total_resolves_r.fetch_add(1, Ordering::SeqCst);
                    let u = body["uri"].as_str().unwrap_or("");
                    if u.contains("/track/99") {
                        pending_hits_r.fetch_add(1, Ordering::SeqCst);
                        (
                            StatusCode::ACCEPTED,
                            Json(serde_json::json!({
                                "id": "p1",
                                "uri": u,
                                "status": "pending",
                                "type": "MusicRecording",
                                "labels": []
                            })),
                        )
                            .into_response()
                    } else if u.contains("/track/101") {
                        Json(serde_json::json!({
                            "id": "p101",
                            "uri": u,
                            "status": "ok",
                            "type": "MusicRecording",
                            "labels": ["house"]
                        }))
                        .into_response()
                    } else {
                        (
                            StatusCode::SERVICE_UNAVAILABLE,
                            [(header::RETRY_AFTER, "300")],
                            "overload",
                        )
                            .into_response()
                    }
                }
            }),
        );
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(l, pk_mock).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };

    {
        let s = state_with(dir.path(), Some("s3cret"), pubky.clone()).await;
        s.set_contact("test@example.org").unwrap();
        {
            let lib = s.library.lock().expect("library");
            lib.upsert_pinakes_card(&pm_library::suggested_tags::PinakesCardWrite {
                uri: "https://tidal.com/browse/track/99".into(),
                kind: "track".into(),
                mbid: None,
                isrcs: Vec::new(),
                labels: vec!["ambient".into()],
                genres: Vec::new(),
                credits: Vec::new(),
                status: "ok".into(),
                fetched_at: 1,
                next_retry_at: 2,
            })
            .unwrap();
            lib.mark_wanted_uri(
                "https://tidal.com/track/99",
                "",
                "track",
                "open",
                None,
                None,
                &[],
                20,
            )
            .unwrap();
            lib.mark_wanted_uri(
                "https://tidal.com/track/100",
                "",
                "track",
                "open",
                None,
                None,
                &[],
                10,
            )
            .unwrap();
        }

        let rep = crate::suggested_tags::pass(&s, Duration::ZERO).await;
        assert_eq!(
            pending_hits.load(Ordering::SeqCst),
            1,
            "202 Pending handler must actually execute"
        );
        assert!(rep.pending >= 1, "{rep:?}");
        assert!(rep.cooled_down, "{rep:?}");
        let lib = s.library.lock().expect("library");
        let preserved = lib
            .suggested_tags_for_sources(&[("song", "https://tidal.com/browse/track/99".into())], &[])
            .unwrap();
        assert_eq!(preserved.len(), 1);
        assert_eq!(preserved[0].label, "ambient");
    }

    // Reopen fresh NodeState against the same SQLite DB: 503 Retry-After cooldown must still hold,
    // AND hourly budget cap must block resolves when budget.used >= RESOLVES_PER_HOUR.
    let s2 = state_with(dir.path(), Some("s3cret"), pubky).await;
    let rep2 = crate::suggested_tags::pass(&s2, Duration::ZERO).await;
    assert!(rep2.cooled_down && rep2.resolved == 0, "{rep2:?}");
    {
        let lib = s2.library.lock().expect("library");
        lib.delete_setting(crate::suggested_tags::COOLDOWN_KEY).unwrap();
        let now_ts = pm_library::db::now_unix();
        lib.set_setting(
            "suggested_tags.hour_budget",
            &serde_json::json!({ "window_start": now_ts, "used": 200 }).to_string(),
        )
        .unwrap();
        lib.mark_wanted_uri(
            "https://tidal.com/track/101",
            "",
            "track",
            "open",
            None,
            None,
            &[],
            30,
        )
        .unwrap();
    }
    let prev_total = total_resolves.load(Ordering::SeqCst);
    let rep3 = crate::suggested_tags::pass(&s2, Duration::ZERO).await;
    assert!(
        !rep3.cooled_down && rep3.resolved == 0,
        "RESOLVES_PER_HOUR cap must stop resolves without triggering 503 cooldown: {rep3:?}"
    );
    assert_eq!(
        total_resolves.load(Ordering::SeqCst),
        prev_total,
        "RESOLVES_PER_HOUR cap must make zero /v1/resolve calls"
    );
}

#[tokio::test]
async fn smart_suggested_writes_zero_homeserver_posts_and_discover_home_filters_suggested() {
    use axum::routing::get;

    let pk_mock = Router::new()
        .route(
            "/v1/info",
            get(|| async { Json(serde_json::json!({ "catalogues": [] })) }),
        )
        .route(
            "/v1/search",
            get(|| async {
                Json(serde_json::json!({
                    "items": [{
                        "id": "p1",
                        "uri": "https://tidal.com/browse/track/500",
                        "status": "ok",
                        "type": "MusicRecording",
                        "name": "Network Song",
                        "labels": ["dub"]
                    }],
                    "facets": { "tags": [{ "label": "dub", "count": 1 }] }
                }))
            }),
        );
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(l, pk_mock).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        nexus_base: format!("http://127.0.0.1:{port}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), Some("s3cret"), pubky).await;
    s.set_contact("test@example.org").unwrap();

    let rec = "55551111-1111-4111-8111-111111111111";
    let ar = "66661111-1111-4111-8111-111111111111";
    let rg = "77771111-1111-4111-8111-111111111111";
    {
        let lib = s.library.lock().expect("library");
        lib.upsert_track(&mk_track(
            "/m/dub.flac",
            "Local Dub",
            ("A", ar),
            ("R", rg),
            Some(rec),
            None,
        ))
        .unwrap();
        lib.upsert_pinakes_card(&pm_library::suggested_tags::PinakesCardWrite {
            uri: format!("https://musicbrainz.org/recording/{rec}"),
            kind: "track".into(),
            mbid: Some(rec.into()),
            isrcs: Vec::new(),
            labels: vec!["dub".into()],
            genres: Vec::new(),
            credits: Vec::new(),
            status: "ok".into(),
            fetched_at: 100,
            next_retry_at: 1000,
        })
        .unwrap();
    }

    let app = router(s.clone());
    // Creating and updating a `reach: "suggested"` smart collection never writes any homeserver feed.
    let (st, created) = as_who(
        &app,
        "POST",
        "/v1/smart".into(),
        "s3cret",
        Some(serde_json::json!({
            "name": "Local Suggested Dub",
            "reach": "suggested",
            "tags": ["dub"],
            "matches": "all",
            "sort": "title",
            "limit": 10
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{created}");
    assert!(
        created["feed"].is_null(),
        "expected no homeserver feed: {created}"
    );
    let sc_id = created["id"].as_str().unwrap().to_string();
    let (st, updated) = as_who(
        &app,
        "PUT",
        format!("/v1/smart/{sc_id}"),
        "s3cret",
        Some(serde_json::json!({
            "name": "Local Suggested Dub Updated",
            "reach": "suggested",
            "tags": ["dub"],
            "matches": "all",
            "sort": "title",
            "limit": 10
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{updated}");
    assert!(updated["feed"].is_null(), "{updated}");
    assert!(s
        .library
        .lock()
        .unwrap()
        .get_setting(crate::smart::GONE_FEEDS_KEY)
        .unwrap()
        .is_none());

    // SmartItem separates user/network `tags` from `suggested` (`K`).
    let (st, sm_tracks) = call_auth(&app, "GET", &format!("/v1/smart/{sc_id}/tracks"), "s3cret").await;
    assert_eq!(st, StatusCode::OK, "{sm_tracks}");
    let items = sm_tracks["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert!(
        items[0].get("tags").is_none(),
        "SmartItem.tags must not contain suggested: {items:?}"
    );
    assert_eq!(items[0]["suggested"], serde_json::json!(["dub"]));

    // Discover tag page & Home tag page include suggested library items by default, and exclude when suggested=false.
    let (st, dt_on) = call_auth(&app, "GET", "/v1/discover/tag/dub?limit=1", "s3cret").await;
    assert_eq!(st, StatusCode::OK, "{dt_on}");
    assert_eq!(dt_on["items"].as_array().unwrap().len(), 1);
    let (st, dt_big) = call_auth(&app, "GET", "/v1/discover/tag/dub?limit=5", "s3cret").await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(dt_big["items"].as_array().unwrap().len(), 2);
    // Page 2 (`cursor=...`) must NOT re-append page 1's local suggested items!
    let (st, dt_p2) = call_auth(&app, "GET", "/v1/discover/tag/dub?limit=5&cursor=next", "s3cret").await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(dt_p2["items"].as_array().unwrap().len(), 1);
    let (st, dt_off) = call_auth(
        &app,
        "GET",
        "/v1/discover/tag/dub?limit=5&suggested=false",
        "s3cret",
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(dt_off["items"].as_array().unwrap().len(), 1);

    let (st, ht_on) = call_auth(&app, "GET", "/v1/home/tag?labels=dub&limit=5", "s3cret").await;
    assert_eq!(st, StatusCode::OK, "{ht_on}");
    assert_eq!(ht_on["items"].as_array().unwrap().len(), 2);
    assert!(
        ht_on["items"][1]["taggers"].is_null(),
        "suggested tag item must carry no tagger list: {ht_on}"
    );
    let (st, ht_off) = call_auth(
        &app,
        "GET",
        "/v1/home/tag?labels=dub&limit=5&suggested=false",
        "s3cret",
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(ht_off["items"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn pinakes_base_switch_and_listener_isolation_and_http_error_backoff() {
    use axum::routing::get;

    let pk1_mock = Router::new()
        .route(
            "/v1/info",
            get(|| async { Json(serde_json::json!({ "catalogues": [] })) }),
        )
        .route(
            "/v1/resources/lookup",
            post(|| async { Json(serde_json::json!([])) }),
        )
        .route(
            "/v1/resolve",
            post(|Json(body): Json<serde_json::Value>| async move {
                let u = body["uri"].as_str().unwrap_or("");
                if u.contains("/track/124") {
                    Json(serde_json::json!({
                        "id": "r-124",
                        "uri": u,
                        "status": "ok",
                        "type": "MusicRecording",
                        "labels": ["garage"]
                    }))
                    .into_response()
                } else {
                    (StatusCode::INTERNAL_SERVER_ERROR, "boom").into_response()
                }
            }),
        );
    let l1 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let p1 = l1.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(l1, pk1_mock).await.unwrap() });

    let pk2_mock = Router::new()
        .route(
            "/v1/info",
            get(|| async {
                Json(serde_json::json!({
                    "catalogues": [{ "name": "musicbrainz", "enabled": true }]
                }))
            }),
        )
        .route(
            "/v1/resources/lookup",
            post(|Json(body): Json<serde_json::Value>| async move {
                let uris = body["uris"].as_array().cloned().unwrap_or_default();
                let cards: Vec<_> = uris
                    .into_iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .map(|u| {
                        serde_json::json!({
                            "id": "k2",
                            "uri": u,
                            "status": "ok",
                            "type": "MusicRecording",
                            "labels": ["electro"]
                        })
                    })
                    .collect();
                Json(serde_json::Value::Array(cards))
            }),
        );
    let l2 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let p2 = l2.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(l2, pk2_mock).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{p1}"),
        nexus_base: format!("http://127.0.0.1:{p1}/nexus"),
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), Some("s3cret"), pubky).await;
    s.set_contact("test@example.org").unwrap();
    let app = router(s.clone());

    // Guest play (`who = "guest-1"`) vs owner wanted service track
    crate::suggested_tags::mark_wanted_uri(
        &s,
        "https://tidal.com/track/555",
        "guest-1",
        "track",
        "play",
        None,
        &[],
    );
    // Owner wants two service tracks: track/123 hits 500 -> error backoff while Phase 2
    // advances cleanly to resolve track/124 behind it on the same pass!
    {
        let lib = s.library.lock().expect("library");
        lib.mark_wanted_uri(
            "https://open.spotify.com/track/123",
            "",
            "track",
            "open",
            None,
            None,
            &[],
            100,
        )
        .unwrap();
        lib.mark_wanted_uri(
            "https://open.spotify.com/track/124",
            "",
            "track",
            "open",
            None,
            None,
            &[],
            90,
        )
        .unwrap();
    }
    let rep1 = crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert_eq!(
        rep1.resolved, 1,
        "track/124 behind 500 track/123 must resolve: {rep1:?}"
    );
    {
        let lib = s.library.lock().unwrap();
        let got124 = lib
            .suggested_tags_for_sources(&[("song", "https://open.spotify.com/track/124".into())], &[])
            .unwrap();
        assert_eq!(
            got124.into_iter().map(|t| t.label).collect::<Vec<_>>(),
            vec!["garage"]
        );
    }

    // Guest play must NEVER count in owner's `/v1/tags/suggested/status`, and listener caller
    // must receive `total_songs == lib_songs` (`0`) without seeing owner service counts.
    s.library
        .lock()
        .unwrap()
        .set_setting(
            "people",
            &serde_json::json!({
                "people": [{
                    "key": ROSTER_KEY,
                    "name": "Ann",
                    "access": "homeserver_music",
                    "music_enabled": true,
                    "added_at": 1
                }]
            })
            .to_string(),
        )
        .unwrap();
    let ann_tok = accounts::mint(&s, ROSTER_KEY).unwrap();
    let _ = people::load(&s);

    let (st, owner_st) = call_auth(&app, "GET", "/v1/tags/suggested/status", "s3cret").await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        owner_st["total_songs"], 2,
        "only owner's 2 service tracks (123, 124) count, not guest's 555: {owner_st}"
    );
    let (st, ann_st) = call_auth(&app, "GET", "/v1/tags/suggested/status", &ann_tok).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        ann_st["total_songs"], 0,
        "listener must not see owner service count: {ann_st}"
    );
    // Listener cannot change suggested_tags or pinakes_base settings
    let (st, _) = as_who(
        &app,
        "PUT",
        "/v1/node/settings".into(),
        &ann_tok,
        Some(
            serde_json::json!({ "suggested_tags": false, "pinakes_base": format!("http://127.0.0.1:{p2}") }),
        ),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Switching pinakes_base bumps pinakes_epoch, clears reader + cooldown + cache cleanly,
    // and next pass fetches `electro` from pk2!
    let prev_epoch = s.pinakes_epoch();
    let (st, _) = as_who(
        &app,
        "PUT",
        "/v1/node/settings".into(),
        "s3cret",
        Some(serde_json::json!({ "pinakes_base": format!("http://127.0.0.1:{p2}") })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(s.pinakes_epoch() > prev_epoch);

    let rep2 = crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert!(rep2.bulk_found >= 1, "{rep2:?}");

    // Suggested-only label `electro` NEVER appears in people's tagger lists or counts (`18:04Z`).
    let (st, own_tags) = call_auth(&app, "GET", "/v1/tags", "s3cret").await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        !own_tags["tags"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|t| t["label"] == "electro"),
        "suggested label leaked into /v1/tags: {own_tags}"
    );
    let (st, search_tags) = call_auth(&app, "GET", "/v1/search/tags?prefix=elec", "s3cret").await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        !search_tags["mine"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|t| t["label"] == "electro")
            && !search_tags["others"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|t| t == "electro"),
        "suggested label leaked into /v1/search/tags counts/labels: {search_tags}"
    );
    let (st, sug_picker) = call_auth(
        &app,
        "GET",
        "/v1/tags/suggestions?uri=https%3A%2F%2Fopen.spotify.com%2Ftrack%2F123",
        "s3cret",
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(sug_picker["mine"].as_array().unwrap().is_empty());
    assert!(sug_picker["following"].as_array().unwrap().is_empty());
    let electro_entry = sug_picker["suggested"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["label"] == "electro")
        .expect("electro present in suggested picker list");
    assert_eq!(
        electro_entry.get("count").and_then(|v| v.as_u64()).unwrap_or(0),
        0,
        "{sug_picker}"
    );
    assert!(
        electro_entry
            .get("by")
            .and_then(|v| v.as_array())
            .is_none_or(|a| a.is_empty()),
        "{sug_picker}"
    );

    // Owner smart `"suggested"` includes both owner wanted service tracks (`track/123` and `track/124`),
    // proving `clear_pinakes_cache` replaced pk1's `"garage"` with pk2's `"electro"`,
    // while excluding guest's (`tidal.com/track/555`) and separating `suggested` from `tags`/`tagged_by`.
    let (st, sm) = as_who(
        &app,
        "POST",
        "/v1/smart/preview".into(),
        "s3cret",
        Some(serde_json::json!({"reach": "suggested", "tags": ["electro"]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{sm}");
    assert_eq!(
        sm["matched"], 2,
        "both owner wanted service songs (not guest's 555) should match: {sm}"
    );
    assert!(
        sm["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|it| it["uri"] != "https://tidal.com/track/555"),
        "guest track leaked into smart suggested: {sm}"
    );
    assert!(
        sm["items"][0]
            .get("tags")
            .and_then(|v| v.as_array())
            .is_none_or(|a| a.is_empty()),
        "suggested label leaked into SmartItem.tags: {sm}"
    );
    assert!(
        sm["items"][0]
            .get("tagged_by")
            .and_then(|v| v.as_array())
            .is_none_or(|a| a.is_empty()),
        "suggested label leaked into SmartItem.tagged_by: {sm}"
    );

    // Disabled suggested tags: /v1/home/tag without contact returns `needs: "contact"`,
    async fn lib_search_hits(app: &axum::Router, uri: &str, tok: &str) -> Vec<serde_json::Value> {
        let req = axum::http::Request::builder()
            .method("GET")
            .uri(uri)
            .header("authorization", format!("Bearer {tok}"))
            .body(axum::body::Body::empty())
            .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = http_body_util::BodyExt::collect(resp.into_body())
            .await
            .unwrap()
            .to_bytes();
        let text = String::from_utf8_lossy(&bytes);
        let lib_line = text
            .lines()
            .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
            .find(|v| v["source"] == "library")
            .unwrap_or_else(|| panic!("expected library NDJSON line in {text}"));
        assert_eq!(lib_line["status"], "ok", "{lib_line}");
        lib_line["hits"].as_array().cloned().unwrap_or_default()
    }

    // Positive check: owner `/v1/search?q=%23electro&in=library` finds owner's 2 wanted songs!
    let own_on = lib_search_hits(&app, "/v1/search?q=%23electro&in=library", "s3cret").await;
    assert_eq!(own_on.len(), 2, "{own_on:?}");

    // Disabled suggested tags: /v1/home/tag without contact returns `needs: "contact"`,
    // /v1/search omits suggested hits, /v1/smart/preview omits suggested hits, /v1/discover/tag
    // returns `needs: "contact"` error, and pass() issues 0 requests.
    let (st, _) = as_who(
        &app,
        "PUT",
        "/v1/node/settings".into(),
        "s3cret",
        Some(serde_json::json!({ "suggested_tags": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    *s.discovery.write().unwrap() = None;
    let (st, ht) = call_auth(&app, "GET", "/v1/home/tag?labels=electro&limit=5", "s3cret").await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(ht["needs"], "contact", "{ht}");
    let (st, dt) = call_auth(&app, "GET", "/v1/discover/tag/electro", "s3cret").await;
    assert_eq!(st, StatusCode::PRECONDITION_FAILED, "{dt}");
    let sr_off = lib_search_hits(&app, "/v1/search?q=%23electro&in=library", "s3cret").await;
    assert!(sr_off.is_empty(), "{sr_off:?}");
    let (st, sm_off) = as_who(
        &app,
        "POST",
        "/v1/smart/preview".into(),
        "s3cret",
        Some(serde_json::json!({"reach": "suggested", "tags": ["electro"]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(sm_off["matched"], 0, "{sm_off}");
    let rep_off = crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert_eq!((rep_off.bulk_asked, rep_off.resolved), (0, 0));

    // Re-enable temporarily and add a second listener (`bob_tok`) to confirm strict
    // owner + listener A + listener B isolation in `/v1/search` and `/status`.
    let (st, _) = as_who(
        &app,
        "PUT",
        "/v1/node/settings".into(),
        "s3cret",
        Some(serde_json::json!({ "suggested_tags": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let bob_key = pubky::Keypair::random().public_key().z32();
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(
            "people",
            &serde_json::json!({
                "people": [
                    {
                        "key": ROSTER_KEY,
                        "name": "Ann",
                        "access": "homeserver_music",
                        "music_enabled": true,
                        "added_at": 1
                    },
                    {
                        "key": bob_key,
                        "name": "Bob",
                        "access": "homeserver_music",
                        "music_enabled": true,
                        "added_at": 2
                    }
                ]
            })
            .to_string(),
        )
        .unwrap();
        lib.mark_wanted_uri(
            "https://deezer.com/track/321",
            ROSTER_KEY,
            "track",
            "open",
            None,
            None,
            &[],
            50,
        )
        .unwrap();
        // Seed `breakbeat` directly into pinakes_tag_cache for Ann's Deezer track so search
        // would return it if `who` isolation did not block Owner and Bob!
        lib.upsert_pinakes_card(&pm_library::suggested_tags::PinakesCardWrite {
            uri: "https://deezer.com/track/321".into(),
            kind: "track".into(),
            mbid: None,
            isrcs: Vec::new(),
            labels: vec!["breakbeat".into()],
            genres: Vec::new(),
            credits: Vec::new(),
            status: "ok".into(),
            fetched_at: 100,
            next_retry_at: 9_999_999_999,
        })
        .unwrap();
    }
    let bob_tok = accounts::mint(&s, &bob_key).unwrap();
    let _ = people::load(&s);
    let ann_sr = lib_search_hits(&app, "/v1/search?q=%23electro&in=library", &ann_tok).await;
    assert!(
        ann_sr.is_empty(),
        "listener Ann must not see owner's service tracks via #electro: {ann_sr:?}"
    );
    let (st, bob_st) = call_auth(&app, "GET", "/v1/tags/suggested/status", &bob_tok).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        bob_st["total_songs"], 0,
        "listener Bob must not see owner/Ann counts: {bob_st}"
    );
    let bob_sr = lib_search_hits(&app, "/v1/search?q=%23breakbeat&in=library", &bob_tok).await;
    assert!(
        bob_sr.is_empty(),
        "listener Bob must not see Ann's service track via #breakbeat: {bob_sr:?}"
    );
    let own_brk = lib_search_hits(&app, "/v1/search?q=%23breakbeat&in=library", "s3cret").await;
    assert!(
        own_brk.is_empty(),
        "owner must not see listener Ann's service track via #breakbeat: {own_brk:?}"
    );
    let bob_sr2 = lib_search_hits(&app, "/v1/search?q=%23electro&in=library", &bob_tok).await;
    assert!(
        bob_sr2.is_empty(),
        "listener Bob must not see owner's service track via #electro: {bob_sr2:?}"
    );
}
