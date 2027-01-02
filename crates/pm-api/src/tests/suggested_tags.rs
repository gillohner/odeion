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
            album_id: None,
            duration_ms: None,
            image: None,
            limit: None,
            by: None,
            reason: None,
            ep_id: None,
            resume_ms: None,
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
            // Catalogue is off, so lookup answers empty and Phase 2 resolves track/99 (202 Pending)
            // before track/100 (503 Retry-After).
            post(|| async { Json(serde_json::json!([])) }),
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

    // Their names, as History has them (a song without one is left out)
    for n in [123, 124] {
        let uri = format!("https://open.spotify.com/track/{n}");
        let it = serde_json::json!([1, {"uri": uri, "title": format!("Song {n}"), "kind": "track", "also_on": []}]);
        s.library
            .lock()
            .unwrap()
            .set_setting(&format!("describe2.{uri}"), &it.to_string())
            .unwrap();
    }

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
    s.clear_discovery_for_test();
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
    assert_eq!(
        bob_st["cached_ok"], 0,
        "listener Bob must not see owner/Ann cached_ok: {bob_st}"
    );
    let (st, ann_st2) = call_auth(&app, "GET", "/v1/tags/suggested/status", &ann_tok).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        ann_st2["cached_ok"], 0,
        "listener Ann must not see owner/listener service cached_ok: {ann_st2}"
    );
    let (st, owner_st2) = call_auth(&app, "GET", "/v1/tags/suggested/status", "s3cret").await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        owner_st2["cached_ok"], 2,
        "owner cached_ok must count only owner's 2 tracks, never Ann's 321: {owner_st2}"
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

#[tokio::test]
async fn home_kept_answer_cleared_when_suggested_tags_switched_off() {
    let dir = tempfile::tempdir().unwrap();
    let rec = "99990000-0000-4000-8000-000000000001";
    let pk = Router::new().route(
        "/v1/search",
        axum::routing::get(|| async { Json(serde_json::json!({ "items": [] })) }),
    );
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(l, pk).await.unwrap() });

    let pubky = pm_pubky::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        user_agent_contact: "test@example.com".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), Some("s3cret"), pubky).await;
    s.set_contact("test@example.org").unwrap();
    let tid = {
        let lib = s.library.lock().unwrap();
        let tid = lib
            .upsert_track(&mk_track(
                "/music/homecache.flac",
                "Cached Home Song",
                ("Act H", "aaaa0000-0000-4000-8000-000000000001"),
                ("Album H", "bbbb0000-0000-4000-8000-000000000001"),
                Some(rec),
                None,
            ))
            .unwrap()
            .0;
        lib.upsert_pinakes_card(&pm_library::suggested_tags::PinakesCardWrite {
            uri: pm_library::suggested_tags::recording_uri(rec),
            kind: "track".into(),
            mbid: Some(rec.into()),
            isrcs: Vec::new(),
            labels: vec!["electro".into()],
            genres: Vec::new(),
            credits: Vec::new(),
            status: "ok".into(),
            fetched_at: pm_library::db::now_unix(),
            next_retry_at: pm_library::db::now_unix() + 86_400,
        })
        .unwrap();
        tid
    };
    let app = router(s.clone());

    // Warm Home's 60s tag cache while suggested_tags is ON and discovery is present
    let (st, ht_on) = call_auth(&app, "GET", "/v1/home/tag?labels=electro&limit=5", "s3cret").await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        ht_on["items"].as_array().unwrap().len(),
        1,
        "home/tag must warm cache with suggested item: {ht_on}"
    );

    // Switch suggested_tags OFF while keeping `s.discovery()` active
    let (st, _) = as_who(
        &app,
        "PUT",
        "/v1/node/settings".into(),
        "s3cret",
        Some(serde_json::json!({ "suggested_tags": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, ht_off) = call_auth(&app, "GET", "/v1/home/tag?labels=electro&limit=5", "s3cret").await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        ht_off["items"].as_array().unwrap().is_empty(),
        "home/tag must evict kept answer on switch-off: {ht_off}"
    );
    let (st, dt_off) = call_auth(&app, "GET", "/v1/discover/tag/electro", "s3cret").await;
    assert_eq!(st, StatusCode::OK);
    assert!(dt_off["items"].as_array().unwrap().is_empty(), "{dt_off}");
    let (st, sg_off) = call_auth(
        &app,
        "GET",
        &format!("/v1/tags/suggestions?track_id={tid}"),
        "s3cret",
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(sg_off["suggested"].as_array().unwrap().is_empty(), "{sg_off}");
    let (st, it_off) = call_auth(&app, "GET", &format!("/v1/item/song/lib-{tid}"), "s3cret").await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        it_off["suggested_tags"].as_array().unwrap().is_empty(),
        "{it_off}"
    );
}

#[tokio::test]
async fn phase1_bad_batch_first_due_lookup_empty_double_has_more_and_no_network() {
    use axum::response::IntoResponse;

    let fail_batch_ids: std::collections::HashSet<String> = (0..8usize)
        .map(|i| format!("10000000-0000-0000-0000-{i:012}"))
        .collect();
    let asked_uris: Arc<Mutex<Vec<String>>> = Default::default();
    let asked_c = asked_uris.clone();
    let pk = Router::new()
        .route(
            "/v1/info",
            axum::routing::get(|| async {
                Json(serde_json::json!({
                    "catalogues": [{ "name": "musicbrainz", "enabled": true }]
                }))
            }),
        )
        .route(
            "/v1/resources/lookup",
            post(move |Json(body): Json<serde_json::Value>| {
                let asked = asked_c.clone();
                let fail_ids = fail_batch_ids.clone();
                async move {
                    let uris: Vec<String> = body["uris"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect();
                    asked.lock().unwrap().extend(uris.clone());
                    if uris.iter().any(|u| fail_ids.iter().any(|id| u.ends_with(id))) {
                        return (
                            StatusCode::BAD_REQUEST,
                            Json(serde_json::json!({ "error": "bad batch" })),
                        )
                            .into_response();
                    }
                    let cards: Vec<serde_json::Value> = uris
                        .into_iter()
                        .map(|u| {
                            serde_json::json!({
                                "id": "ok-id",
                                "uri": u,
                                "status": "ok",
                                "type": "MusicGroup",
                                "labels": ["electronic"]
                            })
                        })
                        .collect();
                    Json(serde_json::Value::Array(cards)).into_response()
                }
            }),
        );
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(l, pk).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{port}"),
        user_agent_contact: "test@example.com".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), Some("s3cret"), pubky).await;
    s.set_contact("test@example.org").unwrap();

    // 72 artists: first 8 (0..8) trigger HTTP 400; 64 good artists (8..72) sit behind them.
    {
        let lib = s.library.lock().unwrap();
        for i in 0..72usize {
            let am = format!("10000000-0000-0000-0000-{i:012}");
            let rg = format!("20000000-0000-0000-0000-{i:012}");
            let tr = mk_track(
                &format!("/music/batch/{i}.flac"),
                &format!("Song {i}"),
                (&format!("Artist {i}"), &am),
                (&format!("Album {i}"), &rg),
                None,
                None,
            );
            lib.upsert_track(&tr).unwrap();
            // Pre-cache album so Phase 1 only plans the 72 artists first
            lib.upsert_pinakes_card(&pm_library::suggested_tags::PinakesCardWrite {
                uri: pm_library::suggested_tags::release_group_uri(&rg),
                kind: "album".into(),
                mbid: Some(rg),
                isrcs: Vec::new(),
                labels: vec!["synth".into()],
                genres: Vec::new(),
                credits: Vec::new(),
                status: "ok".into(),
                fetched_at: pm_library::db::now_unix(),
                next_retry_at: pm_library::db::now_unix() + 86_400,
            })
            .unwrap();
        }
    }

    // Pass 1 handles 64 artists (batch 0 fails -> marked error backoff; batches 1..7 = 56 succeed)
    let r1 = crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert_eq!(r1.bulk_asked, 64);
    assert_eq!(r1.bulk_found, 56);
    assert!(r1.has_more);
    // Pass 2 skips backed-off batch 0 and reaches the remaining 8 good artists (64..72)!
    let r2 = crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert_eq!(
        r2.bulk_asked, 8,
        "all 64 good artists must get their turn: {r2:?}"
    );
    assert_eq!(r2.bulk_found, 8);

    // Due `lookup_empty` asked again with catalogue_on == true; not-due skipped;
    // catalogue_on == false never re-asks `lookup_empty` in Phase 1 before Phase 2.
    let due_ar = "30000000-0000-0000-0000-000000000001";
    let fresh_ar = "30000000-0000-0000-0000-000000000002";
    {
        let lib = s.library.lock().unwrap();
        let now = pm_library::db::now_unix();
        for (idx, am) in [(80, due_ar), (81, fresh_ar)] {
            let rg = format!("40000000-0000-0000-0000-{idx:012}");
            lib.upsert_track(&mk_track(
                &format!("/music/le/{idx}.flac"),
                &format!("LE {idx}"),
                (&format!("LE Artist {idx}"), am),
                (&format!("LE Album {idx}"), &rg),
                None,
                None,
            ))
            .unwrap();
            lib.upsert_pinakes_card(&pm_library::suggested_tags::PinakesCardWrite {
                uri: pm_library::suggested_tags::release_group_uri(&rg),
                kind: "album".into(),
                mbid: Some(rg),
                isrcs: Vec::new(),
                labels: vec!["synth".into()],
                genres: Vec::new(),
                credits: Vec::new(),
                status: "ok".into(),
                fetched_at: now,
                next_retry_at: now + 86_400,
            })
            .unwrap();
        }
        lib.upsert_pinakes_card(&pm_library::suggested_tags::PinakesCardWrite {
            uri: pm_library::suggested_tags::artist_uri(due_ar),
            kind: "artist".into(),
            mbid: None,
            isrcs: Vec::new(),
            labels: Vec::new(),
            genres: Vec::new(),
            credits: Vec::new(),
            status: "lookup_empty".into(),
            fetched_at: now - pm_library::suggested_tags::NONE_RETRY_SECS - 10,
            next_retry_at: now - 10,
        })
        .unwrap();
        lib.upsert_pinakes_card(&pm_library::suggested_tags::PinakesCardWrite {
            uri: pm_library::suggested_tags::artist_uri(fresh_ar),
            kind: "artist".into(),
            mbid: None,
            isrcs: Vec::new(),
            labels: Vec::new(),
            genres: Vec::new(),
            credits: Vec::new(),
            status: "lookup_empty".into(),
            fetched_at: now,
            next_retry_at: now + 86_400,
        })
        .unwrap();
        // With catalogue off, due `lookup_empty` must NOT be returned in Phase 1 before Phase 2
        let (off_plan, _) = lib.plan_bulk_lookup(now, 64, false).unwrap();
        assert!(
            !off_plan
                .iter()
                .any(|(u, _)| u.contains(due_ar) || u.contains(fresh_ar)),
            "lookup_empty must not re-enter Phase 1 when catalogue is off: {off_plan:?}"
        );
    }
    asked_uris.lock().unwrap().clear();
    let r_le = crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert_eq!(r_le.bulk_asked, 1, "only due lookup_empty asked: {r_le:?}");
    let asked_now = asked_uris.lock().unwrap().clone();
    assert_eq!(asked_now, vec![pm_library::suggested_tags::artist_uri(due_ar)]);

    // One duplicate between wanted & tracks across 65 unique recordings -> `has_more` stays true
    {
        let lib = s.library.lock().unwrap();
        let now = pm_library::db::now_unix();
        for i in 0..65usize {
            let rm = format!("50000000-0000-0000-0000-{i:012}");
            let am = "10000000-0000-0000-0000-000000000010";
            let rg = "20000000-0000-0000-0000-000000000010";
            lib.upsert_track(&mk_track(
                &format!("/music/dup/{i}.flac"),
                &format!("Dup Song {i}"),
                ("Artist 10", am),
                ("Album 10", rg),
                Some(&rm),
                None,
            ))
            .unwrap();
        }
        let dup_uri = pm_library::suggested_tags::recording_uri("50000000-0000-0000-0000-000000000000");
        lib.mark_wanted_uri(&dup_uri, "", "track", "open", None, None, &[], now)
            .unwrap();
    }
    let r_dup = crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert_eq!(r_dup.bulk_asked, 64);
    assert!(
        r_dup.has_more,
        "one duplicate in plan must not clear has_more into a 15m sleep: {r_dup:?}"
    );

    // No network in Phase 0, Phase 1, and Phase 2: `/v1/info` answers once, then closes the
    // listener before Phase 0 (MB closed), Phase 1 (`lookup`), and Phase 2 (`resolve`) run,
    // proving transport failure stops the pass cleanly and caches nothing.
    for (cat_enabled, seed_lookup_empty) in [(true, false), (false, false), (false, true)] {
        let info_dir = tempfile::tempdir().unwrap();
        let closed_mb = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let closed_mb_port = closed_mb.local_addr().unwrap().port();
        drop(closed_mb);

        let one_shot = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let one_shot_port = one_shot.local_addr().unwrap().port();
        let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();
        let done_tx = Arc::new(Mutex::new(Some(done_tx)));
        let one_shot_srv = tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            if let Ok((mut sock, _)) = one_shot.accept().await {
                let mut buf = [0u8; 2048];
                let _ = tokio::io::AsyncReadExt::read(&mut sock, &mut buf).await;
                let body = serde_json::json!({
                    "catalogues": [{ "name": "musicbrainz", "enabled": cat_enabled }]
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
            drop(one_shot);
            if let Some(tx) = done_tx.lock().unwrap().take() {
                let _ = tx.send(());
            }
        });

        let pubky2 = pm_pubky::PmPubkyConfig {
            pinakes_base: format!("http://127.0.0.1:{one_shot_port}"),
            user_agent_contact: "test@example.com".into(),
            ..Default::default()
        };
        let s2 = state_with(info_dir.path(), Some("s3cret"), pubky2).await;
        s2.set_contact("test@example.org").unwrap();
        *s2.mb_base.write().unwrap() = format!("http://127.0.0.1:{closed_mb_port}");
        let offline_rec = "60000000-0000-0000-0000-000000000001";
        let offline_rec_uri = pm_library::suggested_tags::recording_uri(offline_rec);
        let offline_uri = "https://tidal.com/track/919191";
        {
            let lib = s2.library.lock().unwrap();
            let now = pm_library::db::now_unix();
            if cat_enabled {
                lib.mark_wanted_uri(&offline_rec_uri, "", "track", "open", None, None, &[], now + 10)
                    .unwrap();
            }
            lib.mark_wanted_uri(
                offline_uri,
                "",
                "track",
                "open",
                None,
                (!seed_lookup_empty).then_some("USOFF2500001"),
                &[],
                now,
            )
            .unwrap();
            if seed_lookup_empty {
                // Pre-seed as `lookup_empty` so Phase 1 has nothing to ask (`bulk_asked == 0`)
                // and Phase 2 (`resolve`) directly hits the closed listener.
                lib.upsert_pinakes_card(&pm_library::suggested_tags::PinakesCardWrite {
                    uri: offline_uri.into(),
                    kind: "track".into(),
                    mbid: None,
                    isrcs: Vec::new(),
                    labels: Vec::new(),
                    genres: Vec::new(),
                    credits: Vec::new(),
                    status: "lookup_empty".into(),
                    fetched_at: now - 10,
                    next_retry_at: now + 10_000,
                })
                .unwrap();
            }
        }
        let r_off = crate::suggested_tags::pass(&s2, Duration::ZERO).await;
        let _ = done_rx.await;
        let _ = one_shot_srv.await;
        assert_eq!(r_off.catalogue_on, cat_enabled);
        assert!(!r_off.has_more);
        assert_eq!(r_off.isrc_resolved, 0);
        assert_eq!(r_off.bulk_found, 0);
        assert_eq!(r_off.resolved, 0);
        if cat_enabled {
            assert!(
                r_off.bulk_asked > 0,
                "Phase 1 must actually attempt lookup after /v1/info before hitting closed port: {r_off:?}"
            );
        }
        if seed_lookup_empty {
            assert_eq!(
                r_off.bulk_asked, 0,
                "Phase 1 must skip pre-seeded lookup_empty so Phase 2 hits closed port: {r_off:?}"
            );
        }
        {
            let lib = s2.library.lock().unwrap();
            let now = pm_library::db::now_unix();
            if cat_enabled {
                assert!(
                    lib.plan_bulk_lookup(now + 10, 10, true)
                        .unwrap()
                        .0
                        .iter()
                        .any(|(u, _)| u == &offline_rec_uri),
                    "Phase 0/1 outage must mark nothing in pinakes_tag_cache"
                );
            }
            assert!(
                lib.next_resolve_candidates(now + 10, 10, cat_enabled)
                    .unwrap()
                    .iter()
                    .any(|(u, _)| u == offline_uri),
                "Phase 2 outage must keep wanted URI due (lookup_empty, not error) (cat={cat_enabled}, seed={seed_lookup_empty})"
            );
            assert_eq!(lib.get_isrc_mb("USOFF2500001").unwrap(), None);
        }
    }
}

#[tokio::test]
async fn address_changed_while_request_held_open_drops_old_node_pass_and_reader_writes() {
    let lookup_hit = Arc::new(tokio::sync::Notify::new());
    let lookup_release = Arc::new(tokio::sync::Notify::new());
    let byuri_hit = Arc::new(tokio::sync::Notify::new());
    let byuri_release = Arc::new(tokio::sync::Notify::new());

    let l_hit = lookup_hit.clone();
    let l_rel = lookup_release.clone();
    let b_hit = byuri_hit.clone();
    let b_rel = byuri_release.clone();
    let pk1 = Router::new()
        .route(
            "/v1/info",
            axum::routing::get(|| async {
                Json(serde_json::json!({
                    "catalogues": [{ "name": "musicbrainz", "enabled": true }]
                }))
            }),
        )
        .route(
            "/v1/resources/lookup",
            post(move |Json(body): Json<serde_json::Value>| {
                let hit = l_hit.clone();
                let rel = l_rel.clone();
                async move {
                    hit.notify_one();
                    rel.notified().await;
                    let uri = body["uris"][0].as_str().unwrap_or("").to_string();
                    Json(serde_json::json!([{
                        "id": "old-1",
                        "uri": uri,
                        "status": "ok",
                        "type": "MusicGroup",
                        "labels": ["stale-p1"]
                    }]))
                }
            }),
        )
        .route(
            "/v1/resources/by-uri",
            axum::routing::get(
                move |axum::extract::Query(q): axum::extract::Query<
                    std::collections::HashMap<String, String>,
                >| {
                    let hit = b_hit.clone();
                    let rel = b_rel.clone();
                    async move {
                        hit.notify_one();
                        rel.notified().await;
                        let uri = q.get("uri").cloned().unwrap_or_default();
                        Json(serde_json::json!({
                            "id": "old-card",
                            "uri": uri,
                            "status": "ok",
                            "type": "MusicRecording",
                            "labels": ["stale-card"]
                        }))
                    }
                },
            ),
        );
    let pk2 =
        Router::new()
            .route(
                "/v1/info",
                axum::routing::get(|| async {
                    Json(serde_json::json!({
                        "catalogues": [{ "name": "musicbrainz", "enabled": true }]
                    }))
                }),
            )
            .route(
                "/v1/resources/lookup",
                post(|Json(body): Json<serde_json::Value>| async move {
                    let uri = body["uris"][0].as_str().unwrap_or("").to_string();
                    Json(serde_json::json!([{
                        "id": "new-1",
                        "uri": uri,
                        "status": "ok",
                        "type": "MusicGroup",
                        "labels": ["fresh-p2"]
                    }]))
                }),
            )
            .route(
                "/v1/resources/by-uri",
                axum::routing::get(
                    |axum::extract::Query(q): axum::extract::Query<
                        std::collections::HashMap<String, String>,
                    >| async move {
                        let uri = q.get("uri").cloned().unwrap_or_default();
                        Json(serde_json::json!({
                            "id": "new-card",
                            "uri": uri,
                            "status": "ok",
                            "type": "MusicRecording",
                            "labels": ["fresh-p2"]
                        }))
                    },
                ),
            );
    let l1 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let p1 = l1.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(l1, pk1).await.unwrap() });
    let l2 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let p2 = l2.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(l2, pk2).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{p1}"),
        user_agent_contact: "test@example.com".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), Some("s3cret"), pubky).await;
    s.set_contact("test@example.org").unwrap();
    let ar = "60000000-0000-4000-8000-000000000001";
    let rg = "70000000-0000-4000-8000-000000000001";
    {
        let lib = s.library.lock().unwrap();
        lib.upsert_track(&mk_track(
            "/music/race/1.flac",
            "Race Song",
            ("Race Act", ar),
            ("Race LP", rg),
            None,
            None,
        ))
        .unwrap();
        lib.upsert_pinakes_card(&pm_library::suggested_tags::PinakesCardWrite {
            uri: pm_library::suggested_tags::release_group_uri(rg),
            kind: "album".into(),
            mbid: Some(rg.into()),
            isrcs: Vec::new(),
            labels: vec!["ok-album".into()],
            genres: Vec::new(),
            credits: Vec::new(),
            status: "ok".into(),
            fetched_at: pm_library::db::now_unix(),
            next_retry_at: pm_library::db::now_unix() + 86_400,
        })
        .unwrap();
    }

    // 1. Node pass: change pinakes_base while lookup is held open
    let s_pass = s.clone();
    let pass_fut = tokio::spawn(async move { crate::suggested_tags::pass(&s_pass, Duration::ZERO).await });
    tokio::time::timeout(Duration::from_secs(3), lookup_hit.notified())
        .await
        .unwrap();
    s.set_pinakes_base(&format!("http://127.0.0.1:{p2}")).unwrap();
    lookup_release.notify_one();
    let _ = pass_fut.await.unwrap();
    {
        let lib = s.library.lock().unwrap();
        let tags = lib
            .suggested_tags_for_sources(&[("artist", pm_library::suggested_tags::artist_uri(ar))], &[])
            .unwrap();
        assert!(
            tags.iter().all(|t| t.label != "stale-p1"),
            "old server tag leaked after base change during pass: {tags:?}"
        );
    }

    // 2. Node pinakes_reader: switch back to p1, hold by-uri open, switch to p2, release
    s.set_pinakes_base(&format!("http://127.0.0.1:{p1}")).unwrap();
    let card_uri = "https://tidal.com/track/8080";
    let s_card = s.clone();
    let card_fut = tokio::spawn(async move { crate::pinakes_reader::card(&s_card, card_uri).await });
    tokio::time::timeout(Duration::from_secs(3), byuri_hit.notified())
        .await
        .unwrap();
    s.set_pinakes_base(&format!("http://127.0.0.1:{p2}")).unwrap();
    byuri_release.notify_one();
    let got_card = card_fut.await.unwrap();
    assert_eq!(got_card, crate::pinakes_reader::Card::Unknown);
    {
        let lib = s.library.lock().unwrap();
        assert!(
            lib.suggested_tags_for_sources(&[("song", card_uri.into())], &[])
                .unwrap()
                .is_empty(),
            "stale reader card must not write into new server cache"
        );
    }
    let current_ep = s.pinakes_epoch();
    s.pinakes_reader.remember(
        "https://tidal.com/track/stale-remember",
        &crate::pinakes_reader::Card::Unknown,
        current_ep.saturating_sub(1),
    );
    assert!(
        s.pinakes_reader
            .cached("https://tidal.com/track/stale-remember", current_ep)
            .is_none(),
        "reader remember must drop writes carrying an old epoch inside the cache lock"
    );
    let fresh = crate::pinakes_reader::card(&s, card_uri).await;
    match fresh {
        crate::pinakes_reader::Card::Found(d) => {
            assert_eq!(d.card.labels.as_deref(), Some(&["fresh-p2".to_string()][..]));
        }
        other => panic!("expected fresh card from p2, got {other:?}"),
    }
}

#[tokio::test]
async fn real_zone_track_started_records_wanted_and_filters_artist_name() {
    let flac = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../pm-audio/tests/fixtures/60_mono_audio.flac"
    ))
    .unwrap();
    let dz_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dz_port = dz_l.local_addr().unwrap().port();
    let dz_base = format!("http://127.0.0.1:{dz_port}");
    let dz_base_c = dz_base.clone();
    let dz_mock = Router::new()
        .route(
            "/track/777888",
            axum::routing::get(move || {
                let preview = format!("{dz_base_c}/preview.flac");
                async move { Json(serde_json::json!({ "preview": preview })) }
            }),
        )
        .route(
            "/preview.flac",
            axum::routing::get(move || {
                let flac = flac.clone();
                async move { ([(header::CONTENT_TYPE, "audio/flac")], flac) }
            }),
        );
    tokio::spawn(async move { axum::serve(dz_l, dz_mock).await.unwrap() });

    let pk = Router::new()
        .route(
            "/v1/info",
            axum::routing::get(|| async { Json(serde_json::json!({ "catalogues": [] })) }),
        )
        .route(
            "/v1/resources/lookup",
            post(|| async { Json(serde_json::json!([])) }),
        )
        .route(
            "/v1/resolve",
            post(|Json(body): Json<serde_json::Value>| async move {
                Json(serde_json::json!({
                    "id": "dz-1",
                    "uri": body["uri"],
                    "status": "ok",
                    "type": "MusicRecording",
                    "labels": ["boardwalk", "synthpop"]
                }))
            }),
        );
    let pk_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let pk_port = pk_l.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(pk_l, pk).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let pubky = pm_pubky::PmPubkyConfig {
        pinakes_base: format!("http://127.0.0.1:{pk_port}"),
        user_agent_contact: "test@example.com".into(),
        ..Default::default()
    };
    let s = state_with(dir.path(), Some("s3cret"), pubky).await;
    s.set_contact("test@example.org").unwrap();
    *s.deezer_base.write().unwrap() = dz_base;
    let app = router(s.clone());
    let (_, zones) = call_auth(&app, "GET", "/v1/zones", "s3cret").await;
    let zid = zones[0]["id"].as_str().unwrap().to_string();

    let (st, q) = as_who(
        &app,
        "POST",
        format!("/v1/zones/{zid}/queue"),
        "s3cret",
        Some(serde_json::json!({
            "items": [{
                "uri": "deezer:track:777888",
                "title": "Lagoon",
                "artist": "Boardwalk"
            }],
            "replace": true,
            "play": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{q}");
    let zone = s.zones.get(&pm_zones::ZoneId::new(&zid)).unwrap();
    let _ = zone.wait_stopped().await;

    let wanted_uri = "https://www.deezer.com/track/777888";
    let mut recorded = false;
    for _ in 0..40 {
        let found = s
            .library
            .lock()
            .unwrap()
            .next_resolve_candidates(pm_library::db::now_unix(), 10, false)
            .unwrap()
            .into_iter()
            .any(|(u, _)| u == wanted_uri);
        if found {
            recorded = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(recorded, "real ZoneEvent::TrackStarted must record wanted URI");

    let rep = crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert_eq!(rep.resolved, 1);
    let tags = s
        .library
        .lock()
        .unwrap()
        .suggested_tags_for_sources(&[("song", wanted_uri.into())], &[])
        .unwrap();
    let labels: Vec<&str> = tags.iter().map(|t| t.label.as_str()).collect();
    assert_eq!(
        labels,
        vec!["synthpop"],
        "artist name label must be filtered: {tags:?}"
    );
}

/// A song whose file has no MusicBrainz ID, named by identification: it is asked about, shows its
/// own tags, is found by them, and goes first once it was opened.
#[tokio::test]
async fn a_song_only_identification_knows_gets_its_own_tags_from_pinakes() {
    let rec = "50000000-0000-4000-8000-000000000001";
    let dir = tempfile::tempdir().unwrap();
    let s = node_with_pinakes(dir.path(), move |u| u.ends_with(rec).then_some("dub techno")).await;
    let mut t = mk_track(
        "/m/heard.flac",
        "Heard",
        ("The Band", "bbbb1111-1111-1111-1111-111111111111"),
        ("Album", "aaaa1111-1111-1111-1111-111111111111"),
        None,
        None,
    );
    t.canonical = Some((
        pm_model::MusicUri::Recording {
            mbid: Mbid::parse(rec).unwrap(),
        },
        pm_model::Confidence::AlbumFit { score: 0.87 },
    ));
    let tid = s.library.lock().unwrap().upsert_track(&t).unwrap().0;
    let app = router(s.clone());

    // Opened: noted, so the filler takes it before the rest of the library
    let (st, page) = call_auth(&app, "GET", &format!("/v1/item/song/lib-{tid}"), "s3cret").await;
    assert_eq!(st, StatusCode::OK, "{page}");
    let first = s.library.lock().unwrap().plan_bulk_lookup(0, 1, true).unwrap().0;
    assert_eq!(
        first,
        [(crate::suggested_tags::recording_uri(rec), "track".to_string())]
    );

    let report = crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert_eq!(report.bulk_found, 1, "{report:?}");
    let (st, page) = call_auth(&app, "GET", &format!("/v1/item/song/lib-{tid}"), "s3cret").await;
    assert_eq!(st, StatusCode::OK, "{page}");
    assert_eq!(page["suggested_tags"][0]["label"], "dub-techno", "{page}");
    assert_eq!(page["suggested_tags"][0]["from"], "song", "{page}");
    let hits = tag_hits(&app, "dub-techno").await;
    assert_eq!(hits.len(), 1, "{hits:?}");
    assert_eq!(hits[0]["track_id"], tid, "{hits:?}");
    // The page joins this row with the same song from another source by this key
    assert_eq!(
        hits[0]["keys"],
        serde_json::json!([format!("mb:{rec}")]),
        "{hits:?}"
    );
}

/// The library's rows of a search for `#label`.
async fn tag_hits(app: &axum::Router, label: &str) -> Vec<serde_json::Value> {
    let req = Request::builder()
        .uri(format!("/v1/search?q=%23{label}&in=library"))
        .header("authorization", "Bearer s3cret")
        .body(axum::body::Body::empty())
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body = axum::body::to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
    String::from_utf8(body.to_vec())
        .unwrap()
        .lines()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
        .filter(|v| v["source"] == "library")
        .flat_map(|v| v["hits"].as_array().cloned().unwrap_or_default())
        .collect()
}

/// Serves `app` for this test; its address.
async fn serve(app: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://127.0.0.1:{port}")
}

/// A node beside a Pinakes that has the MusicBrainz catalogue and gives an address the one tag
/// `label_of` names for it.
async fn node_with_pinakes(
    dir: &std::path::Path,
    label_of: impl Fn(&str) -> Option<&'static str> + Clone + Send + Sync + 'static,
) -> Arc<NodeState> {
    let lookup = move |Json(body): Json<serde_json::Value>| async move {
        let uris = body["uris"].as_array().cloned().unwrap_or_default();
        let card = |u: &serde_json::Value| {
            let label = label_of(u.as_str()?)?;
            Some(serde_json::json!({
                "id": "r", "uri": u, "status": "ok", "type": "MusicRecording", "labels": [label]
            }))
        };
        Json(uris.iter().filter_map(card).collect::<Vec<_>>())
    };
    let info = serde_json::json!({ "catalogues": [{ "name": "musicbrainz", "enabled": true }] });
    let mock = Router::new()
        .route("/v1/info", axum::routing::get(|| async { Json(info) }))
        .route("/v1/resources/lookup", post(lookup));
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base: serve(mock).await,
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir, Some("s3cret"), pubky).await;
    s.set_contact("test@example.org").unwrap();
    s
}

/// MusicBrainz refuses what comes sooner than its limit for the whole address allows. The filler
/// then leaves longer gaps, so not every question is refused once and sent twice.
#[tokio::test]
async fn the_filler_leaves_longer_gaps_once_musicbrainz_is_busy() {
    const PACE: Duration = Duration::from_millis(200);
    #[derive(Default)]
    struct Busy {
        answered: Option<std::time::Instant>,
        refused: usize,
    }
    let busy: Arc<Mutex<Busy>> = Default::default();
    let mb = Router::new().route(
        "/isrc/{code}",
        axum::routing::get(|AxumState(b): AxumState<Arc<Mutex<Busy>>>| async move {
            let mut b = b.lock().unwrap();
            // Too soon at the filler's usual interval, not at twice that
            if b.answered.is_some_and(|at| at.elapsed() < PACE * 3 / 2) {
                b.refused += 1;
                return (StatusCode::SERVICE_UNAVAILABLE, [(header::RETRY_AFTER, "0")]).into_response();
            }
            b.answered = Some(std::time::Instant::now());
            Json(serde_json::json!({ "recordings": [] })).into_response()
        }),
    );
    let dir = tempfile::tempdir().unwrap();
    let s = node_with_pinakes(dir.path(), |_| None).await;
    *s.mb_base.write().unwrap() = serve(mb.with_state(busy.clone())).await;
    for n in 1..=4 {
        let isrc = format!("GBXYZ220000{n}");
        let link = format!("https://tidal.com/track/{n}");
        let lib = s.library.lock().unwrap();
        lib.mark_wanted_uri(&link, "", "track", "play", None, Some(&isrc), &[], n)
            .unwrap();
    }

    crate::suggested_tags::pass(&s, PACE).await;
    let left = s
        .library
        .lock()
        .unwrap()
        .plan_wanted_isrcs(pm_library::db::now_unix(), 10)
        .unwrap()
        .0;
    assert!(left.is_empty(), "all four were answered: {left:?}");
    let refused = busy.lock().unwrap().refused;
    assert!(refused <= 1, "{refused} of 4 questions were refused");
}

/// A service song found by its suggested tag has the name, artist and cover the node wrote down
/// for it (what Bookmarks shows). Without a name it is left out: its address is no title.
#[tokio::test]
async fn a_service_song_found_by_its_suggested_tag_has_its_name() {
    let dir = tempfile::tempdir().unwrap();
    let s = node_with_pinakes(dir.path(), |u| {
        (u.contains("/isrc/") || u.contains("tidal.com")).then_some("dub")
    })
    .await;
    // A song played from TIDAL and one bookmarked by its ISRC
    let (played, saved) = (
        "https://tidal.com/track/58990486",
        "https://musicbrainz.org/isrc/DEH820000126",
    );
    {
        let lib = s.library.lock().unwrap();
        lib.mark_wanted_uri(played, "", "track", "play", None, None, &[], 100)
            .unwrap();
        lib.add_bookmark("b1", saved, 100).unwrap();
        for (uri, label) in [(played, "dub"), (saved, "dub")] {
            lib.upsert_pinakes_card(&pm_library::suggested_tags::PinakesCardWrite {
                uri: uri.into(),
                kind: "track".into(),
                mbid: None,
                isrcs: Vec::new(),
                labels: vec![label.into()],
                genres: Vec::new(),
                credits: Vec::new(),
                status: "ok".into(),
                fetched_at: 100,
                next_retry_at: 9_999_999_999,
            })
            .unwrap();
        }
    }
    let app = router(s.clone());
    let rules = serde_json::json!({"reach": "suggested", "tags": ["dub"], "sort": "title"});
    let collection = || async {
        let (st, v) = as_who(
            &app,
            "POST",
            "/v1/smart/preview".into(),
            "s3cret",
            Some(rules.clone()),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{v}");
        v["items"].as_array().unwrap().clone()
    };
    let nameless = tag_hits(&app, "dub").await;
    assert!(nameless.is_empty(), "nothing has a name yet: {nameless:?}");
    // (a bookmark's own row says that its name is not known; what was only played has no row)
    let rows = collection().await;
    assert!(
        rows.iter().all(|r| r["uri"] == saved && r["title"].is_null()),
        "{rows:?}"
    );

    // Bookmarks, History and the like had them described since
    let name = |uri: &str, title: &str| {
        let it = serde_json::json!([1, {
            "uri": uri, "title": title, "artist": "The Band", "image": "https://img.example/c.jpg",
            "kind": "track", "also_on": []
        }]);
        s.library
            .lock()
            .unwrap()
            .set_setting(&format!("describe2.{uri}"), &it.to_string())
            .unwrap();
    };
    name(played, "Played Song");
    name(saved, "Saved Song");
    // (an answer is kept for five minutes)
    crate::search::forget_answers(&s);
    let mut hits = tag_hits(&app, "dub").await;
    hits.sort_by_key(|h| h["title"].to_string());
    let shown: Vec<_> = hits
        .iter()
        .map(|h| (h["title"].as_str().unwrap(), h["page"].as_str().unwrap()))
        .collect();
    assert_eq!(shown, [("Played Song", played), ("Saved Song", saved)]);
    for h in &hits {
        assert_eq!(h["subtitle"], "The Band", "{h}");
        assert_eq!(h["image"], "https://img.example/c.jpg", "{h}");
        assert_eq!(h["suggested"], "#dub", "{h}");
    }
    let rows = collection().await;
    let shown: Vec<_> = rows
        .iter()
        .map(|r| (r["title"].as_str(), r["artist"].as_str(), r["image"].as_str()))
        .collect();
    let row = |title| (Some(title), Some("The Band"), Some("https://img.example/c.jpg"));
    assert_eq!(shown, [row("Played Song"), row("Saved Song")]);
}

/// The name may be kept under another address of the same song: another service's, the queue's, or
/// its ISRC's or recording's.
#[tokio::test]
async fn a_kept_name_is_found_under_any_address_of_the_song() {
    let dir = tempfile::tempdir().unwrap();
    let s = state(dir.path(), Some("s3cret")).await;
    let lib = s.library.lock().unwrap();
    let rec = "50000000-0000-4000-8000-000000000001";
    let song = pm_library::suggested_tags::WantedTagMatch {
        uri: "https://tidal.com/track/601".into(),
        uris: vec![
            "https://tidal.com/track/601".into(),
            "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC".into(),
        ],
        labels: vec!["dub".into()],
        recording_mbid: Some(rec.into()),
        isrc: Some("GBXYZ2200001".into()),
    };
    for address in [
        "https://tidal.com/track/601",
        "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC",
        "tidal:track:601",
        "https://musicbrainz.org/isrc/GBXYZ2200001",
        &crate::suggested_tags::recording_uri(rec),
    ] {
        assert!(crate::discover::kept_name(&lib, &song).is_none());
        let key = format!("describe2.{address}");
        let it = serde_json::json!([1, {"uri": address, "title": "Song", "kind": "track", "also_on": []}]);
        lib.set_setting(&key, &it.to_string()).unwrap();
        let kept = crate::discover::kept_name(&lib, &song);
        assert_eq!(kept.and_then(|k| k.title).as_deref(), Some("Song"), "{address}");
        lib.set_setting(&key, "").unwrap();
    }
}

const REC: &str = "11111111-1111-4111-8111-111111111111";
const ART: &str = "22222222-2222-4222-8222-222222222222";
const ALB: &str = "33333333-3333-4333-8333-333333333333";

/// A stand-in Pinakes of a version that doesn't list its catalogues. It has labels for the
/// well-known links and for [`ART`], none for [`REC`]; `down` is the status its lookup answers
/// instead, when set. Every looked up and resolved link is noted.
#[derive(Default)]
struct Unlisted {
    down: AtomicUsize,
    looked_up: Mutex<Vec<String>>,
    resolved: Mutex<Vec<String>>,
}

impl Unlisted {
    fn asked(&self, uri: &str) -> usize {
        let all = self.looked_up.lock().unwrap();
        all.iter().filter(|u| u.contains(uri)).count()
    }

    async fn serve(self: &Arc<Self>) -> String {
        async fn lookup(
            AxumState(me): AxumState<Arc<Unlisted>>,
            Json(body): Json<serde_json::Value>,
        ) -> axum::response::Response {
            let uris: Vec<String> = serde_json::from_value(body["uris"].clone()).unwrap();
            me.looked_up.lock().unwrap().extend(uris.iter().cloned());
            let down = me.down.load(Ordering::SeqCst);
            if down != 0 {
                let status = StatusCode::from_u16(down as u16).unwrap();
                return (status, [(header::RETRY_AFTER, "600")]).into_response();
            }
            let known = pm_pubky::pinakes::WELL_KNOWN_LABELLED;
            let labelled = |u: &String| u.contains(ART) || known.contains(&u.as_str());
            let card =
                |u| serde_json::json!({ "id": "c", "uri": u, "status": "ok", "labels": ["hard-techno"] });
            Json(uris.into_iter().filter(labelled).map(card).collect::<Vec<_>>()).into_response()
        }
        async fn resolve(
            AxumState(me): AxumState<Arc<Unlisted>>,
            Json(body): Json<serde_json::Value>,
        ) -> StatusCode {
            let uri = body["uri"].as_str().unwrap().to_string();
            me.resolved.lock().unwrap().push(uri);
            StatusCode::NOT_FOUND
        }
        let info = || async { Json(serde_json::json!({ "version": "0.2.0", "api_shape": 2 })) };
        let app = Router::new()
            .route("/v1/info", axum::routing::get(info))
            .route("/v1/resources/lookup", post(lookup))
            .route("/v1/resolve", post(resolve));
        serve(app.with_state(self.clone())).await
    }
}

async fn node_at(dir: &std::path::Path, pinakes_base: String) -> Arc<NodeState> {
    let pubky = pm_pubky::config::PmPubkyConfig {
        pinakes_base,
        user_agent_contact: "test@example.org".into(),
        ..Default::default()
    };
    let s = state_with(dir, Some("s3cret"), pubky).await;
    s.set_contact("test@example.org").unwrap();
    s
}

fn one_song(s: &NodeState) -> TrackId {
    let song = mk_track("/m/1.flac", "One", ("Dr. X", ART), ("LP", ALB), Some(REC), None);
    TrackId(s.library.lock().unwrap().upsert_track(&song).unwrap().0)
}

fn labels_of(s: &NodeState, song: TrackId) -> Vec<String> {
    let tags = s.library.lock().unwrap().suggested_tags_for_track(song).unwrap();
    tags.into_iter().map(|t| t.label).collect()
}

/// Staging's Pinakes has MusicBrainz's labels and doesn't list its catalogues: the node finds out
/// with one lookup and takes the fast way. A song it doesn't know is not asked for again and again.
#[tokio::test]
async fn an_unlisted_catalogue_is_found_by_asking_and_a_failed_check_keeps_the_yes() {
    let pinakes: Arc<Unlisted> = Default::default();
    let dir = tempfile::tempdir().unwrap();
    let s = node_at(dir.path(), pinakes.serve().await).await;
    let song = one_song(&s);
    let probe = pm_pubky::pinakes::WELL_KNOWN_LABELLED[0];

    let first = crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert!(first.catalogue_on, "{first:?}");
    assert_eq!(
        labels_of(&s, song),
        ["hard-techno"],
        "the artist's: the song has none"
    );
    assert_eq!((pinakes.asked(probe), pinakes.asked(REC)), (1, 1));
    assert!(pinakes.resolved.lock().unwrap().is_empty(), "no slow resolves");

    crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert_eq!(
        (pinakes.asked(probe), pinakes.asked(REC)),
        (1, 1),
        "not again today"
    );

    // A day later the check fails, then is refused: the yes stays, and the wait is kept to
    let later = |s: &NodeState| {
        let lib = s.library.lock().unwrap();
        let kept = lib
            .get_setting(crate::suggested_tags::LABELS_CHECK_KEY)
            .unwrap()
            .unwrap();
        let mut kept: serde_json::Value = serde_json::from_str(&kept).unwrap();
        kept["at"] = (pm_library::db::now_unix() - 90_000).into();
        lib.set_setting(crate::suggested_tags::LABELS_CHECK_KEY, &kept.to_string())
            .unwrap();
    };
    later(&s);
    for (status, cooled) in [(500, false), (429, true)] {
        pinakes.down.store(status, Ordering::SeqCst);
        let r = crate::suggested_tags::pass(&s, Duration::ZERO).await;
        assert!(r.catalogue_on && r.cooled_down == cooled, "{status}: {r:?}");
    }
    assert_eq!(pinakes.asked(probe), 3);
    let waiting = crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert!(waiting.cooled_down && waiting.catalogue_on);
    assert_eq!(pinakes.asked(probe), 3, "nothing is asked during the wait");
    assert_eq!(labels_of(&s, song), ["hard-techno"]);
}

/// Slow resolves (18 s apart) of service links don't hold up the labels of a large library: while
/// lookups wait, a pass does one.
#[tokio::test]
async fn slow_resolves_wait_while_labels_are_looked_up() {
    let pinakes: Arc<Unlisted> = Default::default();
    let dir = tempfile::tempdir().unwrap();
    let s = node_at(dir.path(), pinakes.serve().await).await;
    {
        let lib = s.library.lock().unwrap();
        for n in 1..=80 {
            let recording = format!("11111111-1111-4111-8111-1111111111{n:02}");
            let (path, title) = (format!("/m/{n}.flac"), format!("Song {n}"));
            let song = mk_track(&path, &title, ("Dr. X", ART), ("LP", ALB), Some(&recording), None);
            lib.upsert_track(&song).unwrap();
        }
        for n in 1..=5 {
            let link = format!("https://tidal.com/track/{n}");
            lib.mark_wanted_uri(&link, "", "track", "open", None, None, &[], n)
                .unwrap();
        }
    }
    let first = crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert!(first.has_more, "{first:?}");
    assert_eq!(pinakes.resolved.lock().unwrap().len(), 1);
    // The last lookups are done: the others follow
    let second = crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert!(!second.has_more, "{second:?}");
    assert_eq!(pinakes.resolved.lock().unwrap().len(), 5);
}

/// A saved former default moves to the present one; an address of the admin's own stays.
#[tokio::test]
async fn a_former_default_pinakes_moves_and_an_admins_own_is_kept() {
    let old = "https://8092--main--pinakes--gil.coder.riginode.xyz";
    let now = pm_pubky::config::DEFAULT_PINAKES_BASE;
    let own = "https://pinakes.example.org";
    for (config, saved, used) in [
        (None, None, now),
        (None, Some(old), now),
        (Some(old), None, now),
        (None, Some("https://pinakes.pubky.org/"), now),
        (None, Some(own), own),
        (Some(own), None, own),
        (Some(own), Some(""), own),
    ] {
        let dir = tempfile::tempdir().unwrap();
        if let Some(saved) = saved {
            let lib = pm_library::Library::open(&dir.path().join("lib.sqlite")).unwrap();
            lib.set_setting("discover.pinakes_base", saved).unwrap();
        }
        let config = config.unwrap_or(now).to_string();
        let s = node_at(dir.path(), config.clone()).await;
        assert_eq!(s.pinakes_base(), used, "config {config}, saved {saved:?}");
        assert_eq!(s.discovery().unwrap().pinakes().base(), used);
    }
}

/// The first pass after the default changed: every label is asked for once more, what the old address
/// wanted (a wait) doesn't hold it up, and labels stay on screen until there are new ones.
#[tokio::test]
async fn a_changed_default_renews_the_labels_once_and_leaves_the_persons_tags() {
    let pinakes: Arc<Unlisted> = Default::default();
    let dir = tempfile::tempdir().unwrap();
    let s = node_at(dir.path(), pinakes.serve().await).await;
    let song = one_song(&s);
    let now = pm_library::db::now_unix();
    let kept = |uri: String, labels: &[&str]| pm_library::suggested_tags::PinakesCardWrite {
        uri,
        kind: "track".into(),
        mbid: None,
        isrcs: Vec::new(),
        labels: labels.iter().map(|l| l.to_string()).collect(),
        genres: Vec::new(),
        credits: Vec::new(),
        status: if labels.is_empty() { "none" } else { "ok" }.into(),
        fetched_at: now,
        next_retry_at: now + 86_400,
    };
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(crate::suggested_tags::SOURCE_SIG_KEY, "https://old.example|cat:0")
            .unwrap();
        lib.set_setting(crate::suggested_tags::COOLDOWN_KEY, &(now + 9_000).to_string())
            .unwrap();
        let recording = format!("https://musicbrainz.org/recording/{REC}");
        lib.upsert_pinakes_card(&kept(recording.clone(), &["from-before"]))
            .unwrap();
        lib.upsert_pinakes_card(&kept(format!("https://musicbrainz.org/artist/{ART}"), &[]))
            .unwrap();
        lib.add_tag("t1", &recording, "mine", 1).unwrap();
    }
    let r = crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert!(r.catalogue_on && !r.cooled_down, "{r:?}");
    assert_eq!((pinakes.asked(REC), pinakes.asked(ART)), (1, 1));
    assert_eq!(labels_of(&s, song), ["from-before", "hard-techno"]);
    let mine = s.library.lock().unwrap().list_tags(None).unwrap();
    assert_eq!(
        mine.iter().map(|t| t.label.as_str()).collect::<Vec<_>>(),
        ["mine"]
    );

    crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert_eq!((pinakes.asked(REC), pinakes.asked(ART)), (1, 1), "once");
}

/// A recording's card read before the node kept links is good for 90 days: it is read once more after
/// the update, its tags staying meanwhile, and only once. Links of a Pinakes go with that Pinakes.
#[tokio::test]
async fn cards_from_before_links_were_kept_are_read_once_more() {
    let pinakes: Arc<Unlisted> = Default::default();
    let dir = tempfile::tempdir().unwrap();
    let base = pinakes.serve().await;
    let s = node_at(dir.path(), base.clone()).await;
    let song = one_song(&s);
    let now = pm_library::db::now_unix();
    let recording = format!("https://musicbrainz.org/recording/{REC}");
    {
        let lib = s.library.lock().unwrap();
        lib.set_setting(crate::suggested_tags::SOURCE_SIG_KEY, &format!("{base}|cat:1"))
            .unwrap();
        lib.upsert_pinakes_card(&pm_library::suggested_tags::PinakesCardWrite {
            uri: recording.clone(),
            kind: "track".into(),
            mbid: None,
            isrcs: Vec::new(),
            labels: vec!["from-before".into()],
            genres: Vec::new(),
            credits: Vec::new(),
            status: "ok".into(),
            fetched_at: now,
            next_retry_at: now + 90 * 86_400,
        })
        .unwrap();
    }
    assert_eq!(labels_of(&s, song), ["from-before"]);
    crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert_eq!(pinakes.asked(REC), 1);
    crate::suggested_tags::pass(&s, Duration::ZERO).await;
    assert_eq!(pinakes.asked(REC), 1, "once");

    let link = |from: &str, url: &str| crate::song_identity::SongLink {
        url: url.into(),
        site: "TIDAL".into(),
        maybe: false,
        from: from.into(),
    };
    let links = || {
        let lib = s.library.lock().unwrap();
        crate::song_identity::known_song_links(&lib, &recording)
            .into_iter()
            .map(|l| l.url)
            .collect::<Vec<_>>()
    };
    {
        let lib = s.library.lock().unwrap();
        let (a, b) = ("https://tidal.com/track/1", "https://tidal.com/track/2");
        crate::song_identity::keep_song_links(&lib, &recording, "pinakes", vec![link("pinakes", a)]);
        crate::song_identity::keep_song_links(&lib, &recording, "musicbrainz", vec![link("musicbrainz", b)]);
    }
    assert_eq!(links().len(), 2, "{:?}", links());
    s.set_pinakes_base("https://other.example").unwrap();
    assert_eq!(links(), ["https://tidal.com/track/2"]);
}
