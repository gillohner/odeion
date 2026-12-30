//! A listener's own history and listens: local play history and synced `/music/v1/posts/`
//! listen posts per person, isolated from the owner and from other listeners.

mod personal_fake;

use axum::http::StatusCode;
use personal_fake::*;
use pm_api::router;
use pm_library::Library;
use std::sync::atomic::Ordering;
use std::time::Duration;

fn add_track(lib: &Library, title: &str, artist: &str, album: &str, mb_id: &str) -> i64 {
    let uri = format!("https://musicbrainz.org/recording/{mb_id}");
    let mbid = pm_model::Mbid::parse(mb_id).unwrap();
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
            release_mbid: None,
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
        recording_mbid: Some(mbid),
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
async fn listener_history_and_listens_are_isolated_from_owner_and_others() {
    let dir = tempfile::tempdir().unwrap();
    let (s, fake, ann, bo) = node(dir.path());
    fake.connected
        .lock()
        .unwrap()
        .extend([ANN.to_string(), BO.to_string()]);
    let t1 = add_track(
        &s.library.lock().unwrap(),
        "Owner Song",
        "Owner Artist",
        "Owner Album",
        "b1a9c0e9-d987-4042-ae91-78d6a3267d69",
    );
    let t2 = add_track(
        &s.library.lock().unwrap(),
        "Ann Song",
        "Ann Artist",
        "Ann Album",
        "0c9b1d6e-4e5f-4f3a-9c11-5b7d0a6e2f41",
    );
    let app = router(s.clone());

    // Owner records a play in local library + reads listens
    let (st, v) = call(
        &app,
        OWNER,
        "POST",
        "/v1/library/history",
        Some(serde_json::json!({"track_id": t1, "zone": "browser"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "owner record_play: {v}");

    // Ann records a library track (old client shape `{track_id}`) and a streaming URI play
    let (st, v) = call(
        &app,
        &ann,
        "POST",
        "/v1/library/history",
        Some(serde_json::json!({"track_id": t2, "zone": "browser"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "ann record_play track: {v}");

    let (st, v) = call(
        &app,
        &ann,
        "POST",
        "/v1/library/history",
        Some(serde_json::json!({
            "uri": "https://tidal.com/browse/track/999001",
            "title": "Streamed Track",
            "artist": "Stream Artist",
            "album": "Stream Album",
            "duration_ms": 210000,
            "zone": "browser"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "ann record_play stream: {v}");

    // Bo records a play too
    let (st, v) = call(
        &app,
        &bo,
        "POST",
        "/v1/library/history",
        Some(serde_json::json!({
            "uri": "https://qobuz.com/track/888002",
            "title": "Bo Qobuz Track",
            "artist": "Bo Artist",
            "duration_ms": 150000,
            "zone": "browser"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "bo record_play stream: {v}");

    // History Isolation: each sees ONLY their own
    let (st, own_hist) = call(&app, OWNER, "GET", "/v1/library/history", None).await;
    assert_eq!(st, StatusCode::OK);
    let own_titles: Vec<&str> = own_hist["plays"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|p| p["track"]["title"].as_str())
        .collect();
    assert_eq!(own_titles, vec!["Owner Song"], "owner history: {own_hist}");

    let (st, ann_hist) = call(&app, &ann, "GET", "/v1/library/history", None).await;
    assert_eq!(st, StatusCode::OK, "ann history: {ann_hist}");
    let ann_titles: Vec<&str> = ann_hist["plays"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|p| p["track"]["title"].as_str())
        .collect();
    assert_eq!(
        ann_titles,
        vec!["Streamed Track", "Ann Song"],
        "ann history: {ann_hist}"
    );

    let (st, bo_hist) = call(&app, &bo, "GET", "/v1/library/history", None).await;
    assert_eq!(st, StatusCode::OK, "bo history: {bo_hist}");
    let bo_titles: Vec<&str> = bo_hist["plays"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|p| p["track"]["title"].as_str())
        .collect();
    assert_eq!(bo_titles, vec!["Bo Qobuz Track"], "bo history: {bo_hist}");

    // Synced Pubky listens: Ann's reads/syncs ONLY her /music/v1/posts/, never Owner's or Bo's
    let (st, ann_listens) = call(&app, &ann, "GET", "/v1/me/listens", None).await;
    assert_eq!(st, StatusCode::OK, "ann listens: {ann_listens}");
    let ann_uris: Vec<&str> = ann_listens["listens"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|l| l["uri"].as_str())
        .collect();
    assert!(
        ann_uris.contains(&"https://tidal.com/track/999001"),
        "ann listens should have streamed uri: {ann_listens}"
    );
    assert!(
        ann_uris.contains(&SONG_B),
        "ann listens should have Ann Song MB uri: {ann_listens}"
    );
    assert!(!ann_uris.contains(&SONG_A), "owner song leaked to ann");
    assert!(
        !ann_uris.iter().any(|u| u.contains("888002")),
        "bo song leaked to ann"
    );

    // Ann's listen posts landed on Ann's fake homeserver under /priv/music/v1/posts/
    {
        let ann_files = fake.files.lock().unwrap();
        let ann_hs_keys: Vec<&String> = ann_files.get(ANN).map(|m| m.keys().collect()).unwrap_or_default();
        assert!(
            ann_hs_keys.iter().any(|k| k.starts_with("/priv/music/v1/posts/")),
            "expected private music post on Ann's HS: {ann_hs_keys:?}"
        );
    }

    // Visibility move: Ann moves listens to public -> private deleted, public written
    let (st, moved) = call(
        &app,
        &ann,
        "POST",
        "/v1/me/listens/visibility",
        Some(serde_json::json!({"public": true})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "ann visibility: {moved}");
    let (st, set) = call(&app, &ann, "GET", "/v1/me/listens/settings", None).await;
    assert_eq!(st, StatusCode::OK, "ann settings: {set}");
    assert_eq!(set["public"].as_u64().unwrap(), 2, "{set}");
    assert_eq!(set["private"].as_u64().unwrap(), 0, "{set}");

    // Stats only count Ann's plays
    let (st, stats) = call(&app, &ann, "GET", "/v1/me/listens/stats?period=month", None).await;
    assert_eq!(st, StatusCode::OK, "ann stats: {stats}");
    assert_eq!(stats["listens"].as_u64().unwrap(), 2, "{stats}");

    // Setting history=off stops creating new Pubky listen posts, while local history keeps recording
    let (st, set) = call(
        &app,
        &ann,
        "PUT",
        "/v1/me/listens/settings",
        Some(serde_json::json!({"history": "off"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "ann settings off: {set}");
    assert_eq!(set["history"], "off", "{set}");
    let (st, _) = call(
        &app,
        &ann,
        "POST",
        "/v1/library/history",
        Some(serde_json::json!({"track_id": t1, "zone": "browser"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (_, ann_hist2) = call(&app, &ann, "GET", "/v1/library/history", None).await;
    assert_eq!(ann_hist2["plays"].as_array().unwrap().len(), 3);
    let (_, set2) = call(&app, &ann, "GET", "/v1/me/listens/settings", None).await;
    assert_eq!(set2["public"].as_u64().unwrap(), 2, "no new listen post when off");

    // Delete listens (with ?local=true): deletes Ann's listens + local play_history, NEVER Owner's
    let (st, del) = call(&app, &ann, "DELETE", "/v1/me/listens?local=true", None).await;
    assert_eq!(st, StatusCode::OK, "ann delete: {del}");
    assert_eq!(del["deleted"].as_u64().unwrap(), 2, "{del}");
    assert_eq!(del["plays_cleared"].as_u64().unwrap(), 3, "{del}");
    let (_, ann_hist3) = call(&app, &ann, "GET", "/v1/library/history", None).await;
    assert_eq!(ann_hist3["plays"].as_array().unwrap().len(), 0);
    let (_, own_hist_after) = call(&app, OWNER, "GET", "/v1/library/history", None).await;
    assert_eq!(
        own_hist_after["plays"].as_array().unwrap().len(),
        1,
        "owner's play history must be untouched by Ann's delete"
    );
}

#[tokio::test]
async fn shared_zone_play_by_listener_does_not_touch_owner_history() {
    let dir = tempfile::tempdir().unwrap();
    let (s, fake, ann_tok, _bo_tok, tid) = node_with_zone(dir.path()).await;
    fake.connected.lock().unwrap().insert(ANN.to_string());
    let app = router(s.clone());

    let (st, z) = call(&app, OWNER, "GET", "/v1/zones", None).await;
    assert_eq!(st, StatusCode::OK, "zones: {z}");
    let zid = z[0]["id"].as_str().unwrap().to_string();

    let (st, v) = call(
        &app,
        &ann_tok,
        "POST",
        &format!("/v1/zones/{zid}/queue"),
        Some(serde_json::json!({
            "items": [{"uri": format!("track:{tid}"), "title": "Song"}],
            "replace": true,
            "play": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "ann queue play: {v}");

    // Wait briefly for ZoneEvent::TrackStarted to process
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let (_, h) = call(&app, &ann_tok, "GET", "/v1/library/history", None).await;
            if h["plays"].as_array().is_some_and(|a| !a.is_empty()) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("listener zone play should appear in listener history");

    // Owner's SQLite plays table AND owner's listens MUST remain completely empty
    let owner_plays = s.library.lock().unwrap().history(50).unwrap();
    assert!(
        owner_plays.is_empty(),
        "listener's shared-zone play must NEVER enter owner's SQLite plays: {owner_plays:?}"
    );
    let (st, own_listens) = call(&app, OWNER, "GET", "/v1/me/listens", None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        own_listens["listens"].as_array().unwrap().is_empty(),
        "listener's shared-zone play must NEVER enter owner's listens: {own_listens}"
    );
}

#[tokio::test]
async fn listener_history_disconnected_homeserver_down_and_mid_flight_revoke() {
    let dir = tempfile::tempdir().unwrap();
    let (s, fake, ann, _) = node(dir.path());
    let app = router(s.clone());

    // 1. Disconnected: reading history/listens/stats/settings works cleanly; recording plays locally works with 200
    let (st, v) = call(
        &app,
        &ann,
        "POST",
        "/v1/library/history",
        Some(serde_json::json!({
            "uri": "https://tidal.com/browse/track/555",
            "title": "Offline Play",
            "zone": "browser"
        })),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "disconnected record_play should never fail: {v}"
    );
    let (st, h) = call(&app, &ann, "GET", "/v1/library/history", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(h["plays"].as_array().unwrap().len(), 1);
    let (st, l) = call(&app, &ann, "GET", "/v1/me/listens", None).await;
    assert_eq!(st, StatusCode::OK, "disconnected listens: {l}");
    let (st, vis) = call(
        &app,
        &ann,
        "POST",
        "/v1/me/listens/visibility",
        Some(serde_json::json!({"public": true})),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::CONFLICT,
        "explicit visibility move asks connect: {vis}"
    );
    assert_eq!(vis["needs_connect"], true, "{vis}");

    // 2. Connected but homeserver down: GET /me/listens answers from local copy with synced=false, no 5xx
    fake.connected.lock().unwrap().insert(ANN.to_string());
    fake.down.store(true, Ordering::SeqCst);
    let (st, l) = call(&app, &ann, "GET", "/v1/me/listens", None).await;
    assert_eq!(st, StatusCode::OK, "hs down GET listens: {l}");
    assert_eq!(l["listens"].as_array().unwrap().len(), 1, "{l}");
    assert_eq!(l["listens"][0]["synced"], false, "{l}");

    // 3. Homeserver recovers -> pending listen flushes
    fake.down.store(false, Ordering::SeqCst);
    let (st, l) = call(&app, &ann, "GET", "/v1/me/listens", None).await;
    assert_eq!(st, StatusCode::OK, "hs back GET listens: {l}");
    assert_eq!(l["listens"][0]["synced"], true, "{l}");

    // 4. Account removed mid-flight while waiting on homeserver: rejects cleanly and never resurrects data
    let app_c = app.clone();
    let ann_c = ann.clone();
    // Drain any prior permit from collection_list_started before gating
    let list_guard = fake.collection_list_gate.write().await;
    let h = tokio::spawn(async move { call(&app_c, &ann_c, "GET", "/v1/me/listens", None).await });
    tokio::time::timeout(Duration::from_secs(2), fake.collection_list_started.notified())
        .await
        .expect("list started");
    let app_rm = app.clone();
    let rm =
        tokio::spawn(async move { call(&app_rm, OWNER, "DELETE", &format!("/v1/people/{ANN}"), None).await });
    tokio::time::sleep(Duration::from_millis(30)).await;
    drop(list_guard);
    let (st_rm, _) = rm.await.unwrap();
    assert_eq!(st_rm, StatusCode::OK);
    let (st_after, body_after) = h.await.unwrap();
    assert_eq!(
        st_after,
        StatusCode::CONFLICT,
        "revoked mid-flight must reject cleanly: {body_after}"
    );
    // Verify no person.<ANN>.listens or person.<ANN>.play_history resurrected in settings
    let lib = s.library.lock().unwrap();
    assert!(
        lib.get_setting(&format!("person.{ANN}.listens"))
            .unwrap()
            .is_none(),
        "stale listen write must not survive Remove"
    );
    assert!(
        lib.get_setting(&format!("person.{ANN}.play_history"))
            .unwrap()
            .is_none(),
        "stale play_history must not survive Remove"
    );
}

#[tokio::test]
async fn older_grant_without_listens_cap_reads_and_plays_locally_and_asks_only_when_needed() {
    let dir = tempfile::tempdir().unwrap();
    let (s, fake, ann, _) = node(dir.path());
    fake.connected.lock().unwrap().insert(ANN.to_string());
    fake.no_listens.lock().unwrap().insert(ANN.to_string());
    let app = router(s.clone());

    // Bookmarks still work on older grant
    let (st, bm) = call(
        &app,
        &ann,
        "PUT",
        "/v1/bookmarks",
        Some(serde_json::json!({"uri": SONG_A})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "bookmarks work without listens cap: {bm}");

    // Playback & history read work without popping Ring
    let (st, v) = call(
        &app,
        &ann,
        "POST",
        "/v1/library/history",
        Some(serde_json::json!({"uri": SONG_B, "title": "Older Grant Track"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "record_play without listens cap: {v}");
    let (st, l) = call(&app, &ann, "GET", "/v1/me/listens", None).await;
    assert_eq!(st, StatusCode::OK, "GET /me/listens without listens cap: {l}");
    assert_eq!(l["listens"].as_array().unwrap().len(), 1, "{l}");
    assert_eq!(l["listens"][0]["synced"], false, "{l}");
    let (st, set) = call(&app, &ann, "GET", "/v1/me/listens/settings", None).await;
    assert_eq!(st, StatusCode::OK, "{set}");

    // Explicitly toggling listen visibility / remote sync asks Ring
    let (st, need) = call(
        &app,
        &ann,
        "PUT",
        "/v1/me/listens/settings",
        Some(serde_json::json!({"history": "public"})),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "settings put needs cap: {need}");
    assert_eq!(need["needs_connect"], true, "{need}");
    let (st, vis) = call(
        &app,
        &ann,
        "POST",
        "/v1/me/listens/visibility",
        Some(serde_json::json!({"public": true})),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT, "visibility move needs cap: {vis}");
    assert_eq!(vis["needs_connect"], true, "{vis}");
}

#[tokio::test]
async fn delete_removes_duplicate_listen_copies_across_both_roots() {
    let dir = tempfile::tempdir().unwrap();
    let (s, fake, ann, _) = node(dir.path());
    fake.connected.lock().unwrap().insert(ANN.to_string());
    let app = router(s.clone());

    let owner = pm_pubky::v1::PubkyId::try_from(ANN).unwrap();
    let uri = pm_model::MusicUri::parse(SONG_A).unwrap();
    let mut act = pm_pubky::Activity::new(&uri, pm_pubky::ActivitySource::Local, Some(180_000));
    act.played_at = pm_pubky::ids::now_micros() - 60_000_000;
    let id = pm_pubky::ids::timestamp_id(act.played_at);
    let v1_post = pm_pubky::v1::to_v1(&pm_pubky::MusicContent::Activity(act)).unwrap();

    // Public listen (older edit) + private listen (newer edit) of the same id on homeserver.
    let pub_path = v1_post
        .version_path(&id, None, pm_pubky::v1::Root::Pub, &owner)
        .unwrap();
    let priv_path = v1_post
        .version_path(&id, Some(&id), pm_pubky::v1::Root::Priv, &owner)
        .unwrap();
    {
        let mut files = fake.files.lock().unwrap();
        let ann_files = files.entry(ANN.to_string()).or_default();
        ann_files.insert(pub_path.clone(), serde_json::to_vec(&v1_post.to_json()).unwrap());
        ann_files.insert(priv_path.clone(), serde_json::to_vec(&v1_post.to_json()).unwrap());
    }

    // Sync reads both roots; then homeserver goes offline when Ann clicks Delete history.
    let (st, l) = call(&app, &ann, "GET", "/v1/me/listens", None).await;
    assert_eq!(st, StatusCode::OK, "{l}");
    assert_eq!(l["listens"].as_array().unwrap().len(), 1, "{l}");

    fake.down.store(true, Ordering::SeqCst);
    let (st, del) = call(&app, &ann, "DELETE", "/v1/me/listens?local=true", None).await;
    assert_eq!(st, StatusCode::OK, "delete while hs down: {del}");
    assert_eq!(del["deleted"], 1, "{del}");

    // When homeserver comes back, cleared_before + pending_delete must remove BOTH roots on sync!
    fake.down.store(false, Ordering::SeqCst);
    // Also simulate another device re-depositing both roots before cleared_before, then sync once:
    let (st, l2) = call(&app, &ann, "GET", "/v1/me/listens", None).await;
    assert_eq!(st, StatusCode::OK, "{l2}");
    assert!(l2["listens"].as_array().unwrap().is_empty(), "{l2}");
    {
        let files = fake.files.lock().unwrap();
        let ann_files = files.get(ANN).unwrap();
        assert!(
            !ann_files.contains_key(&priv_path) && !ann_files.contains_key(&pub_path),
            "neither root may still contain the deleted listen: {ann_files:?}"
        );
    }

    // Repeat with both roots present on a cleared_before pass in a single GET /v1/me/listens:
    {
        let mut files = fake.files.lock().unwrap();
        let ann_files = files.entry(ANN.to_string()).or_default();
        ann_files.insert(pub_path.clone(), serde_json::to_vec(&v1_post.to_json()).unwrap());
        ann_files.insert(priv_path.clone(), serde_json::to_vec(&v1_post.to_json()).unwrap());
    }
    let (st, l3) = call(&app, &ann, "GET", "/v1/me/listens", None).await;
    assert_eq!(st, StatusCode::OK, "{l3}");
    let files = fake.files.lock().unwrap();
    let ann_files = files.get(ANN).unwrap();
    assert!(
        !ann_files.contains_key(&priv_path) && !ann_files.contains_key(&pub_path),
        "single cleared_before sync pass must remove BOTH roots: {ann_files:?}"
    );
}

#[tokio::test]
async fn disconnected_and_older_grant_listener_can_delete_unsynced_local_history() {
    let dir = tempfile::tempdir().unwrap();
    let (s, fake, ann, bo) = node(dir.path());
    let app = router(s.clone());

    // 1. Disconnected listener (never connected a homeserver) plays a song -> creates local pending listen
    let (st, v) = call(
        &app,
        &ann,
        "POST",
        "/v1/library/history",
        Some(serde_json::json!({
            "uri": "https://tidal.com/track/555111",
            "title": "Disconnected Song",
            "zone": "browser"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");

    let (st, del) = call(&app, &ann, "DELETE", "/v1/me/listens?local=true", None).await;
    assert_eq!(
        st,
        StatusCode::OK,
        "disconnected listener must be able to delete local history even with unsynced listens: {del}"
    );
    assert_eq!(del["deleted"], 1, "{del}");
    assert_eq!(del["plays_cleared"], 1, "{del}");

    let (st, hist) = call(&app, &ann, "GET", "/v1/library/history", None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(hist["plays"].as_array().unwrap().is_empty(), "{hist}");
    let (st, listens) = call(&app, &ann, "GET", "/v1/me/listens", None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(listens["listens"].as_array().unwrap().is_empty(), "{listens}");

    // 2. Listener with an older grant (no LISTENS_CAPABILITY) plays a song and deletes local history
    fake.connected.lock().unwrap().insert(BO.to_string());
    fake.no_listens.lock().unwrap().insert(BO.to_string());
    let (st, _) = call(
        &app,
        &bo,
        "POST",
        "/v1/library/history",
        Some(serde_json::json!({
            "uri": "https://tidal.com/track/555222",
            "title": "Older Grant Song",
            "zone": "browser"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, bo_del) = call(&app, &bo, "DELETE", "/v1/me/listens?local=true", None).await;
    assert_eq!(
        st,
        StatusCode::OK,
        "older-grant listener must be able to delete local history: {bo_del}"
    );
    assert_eq!(bo_del["deleted"], 1, "{bo_del}");
    assert_eq!(bo_del["plays_cleared"], 1, "{bo_del}");

    let (st, bo_hist) = call(&app, &bo, "GET", "/v1/library/history", None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(bo_hist["plays"].as_array().unwrap().is_empty(), "{bo_hist}");
    let (st, bo_listens) = call(&app, &bo, "GET", "/v1/me/listens", None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        bo_listens["listens"].as_array().unwrap().is_empty(),
        "{bo_listens}"
    );

    // Upgrading the grant afterward leaves Bo's cleared history empty (nothing resurrected).
    fake.no_listens.lock().unwrap().remove(BO);
    let (st, bo_after) = call(&app, &bo, "GET", "/v1/me/listens", None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(bo_after["listens"].as_array().unwrap().is_empty(), "{bo_after}");
}

#[tokio::test]
async fn party_plays_keep_owner_history_and_isolate_listener_plays() {
    let dir = tempfile::tempdir().unwrap();
    let (s, fake, ann_tok, _bo_tok, tid) = node_with_zone(dir.path()).await;
    fake.connected.lock().unwrap().insert(ANN.to_string());

    // Add a 5-second WAV track so it stays playing while the listener presses Next.
    let long_wav = dir.path().join("music/party_a.wav");
    {
        let mut w = hound::WavWriter::create(
            &long_wav,
            hound::WavSpec {
                channels: 2,
                sample_rate: 44_100,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            },
        )
        .unwrap();
        for i in 0..(5 * 44_100) {
            w.write_sample((i % 50) as i16).unwrap();
            w.write_sample(-((i % 50) as i16)).unwrap();
        }
        w.finalize().unwrap();
        let mut tag = id3::Tag::new();
        use id3::TagLike;
        tag.set_title("Party A");
        tag.set_artist("Tester");
        tag.set_album("Lists");
        tag.write_to_path(&long_wav, id3::Version::Id3v24).unwrap();
    }

    let app = router(s.clone());
    let (st, v) = call(
        &app,
        OWNER,
        "POST",
        "/v1/library/scan",
        Some(serde_json::json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "rescan: {v}");
    for _ in 0..500 {
        if !s.is_scanning() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let (_, tracks) = call(&app, OWNER, "GET", "/v1/library/tracks?limit=10", None).await;
    let tid_a = tracks["tracks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| {
            t["file"]["path"]
                .as_str()
                .is_some_and(|p| p.ends_with("party_a.wav"))
        })
        .unwrap_or_else(|| panic!("no party_a.wav track: {tracks}"))["id"]
        .as_i64()
        .unwrap();

    let zone = s.create_zone(
        "Party Paced",
        std::sync::Arc::new(pm_zones::outputs::NullOutput::realtime()),
    );
    let zid = zone.id().to_string();

    // 1. Owner starts a party on the zone and queues two unmarked library tracks (A and B)
    let (st, party) = call(
        &app,
        OWNER,
        "POST",
        "/v1/party",
        Some(serde_json::json!({"zone": zid, "name": "House Party"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "start party: {party}");
    let party_id = party["id"].as_str().unwrap().to_string();

    let (st, _) = call(
        &app,
        OWNER,
        "POST",
        &format!("/v1/zones/{zid}/queue"),
        Some(serde_json::json!({
            "items": [
                {"uri": format!("track:{tid_a}"), "title": "Party Track A"},
                {"uri": format!("track:{tid}"), "title": "Song"}
            ],
            "replace": true,
            "play": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Owner's SQLite play history & Home Recently played MUST record the first party play
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let n = s.library.lock().unwrap().history(10).unwrap().len();
            if n >= 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("owner party play should enter owner's SQLite plays");

    let (st, own_home) = call(&app, OWNER, "GET", "/v1/library/home?limit=12", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        own_home["recently_played"].as_array().unwrap().len(),
        1,
        "owner Home recently_played should include party play: {own_home}"
    );
    // Party listens/scrobbles stay suppressed (no activity music_post written)
    assert!(
        s.library
            .lock()
            .unwrap()
            .music_posts_page("activity", None, 10)
            .unwrap()
            .is_empty(),
        "party play must not create an owner Pubky listen post"
    );

    // 2. Listener presses Next onto the second unmarked library track -> zone is listener-held,
    //    yet the unmarked party play MUST still enter owner's SQLite plays (not listener's, no owner listen post)
    let (st, next_resp) = call(
        &app,
        &ann_tok,
        "POST",
        &format!("/v1/zones/{zid}/transport"),
        Some(serde_json::json!({"action": "next"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "listener Next: {next_resp}");

    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let n = s.library.lock().unwrap().history(10).unwrap().len();
            if n >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("unmarked party track after listener Next must enter owner's SQLite plays");

    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(
        s.library.lock().unwrap().history(10).unwrap().len(),
        2,
        "expected exactly one more owner SQLite play after listener Next"
    );
    let (st, ann_hist_mid) = call(&app, &ann_tok, "GET", "/v1/library/history", None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        ann_hist_mid["plays"].as_array().unwrap().is_empty(),
        "unmarked party track after listener Next must not enter listener history: {ann_hist_mid}"
    );
    assert!(
        s.library
            .lock()
            .unwrap()
            .music_posts_page("activity", None, 10)
            .unwrap()
            .is_empty(),
        "unmarked party track after listener Next must not create an owner Pubky listen post"
    );

    // 3. A listener queues their own track during the party -> goes to listener's history ONLY, NOT owner's
    let (st, _) = call(
        &app,
        &ann_tok,
        "POST",
        &format!("/v1/zones/{zid}/queue"),
        Some(serde_json::json!({
            "items": [{"uri": format!("track:{tid}"), "title": "Song"}],
            "replace": true,
            "play": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let (_, h) = call(&app, &ann_tok, "GET", "/v1/library/history", None).await;
            if h["plays"].as_array().is_some_and(|a| !a.is_empty()) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("listener party play should enter listener history");

    // Give any stray owner write a moment, then assert owner's SQLite plays stayed at 2
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(
        s.library.lock().unwrap().history(10).unwrap().len(),
        2,
        "listener's party play must never increment owner's SQLite plays"
    );

    // 4. Outside a party, zones_in_listeners_hands still suppresses owner SQLite record_play for unmarked items
    let (st, _) = call(&app, OWNER, "DELETE", &format!("/v1/party/{party_id}"), None).await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    zone.replace(vec![pm_zones::QueueItem::new(format!("track:{tid}"))]);
    zone.play();
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(
        s.library.lock().unwrap().history(10).unwrap().len(),
        2,
        "outside a party, listener-held zone must still suppress owner SQLite plays for unmarked items"
    );
}
